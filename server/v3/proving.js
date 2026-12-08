// V3.5 Stage 3: the proving ground on the server (docs/V35_CONTRACT.md 3.2).
//
// Mounts:
//   - HTTP:
//       GET    /api/v3/proving/course              the course: version, bounds, zones
//       GET    /api/v3/proving/vehicles            saved adf/1 vehicles the caller may prove or drive
//       POST   /api/v3/proving/run                 headless proving run of { id } or { design }
//       GET    /api/v3/proving/proof/:designId     the latest proof of a design, replay included
//       POST   /api/v3/proving/session             a live, drivable proving bubble
//       DELETE /api/v3/proving/session/:bubbleId   end it
//   - WebSockets (orch2-physics.js): /ws/v3/poses/proving_<id> (poses + proving_sdf_edit),
//       /ws/v3/ctrl/proving_<id> or /ws/v3/control/proving_<id> (JSON manual drive)
//   - MCP tool: design_prove
//
// A proving run and a proving session never write to the world: no econ_meter, world_voxels or
// world_things rows. A run writes one design_proofs row; a session edits its own copy of the course.

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ApiError, refusal } from '../input.js';
import { validateIncomingDesignAsync } from '../design-input.js';
import { terrainPatchToWorkerCfg } from '../physics-bridge.js';
import { estimateShapeVoxels } from '../../shared/voxels.js';
import {
  PROVING_BOUNDS,
  PROVING_COURSE_VERSION,
  PROVING_GRAVITY_MS2,
  PROVING_ZONES,
  createProvingGroundSite,
  getProvingCourseSummary,
} from '../../shared/terrain/proving-ground.js';
import { getPhysicsBridge } from './orch2-physics.js';

export const MCP_WRITES = ['design_prove'];

export const MAX_PROVING_SESSIONS = 4;
export const PROVING_SESSION_IDLE_MS = 5 * 60_000;
const MAX_PROVING_RUNS = 4;
const RUN_TIMEOUT_MS = 30_000;
const REPLAY_HZ = 10;
// A stored replay above this is thinned (every other frame) until it fits.
const MAX_REPLAY_BYTES = 1_500_000;
// One worker edit is a scoop's bite: a bigger one is not a scoop's and is not applied.
const MAX_SESSION_EDIT_VOXELS = 4096;
const MAX_VEHICLES_LISTED = 200;

// ---------------------------------------------------------------------------
// The course (one terrain patch for every headless run)
// ---------------------------------------------------------------------------

let baseTerrain = null;
/** The Stage 1 physics patch of the untouched course, as the worker reads it: built once. */
export function provingBaseTerrain() {
  if (!baseTerrain) {
    const patch = createProvingGroundSite().extractPatch();
    const cfg = terrainPatchToWorkerCfg(patch);
    if (!cfg) throw new Error('proving terrain patch is malformed');
    const center = Array.isArray(patch.origin) && patch.origin.length >= 2 ? [patch.origin[0], patch.origin[1]] : [0, 0];
    baseTerrain = { cfg, center };
  }
  return baseTerrain;
}

function courseInfo() {
  return {
    ...getProvingCourseSummary(),
    course_version: PROVING_COURSE_VERSION,
    gravity_ms2: PROVING_GRAVITY_MS2,
    bounds: PROVING_BOUNDS,
    zones: PROVING_ZONES,
    required_for: ['vehicle'],
    replay_hz: REPLAY_HZ,
    max_sessions: MAX_PROVING_SESSIONS,
    session_idle_s: PROVING_SESSION_IDLE_MS / 1000,
  };
}

// ---------------------------------------------------------------------------
// Headless runs
// ---------------------------------------------------------------------------

const requiresProof = (design) => design?.format === 'adf/1' && design?.kind === 'vehicle';

function provingRefusal(err) {
  if (err instanceof ApiError) return err;
  const msg = String(err?.message ?? err);
  if (msg.includes('no_online_') || msg.includes('not connected') || msg === 'bridge_closed') {
    return refusal(503, 'physics_unavailable', { reason: 'no physics worker is online to run the proving ground; call again later', retryAfter: 30 });
  }
  if (msg.includes('RPC timeout')) return refusal(503, 'physics_unavailable', { reason: 'the proving run timed out on the physics worker', retryAfter: 10 });
  return refusal(502, 'proving_failed', { reason: msg.slice(0, 300) });
}

// A replay small enough to store and serve: frames thinned (every other one) until it fits.
function storableReplay(replay) {
  if (!replay || typeof replay !== 'object') return null;
  let out = replay;
  let frames = Array.isArray(replay.frames) ? replay.frames : null;
  while (frames && frames.length > 2 && Buffer.byteLength(JSON.stringify(out)) > MAX_REPLAY_BYTES) {
    frames = frames.filter((_, i) => i % 2 === 0);
    const hz = Number(out.hz ?? out.replay_hz);
    out = { ...out, frames, thinned: true, ...(Number.isFinite(hz) && hz > 0 && { hz: hz / 2 }) };
  }
  return out;
}

function previewsFor(id, publicUrl, previewUrl) {
  const base = typeof publicUrl === 'function' ? publicUrl() : '';
  const views = ['iso', 'side', 'front', 'top'];
  return {
    previews: Object.fromEntries(views.map((view) => [view, `${base}/render.html?id=${id}&view=${view}`])),
    ...(typeof previewUrl === 'function' && { preview_urls: Object.fromEntries(views.map((view) => [view, previewUrl(id, view)])) }),
  };
}

const runsInFlight = new Set();

/**
 * Validate an adf/1 vehicle, run it over the proving course on a worker, store the proof and
 * answer { passed, can_ship, design_id, content_hash, course_version, wall_ms, summary, checks,
 * replay, failures, previews }. `can_ship` is the design's whole shipping verdict when `game` is
 * given and the design is stored; else whether the proof alone allows it.
 */
export async function executeProvingRun({ store, bridge, design, game = null, publicUrl = null, previewUrl = null, who = null, stages = null }) {
  if (!design || typeof design !== 'object' || Array.isArray(design)) throw refusal(400, 'bad_input', { field: 'design', reason: 'expected a design object' });
  if (design.format !== 'adf/1') {
    throw refusal(400, 'bad_input', { field: 'design', reason: 'design_prove runs adf/1 designs; adf/0 designs are grandfathered and ship without a proof' });
  }
  if (design.kind !== 'vehicle') {
    throw refusal(400, 'bad_input', { field: 'design', reason: 'design_prove runs vehicles; adf/1 structures, machines and flyers ship without a proof' });
  }
  const entry = await validateIncomingDesignAsync(design);
  if (!entry.stats?.ok) {
    throw refusal(400, 'invalid_design', { field: 'design', reason: entry.stats?.errors?.[0] ?? 'the design fails validation' });
  }
  const { id, json, stats } = entry;
  const content_hash = createHash('sha256').update(json).digest('hex');
  if (!bridge?.runProving) throw provingRefusal(new Error('no_online_physics_worker'));
  if (runsInFlight.size >= MAX_PROVING_RUNS) throw refusal(503, 'overloaded', { reason: 'too many proving runs at once', retryAfter: 2 });
  const key = who ?? content_hash;
  if (runsInFlight.has(key)) throw refusal(429, 'proving_busy', { reason: 'one proving run at a time; wait for the last to finish', retryAfter: 2 });
  runsInFlight.add(key);
  let reply;
  const started = Date.now();
  try {
    const { cfg } = provingBaseTerrain();
    reply = await bridge.runProving({
      design: JSON.parse(json),
      link_physics: stats.v3?.links_physics ?? null,
      terrain: cfg,
      course_version: PROVING_COURSE_VERSION,
      zones: PROVING_ZONES,
      seed: 0,
      replay_hz: REPLAY_HZ,
      ...(Array.isArray(stages) ? { stages } : {}),
    }, { timeoutMs: RUN_TIMEOUT_MS });
  } catch (err) {
    throw provingRefusal(err);
  } finally {
    runsInFlight.delete(key);
  }
  if (reply.course_version && reply.course_version !== PROVING_COURSE_VERSION) {
    throw refusal(502, 'proving_failed', { reason: `worker ran course ${reply.course_version}, server expects ${PROVING_COURSE_VERSION}` });
  }
  const passed = reply.passed === true;
  const wall_ms = Number.isFinite(reply.wall_ms) ? reply.wall_ms : Date.now() - started;
  const summary = reply.summary ?? null, checks = reply.checks ?? {}, failures = Array.isArray(reply.failures) ? reply.failures : [];
  const replay = storableReplay(reply.replay);
  store.saveDesignProof({
    design_id: id, content_hash, course_version: PROVING_COURSE_VERSION, passed,
    metrics: { summary, checks, failures, worker_id: reply.worker_id ?? null, arch: reply.arch ?? null },
    replay, proved_at: new Date().toISOString(), wall_ms,
  });
  // The whole shipping verdict (packing and plot too), for a stored design or the draft.
  let can_ship = passed;
  const check = store.designSummary?.(id) ? game?.canShip?.(id) : game?.canShipDraft?.(id, design, stats);
  if (check) can_ship = check.can_ship;
  return {
    passed, can_ship, design_id: id, content_hash, course_version: PROVING_COURSE_VERSION, wall_ms,
    summary, checks, replay, failures, ...previewsFor(id, publicUrl, previewUrl),
  };
}

/** What an MCP client is told: the proof without its replay frames, which proof_url serves. */
function compactRun(run) {
  const { replay, ...rest } = run;
  const frames = Array.isArray(replay?.frames) ? replay.frames.length : 0;
  const { frames: _drop, ...replayMeta } = replay && typeof replay === 'object' ? replay : {};
  return { ...rest, replay: replay ? replayMeta : null, replay_frames: frames, proof_url: '/api/v3/proving/proof/' + run.design_id };
}

// ---------------------------------------------------------------------------
// Interactive sessions
// ---------------------------------------------------------------------------

// bubble_id -> { bubble_id, design_id, owner_id, site, bridge, timer, created_at_ms, last_seen_ms }
const sessions = new Map();

function sessionInfo(s) {
  return {
    bubble_id: s.bubble_id, design_id: s.design_id, course_version: PROVING_COURSE_VERSION,
    ws_pose_path: `/ws/v3/poses/${s.bubble_id}`, ws_ctrl_path: `/ws/v3/ctrl/${s.bubble_id}`,
    idle_timeout_s: PROVING_SESSION_IDLE_MS / 1000, created_at_ms: s.created_at_ms,
    spawn: s.spawn,
  };
}

const PROVING_DISCONNECTED_IDLE_MS = 15_000;

function armIdle(s) {
  clearTimeout(s.timer);
  const nowMs = Date.now();
  const entry = s.bridge.provingBubbles?.get(s.bubble_id);
  const clients = s.bridge.provingClientCount?.(s.bubble_id) ?? 0;
  let wait;
  if (clients === 0 && entry?.ever_connected) {
    const sinceDisconnect = entry.last_client_ms ?? s.created_at_ms;
    wait = Math.max(1000, sinceDisconnect + PROVING_DISCONNECTED_IDLE_MS - nowMs);
  } else {
    const last = Math.max(s.last_seen_ms, entry?.last_activity_ms ?? 0);
    wait = Math.min(PROVING_DISCONNECTED_IDLE_MS, Math.max(1000, last + PROVING_SESSION_IDLE_MS - nowMs));
  }
  s.timer = setTimeout(() => {
    const cur = s.bridge.provingBubbles?.get(s.bubble_id);
    const activeClients = s.bridge.provingClientCount?.(s.bubble_id) ?? 0;
    const t = Date.now();
    if (cur && activeClients === 0 && cur.ever_connected && t - (cur.last_client_ms ?? s.created_at_ms) >= PROVING_DISCONNECTED_IDLE_MS) {
      endSession(s.bubble_id, 'client_disconnected').catch(() => {});
      return;
    }
    const seen = Math.max(s.last_seen_ms, cur?.last_activity_ms ?? 0);
    if (cur && t - seen < PROVING_SESSION_IDLE_MS) return armIdle(s);
    endSession(s.bubble_id, 'idle_timeout').catch(() => {});
  }, wait);
  s.timer.unref?.();
}

async function endSession(bubbleId, reason = 'closed') {
  const s = sessions.get(bubbleId);
  if (!s) return false;
  sessions.delete(bubbleId);
  clearTimeout(s.timer);
  await s.bridge.closeProvingBubble?.(bubbleId, reason).catch(() => {});
  return true;
}

/**
 * Apply a session bubble's dig edits to the session's own course and tell its pose clients
 * which 0.25 m SDF chunks changed (`proving_sdf_edit`, chunks as voxels.exportChunk gives them).
 */
function applySessionEdits(s, receipt) {
  s.last_seen_ms = Math.max(s.last_seen_ms, Date.now());
  const edits = receipt?.voxel_edits ?? [];
  if (!edits.length) return;
  const touched = new Set();
  let removed = 0, placed = 0;
  for (const edit of edits) {
    const spec = edit?.spec;
    if (!spec || typeof spec !== 'object') continue;
    let shapeSpec = null;
    if (spec.shape === 'box') {
      if (!Array.isArray(spec.min) || !Array.isArray(spec.max) || spec.min.length < 3 || spec.max.length < 3) continue;
      if (![...spec.min.slice(0, 3), ...spec.max.slice(0, 3)].every(Number.isFinite)) continue;
      shapeSpec = { shape: 'box', min: spec.min.slice(0, 3), max: spec.max.slice(0, 3) };
      if (estimateShapeVoxels(shapeSpec) > MAX_SESSION_EDIT_VOXELS) continue;
      const inside = (v) => v[0] >= PROVING_BOUNDS.minX && v[0] <= PROVING_BOUNDS.maxX && v[2] >= PROVING_BOUNDS.minZ && v[2] <= PROVING_BOUNDS.maxZ;
      if (!inside(shapeSpec.min) || !inside(shapeSpec.max)) continue;
    } else if (spec.shape === 'cylinder') {
      const { x, z, radius, y0, y1 } = spec;
      if (![x, z, radius, y0, y1].every(Number.isFinite) || radius <= 0 || y1 <= y0) continue;
      shapeSpec = { shape: 'cylinder', x, z, radius, y0, y1 };
      if (estimateShapeVoxels(shapeSpec) > MAX_SESSION_EDIT_VOXELS) continue;
      if (
        x - radius < PROVING_BOUNDS.minX || x + radius > PROVING_BOUNDS.maxX ||
        z - radius < PROVING_BOUNDS.minZ || z + radius > PROVING_BOUNDS.maxZ
      ) continue;
    } else {
      continue;
    }
    const result = edit.op === 'place' ? s.site.voxels.placeRegion(shapeSpec) : s.site.voxels.digRegion(shapeSpec);
    removed += result.removedCount ?? 0;
    placed += result.placedCount ?? 0;
    for (const key of result.touchedChunks ?? []) touched.add(key);
  }
  if (!touched.size) return;
  const chunks = [...touched].map((key) => {
    const [cx, cy, cz] = key.split(',').map(Number);
    return s.site.voxels.exportChunk(cx, cy, cz) ?? { cx, cy, cz, rev: 0, b64: null };
  });
  s.bridge.broadcastProvingEvent?.(s.bubble_id, {
    type: 'proving_sdf_edit', t_ms: receipt.t_end_ms ?? null, removed, placed, chunks,
  });
}

function findZone(name) {
  if (!name || typeof name !== 'string') return PROVING_ZONES.settle_pad;
  if (PROVING_ZONES[name] && Array.isArray(PROVING_ZONES[name].spawn)) return PROVING_ZONES[name];
  for (const group of Object.values(PROVING_ZONES)) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    if (group[name] && Array.isArray(group[name].spawn)) return group[name];
    for (const sub of Object.values(group)) {
      if (sub && typeof sub === 'object' && sub.id === name && Array.isArray(sub.spawn)) return sub;
    }
  }
  return PROVING_ZONES.settle_pad;
}

async function reclaimDisconnectedSession() {
  const nowMs = Date.now();
  let victim = null;
  let victimTs = Infinity;
  for (const s of sessions.values()) {
    const clients = s.bridge.provingClientCount?.(s.bubble_id) ?? 0;
    if (clients > 0) continue;
    const entry = s.bridge.provingBubbles?.get(s.bubble_id);
    const abandoned = Boolean(entry?.ever_connected) || (nowMs - s.created_at_ms >= PROVING_DISCONNECTED_IDLE_MS);
    if (!abandoned) continue;
    const ts = entry?.last_client_ms ?? s.created_at_ms;
    if (ts < victimTs) {
      victim = s;
      victimTs = ts;
    }
  }
  if (!victim) return false;
  return endSession(victim.bubble_id, 'reclaimed_disconnected');
}

async function openSession({ bridge, design, design_id, links_physics, owner_id = null, zone = 'settle_pad' }) {
  while (sessions.size >= MAX_PROVING_SESSIONS) {
    const freed = await reclaimDisconnectedSession();
    if (!freed) {
      throw refusal(503, 'proving_sessions_full', { reason: `at most ${MAX_PROVING_SESSIONS} live proving sessions at once`, retryAfter: 30 });
    }
  }
  const zoneDef = findZone(zone);
  const spawnXZ = Array.isArray(zoneDef.spawn) ? [...zoneDef.spawn] : [0, 0];
  const heading = Number.isFinite(zoneDef.heading_deg) ? zoneDef.heading_deg : 0;
  // Each session digs its own copy of the course: one player's trench is not another's.
  const site = createProvingGroundSite();
  const patch = site.extractPatch();
  const terrain = terrainPatchToWorkerCfg(patch);
  if (!terrain) throw refusal(500, 'proving_failed', { reason: 'proving terrain patch is malformed' });
  const center = Array.isArray(patch.origin) ? [patch.origin[0], patch.origin[1]] : [0, 0];
  const bubble_id = 'proving_' + randomBytes(12).toString('hex');
  const s = {
    bubble_id, design_id, owner_id, site, bridge, timer: null, spawn: { pos: spawnXZ, heading_deg: heading, zone: zoneDef.id ?? zone },
    created_at_ms: Date.now(), last_seen_ms: Date.now(),
  };
  // Reserved before the worker is asked, so concurrent requests cannot pass the cap together.
  sessions.set(bubble_id, s);
  try {
    await bridge.openProvingBubble({
      bubbleId: bubble_id, design, links_physics, terrain, center, pos: spawnXZ, heading,
      onCheckpoint: (receipt) => applySessionEdits(s, receipt),
    });
  } catch (err) {
    sessions.delete(bubble_id);
    throw provingRefusal(err);
  }
  if (!sessions.has(bubble_id)) {
    await bridge.closeProvingBubble?.(bubble_id, 'closed').catch(() => {});
    throw refusal(409, 'proving_session_closed', { reason: 'the session ended while it was opening' });
  }
  armIdle(s);
  return sessionInfo(s);
}

// ---------------------------------------------------------------------------
// Vehicles a caller may prove or drive
// ---------------------------------------------------------------------------

function listVehicles(store, game, viewerId) {
  const rows = store.designs({ limit: 1000, offset: 0 }, viewerId ?? undefined);
  const proved = store.listProvedDesignIds(PROVING_COURSE_VERSION);
  const out = [];
  for (const row of rows) {
    let summary = null;
    try { summary = row.summary_json ? JSON.parse(row.summary_json) : null; } catch { summary = null; }
    let format = summary?.format, kind = summary?.kind, name = summary?.name, mass_kg = summary?.mass_kg ?? null;
    if (!format) {
      // A summary stored before summaries named their format: the design's bytes say.
      const json = store.designJson(row.id);
      if (!json || !json.includes('"format":"adf/1"')) continue;
      try {
        const d = JSON.parse(json);
        ({ format, kind } = d);
        name ??= d.name;
      } catch { continue; }
    }
    if (format !== 'adf/1' || kind !== 'vehicle') continue;
    const ship = game?.canShip?.(row.id) ?? null;
    out.push({
      id: row.id, name, owner: { id: row.owner_id, name: row.owner_name }, mass_kg,
      can_ship: ship ? ship.can_ship : null, proved: proved.has(row.id), course_version: PROVING_COURSE_VERSION,
      published: Boolean(row.published), updated_at: row.updated_at,
    });
    if (out.length >= MAX_VEHICLES_LISTED) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export function mountRoutes(app, ctx) {
  const { stage, store, game, auth, visitor, player, limit, parse, parseDesign, reads, publicUrl, previewUrl } = ctx;
  const bridgeOf = () => ctx.bridge ?? getPhysicsBridge(stage);
  const bodyParser = parseDesign ?? parse;
  const caller = (res) => (player ? player(res) : res.locals?.auth?.player) ?? null;
  const noStore = (res) => res.set('Cache-Control', 'no-store');
  const read = (kind) => [
    ...(visitor ? [visitor] : []),
    ...(limit ? [limit('worldRead')] : []),
    (req, res) => {
      const run = () => noStore(res).json(kind.fn(req, res));
      return reads ? reads.run(req, run, kind.budget) : run();
    },
  ];
  const writeChain = (bodyParser, kind = 'write') => [
    ...(auth ? [auth] : []),
    ...(limit ? [limit(kind)] : []),
    ...(bodyParser ? [bodyParser] : []),
    ...(auth ? [auth] : []),
  ];
  // The design a caller names: a stored one they may read, or one given inline.
  const designFor = async (body, who) => {
    const id = body?.id ?? body?.design_id;
    const design = body?.design;
    if ((id === undefined) === (design === undefined)) throw refusal(400, 'bad_input', { field: 'design', reason: 'give either id or design' });
    if (id !== undefined) {
      if (typeof id !== 'string' || !/^[a-f0-9]{12}$/.test(id)) throw refusal(400, 'bad_input', { field: 'id', reason: 'expected a 12-character design id' });
      return (await game.get(id, who, (fn) => fn())).design;
    }
    return design;
  };

  app.get('/api/v3/proving/course', ...read({ budget: 'design', fn: () => courseInfo() }));

  app.get('/api/v3/proving/vehicles', ...read({
    budget: 'design',
    fn: (req, res) => {
      const who = caller(res);
      if (who && store.suspended?.(who.id)) throw new ApiError(401, 'auth_required');
      return { course_version: PROVING_COURSE_VERSION, vehicles: listVehicles(store, game, who?.id) };
    },
  }));

  app.post('/api/v3/proving/run', ...writeChain(bodyParser), async (req, res) => {
    const who = caller(res);
    if (!who) throw new ApiError(401, 'auth_required');
    const design = await designFor(req.body, who);
    const run = await executeProvingRun({ store, bridge: bridgeOf(), design, game, publicUrl, previewUrl, who: who.id });
    noStore(res).json(run);
  });

  app.get('/api/v3/proving/proof/:designId', ...read({
    budget: 'design',
    fn: (req, res) => {
      const id = req.params.designId;
      if (!/^[a-f0-9]{12}$/.test(id) && !/^[a-f0-9]{64}$/.test(id)) throw new ApiError(400, 'Invalid design id');
      const proof = store.getDesignProof(id, req.query.course_version ? String(req.query.course_version) : null);
      if (!proof) throw new ApiError(404, 'no_proof');
      // A proof shows how a design moves: only for a design the caller may read.
      const who = caller(res);
      if (!store.design(proof.design_id, who?.id)) throw new ApiError(404, 'no_proof');
      return { ...proof, current: proof.course_version === PROVING_COURSE_VERSION, proof_url: '/api/v3/proving/proof/' + proof.design_id };
    },
  }));

  // A live session may be opened by anyone who may read the design, a spectator included: the
  // bubble id it answers with is the capability to drive it, and nothing in it touches the world.
  app.post('/api/v3/proving/session', ...(visitor ? [visitor] : []), ...(limit ? [limit('worldWrite')] : []),
    ...(bodyParser ? [bodyParser] : []), ...(visitor ? [visitor] : []), async (req, res) => {
      const who = caller(res);
      if (who && store.suspended?.(who.id)) throw new ApiError(401, 'auth_required');
      const body = req.body ?? {};
      // Inline drafts are for signed-in players; a spectator drives saved designs it can see.
      if (body.design !== undefined && !who) throw new ApiError(401, 'auth_required');
      const design = await designFor(body, who);
      if (!requiresProof(design)) throw refusal(400, 'bad_input', { field: 'id', reason: 'the proving ground drives adf/1 vehicles' });
      const entry = await validateIncomingDesignAsync(design);
      if (!entry.stats?.ok) throw refusal(400, 'invalid_design', { field: 'design', reason: entry.stats?.errors?.[0] ?? 'the design fails validation' });
      const zone = typeof body.zone === 'string' ? body.zone : 'settle_pad';
      const bridge = bridgeOf();
      if (!bridge?.openProvingBubble) throw provingRefusal(new Error('no_online_physics_worker'));
      const info = await openSession({
        bridge, design: JSON.parse(entry.json), design_id: entry.id, links_physics: entry.stats.v3?.links_physics, owner_id: who?.id ?? null, zone,
      });
      noStore(res).status(201).json(info);
    });

  app.delete('/api/v3/proving/session/:bubbleId', ...(visitor ? [visitor] : []), ...(limit ? [limit('worldWrite')] : []), async (req, res) => {
    const bubbleId = req.params.bubbleId;
    const s = sessions.get(bubbleId);
    if (!s) throw new ApiError(404, 'not_found');
    // The bubble id is the capability: whoever holds it may end the session.
    await endSession(bubbleId, 'closed');
    noStore(res).json({ ok: true, bubble_id: bubbleId });
  });
}

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

export function registerMcpTools(ctx) {
  const { tool, arg, stage, store, game, rate, req, player, publicUrl, previewUrl } = ctx;
  if (!player) return;
  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  tool(
    'design_prove',
    `Run an adf/1 vehicle over the Mars proving ground (course ${PROVING_COURSE_VERSION}: settle pad, boulders and moguls, 15° and 25° slopes with a turning pad, SDF dig bank) in headless MuJoCo, and store the proof against its exact content. An adf/1 vehicle ships only with a passing proof: can_ship stays false (cannot_ship unproved_vehicle) until then, and any edit (a new id) needs a new run. Give a saved id or an inline design. Answers passed, can_ship, per-zone checks, failures, summary metrics, preview links and replay_frames; proof_url serves the full replay once the design is saved.`,
    {
      id: arg(z.string().regex(/^[a-f0-9]{12}$/), 'Saved 12-character design id (give either id or design)'),
      design: arg(z.looseObject({ format: z.literal('adf/1') }), 'Inline adf/1 vehicle design (give either id or design)', { check: z.looseObject({}) }),
    },
    async ({ id, design }) => {
      if ((id === undefined) === (design === undefined)) throw refusal(400, 'bad_input', { field: 'design', reason: 'give either id or design' });
      rate?.('write', req, player);
      const target = id !== undefined ? (await game.get(id, player, (fn) => fn())).design : design;
      const run = await executeProvingRun({ store, bridge: getPhysicsBridge(stage), design: target, game, publicUrl, previewUrl, who: player.id });
      return result(compactRun(run));
    },
    false,
  );
}

/** Close every live session (server shutdown, test teardown). */
export async function close() {
  await Promise.all([...sessions.keys()].map((id) => endSession(id, 'server_closing')));
}

/** Live sessions, for status and tests. */
export const provingSessions = () => [...sessions.values()].map(sessionInfo);
