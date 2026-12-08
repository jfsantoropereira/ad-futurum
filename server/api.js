import { createHash } from 'node:crypto';
import express from 'express';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { MATERIALS, FLUIDS, BATTERY_CHEM, SOLAR_TECH, MOTOR, FABRICATOR, ISRU_APPARATUS, MINERALS } from '../shared/materials.js';
import { THERMAL_MATERIALS, ISRU_THERMAL } from '../shared/thermal-materials.js';
import { ALL_COMPONENT_TYPES, CAD_OPS, DEFAULT_WHEEL_FRICTION, DESIGN_KINDS, EQUALITY_TYPES, JOINT_TYPES, SUPPORTED_FORMATS, V3_COMPONENT_TYPES } from '../shared/v3/contract.js';
import { RAW_ORES, FEEDSTOCKS, REFINED_FLUIDS, MATERIAL_FABRICATION, APPARATUS_FABRICATION, PART_FABRICATION } from '../shared/resources.js';
import { REFINING_RECIPES, recipeSummary } from '../shared/refining.js';
import * as constants from '../shared/constants.js';
import { authenticate, bearer, sameSecret } from './auth.js';
import { mountAuthApi } from './auth-api.js';
import { eventCredential, makeEvents } from './events.js';
import { makeGame } from './game.js';
import { makeCapacity } from './capacity.js';
import { ApiError, BODY_LIMIT, DESIGN_BODY_LIMIT, MCP_BATCH, previewOptions, siteName, SITES } from './input.js';
import { landingSites } from './landing.js';
import { makeLimits, wideGroup } from './limits.js';
import { makeLockout } from './lockout.js';
import { makeProviders } from './providers.js';
import { handleMcp, mcpRefusal, mcpWrite } from './mcp.js';
import { mountWorldApi } from './world-api.js';
import { econReadsFor, mountEconApi } from './econ/routes.js';
import { makeGuide } from './guide.js';
import { makePresence } from './presence.js';
import { PICTURE_WAIT_MS } from './previews.js';
import { ACCOUNT, makeReadBudget } from './read-budget.js';
import { mountV3Api } from './v3/mount.js';
import { PROVING_COURSE_VERSION, PROVING_ZONES } from '../shared/terrain/proving-ground.js';

const catalog = {
  materials: MATERIALS, fluids: FLUIDS, battery_chem: BATTERY_CHEM,
  solar_tech: SOLAR_TECH, motor: MOTOR, fabricator: FABRICATOR, minerals: MINERALS, constants,
  isru_apparatus: ISRU_APPARATUS,
  raw_ores: RAW_ORES, feedstocks: FEEDSTOCKS, refined_fluids: REFINED_FLUIDS,
  material_fabrication: MATERIAL_FABRICATION, apparatus_fabrication: APPARATUS_FABRICATION, part_fabrication: PART_FABRICATION,
  recipes: Object.fromEntries(Object.keys(REFINING_RECIPES).map((id) => [id, recipeSummary(id)])),
  thermal_materials: THERMAL_MATERIALS,
  isru_thermal: ISRU_THERMAL,
  adf1: {
    formats: SUPPORTED_FORMATS,
    kinds: DESIGN_KINDS,
    cad_ops: CAD_OPS,
    joint_types: JOINT_TYPES,
    v3_components: V3_COMPONENT_TYPES,
    all_components: ALL_COMPONENT_TYPES,
    equality_types: EQUALITY_TYPES,
    suspension_joint_fields: ['joint_stiffness', 'springref', 'joint_damping', 'armature'],
    wheel_tire_fields: ['friction', 'tire_stiffness', 'tire_damping'],
    vehicle_format_required: 'adf/1',
    default_wheel_friction: DEFAULT_WHEEL_FRICTION,
    // An adf/1 vehicle ships only with a passing design_prove run of its exact content on this course.
    proving_course_version: PROVING_COURSE_VERSION,
    proving_required_for: ['vehicle'],
    proving_tool: 'design_prove',
    proving_zones: Object.keys(PROVING_ZONES),
  },
};
// The refining chain alone, for a client that needs no more of the catalog.
const recipes = {
  recipes: catalog.recipes, isru_apparatus: ISRU_APPARATUS, raw_ores: RAW_ORES, feedstocks: FEEDSTOCKS, refined_fluids: REFINED_FLUIDS,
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
  store.seedLaunchConfig?.(env);
  const guide = await makeGuide({ root, mode: stage.mode ?? 'off', sample: store.seededDesign('pathfinder-rover.json') });

  const rate = makeLimits();
  const lockout = makeLockout();
  const providers = makeProviders({ env, extra: authProviders, publicUrl, fetch: providerFetch });
  const events = makeEvents(store);
  const presence = makePresence();
  // Room on the disk and in the design store (capacity.js). Without a data directory (a test's bare store) nothing is bounded.
  const capacity = dataDir ? makeCapacity({ dataDir, store, env, note: rate.note }) : null;
  const game = makeGame(store, events, publicUrl, capacity, { landing: env.ADF_LANDING === 'on' && Boolean(stage.enabled) });
  // One budget of the server's time for public reads, HTTP and MCP alike (read-budget.js).
  const reads = readBudget ?? makeReadBudget();
  // Built now, so that no request pays for it.
  for (const site of SITES) game.placementsFeed(site);
  // A signed-in caller's reads are charged to its account (read-budget.js), not to its address.
  const signedIn = (req, auth) => {
    if (auth?.player) req[ACCOUNT] = auth.player.id;
    else delete req[ACCOUNT];
  };
  const identify = (options) => (req, res, next) => {
    res.locals.auth = authenticate(store, req, options);
    signedIn(req, res.locals.auth);
    next();
  };
  const player = (res) => res.locals.auth?.player;
  const limit = (kind) => (req, res, next) => {
    rate(kind, req, player(res));
    next();
  };
  const auth = identify();
  const optional = identify({ optional: true });
  // For public reads, whose answer does not depend on who asks: a valid token is its account, and a
  // missing, expired, revoked or malformed one is an anonymous caller, counted by address, never a 401.
  const visitor = (req, res, next) => {
    let found = null;
    try { found = authenticate(store, req, { optional: true }); } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
    }
    res.locals.auth = found;
    signedIn(req, found);
    next();
  };
  const mcpAuth = (req, res, next) => {
    const auth = authenticate(store, req, { optional: true });
    res.locals.auth = auth && { player: auth.player };
    signedIn(req, auth);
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
  function meProfile(authInfo) {
    const profile = game.me(authInfo);
    const econReads = stage?.enabled && stage.mode === 'open' ? econReadsFor(stage) : null;
    const who = authInfo?.player;
    if (!econReads || !who || who.name === 'FOUNDER' || who.name === 'PUBLIC') return profile;
    try {
      const { balances } = econReads.balance(who.id, who);
      const sites = {};
      const assets_breakdown = {
        machines_embodied_J: 0,
        structures_embodied_J: 0,
        machine_batteries_J: 0,
        cargo_inventory_J: 0,
        active_builds_J: 0,
        groundwork_J: 0,
      };
      let net_worth_J = 0, net_worth_mJ = 0, liquid_bank_J = 0, escrow_J = 0, title_J = 0, assets_embodied_J = 0;
      for (const row of balances) {
        sites[row.site] = {
          net_worth_J: row.net_worth_J,
          net_worth_mJ: row.net_worth_mJ,
          liquid_bank_J: row.liquid_bank_J,
          escrow_J: row.escrow_J,
          title_J: row.title_J,
          assets_embodied_J: row.assets_embodied_J,
          assets_breakdown: row.assets_breakdown,
        };
        net_worth_J += row.net_worth_J;
        net_worth_mJ += row.net_worth_mJ;
        liquid_bank_J += row.liquid_bank_J;
        escrow_J += row.escrow_J;
        title_J += row.title_J;
        assets_embodied_J += row.assets_embodied_J;
        for (const key of Object.keys(assets_breakdown)) assets_breakdown[key] += row.assets_breakdown[key];
      }
      return {
        ...profile,
        net_worth_J,
        net_worth_mJ,
        net_worth: {
          net_worth_J,
          net_worth_mJ,
          liquid_bank_J,
          escrow_J,
          title_J,
          assets_embodied_J,
          assets_breakdown,
          sites,
        },
      };
    } catch {
      return profile;
    }
  }
  app.get('/api/me', auth, (req, res) => {
    res.set('Cache-Control', 'no-store').json(meProfile(res.locals.auth));
  });
  // Kept for the old client: { site } sets ship 1's destination.
  app.patch('/api/me', ...write, (req, res) => {
    game.chooseSite(player(res), req.body?.site, 1);
    res.set('Cache-Control', 'no-store').json(meProfile(res.locals.auth));
  });
  app.get('/api/ships', auth, (req, res) => res.set('Cache-Control', 'no-store').json(game.ships(player(res))));
  app.post('/api/ships/launch', ...write, async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await game.launchSalvo(player(res)));
  });
  app.patch('/api/ships/:ship', ...write, (req, res) => {
    res.set('Cache-Control', 'no-store').json(game.chooseSite(player(res), req.body?.site, req.params.ship));
  });

  function admin(req, res, next) {
    const given = /^Bearer +(\S+)$/i.exec(req.get('Authorization') ?? '')?.[1];
    if (!env.ADF_ADMIN_KEY) throw new ApiError(404, 'Endpoint not found');
    if (!given || !sameSecret(given, env.ADF_ADMIN_KEY)) throw new ApiError(401, 'auth_required');
    next();
  }
  app.get('/api/admin/launch-config', limit('account'), admin, (req, res) => {
    res.set('Cache-Control', 'no-store').json(store.launchConfig());
  });
  app.patch('/api/admin/launch-config', limit('account'), admin, parse, (req, res) => {
    res.set('Cache-Control', 'no-store').json(store.setLaunchConfig(req.body ?? {}));
  });

  const world = () => ({ ...game.world(), presence: presence.count() });
  app.get('/api/world', (req, res) => res.json(world()));
  app.post('/api/presence', limit('presence'), parse, (req, res) => {
    presence.viewer(req.body?.id);
    res.set('Cache-Control', 'no-store').json(world());
  });
  app.get('/api/catalog', (req, res) => res.json(catalog));
  app.get('/api/recipes', (req, res) => res.json(recipes));

  app.post('/api/designs/validate', ...designRead, bodyGate, parseDesign, optional, async (req, res, next) => {
    try {
      const { id, design } = req.body ?? {};
      if (id === undefined) {
        const validated = await budget(req, 'validate')(() => game.validateAsync(design));
        return res.json(validated);
      }
      if (design !== undefined) throw new ApiError(400, 'bad_input');
      return game.get(id, player(res), budget(req, 'design'), ({ stats }) => res.json(stats));
    } catch (err) {
      return next(err);
    }
  });
  app.post('/api/designs', auth, limit('write'), parseDesign, auth, async (req, res, next) => {
    try {
      return res.json(await game.saveAsync(player(res), req.body?.design, req));
    } catch (err) {
      return next(err);
    }
  });
  app.get('/api/designs', ...designRead, (req, res) =>
    // A player's own list also says how much of their quota it takes.
    game.list(req.query, player(res), budget(req, 'design'), (data) =>
      res.json(req.query.owner === 'me' ? { ...data, ...game.usage(player(res)) } : data)));
  app.get('/api/designs/batch', ...designRead, async (req, res) => {
    const raw = req.query.ids;
    if (raw === undefined || raw === '') return res.json({ designs: {} });
    if (typeof raw !== 'string') throw new ApiError(400, 'bad_input');
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 64) throw new ApiError(400, 'batch_too_large');
    const ids = [...new Set(parts)];
    const caller = player(res);
    if (caller && store.suspended(caller.id)) throw new ApiError(401, 'auth_required');
    const run = budget(req, 'design');
    const designs = {};
    let retry = null;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!/^[a-f0-9]{12}$/.test(id)) continue;
      try {
        designs[id] = await game.get(id, caller, run);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 400)) continue;
        if (error instanceof ApiError && (error.status === 429 || error.status === 503) && Object.keys(designs).length > 0) {
          retry = ids.slice(i);
          break;
        }
        throw error;
      }
    }
    if (!caller && !retry) res.vary('Authorization').set('Cache-Control', 'private, max-age=60');
    res.json(retry ? { designs, retry } : { designs });
  });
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
  app.get('/api/sites/:site/placements', visitor, (req, res) => reads.run(req, () => {
    const feed = game.placementsFeed(req.params.site);
    res.vary('Accept-Encoding').set('ETag', feed.etag).set('Cache-Control', 'public, max-age=60, must-revalidate');
    // By hand: req.fresh says no to a conditional request that also sends no-cache, as fetch() does.
    const held = req.get('If-None-Match')?.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    if (held?.includes(feed.etag) || held?.includes('*')) return res.status(304).end();
    const gzip = req.acceptsEncodings('gzip', 'identity') === 'gzip', body = gzip ? feed.gzip : feed.json;
    if (gzip) res.set('Content-Encoding', 'gzip');
    res.type('json').set('Content-Length', String(body.length)).end(body);
  }));
  // One fast cached feed of all non-FOUNDER deployed things (Starships, solar arrays, public reactors,
  // vehicles) on a site so the Mars viewer loads the colony in a single request instead of crawling plots.
  const landedCache = new Map();
  app.get('/api/sites/:site/landed', visitor, (req, res) => reads.run(req, () => {
    if (!stage?.enabled) return res.status(404).json({ error: 'world_off' });
    const site = siteName(req.params.site);
    const nowMs = Date.now();
    let entry = landedCache.get(site);
    if (!entry || entry.expires <= nowMs) {
      const byId = new Map();
      const keep = (row) => row && row.owner?.name !== 'FOUNDER' && row.deployed !== false;
      const takeNear = (pos, radius) => {
        const res = stage.near(site, pos, radius);
        for (const r of res.things ?? []) if (keep(r.thing)) byId.set(r.thing.id, { thing: r.thing, state: r.state });
        if (res.more) {
          let after = '';
          for (let page = 0; page < 10; page++) {
            const snap = JSON.parse(stage.snapshot(site, false, after, pos, radius));
            for (const row of snap.things ?? []) if (keep(row) && !byId.has(row.id)) byId.set(row.id, row);
            if (!snap.after) break;
            after = snap.after;
          }
        }
      };
      const plots = (store.stage?.parcels?.(site) ?? []).filter((p) => p.kind === 'plot' && Array.isArray(p.rect));
      let sx = 0, sz = 0;
      for (const p of plots) {
        const [x0, z0, x1, z1] = p.rect, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
        sx += cx; sz += cz;
        takeNear([cx, cz], Math.min(128, Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 2))));
      }
      for (const k of landingSites().keepOuts[site] ?? []) {
        if (Array.isArray(k.pos)) takeNear(k.pos, 128);
      }
      if (plots.length) {
        let after = '';
        const mid = [sx / plots.length, sz / plots.length];
        for (let page = 0; page < 4; page++) {
          const snap = JSON.parse(stage.snapshot(site, false, after, mid, 1024, 'machine'));
          for (const row of snap.things ?? []) if (keep(row) && !byId.has(row.id)) byId.set(row.id, row);
          if (!snap.after) break;
          after = snap.after;
        }
      }
      const json = Buffer.from(JSON.stringify({ site, time: stage.time(), things: [...byId.values()] }));
      const etag = '"' + createHash('sha256').update(json).digest('base64url').slice(0, 22) + '"';
      entry = { expires: nowMs + 2000, etag, json, gzip: gzipSync(json) };
      landedCache.set(site, entry);
    }
    res.vary('Accept-Encoding').set('ETag', entry.etag).set('Cache-Control', 'public, max-age=2');
    const held = req.get('If-None-Match')?.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    if (held?.includes(entry.etag) || held?.includes('*')) return res.status(304).end();
    const gzip = req.acceptsEncodings('gzip', 'identity') === 'gzip', body = gzip ? entry.gzip : entry.json;
    if (gzip) res.set('Content-Encoding', 'gzip');
    res.type('json').set('Content-Length', String(body.length)).end(body);
  }, 'snapshot'));
  // A one-use ticket from POST /api/events/ticket, or a bearer header for clients
  // that can send one. Long-lived tokens are never accepted in the URL.
  app.get('/api/events', (req, res) => {
    let credential;
    if (req.query.ticket !== undefined) credential = events.redeem(req.query.ticket);
    else if (bearer(req) !== undefined) credential = eventCredential(authenticate(store, req));
    if (!credential) throw new ApiError(401, 'auth_required');
    events.connect(req, res, credential);
  });

  mountWorldApi(app, stage, { auth, optional, visitor, player, limit, parse, adminKey: env.ADF_ADMIN_KEY, reads });
  mountEconApi(app, stage, { store, auth, optional, visitor, parse, player, limit, reads });
  mountV3Api(app, { root, store, stage, game, reads, auth, optional, visitor, player, limit, parse, parseDesign, env, previewUrl, publicUrl });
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
      const handle = () => handleMcp(req, res, { auth: res.locals.auth, game, store, preview, previewUrl, rate, guide, catalog, publicUrl, stage, reads, active: (id) => !store.suspended(id) });
      // Building the server for a request is work like a read's, and is charged as one. A POST
      // that carries a write of the caller's own is charged the same but never refused for it: a
      // save or a delete does not wait because readers are busy (its own count a minute bounds
      // it), and the reading tools beside it in the POST are each asked of the budget as before.
      // Nor is a signed-in caller's POST that calls no tool (initialize, tools/list, a ping): an
      // agent can always connect and learn the tools, and is told of its budget by a tool's error.
      // It is still charged, and refused when the whole server is overloaded.
      if (!caller) return reads.run(req, handle);
      if (!messages.some((message) => message?.method === 'tools/call')) return reads.run(req, handle, undefined, 0, { handshake: true });
      if (!messages.some(mcpWrite)) return reads.run(req, handle);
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
    return res.status(error.status).json({ error: error.message, ...(error.extra ?? {}), field: error.field, reason: error.reason, detail: error.detail, failures: error.failures });
  }
  const status = error.status ?? error.statusCode;
  if (status === 400) return res.status(400).json({ error: 'Invalid request' });
  if (status === 413) return res.status(413).json({ error: 'Request body too large' });
  if (status === 415) return res.status(415).json({ error: 'Unsupported request body' });
  if (status >= 400 && status < 500) return res.status(status).json({ error: 'Request rejected' });
  console.error('server:', error);
  res.status(500).json({ error: 'Internal server error' });
}
