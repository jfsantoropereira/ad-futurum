import express from 'express';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MATERIALS, FLUIDS, BATTERY_CHEM, SOLAR_TECH, MOTOR, FABRICATOR } from '../shared/materials.js';
import * as constants from '../shared/constants.js';
import { LIMITS } from '../shared/design.js';
import { authenticate, bearer } from './auth.js';
import { mountAuthApi } from './auth-api.js';
import { eventCredential, makeEvents } from './events.js';
import { makeGame } from './game.js';
import { makeCapacity } from './capacity.js';
import { ApiError, BODY_LIMIT, DESIGN_BODY_LIMIT, DESIGN_BYTES, DESIGN_NAME, DESIGN_QUOTA, MCP_BATCH, previewOptions, SITES, YOUNG_QUOTA } from './input.js';
import { makeLimits, wideGroup } from './limits.js';
import { makeLockout } from './lockout.js';
import { makeProviders } from './providers.js';
import { handleMcp, mcpRefusal, mcpWrite } from './mcp.js';
import { mountWorldApi } from './world-api.js';
import { ECON_GUIDE, mountEconApi } from './econ/routes.js';
import { guideFor } from './world-mode.js';
import { makePresence } from './presence.js';
import { PICTURE_WAIT_MS } from './previews.js';
import { makeReadBudget } from './read-budget.js';

const catalog = {
  materials: MATERIALS, fluids: FLUIDS, battery_chem: BATTERY_CHEM,
  solar_tech: SOLAR_TECH, motor: MOTOR, fabricator: FABRICATOR, constants,
};
const parseJson = (limit) => {
  const json = express.json({ limit, inflate: false });
  return (req, res, next) => {
    const hasBody = Number(req.get('content-length')) > 0 || req.get('transfer-encoding');
    if (hasBody && !req.is('application/json')) return next(new ApiError(415, 'Expected JSON body'));
    json(req, res, next);
  };
};
const parse = parseJson(BODY_LIMIT);
const parseDesign = parseJson(DESIGN_BODY_LIMIT);
const noStore = (req, res, next) => {
  if (!res.hasHeader('Cache-Control')) res.set('Cache-Control', 'private, no-store');
  next();
};

// The ship a manifest call is about: `ship` in the body or the query, 1 by default.
function shipParam(req) {
  const fromBody = req.body?.ship, fromQuery = req.query.ship;
  if (fromBody !== undefined && fromQuery !== undefined && String(fromBody) !== fromQuery) throw new ApiError(400, 'Invalid ship');
  return fromBody ?? fromQuery;
}

export async function mountApi(app, { root, store, publicUrl, previews, stage, dataDir, env = process.env, authProviders = {}, providerFetch, readBudget }) {
  const format = await readFile(path.join(root, 'docs/DESIGN_FORMAT.md'), 'utf8');
  const worldGuide = await readFile(path.join(root, 'docs/WORLD.md'), 'utf8');
  const sample = store.seededDesign('pathfinder-rover.json');
  const guide = [
    stage.mode === 'open' ? ECON_GUIDE : '',
    format,
    'Workflow: validate the design, save it, inspect the preview, iterate until the geometry and stats work, then add the design to your manifest.',
    [
      'Rules for saved designs (design_validate and design_save refuse what breaks them, with a code):',
      `- Fields: only the fields this guide names are accepted, at every level (the design, each part, a part's "array" and "stowed"). Anything else, such as "id", "notes", "description" or "comment", is refused with unknown_design_field and the path of the field (for example parts[3].id). Remove the field and send again. A known field with the wrong type or shape returns bad_design_field and its path, for example parts[0].pos.`,
      `- Name: at most ${LIMITS.max_name} characters; ${DESIGN_NAME.rule}. Anything else answers bad_design_name.`,
      `- Size: a design is at most ${DESIGN_BYTES / 1024} KiB of JSON (design_too_large).`,
      `- Quota: an account holds ${DESIGN_QUOTA.count} designs and ${DESIGN_QUOTA.bytes / 1048576} MiB of designs with their stats; in its first 24 hours, ${YOUNG_QUOTA.count} designs and ${YOUNG_QUOTA.bytes / 1024} KiB. Past that a save answers design_quota. Saving an edited design under the same name creates a new ID. Ships carrying the earlier ID keep it until you unload it. The earlier version counts toward your quota while one of your ships carries it. design_delete frees a place once none of your own ships carries the design. design_list shows what you hold.`,
      '- Site limits: storage_full means the site itself is out of room for more (nothing you can fix); storage_rate means your network has added its share of new designs for today. Both refuse growth only: saving a design again, replacing it by one no larger, and design_delete still work.',
      `- Pictures: design_save answers with the iso and side pictures when they are drawn in time, and always with their addresses (preview_urls: fetch with your key). A picture still being drawn answers preview_rendering with retry_after_s: ask again with design_preview. The queue keeps your newest eight pictures: one that left it undrawn answers preview_not_queued, and asking again queues it. Saving never fails for want of a picture.`,
      `- Pace: a tool call that is refused for asking too often answers rate_limit or read_budget with retry_after_s, as a tool error; wait that long and call again. One POST may carry at most ${MCP_BATCH} JSON-RPC messages, and each counts.`,
    ].join('\n'),
    'Every account starts with three Starships. Manifest tools accept ship 1, 2 or 3 and default to ship 1. ships_list shows your ships, their destinations and piece counts. Any ship can carry your own designs, published designs including the founder\'s Season 0 modules, and designs already on one of your ships. Cargo stays aboard after its author unpublishes or deletes the design. Ships with empty holds stay for a later window.',
    'Keys: connect with the player\'s MCP link (/mcp/adfk_...) or send Authorization: Bearer adfk_... to /mcp. Anyone who holds the link can act as the player in the game. The player can rotate or revoke the key in the game to disable that link. Agent keys let you design, load ships and run machines. Account management requires a browser credential. An old 64-character callsign key still works in the header.',
    'Use manifest_get for your current mode and limits, and manifest_set_mode to choose bay or pallets while empty. Bay cargo shares a single cylinder. Pallet cargo uses six independent discs, numbered 0 through 5. manifest_add adds count copies (default 1) to a numbered slot or to the ship with slot "any" (the default); manifest_remove takes count copies away (all of them when count is omitted). Both are changes relative to what the ship holds when the call arrives, so read-then-write races with other clients cannot lose cargo. In pallet mode "any" puts all added copies in the first slot that fits, and removes copies from higher slots first. Every manifest has a version that increases with each change. Packing uses stowed geometry and checks piece limits, mass and space. Joules are reported. Load failure codes are piece_limit, mass, height, footprint, packing_budget, folding_required, invalid_design and plot_full. plot_full means the load would not fit on the ship’s landing plot. A landed ship’s manifest and destination are locked with ship_landed.',
    guideFor(stage.mode ?? 'off', worldGuide),
    sample ? 'Sample rover JSON:\n\n' + JSON.stringify(JSON.parse(sample.json), null, 2) : '',
  ].filter(Boolean).join('\n\n');

  const rate = makeLimits();
  const lockout = makeLockout();
  const providers = makeProviders({ env, extra: authProviders, publicUrl, fetch: providerFetch });
  const events = makeEvents(store);
  const presence = makePresence();
  // Room on the disk and in the design store (capacity.js). Without a data directory (a test's bare store) nothing is bounded.
  const capacity = dataDir ? makeCapacity({ dataDir, store, env, note: rate.note }) : null;
  const game = makeGame(store, events, publicUrl, capacity);
  // One budget of the server's time for public reads, HTTP and MCP alike (read-budget.js).
  const reads = readBudget ?? makeReadBudget();
  // Built now, so that no request pays for it.
  for (const site of SITES) game.placementsFeed(site);
  const identify = (options) => (req, res, next) => {
    res.locals.auth = authenticate(store, req, options);
    next();
  };
  const player = (res) => res.locals.auth?.player;
  const limit = (kind) => (req, res, next) => {
    rate(kind, req, player(res));
    next();
  };
  const auth = identify();
  const optional = identify({ optional: true });
  const mcpAuth = (req, res, next) => {
    const auth = authenticate(store, req, { optional: true });
    res.locals.auth = auth && { player: auth.player };
    next();
  };
  const write = [auth, limit('write'), parse, auth];
  // Reads from the database are not counted a minute: the read budget charges each what it costs,
  // which for a list or a design is microseconds, so a crowd behind one address can browse.
  const designRead = [noStore, optional];
  const budget = (req, kind) => (fn) => reads.run(req, fn, kind);
  // A body is refused before it is read if its sender has no budget left, and reading it is
  // charged by its size (parsing 128 KiB takes about half a millisecond).
  const bodyGate = (req, res, next) => {
    reads.admit(req);
    reads.spend(req, (Number(req.get('content-length')) || 0) / 250000);
    next();
  };
  /**
   * A design's picture for `caller`: `{ png }`, or `{ pending, retry_after_s }`
   * if it is not drawn within `wait_ms`, or `{ dropped, retry_after_s }` if it
   * left the queue undrawn. Drawing is queued fairly between address groups and
   * the callers in each (previews.js) and costs the request nothing: only the
   * look-up of the design is a read.
   */
  async function preview(req, caller, id, options, wait_ms = PICTURE_WAIT_MS.http, charged = true) {
    // (The pictures that come with a save are part of the save: looked up without drawing on the read budget.)
    const design = charged ? budget(req)(() => game.previewDesign(id, caller)) : game.previewDesign(id, caller);
    const result = await previews.get(id, options, design, {
      who: caller ? 'player:' + caller.id : 'ip:' + wideGroup(req.ip), anonymous: !caller, group: wideGroup(req.ip), wait_ms,
    });
    // It may have been withdrawn or hidden while it was being drawn.
    if (result.png) game.previewDesign(id, caller);
    return result;
  }
  const previewUrl = (id, view) => `${publicUrl()}/api/designs/${id}/preview.png?view=${view}`;

  // Callsign-only sign-up is gone: accounts have a password or a provider now.
  app.post('/api/session', (req, res) => res.status(410).json({ error: 'use_signup' }));
  mountAuthApi(app, { store, rate, lockout, providers, events, publicUrl, parse, identify, adminKey: env.ADF_ADMIN_KEY, capacity,
    counters: () => ({ reads: reads.stats(), previews: previews.stats?.() }) });
  app.get('/api/me', auth, (req, res) => {
    res.set('Cache-Control', 'no-store').json(game.me(res.locals.auth));
  });
  // Kept for the old client: { site } sets ship 1's destination.
  app.patch('/api/me', ...write, (req, res) => {
    game.chooseSite(player(res), req.body?.site, 1);
    res.set('Cache-Control', 'no-store').json(game.me(res.locals.auth));
  });
  app.get('/api/ships', auth, (req, res) => res.set('Cache-Control', 'no-store').json(game.ships(player(res))));
  app.patch('/api/ships/:ship', ...write, (req, res) => {
    res.set('Cache-Control', 'no-store').json(game.chooseSite(player(res), req.body?.site, req.params.ship));
  });

  const world = () => ({ ...game.world(), presence: presence.count() });
  app.get('/api/world', (req, res) => res.json(world()));
  app.post('/api/presence', limit('presence'), parse, (req, res) => {
    presence.viewer(req.body?.id);
    res.set('Cache-Control', 'no-store').json(world());
  });
  app.get('/api/catalog', (req, res) => res.json(catalog));

  app.post('/api/designs/validate', ...designRead, bodyGate, parseDesign, optional, (req, res) => {
    const { id, design } = req.body ?? {};
    if (id === undefined) return budget(req, 'validate')(() => res.json(game.validate(design)));
    if (design !== undefined) throw new ApiError(400, 'bad_input');
    return game.get(id, player(res), budget(req, 'design'), ({ stats }) => res.json(stats));
  });
  app.post('/api/designs', auth, limit('write'), parseDesign, auth,
    (req, res) => res.json(game.save(player(res), req.body?.design, req)));
  app.get('/api/designs', ...designRead, (req, res) =>
    // A player's own list also says how much of their quota it takes.
    game.list(req.query, player(res), budget(req, 'design'), (data) =>
      res.json(req.query.owner === 'me' ? { ...data, ...game.usage(player(res)) } : data)));
  app.get('/api/designs/:id/preview.png', noStore, optional, limit('preview'), async (req, res) => {
    const { png, dropped, retry_after_s } = await preview(req, player(res), req.params.id, previewOptions(req.query));
    if (png) return res.type('png').send(png);
    // Not drawn yet. `rendering`: it is in the queue, and the same address answers with the picture shortly.
    // `not_queued`: it left the queue undrawn, and asking again at the same address queues it.
    res.status(202).set('Retry-After', String(retry_after_s)).json({ status: dropped ? 'not_queued' : 'rendering', retry_after_s });
  });
  app.get('/api/designs/:id', ...designRead, (req, res) =>
    game.get(req.params.id, player(res), budget(req, 'design'), (data) => res.json(data)));
  app.delete('/api/designs/:id', ...write, (req, res) => {
    game.remove(player(res), req.params.id, req);
    res.status(204).end();
  });
  app.post('/api/designs/:id/publish', ...write, async (req, res) => res.json(await game.publish(player(res), req.params.id)));
  app.post('/api/designs/:id/unpublish', ...write, async (req, res) => {
    res.json(await game.publish(player(res), req.params.id, 'unpublish'));
  });

  app.get('/api/manifest', noStore, auth, (req, res) =>
    game.manifest(player(res), shipParam(req), budget(req, 'manifest'), (data) => res.json(data)));
  app.patch('/api/manifest', ...write, async (req, res) => {
    res.json(await game.setManifestMode(player(res), req.body?.mode, shipParam(req)));
  });
  app.post('/api/manifest/items', ...write, async (req, res) => {
    const { design_id, qty, add, slot } = req.body ?? {};
    res.json(await game.setCargo(player(res), design_id, { qty, add }, slot, shipParam(req), req));
  });
  app.delete('/api/manifest/items/:design_id', ...write, async (req, res) => {
    const { slot } = req.query;
    const selector = typeof slot === 'string' && /^\d+$/.test(slot) ? Number(slot) : slot;
    res.json(await game.setCargo(player(res), req.params.design_id, { qty: 0 }, selector, shipParam(req), req));
  });

  // The same bytes for every caller until the content changes: an ETag, and gzip made once.
  app.get('/api/sites/:site/placements', (req, res) => reads.run(req, () => {
    const feed = game.placementsFeed(req.params.site);
    res.vary('Accept-Encoding').set('ETag', feed.etag).set('Cache-Control', 'public, max-age=60, must-revalidate');
    // By hand: req.fresh says no to a conditional request that also sends no-cache, as fetch() does.
    const held = req.get('If-None-Match')?.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    if (held?.includes(feed.etag) || held?.includes('*')) return res.status(304).end();
    const gzip = req.acceptsEncodings('gzip', 'identity') === 'gzip', body = gzip ? feed.gzip : feed.json;
    if (gzip) res.set('Content-Encoding', 'gzip');
    res.type('json').set('Content-Length', String(body.length)).end(body);
  }));
  // A one-use ticket from POST /api/events/ticket, or a bearer header for clients
  // that can send one. Long-lived tokens are never accepted in the URL.
  app.get('/api/events', (req, res) => {
    let credential;
    if (req.query.ticket !== undefined) credential = events.redeem(req.query.ticket);
    else if (bearer(req) !== undefined) credential = eventCredential(authenticate(store, req));
    if (!credential) throw new ApiError(401, 'auth_required');
    events.connect(req, res, credential);
  });

  mountWorldApi(app, stage, { auth, optional, player, limit, parse, adminKey: env.ADF_ADMIN_KEY, reads });
  mountEconApi(app, stage, { store, auth, optional, parse, player, limit, reads });
  // Until the height model's code is compiled, a cold scan takes two to three times as long (up to
  // 10 ms): a few dozen scans at start-up (about 100 ms) pay for that instead of the first readers.
  if (stage.enabled) for (let k = 0; k < 12; k++) for (const site of SITES) for (const [count, spacing] of [[33, 0.25], [15, 8]]) {
    try { stage.scan(site, [512 * k, -384 * k], count, spacing); } catch { /* a site that did not start answers its own error */ }
  }

  app.post('/mcp', noStore, mcpAuth, limit('mcpPost'), parseDesign, mcpAuth, (req, res) => {
    const caller = player(res), body = req.body;
    if (!caller && typeof body?.method !== 'string' && !Array.isArray(body)) throw new ApiError(401, 'auth_required');
    if (!body) throw new ApiError(400, 'Expected JSON body');
    const messages = Array.isArray(body) ? body : [body];
    // A batch is bounded, and every message in it counts: one POST is not one call.
    if (messages.length > MCP_BATCH) {
      return res.status(400).json({ jsonrpc: '2.0', id: null,
        error: { code: -32600, message: 'batch_too_large', data: { max: MCP_BATCH } } });
    }
    if (!caller && messages.some((message) => typeof message?.method !== 'string')) throw new ApiError(401, 'auth_required');
    if (caller) presence.agent(caller.id);
    try {
      rate('mcp', req, caller, Math.max(1, messages.length));
      const handle = () => handleMcp(req, res, { auth: res.locals.auth, game, preview, previewUrl, rate, guide, catalog, publicUrl, stage, reads, active: (id) => !store.suspended(id) });
      // Building the server for a request is work like a read's, and is charged as one. A POST
      // that carries a write of the caller's own is charged the same but never refused for it: a
      // save or a delete does not wait because readers are busy (its own count a minute bounds
      // it), and the reading tools beside it in the POST are each asked of the budget as before.
      if (!caller || !messages.some(mcpWrite)) return reads.run(req, handle);
      const started = performance.now();
      try { return handle(); } finally { reads.spend(req, performance.now() - started); }
    } catch (error) {
      // A limit met here is told to the agent as its tool's own error, with a code and a wait,
      // not as a failed connection: an agent can read the first and only guess at the second.
      const reply = error instanceof ApiError && (error.status === 429 || error.status === 503) ? mcpRefusal(body, error) : null;
      if (!reply) throw error;
      return res.set('Retry-After', String(reply.retry_after_s)).json(reply.body);
    }
  });
  app.all('/mcp', (req, res) => {
    res.set('Allow', 'POST').status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null,
    });
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint not found' }));
}

export function sendError(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof ApiError) {
    if (error.status === 401) res.set('WWW-Authenticate', 'Bearer');
    if (error.status === 503) res.set('Retry-After', '1');
    if (error.status === 429) res.set('Retry-After', String(error.retryAfter ?? 60 - Math.floor(Date.now() / 1000) % 60));
    return res.status(error.status).json({ error: error.message, field: error.field, failures: error.failures });
  }
  const status = error.status ?? error.statusCode;
  if (status === 400) return res.status(400).json({ error: 'Invalid request' });
  if (status === 413) return res.status(413).json({ error: 'Request body too large' });
  if (status === 415) return res.status(415).json({ error: 'Unsupported request body' });
  if (status >= 400 && status < 500) return res.status(status).json({ error: 'Request rejected' });
  console.error('server:', error);
  res.status(500).json({ error: 'Internal server error' });
}
