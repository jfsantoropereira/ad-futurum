import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { bearer, sameSecret } from './auth.js';
import { ApiError } from './input.js';
import { makeReadBudget, READ_CEILING } from './read-budget.js';
import { SCAN } from './world-scan.js';

const zip = promisify(gzip);
const number = (value) => typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
const optionalNumber = (value) => value === undefined ? undefined : number(value);
const pos = ({ x, z }) => [number(x), number(z)];

function code(error) {
  if (error instanceof ApiError && /^[a-z_]+$/.test(error.message)) return error.message;
  switch (error.status ?? error.statusCode) {
    case 400: return 'bad_input';
    case 401: return 'auth_required';
    case 413: return 'body_limit';
    case 415: return 'json_required';
    case 429: return 'rate_limit';
    default: return 'internal_error';
  }
}

const WORLD_ROUTES = ['/api/machines', '/api/sites/:site/snapshot', '/api/sites/:site/events',
  '/api/sites/:site/changes', '/api/sites/:site/scan', '/api/sites/:site/minerals', '/api/sites/:site/things', '/api/sites/:site/tiles', '/api/sites/:site/voxels',
  '/api/sites/:site/land', '/api/sites/:site/claims', '/api/sites/:site/test-placement', '/api/claims', '/api/parcels', '/api/land',
  '/api/admin/world'];

// Anonymous readers are the public internet, and addresses are cheap. Besides
// the count of reads a minute per address group, every read is charged the
// time it takes the server's thread against one budget that MCP shares
// (read-budget.js), per address group and for the whole server, and each kind
// has a ceiling a second.
export { READ_CEILING };

export function mountWorldApi(app, stage, { auth, visitor, player, limit, parse, adminKey, readCeiling, reads = makeReadBudget({ ceiling: readCeiling }) }) {
  // ADF_WORLD=off: the engine's routes answer 404 world_off and nothing else is mounted.
  if (!stage.enabled) {
    app.use(WORLD_ROUTES, (_req, res) => res.status(404).json({ error: 'world_off' }));
    return;
  }
  const founderOnly = stage.mode === 'founder';
  // The caller is identified before it is counted (a token that is not valid makes an anonymous caller),
  // so that a signed-in reader is counted by account in the read budget (read-budget.js) and in the counts
  // that have a per-account number (worldRead), and an anonymous one by address in both. Ground pages
  // and machine snapshots keep a count by address whoever asks: it is sized for one browser (limits.js).
  const read = () => [visitor, limit('worldRead')];
  // A read whose answer depends on who asks refuses a token that is not valid, once it is counted.
  const known = (req, res, next) => next(bearer(req) !== undefined && !player(res) ? new ApiError(401, 'auth_required') : undefined);
  // The handler runs as a read of `kind`: counted, and charged what it costs.
  const metered = (kind, fn) => (req, res, next) => reads.run(req, () => fn(req, res, next), kind);
  const write = [auth, limit('worldWrite'), parse, auth];
  const compressed = new Map();
  const region = (query) => query.x === undefined && query.z === undefined ? undefined
    : { pos: pos(query), radius_m: optionalNumber(query.radius_m) };

  app.get('/api/sites/:site/snapshot', visitor, (req, res, next) => {
    if (req.query.kind === 'machine') {
      return limit('machineSnapshot')(req, res, next);
    }
    if (req.query.after !== undefined || req.query.x !== undefined || req.query.z !== undefined ||
        req.query.radius_m !== undefined || req.query.kind !== undefined) return limit('worldRead')(req, res, next);
    next();
  }, metered('snapshot', async (req, res) => {
    const { site } = req.params;
    const where = req.query.x !== undefined || req.query.z !== undefined ? pos(req.query) : undefined;
    const body = stage.snapshot(site, false, req.query.after, where, optionalNumber(req.query.radius_m), req.query.kind);
    res.vary('Accept-Encoding').set('X-World-Time', String(stage.time()))
      .set('Cache-Control', 'public, max-age=1').type('json');
    let entry = compressed.get(body);
    if (!entry) {
      if (compressed.size >= 64) compressed.delete(compressed.keys().next().value);
      compressed.set(body, entry = { etag: 'W/"' + createHash('sha256').update(body).digest('base64url').slice(0, 22) + '"' });
    }
    res.set('ETag', entry.etag);
    if (req.fresh) return res.status(304).end();
    if (req.acceptsEncodings('gzip', 'identity') !== 'gzip') return res.end(body);
    // Only one compression job per shared page.
    entry.gzip ??= zip(body).catch((error) => { delete entry.gzip; throw error; });
    return res.set('Content-Encoding', 'gzip').end(await entry.gzip);
  }));
  // Opening a stream is a read like any other, and a stream is a region:
  // someone following a whole site would be sent every event of every machine.
  app.get('/api/sites/:site/events', ...read(), metered('stream', (req, res) => {
    const where = region(req.query);
    if (!where) throw new ApiError(400, 'region_required');
    stage.connect(req, res, req.params.site, number(req.get('Last-Event-ID') ?? req.query.since ?? '0'),
      { region: where, epoch: req.query.epoch, read: (fn) => reads.run(req, fn, 'streamCatchup') });
  }));
  app.get('/api/sites/:site/changes', ...read(), metered('changes', (req, res) =>
    res.type('json').end(stage.changesText(req.params.site, number(req.query.since ?? '0'), stage.region(region(req.query))))));
  // Ground pages have a count of their own: a region is up to 24 of them, and counted with the
  // rest they used up the minute that the stream's opening and the other reads also need.
  app.get('/api/sites/:site/tiles', visitor, limit('tiles'), metered('tiles', (req, res) => res.type('json').end(stage.tilePage(req.params.site, pos(req.query),
    optionalNumber(req.query.size), optionalNumber(req.query.radius_m), req.query.after))));
  // Voxel chunks (3D edits: pits, tunnels, walls) round a point, as RLE in base64.
  app.get('/api/sites/:site/voxels', visitor, limit('tiles'), metered('voxels', (req, res) => res.type('json')
    .end(stage.voxelsText(req.params.site, pos(req.query), optionalNumber(req.query.radius_m)))));
  app.get('/api/sites/:site/scan', ...read(), metered('scan', (req, res) => {
    const yes = (value) => value === '1' || value === 'true';
    const includeMinerals = yes(req.query.minerals) || yes(req.query.include_minerals), depthM = optionalNumber(req.query.depth_m);
    const args = [req.params.site, pos(req.query), optionalNumber(req.query.count), optionalNumber(req.query.spacing_m), SCAN];
    if (includeMinerals || depthM !== undefined) args.push({ ...(includeMinerals && { include_minerals: true }), ...(depthM !== undefined && { depth_m: depthM }) });
    res.json(stage.scan(...args));
  }));
  // Prospecting: the site's mineral zones and an assay grid of at most 25 x 25 over a region or the whole site.
  app.get('/api/sites/:site/minerals', ...read(), metered('minerals', (req, res) => {
    const q = req.query, options = {};
    if (q.x !== undefined || q.z !== undefined) options.pos = pos(q);
    if (q.radius_m !== undefined) options.radius_m = optionalNumber(q.radius_m);
    if (q.bbox !== undefined) options.bbox = String(q.bbox).split(',').map(number);
    if (q.step_m !== undefined) options.step_m = optionalNumber(q.step_m);
    if (q.depth_m !== undefined) options.depth_m = optionalNumber(q.depth_m);
    if (q.mineral !== undefined) options.mineral = String(q.mineral);
    res.json(stage.minerals(req.params.site, options));
  }));
  app.get('/api/sites/:site/things', ...read(), metered('things', (req, res) => res.json(stage.near(req.params.site, pos(req.query),
    optionalNumber(req.query.radius_m)))));
  // Land: parcels near a point. In founder mode these are the layout's areas.
  app.get('/api/sites/:site/land', ...read(), metered('land', (req, res) => res.json(stage.land.near(req.params.site,
    req.query.x === undefined && req.query.z === undefined ? undefined : pos(req.query), optionalNumber(req.query.radius_m)))));
  app.get('/api/machines/:id', ...read(), known, metered('machine', (req, res) =>
    res.set('Cache-Control', 'no-store').json(stage.get(req.params.id, player(res)))));

  if (founderOnly) {
    // Nothing a visitor or a player sends reaches the engine: no body is read,
    // no account is looked up, no plan is made. The code tells an agent why.
    const refuse = (_req, res) => res.status(403).json({ error: 'founder_only' });
    app.get('/api/machines', refuse);
    app.get('/api/land', refuse);
    app.post('/api/sites/:site/voxels', refuse);
    app.all(['/api/machines/:id/command', '/api/machines/:id/program', '/api/machines/:id/manual-drive', '/api/sites/:site/claims', '/api/sites/:site/test-placement',
      '/api/claims/:id', '/api/parcels/:id'], refuse);
  } else {
    if (stage.devPlacement) app.post('/api/sites/:site/test-placement', ...write, (req, res) =>
      res.status(201).json(stage.place(player(res), req.params.site, req.body)));
    app.get('/api/land', auth, (req, res) => res.set('Cache-Control', 'no-store').json(stage.land.mine(player(res))));
    app.post('/api/sites/:site/voxels', ...write, (req, res) =>
      res.json(stage.editVoxels(player(res), req.params.site, req.body)));
    app.put('/api/parcels/:id', ...write, (req, res) => res.json(stage.land.open(player(res), req.params.id, req.body?.open)));
    app.get('/api/machines', auth, (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    }, (req, res) => res.json(stage.list(player(res), req.query.after)));
    app.post('/api/machines/:id/command', ...write, (req, res) =>
      res.json(stage.command(player(res), req.params.id, req.body)));
    // A hand drive from the browser, parked: where it stopped and what it spent.
    app.post('/api/machines/:id/manual-drive', ...write, (req, res) =>
      res.json(stage.manualDrive(player(res), req.params.id, req.body)));
    app.put('/api/machines/:id/program', ...write, (req, res) =>
      res.json(stage.program(player(res), req.params.id, req.body?.steps)));
    app.delete('/api/machines/:id/program', ...write, (req, res) =>
      res.json(stage.stop(player(res), req.params.id)));
  }

  if (!founderOnly) app.all(['/api/sites/:site/claims', '/api/claims/:id'], (_req, res) => res.status(404).json({ error: 'not_found' }));

  // The lead's own door to FOUNDER's machines, in every mode: read their
  // programs and change them without a redeploy. Off unless ADF_ADMIN_KEY is set.
  // The key's holder is not rate-limited (a fleet has dozens of programs to set);
  // everyone else is counted before being refused, so the key cannot be guessed at speed.
  const guessLimit = limit('account');
  const admin = (req, res, next) => {
    const given = /^Bearer +(\S+)$/i.exec(req.get('Authorization') ?? '')?.[1];
    if (!adminKey) throw new ApiError(404, 'not_found');
    if (given && sameSecret(given, adminKey)) return next();
    return guessLimit(req, res, () => next(new ApiError(401, 'auth_required')));
  };
  const adminWrite = [admin, parse];
  app.get('/api/admin/world/machines', admin, (req, res) =>
    res.json(stage.admin.machines(req.query.site, req.query.after)));
  app.put('/api/admin/world/machines/:id/program', ...adminWrite, (req, res) =>
    res.json(stage.admin.program(req.params.id, req.body?.steps)));
  app.delete('/api/admin/world/machines/:id/program', ...adminWrite, (req, res) =>
    res.json(stage.admin.stop(req.params.id)));
  app.post('/api/admin/world/machines/:id/command', ...adminWrite, (req, res) =>
    res.json(stage.admin.command(req.params.id, req.body)));
  app.get('/api/admin/world/status', admin, (_req, res) => res.json(stage.admin.status()));

  app.use(WORLD_ROUTES, (error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status ?? error.statusCode ?? 500;
    if (status >= 500 && status !== 503) console.error('world api:', error);
    if (status === 401) res.set('WWW-Authenticate', 'Bearer');
    if (status === 503) res.set('Retry-After', '1');
    if (status === 429) res.set('Retry-After', String(error.retryAfter ?? 60 - Math.floor(new Date().getTime() / 1000) % 60));
    // What a refusal concerns goes with its code, as on every other route (input.js refusal).
    // Only a refusal of ours: an unexpected error's own properties are not for the caller.
    const said = error instanceof ApiError ? { field: error.field, reason: error.reason, detail: error.detail } : {};
    res.status(status).json({ error: code(error), ...said });
  });
}
