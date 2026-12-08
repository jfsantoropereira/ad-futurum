import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { computeDesign, computePart, DESIGN_STATS_VERSION, expandParts, partHalfExtents } from '../shared/design.js';
import { marsTime, solStart } from '../shared/marstime.js';
import { biteBounds, CELL_M, createGround, encodeTile } from '../shared/ground.js';
import { addOre, isMineralKey, MINERAL_KEYS, MINERALS, oreFromSoil, sanitizeOre, stockMass_kg, subtractOre, takeOreShare } from '../shared/resources.js';
import { createSiteMineralMap } from '../shared/terrain/minerals.js';
import { lattice, LATTICE_M, terrainProvider } from '../shared/sim/terrain.js';
import { CHUNK_SIZE, createVoxelWorld, encodeChunkRLE, estimateShapeVoxels, rleToBase64, SDF_BAND_M, VOXEL_M, VOXEL_MAT } from '../shared/voxels.js';
import { extractPhysicsTerrainPatch, MAX_PATCH_GRID } from '../shared/terrain/patch.js';
import { Heap } from '../shared/sim/heap.js';
import { driveRates, EPS, hopperSpace, machineModel, massOf, soilDensity, volumeOf } from '../shared/sim/model.js';
import { point, PROGRAM_LIMITS, thingId, validAction } from '../shared/sim/program.js';
import { distance, intersectsCircle } from '../shared/sim/route.js';
import { activeTimes, afterPause, chargeReading, checkpointAt, depositReading, fullPlan, idleAt, idleDemand, idleSegment, millijoules, MJ_PER_WH, packPlan, planIndex, publicState, stateAt, unpackPlan } from '../shared/sim/state.js';
import { ApiError, refusal, SITES } from './input.js';
import { LANDING } from './landing.js';
import { blockedRoute, deliveryQuote, nearestSource, refusingParcel, routeDetail, FOOTING_PAD_M, footingRadius, hitsBox, mayStand, planAction, protectedIn, radiusOf, segment, standingVisit, stepVisit, visitQueue } from './world-actions.js';
import { applyGridBuild, buildAction, buildAt, buildMeter, fabricatorPlot, isFabricator, productSpot, startBuild } from './world-fab.js';
import { isRefinery, refineAction, refineAt, refineMeter, startRefine } from './world-refine.js';
import { Land, LAND, loadSiteAreas, loadSiteFeeds, parcelView, segmentMeetsRect } from './world-land.js';
import { worldMode } from './world-mode.js';
import { chargeRecord, energyDeliveryRecord, machineMeter, sourceMeter } from './world-meter.js';
import { bankSupply, buildRounds, dischargeRoom, energyAt, generatorOutput, isBank, isGenerator, legSources, legacyBankEnergy, PUBLIC_MODEL, publicRules, solSpans, trackPower, untrackPower } from './world-power.js';
import { resolveRateScale, scalePowerModel } from './world-rates.js';
import { gridOwner } from './grid-config.js';
import { commandProblem, fallback, finishAction, instruction, PHYSICAL_FAILURES, PHYSICAL_STEPS, targetProblem, validBuild, validEscapeDig, validRefine, validateWorldProgram, worldProgramProblem } from './world-program.js';
import { Reach } from './world-reach.js';
import { makeScanner, SCAN_ANY, scanGrid } from './world-scan.js';
import { BUDGET, Scheduler } from './world-sched.js';
import { bounds, GRID, Occupancy, overlaps, Space } from './world-space.js';
import { slowSchedulerSteps } from './world-timing.js';
import { FOUNDER_STREAM, makeStream } from './world-stream.js';

function withOre(state, ore) {
  const clean = sanitizeOre(ore);
  if (clean) return { ...state, ore: clean };
  if ('ore' in state) {
    const { ore: _drop, ...rest } = state;
    return rest;
  }
  return state;
}

const MAX_EVENTS = 64;
const socketTerms = (tag) => {
  if (tag?.kind !== 'socket') return tag;
  const { budget_J, ...terms } = tag;
  return terms;
};
const PROGRAMS_PER_PLOT = 16;
const KEEP_EVENTS = 4;
const KEEP_STREAM_MS = 300000;
// A plan covers this much time, more when it only travels or waits. A plan
// that works ground ends with its bite, which may not be further off than
// MAX_LEASE_MS when it follows a drive in the same plan.
const PLAN_HORIZON_MS = 30000;
const TRAVEL_HORIZON_MS = 1800000;
const MAX_LEASE_MS = 120000;
const MAX_PLAN_SEGMENTS = 120;
// A plan cut short by its segment count still accounts for this much time.
const MIN_PLAN_SPAN_MS = 60000;
const MAX_LEASE_M = 34;
const DEFAULT_RADIUS_M = 64;
const MAX_SNAPSHOT_GROUND_BYTES = 53000;
const MAX_PAGE = 50;
const MAX_SNAPSHOT_BYTES = 128 * 1024;
const PAGE_CACHE_MS = 1000;
// Snapshot pages the server will build in one second, over all viewers. Pages in hand are free.
const SNAPSHOT_BUILDS = 150;
// A page of tiles from the tiles route: this many bytes, or this many tiles that had to be encoded afresh.
const TILE_PAGE_BYTES = 256 * 1024;
const FRESH_TILES = 6;
const PAGE_GRID_M = 16;
// A page of machines alone may reach as far as a public stream follows, and is shared on a coarser grid.
const WIDE_RADIUS_M = 1024, WIDE_GRID_M = 128;
// A regional read of the change log looks at no more than this many retained events at a time.
const LOG_SCAN = 20000;
// Heights on the wire are rounded to a hundredth of a millimetre. Stored tiles keep every digit.
const WIRE_M = 1e5;
const MAX_GAP_MS = 60000;
const MAX_CLOCK_JUMP_MS = 5000;
const LANDING_GRACE_MS = 60000;
// Forecasts in a row that plan nothing before a machine stops with a reason.
const STALL_LIMIT = 4;
// An `adf/1` vehicle's physical step (go_to, dig, dump, grade) runs in a MuJoCo bubble, never
// on the kinematic planner. The world holds it in place this long at a time while the bubble
// works; a hold that runs out is planned again, which asks the physics driver once more.
const PHYSICS_HOLD_MS = 30000;
const BOOKS_ATTEMPTS = 4;
const DEADLINE_RETRY_MS = 250, DEADLINE_RETRY_MAX_MS = 60000;
const deadlineKey = (id, due) => JSON.stringify([id, due]);
// Finished bites a read or a command will fold in by itself before it answers `overloaded`.
const SYNC_BITES = 8;
// Finished bites are logged, and the stored tiles they changed are rewritten
// later, a few at a time: when a tile has waited this long, or the log is long.
const FLUSH_BITES = 4096;
const FLUSH_MS = 300000;
const FLUSH_TILES = 12;
const compareIds = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const refuse = (status, code) => { throw new ApiError(status, code); };
// A bad argument, named as the caller wrote it, with what was expected.
const badInput = (field, reason, detail) => { throw refusal(400, 'bad_input', { field, reason, ...(detail && { detail }) }); };
const needPoint = (pos, field = 'pos') => point(pos) || badInput(field, `expected [x, z] in metres, two numbers within ±${PROGRAM_LIMITS.coordinate_m}`);
const needRange = (value, field, min, max, unit = ' m') => Number.isFinite(value) && value >= min && value <= max ||
  badInput(field, `expected a number from ${min} to ${max}${unit}`, { min, max });
const needSeq = (since, field = 'since') => Number.isSafeInteger(since) && since >= 0 ||
  badInput(field, 'expected a change sequence: a whole number from 0, as seq in a snapshot or the last change');
const join = (a, b) => a ? [
  Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3]),
] : b;
const last = (plan) => plan?.at(-1);

// What one voxel edit or read may cover: span, voxels, vertical band around surface, and chunk caps.
// The SDF samples are 0.25 m (1/64 m3) and the chunks 4 m: each is an eighth of the 0.5 m voxels
// and 8 m chunks these limits were first set for, so the counts are eight times those, for the
// same ground: 32768 samples = 512 m3 an edit (was 4096 x 0.125 m3); 216 chunks an edit = the
// 27 8 m chunks (24 m cube) it was. A read is capped on size, not ground: a v2 chunk is 5-11 KB of
// base64, so 1024 chunks is at most about 11 MB (4096 would be tens). A site is capped on memory
// instead: a chunk holds 8 KB (sdf + data), so 32768 chunks is at most 256 MiB (16384 8 m chunks
// of 4 KB were 64 MiB). Spans, radii and the height band are metres and stay as they were.
export const VOXEL_LIMITS = {
  span_m: 32, voxels: 32768, radius_m: 1024, height_m: 10000,
  min_below_m: 64, max_above_m: 32, max_chunks_edit: 216, max_chunks_read: 1024, max_site_chunks: 32768,
};
const PLACEABLE = Object.keys(VOXEL_MAT).filter((name) => VOXEL_MAT[name] >= 2).map((name) => name.toLowerCase());
const VOXEL_SHAPES = ['box', 'sphere', 'cylinder', 'strip', 'cone', 'voxels'];

// A voxel shape as sent, checked and copied field by field, and the box it
// covers: [x0, y0, z0, x1, y1, z1] in metres.
function voxelSpec(given, op) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) badInput('spec', 'expected an object with a shape');
  const shape = given.shape;
  if (!VOXEL_SHAPES.includes(shape)) badInput('spec.shape', 'expected one of ' + VOXEL_SHAPES.join(', '));
  const num = (key, positive = false) => {
    const v = given[key];
    if (!Number.isFinite(v) || (positive ? v <= 0 : false)) badInput('spec.' + key, positive ? 'expected a number above 0' : 'expected a number');
    return v;
  };
  const triple = (key) => {
    const v = given[key];
    if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) badInput('spec.' + key, 'expected [x, y, z] in metres');
    return [...v];
  };
  const material = (name, field) => {
    if (typeof name !== 'string' || !PLACEABLE.includes(name.toLowerCase())) badInput(field, 'expected one of ' + PLACEABLE.join(', '));
    return name.toLowerCase();
  };
  const spec = { shape };
  let box;
  if (shape === 'box') {
    const a = triple('min'), b = triple('max');
    Object.assign(spec, { min: a, max: b });
    box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])];
  } else if (shape === 'sphere') {
    const c = triple('center'), r = num('radius', true);
    Object.assign(spec, { center: c, radius: r });
    box = [c[0] - r, c[1] - r, c[2] - r, c[0] + r, c[1] + r, c[2] + r];
  } else if (shape === 'cylinder' || shape === 'strip') {
    const x = num('x'), z = num('z'), r = num('radius', true), y0 = num('y0'), y1 = num('y1');
    const x2 = shape === 'strip' ? num('x2') : x, z2 = shape === 'strip' ? num('z2') : z;
    Object.assign(spec, { x, z, radius: r, y0, y1 }, shape === 'strip' && { x2, z2 });
    box = [Math.min(x, x2) - r, Math.min(y0, y1), Math.min(z, z2) - r, Math.max(x, x2) + r, Math.max(y0, y1), Math.max(z, z2) + r];
  } else if (shape === 'cone') {
    const x = num('x'), z = num('z'), baseY = num('baseY'), r = num('radius', true), height = num('height', true);
    Object.assign(spec, { x, z, baseY, radius: r, height });
    box = [x - r, baseY, z - r, x + r, baseY + height, z + r];
  } else {
    const list = given.list;
    if (!Array.isArray(list) || !list.length || list.length > VOXEL_LIMITS.voxels) {
      badInput('spec.list', `expected 1 to ${VOXEL_LIMITS.voxels} entries of [vx, vy, vz] or [vx, vy, vz, material]`);
    }
    spec.list = list.map((entry, i) => {
      if (!Array.isArray(entry) || entry.length < 3 || entry.length > 4 || !entry.slice(0, 3).every(Number.isSafeInteger)) {
        badInput(`spec.list[${i}]`, 'expected [vx, vy, vz] or [vx, vy, vz, material], voxel indices');
      }
      const out = entry.slice(0, 3);
      if (entry.length === 4 && op === 'place') out.push(material(entry[3], `spec.list[${i}][3]`));
      return out;
    });
    box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    // Each listed sample is a 0.25 m cube about its node; the brush reaches the nodes beside it.
    for (const [vx, vy, vz] of spec.list) {
      box = [Math.min(box[0], (vx - 1) * VOXEL_M), Math.min(box[1], (vy - 1) * VOXEL_M), Math.min(box[2], (vz - 1) * VOXEL_M),
        Math.max(box[3], (vx + 1) * VOXEL_M), Math.max(box[4], (vy + 1) * VOXEL_M), Math.max(box[5], (vz + 1) * VOXEL_M)];
    }
  }
  if (op === 'place') {
    spec.material = given.material === undefined ? 'regolith' : material(given.material, 'spec.material');
    if (given.overwrite !== undefined && typeof given.overwrite !== 'boolean') badInput('spec.overwrite', 'expected true or false');
    spec.overwrite = given.overwrite === true;
  }
  const limit = [PROGRAM_LIMITS.coordinate_m, VOXEL_LIMITS.height_m, PROGRAM_LIMITS.coordinate_m];
  for (let k = 0; k < 3; k++) {
    if (Math.abs(box[k]) > limit[k] || Math.abs(box[k + 3]) > limit[k]) badInput('spec', `extends past ±${limit[k]} m`);
    if (box[k + 3] - box[k] > VOXEL_LIMITS.span_m) badInput('spec', `spans more than ${VOXEL_LIMITS.span_m} m`, { max: VOXEL_LIMITS.span_m });
  }
  return { spec, box };
}
const inertModel = { radius_m: 3, physical_radius_m: 3, structure_radius_m: 3, stowed_radius_m: 3,
  battery_Wh: 0, charge_W: 0, solar_W: 0, reactor_W: 0, hopper_m3: 0, fabricator_W: 0,
  refinery_W: 0, apparatus: null, tank_m3: 0 };

// Old stats can already have been replaced. A formerly valid design's parts
// still describe its footprint and the power hardware behind its saved plan.
function oldPowerModel(design) {
  const result = { ...inertModel, aux_W: 0 };
  if (!design?.parts) return result;
  const expanded = expandParts(design);
  for (const part of expanded) {
    const radius = Math.hypot(part.pos[0], part.pos[2]) + Math.hypot(...partHalfExtents(part));
    if (Number.isFinite(radius)) {
      result.physical_radius_m = Math.max(result.physical_radius_m, radius);
      result.structure_radius_m = Math.max(result.structure_radius_m, radius);
    }
    if (!['battery', 'reactor', 'solar_panel', 'hopper', 'computer', 'starlink'].includes(part.type)) continue;
    const stats = computePart(part);
    if (part.type === 'battery') {
      result.battery_Wh += stats.capacity_Wh;
      result.charge_W += stats.max_power_W;
    } else if (part.type === 'reactor') {
      result.reactor_W += stats.power_W;
      result.structure_radius_m = Math.max(result.structure_radius_m, stats.keep_out_radius_m);
    } else if (part.type === 'solar_panel') result.solar_W += stats.power_W;
    else if (part.type === 'hopper') result.hopper_m3 += stats.capacity_m3;
    else {
      if (part.type === 'computer') result.computer = true;
      result.aux_W += stats.power_W;
    }
  }
  return result;
}
const bitesThrough = (thing, t) => (thing.plan ?? []).filter((s) => s.bite && s.t1 <= t)
  .map((s) => ({ ...s.bite, time: s.t1, thing_id: thing.id }));
// Charge receipts and losses are on the input side of the battery.
const BATTERY_DRAW = new Set(['drive', 'dig', 'dump', 'grade', 'sinter', 'transfer', 'actuate', 'heat', 'idle', 'discharge']);
const batteryDraw = (rows) => rows.reduce((sum, { kind, mJ }) => sum + (BATTERY_DRAW.has(kind) ? mJ : 0), 0);
const costShare = (mJ, moved, held) => moved <= 0 ? 0 : held - moved <= EPS ? mJ : Math.floor(mJ * (moved / held));
function apportionPending(total, weights) {
  const rows = Object.entries(weights).filter(([, w]) => Number.isFinite(w) && w > 0);
  if (!rows.length || !(total > 0)) return {};
  const sumW = rows.reduce((s, [, w]) => s + w, 0);
  const [largest] = rows.reduce((best, r) => r[1] > best[1] ? r : best);
  const out = {};
  let given = 0;
  for (const [k, w] of rows) {
    if (k === largest) continue;
    const share = Math.floor(total * (w / sumW));
    if (share > 0) { out[k] = share; given += share; }
  }
  const rem = total - given;
  if (rem > 0) out[largest] = rem;
  return out;
}
const wires = new WeakMap(), rows = new WeakMap();
// Strip commercial tags (order/socket metadata) from public plans and live segments
// while preserving the physical power fields needed for client simulation.
const publicPower = (power) => {
  if (!power || power.tag === undefined) return power;
  const { tag: _tag, ...rest } = power;
  return rest;
};
const publicSegment = (segment) => segment?.power?.tag !== undefined
  ? { ...segment, power: publicPower(segment.power) } : segment;
const publicWire = (wire) => wire.some((s) => s.power?.tag !== undefined)
  ? wire.map(publicSegment) : wire;
const wireTags = (wire) => {
  if (!wire?.length) return null;
  let tags = null;
  for (let i = 0; i < wire.length; i++) {
    if (wire[i].power?.tag !== undefined) (tags ??= {})[i] = wire[i].power.tag;
  }
  return tags;
};
const wireOf = (thing) => {
  const plan = thing.plan;
  if (!plan?.length) return [];
  let wire = wires.get(plan);
  if (!wire) wires.set(plan, wire = publicWire(packPlan(plan, thing.state)));
  return wire;
};

// A flight's trajectory samples are kept in the stored row (a restart resumes the
// flight from them) but are too heavy for every event and snapshot row.
function lightFlight(flight) {
  if (!flight || typeof flight !== 'object' || Array.isArray(flight) || !('samples' in flight)) return flight;
  const { samples: _samples, ...rest } = flight;
  return rest;
}
function viewState(state) {
  const payload = state?.v3_payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return state;
  const fs = payload.flight_state;
  const hasFlight = (f) => f && typeof f === 'object' && !Array.isArray(f) && 'samples' in f;
  const nested = fs && typeof fs === 'object' && !Array.isArray(fs) && hasFlight(fs.active_flight);
  if (!nested && !hasFlight(payload.active_flight)) return state;
  return { ...state, v3_payload: {
    ...payload,
    ...(hasFlight(payload.active_flight) && { active_flight: lightFlight(payload.active_flight) }),
    ...(nested && { flight_state: { ...fs, active_flight: lightFlight(fs.active_flight) } }),
  } };
}

// A thing as everyone sees it. `time` is when the row is true: the event's time
// in the stream, the present in a read.
function view(thing, time, live = false) {
  const plan = thing.plan ?? [];
  const i = planIndex(plan, time);
  const current = plan[i] && plan[i].t0 <= time ? plan[i] : null;
  const waiting = !current && thing.program && !thing.held && !thing.designHold;
  return {
    id: thing.id, site: thing.site, name: thing.name, kind: thing.kind,
    owner: { id: thing.owner.id, name: thing.owner.name }, design_id: thing.design_id, deployed: thing.deployed,
    ...((thing.designHold?.bank || thing.booksHold?.bank) && { frozen_bank: true }),
    soil_mJ: thing.soil_mJ ?? 0, ...(thing.kind === 'machine' && { pending_mJ: thing.pending_mJ ?? 0 }),
    ...(thing.stock_mJ && Object.keys(thing.stock_mJ).length && { stock_mJ: thing.stock_mJ }),
    ...(thing.embodied_mJ !== undefined && { embodied_mJ: thing.embodied_mJ }),
    ...(thing.fabricator_W && { fabricator_W: thing.fabricator_W }),
    ...(thing.fabrication && { build: { design_id: thing.fabrication.design_id, started: thing.fabrication.started,
      total_mJ: thing.fabrication.total_mJ, used_mJ: buildAt(thing, time).used_mJ } }),
    ...(thing.refinery_W && { refinery_W: thing.refinery_W }),
    ...(thing.refining && { refining: { recipe: thing.refining.recipe, apparatus: thing.refining.apparatus,
      batches: thing.refining.batches, started: thing.refining.started,
      total_mJ: thing.refining.total_mJ, used_mJ: refineAt(thing, time).used_mJ } }),
    state: viewState(thing.state), plan: wireOf(thing), plan_seq: thing.plan_seq ?? null, reservation: thing.lease ?? null,
    ...(live && { current: publicSegment(current), next: publicSegment(plan[i + 1] ?? null) }),
    ...(thing.gap && { gap: thing.gap }),
    ...(thing.outcome && { outcome: thing.outcome }),
    ...(thing.detail && thing.reason && { detail: thing.detail }),
    ...(thing.idle && { idle: thing.idle }),
    ...(thing.wait?.until > time && (!current || current.kind === 'waiting') && { waiting: { reason: thing.wait.reason, box: thing.wait.box ?? null,
      since: thing.wait.since, until: thing.wait.until, ...(thing.wait.room_m3 !== undefined && { room_m3: thing.wait.room_m3 }),
      ...(thing.wait.detail && { detail: thing.wait.detail }) } }),
    status: current?.kind === 'paused' ? 'paused'
      : current?.kind === 'waiting' || waiting ? 'waiting'
      : current ? 'running' : thing.reason ? 'stopped' : 'idle',
    reason: current?.reason ?? (waiting ? thing.wait?.reason ?? 'planning' : thing.reason),
  };
}

// Names the program a site layout gave a machine, so a later start can tell
// whether the layout has changed its mind.
const seedKey = (program) => createHash('sha256').update(JSON.stringify(program ?? null)).digest('hex').slice(0, 16);

export function newThing({ id, site, owner, design_id, name, pos, heading = 0,
  kind = 'machine', deployed = true, battery_Wh, program = null, time, seeded = false, embodied_mJ }) {
  return {
    id, site, owner, design_id, name, kind, deployed, ...(seeded && { seed: seedKey(program) }),
    state: { pos: pos.map((x) => x || 0), heading: heading || 0, battery_Wh, soil: [0, 0] },
    // The energy a thing came with (a landing's charge, a layout's fill, nothing when fabricated):
    // the books' battery and bank spans start a thing made since their mark from this.
    born_mJ: millijoules(battery_Wh ?? 0),
    born_owner_id: owner.id,
    soil_mJ: 0, ...(kind === 'machine' && { pending_mJ: 0 }),
    ...(embodied_mJ !== undefined && { embodied_mJ }),
    program, pc: 0, loops: {}, work: null, reason: null, due: program ? time : null,
    powerTime: time,
  };
}

// ADF_WORLD=off: the rest of the game runs without the machine engine.
function disabledWorld() {
  const off = () => refuse(404, 'world_off');
  return new Proxy({ enabled: false, mode: 'off', devPlacement: false, rateScale: 1, close() {}, wake() {}, runTurn: () => false, time: () => new Date().getTime() },
    { get: (target, key) => key in target ? target[key] : typeof key === 'string' && key !== 'then' ? off : undefined });
}

export async function makeWorld(store, providers, {
  now: clock = () => new Date().getTime(), auto = true, onTurn, onStep, seeds = null, meter = null, owed = () => 0,
  timers, socket = () => null, lessor = () => null, delivery = () => null, energyDelivery = () => null, ownerChanged = () => {},
  // Whether a thing is promised on the market or as a gift; by default the store's market says.
  promised = (id, time) => Boolean(store.econ?.market?.promised?.('thing', id, time)),
  landingAt: reservedLanding = null,
  mode = worldMode(), enabled = mode !== 'off',
  devPlacement = process.env.ADF_DEV_PLACE === '1' && mode === 'open',
  rateScale = resolveRateScale(process.env.ADF_RATE_SCALE, 1),
  // The PUBLIC reactor rules to run under (world_sites.public_model; null is the legacy rules). Tests only.
  publicModel = PUBLIC_MODEL,
  land: landConfig = LAND, budget = BUDGET, areas = loadSiteAreas(SITES), feeds = loadSiteFeeds(SITES), streamLimits,
  // What to do with a site stored on other ground than the provider now gives: nothing
  // (it refuses world access), or 'reset' (see the terrain check below). Only ever set on purpose.
  rebase = process.env.ADF_TERRAIN_REBASE,
} = {}) {
  if (!enabled || mode === 'off') return disabledWorld();
  if (mode !== 'founder' && mode !== 'open') throw new Error('invalid world mode');
  if (!Number.isFinite(rateScale) || rateScale <= 0) throw new Error('invalid rateScale');
  let activeRateScale = rateScale;
  const db = store.stage;
  const founder = store.ensureFounder().id;
  const models = new Map(), sites = new Map(), things = new Map(), rejected = new Set();
  const legacySites = new Map(), drafts = new Map(), pages = new Map();
  const socketLegs = new Set();
  // design id -> whether it is an `adf/1` vehicle; the physics drivers told of its steps.
  const adf1Designs = new Map(), physicsDrivers = new Set();
  const books = new Map(), meterFailures = new Map();
  const deferred = new Map(db.deadlineFailures());
  let quoting;
  let timer, heartbeat, closed = false, pendingSeeds, turn, pendingResumes = 0;
  let replayingLanding = false, landingAt = reservedLanding, drainingTimers = false, marketRevision = 0;
  function nextTimer(exclude) {
    if (!timers) return null;
    if (!deferred.size && !exclude) return timers.next() ?? null;
    const skip = (id, time) => exclude?.(id, time) || deferred.has(deadlineKey(id, time));
    let next = timers.next(skip);
    if (next && skip(next.id, next.time)) next = null;
    for (const [key, { id, due, retry_at: time }] of deferred) {
      if (exclude?.(id, time)) continue;
      if (!next || time < next.time || time === next.time && next.key && key < next.key) {
        next = { key, id, due, time };
      }
    }
    return next ?? null;
  }

  function deferTimer(job, error) {
    const due = job.due ?? job.time, key = deadlineKey(job.id, due);
    const attempts = (deferred.get(key)?.attempts ?? 0) + 1;
    const retry_at = job.time + Math.min(DEADLINE_RETRY_MAX_MS, DEADLINE_RETRY_MS * 2 ** Math.min(16, attempts - 1));
    const failure = { id: job.id, due, retry_at, attempts,
      error: String(error?.cause?.message ?? error?.message ?? error).slice(0, 512) };
    store.stageTransaction(() => db.deferDeadline(key, failure));
    deferred.set(key, failure);
    if (attempts === 1) console.error('world deferred deadline %s', JSON.stringify(failure));
  }
  const seedRetry = [];
  let lastClock = Math.trunc(clock());
  const prior = db.runtime();
  // Even a first grid slice that only committed its cursor reached that
  // instant. Do not let a later outage erase the interval it is settling.
  const latest = Math.max(db.latestTime(), db.latestPowerTime(), timers?.checkpoint?.() ?? 0);
  const savedTime = prior?.time ?? (latest || lastClock);
  const offline = Math.max(0, lastClock - (prior?.observed ?? savedTime));
  const checkpoint = Math.max(latest, savedTime);
  const boot = Math.max(checkpoint, savedTime + offline);
  let landingExpires = landingAt === null ? Infinity : Math.max(landingAt, boot) + LANDING_GRACE_MS;
  // A commit can be newer than the last heartbeat. Its interval already ran.
  const gap = boot - checkpoint > MAX_GAP_MS ? { from: checkpoint, to: boot, reason: 'link_down' } : null;
  const pauses = db.pauses();
  if (gap && gap.from < gap.to) {
    const previous = pauses.at(-1);
    if (previous?.to >= gap.from) {
      gap.from = previous.from;
      previous.to = gap.to;
    } else pauses.push(gap);
    store.stageTransaction(() => db.pause(gap.from, gap.to));
  }
  // A follower's cursor is good for one epoch. A clean stop keeps the epoch; a
  // crash or a power loss may have dropped the newest events, so it starts a new one.
  const stored = prior && db.epoch();
  const epoch = stored?.clean && stored.epoch ? stored.epoch : randomUUID();
  store.stageTransaction(() => {
    if (!prior) db.runtime(boot, lastClock);
    db.epoch(epoch, false);
  });
  let wall = boot, debt = auto ? Math.max(0, lastClock - boot) : 0, fraction = 0, observedThrough = -Infinity;
  const jitter = (id, span) => {
    let hash = 2166136261;
    for (const ch of id) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
    return (hash >>> 0) % span;
  };
  const now = () => {
    const sample = Math.trunc(clock()), elapsed = sample - lastClock;
    const progress = Math.max(0, elapsed);
    const direct = auto ? Math.min(progress, MAX_CLOCK_JUMP_MS) : progress;
    const recover = debt && elapsed <= MAX_CLOCK_JUMP_MS ? direct + fraction : 0;
    const repay = Math.min(debt, Math.floor(recover / 4));
    fraction = recover % 4;
    wall += direct + repay;
    debt += progress - direct - repay;
    lastClock = sample;
    return wall;
  };

  let loading = true;
  function designModels(id) {
    let result = models.get(id);
    if (result) return result;
    const design = db.design(id);
    const stats = db.designStats(id, DESIGN_STATS_VERSION) ?? computeDesign(design);
    if (stats?.ok) result = { current: scalePowerModel(machineModel(stats, design), activeRateScale) };
    else {
      const old = db.designStats(id), prior = scalePowerModel(old?.ok ? machineModel(old, design) : oldPowerModel(design), activeRateScale);
      const { radius_m, physical_radius_m, structure_radius_m, stowed_radius_m } = prior;
      result = { prior, parked: { ...inertModel, radius_m, physical_radius_m, structure_radius_m, stowed_radius_m } };
    }
    models.set(id, result);
    return result;
  }

  function model(id) {
    const { current, prior, parked } = designModels(id);
    return current ?? (loading ? prior : parked);
  }

  // Ships an owner has landed, over all sites: one plot each.
  const ships = (owner) => {
    let count = 0;
    for (const site of sites.values()) count += site.land.plots(owner);
    return count;
  };
  const sched = new Scheduler({ ships: (owner, site) => sites.get(site).land.plots(owner), founder, budget });
  const logSlowStep = slowSchedulerSteps({ log: (...args) => setImmediate(() => console.warn(...args)) });
  function measureStep(kind, site, work) {
    if (!onStep) return work();
    const start = performance.now(), cpu = process.threadCpuUsage();
    try { return work(); }
    finally {
      const { user, system } = process.threadCpuUsage(cpu);
      onStep(kind, site, performance.now() - start, (user + system) / 1000);
    }
  }
  // Only FOUNDER gives orders in founder mode. Every way in checks here as well as at its route.
  const mayOrder = (owner) => {
    if (mode === 'founder' && owner?.id !== founder) refuse(403, 'founder_only');
  };
  const stream = makeStream({
    events: (id, since, limit, box) => eventsSince(sites.get(id), since, limit, box),
    floor: (id) => sites.get(id).floor, sequence: (id) => sites.get(id).seq, now, epoch,
    limits: streamLimits ?? FOUNDER_STREAM,
  });

  // ---- The retained change log, by region ------------------------------------
  // The log itself is in SQLite. What a regional reader needs first is which
  // events touch its box, and that is answered here from memory: the sequence
  // number and box of every retained event of a site, oldest first.
  function logAdd(site, seq, box) {
    const log = site.log;
    log.seq.push(seq);
    if (box) log.box.push(box[0], box[1], box[2], box[3]);
    else log.box.push(NaN, NaN, NaN, NaN);
  }

  function logTrim(site) {
    const log = site.log;
    while (log.head < log.seq.length && log.seq[log.head] <= site.floor) log.head++;
    if (log.head > 1024 && log.head > log.seq.length / 2) {
      log.seq = log.seq.slice(log.head);
      log.box = log.box.slice(4 * log.head);
      log.head = 0;
    }
  }

  /**
   * Stored events after `since`, oldest first: {rows, through}. With a box,
   * only those that touch it. `through` is the sequence number up to which the
   * answer is complete; it is short of the site's when there is more to read.
   */
  function eventsSince(site, since, limit, box) {
    if (!box) {
      const rows = db.events(site.id, since, limit);
      return { rows, through: rows.length < limit ? site.seq : rows.at(-1).seq };
    }
    logTrim(site);
    const { seq, box: boxes } = site.log;
    let lo = site.log.head, hi = seq.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (seq[mid] <= since) lo = mid + 1;
      else hi = mid;
    }
    const found = [], end = Math.min(seq.length, lo + LOG_SCAN);
    let i = lo;
    for (; i < end && found.length < limit; i++) {
      const o = 4 * i;
      // An event without a box concerns the whole site.
      if (boxes[o] <= box[2] && boxes[o + 2] >= box[0] && boxes[o + 1] <= box[3] && boxes[o + 3] >= box[1] || boxes[o] !== boxes[o]) found.push(seq[i]);
    }
    const rows = db.eventsBySeq(found);
    return { rows, through: i >= seq.length ? site.seq : seq[i - 1] };
  }

  function keyed(map, group, id, value) {
    if (!group) return;
    const members = map.get(group);
    if (value) {
      if (members) members.set(id, value);
      else map.set(group, new Map([[id, value]]));
    } else if (members) {
      members.delete(id);
      if (!members.size) map.delete(group);
    }
  }

  function powerMember(site, thing, add) {
    if (!thing?.deployed) return;
    const spec = model(thing.design_id), bank = isBank(thing, spec), generator = isGenerator(thing, spec);
    if (!bank && !generator) return;
    const owner = thing.owner.id;
    const roster = site.power.get(owner) ?? { banks: new Map(), generators: new Map(), gross: new Map() };
    if (bank) {
      if (add) roster.banks.set(thing.id, millijoules(spec.battery_Wh));
      else roster.banks.delete(thing.id);
      roster.bankIds = [...roster.banks.keys()].sort(compareIds);
      const capacity = [0];
      for (const id of roster.bankIds) capacity.push(capacity.at(-1) + roster.banks.get(id));
      roster.capacity = capacity;
      roster.bankCapacity = capacity.at(-1);
    }
    if (generator) {
      if (add) roster.generators.set(thing.id, generatorOutput(thing, spec, site.publicRules));
      else roster.generators.delete(thing.id);
      roster.production = null;
      roster.gross.clear();
    }
    if (roster.banks.size || roster.generators.size) site.power.set(owner, roster);
    else site.power.delete(owner);
    site.rounds.clear();
  }

  function powerChanged(before, after) {
    if (before && after && before.deployed === after.deployed && before.design_id === after.design_id &&
        before.kind === after.kind && before.owner.id === after.owner.id && before.designHold === after.designHold &&
        before.booksHold === after.booksHold) return false;
    return [before, after].some((thing) => thing?.deployed &&
      (isBank(thing, model(thing.design_id)) || isGenerator(thing, model(thing.design_id))));
  }

  function keepIdle(site, thing) {
    // Planned work and waits account for their own draw. The open interval
    // between plans only runs while there is another order to plan.
    if (!thing?.program || thing.terminal || thing.held || thing.designHold) return;
    const demand = idleDemand(thing, model(thing.design_id));
    if (!demand) return;
    const from = Math.max(thing.powerTime, site.meterStart);
    const pauses = site.pauses.filter((pause) => pause.to > from);
    // Only the wire needs these fields. On restart they come from the design and saved pauses.
    Object.defineProperty(thing, 'idle', { value: { ...demand, from, ...(pauses.length && { pauses }) }, configurable: true });
  }

  function idling(thing, leg) {
    return idleSegment(leg, idleDemand(thing, model(thing.design_id)));
  }

  // ---- Ground as it is now -------------------------------------------------
  // `site.ground` holds every bite of a finished or replaced plan. `site.live`
  // adds the bites of running plans whose time has come, applied as their times
  // pass, so a read is a lookup. The edits are kept and folded into
  // `site.ground` when their plan ends.
  const cutoffOf = (thing) => Math.min(thing.routeCut?.time ?? Infinity,
    thing.resume ? thing.resume.checkpoint ?? thing.resume.from : Infinity);

  function queueBites(site, thing) {
    if (!thing?.plan || thing.plan_seq == null) return;
    const cutoff = cutoffOf(thing);
    let index = 0;
    for (const s of thing.plan) {
      if (!s.bite) continue;
      if (s.t1 <= cutoff) site.pending.push({ time: s.t1, id: thing.id, seq: thing.plan_seq, index, bite: s.bite });
      index++;
    }
  }

  function rebuildLive(site) {
    site.live = site.ground.fork();
    site.applied = new Map();
    site.planned = new Map();
    site.pending = new Heap((a, b) => a.time < b.time || (a.time === b.time && (a.id < b.id || a.id === b.id && a.index < b.index)));
    for (const id of site.edits.entries.keys()) queueBites(site, site.things.get(id));
    site.stale = false;
    // The live ground holds every bite up to this time. None yet.
    site.at = -Infinity;
  }

  function prepareBite(site, id, seq, bite) {
    const known = site.planned.get(id), record = site.applied.get(id);
    const index = record?.seq === seq ? record.edits.length : 0;
    return known?.seq === seq && known.edits[index] || site.live.prepare(bite);
  }

  function applyBite(site, id, seq, bite, edit = prepareBite(site, id, seq, bite), cuts) {
    let record = site.applied.get(id);
    if (record?.seq !== seq) site.applied.set(id, record = { seq, edits: [] });
    if (!cuts && edit.bounds) {
      // Synchronous command settlement uses the same check before committing.
      const scan = driveCuts(site, id, edit.bounds, bite.time);
      let result;
      do { result = scan.next(); } while (!result.done);
      cuts = result.value;
    }
    site.live.merge(edit);
    record.edits.push(edit);
    // A forecast in hand that counted on this ground is made again (see overtaken()).
    site.groundRevision++;
    site.recentEdits.push({ revision: site.groundRevision, landRevision: site.land.revision, box: edit.reads, id });
    if (site.recentEdits.length > 256) site.recentEdits.shift();
    for (const [thing, cut] of cuts ?? []) {
      saveCheckpoint(site, thing, { ...thing, due: cut.time, routeCut: cut });
      site.routeCutRevision++;
    }
    // A claim is kept by working it: every cut or load on it counts from the moment it lands.
    const holder = site.things.get(id);
    if (holder && site.land.parcels.size) touchClaims(site, holder.owner.id, edit.reads, bite.time);
    return edit;
  }

  // A bite can change a leg already published by another machine. Record the
  // first affected drive boundary in the same transaction as observing the
  // bite. The scheduler settles the old drive there and resumes its action.
  function* driveCuts(site, worker, box, time) {
    const ids = site.positions.find(bounds(box.slice(0, 2), box.slice(2), 3 + CELL_M), worker).sort(compareIds);
    let scanned = 0;
    const cuts = [];
    for (const id of ids) {
      if (++scanned % 32 === 0) yield;
      const thing = site.things.get(id);
      if (!thing?.driveCursors?.length || thing.resume || thing.due <= time) continue;
      const radius = radiusOf(thing, model(thing.design_id)) + CELL_M;
      const limit = thing.routeCut?.time ?? thing.due;
      const plan = thing.plan;
      const current = planIndex(plan, time);
      let found;
      for (let i = current; i < plan.length && plan[i].t0 < limit && !found; i++) {
        const s = plan[i];
        if (s.kind !== 'drive') continue;
        let from = s.start.pos, start = s.t0;
        for (const [ms, x, z] of s.legs ?? [[s.t1 - s.t0, ...s.end.pos]]) {
          if (++scanned % 32 === 0) yield;
          const end = s.t0 + ms, to = [x, z], cut = Math.max(start, time);
          if (end > cut && cut < limit) {
            const cursor = thing.driveCursors.find((c) => c.t0 <= start && c.t1 > start);
            const at = cut === start ? from : checkpointAt(thing, cut).pos;
            if (cursor && segmentMeetsRect(at, to, box, radius)) {
              found = { time: cut, pc: cursor.pc, loops: cursor.loops };
              break;
            }
          }
          from = to;
          start = end;
        }
      }
      if (found) cuts.push([thing, found]);
    }
    return cuts;
  }

  /** Apply due bites up to time t. Returns false if it stopped at `limit` bites or `deadline`. */
  function advance(site, t, limit = Infinity, deadline = Infinity) {
    if (site.stale) rebuildLive(site);
    let count = 0;
    while (site.pending.first?.time <= t) {
      const entry = site.pending.first, thing = site.things.get(entry.id);
      const valid = thing?.plan_seq === entry.seq && entry.time <= cutoffOf(thing) &&
        (site.applied.get(entry.id)?.seq === entry.seq ? site.applied.get(entry.id).edits.length : 0) === entry.index;
      if (valid) {
        if (count >= limit || performance.now() >= deadline) return false;
        const bite = { ...entry.bite, time: entry.time };
        let work = site.biteWork;
        if (work?.entry !== entry || work.revision !== site.revision) {
          const edit = measureStep('prepare_bite', site.id, () => prepareBite(site, entry.id, entry.seq, bite));
          const steps = edit.bounds && driveCuts(site, entry.id, edit.bounds, entry.time);
          site.biteWork = work = { entry, revision: site.revision, edit, steps, done: !steps, value: [] };
          if (performance.now() >= deadline) return false;
        }
        while (!work.done) {
          Object.assign(work, measureStep('check_drives', site.id, () => work.steps.next()));
          if (performance.now() >= deadline) return false;
        }
        const revision = site.routeCutRevision;
        site.biteWork = null;
        measureStep('apply_bite', site.id, () => applyBite(site, entry.id, entry.seq, bite, work.edit, work.value));
        count++;
        if (site.routeCutRevision !== revision && (!auto || replayingLanding || turn.chronological)) {
          site.pending.pop();
          return false;
        }
      }
      site.pending.pop();
    }
    if (t > site.at) site.at = t;
    return true;
  }

  // The ground a thing's plan crosses: one box, and the same in pieces a few
  // grid cells across so a long route is filed under the cells it really uses.
  const extents = new WeakMap();
  function extent(thing) {
    let found = extents.get(thing);
    if (found) return found;
    const p = thing.state.pos, parts = [];
    let box = [p[0], p[1], p[0], p[1]], part = box;
    const seen = thing.plan?.length > 16 ? new Set() : null;
    for (const s of thing.plan ?? []) {
      if (s.start.pos === s.end.pos) continue;
      const points = [s.start.pos, ...(s.legs ? s.legs.map(([, x, z]) => [x, z]) : [s.end.pos])];
      for (let i = 1; i < points.length; i++) {
        const leg = bounds(points[i - 1], points[i], 0);
        if (seen) {
          const k = leg.join();
          if (seen.has(k)) continue;
          seen.add(k);
        }
        box = join(box, leg);
        const grown = join(part, leg);
        if (grown[2] - grown[0] > 4 * GRID || grown[3] - grown[1] > 4 * GRID) {
          parts.push(part);
          part = leg;
        } else part = grown;
      }
    }
    parts.push(part);
    extents.set(thing, found = { box, parts });
    return found;
  }

  // Has this row kept the plan its last event stored?
  const wiredBefore = (thing, site) => site.things.get(thing.id)?.plan === thing.plan;

  function updateThing(site, id, thing) {
    const previous = site.things.get(id);
    site.revision++;
    site.occupancy.change(previous, thing);
    pendingResumes += Number(Boolean(thing?.resume)) - Number(Boolean(previous?.resume));
    if (thing) {
      keepIdle(site, thing);
      site.things.set(id, thing);
      things.set(id, thing);
    } else {
      site.things.delete(id);
      things.delete(id);
    }
    if (previous?.designHold?.bank || previous?.booksHold?.bank) site.frozenBanks.delete(id);
    if (thing?.designHold?.bank || thing?.booksHold?.bank) site.frozenBanks.set(id, thing);
    if (thing?.booksHold) books.set(id, thing);
    else if (previous?.booksHold) books.delete(id);
    if (previous && (!thing || thing.due === null || previous.owner.id !== thing.owner.id)) {
      sched.remove(id, previous.owner.id, site.id);
    }
    if (thing && thing.due !== null) {
      sched.push({ id, owner: thing.owner.id, site: thing.site, due: thing.resume ? boot : thing.due,
        phase: thing.resume || thing.plan?.length ? 0 : 2, tag: thing.tag,
        free: Boolean(thing.resume || thing.routeCut) || !thing.program || !thing.egress && !sched.weight(thing.owner.id, site.id) });
    }
    if (previous?.fabrication) keyed(site.fabricating, previous.owner.id, id);
    if (thing?.fabrication) keyed(site.fabricating, thing.owner.id, id, thing);
    if (previous?.refining) keyed(site.refining, previous.owner.id, id);
    if (thing?.refining) keyed(site.refining, thing.owner.id, id, thing);
    if ((previous?.kind === 'machine' || previous?.fabricator_W || previous?.refinery_W) && previous.program) keyed(site.programs, previous.owner.id, id);
    if ((thing?.kind === 'machine' || thing?.fabricator_W || thing?.refinery_W) && thing.program && !thing.designHold) keyed(site.programs, thing.owner.id, id, thing);
    if (previous?.lease) site.edits.remove(id);
    if (thing?.lease) site.edits.add(id, thing.lease, id);
    if (previous?.wait?.box) site.waiters.remove(id);
    if (thing?.wait?.box) site.waiters.add(id, thing.wait.box, thing);
    keyed(site.requests, previous?.wait?.source, id);
    if (thing?.wait?.source) keyed(site.requests, thing.wait.source, id, thing);
    keyed(site.givers, previous?.wait?.peer, id);
    if (thing?.wait?.peer) keyed(site.givers, thing.wait.peer, id, thing);
    keyed(site.charging, last(previous?.plan)?.power?.source, id);
    untrackPower(site, previous);
    const charging = last(thing?.plan);
    if (charging?.power) keyed(site.charging, charging.power.source, id, charging);
    if (charging?.kind === 'charge' && charging.power?.tag != null) socketLegs.add(id);
    else socketLegs.delete(id);
    trackPower(site, thing);

    const changedPower = powerChanged(previous, thing);
    const supplies = thing?.kind === 'placement' ? site.power.get(thing.owner.id) : undefined;
    if (changedPower || previous?.wait?.source !== thing?.wait?.source ||
        (previous?.wait?.source && previous.wait !== thing?.wait) ||
        ((last(previous?.plan)?.power || charging?.power) &&
         (previous?.plan !== thing?.plan || previous?.resume !== thing?.resume)) ||
        ((supplies?.banks.has(id) || supplies?.generators.has(id)) &&
         (previous?.powerTime !== thing.powerTime || previous?.generationTime !== thing.generationTime))) site.powerRevision++;
    if (changedPower) {
      powerMember(site, previous, false);
      powerMember(site, thing, true);
    }
    if (!thing) {
      site.positions.remove(id);
      site.wideFootings.remove(id);
    } else if (!previous || thing.plan !== previous.plan || thing.state.pos !== previous.state.pos ||
        thing.deployed !== previous.deployed || thing.design_id !== previous.design_id) {
      const { box, parts } = extent(thing);
      site.positions.add(id, box, id, parts);
      const radius = thing.kind === 'machine' ? footingRadius(thing, model(thing.design_id)) : 0;
      // Keep long wheelbases searchable without widening every ground query.
      if (radius > FOOTING_PAD_M) {
        const pad = (box) => bounds(box.slice(0, 2), box.slice(2), radius);
        site.wideFootings.add(id, pad(box), id, parts.map(pad));
      } else site.wideFootings.remove(id);
    }
    if (previous?.kind === 'placement' || thing?.kind === 'placement') {
      // Only fixed placements stand in a route's way.
      const old = site.space.entries.get(id)?.box;
      site.space.remove(id);
      if (thing?.kind === 'placement') {
        const p = thing.state.pos, spec = model(thing.design_id), r = radiusOf(thing, spec);
        const vehicle_r = Number.isFinite(spec.physical_radius_m) ? Math.min(r, spec.physical_radius_m) : r;
        site.space.add(id, bounds(p, p, r), { id, center: p, r, vehicle_r, kind: thing.kind });
      }
      const fresh = site.space.entries.get(id)?.box;
      if (old?.join() !== fresh?.join()) for (const box of [old, fresh]) if (box) site.reach?.invalidate(box);
    }
    if (previous?.plan !== thing?.plan && thing?.plan?.some((s) => s.bite)) queueBites(site, thing);
  }

  let start = performance.now();
  const pause = async () => {
    if (performance.now() - start >= budget.turn_ms) {
      await yieldTurn();
      start = performance.now();
    }
  };
  for (const [id, given] of providers) {
    // The one way the engine reads the site's own ground: see shared/sim/terrain.js.
    const provider = terrainProvider(given), { name, version } = provider;
    let saved = db.site(id, name, version, rateScale, publicModel);
    if (saved.provider !== name || saved.version !== version) {
      // Every stored edit is a difference from the ground the site was stored on. On other
      // ground they mean nothing, so the site stays shut unless it is told, on purpose, to
      // start again: ADF_TERRAIN_REBASE=reset (or tools/mars/rebase.mjs, with the server stopped)
      // drops its ground edits and its machines' plans and takes the new ground.
      if (rebase !== 'reset') {
        console.error('world terrain mismatch for %s: stored %s@%s, loaded %s@%s (to drop the stored ground edits and plans and start on the loaded ground, set ADF_TERRAIN_REBASE=reset for one start)',
          id, saved.provider, saved.version, name, version);
        rejected.add(id);
        continue;
      }
      const report = store.stageTransaction(() => db.rebase(id, name, version, boot));
      console.warn('world terrain re-based for %s: %s@%s -> %s@%s; dropped %d ground tiles and %d logged bites; %d of %d things lost their plans (they stand where those plans began, keep their programs and plan again)',
        id, saved.provider, saved.version, name, version, report.tiles, report.bites, report.plans, report.things);
      saved = db.site(id, name, version, rateScale, publicModel);
    }
    const savedRateScale = saved.rate_scale ?? 1, savedPublicModel = saved.public_model ?? null;
    activeRateScale = savedRateScale;
    models.clear();
    const minerals = provider.minerals ?? createSiteMineralMap(id);
    const ground = createGround({ ...lattice(provider), minerals });
    const meterStart = saved.meter_start ?? saved.meter_time ?? gap?.from ?? Math.min(boot, landingAt ?? boot, nextTimer()?.time ?? boot);
    const site = {
      // The stones (shared/terrain/stones.js) a bubble collides with, when the provider has them.
      stones: typeof given?.stones?.scatter === 'function' ? given.stones : null,
      id, founder, provider, minerals, owed: (owner, time) => owed(owner, id, time), socket, lessor, delivery, energyDelivery, programs: new Map(), terrain: { name, version, bounds: provider.bounds }, ground, model, things: new Map(), at: -Infinity,
      // Placements that take soil in and use it up, by ID: cubic metres a millisecond.
      feeds: new Map([...(feeds?.get(id) ?? [])].map(([key, kgPerHour]) => [key, kgPerHour / soilDensity('regolith') / 3600000])),
      lapses: new Heap((a, b) => a.time < b.time || a.time === b.time && a.id < b.id),
      meterStart, nextMeter: solStart(marsTime(saved.meter_time ?? meterStart).sol + 1), sun: new Map(),
      // Until the switch below, the site settles under the PUBLIC rules it was stored with.
      publicModel: savedPublicModel, publicRules: publicRules(savedPublicModel),
      floor: saved.floor, through: db.checkpoint(id), seq: db.sequence(id),
      space: new Space(), positions: new Space(), wideFootings: new Space(), roads: new Space(), occupancy: new Occupancy(),
      revision: 0, pauses, edits: new Space(), waiters: new Space(),
      requests: new Map(), rounds: new Map(), charging: new Map(), power: new Map(),
      chargeRates: new Map(), generationRates: new Map(), givers: new Map(),
      powerSettled: new Map(), frozenBanks: new Map(), fabricating: new Map(), refining: new Map(), powerRevision: 0,
      powerVersion: () => site.powerRevision + ':' + marketRevision,
      land: new Land(id, founder, landConfig), dirty: new Map(), logged: new Map(),
      groundRevision: 0, routeCutRevision: 0, recentEdits: [], recentParcels: [], log: { seq: [], box: [], head: 0 },
      bankShare(source, total) {
        const { bankIds, capacity } = site.power.get(source.owner.id);
        const index = bankIds.indexOf(source.id);
        let lo = 0, hi = bankIds.length;
        // Split groups in two so each cumulative reading is monotone and
        // the bank readings add up to the generator's exact millijoules.
        while (hi - lo > 1) {
          const middle = (lo + hi) >> 1;
          const left = Number(BigInt(total) * BigInt(capacity[middle] - capacity[lo]) / BigInt(capacity[hi] - capacity[lo]));
          if (index < middle) {
            total = left;
            hi = middle;
          } else {
            total -= left;
            lo = middle;
          }
        }
        return total;
      },
      generation(source, direct = false) {
        const spec = model(source.design_id), own = site.power.get(source.owner.id);
        if (own?.banks.size) {
          if (!direct && isBank(source, spec)) {
            if (!own.production) {
              const totals = { solar: 0, reactor: 0 };
              for (const id of [...own.generators.keys()].sort(compareIds)) {
                const generator = own.generators.get(id);
                totals.solar += generator.solar;
                totals.reactor += generator.reactor;
              }
              own.production = totals;
            }
            const fraction = own.banks.get(source.id) / own.bankCapacity;
            return { solar: own.production.solar * fraction, reactor: own.production.reactor * fraction };
          }
          return { solar: 0, reactor: 0 };
        }
        return generatorOutput(source, spec, site.publicRules);
      },
    };
    site.overlapsLease = (holder, box) => overlapsLease(site, holder, box);
    site.binState = (thing, t) => binAt(site, thing, t).state;
    site.buildable = (design, owner) => db.buildableDesign(design, owner) && Boolean(designModels(design).current);
    site.readableDesign = (design, owner) => Boolean(store.design?.(design, owner));
    site.buildDesign = (design, owner) => site.buildable(design, owner)
      ? db.designStats(design, DESIGN_STATS_VERSION) ?? computeDesign(db.design(design)) : null;
    site.clearBuild = (pos, radius, kind, time, owner, plot) => clearBuild(site, pos, radius, kind, time, owner, plot);
    for (const link of store.siteLinks?.(id) ?? []) {
      if (link.type !== 'road') continue;
      for (let i = 1; i < link.points.length; i++) {
        const a = link.points[i - 1], b = link.points[i], r = link.width_m / 2;
        site.roads.add(link.id + ':' + i, bounds(a, b, r), { a, b, r });
      }
    }
    if (site.roads.entries.size) {
      const { roads } = site;
      const contains = (ids, x, z) => {
        for (const id of ids) {
          const { box, data: { a, b, r } } = roads.entries.get(id);
          if (x >= box[0] && x <= box[2] && z >= box[1] && z <= box[3] && intersectsCircle(a, b, x, z, r)) return true;
        }
        return false;
      };
      // A wheel sample visits one cell. Large entries are filed separately.
      site.onRoad = (x, z) => {
        if (roads.large.size && contains(roads.large, x, z)) return true;
        const ids = roads.cell(Math.floor(x / roads.grid), Math.floor(z / roads.grid));
        return ids !== undefined && contains(ids, x, z);
      };
    }
    for (const area of areas?.get(id) ?? []) site.land.add({ ...area, site: id, owner: { id: founder, name: 'FOUNDER' }, open: false });
    for (const parcel of db.parcels(id)) if (parcel.kind === 'plot' || landConfig.claims_per_ship) addParcel(site, parcel);
    site.reach = new Reach(site);
    sites.set(id, site);
    for (const tile of db.tiles(id)) {
      ground.replace(tile);
      await pause();
    }
    // Bites logged since their tiles were last written, oldest first.
    for (const { seq, time, bites, ...legacy } of db.bites(id)) {
      const touched = new Set();
      for (const bite of bites ?? [{ ...legacy, legacy: true }]) {
        for (const tile of ground.apply(bite).tiles) touched.add(tile.tx + ':' + tile.tz);
      }
      logBites(site, seq, [...touched], -Infinity);
      site.through = { seq: Math.max(site.through.seq, seq), time: Math.max(site.through.time, time ?? 0) };
      await pause();
    }
    // The 3D layer over the ground: tunnels, overhangs, walls. Stored chunks are
    // loaded as they are. A site stored before this layer existed has edited
    // ground and no chunks: its chunks are made from the ground once, and kept.
    site.voxels = createVoxelWorld(ground);
    site.voxelCache = new Map();
    const storedVoxels = db.voxels(id);
    // Rows written before the 0.25 m SDF (v1: 0.5 m materials, 8 m chunks, first byte 1) are
    // split by loadChunk into 4 m chunks and stored again as v2 rows, the 8 m row deleted, in
    // one transaction with the corrupt rows dropped. The 8 m and 4 m chunks share the table's
    // keys, so every legacy row is read before any is rewritten, the deletions go first, and
    // a v2 row (newer) wins over a legacy split at the same key. A second start finds only v2.
    // A 0.5 m voxel put what bites made up to half a metre off the ground, so the columns under
    // every legacy row are then laid from the ground again at 0.25 m (the sync keeps tunnels
    // and placed walls), and what that changes is stored in the same transaction.
    const isLegacy = (row) => row.data?.[0] === 1;
    const drops = [], migrated = new Map(), legacyColumns = new Set();
    let legacyRows = 0;
    for (const row of [...storedVoxels.filter(isLegacy), ...storedVoxels.filter((row) => !isLegacy(row))]) {
      const key = `${row.cx},${row.cy},${row.cz}`;
      try {
        const loaded = site.voxels.loadChunk({ cx: row.cx, cy: row.cy, cz: row.cz, rev: row.rev, rle: row.data });
        if (isLegacy(row)) {
          legacyRows++;
          drops.push({ cx: row.cx, cy: row.cy, cz: row.cz, rev: row.rev, rle: null });
          for (let i = 0; i < 2; i++) for (let k = 0; k < 2; k++) legacyColumns.add(`${2 * row.cx + i},${2 * row.cz + k}`);
          for (const chunk of Array.isArray(loaded) ? loaded : loaded ? [loaded] : []) {
            if (!chunk) continue;
            chunk.rev = row.rev;
            migrated.set(chunk.key ?? `${chunk.cx},${chunk.cy},${chunk.cz}`, chunk.rev);
          }
        } else {
          migrated.delete(key);
          site.voxelCache.set(key, { rev: row.rev, b64: rleToBase64(row.data) });
        }
      } catch (err) {
        console.warn('world voxels: dropping corrupt chunk %s (%d,%d,%d): %s', id, row.cx, row.cy, row.cz, err.message);
        drops.push({ cx: row.cx, cy: row.cy, cz: row.cz, rev: row.rev, rle: null });
      }
      await pause();
    }
    const rewrite = new Map(migrated);
    const chunkM = CHUNK_SIZE * VOXEL_M;
    for (const column of legacyColumns) {
      const [cx, cz] = column.split(',').map(Number);
      const synced = site.voxels.syncBounds(cx * chunkM, cz * chunkM, (cx + 1) * chunkM - VOXEL_M, (cz + 1) * chunkM - VOXEL_M, ground);
      for (const key of synced.touchedChunks) if (!rewrite.has(key)) rewrite.set(key, null);
      await pause();
    }
    // Ground a bite moved by less than a 0.5 m voxel left no legacy row at all: every edited
    // ground tile is laid again too, one tile a step so a large site still yields.
    if (legacyRows) {
      for (const tile of ground.tileRefs()) {
        const synced = site.voxels.syncFromGroundTiles([tile], ground);
        for (const key of synced.touchedChunks) if (!rewrite.has(key)) rewrite.set(key, null);
        await pause();
      }
    }
    const siteSeq = db.sequence(id);
    const rewrites = [];
    for (const [key, rev] of rewrite) {
      const [cx, cy, cz] = key.split(',').map(Number);
      const chunk = site.voxels.getChunk(cx, cy, cz);
      const chunkRev = rev ?? siteSeq;
      if (!chunk) {
        // Back to virgin ground (a split equal to it, or one the sync laid flat): no row.
        site.voxelCache.delete(key);
        rewrites.push({ cx, cy, cz, rev: chunkRev, rle: null });
        continue;
      }
      chunk.rev = chunkRev;
      const rle = encodeChunkRLE(chunk);
      rewrites.push({ cx, cy, cz, rev: chunkRev, rle });
      site.voxelCache.set(key, { rev: chunkRev, b64: rleToBase64(rle) });
    }
    // At boot nothing else should hold the store, but a migration must not fail on the 100 ms
    // busy timeout of a turn's transaction: store.transaction waits as long as the store does.
    if (drops.length || rewrites.length) (store.transaction ?? store.stageTransaction)(() => db.writeVoxels(id, [...drops, ...rewrites]));
    if (legacyRows) console.warn('world voxels: %s: %d 8 m chunks stored again as %d 4 m chunks', id, legacyRows, rewrites.filter((r) => r.rle).length);
    if (!storedVoxels.length && ground.tileRefs().length) {
      const synced = site.voxels.syncFromGroundTiles(ground.tileRefs(), ground);
      const rows = voxelRows(site, synced.touchedChunks, siteSeq).rows;
      if (rows.length) store.stageTransaction(() => db.writeVoxels(id, rows));
      await pause();
    }
    // Remember every moved ground column so later digs off spoil piles or refills back to virgin sync cleanly.
    if (ground.tileRefs().length) site.voxels.seedGroundSeen(ground.tileRefs(), ground);
    const legacyFloor = db.legacyFloor(id);
    if (legacyFloor && latest <= boot - KEEP_STREAM_MS) {
      site.floor = Math.max(site.floor, legacyFloor);
      legacySites.set(id, legacyFloor);
    }
    rebuildLive(site);
    for (const row of db.eventIndex(id, site.floor)) logAdd(site, row.seq, row.x0 === null ? null : [row.x0, row.z0, row.x1, row.z1]);
    for (const loaded of db.things(id)) {
      const { current, next, advanceOnFinish, planVersion, ...thing } = loaded;
      if (current && !current.supplying && !thing.plan) {
        thing.plan = fullPlan([current, next].filter(Boolean).map((s) => s.bite ? { ...s, bite: { ...s.bite, legacy: true } } : s));
        if (advanceOnFinish) finishAction(thing);
        thing.due = last(thing.plan).t1;
        if (current.bite) thing.lease = biteBounds(current.bite);
        thing.legacy = true;
      } else if (thing.plan) {
        try {
          // Plans written before the packed format hold full segments.
          thing.plan = planVersion === 2 ? unpackPlan(thing.plan, thing.state) : fullPlan(thing.plan);
          if (planVersion === 2) wires.set(thing.plan, publicWire(loaded.plan));
        } catch { thing.invalidProgram = true; }
      }
      thing.powerTime ??= latest || boot;
      // Lease parts stored before they carried a time hold until the plan ends.
      if (thing.leaseParts) thing.leaseParts = thing.leaseParts.map((part) => Array.isArray(part) ? { box: part, until: Infinity } : part);
      if (thing.plan) thing.plan = fullPlan(thing.plan.map((s) => s.bite && !s.bite.spread_m
        ? { ...s, bite: { ...s.bite, legacyPhysics: true } } : s));
      if (thing.invalidProgram || thing.program && validateWorldProgram(thing.program, { stored: true })) {
        thing.invalidProgram = true;
        if (!thing.designHold) thing.due = boot;
      }
      const stop = pauses.at(-1);
      // A previous boot may have recorded the pause without running any jobs.
      if (!thing.designHold && (thing.program || thing.plan?.length) && stop && thing.gap?.to !== stop.to &&
        (thing.powerTime < stop.to && (gap || prior?.time < stop.to || thing.due <= stop.to ||
          thing.plan?.[0]?.t0 < stop.to))) {
        thing.resume = thing.gap?.from === stop.from ? { ...stop, reason: 'link_down', checkpoint: thing.gap.to }
          : { ...stop, reason: 'link_down' };
      }
      updateThing(site, thing.id, thing);
      await pause();
    }
    if (saved.meter_time === null) transact(() => startMeter(site, meterStart));
    const time = Math.max(latest, Math.min(boot, landingAt ?? Infinity, nextTimer()?.time ?? Infinity));
    // Only settlement uses the old model. Close the old work before exposing
    // any rows or running the first job under the new rules.
    for (const loaded of site.things.values()) {
      const valid = designModels(loaded.design_id).current;
      if (loaded.booksHold || Boolean(valid) !== Boolean(loaded.designHold)) continue;
      transact(() => reconcileDesign(site, site.things.get(loaded.id), time, valid));
    }
    if (savedRateScale !== rateScale || savedPublicModel !== publicModel) {
      // Close active power legs and settle every power source through a common timestamp
      // under the old rate scale and PUBLIC rules before switching, so generated === stored +
      // store_loss + curtailed + direct stays exact, no thing can start a new power leg
      // before settled source powerTime, and active builds / charges immediately re-plan
      // at the new rate.
      let minDue = Infinity;
      for (const thing of site.things.values()) {
        if (!thing.designHold && !thing.booksHold && thing.due !== null && thing.due < minDue) minDue = thing.due;
      }
      const floor = Math.max(latest, db.latestTime(), db.latestPowerTime());
      const transitionTime = Math.max(floor, Math.min(boot, landingAt ?? Infinity, nextTimer()?.time ?? Infinity, site.nextMeter, minDue));
      transact(() => {
        const active = new Set();
        for (const [thingId, thing] of site.things) {
          if (thing.designHold || thing.booksHold) continue;
          if (last(thing.plan)?.power) active.add(thingId);
        }
        if (active.size) closePowerLegs(site, active, transitionTime);
        for (const thing of [...site.things.values()]) {
          if (thing.designHold || thing.booksHold || thing.due === null || thing.due >= transitionTime) continue;
          saveCheckpoint(site, thing, { ...thing, due: transitionTime });
        }
        const sourceIds = [...powerSources(site)].map(({ id: sourceId }) => sourceId);
        for (const sourceId of sourceIds) settleSource(site, site.things.get(sourceId), transitionTime);
        site.powerSettled.clear();
        // A held leg is settled when its meter recovers, under the rules it was planned with.
        if (savedPublicModel !== publicModel) {
          for (const thing of [...site.things.values()]) {
            if (thing.booksHold && !('publicModel' in thing.booksHold)) {
              saveCheckpoint(site, thing, { ...thing, booksHold: { ...thing.booksHold, publicModel: savedPublicModel } });
            }
          }
        }
        activeRateScale = rateScale;
        usePublic(site, publicModel);
        models.clear();
        turn.undo.push(() => {
          activeRateScale = savedRateScale;
          usePublic(site, savedPublicModel);
          models.clear();
          site.power.clear();
          site.rounds.clear();
          site.powerSettled.clear();
          for (const thing of site.things.values()) powerMember(site, thing, true);
        });
        site.power.clear();
        site.rounds.clear();
        for (const thing of site.things.values()) powerMember(site, thing, true);
        site.powerRevision++;
        for (const thing of [...site.things.values()]) {
          if (thing.designHold) continue;
          const spec = model(thing.design_id);
          const fabW = isFabricator(thing, spec) ? spec.fabricator_W : undefined;
          const refW = isRefinery(thing, spec) ? spec.refinery_W : undefined;
          if (fabW !== thing.fabricator_W || refW !== thing.refinery_W) {
            saveCheckpoint(site, thing, { ...thing, fabricator_W: fabW, refinery_W: refW });
          }
        }
        db.siteRateScale(site.id, rateScale, publicModel);
      });
    }
  }
  activeRateScale = rateScale;
  models.clear();
  loading = false;
  for (const id of sites.keys()) for (const { owner, tag } of db.budgets(id)) sched.restore(owner, id, tag);

  if (!sites.size && rejected.size) throw new Error('terrain_mismatch');

  // Founder mode: a machine anyone else owns is held where it stands, its
  // program kept, stopped with reason founder_only, until the mode is open again.
  function reconcileBoot() {
    for (const site of sites.values()) {
      for (const thing of [...site.things.values()]) {
        if (thing.designHold || thing.booksHold || thing.kind !== 'machine' && !thing.fabricator_W && !thing.refinery_W || thing.owner.id === founder) continue;
        if (mode === 'founder' && !thing.held) transact(() => hold(site, thing, boot));
        else if (mode === 'open' && thing.held) {
          transact(() => write(site, boot, { ...thing, held: undefined, reason: null, due: thing.program ? boot : null }));
        }
      }
    }

    if (mode === 'open') for (const site of sites.values()) {
      for (const [owner, entries] of site.programs) {
        if (owner === founder) continue;
        const extra = [...entries.values()].filter((thing) => !thing.egress).map(({ id }) => id).sort(compareIds).slice(PROGRAMS_PER_PLOT * site.land.plots(owner));
        if (!extra.length) continue;
        transact(() => {
          for (const id of extra) cutProgram(site, site.things.get(id), boot, site.land.plots(owner) ? 'program_limit' : 'no_plot');
        });
      }
    }
  }
  const deferBoot = Math.min(landingAt ?? Infinity, nextTimer()?.time ?? Infinity) < boot;
  if (!deferBoot) reconcileBoot();

  // Close a held machine's plan where it stands (the work it did before is
  // kept, its ground included) and take it off the schedule.
  function hold(site, original, time) {
    const cutoff = original.resume?.checkpoint ?? original.resume?.from ?? time;
    const settled = finish(site, original, cutoff);
    drafts.delete(original.id);
    write(site, time, { ...settled.thing, held: true, reason: 'founder_only', due: null, wait: null, resume: null, terminal: null, stall: 0, streak: 0 },
      { ...settled, others: [...settled.others, ...unlink(site, original, cutoff)], cut: cutoff });
    wakeWaiter(site, original.lease ?? original.wait?.box, time, original.id);
  }

  function reconcileDesign(site, original, time, valid) {
    if (valid) {
      const { reason } = original.designHold;
      const row = { ...original, designHold: undefined, reason, powerTime: time, generationTime: undefined, fedTime: time,
        due: original.program && !original.held ? time : null };
      const owner = row.owner.id, plots = site.land.plots(owner);
      const cap = row.program && owner !== founder && !row.egress &&
        (site.programs.get(owner)?.size ?? 0) >= PROGRAMS_PER_PLOT * plots;
      write(site, time, cap ? stopped(row, plots ? 'program_limit' : 'no_plot') : row);
      return;
    }
    const cut = Math.min(time, cutoffOf(original));
    closeCharges(site, original.id, cut);
    original = settleSource(site, site.things.get(original.id), cut);
    const settled = finish(site, original, cut);
    const designHold = { reason: original.wait ? null : original.reason, bank: isBank(original, model(original.design_id)) };
    const thing = { ...settled.thing, designHold, reason: 'invalid_design', due: null, wait: null, resume: null,
      terminal: null, link: null, visit: undefined, chargeCarry: undefined };
    write(site, time, thing, { ...settled, others: [...settled.others, ...unlink(site, original, cut)], cut });
    wakeWaiter(site, original.lease ?? original.wait?.box, time, original.id);
  }

  function siteFor(id) {
    const site = sites.get(id);
    if (rejected.has(id)) refuse(409, 'terrain_mismatch');
    if (!site) refuse(404, 'bad_site');
    return site;
  }

  function lookup(id) {
    if (!thingId(id)) throw refusal(400, 'bad_input', { field: 'id', reason: 'expected a thing id (lowercase letters, digits, _ and -) from machines_list or site_things' });
    const thing = things.get(id);
    if (!thing) refuse(404, 'not_found');
    return thing;
  }

  function transact(fn) {
    if (turn) return fn();
    let result;
    const undo = [], frames = [];
    const active = turn = { undo, frames };
    try { result = store.stageTransaction(fn); }
    catch (error) {
      for (let i = undo.length - 1; i >= 0; i--) undo[i]();
      for (const site of sites.values()) {
        site.rounds.clear();
        site.powerSettled.clear();
        site.stale = true;
      }
      throw error;
    } finally { turn = null; }
    for (const [id, seq, time, json, box] of frames) stream.publish(id, seq, time, json, box);
    tellPhysics(active.physicsNotes);
    if (active.wake) schedule();
    return result;
  }

  function atomic(fn) {
    return transact(() => {
      const active = socketLegs.size > 0, time = active ? now() : null;
      const result = fn();
      if (active) {
        const at = turn.marketTime ?? time;
        if (turn.marketSites) for (const site of turn.marketSites) recheckSockets(at, site);
        else recheckSockets(at);
      }
      marketRevision++;
      return result;
    });
  }

  function recheckSocket(id, time) {
    if (!socketLegs.has(id)) return;
    const receiver = things.get(id), site = siteFor(receiver.site);
    const leg = last(receiver.plan), end = Math.min(leg.t1, cutoffOf(receiver));
    if (time < leg.t0 || time >= end) return;
    const source = site.things.get(leg.power.source);
    // Price this leg without subtracting its own reservation or draw.
    // A fully reserved wallet can legitimately have no quote for a new leg.
    quoting = { site: site.id, leg, source };
    let quote;
    try { quote = site.socket(receiver.owner.id, source, time); }
    finally { quoting = undefined; }
    if (quote?.budget_J > 0 && isDeepStrictEqual(socketTerms(quote.tag), socketTerms(leg.power.tag))) return;
    const settled = finish(site, receiver, time);
    write(site, time, { ...settled.thing, visit: undefined, due: receiver.program ? time : null }, settled);
    turn.wake = true;
  }

  function socketIds(site) {
    return [...socketLegs].filter((id) => !site || things.get(id).site === site).sort(compareIds);
  }

  function recheckSockets(time, site) {
    for (const id of socketIds(site)) recheckSocket(id, time);
  }

  // Remember which stored tiles a logged event's bites changed.
  function logBites(site, seq, keys, since) {
    site.logged.set(seq, keys);
    for (const key of keys) {
      const entry = site.dirty.get(key);
      if (entry) entry.seqs.add(seq);
      else site.dirty.set(key, { since, seqs: new Set([seq]) });
    }
  }

  function unlogBites(site, seq) {
    for (const key of site.logged.get(seq) ?? []) {
      const entry = site.dirty.get(key);
      entry.seqs.delete(seq);
      if (!entry.seqs.size) site.dirty.delete(key);
    }
    site.logged.delete(seq);
  }

  const flushDue = (site, time) => site.logged.size >= FLUSH_BITES ||
    site.dirty.size > 0 && time - site.dirty.values().next().value.since >= FLUSH_MS;

  // Rewrite some stored tiles and drop the logged bites they now contain. A
  // tile is written together with every tile its logged bites also touched, so
  // what is stored is always the tiles plus the log, whenever the process dies.
  function flush(site, time, limit = FLUSH_TILES, force = false) {
    let written = 0;
    while (site.dirty.size && written < limit && (force || flushDue(site, time))) {
      const tiles = new Set([site.dirty.keys().next().value]), entries = new Set();
      for (const key of tiles) {
        for (const seq of site.dirty.get(key).seqs) {
          if (entries.has(seq)) continue;
          entries.add(seq);
          for (const other of site.logged.get(seq)) tiles.add(other);
        }
      }
      const encoded = [...tiles].map((key) => {
        const [tx, tz] = key.split(':').map(Number);
        return encodeTile(site.ground.tileAt(tx, tz) ?? { tx, tz, cells: new Map() });
      });
      const list = [...entries];
      store.stageTransaction(() => db.fold(site.id, Math.max(...list), site.through.time, encoded, list));
      for (const seq of list) site.logged.delete(seq);
      for (const key of tiles) site.dirty.delete(key);
      written += tiles.size;
    }
  }

  // ---- Voxels ----------------------------------------------------------------
  // A chunk's rev is the sequence number of the event that last changed it, so
  // it is the same after a restart and a client can order what it is sent.
  function voxelRows(site, keys, rev) {
    const rows = [], deltas = [];
    const list = keys.map((key) => key.split(',').map(Number))
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    for (const [cx, cy, cz] of list) {
      const key = `${cx},${cy},${cz}`;
      const chunk = site.voxels.getChunk(cx, cy, cz);
      if (!chunk) {
        site.voxelCache?.delete(key);
        rows.push({ cx, cy, cz, rev, rle: null });
        deltas.push({ cx, cy, cz, rev, b64: null });
        continue;
      }
      chunk.rev = rev;
      const rle = encodeChunkRLE(chunk);
      const b64 = rleToBase64(rle);
      site.voxelCache?.set(key, { rev, b64 });
      rows.push({ cx, cy, cz, rev, rle });
      deltas.push({ cx, cy, cz, rev, b64 });
    }
    return { rows, deltas };
  }

  // Keep the chunks of every column a change in `box` ([x0, z0, x1, z1]) can
  // reach, so a turn that fails puts them back as they were: signed distances and
  // materials both. A brush writes up to SDF_BAND_M past its shape and loose ground
  // slumps up to 6 m past a cut (shared/voxels.js SLUMP_MAX_MARGIN_M), a sample further.
  function guardVoxels(site, box) {
    const pad = 2 * VOXEL_M + SDF_BAND_M + 6 + VOXEL_M, area = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
    const before = new Map();
    for (const c of site.voxels.chunksInBox(...area)) {
      before.set(c.key, { cx: c.cx, cy: c.cy, cz: c.cz, rev: c.rev, sdf: c.sdf.slice(), data: c.data.slice() });
    }
    const seenBefore = site.voxels.snapshotGroundSeen(...area);
    turn.undo.push(() => {
      for (const c of site.voxels.chunksInBox(...area)) {
        site.voxelCache?.delete(c.key);
        if (!before.has(c.key)) site.voxels.loadChunk({ cx: c.cx, cy: c.cy, cz: c.cz });
      }
      for (const old of before.values()) {
        site.voxelCache?.delete(`${old.cx},${old.cy},${old.cz}`);
        site.voxels.loadChunk(old);
      }
      site.voxels.restoreGroundSeen(seenBefore);
    });
  }

  // Where a dig's slump may reach for `owner`: ground the owner may work, by the rule the
  // cut itself is checked with (FOUNDER may work its areas, closed ones included).
  function mayChangeFor(site, owner) {
    return (x0, z0, x1, z1) => {
      const rect = [x0, z0, x1, z1];
      return Boolean(site.land.mayWork(owner, rect)) && (owner === founder || !site.land.closedIn(owner, rect).length);
    };
  }

  // The ground a bite can change, as shared/voxels.js works it out.
  function biteArea(bite) {
    try {
      const b = biteBounds(bite);
      if (b.every(Number.isFinite)) return b;
    } catch { /* no soil or spread: its own reach */ }
    const m = (bite.radius ?? 1) + (bite.depth ?? 0) / Math.tan(34 * Math.PI / 180) + 0.75;
    const x2 = bite.x2 ?? bite.x, z2 = bite.z2 ?? bite.z;
    return [Math.min(bite.x, x2) - m, Math.min(bite.z, z2) - m, Math.max(bite.x, x2) + m, Math.max(bite.z, z2) + m];
  }

  function publish(site, time, event, id, internal) {
    const seq = db.event(site.id, time, event, id, internal);
    turn.frames.push([site.id, seq, time, db.lastEvent, event.box ?? null]);
    const held = site.log.seq.length, before = site.seq, floor = site.floor;
    turn.undo.push(() => {
      db.resetSeq(seq);
      site.seq = before;
      site.floor = floor;
      site.log.seq.length = Math.min(site.log.seq.length, held);
      site.log.box.length = Math.min(site.log.box.length, 4 * held);
    });
    logAdd(site, seq, event.box);
    site.seq = seq;
    if (id) site.floor = Math.max(site.floor, db.rotate(site.id, id, KEEP_EVENTS, time - KEEP_STREAM_MS));
    return seq;
  }

  function emitMeter(rows, charge, deliveries, settlement, bankMoves) {
    if (!meter || !rows?.length && !charge && !deliveries?.length && !bankMoves?.length) return;
    const payload = [rows ?? [], charge ? [charge] : undefined, deliveries ?? undefined];
    if (bankMoves?.length) payload.push(bankMoves);
    // Compare the exact refused batch before invoking the callback on recovery.
    // A changed quote or roster may require a person to reconcile it.
    const retry = turn.booksRetry;
    if (retry && retry.index < retry.batches.length) {
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), retry.batches[retry.index++])) {
        throw new Error('held meter batch changed');
      }
    }
    const batches = turn.meterBatches ??= [];
    batches.push(payload);
    try {
      const recorded = meter(...payload);
      if (bankMoves?.length && recorded !== true) throw new Error('held bank moves were not recorded');
    }
    catch (error) {
      const delivery = deliveries?.[0];
      throw Object.assign(new Error('world meter write failed', { cause: error }), {
        code: 'WORLD_METER_WRITE',
        settlement, batches,
        ...(delivery && { order_id: delivery.tag?.id, giver_id: delivery.giver_id, into: delivery.bank ?? delivery.bin_id }),
      });
    }
  }

  function usePublic(site, publicModel) {
    site.publicModel = publicModel;
    site.publicRules = publicRules(publicModel);
  }

  function saveCheckpoint(site, prior, thing) {
    db.writeThing(thing, false);
    turn.undo.push(() => updateThing(site, prior.id, prior));
    updateThing(site, thing.id, thing);
  }

  function settleSource(site, source, time, receiver) {
    if (!source || time <= (source.generationTime ?? source.powerTime)) return source;
    const spec = model(source.design_id), bank = isBank(source, spec);
    if (!bank && !isGenerator(source, spec)) return source;
    const rows = meter ? [] : null;
    const battery_Wh = sourceMeter(site, source, time, rows);
    const settled = { ...source, powerTime: time,
      ...(bank && { state: { ...source.state, battery_Wh } }) };
    // A fabricator or refinery can also store or generate power while its plan advances.
    if (source.kind === 'machine' || source.fabricator_W || source.refinery_W) {
      settled.generationTime = time;
      settled.powerTime = source.powerTime;
    }
    emitMeter(rows ?? [], null, null, { id: source.id, time, receiver, source: true });
    saveCheckpoint(site, source, settled);
    return settled;
  }

  function* powerSources(site, owners = [...site.power.keys()]) {
    for (const owner of [...owners].sort(compareIds)) {
      const power = site.power.get(owner);
      if (!power) continue;
      for (const id of [...new Set([...power.banks.keys(), ...power.generators.keys()])].sort(compareIds)) yield site.things.get(id);
    }
  }

  function startMeter(site, time) {
    const sources = [...powerSources(site)];
    const updates = sources.map((source) => {
      const spec = model(source.design_id);
      if (isBank(source, spec)) {
        const battery_Wh = legacyBankEnergy(site, source, time);
        return { ...source, powerTime: time, state: { ...source.state, battery_Wh } };
      }
      return source.kind === 'machine' ? { ...source, generationTime: time } : { ...source, powerTime: time };
    });
    for (const source of updates) {
      db.writeThing(source, false);
      updateThing(site, source.id, source);
    }
    for (const original of [...site.things.values()]) {
      if (original.kind !== 'machine' || !last(original.plan)?.power) continue;
      const settled = finish(site, original, time);
      const ready = original.resume?.to ?? time;
      const thing = { ...settled.thing, resume: null, wait: null, due: original.program ? ready : null };
      write(site, ready, thing, { ...settled, cut: time });
    }
    db.startMeter(site.id, time);
  }

  function nextMeter(until) {
    let next = null;
    for (const site of sites.values()) {
      const time = site.nextMeter;
      if (time <= until && (!next || time < next.time || time === next.time && site.id < next.site.id)) next = { site, time };
    }
    return next;
  }

  function settleMeter({ site, time }, deadline) {
    // Checkpoint reads include the open intervals on sources still to come.
    // Each completed batch is durable, and replay skips those checkpoints.
    let work = site.meterWork;
    if (!work) {
      const sources = [...powerSources(site)].map(({ id }) => id);
      const idle = [...site.things.values()].filter((thing) => thing.idle && !thing.plan?.length && !thing.resume)
        .map(({ id }) => id).sort(compareIds);
      site.meterWork = work = { sources, idle, index: 0 };
    }
    const before = work.index;
    turn.undo.push(() => { work.index = before; site.meterWork = work; });
    const count = work.sources.length + work.idle.length;
    for (; work.index < count; work.index++) {
      if (work.index !== before && performance.now() >= deadline) return false;
      turn.meterBatches = undefined;
      if (work.index < work.sources.length) {
        measureStep('sol_source', site.id, () => settleSource(site, site.things.get(work.sources[work.index]), time));
        continue;
      }
      const thing = site.things.get(work.idle[work.index - work.sources.length]);
      if (!thing?.idle || thing.plan?.length || thing.resume) continue;
      const state = checkpointAt(thing, time);
      if (state === thing.state) continue;
      const rows = [];
      machineMeter(site, thing, time, rows);
      emitMeter(rows, null, null, { id: thing.id, time });
      saveCheckpoint(site, thing, { ...thing, state, powerTime: time, pending_mJ: (thing.pending_mJ ?? 0) + batteryDraw(rows) });
    }
    db.meterTime(site.id, time);
    turn.undo.push(() => { site.nextMeter = time; });
    site.nextMeter = solStart(marsTime(time).sol + 1);
    site.meterWork = null;
    return true;
  }

  function closeCharges(site, source, time, visits = []) {
    const ids = new Set([...(site.charging.get(source)?.keys() ?? []), ...(site.generationRates.get(source)?.keys() ?? []), ...visits]);
    closePowerLegs(site, ids, time);
  }

  function closeEnergyOrder(siteId, bank, order, time, settling) {
    if (heldOrder(order)) refuse(409, 'books_error');
    const site = siteFor(siteId);
    const matches = (leg) => leg?.power?.tag?.kind === 'energy' && leg.power.tag.id === order;
    const ids = [...(site.charging.get(bank) ?? [])]
      .filter(([id, leg]) => id !== settling && matches(leg)).map(([id]) => id);
    closePowerLegs(site, ids, time, matches);
  }

  function closeSoilOrder(siteId, bin, order, time, settling) {
    if (heldOrder(order)) refuse(409, 'books_error');
    const site = siteFor(siteId), receiver = site.things.get(bin);
    // Paid loads still waiting at the bin for this order look again now, and find it gone.
    for (const waiting of [...site.givers.get(bin)?.values() ?? []].sort((a, b) => compareIds(a.id, b.id))) {
      if (waiting.id === settling || waiting.work?.delivery_order_id !== order || waiting.due <= time ||
        waiting.plan?.some((s) => s.kind !== 'waiting')) continue;
      wakeMachine(site, waiting, time, waiting.wait);
      turn.wake = true;
    }
    const giver = receiver?.link && site.things.get(receiver.link.peer);
    if (!giver || giver.id === settling || giver.link?.peer !== bin || giver.link.tag?.id !== order) return;
    const cut = Math.min(time, cutoffOf(giver));
    const settled = finish(site, giver, cut);
    const { thing } = settled;
    // A short unload has moved no soil. Release both sides and leave the
    // giver to take its no_receiver branch, if it has one.
    const short = cut < giver.link.until;
    const next = short && !fallback(thing, { no_receiver: giver.link.onNoReceiver }, 'no_receiver')
      ? stopped(thing, 'no_receiver', { to: bin, order, why: 'the order closed while the load was going in; no soil moved' })
      : { ...thing, link: null, visit: undefined, due: thing.program ? time : null };
    write(site, time, next, { ...settled, cut, others: [...settled.others, ...unlink(site, giver, cut)] });
    turn.wake = true;
  }

  function gridEnergyReserved(siteId, bank, order, measure = 'deposit') {
    const site = siteFor(siteId);
    let reserved_mJ = 0;
    for (const { segment, cutoff } of site.chargeRates.get(bank)?.values() ?? []) {
      const tag = segment.power.tag;
      if (tag?.kind === 'energy' && tag.id === order) reserved_mJ += depositReading(segment, cutoff)[measure];
    }
    for (const { booksHold, site } of books.values()) {
      const leg = last(booksHold.original.plan);
      if (site === siteId && leg?.power?.source === bank && leg.power.tag?.kind === 'energy' && leg.power.tag.id === order) {
        reserved_mJ += depositReading(leg, Math.min(booksHold.at, cutoffOf(booksHold.original)))[measure];
      }
    }
    return reserved_mJ;
  }

  function gridEndpoint(siteId, id, time, settling = false) {
    const site = siteFor(siteId), thing = site.things.get(id);
    if (!thing?.deployed || thing.designHold || thing.booksHold || !settling && !gridOwner(thing.owner)) return null;
    const spec = model(thing.design_id);
    if (isFabricator(thing, spec)) {
      const build = thing.fabrication, progress = buildAt(thing, Math.min(time, cutoffOf(thing)));
      return { kind: 'fabricator', owner: thing.owner.id, watts: spec.fabricator_W,
        room_mJ: build ? build.total_mJ - progress.used_mJ : 0, ready: build?.started ?? time };
    }
    if (isBank(thing, spec)) {
      const free_mJ = bankSupply(site, thing, time, Infinity).physical, capacity_mJ = Math.floor(spec.battery_Wh * 3_600_000);
      return { kind: 'bank', owner: thing.owner.id, watts: spec.charge_W,
        room_mJ: dischargeRoom(site, thing, spec, time), free_mJ, capacity_mJ,
        soc: capacity_mJ > 0 ? Math.max(0, Math.min(1, free_mJ / capacity_mJ)) : 0 };
    }
    return null;
  }

  function gridHasGeneration(siteId, owner) {
    const site = siteFor(siteId);
    return [...(site.power.get(owner)?.generators.keys() ?? [])].some((id) => gridOwner(site.things.get(id).owner));
  }

  function gridPowerIds(siteId, owner) {
    const site = siteFor(siteId), roster = site.power.get(owner);
    return [...new Set([...roster?.banks.keys() ?? [], ...roster?.generators.keys() ?? [],
      ...site.fabricating.get(owner)?.keys() ?? [], ...site.refining.get(owner)?.keys() ?? []])].sort(compareIds);
  }

  function settleGridPowerSource(siteId, id, time) {
    const site = siteFor(siteId), source = settleSource(site, site.things.get(id), time);
    const rows = [];
    if (source?.fabrication) buildMeter(site, source, Math.min(time, cutoffOf(source)), rows);
    if (source?.refining) refineMeter(site, source, Math.min(time, cutoffOf(source)), rows);
    return rows;
  }

  function settleGridPower(siteId, owners, time) {
    const site = siteFor(siteId);
    const rows = [];
    for (const source of powerSources(site, owners)) settleSource(site, source, time);
    // Open builds and refining jobs still occupy the port. Their rows settle with the job.
    for (const owner of owners) for (const thing of site.fabricating.get(owner)?.values() ?? []) {
      buildMeter(site, thing, Math.min(time, cutoffOf(thing)), rows);
    }
    for (const owner of owners) for (const thing of site.refining.get(owner)?.values() ?? []) {
      refineMeter(site, thing, Math.min(time, cutoffOf(thing)), rows);
    }
    return rows;
  }

  function gridElapsed(siteId, start, end) {
    let elapsed = 0;
    if (end > start) for (const [from, to] of activeTimes(start, end, siteFor(siteId).pauses)) elapsed += to - from;
    return elapsed;
  }

  function gridTransfer(siteId, source, into, sent_mJ, received_mJ, time, rows) {
    const site = siteFor(siteId), target = site.things.get(into), sol = marsTime(time - 1).sol;
    const add = (thing, kind, mJ) => rows.push({ site: siteId, owner_id: thing.owner.id, thing_id: thing.id, sol, kind, mJ, ms: 0 });
    const changeBank = (bank, mJ) => {
      const battery_Wh = (millijoules(bank.state.battery_Wh) + mJ) / MJ_PER_WH;
      saveCheckpoint(site, bank, { ...bank, state: { ...bank.state, battery_Wh } });
    };
    if (source !== 'surplus') {
      const bank = settleSource(site, site.things.get(source), time);
      changeBank(bank, -sent_mJ);
      add(bank, 'discharged', sent_mJ);
    }
    if (target.fabricator_W) {
      const settled = finish(site, target, time);
      const advanced = applyGridBuild(settled.thing, received_mJ);
      write(site, time, { ...advanced, due: time }, settled);
      add(target, 'build', received_mJ);
    } else {
      changeBank(settleSource(site, target, time), received_mJ);
      add(target, 'grid_in', received_mJ);
    }
    add(target, 'grid_loss', sent_mJ - received_mJ);
    add(target, 'grid_sent', sent_mJ);
    emitMeter(rows, null, null, { id: into, time, receiver: source !== 'surplus' ? source : undefined });
    turn.wake = true;
  }

  function closePowerLegs(site, ids, time, matches) {
    for (const id of [...ids].sort(compareIds)) {
      const receiver = site.things.get(id);
      if (!receiver || matches && !matches(last(receiver.plan))) continue;
      const cut = Math.min(time, cutoffOf(receiver));
      const settled = finish(site, receiver, cut);
      write(site, time, { ...settled.thing, due: receiver.program ? time : null }, { ...settled, cut });
    }
  }

  function heldOrder(id) {
    for (const { booksHold: { original } } of books.values()) {
      const tag = original.link?.tag ?? last(original.plan)?.power?.tag;
      if ((tag?.kind === 'energy' || tag?.kind === 'delivery') && tag.id === id) return true;
    }
    return false;
  }

  function containBooks(error) {
    const { settlement, batches } = error;
    const refused = settlement && things.get(settlement.id);
    if (!refused || refused.booksHold) return false;
    const root = things.get(settlement.receiver) ?? refused;
    if (root.booksHold || root.site !== refused.site) return false;
    const site = siteFor(root.site), { time } = settlement;
    const ids = [...new Set([root.id, refused.id, root.link?.peer, ...legSources(last(root.plan))])]
      .filter((id) => site.things.has(id)).sort(compareIds);
    const at = Math.max(time, db.latestTime());
    const hold = { ...settlement, batches: JSON.parse(JSON.stringify(batches)), error: error.cause?.message };
    transact(() => {
      const peers = new Map();
      for (const id of ids) {
        const source = site.things.get(id);
        for (const peer of [...(site.charging.get(id)?.keys() ?? []), ...(site.generationRates.get(id)?.keys() ?? [])]) {
          if (ids.includes(peer)) continue;
          // A different receiver can keep what the bank has already booked.
          const cut = Math.min(time, source.generationTime ?? source.powerTime, peers.get(peer) ?? Infinity);
          peers.set(peer, cut);
        }
      }
      const owners = new Set(ids.map((id) => site.things.get(id).owner.id));
      for (const source of powerSources(site, owners)) {
        if (!ids.includes(source.id)) settleSource(site, source, time);
      }
      for (const [id, cut] of [...peers].sort(([a], [b]) => compareIds(a, b))) {
        const peer = site.things.get(id), { thing, ...closed } = finish(site, peer, Math.min(cut, cutoffOf(peer)));
        write(site, at, { ...thing, powerTime: at, due: peer.program ? at : null }, { ...closed, cut, holdBooks: true });
      }
      const bankDeltas = new Map();
      for (const id of ids) {
        const source = site.things.get(id);
        if (isBank(source, model(source.design_id))) {
          bankDeltas.set(id, millijoules(sourceMeter(site, source, time, [])) - millijoules(source.state.battery_Wh));
        }
      }
      for (const id of ids) {
        const original = site.things.get(id);
        drafts.delete(id);
        const saved = Object.fromEntries(Object.keys(original).sort().map((key) => [key, original[key]]));
        const booksHold = { root: root.id, at, original: saved, bank: bankDeltas.has(id), publicModel: site.publicModel,
          ...(bankDeltas.has(id) && { bankDelta_mJ: bankDeltas.get(id) }),
          ...(id === root.id && { settlement: hold }) };
        write(site, at, { ...stopped(original, 'books_error'), booksHold }, { cut: original.powerTime, holdBooks: true });
      }
      // Published plans may have put tentative bites in the live ground.
      site.stale = true;
    });
    console.error('world books_error %s', JSON.stringify({ site: site.id, things: ids, time, batches: hold.batches, error: hold.error }));
    return true;
  }

  function retryBooks(root, time) {
    const current = books.get(root);
    if (!current) return;
    const site = siteFor(current.site), held = [...books.values()].filter((thing) => thing.booksHold.root === root);
    const { settlement } = current.booksHold;
    const cut = settlement.time;
    // The held leg settles under the PUBLIC rules it was planned with; everything after it under today's.
    const live = site.publicModel, heldModel = 'publicModel' in current.booksHold ? current.booksHold.publicModel : live;
    const asHeld = (fn) => {
      usePublic(site, heldModel);
      try { return fn(); } finally { usePublic(site, live); }
    };
    try {
      transact(() => {
        const owners = new Set(held.flatMap(({ owner, booksHold }) => [owner.id, booksHold.original.owner.id]));
        for (const source of powerSources(site, owners)) settleSource(site, source, time);
        const titles = new Map(held.map(({ id, owner }) => [id, owner]));
        const retry = turn.booksRetry = { batches: settlement.batches, index: 0, titles };
        for (const thing of held) {
          const { original } = thing.booksHold;
          if (!designModels(original.design_id).current) throw new Error('held design changed');
          // The meter validates the participants against the books. Present
          // the old title inside this transaction while it settles their leg.
          if (original.owner.id !== thing.owner.id) db.writeThing(original, false, true);
          turn.undo.push(() => updateThing(site, thing.id, thing));
          updateThing(site, thing.id, original);
        }
        const original = site.things.get(root);
        asHeld(() => {
          if (settlement.source && !settlement.receiver) settleSource(site, original, cut);
          else {
            const closed = finish(site, original, cut);
            const ready = original.terminal ? stopped(closed.thing, original.terminal, original.terminal_detail) : closed.thing;
            write(site, time, { ...ready, due: ready.program ? time : null }, { ...closed, cut });
          }
        });
        if (retry.index !== retry.batches.length) throw new Error('held meter batch missing');
        const bankMoves = [];
        for (const { id, owner, state, booksHold } of held) {
          let settled = site.things.get(id);
          const changed = booksHold.original.owner.id !== owner.id;
          if (booksHold.bank && (changed || booksHold.returnedTo)) {
            const delta = millijoules(settled.state.battery_Wh) - millijoules(state.battery_Wh);
            const previous = booksHold.original.owner.id;
            if (delta) {
              const add = (from, to, rental = false) => {
                if (from === to) return;
                bankMoves.push({ site: site.id, time, thing_id: id, mJ: Math.abs(delta),
                  from: delta > 0 ? from : to, to: delta > 0 ? to : from, ...(rental && { rental }) });
              };
              if (booksHold.returnedTo) add(previous, booksHold.returnedTo, true);
              add(booksHold.returnedTo ?? previous, owner.id);
            }
          }
          if (changed || booksHold.retitled) {
            settled = stopped(settled, null);
            delete settled.tag;
            delete settled.chargeCarry;
          }
          write(site, time, { ...settled, owner, powerTime: time, fedTime: time,
            generationTime: settled.generationTime === undefined ? undefined : time },
          { changeOwner: changed, holdBooks: true, saveBookProgram: true });
        }
        emitMeter([], null, null, { id: root, time }, bankMoves);
        for (const { id, owner, booksHold } of held) {
          const previous = booksHold.original.owner.id;
          if (owner.id !== previous || booksHold.retitled) ownerChanged(id, previous);
        }
      });
    } catch {
      // The original batch is still refused or its inputs no longer match.
      // Restore the hold, with another attempt on the next boot.
    }
  }

  // Commit one change to a thing: its new row, the bites its old plan finished,
  // and the rows of any other things the change touches, as one event.
  function write(site, time, thing, { bites, energy, meterRows, charge, deliveries, others = [], removed, cut = time,
    changeOwner = false, holdBooks = false, saveBookProgram = false } = {}) {
    const id = thing?.id ?? removed;
    let prior = site.things.get(id);
    physicsNote(prior, thing, removed);
    if (!holdBooks && powerChanged(prior, thing)) {
      if (prior) closeCharges(site, prior.id, time);
      const ownerPower = thing && site.power.get(thing.owner.id);
      if (ownerPower && !ownerPower.banks.size && isBank(thing, model(thing.design_id))) {
        for (const source of [...ownerPower.generators.keys()].sort(compareIds)) closeCharges(site, source, time);
      }
      const owners = new Set([prior?.owner.id, thing?.owner.id].filter(Boolean));
      for (const owner of owners) {
        // Changing the roster changes every bank's share of generation.
        // Settle old build allocations before redividing that offer.
        const builds = new Set();
        for (const source of powerSources(site, [owner])) {
          for (const build of site.generationRates.get(source.id)?.keys() ?? []) {
            if (build !== id) builds.add(build);
          }
        }
        closePowerLegs(site, builds, time);
        if (changeOwner) {
          for (const bank of site.power.get(owner)?.bankIds ?? []) closeCharges(site, bank, time);
        }
        if (site.powerSettled.get(owner) === time) continue;
        for (const source of powerSources(site, [owner])) settleSource(site, source, time);
        site.powerSettled.set(owner, time);
      }
      prior = site.things.get(id);
    }
    const oldCharge = last(prior?.plan), newCharge = last(thing?.plan);
    if (!holdBooks && oldCharge !== newCharge) {
      for (const source of new Set(legSources(oldCharge))) settleSource(site, site.things.get(source), cut, id);
      for (const source of new Set(legSources(newCharge))) settleSource(site, site.things.get(source), newCharge.t0);
    }
    if (thing?.kind === 'machine' && isGenerator(thing, model(thing.design_id))) {
      thing.generationTime = prior && isGenerator(prior, model(prior.design_id))
        ? prior.generationTime ?? prior.powerTime : time;
    }
    emitMeter(meterRows, charge, deliveries, { id, time: cut });
    const previous = others.map((other) => site.things.get(other.id));
    const { seq: oldSeq, floor: oldFloor, through: oldThrough } = site;
    const seq = db.peekSeq(), restored = [];
    turn.undo.push(() => {
      for (let i = restored.length - 1; i >= 0; i--) site.ground.restore(restored[i]);
      others.forEach((other, i) => updateThing(site, other.id, previous[i]));
      updateThing(site, id, prior);
      db.resetSeq(seq);
      unlogBites(site, seq);
      Object.assign(site, { seq: oldSeq, floor: oldFloor, through: oldThrough, stale: true });
    });
    const planTags = {};
    const canonical = (item) => {
      keepIdle(site, item);
      // Nothing but the v3 seam sets the v3 payload, and it never removes it: a
      // state rebuilt from a legacy plan keeps the payload the row had.
      const held = site.things.get(item.id)?.state?.v3_payload;
      if (held !== undefined && item.state && item.state.v3_payload === undefined) item.state = { ...item.state, v3_payload: held };
      if (!item.plan?.length) return item;
      // Keep exactly what a reader of the packed plan will rebuild; store commercial
      // tags only in internal_json so public events and snapshots never expose them.
      const wire = packPlan(item.plan, item.state);
      const tags = wireTags(wire);
      if (tags) planTags[item.id] = tags;
      item.plan = unpackPlan(wire, item.state);
      wires.set(item.plan, publicWire(wire));
      return item;
    };
    if (thing) {
      if (thing.kind === 'placement') {
        const spec = model(thing.design_id);
        if (!thing.designHold) {
          thing.fabricator_W = isFabricator(thing, spec) ? spec.fabricator_W : undefined;
          thing.refinery_W = isRefinery(thing, spec) ? spec.refinery_W : undefined;
        }
        const source = (thing.fabricator_W || thing.refinery_W) && !thing.designHold && !thing.booksHold && !prior?.designHold && site.things.get(thing.id);
        if (source && (isBank(thing, spec) || isGenerator(thing, spec))) {
          thing.generationTime = source.generationTime ?? source.powerTime;
          if (isBank(thing, spec)) thing.state = { ...thing.state, battery_Wh: source.state.battery_Wh };
        }
      }
      canonical(thing);
      thing.plan_seq = thing.plan?.length ? seq : null;
    }
    for (const other of others) {
      if (other.meterRows?.length) emitMeter(other.meterRows, null, null, { id: other.id, time: cut });
      delete other.meterRows;
      canonical(other);
      if (!other.plan?.length) other.plan_seq = null;
      else if (!wiredBefore(other, site)) other.plan_seq = seq;
    }
    const titles = turn.booksRetry?.titles;
    const visible = titles ? (item, at) => {
      const owner = titles.get(item.id);
      return view(owner && owner.id !== item.owner.id ? { ...item, owner } : item, at);
    } : view;
    const changed = thing ? [keepOut(thing, visible(thing, time))] : [];
    for (const other of others) changed.push(keepOut(other, visible(other, time)));
    let box = prior ? extent(prior).box : null;
    for (const item of thing ? [thing, ...others] : others) box = join(box, extent(item).box);
    // The snapshot's row is kept without the rental, which can end without a write; the change carries it.
    if (thing) rows.set(thing, JSON.stringify(changed[0]));
    for (const [i, item] of (thing ? [thing, ...others] : others).entries()) rental(site, item, changed[i]);
    // The bites go into the ground, and the voxels follow it, before the event
    // is written: the event carries the chunks they changed.
    const touched = new Set();
    let area = null, voxels = null;
    if (bites?.length) {
      if (site.stale) rebuildLive(site);
      // Bites already applied to the live ground are folded in as they were made.
      const record = site.applied.get(id)?.seq === prior?.plan_seq ? site.applied.get(id) : null;
      const edits = record?.edits.slice(0, bites.length) ?? [];
      while (edits.length < bites.length) edits.push(applyBite(site, id, prior?.plan_seq, bites[edits.length]));
      for (const edit of edits) {
        const { before, after } = site.ground.merge(edit);
        restored.push(before);
        for (const tile of after) touched.add(tile.tx + ':' + tile.tz);
        if (edit.bounds) area = join(area, edit.bounds);
      }
      let syncBox = area;
      for (const bite of bites) syncBox = join(syncBox, biteArea(bite));
      if (syncBox) {
        guardVoxels(site, syncBox);
        const result = site.voxels.syncBounds(syncBox[0], syncBox[1], syncBox[2], syncBox[3], site.ground);
        if (result.touchedChunks.length) {
          voxels = voxelRows(site, result.touchedChunks, seq);
          if (result.bounds) box = join(box, [result.bounds[0], result.bounds[2], result.bounds[3], result.bounds[5]]);
        }
      }
    }
    publish(site, time, {
      v: 2, things: changed, ...(box && { box }),
      ...(prior?.plan_seq != null && { prev: { plan_seq: prior.plan_seq, end: cut } }),
      ...(energy && { energy }), ...(removed && { removed }), ...(voxels && { voxels: voxels.deltas }),
    }, id, Object.keys(planTags).length ? { tags: planTags } : undefined);
    if (bites?.length) {
      const stamp = bites.at(-1).time;
      db.logBites(site.id, seq, stamp, bites.map(({ time: _t, thing_id: _id, ...bite }) => bite));
      if (voxels) db.writeVoxels(site.id, voxels.rows);
      logBites(site, seq, [...touched], time);
      site.through = { seq, time: Math.max(site.through.time, stamp) };
      // What the bites did for the owner's claims is saved with them.
      if (area) saveClaims(site, prior.owner.id, area);
    }
    if (prior?.plan_seq != null) {
      site.applied.delete(id);
      site.planned.delete(id);
    }
    if (thing) {
      const saveProgram = saveBookProgram || prior?.program !== thing.program || prior?.invalidProgram || thing.legacy || !prior;
      delete thing.legacy;
      db.writeThing(thing, saveProgram, changeOwner);
      updateThing(site, id, thing);
    } else {
      db.removeThing(id);
      updateThing(site, id, null);
    }
    for (const other of others) {
      db.writeThing(other, false);
      updateThing(site, other.id, other);
    }
    // A machine that has begun to wait for a load wakes the machines waiting to
    // give it one. So does a bin whose own work (a build, or another giver's
    // unload, written alongside it) is over: it may take soil now, or have room for it.
    for (const bin of thing ? [thing, ...others] : others) {
      if (!site.givers.has(bin.id)) continue;
      const binFree = bin.kind === 'placement' && !bin.program && !bin.fabrication && !bin.refining && !bin.plan?.[planIndex(bin.plan, time)];
      if (!binFree && !(last(bin.plan)?.kind === 'load' && !last(bin.plan).take)) continue;
      for (const giver of [...site.givers.get(bin.id).values()].sort((a, b) => compareIds(a.id, b.id))) {
        if (giver.due <= time || giver.plan?.some((s) => s.kind !== 'waiting')) continue;
        const due = replayingLanding || turn?.chronological ? time : Math.max(time, observedThrough);
        wakeMachine(site, giver, due, giver.wait);
      }
    }
  }

  // A claim lapses seven sols after the last cut or load its owner landed on
  // it. The lapse is a job with a time, taken in order with every machine's:
  // the answer cannot depend on how time was stepped or on a restart. Work
  // counts from the instant its bite lands (applyBite), and is saved in the
  // transaction that folds the bite into the stored ground.
  function addParcel(site, parcel) {
    site.land.add(parcel);
    if (parcel.kind === 'claim') site.lapses.push({ time: parcel.worked + parcel.lapse, id: parcel.id });
  }

  function touchClaims(site, owner, box, time) {
    for (const parcel of site.land.owned(owner)) {
      if (parcel.kind !== 'claim' || !overlaps(parcel.rect, box) || !(time > parcel.worked)) continue;
      parcel.worked = time;
      site.lapses.push({ time: time + parcel.lapse, id: parcel.id });
    }
  }

  function saveClaims(site, owner, box) {
    for (const parcel of site.land.owned(owner)) {
      if (parcel.kind !== 'claim' || !overlaps(parcel.rect, box) || parcel.saved === parcel.worked) continue;
      parcel.saved = parcel.worked;
      const { saved, ...row } = parcel;
      db.writeParcel(row);
    }
  }

  /** The next claim due to lapse at or before `until`, or null. Entries a later bite has overtaken are dropped. */
  function nextLapse(until) {
    let found = null;
    for (const site of sites.values()) {
      for (;;) {
        const first = site.lapses.first;
        if (!first) break;
        const parcel = site.land.parcels.get(first.id);
        if (parcel?.kind === 'claim' && parcel.worked + parcel.lapse === first.time) {
          if (first.time <= until && (!found || first.time < found.time || first.time === found.time && first.id < found.parcel.id)) found = { site, parcel, time: first.time };
          break;
        }
        site.lapses.pop();
      }
    }
    return found;
  }

  // A machine's lease is the ground its plan's bite reads and changes, held
  // from the moment the plan is written until the plan has ended and its bite
  // is folded into the stored ground. A plan ends with its bite (see
  // forecast), so that is the moment the bite lands: `until` says when.
  //
  // Nobody may work out a bite on ground another machine holds. That is what
  // makes a bite worked out in advance exact when it lands, lets the stored
  // tiles plus the bites of running plans always add up to the ground, and
  // folds overlapping bites into the tiles in the order they happened.
  const partsOf = (holder) => holder.leaseParts ?? (holder.lease ? [{ box: holder.lease, until: Infinity }] : []);

  function overlapsLease(site, id, box) {
    return partsOf(site.things.get(id)).some((part) => overlaps(part.box, box));
  }

  /** The part another machine holds over this box that is freed last, or null when the box is free. */
  function heldBy(site, box, id) {
    let found = null;
    site.edits.query(box, id, (holder) => {
      for (const part of partsOf(site.things.get(holder))) {
        if (overlaps(part.box, box) && (!found || part.until > found.until)) found = part;
      }
      return false;
    });
    return found;
  }

  const activeOverlapping = (site, box, id) => heldBy(site, box, id) !== null;

  // Work areas are only ever contested between one owner's own machines: the
  // land rules keep everyone else's cuts off this ground. Whoever asks for free
  // ground gets it; a machine that finds none waits and is woken when some is released.
  const waiterOrder = (a, b) => a.wait.since - b.wait.since || compareIds(a.id, b.id);

  function reserve(site, thing, box, lease) {
    if (lease[2] - lease[0] > MAX_LEASE_M || lease[3] - lease[1] > MAX_LEASE_M) return 'plan_boundary';
    return heldBy(site, box, thing.id);
  }

  function wakeWaiter(site, lease, time, released) {
    if (!lease) return;
    const waiters = site.waiters.find(lease, released).filter((other) =>
      other.wait.reason === 'reserved' && !activeOverlapping(site, other.wait.box, other.id));
    waiters.sort(waiterOrder);
    const due = replayingLanding || turn?.chronological ? time : Math.max(time, observedThrough);
    for (const head of waiters) {
      if (head.due <= time || due >= head.due || head.plan?.some((s) => s.kind !== 'waiting')) continue;
      wakeMachine(site, head, due, { ...head.wait, until: due });
    }
  }

  function wakeMachine(site, original, due, wait) {
    const { thing, meterRows } = finish(site, original, due);
    const awake = { ...thing, plan_seq: null, due, wait };
    emitMeter(meterRows, null, null, { id: original.id, time: due });
    saveCheckpoint(site, original, awake);
  }

  // `detail`: what an agent needs to act on the reason (what blocked a route, the limits that applied).
  function stopped(thing, reason, detail) {
    const { invalidProgram, ...valid } = thing;
    // A finished program keeps what its last delivery step had to say.
    return { ...valid, outcome: reason === 'done' ? valid.outcome : undefined, detail: detail ?? undefined, terminal_detail: undefined, replaced: undefined,
      program: null, due: null, reason, pc: 0, loops: {}, work: null,
      plan: null, lease: null, leaseParts: null, wait: null, terminal: null, resume: null, stall: 0, streak: 0, link: null,
      visit: undefined, egress: undefined, fabrication: undefined, refining: undefined, driveCursors: undefined, routeCut: undefined,
      physics: undefined };
  }

  function waitFor(thing, result, time) {
    const before = thing.wait;
    const count = Math.min((before?.count ?? -1) + 1, 6);
    const step = (result.source ? 10000 : 500) * 2 ** Math.min(result.source ? 3 : 6, count);
    const retry = time + step + jitter(thing.id, Math.min(3000, step));
    // A wait for ground says when the ground comes free. One millisecond later it is.
    // A power round counts only the machines whose wait ended by its start (shares() in
    // world-power.js): a wait at a source that ends mid-round (a deposit, or a leg that
    // stopped early) would wake to a round that leaves it out, so it lasts to the next.
    const round = buildRounds.ROUND_MS;
    const until = result.until !== undefined ? result.source ? Math.ceil(Math.max(time + 1, result.until) / round) * round
      : Math.max(time + 1, result.until + (result.wait === 'reserved' ? 1 : 0))
      : result.source ? Math.ceil(retry / round) * round : retry;
    return { reason: result.wait, until, count, since: before?.since ?? time,
      ...(result.box && { box: result.box }), ...(result.source && { source: result.source, target: result.target }),
      ...(result.build_mJ !== undefined && { build_mJ: result.build_mJ }),
      ...(result.refine_mJ !== undefined && { refine_mJ: result.refine_mJ }),
      ...(result.refine_W !== undefined && { refine_W: result.refine_W }),
      ...(result.peer && { peer: result.peer }), ...(result.room_m3 !== undefined && { room_m3: result.room_m3 }),
      ...(result.detail && { detail: result.detail }) };
  }

  // ---- adf/1 vehicles: physical steps run in MuJoCo ----------------------------
  // A machine built to an `adf/1` design (not a flyer or a structure). Grandfathered
  // `adf/0` machines keep the kinematic planner.
  function adf1Vehicle(thing) {
    if (thing?.kind !== 'machine' || typeof thing.design_id !== 'string') return false;
    let known = adf1Designs.get(thing.design_id);
    if (known === undefined) {
      let design = null;
      try { design = db.design(thing.design_id); } catch { design = null; }
      known = design?.format === 'adf/1' && design.kind !== 'flyer' && design.kind !== 'structure';
      adf1Designs.set(thing.design_id, known);
    }
    return known;
  }

  function physicalStep(thing, step) {
    return PHYSICAL_STEPS.includes(step?.kind) && adf1Vehicle(thing);
  }

  const roundCm = (v) => Math.round(v * 100) / 100 || 0;
  // Where the bubble drives the machine, leg by leg: a dig or grade drives to its start and
  // works along to its end; an escape dig digs its way towards the point.
  function physicsLegs(step) {
    const at = (p) => [roundCm(p[0]), roundCm(p[1])];
    if ((step.kind === 'dig' || step.kind === 'grade') && point(step.from) && point(step.to)) {
      return [{ pos: at(step.from), dig: false }, { pos: at(step.to), dig: true }];
    }
    if (step.kind === 'dig' && point(step.escape)) return [{ pos: at(step.escape), dig: true }];
    return [{ pos: at(step.pos), dig: false }];
  }

  // The hold a physical step plans: a wait, with the step marked on the machine so the
  // physics driver, and the bubble's answer, know which step it is.
  function physicsWait(original, thing, step, t) {
    const prev = original.physics;
    thing.physics = prev && prev.pc === thing.pc && prev.kind === step.kind ? prev
      : { key: `${thing.pc}@${t}`, pc: thing.pc, kind: step.kind, legs: physicsLegs(step), since: t };
    return { wait: 'physics', until: t + PHYSICS_HOLD_MS,
      detail: { step: step.kind, target: last(thing.physics.legs).pos, mode: 'stock_firmware' } };
  }

  // What the physics driver hears of a machine whose step began, or ended or was dropped.
  function physicsNote(prior, thing, removedId) {
    if (!physicsDrivers.size || !turn) return;
    const id = thing?.id ?? removedId, before = prior?.physics, after = thing?.physics;
    let note = null;
    if (after && thing.wait?.reason === 'physics' && thing.program && (thing.wait !== prior?.wait || before?.key !== after.key)) {
      note = physicsStart(thing);
    } else if (before && (!after || after.key !== before.key)) {
      note = { type: 'stop', machineId: id, siteId: prior.site, key: before.key, action: before.kind,
        reason: !thing ? 'removed' : thing.reason ?? (thing.program ? 'next_step' : 'idle') };
    }
    if (note) (turn.physicsNotes ??= new Map()).set(id, note);
  }

  function physicsStart(thing) {
    const { key, kind, legs, pc } = thing.physics, step = compiledStep(thing, pc);
    // Copies: the driver must never hold the stored program or marker.
    return { type: 'start', machineId: thing.id, siteId: thing.site, key, action: kind, mode: 'stock_firmware',
      step: step ? JSON.parse(JSON.stringify(step)) : { kind }, legs: legs.map((l) => ({ pos: [...l.pos], dig: l.dig })),
      targetPos: [...last(legs).pos] };
  }

  function compiledStep(thing, pc) {
    try {
      const probe = { ...thing, pc, loops: { ...thing.loops } };
      return instruction(probe, model(thing.design_id), now(), new Map()).step ?? null;
    } catch { return null; }
  }

  function tellPhysics(notes) {
    if (!notes?.size || !physicsDrivers.size) return;
    const list = [...notes.values()];
    // After the commit, and never inside the caller's stack: a driver may write back.
    queueMicrotask(() => {
      for (const note of list) {
        for (const driver of physicsDrivers) {
          try { driver(note); } catch (error) { console.error('world physics driver:', error); }
        }
      }
    });
  }

  // Turn the program into the next plan: segments from `time` on, with the
  // ground they will change reserved.
  function* forecast(site, original, time, meter = { work: 0 }) {
    const spec = model(original.design_id);
    if (!spec.computer || !spec.linked) return stopped(original, !spec.computer ? 'no_computer' : 'no_link');
    // Set again below only if this plan ends holding the machine for a physical step.
    const thing = { ...original, loops: { ...original.loops }, work: original.work && { ...original.work }, physics: undefined };
    let startState = original.state;
    const ground = site.live.fork();
    let t = time, lease = null, candidate, wait = null, terminal = null, terminalDetail, steps = 0, deliver = null;
    const plan = [], leaseParts = [], repeatStarts = new Map();
    let visit;
    const stand = (state) => mayStand(site, thing, spec, state.pos, visit);
    let crossing = null;
    let swept = false, pure = true, handled = 0, kind = null;
    const edits = [], retreats = [], driveCursors = [];
    // What the planners ask of the site while they forecast. `held` and
    // `reserve` answer for other machines' leases; `prepare` works a bite out
    // on the forecast's own ground and counts what it cost.
    const planning = { ...site, ground, legCache: new Map(), meter,
      protect: (item, box, at, core, until) => protectedIn(site, item, box, at, core, until),
      held: (item, box) => heldBy(site, box, item.id),
      pendingAt: (item, pos, radius) => heldBy(site, bounds(pos, pos, radius), item.id),
      prepare: (bite) => {
        const edit = ground.prepare(bite);
        meter.work += edit.work;
        return edit;
      },
      reserve: (item, box) => {
        candidate = join(lease, box);
        return reserve(site, item, box, candidate);
      } };

    // A program's first plan is short, so the machine starts at once. Each plan
    // of travel or waiting after it looks four times further ahead.
    const streak = original.streak ?? 0;
    const travel = Math.min(TRAVEL_HORIZON_MS, PLAN_HORIZON_MS * 4 ** Math.min(streak, 8));
    for (let work = 0; work < 512 && steps < MAX_PLAN_SEGMENTS; work++) {
      if (work) yield;
      const span = t - time;
      // A plan never ends with the machine down in its cut: it is planned out first.
      const inCut = thing.work?.phase === 'back' || thing.work?.phase === 'leave';
      if (!inCut && crossing === null && span >= (pure ? travel : PLAN_HORIZON_MS)) break;
      const ins = instruction(thing, spec, t, repeatStarts);
      if (ins.yield) { terminal = 'idle_loop'; break; }
      // Power, and anything that meets another machine, is planned at its own time.
      if (plan.length && crossing === null && ['charge', 'discharge', 'transfer', 'load', 'build', 'refine'].includes(ins.step?.kind)) break;
      visit = (ins.step && stepVisit(site, thing, ins.step.source ?? ins.step.to, t, ins.step.kind, ins.step.order)) || undefined;
      if (ins.step && !stand(thing.state) && ins.step.kind !== 'go_to') {
        const canCross = visit && (crossing !== null || site.land.mayEnter(thing.owner.id, ...thing.state.pos,
          radiusOf(thing, spec), visit.plot, site.lessor(thing.id)));
        if (!canCross) {
          // A paid load waiting on the buyer's plot whose order has gone: the receiver is
          // what is missing, and the step's own fallback for that takes over.
          const gone = ins.step.kind === 'transfer' && !visit && thing.visit?.source === ins.step.to;
          if (gone && fallback(thing, ins.on, 'no_receiver')) {
            thing.visit = undefined;
            continue;
          }
          terminal = gone ? 'no_receiver' : 'no_entry';
          if (gone) terminalDetail = { to: ins.step.to, why: 'the order is gone (filled, cancelled or expired), and with it the leave to stand on the buyer\'s plot' };
          if (terminal === 'no_entry') terminalDetail = { standing_on: 'another owner\'s land, where it may not start this step',
            hint: 'go_to your own land (or nearest_clear) first; in a program, put a go_to between the step that brought it here and this one',
            ...routeDetail(site, thing, spec, thing.state.pos, visit, { stop: 'no_entry' }) };
          break;
        }
        crossing ??= plan.length;
      }
      const cursor = thing.work && { ...thing.work };
      candidate = lease;
      kind = ins.step?.kind ?? kind;
      meter.kind = kind;
      let result = ins;
      if (plan.length && (ins.step?.kind === 'build' || ins.step?.kind === 'refine')) {
        thing.work = cursor;
        break;
      }
      if (ins.step?.kind === 'build') result = yield* buildAction(planning, thing, spec, ins.step, t, segment);
      else if (ins.step?.kind === 'refine') {
        const prevState = thing.state;
        result = yield* refineAction(planning, thing, spec, ins.step, t, segment);
        if (!plan.length && thing.state !== prevState) startState = thing.state;
      } else if (ins.step && physicalStep(original, ins.step)) {
        // Never the kinematic drive or dig: the machine waits where it is for its bubble.
        result = plan.length ? { wait: 'plan_boundary' } : physicsWait(original, thing, ins.step, t);
      } else if (ins.step) result = (thing.fabricator_W || thing.refinery_W) && !['wait', 'transfer'].includes(ins.step.kind)
        ? { stop: 'not_a_machine' } : yield* planAction(planning, thing, spec, ins.step, t, visit);
      if (result.product) {
        finishAction(thing);
        return { ...thing, fabrication: undefined, wait: null, plan: null, due: t, product: result.product };
      }
      if (result.wait === 'plan_boundary' && plan.length) {
        thing.work = cursor;
        break;
      }
      if (result.stop) {
        if (ins.step?.kind === 'build') thing.fabrication = undefined;
        if (ins.step?.kind === 'refine') thing.refining = undefined;
        if (!ins.step || !fallback(thing, ins.on, result.stop)) {
          terminal = result.stop;
          terminalDetail = result.detail;
          break;
        }
        // Save the selected branch and resume it in the next forecast. A
        // batch without an action still has to give up time as well as units.
        if (++handled < 16 || crossing !== null) continue;
        if (plan.length) break;
        result = { wait: 'planning' };
      }
      if (result.wait) {
        if (visit && visitQueue(result.wait)) thing.visit = visit;
        else thing.visit = undefined;
        wait = waitFor(thing, result.wait === 'plan_boundary' ? { wait: 'reserved' } : result, t);
        if (!plan.length) {
          plan.push(idling(thing, segment('waiting', t, wait.until - t, thing.state, thing.state, { reason: wait.reason })));
        } else wait = { ...wait, until: t };
        break;
      }
      if (result.advance) { finishAction(thing); continue; }
      if (result.skip) { swept = true; continue; }
      // Every published action must advance the plan clock. No-op actions
      // advance the cursor explicitly instead of publishing an empty segment.
      if (result.current?.t0 !== t || !Number.isFinite(result.current.t1) || result.current.t1 <= t) {
        terminal = 'idle_loop';
        break;
      }
      const end = ['wait', 'load'].includes(result.current.kind) ? idling(thing, result.current) : result.current;
      if (end.kind === 'grade' && result.edit?.carry_retained !== undefined) end.carry_retained = result.edit.carry_retained;
      // Ground is not held for a bite far in the future: the drive to it is a plan of its own.
      if (result.edit && plan.length && end.t1 - time > MAX_LEASE_MS) {
        thing.work = cursor;
        break;
      }
      thing.visit = visit;
      if (end.kind === 'drive') {
        if (['go_to', 'charge', 'discharge', 'transfer'].includes(ins.step?.kind)) {
          driveCursors.push({ t0: end.t0, t1: end.t1, pc: thing.pc, loops: { ...thing.loops } });
        }
        if (stand(end.end)) crossing = null;
        else crossing ??= plan.length;
      }
      steps++;
      if (end.kind === 'wait' && last(plan)?.kind === 'wait') {
        plan[plan.length - 1] = { ...last(plan), t1: end.t1, end: end.end };
      } else plan.push(end);
      thing.wait = null;
      if (end.kind !== 'drive' && end.kind !== 'wait') pure = false;
      if ('heat' in result) thing.heat = result.heat;
      if (result.retreats) retreats.push(...result.retreats);
      if (result.edit) {
        ground.merge(result.edit);
        edits.push(result.edit);
        planning.legCache.clear();
        lease = candidate;
        leaseParts.push({ box: result.edit.reads, until: end.t1 });
      }
      t = end.t1;
      thing.state = end.end;
      if (result.deliver) deliver = { ...result.deliver, onNoReceiver: ins.on?.no_receiver };
      if (result.advanceOnFinish) finishAction(thing);
      if (result.boundary) {
        // The power roster keeps the request while the leg runs. It is not a public wait.
        wait = end.kind === 'discharge' ? null : original.wait;
        break;
      }
      // A plan ends with its bite: the ground it holds is released the moment
      // the bite lands, and the next machine works on ground that has it in.
      if (result.edit) break;
    }
    if (crossing !== null) {
      // A route can turn within an open foreign plot. Keep the crossing only
      // if the same plan gets all the way out, even if the battery runs flat.
      const at = thing.state.pos, plot = refusingParcel(site, thing, spec, at);
      terminalDetail = { why: 'the plan would end on another owner\'s land, which it may cross but not stop on', at: at.map((v) => Math.round(v * 100) / 100),
        ...(plot && { parcel: plot.id, parcel_owner: plot.owner.name }), ...(terminal && terminal !== 'no_entry' && { because: terminal }),
        ...(typeof terminalDetail?.why === 'string' && terminal !== 'no_entry' && { because_why: terminalDetail.why }) };
      plan.length = crossing;
      while (driveCursors.at(-1)?.t0 >= (last(plan)?.t1 ?? time)) driveCursors.pop();
      thing.state = last(plan)?.end ?? startState;
      thing.visit = undefined;
      terminal = 'no_entry';
      wait = null;
    }
    if (!plan.length && !terminal) {
      // Nothing could be planned. A few tries, then say why.
      const stall = (original.stall ?? 0) + 1;
      if (stall >= STALL_LIMIT || !swept) {
        return stopped(thing, !swept ? 'idle_loop' : kind === 'dig' ? 'dig_blocked' : kind === 'dump' ? 'dump_full' : 'blocked');
      }
      wait = waitFor(thing, { wait: 'planning' }, time);
      plan.push(idling(thing, segment('waiting', time, wait.until - time, thing.state, thing.state, { reason: 'planning' })));
      return { ...thing, state: startState, plan, lease: null, leaseParts: null, wait, terminal, reason: null, due: wait.until, stall };
    }
    if (!plan.length) return stopped(thing, terminal, terminalDetail);
    // A plan of very many short segments still has to account for a minute.
    if (steps >= MAX_PLAN_SEGMENTS && !terminal && t - time < MIN_PLAN_SPAN_MS) {
      plan.push(idling(thing, segment('waiting', t, time + MIN_PLAN_SPAN_MS - t, thing.state, thing.state, { reason: 'throttled' })));
    }
    return { ...thing, state: startState, plan, lease, leaseParts: lease ? leaseParts : null,
      driveCursors: driveCursors.length ? driveCursors : undefined, wait, terminal, terminal_detail: terminal ? terminalDetail : undefined, reason: null,
      due: last(plan).t1, stall: plan.some((s) => s.kind !== 'waiting') ? 0 : original.stall ?? 0,
      streak: pure && !wait ? streak + 1 : 0, ...(edits.length && { edits }), ...(retreats.length && { retreats }),
      ...(deliver && { deliver }) };
  }

  // Close a thing's plan at `time`: its state then, the bites that had happened,
  // and the energy that moved.
  function finishPart(site, original, time) {
    const bin = site.feeds.has(original.id) ? binAt(site, original, time) : null;
    const reached = bin?.state ?? checkpointAt(original, time);
    // Legacy plans only carry the legacy keys: keep the v3 payload through them.
    const end = original.state?.v3_payload !== undefined && reached.v3_payload === undefined
      ? { ...reached, v3_payload: original.state.v3_payload } : reached;
    const bites = bitesThrough(original, time);
    const power = last(original.plan)?.power;
    const elapsed = (s) => Math.max(0, Math.min(1, (time - s.t0) / (s.t1 - s.t0)));
    const others = [];
    let energy;
    if (power) {
      const source = site.things.get(power.source);
      const f = elapsed(last(original.plan));
      energy = { owner_id: original.owner.id, thing_id: original.id, source_id: power.source,
        source_owner_id: source?.owner.id ?? original.owner.id, drawn_J: (power.generation_Wh + power.storage_Wh) * f * 3600,
        generated_J: power.generation_Wh * f * 3600, storage_J: power.storage_Wh * f * 3600 };
    } else {
      const spent_J = Math.max(0, original.state.battery_Wh - end.battery_Wh) * 3600;
      if (spent_J) energy = { owner_id: original.owner.id, thing_id: original.id, spent_J };
    }
    const thing = { ...original, state: end, powerTime: time, plan: null, lease: null, leaseParts: null, due: time,
      driveCursors: undefined, routeCut: undefined,
      link: original.link && original.link.until > time ? original.link : null };
    if (bin) Object.assign(thing, { soil_mJ: bin.soil_mJ, fed: bin.fed, fed_mJ: bin.fed_mJ, fedTime: time });
    // A paid discharge counts what it has given against its order over the step's legs.
    const leg = last(original.plan);
    if (leg?.kind === 'discharge' && leg.power?.tag?.kind === 'energy' && time > leg.t0) {
      thing.work = { ...thing.work, given_mJ: (original.work?.given_mJ ?? 0) + depositReading(leg, Math.min(time, leg.t1)).given };
    }
    const meterRows = [];
    machineMeter(site, original, time, meterRows);
    if (original.kind === 'machine') settleMaterials(site, original, thing, time, meterRows);
    if (original.fabrication) {
      const progress = buildAt(original, time);
      thing.fabrication = { ...original.fabrication, used_mJ: progress.used_mJ };
      if (thing.wait?.build_mJ !== undefined) thing.wait = { ...thing.wait, build_mJ: thing.fabrication.total_mJ - progress.used_mJ };
      const baseNext = { ...thing.state, soil: progress.soil };
      if (progress.stock) baseNext.stock = progress.stock;
      else delete baseNext.stock;
      thing.state = 'ore' in progress ? withOre(baseNext, progress.ore) : baseNext;
      thing.soil_mJ = progress.soil_mJ;
      if (progress.stock_mJ) thing.stock_mJ = progress.stock_mJ;
      else delete thing.stock_mJ;
      buildMeter(site, original, time, meterRows);
    }
    if (original.refining) {
      const progress = refineAt(original, time);
      thing.refining = { ...original.refining, used_mJ: progress.used_mJ };
      if (thing.wait?.refine_mJ !== undefined) thing.wait = { ...thing.wait, refine_mJ: thing.refining.total_mJ - progress.used_mJ };
      const nextState = { ...thing.state };
      if (progress.ore) nextState.ore = progress.ore;
      else delete nextState.ore;
      if (progress.stock) nextState.stock = progress.stock;
      else delete nextState.stock;
      thing.state = nextState;
      if (progress.stock_mJ) thing.stock_mJ = progress.stock_mJ;
      else delete thing.stock_mJ;
      refineMeter(site, original, time, meterRows);
    }
    const charge = time > site.meterStart && !['build', 'refine'].includes(last(original.plan)?.kind) ? chargeRecord(original, time) : null;
    if (charge) thing.chargeCarry = { source: power.source, time: charge.t1,
      sent_mJ: (power.prefix_mJ ?? 0) + charge.direct_mJ + charge.discharged_mJ };
    const delivery = energyDeliveryRecord(original, time, meterRows);
    return { thing, bites, others, energy, meterRows, charge, ...(delivery && { deliveries: [delivery] }) };
  }

  function settleMaterials(site, original, thing, time, rows) {
    const carried = original.pending_mJ ?? 0;
    let pending = carried + batteryDraw(rows), soilCost = original.soil_mJ ?? 0, assigned = 0;
    for (const leg of original.plan ?? []) {
      if (leg.t0 >= time) break;
      const groundWork = leg.kind === 'grade' || leg.kind === 'sinter';
      const tipping = leg.kind === 'dump' && leg.t1 <= time;
      if (!groundWork && !tipping) continue;
      const { bite } = leg;
      const point = bite ? [bite.x, bite.z] : leg.start.pos;
      const parcel = site.land.at(...point).find((p) => p.owner.id === original.owner.id);
      if (groundWork && parcel) {
        const from = Math.max(original.powerTime, site.meterStart, leg.t0), to = Math.min(time, leg.t1);
        for (const [a, b, { sol }] of solSpans(site, from, to)) {
          const mJ = millijoules(checkpointAt(original, a).battery_Wh) - millijoules(checkpointAt(original, b).battery_Wh);
          rows.push({ site: site.id, owner_id: original.owner.id, thing_id: parcel.id, sol, kind: 'groundwork', mJ, ms: b - a });
          assigned += mJ;
          pending -= mJ;
        }
      }
      if (leg.t1 > time || leg.kind === 'sinter') continue;
      const held = volumeOf(leg.start.soil), left = volumeOf(leg.end.soil);
      // Old plans only say how much a grading pass changed the hopper's volume.
      const moved = leg.carry_retained === undefined ? held - left : held * (1 - leg.carry_retained);
      const soil = costShare(soilCost, moved, held);
      soilCost -= soil;
      let tip = 0;
      if (tipping) {
        const atTip = time === leg.t1 ? rows : [];
        if (atTip !== rows) machineMeter(site, original, leg.t1, atTip);
        tip = carried + batteryDraw(atTip) - assigned;
        pending -= tip;
        assigned += tip;
      }
      if (parcel && soil + tip) {
        rows.push({ site: site.id, owner_id: original.owner.id, thing_id: parcel.id,
          sol: marsTime(leg.t1).sol, kind: 'groundwork', mJ: soil + tip, ms: 0 });
      }
    }
    thing.pending_mJ = pending;
    thing.soil_mJ = soilCost;
  }

  // Both sides and the invoice are committed together at the end of a transfer.
  function finish(site, original, time) {
    const closed = finishPart(site, original, time);
    const link = original.link;
    if (!link || link.until > time) return closed;
    const peer = site.things.get(link.peer);
    if (peer?.link?.peer !== original.id || peer.link.until !== link.until || cutoffOf(peer) < link.until) return closed;
    const mate = finishPart(site, peer, link.until);
    const sends = Boolean(last(original.plan)?.give);
    const giver = sends ? original : peer, bin = sends ? peer : original;
    const giving = sends ? closed : mate, taking = sends ? mate : closed;
    const give = last(giver.plan), take = last(bin.plan), payload = give?.give;
    const soil = payload?.soil, ore = payload?.ore, stock = payload?.stock;
    if ((!soil && !ore && !stock) || !take?.take) return closed;
    const foreign = giver.owner.id !== bin.owner.id;
    const tag = giver.link.tag;
    const quote = foreign && soil && !stock && deliveryQuote(site, giver, bin, link.until, soil, tag?.id);
    if (foreign && (!quote || quote.tag.id !== tag?.id)) {
      if (!fallback(giving.thing, { no_receiver: giver.link.onNoReceiver }, 'no_receiver')) {
        giving.thing = stopped(giving.thing, 'no_receiver', { to: bin.id, ...(tag?.id !== undefined && { order: tag.id }),
          why: 'the order was gone when the load landed (filled, cancelled or expired); the soil stays in the hopper' });
      }
    } else {
      let pending = giving.thing.pending_mJ ?? 0;
      if (sends && time > link.until) {
        const atArrival = [];
        machineMeter(site, giver, link.until, atArrival);
        pending -= batteryDraw(giving.meterRows) - batteryDraw(atArrival);
      }
      if (giving.thing.pending_mJ !== undefined) giving.thing.pending_mJ -= pending;
      const oreClean = sanitizeOre(ore);
      const weights = {};
      if (soil) {
        const m = massOf(soil, oreClean);
        if (m > 0) weights._soil = m;
      } else {
        for (const [k, kg] of Object.entries(oreClean ?? {})) if (kg > 0) weights[k] = (weights[k] ?? 0) + kg;
      }
      for (const [k, kg] of Object.entries(stock ?? {})) if (kg > 0) weights[k] = (weights[k] ?? 0) + kg;
      const pendingShares = apportionPending(pending, weights);

      let soilCost = 0;
      let giveState = { ...giving.thing.state };
      let takeState = { ...taking.thing.state };
      const giveStock_mJ = { ...(giving.thing.stock_mJ ?? {}) };
      const takeStock_mJ = { ...(taking.thing.stock_mJ ?? {}) };
      let stock_mJ_touched = Boolean(stock || (!soil && oreClean));

      if (soil) {
        soilCost = costShare(giving.thing.soil_mJ ?? 0, volumeOf(soil), volumeOf(give.start.soil));
        giving.thing.soil_mJ = (giving.thing.soil_mJ ?? 0) - soilCost;
        const totalSoil_mJ = soilCost + (pendingShares._soil ?? 0);
        // Read from the start so old plans, which put the soil in `end`, settle once too.
        const giverEndSoil = give.start.soil.map((v, i) => Math.max(0, v - soil[i]));
        giveState.soil = giverEndSoil;
        const giverStartOre = sanitizeOre(give.start.ore);
        const giverStartVol = volumeOf(give.start.soil);
        const share = giverStartVol > 0 ? Math.min(1, volumeOf(soil) / giverStartVol) : 1;
        const split = giverStartOre && !oreClean ? takeOreShare(giverStartOre, share) : null;
        const movedOre = oreClean ?? (split ? sanitizeOre(split.taken) : null);
        const giverEndOre = !giverStartOre || volumeOf(giverEndSoil) <= 1e-12 ? null
          : oreClean ? subtractOre(giverStartOre, oreClean) : split.remaining;
        if (giverStartOre || oreClean) giveState = withOre(giveState, giverEndOre);

        const takeStartOre = sanitizeOre(take.start.ore);
        const receiverDisaggregated = volumeOf(take.start.soil) <= EPS && Boolean(takeStartOre);
        if (receiverDisaggregated) {
          const incomingOre = movedOre ?? sanitizeOre(oreFromSoil(soil));
          takeState = withOre(takeState, incomingOre ? addOre(takeStartOre, incomingOre) : takeStartOre);
          const shares = apportionPending(totalSoil_mJ, incomingOre ?? {});
          for (const [k, mJ] of Object.entries(shares)) if (mJ > 0) takeStock_mJ[k] = (takeStock_mJ[k] ?? 0) + mJ;
          stock_mJ_touched = true;
        } else {
          taking.thing.soil_mJ = (taking.thing.soil_mJ ?? 0) + totalSoil_mJ;
          takeState.soil = take.start.soil.map((v, i) => v + soil[i]);
          if (movedOre || takeStartOre) {
            const takeBaseOre = takeStartOre ?? (volumeOf(take.start.soil) > 1e-12 ? oreFromSoil(take.start.soil) : null);
            const incomingOre = movedOre ?? sanitizeOre(oreFromSoil(soil));
            const takeEndOre = incomingOre ? (takeBaseOre ? addOre(takeBaseOre, incomingOre) : incomingOre) : takeBaseOre;
            takeState = withOre(takeState, takeEndOre);
          }
        }
      } else if (oreClean) {
        const giveOre = { ...(give.start.ore ?? {}) };
        if (volumeOf(give.start.soil) > EPS) {
          const base = sanitizeOre(giveOre) ?? sanitizeOre(oreFromSoil(give.start.soil)) ?? {};
          Object.assign(giveOre, base);
          const conv = apportionPending(giving.thing.soil_mJ ?? 0, base);
          for (const [k, mJ] of Object.entries(conv)) if (mJ > 0) giveStock_mJ[k] = (giveStock_mJ[k] ?? 0) + mJ;
          giveState.soil = [0, 0];
          giving.thing.soil_mJ = 0;
        }
        const takeOre = { ...(take.start.ore ?? {}) };
        if (volumeOf(take.start.soil) > EPS) {
          const base = sanitizeOre(takeOre) ?? sanitizeOre(oreFromSoil(take.start.soil)) ?? {};
          Object.assign(takeOre, base);
          const conv = apportionPending(taking.thing.soil_mJ ?? 0, base);
          for (const [k, mJ] of Object.entries(conv)) if (mJ > 0) takeStock_mJ[k] = (takeStock_mJ[k] ?? 0) + mJ;
          takeState.soil = [0, 0];
          taking.thing.soil_mJ = 0;
        }
        for (const [k, kg] of Object.entries(oreClean)) {
          const held = giveOre[k] ?? 0;
          const share_mJ = costShare(giveStock_mJ[k] ?? 0, kg, held);
          const leftKg = held - kg;
          if (leftKg > EPS) giveOre[k] = leftKg;
          else delete giveOre[k];
          takeOre[k] = (takeOre[k] ?? 0) + kg;
          const left_mJ = (giveStock_mJ[k] ?? 0) - share_mJ;
          if (left_mJ > 0) giveStock_mJ[k] = left_mJ;
          else delete giveStock_mJ[k];
          const add_mJ = share_mJ + (pendingShares[k] ?? 0);
          if (add_mJ > 0) takeStock_mJ[k] = (takeStock_mJ[k] ?? 0) + add_mJ;
        }
        if (Object.keys(giveOre).length) giveState.ore = giveOre;
        else delete giveState.ore;
        if (Object.keys(takeOre).length) takeState.ore = takeOre;
        else delete takeState.ore;
      }

      if (stock) {
        const giveStock = { ...(give.start.stock ?? {}) };
        const takeStock = { ...(take.start.stock ?? {}) };
        for (const [k, kg] of Object.entries(stock)) {
          const held = giveStock[k] ?? 0;
          const share_mJ = costShare(giveStock_mJ[k] ?? 0, kg, held);
          const leftKg = held - kg;
          if (leftKg > EPS) giveStock[k] = leftKg;
          else delete giveStock[k];
          takeStock[k] = (takeStock[k] ?? 0) + kg;
          const left_mJ = (giveStock_mJ[k] ?? 0) - share_mJ;
          if (left_mJ > 0) giveStock_mJ[k] = left_mJ;
          else delete giveStock_mJ[k];
          const add_mJ = share_mJ + (pendingShares[k] ?? 0);
          if (add_mJ > 0) takeStock_mJ[k] = (takeStock_mJ[k] ?? 0) + add_mJ;
        }
        if (Object.keys(giveStock).length) giveState.stock = giveStock;
        else delete giveState.stock;
        if (Object.keys(takeStock).length) takeState.stock = takeStock;
        else delete takeState.stock;
      }

      if (stock_mJ_touched) {
        if (Object.keys(giveStock_mJ).length) giving.thing.stock_mJ = giveStock_mJ;
        else delete giving.thing.stock_mJ;
        if (Object.keys(takeStock_mJ).length) taking.thing.stock_mJ = takeStock_mJ;
        else delete taking.thing.stock_mJ;
      }
      giving.thing.state = giveState;
      taking.thing.state = takeState;
      if (foreign) closed.deliveries = [{ site: site.id, time: link.until, giver_id: giver.id, giver_owner: giver.owner.id,
        bin_id: bin.id, bin_owner: bin.owner.id, soil, cost_mJ: soilCost + (pendingShares._soil ?? 0), tag }];
    }
    if (!sends && time > link.until && site.feeds.has(bin.id)) {
      Object.assign(taking.thing, binAt(site, { ...taking.thing, fedTime: link.until }, time));
    }
    mate.thing.due = mate.thing.program ? link.until : null;
    closed.meterRows.push(...mate.meterRows);
    closed.others.push(mate.thing);
    return closed;
  }

  // A transfer is two plans that end together. If one side is cut short before
  // the soil lands, close the other side's part too and let it plan again.
  function unlink(site, original, time) {
    const link = original.link;
    if (!link || link.until <= time) return [];
    const peer = site.things.get(link.peer);
    if (!peer?.link || peer.link.peer !== original.id || peer.link.until !== link.until) return [];
    const { thing, meterRows } = finishPart(site, peer, time);
    return [{ ...thing, link: null, lease: null, due: peer.program ? time : null, meterRows }];
  }

  function resume(site, original, time) {
    const { from: down, to, reason } = original.resume;
    const checkpoint = cutoffOf(original);
    const { thing, bites, others, energy, meterRows, charge, deliveries } = finish(site, original, checkpoint);
    const pausedFor = { from: down, to, reason };
    // Charger membership and sunlight are evaluated again at the new time.
    // A wait at a power source was for a round that is long gone: shifted, it would
    // end mid-round, where the round leaves it out. It queues for the first round from
    // now: from the resume itself when a boot recorded the pause and stopped before it.
    const powerWait = original.wait?.source !== undefined;
    // So is a wait at a bin: worked out again now, it is a plain wait the bin and
    // the order can wake, not one behind a pause they pass over.
    const rewait = powerWait || original.wait?.peer !== undefined;
    const remaining = last(original.plan)?.power ? [] : (original.plan ?? []).filter((s) => s.t1 > checkpoint && !(rewait && s.kind === 'waiting'));
    const plan = remaining.map((s) => afterPause(s, checkpoint, to, thing.state));
    if (plan.length) plan.unshift(segment('paused', down, to - down, thing.state, thing.state, { reason }));
    const offset = to - checkpoint;
    const wait = original.wait && { ...original.wait, since: original.wait.since + offset,
      until: powerWait ? Math.ceil(Math.max(to, time) / buildRounds.ROUND_MS) * buildRounds.ROUND_MS : original.wait.until + offset };
    const link = original.link && original.link.until > checkpoint ? { ...original.link, until: original.link.until + offset } : null;
    // Parts whose bites had not landed when the link went down are held until they do.
    const held = (original.leaseParts ?? []).filter((part) => part.until > checkpoint).map((part) => ({ ...part, until: part.until + offset }));
    const driveCursors = original.driveCursors?.filter(({ t1 }) => t1 > checkpoint).map((c) => ({
      ...c, t0: Math.max(c.t0, checkpoint) + offset, t1: c.t1 + offset,
    }));
    const routeCut = original.routeCut && { ...original.routeCut, time: Math.max(original.routeCut.time, checkpoint) + offset };
    // A wait at a bin is timed from work.since: the pause does not use up what it had left.
    const work = original.wait?.peer !== undefined && Number.isFinite(thing.work?.since) ? { ...thing.work, since: thing.work.since + offset } : thing.work;
    const resumed = { ...thing, work, driveCursors, routeCut, powerTime: plan.length ? down : to, resume: null, gap: pausedFor, plan, wait, link, lease: plan.some((s) => s.bite) ? original.lease : null,
      leaseParts: plan.some((s) => s.bite) ? (original.leaseParts ? held : null) : null,
      due: routeCut?.time ?? last(plan)?.t1 ?? (thing.program ? time : null) };
    write(site, time, !plan.length && original.terminal ? stopped(resumed, original.terminal, original.terminal_detail) : resumed,
      { bites, others, energy, meterRows, charge, deliveries, cut: checkpoint });
    if (!resumed.lease) wakeWaiter(site, original.lease ?? original.wait?.box, time, original.id);
  }

  // A feed bin meters what it holds into its plant at a steady rate, so what
  // it holds at any time is known without a tick: the level when it was last
  // filled, less the rate times the time since. `fed` is all it has ever used.
  function binAt(site, thing, t) {
    const rate = site.feeds.get(thing.id), held = checkpointAt(thing, t);
    const soil_mJ = thing.soil_mJ ?? 0, fed = thing.fed ?? 0, fed_mJ = thing.fed_mJ ?? 0;
    if (!rate || thing.plan?.length || thing.designHold || thing.booksHold) return { state: held, fed, fed_mJ, soil_mJ };
    const volume = volumeOf(held.soil), used = Math.min(volume, rate * Math.max(0, t - (thing.fedTime ?? t)));
    if (!(used > 0)) return { state: held, fed, fed_mJ, soil_mJ };
    const usedShare = Math.min(1, used / volume);
    const left = 1 - usedShare;
    const spent = costShare(soil_mJ, used, volume);
    const nextSoil = held.soil.map((v) => v * left);
    const heldOre = sanitizeOre(held.ore);
    const nextOre = heldOre && volumeOf(nextSoil) > 1e-12 ? takeOreShare(heldOre, usedShare).remaining : null;
    const nextState = heldOre || 'ore' in held ? withOre({ ...held, soil: nextSoil }, nextOre) : { ...held, soil: nextSoil };
    return { state: nextState, fed: fed + used, fed_mJ: fed_mJ + spent, soil_mJ: soil_mJ - spent };
  }

  function waitingPlan(original, result, time) {
    const wait = waitFor(original, result, time);
    return { ...original, plan: [idling(original, segment('waiting', time, wait.until - time, original.state,
      original.state, { reason: wait.reason }))], wait, due: wait.until };
  }

  function planTime(due) {
    if (replayingLanding || turn?.chronological) return Math.max(due, turn?.floor ?? -Infinity);
    const time = Math.min(landingAt === null ? Infinity : landingAt - 1, turn?.before ?? Infinity,
      Math.max(due, observedThrough, auto ? now() : due));
    const boundary = auto && nextMeter(time);
    // Finish the jobs on the near side before the boundary closes their sol.
    return boundary && due < boundary.time ? boundary.time - 1 : time;
  }

  function planningInput(site, input, time) {
    keepIdle(site, input);
    const demand = input.idle;
    return { ...input, powerTime: time, state: idleAt(input.state, demand, Math.max(input.powerTime, site.meterStart), time, site.pauses) };
  }

  function includePlanningWait(site, plan, input, reason) {
    const from = Math.max(input.powerTime, site.meterStart);
    const end = plan.plan?.[0]?.t0;
    if (end === undefined || end <= from) return;
    let time = from, state = input.state;
    const prefix = [];
    const pauseThrough = (next) => {
      if (next > time) prefix.push(segment('paused', time, next - time, state, state, { reason: 'link_down' }));
    };
    for (const [a, b] of activeTimes(from, end, site.pauses)) {
      pauseThrough(a);
      const leg = idling(input, segment('waiting', a, b - a, state, state, { reason }));
      prefix.push(leg);
      time = b;
      state = leg.end;
    }
    pauseThrough(end);
    plan.plan.unshift(...prefix);
    plan.powerTime = input.powerTime;
    plan.state = input.state;
  }

  // Has the ground a draft will work or needs to get out over changed?
  function* overtaken(site, draft, planned) {
    if ((!planned.lease && !planned.retreats && !planned.driveCursors) || draft.revision === site.groundRevision) return false;
    const log = site.recentEdits;
    if (!log.length || log[0].revision > draft.revision + 1) return true;
    const radius = radiusOf(planned, model(planned.design_id)) + CELL_M;
    const drives = planned.driveCursors ? planned.plan.filter((s) => s.kind === 'drive') : [];
    let scanned = 0;
    for (const entry of log) {
      if (entry.revision <= draft.revision || entry.id === planned.id || !entry.box) continue;
      if (++scanned % 8 === 0) yield;
      if (planned.leaseParts?.some((part) => overlaps(entry.box, part.box)) ||
          planned.retreats?.some((box) => overlaps(entry.box, box)) ||
          drives.some((s) => segmentMeetsRect(s.start.pos, s.end.pos, entry.box, radius))) return true;
    }
    return false;
  }

  function* landOvertook(site, draft, planned) {
    if (draft.landRevision === site.land.revision || !planned.plan?.length) return false;
    const owner = planned.owner.id, spec = model(planned.design_id), lessor = site.lessor(planned.id);
    const radius = radiusOf(planned, spec);
    const box = extent(planned).box, corridor = bounds(box.slice(0, 2), box.slice(2), radius);
    const recent = site.recentParcels;
    if (recent.length && recent[0].before <= draft.landRevision && recent.at(-1).after === site.land.revision &&
        !recent.some(({ after, rect }) => after > draft.landRevision && (overlaps(rect, corridor) ||
          planned.leaseParts?.some((part) => overlaps(rect, part.box))))) return false;
    if (!mayStand(site, planned, spec, last(planned.plan).end.pos, planned.visit, lessor)) return true;
    // A parcel elsewhere on the site must not discard a long forecast.
    let scanned = 0;
    for (const leg of planned.plan) {
      if (++scanned % 8 === 0) yield;
      if (leg.bite && !site.land.mayWork(owner, biteBounds(leg.bite))) return true;
      if (leg.kind !== 'drive') continue;
      const points = leg.legs?.map(([, x, z]) => [x, z]) ?? [leg.end.pos];
      let from = leg.start.pos;
      for (const to of points) {
        if (++scanned % 8 === 0) yield;
        if (site.land.blocks(owner, from, to, radius, planned.visit?.plot, lessor)) return true;
        from = to;
      }
    }
    return false;
  }

  function* checkForecast(site, draft, planned) {
    return (yield* overtaken(site, draft, planned)) || (yield* landOvertook(site, draft, planned));
  }

  // Run one machine's due work for at most `quantum` slices. Returns the slices
  // used and whether the job is finished.
  function runJob(site, original, job, quantum, deadline) {
    if (original.invalidProgram) throw new Error('invalid stored program or plan');
    if (original.resume) {
      resume(site, original, job.due);
      return { done: true, units: 0 };
    }
    if (original.routeCut) {
      const { time, pc, loops } = original.routeCut;
      const settled = finish(site, original, time);
      const { energy_order_id, delivery_order_id } = settled.thing.work ?? original.work ?? {};
      const work = energy_order_id !== undefined ? { energy_order_id, ...(settled.thing.work?.given_mJ !== undefined && { given_mJ: settled.thing.work.given_mJ }) } : delivery_order_id !== undefined
        ? { delivery_order_id, since: original.work.since } : null;
      const row = { ...settled.thing, pc, loops, work,
        wait: null, terminal: null, visit: undefined };
      drafts.delete(original.id);
      write(site, time, row, { ...settled, others: [...settled.others, ...unlink(site, original, time)], cut: time });
      if (original.lease) wakeWaiter(site, original.lease, time, original.id);
      return { done: true, units: 0 };
    }
    let draft = drafts.get(original.id);
    if (draft && draft.original !== original) {
      drafts.delete(original.id);
      draft = null;
    }
    let settled, input = original;
    if (original.plan?.length) {
      settled = draft?.settled ?? measureStep(original.link ? 'settle_delivery' : 'settle_plan', site.id,
        () => finish(site, original, job.due));
      input = settled.thing;
      // Finished bites ride along with the next plan: the live ground already holds them.
      if (original.terminal || !original.program || last(original.plan)?.power || settled.others.length) {
        const complete = original.terminal ? stopped(input, original.terminal, original.terminal_detail)
          : input.program ? input : { ...input, due: null };
        measureStep(last(original.plan)?.kind ?? 'settle', site.id, () => write(site, job.due, complete, settled));
        wakeWaiter(site, original.lease ?? original.wait?.box, job.due, original.id);
        return { done: true, units: 0 };
      }
    }
    if (!draft) {
      const time = planTime(job.start);
      if (drafts.size >= 4096) drafts.delete(drafts.keys().next().value);
      const meter = { work: 0 };
      draft = { original, settled, time, units: 0, tries: 0, revision: site.groundRevision, landRevision: site.land.revision, meter, forecast: forecast(site, planningInput(site, input, time), time, meter) };
      drafts.set(original.id, draft);
    }
    let used = 0;
    const spent = () => used >= quantum || performance.now() >= deadline;
    while (!draft.planned) {
      const result = onStep ? measureStep('plan_' + (draft.meter.kind ?? 'next'), site.id, () => draft.forecast.next()) : draft.forecast.next();
      // A purely mechanical subdivision does not increase the planning bill.
      draft.units += Number(result.value !== 0);
      used++;
      if (result.done) draft.planned = result.value;
      if (spent() && (!result.done || budget.turn_ms > 0)) return { done: false, units: used };
    }
    let planned = draft.planned;
    const check = draft.check;
    if (!check || check.ground !== site.groundRevision || check.land !== site.land.revision) {
      draft.check = { ground: site.groundRevision, land: site.land.revision, steps: checkForecast(site, draft, planned) };
    }
    while (!draft.check.done) {
      const result = measureStep('check_plan', site.id, () => draft.check.steps.next());
      Object.assign(draft.check, result);
      used++;
      if (spent() && (!result.done || budget.turn_ms > 0)) return { done: false, units: used };
    }
    const owner = original.owner.id, receiver = planned.deliver && site.things.get(planned.deliver.to);
    // Other machines were served while this forecast was in hand. If they took
    // the ground or the receiver it counted on, forecast again.
    const currentVisit = planned.visit && stepVisit(site, planned, planned.visit.source, planTime(job.start), planned.visit.kind, planned.visit.order);
    const lostVisit = planned.visit && (currentVisit?.plot !== planned.visit.plot || currentVisit?.order !== planned.visit.order);
    const paidLeg = last(planned.plan), paidTag = paidLeg?.power?.tag;
    let lostDeposit = false;
    if (paidTag?.kind === 'energy') {
      const bank = site.things.get(paidLeg.power.source);
      const quote = site.energyDelivery(owner, bank, paidLeg.t0, paidTag.id);
      const reserved = gridEnergyReserved(site.id, paidLeg.power.source, paidTag.id);
      const { given, deposit } = depositReading(paidLeg, paidLeg.t1);
      lostDeposit = quote?.tag.id !== paidTag.id || quote.tag.price !== paidTag.price || paidLeg.t1 > quote.expires ||
        deposit + reserved > quote.remaining_mJ || (quote.remainingGiven_mJ < Infinity &&
          given + gridEnergyReserved(site.id, paidLeg.power.source, paidTag.id, 'given') > quote.remainingGiven_mJ);
    }
    const quote = planned.deliver?.tag && receiver && deliveryQuote(site, planned, receiver, planTime(job.start), planned.deliver.soil, planned.deliver.tag.id);
    const lostDelivery = planned.deliver?.tag && (quote?.tag.id !== planned.deliver.tag.id ||
      planned.deliver.time + Math.max(0, planTime(job.start) - draft.time) > quote.expires);
    const product = planned.product, builtModel = product && model(product.design_id);
    const buildPlot = product && fabricatorPlot(site, original);
    const blockedProduct = product && (buildPlot?.id !== product.plot ||
      product.kind === 'placement' && buildPlot.owner.id !== owner ||
      !site.clearBuild(product.pos, radiusOf({ ...product, deployed: true }, builtModel),
        product.kind, planTime(job.start), owner, buildPlot.id));
    const stalePower = Boolean(paidLeg?.power) && [...legSources(paidLeg)].some((sourceId) => {
      const source = site.things.get(sourceId);
      return source && paidLeg.t0 < (source.generationTime ?? source.powerTime);
    });
    if (lostVisit || lostDeposit || lostDelivery || blockedProduct || stalePower || planned.leaseParts?.some((part) => activeOverlapping(site, part.box, original.id)) ||
        draft.check.value || planned.deliver && receiver !== planned.deliver.seen ||
        draft.meter.powerVersion !== undefined && draft.meter.powerVersion !== site.powerVersion()) {
      const tries = draft.tries + 1;
      drafts.delete(original.id);
      if (tries < 3) {
        const time = planTime(job.start);
        const meter = { work: draft.meter.work };
        drafts.set(original.id, { original, settled, time, units: draft.units, tries, revision: site.groundRevision, landRevision: site.land.revision, meter, forecast: forecast(site, planningInput(site, input, time), time, meter) });
        return { done: false, units: used };
      }
      planned = waitingPlan(planningInput(site, input, draft.time), { wait: 'reserved' }, draft.time);
    }
    drafts.delete(original.id);
    const when = draft.time, writeTime = planTime(job.start);
    // A wait at a power source is for a round that starts at wait.until: published
    // late, it still ends there. Slept past, the machine would hold a share of a round
    // it misses; woken mid-round, it would find the round worked out without it. When
    // that round has begun by the time of writing, it queues for the next one.
    const queued = writeTime > when && planned.wait?.source ? planned.wait.until : null;
    // Strictly after the write: a wait ending as it is written would be an empty segment.
    const round = queued === null ? null : queued > writeTime ? queued : buildRounds.nextRound(writeTime);
    if (writeTime > when && !last(planned.plan)?.power) {
      const shifted = planningInput(site, input, writeTime);
      const baseState = planned.state === input.state ? shifted.state : { ...planned.state, battery_Wh: shifted.state.battery_Wh };
      if (planned.plan?.length) {
        // A read during a sliced forecast saw the machine still waiting.
        // Publish after that observation, including the idle draw meanwhile.
        const offset = writeTime - when;
        let state = baseState;
        const plan = [];
        for (const s of planned.plan) {
          const t0 = s.t0 + offset, t1 = round !== null && s.kind === 'waiting' && s.t1 === queued ? Math.max(t0, round) : s.t1 + offset;
          const delta = state.battery_Wh - s.start.battery_Wh;
          const end = { ...s.end, battery_Wh: s.end.battery_Wh + delta };
          if (!s.aux && end.battery_Wh < 0) break;
          const leg = { ...s, t0, t1, start: state, end,
            ...(s.legs && { legs: s.legs.map(([ms, x, z, heading, battery]) => [ms, x, z, heading, battery + delta]) }) };
          const moved = s.aux ? idling(shifted, leg) : leg;
          plan.push(moved);
          state = moved.end;
        }
        if (plan.length < planned.plan.length) planned = waitingPlan(shifted, { wait: 'planning' }, writeTime);
        else {
          planned.plan = plan;
          planned.state = baseState;
          planned.due = round !== null ? Math.max(writeTime, round) : planned.due + offset;
          if (planned.driveCursors) planned.driveCursors = planned.driveCursors.map((c) => ({
            ...c, t0: c.t0 + offset, t1: c.t1 + offset,
          }));
          // A wait at a power source names the round the machine queued for:
          // moved past that round's start, the round would leave it out
          // (shares() in world-power.js) and the next one too, every time.
          if (planned.wait && !planned.wait.source) planned.wait = { ...planned.wait, until: planned.wait.until + offset };
          else if (round !== null && round !== queued) planned.wait = { ...planned.wait, until: round };
          if (planned.deliver) planned.deliver = { ...planned.deliver, time: planned.deliver.time + offset };
          if (planned.leaseParts) planned.leaseParts = planned.leaseParts.map((part) => ({ ...part, until: part.until + offset }));
        }
      } else {
        planned.state = baseState;
        planned.powerTime = writeTime;
      }
    }
    includePlanningWait(site, planned, input, job.start > job.due + 1000 ? 'throttled' : 'planning');
    if (!planned.plan?.length && planned.powerTime > input.powerTime) {
      const meterRows = settled?.meterRows ?? [];
      const idleRows = [];
      keepIdle(site, input);
      machineMeter(site, input, planned.powerTime, idleRows);
      planned.pending_mJ = (planned.pending_mJ ?? 0) + batteryDraw(idleRows);
      meterRows.push(...idleRows);
      settled = { ...settled, meterRows };
    }
    const others = [...(settled?.others ?? [])];
    const { deliver, edits, retreats: _retreats, product: built, ...row } = planned;
    if (deliver) {
      // Cargo lands in the receiver's hopper/tank as the giver's segment ends.
      // A feed bin has used up some of what it held by the time more arrives.
      const peer = site.things.get(deliver.to), bin = binAt(site, peer, writeTime), state = bin.state;
      const before = (peer.plan ?? []).filter((s) => s.t1 <= writeTime);
      const active = peer.plan?.[planIndex(peer.plan, writeTime)];
      if (active?.t0 < writeTime) before.push({ ...active, t1: writeTime, end: state });
      const takePayload = { from: original.id, ...(deliver.soil && { soil: deliver.soil }), ...(deliver.ore && { ore: deliver.ore }), ...(deliver.stock && { stock: deliver.stock }) };
      const take = idling(peer, segment('load', writeTime, deliver.time - writeTime, state, state,
        { take: takePayload }));
      const link = { peer: original.id, until: deliver.time };
      others.push({ ...peer, plan: [...before, take], due: deliver.time, link, wait: null,
        ...(site.feeds.has(peer.id) && { soil_mJ: bin.soil_mJ, fed: bin.fed, fed_mJ: bin.fed_mJ, fedTime: deliver.time }) });
      row.link = { peer: peer.id, until: deliver.time,
        ...(deliver.tag && { tag: deliver.tag, ...(deliver.onNoReceiver !== undefined && { onNoReceiver: deliver.onNoReceiver }) }) };
    }
    // Planning is paid for once it is done: by the slices it took and by the
    // work inside them (nodes of ground worked out, strides of route walked),
    // which is counted, not timed, so the bill is the same on any machine.
    const billed = draft.units + Math.floor(draft.meter.work / budget.work_per_unit);
    row.tag = debitPlanning(owner, site, writeTime, billed, input.tag).machine;
    measureStep('publish_plan', site.id, () => write(site, writeTime, row, { ...settled, others, cut: job.due }));
    if (built) {
      if (things.has(built.id)) throw new Error('duplicate built thing');
      write(site, writeTime, newThing({ ...built, time: writeTime, battery_Wh: 0 }));
    }
    if (edits) site.planned.set(row.id, { seq: row.plan_seq, edits });
    if (original.lease || original.wait?.box && !row.wait?.box) {
      wakeWaiter(site, original.lease ?? original.wait?.box, writeTime, original.id);
    }
    return { done: true, units: used };
  }

  function independentDrive(thing, program = thing.program) {
    return thing.kind === 'machine' && !thing.resume && !thing.routeCut && !thing.link &&
      !isGenerator(thing, model(thing.design_id)) && !thing.plan?.some((leg) => leg.power || leg.bite) &&
      program?.every(({ kind }) => kind === 'go_to' || kind === 'wait');
  }

  // A site's half-settled round fences work that could change its power,
  // soil or contracts. Live drives and other sites can use a turn between
  // slices. Replay still uses the single, chronological event order.
  let afterGridBatch = false;
  function gridFence(dated, until) {
    if (!dated || !/^grid[:-]/.test(String(dated.id)) || dated.time > until || !timers.afterGrid) return;
    const site = dated.id.split(':')[1];
    const other = nextTimer((id, time) => id === dated.id && time === dated.time);
    let through = Math.min(until, (other?.time ?? Infinity) - 1, (pendingSeeds?.due ?? Infinity) - 1,
      timers.afterGrid(site, dated.time) - 1);
    through = Math.min(through, (nextMeter(through)?.time ?? Infinity) - 1, (nextLapse(through)?.time ?? Infinity) - 1);
    return { site, through };
  }

  function outsideGrid(dated, until) {
    if (!auto || replayingLanding || !afterGridBatch || !dated?.continuation) return;
    const fence = gridFence(dated, until);
    if (fence && sched.next() <= fence.through) return fence;
  }

  function canPassGrid(fence, thing, program) {
    return thing.site !== fence.site ||
      !(siteFor(thing.site).pending.first?.time <= fence.through) && independentDrive(thing, program);
  }

  function runTurn(until = now()) {
    if (closed) return false;
    if (landingAt !== null && !replayingLanding) {
      if (until < landingExpires) until = Math.min(until, landingAt - 1);
      else {
        console.error('world: released overdue landing reservation at %d', landingAt);
        landingAt = null;
      }
    }
    const dated = nextTimer(), outside = outsideGrid(dated, until);
    afterGridBatch = false;
    const due = !outside && dated && dated.time <= until;
    if (due) until = dated.time;
    else if (outside) until = outside.through;
    const activeSites = outside ? [...sites.values()].filter((site) => site.id !== outside.site) : [...sites.values()];
    const live = auto && !replayingLanding && !due && !nextMeter(until);
    if (auto && due && !replayingLanding) {
      if (!drainingTimers) drafts.clear();
    }
    drainingTimers = Boolean(due || outside);
    const seedDue = () => pendingSeeds && pendingSeeds.due <= until;
    const tilesDue = () => activeSites.some((site) => flushDue(site, until));
    const bitesDue = () => activeSites.some((site) => site.pending.first?.time <= until);
    if (!(sched.next() <= until) && !legacySites.size && !seedDue() && !tilesDue() && !bitesDue() && !nextLapse(until) && !nextMeter(until) && !due) return false;
    const begin = performance.now(), cpu = onTurn && process.threadCpuUsage();
    const deadline = begin + budget.turn_ms;
    let count = 0, failed, recover, firing = false, pending = false, behind = false, lateness = 0, longestStep = 0;
    const seedsDone = pendingSeeds, processedSeeds = [], spent = new Map();
    let total = 0;
    const full = (id) => (spent.get(id) ?? 0) >= budget.turn_units * budget.site_share;
    const continuation = due && dated.continuation;
    const accept = outside && (({ id }) => canPassGrid(outside, things.get(id)));
    const fire = () => {
      turn.firing = dated.time;
      firing = true;
      measureStep('dated_job', null, () => {
        const result = timers.fire(dated.id, dated.time, dated.due ?? dated.time, budget.turn_ms > 0 ? deadline : Infinity);
        pending = Boolean(result?.pending);
        if (!pending && !result?.socketsChecked && socketLegs.size) {
          const gridSite = /^grid[:-]/.test(String(dated.id)) ? dated.id.split(':')[1] : undefined;
          recheckSockets(dated.time, gridSite);
        }
        if (dated.key) db.clearDeadline(dated.key);
        if (!pending) marketRevision++;
      });
      count++;
    };
    try {
      const dirty = activeSites.find((site) => flushDue(site, until));
      if (!continuation && dirty) measureStep('fold_ground', dirty.id, () => flush(dirty, until, 1));
      transact(() => {
        // A committed grid slice can make a fabricator due at this instant.
        // Keep it fenced until the last slice and socket repricing commit.
        if (continuation) return fire();
        turn.before = due ? dated.time - 1 : outside ? until : Infinity;
        turn.chronological = Boolean(due);
        // Earlier live turns can already have published between two due times.
        if (due && auto) turn.floor = Math.min(until, db.latestTime());
        if (legacySites.size) {
          const [id, floor] = legacySites.entries().next().value;
          if (!db.retireLegacy(id, floor)) {
            turn.undo.push(() => legacySites.set(id, floor));
            legacySites.delete(id);
          }
        }
        for (const site of activeSites) {
          // The live scheduler keeps reads cheap by folding in bites as their times pass.
          if (live && !advance(site, until, Infinity, deadline)) behind = true;
        }
        for (;;) {
          if (budget.turn_ms > 0 && performance.now() >= deadline) { behind = true; break; }
          turn.meterBatches = undefined;
          const boundary = nextMeter(until);
          const job = live ? sched.live(until, full, boundary?.time, deadline, accept) : sched.logical(until);
          if (job === undefined && live) { behind = true; break; }
          const seedFirst = pendingSeeds && pendingSeeds.due <= until &&
            (!boundary || pendingSeeds.due < boundary.time) &&
            (!job || pendingSeeds.due < job.start || pendingSeeds.due === job.start && job.phase > 1);
          // A claim's lapse takes its turn by its time, before any plan made at or after it.
          const lapse = nextLapse(Math.min(until, boundary?.time ?? Infinity, job?.start ?? Infinity, seedFirst ? pendingSeeds.due : Infinity));
          if (lapse) {
            // Work that landed before the lapse keeps the claim: fold it in first.
            if (!advance(lapse.site, lapse.time, Infinity, deadline)) { behind = true; break; }
            if (lapse.parcel.worked + lapse.parcel.lapse === lapse.time) dropParcel(lapse.site, lapse.parcel, lapse.time, 'lapsed');
          } else if (boundary && !seedFirst && (!job || boundary.time <= job.start)) {
            if (!settleMeter(boundary, deadline)) { behind = true; break; }
          } else if (seedFirst) {
            const { value, done } = seedRetry.shift() ?? pendingSeeds.iterator.next();
            processedSeeds.push({ value, done });
            if (done) pendingSeeds = null;
            else if (value.startup) measureStep('boot_layout', null, reconcileBoot);
            else if (value.booksRoot) {
              recover = { root: value.booksRoot, time: pendingSeeds.due };
              behind = true;
              break;
            }
            else measureStep('seed_layout', value.site.id, () => reconcile(value, pendingSeeds.due));
          } else if (job && mode === 'founder' && things.get(job.id).owner.id !== founder) {
            // Only FOUNDER's machines plan in founder mode, however one came to be scheduled.
            const original = things.get(job.id);
            hold(siteFor(original.site), original, planTime(original.due));
          } else if (job && !sched.weight(job.owner, job.site) && things.get(job.id).program && !things.get(job.id).egress) {
            const original = things.get(job.id);
            cutProgram(siteFor(job.site), original, job.start, 'no_plot');
          } else if (job) {
            const original = things.get(job.id), site = siteFor(original.site);
            failed = { site, id: job.id };
            lateness = Math.max(lateness, until - job.start);
            // A replay must see every bite that came before this job.
            if (!advance(site, live ? until : job.start, Infinity, deadline)) { behind = true; break; }
            if (things.get(job.id) !== original || !live && sched.logical(until)?.id !== job.id) {
              failed = null;
              continue;
            }
            const stepFrom = performance.now();
            let result;
            try {
              result = runJob(site, original, job, budget.quantum, Math.min(deadline, stepFrom + budget.quantum_ms));
            } finally {
              const ms = performance.now() - stepFrom;
              longestStep = Math.max(longestStep, ms);
              if (ms > 20) logSlowStep(original.resume ? 'resume' : job.phase === 0 ? 'finish' : 'forecast', site.id, ms);
            }
            const { done, units } = result;
            failed = null;
            total += units;
            spent.set(site.id, (spent.get(site.id) ?? 0) + units);
            if (live) sched.serve(job.owner, site.id, Math.max(1, units));
            if (!done && !live) { behind = true; break; }
          } else if (due) {
            // Commit preceding jobs first. A failed callback must never roll
            // back the same unrelated owner work on every retry.
            if (count || [...sites.values()].some((site) => !advance(site, dated.time, Infinity, deadline))) {
              behind = true;
              break;
            }
            fire();
            break;
          } else break;
          count++;
          if (count >= 512 || live && total >= budget.turn_units || performance.now() >= deadline) { behind = !live; break; }
        }
        // With nothing left to plan, fold in every bite whose time has come, so reads are lookups.
        if (!behind && !(sched.next() <= until)) {
          for (const site of activeSites) if (!advance(site, until, Infinity, deadline)) behind = true;
        }
      });
    } catch (error) {
      pendingSeeds = seedsDone;
      seedRetry.unshift(...processedSeeds);
      drafts.clear();
      if (firing) {
        deferTimer(dated, error);
        return true;
      }
      if (error.code === 'WORLD_METER_WRITE') {
        if (!error.settlement) throw error;
        const { id, receiver } = error.settlement;
        const subject = things.get(id);
        const key = JSON.stringify([id, subject?.generationTime ?? subject?.powerTime, subject?.plan_seq,
          receiver, things.get(receiver)?.plan_seq]);
        const attempts = (meterFailures.get(key) ?? 0) + 1;
        if (meterFailures.size >= 4096 && !meterFailures.has(key)) meterFailures.delete(meterFailures.keys().next().value);
        meterFailures.set(key, attempts);
        if (attempts < BOOKS_ATTEMPTS || !containBooks(error)) throw error;
        meterFailures.delete(key);
        return true;
      }
      if (!failed || error.status === 503 || error.code?.startsWith('ERR_SQLITE')) throw error;
      const { site, id } = failed;
      const original = things.get(id);
      const time = planTime(original.due);
      const cutoff = original.resume?.checkpoint ?? original.resume?.from ?? time;
      const settled = finish(site, original.invalidProgram && original.plan?.some((leg) => !leg.start)
        ? { ...original, plan: null } : original, cutoff);
      transact(() => {
        write(site, time, stopped(settled.thing, 'internal_error'),
          { ...settled, cut: cutoff, others: unlink(site, original, cutoff) });
        wakeWaiter(site, original.lease ?? original.wait?.box, time, original.id);
      });
      console.error('world stopped machine %s: %s', id, error.message);
    }
    if (firing && dated.key) deferred.delete(dated.key);
    afterGridBatch = pending;
    if (recover) retryBooks(recover.root, recover.time);
    if (onTurn) {
      const { user, system } = process.threadCpuUsage(cpu);
      onTurn(performance.now() - begin, count, (user + system) / 1000, longestStep);
    }
    lastTurnMs = performance.now() - begin;
    turnStats.turns++;
    turnStats.jobs += count;
    turnStats.longest_ms = Math.max(turnStats.longest_ms, lastTurnMs);
    turnStats.longest_step_ms = Math.max(turnStats.longest_step_ms, longestStep);
    turnStats.late_ms = lateness;
    lastDuty = lateness > budget.late_ms ? budget.late_duty : budget.duty;
    return behind || sched.next() <= until || legacySites.size > 0 || Boolean(seedDue()) || tilesDue() || Boolean(nextLapse(until)) || Boolean(nextMeter(until)) || Boolean(due);
  }

  let lastTurnMs = 0, lastDuty = budget.duty;
  const turnStats = { turns: 0, jobs: 0, longest_ms: 0, longest_step_ms: 0, late_ms: 0 };
  function schedule() {
    if (turn) { turn.wake = true; return; }
    if (!auto || closed) return;
    clearTimeout(timer);
    let wake = Math.min(sched.next(), pendingSeeds?.due ?? Infinity, nextTimer()?.time ?? Infinity);
    for (const site of sites.values()) {
      wake = Math.min(wake, site.pending.first?.time ?? Infinity, site.lapses.first?.time ?? Infinity, site.nextMeter,
        site.dirty.size ? site.dirty.values().next().value.since + FLUSH_MS : Infinity);
    }
    if (legacySites.size) wake = -Infinity;
    wake = Math.min(wake, now() + 60000);
    if (landingAt !== null && wake >= landingAt) wake = Math.max(landingAt, now() + 250);
    // After a turn the scheduler rests long enough to keep to its share of a core.
    const rest = lastTurnMs / lastDuty - lastTurnMs;
    timer = setTimeout(() => {
      try { runTurn(); }
      catch (error) {
        if (error.status !== 503 && !(error.code === 'WORLD_METER_WRITE' && error.settlement)) console.error('world scheduler:', error);
        timer = setTimeout(schedule, 250);
        timer.unref();
        return;
      }
      schedule();
    }, Math.max(rest, 0, Math.min(2147483647, wake - now())));
    timer.unref();
  }

  // Fields every view of a thing has, in reads, snapshots and changes alike.
  // A placement's keep-out: no machine's edge comes nearer its centre than this.
  function keepOut(thing, data) {
    if (thing.kind === 'placement') data.keep_out_m = Math.round(radiusOf(thing, model(thing.design_id)) * 100) / 100;
    return data;
  }
  // A rented thing's owner is its renter; the row names the owner it goes back to. Only
  // rented things cost a name lookup. The rental is recorded just after the title moves,
  // so the change that moves it carries none of this, and the program it ended learns of it here.
  function rental(site, thing, data) {
    // Against the owner the row shows, which a retitled write can publish in place of the thing's own.
    const lessor = site.lessor(thing.id);
    if (!lessor || lessor === (data.owner?.id ?? thing.owner.id)) return data;
    Object.assign(data, { rented: true, lessor_id: lessor, lessor_name: store.player(lessor)?.name ?? null });
    if (data.outcome?.step === 'owner_changed' && data.outcome.from_id === lessor && !data.outcome.rental) data.outcome = { ...data.outcome, rental: 'rented_out' };
    return data;
  }

  function record(thing, time, owner) {
    const site = siteFor(thing.site);
    const cut = cutoffOf(thing);
    const projected = time >= cut ? { ...thing, plan: [], state: checkpointAt(thing, cut),
      ...(thing.routeCut && { idle: undefined }) } : thing;
    const data = view(projected, time, true);
    if (thing.resume && time >= cut) {
      const { from, to, reason } = thing.resume;
      Object.assign(data, { status: 'paused', reason, gap: { from, to, reason } });
    }
    if (data.waiting && thing.wait.box) {
      const queue = site.waiters.find(thing.wait.box, thing.id).filter((other) => waiterOrder(other, thing) < 0);
      data.waiting.position = queue.length + 1;
    }
    if (thing.program && !thing.resume && !data.current && thing.due !== null) {
      // Between plans. If the owner's or the machine's planning pool is spent, say so.
      const allowed = Math.max(sched.tag(thing.owner.id, site.id), thing.tag ?? -Infinity);
      if (allowed > time && allowed > thing.due) {
        data.reason = 'throttled';
        data.waiting = { reason: 'throttled', box: null, since: thing.due, until: allowed };
      }
    }
    let state = stateAt({ ...data, plan: projected.plan ?? [] }, time);
    if (!thing.designHold && site.feeds.has(thing.id)) {
      const bin = binAt(site, thing, time);
      data.soil_mJ = bin.soil_mJ;
      if (!thing.plan?.length) data.state = bin.state;
      state = { ...publicState(bin.state, state.activity), fed_m3: bin.fed, feed_m3_per_h: site.feeds.get(thing.id) * 3600000 };
    }
    if (thing.fabrication) {
      const build = buildAt(thing, Math.min(cut, time));
      data.build.used_mJ = build.used_mJ;
      data.soil_mJ = build.soil_mJ;
      if (build.stock_mJ) data.stock_mJ = build.stock_mJ;
      else delete data.stock_mJ;
      const baseLive = { ...checkpointAt(projected, time), soil: build.soil };
      if (build.stock) baseLive.stock = build.stock;
      else delete baseLive.stock;
      const live = 'ore' in build ? withOre(baseLive, build.ore) : baseLive;
      const { stock: _s, ore: _o, fluid_m3: _f, ...rest } = state;
      state = { ...rest, ...publicState(live, state.activity) };
    }
    if (thing.refining) {
      const ref = refineAt(thing, Math.min(cut, time));
      data.refining.used_mJ = ref.used_mJ;
      if (ref.stock_mJ) data.stock_mJ = ref.stock_mJ;
      else delete data.stock_mJ;
      const live = { ...checkpointAt(projected, time) };
      if (ref.ore) live.ore = ref.ore;
      else delete live.ore;
      if (ref.stock) live.stock = ref.stock;
      else delete live.stock;
      const { stock: _s, ore: _o, fluid_m3: _f, ...rest } = state;
      state = { ...rest, ...publicState(live, state.activity) };
    }
    if (!thing.designHold && (!thing.program || thing.fabricator_W || thing.refinery_W) &&
        (site.charging.has(thing.id) || thing.kind === 'placement' && model(thing.design_id).battery_Wh)) {
      state.battery_Wh = energyAt(site, thing, time);
      data.state = { ...data.state, battery_Wh: state.battery_Wh };
    }
    keepOut(thing, data);
    rental(site, thing, data);
    // A paid power delivery under way: the order it is for and what it has given so far,
    // from the machine's own legs (the order's row is the market's). For the owner only: before
    // the discharge starts, which order a machine is heading for is its program's business.
    const order = thing.work?.energy_order_id;
    if (order !== undefined && owner?.id === thing.owner.id) {
      const leg = last(thing.plan), live = leg?.kind === 'discharge' && leg.power?.tag?.id === order && time > leg.t0
        ? depositReading(leg, Math.min(time, leg.t1, cut)).given : 0;
      data.delivering = { kind: 'energy', order, to: leg?.power?.source ?? null, given_J: Math.floor(((thing.work.given_mJ ?? 0) + live) / 1000) };
    }
    // What a command or program_set replaced is the owner's business, as the program is.
    if (thing.replaced && owner?.id === thing.owner.id) data.replaced = thing.replaced;
    // Airborne: the market and gifts refuse it, so a deal cannot strand it mid-flight.
    if (thing.inFlight) data.inFlight = true;
    return { time, thing: data, state, ...(owner?.id === thing.owner.id && { program: thing.program ?? null }) };
  }

  // Bites of a thing's plan that are due and not yet in the live ground: a
  // command folds in a few itself and otherwise asks the caller to retry.
  function settleNow(site, thing, t) {
    const due = (thing.plan ?? []).filter((s) => s.bite && s.t1 <= t).length;
    const done = site.applied.get(thing.id)?.seq === thing.plan_seq ? site.applied.get(thing.id).edits.length : 0;
    if (due - done > SYNC_BITES) refuse(503, 'overloaded');
  }

  function writable(time, thing, program, site = thing?.site, options) {
    // writable(t, thing, program, { allowInFlight }) is accepted too.
    if (site && typeof site === 'object') {
      options = site;
      site = thing?.site;
    }
    // An airborne flyer belongs to its flight until relocateMachine lands it.
    if (thing?.inFlight && !options?.allowInFlight) refuse(409, 'in_flight');
    if (!Number.isSafeInteger(time) || time > now()) refuse(400, 'bad_input');
    if (turn && site) (turn.marketSites ??= new Set()).add(site);
    if (turn?.firing === time) return;
    const next = nextTimer();
    if (landingAt !== null && time >= landingAt) refuse(503, 'overloaded');
    if (next && (time > next.time || time === next.time && next.continuation)) {
      const fence = auto && site && (thing || next.continuation) && gridFence(next, time);
      if (!fence || fence.through < time || site === fence.site && (!thing || !canPassGrid(fence, thing, program))) {
        refuse(503, 'overloaded');
      }
    }
  }

  function checkMarketWrite(siteId, time) {
    writable(time, null, null, siteFor(siteId).id);
    if (turn) turn.marketTime = time;
  }

  function debitPlanning(owner, site, t, units, machineTag) {
    const oldTag = sched.tag(owner, site.id), order = units === undefined;
    const tags = sched.charge(owner, site.id, machineTag, units, t, order);
    turn.undo.push(() => sched.restore(owner, site.id, oldTag));
    db.debitPlanning(owner, site.id, Math.floor(t / 60000), order ? budget.command_units : units, tags.owner);
    return tags;
  }

  function checkPlanning(owner, site, time, egress = false) {
    if (!egress && !sched.weight(owner, site.id)) refuse(409, 'no_plot');
    // The owner's planning share comes round again at its tag: that is the wait.
    const tag = sched.tag(owner, site.id);
    if (tag > time) {
      throw refusal(429, 'throttled', { reason: 'your planning share at this site is spent; it comes round again in retry_after_s',
        detail: { until_ms: Math.ceil(tag) }, retryAfter: Math.ceil((tag - time) / 1000) });
    }
  }

  function chargePlanning(owner, siteId, time = now()) {
    writable(time, null, null, siteId);
    const site = siteFor(siteId);
    checkPlanning(owner, site, time);
    transact(() => {
      turn.marketTime = time;
      (turn.marketSites ??= new Set()).add(siteId);
      debitPlanning(owner, site, time);
    });
    schedule();
  }

  function cutProgram(site, original, time, reason, changed = {}, changeOwner = false) {
    const cutoff = Math.min(time, cutoffOf(original));
    const settled = finish(site, original, cutoff);
    const row = { ...stopped(settled.thing, reason), ...changed };
    if (changeOwner) {
      delete row.tag;
      delete row.chargeCarry;
      // An outage can leave the plan clock at its checkpoint. The new owner
      // takes over at the requested time, with no idle draw in the gap.
      row.powerTime = time;
    }
    drafts.delete(original.id);
    write(site, time, row, { ...settled, others: [...settled.others, ...unlink(site, original, cutoff)], cut: cutoff, changeOwner });
    wakeWaiter(site, original.lease ?? original.wait?.box, time, original.id);
    return row;
  }

  function changeProgram(owner, id, program, deploy = false, direct = false) {
    mayOrder(owner);
    const original = lookup(id), site = siteFor(original.site), t = now();
    if (original.owner.id !== owner.id) refuse(403, 'not_owner');
    if (original.designHold) refuse(409, 'invalid_design');
    if (original.booksHold) refuse(409, 'books_error');
    if (original.inFlight) refuse(409, 'in_flight');
    writable(t, !deploy && original, program);
    const spec = model(original.design_id), cutoff = Math.min(t, cutoffOf(original));
    const state = checkpointAt(original, cutoff), step = program?.[0];
    if (step?.kind === 'build' && !isFabricator(original, spec)) {
      throw refusal(409, 'not_fabricator', { field: direct ? 'action.kind' : 'steps[0].kind',
        reason: 'only a deployed fabricator builds: a placement with a fabricator, a hopper, a computer and a link', detail: { thing: original.id, kind: original.kind } });
    }
    if (step?.kind === 'refine' && !isRefinery(original, spec)) {
      throw refusal(409, 'not_refinery', { field: direct ? 'action.kind' : 'steps[0].kind',
        reason: 'only a deployed refinery refines: a placement with ISRU apparatus, a hopper or tank, a computer and a link', detail: { thing: original.id, kind: original.kind } });
    }
    if (original.kind !== 'machine' && !isFabricator({ ...original, deployed: true }, spec) && !isRefinery({ ...original, deployed: true }, spec)) {
      refuse(409, 'not_a_machine');
    }
    const lawful = mayStand(site, original, spec, state.pos);
    // Giving or returning a machine can leave it where its new owner has no
    // plot. Allow one drive out using their planning pool and the ordinary route search.
    const egress = !lawful && !sched.weight(owner.id, site.id) && program?.length === 1 && step.kind === 'go_to' && !step.on &&
      mayStand(site, original, spec, step.pos);
    // The owner may stop a machine wherever it stands, even on another owner's
    // plot: it stays put, and a single go_to takes it out. Not while it drives
    // across such land, which it may cross but never stop on.
    const stop = !program && !deploy;
    checkPlanning(owner.id, site, t, egress || stop);
    if (!egress && owner.id !== founder && program && !original.program &&
      (site.programs.get(owner.id)?.size ?? 0) >= PROGRAMS_PER_PLOT * site.land.plots(owner.id)) refuse(409, 'program_limit');
    if (program || deploy) {
      if (!spec.computer) refuse(409, 'no_computer');
      if (!spec.linked) refuse(409, 'no_link');
    }
    // A target that can never serve is refused now, not found out by the planner later.
    const target = program && targetProblem(site, original, spec, program, direct ? 'action' : 'steps');
    if (target) throw refusal(target.status, target.code, { field: target.field, reason: target.reason, detail: target.detail });
    if (deploy && original.deployed) {
      chargePlanning(owner.id, site.id, t);
      return record(original, t, owner);
    }
    if (site.charging.has(id)) refuse(409, 'blocked');
    if (!lawful) {
      const active = original.plan?.[planIndex(original.plan, cutoff)];
      if (active?.kind === 'drive' && active.t0 <= cutoff) {
        throw refusal(409, 'no_entry', { reason: 'driving on another owner\'s land, where it may not stop; try again once it stands still',
          detail: { thing: original.id, drive_ends_ms: active.t1 } });
      }
      const visit = step && stepVisit(site, { ...original, state }, step.source ?? step.to, t, step.kind, step.order);
      if (!stop && (deploy || step?.kind !== 'go_to' && !mayStand(site, original, spec, state.pos, visit))) {
        throw refusal(409, 'no_entry', { field: direct ? 'action.kind' : 'steps[0].kind',
          reason: 'it stands on another owner\'s land, where it may not start this; a single go_to takes it off',
          detail: routeDetail(site, { ...original, state }, spec, state.pos, visit, { stop: 'no_entry' }) });
      }
    }
    if (deploy && blockedRoute(site, original, radiusOf({ ...original, deployed: true }, spec), state.pos, state.pos,
      false, undefined, site.lessor(original.id))) refuse(409, 'blocked');
    if (direct && step?.kind === 'build') {
      const progress = buildAt(original, cutoff);
      const baseCheck = progress ? { ...state, soil: progress.soil } : state;
      if (progress) {
        if (progress.stock) baseCheck.stock = progress.stock;
        else delete baseCheck.stock;
      }
      const checkState = progress && 'ore' in progress ? withOre(baseCheck, progress.ore) : baseCheck;
      const check = progress ? { ...original, soil_mJ: progress.soil_mJ, ...(progress.stock_mJ ? { stock_mJ: progress.stock_mJ } : { stock_mJ: undefined }), state: checkState } : { ...original, state };
      const result = startBuild(site, check, spec, step.design_id, t);
      if (result.stop) {
        throw refusal(result.stop === 'design_not_found' ? 404 : 409, result.stop, {
          ...(result.detail?.why && { reason: result.detail.why }),
          ...(result.detail && { detail: result.detail }),
        });
      }
    }
    if (direct && step?.kind === 'refine') {
      const progress = refineAt(original, cutoff);
      const checkState = { ...state };
      if (progress) {
        if (progress.ore) checkState.ore = progress.ore;
        else delete checkState.ore;
        if (progress.stock) checkState.stock = progress.stock;
        else delete checkState.stock;
      }
      const check = progress ? { ...original, ...(progress.stock_mJ ? { stock_mJ: progress.stock_mJ } : { stock_mJ: undefined }), state: checkState } : { ...original, state };
      const result = startRefine(site, check, spec, step, t);
      if (result.stop) {
        throw refusal(409, result.stop, {
          ...(result.detail?.why && { reason: result.detail.why }),
          ...(result.detail && { detail: result.detail }),
        });
      }
    }
    settleNow(site, original, cutoff);
    const segmentNow = original.plan?.[planIndex(original.plan, cutoff)];
    // Between plans a running program is waiting for its next one.
    const running = segmentNow && segmentNow.t0 <= cutoff ? segmentNow.kind : original.due !== null ? 'waiting' : 'idle';
    const changed = transact(() => {
      debitPlanning(owner.id, site, t);
      return cutProgram(site, original, t, program || deploy ? null : 'cancelled', {
        ...(program && { program: JSON.parse(JSON.stringify(program)), due: t }),
        // A running program this one replaces, and what replaced it (a market_take sends a command with its order).
        // `activity`: what the replaced program had the machine doing then, in state.activity's words.
        replaced: program && original.program ? { time: t, by: direct ? 'machine_command' : 'program_set', activity: running,
          ...(direct && step?.order !== undefined && { order: step.order }) } : undefined,
        ...(deploy && { deployed: true }),
        ...(egress && { egress: true }),
      });
    });
    schedule();
    const warnings = program ? startWarnings(site, original, program, t) : [];
    return { ...record(changed, t, owner), ...(warnings.length && { warnings }) };
  }

  // A player drove their own idle machine by hand in the browser (the rover
  // physics there) and parked it. The server takes where it stopped and what
  // it spent: the battery falls by exactly that, and a 'drive' meter row says
  // so, so the books still add up. What it spent is never less than rolling
  // the same distance on level ground would cost, so a hand drive is not a
  // free teleport; it is never more than the battery held.
  const MAX_MANUAL_DRIVE_M = 1500;
  const MANUAL_PATH_STEP_M = 2;
  const roundMm = (n) => Math.round(n * 1000) / 1000 || 0;
  function manualDrive(owner, id, body) {
    mayOrder(owner);
    const original = lookup(id), site = siteFor(original.site), t = now();
    if (original.owner.id !== owner.id) refuse(403, 'not_owner');
    if (original.kind !== 'machine' || original.deployed === false) refuse(409, 'not_a_machine');
    if (original.designHold) refuse(409, 'invalid_design');
    if (original.booksHold) refuse(409, 'books_error');
    if (original.inFlight) refuse(409, 'in_flight');
    const pos = body?.pos, heading = body?.heading, energy_J = body?.energy_J, rawPath = body?.path;
    if (!Array.isArray(pos) || pos.length !== 2 || !pos.every(Number.isFinite)) {
      throw refusal(400, 'bad_input', { field: 'pos', reason: 'expected [x, z] in metres' });
    }
    if (!Number.isFinite(heading)) throw refusal(400, 'bad_input', { field: 'heading', reason: 'expected degrees' });
    if (!Number.isFinite(energy_J) || energy_J < 0) throw refusal(400, 'bad_input', { field: 'energy_J', reason: 'expected joules, zero or more' });
    if (rawPath !== undefined && (!Array.isArray(rawPath) || rawPath.length > 200 ||
      !rawPath.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)))) {
      throw refusal(400, 'bad_input', { field: 'path', reason: 'expected up to 200 [x, z] points' });
    }
    writable(t, original, null);
    const cutoff = Math.min(t, cutoffOf(original));
    // Only a machine standing still with nothing to do: a running program owns its wheels.
    const busy = original.program || original.resume || original.link || site.charging.has(id) ||
      (original.plan ?? []).some((s) => s.t1 > cutoff && s.kind !== 'waiting');
    if (busy) throw refusal(409, 'busy', { reason: 'it is running a program; stop it first' });
    const spec = model(original.design_id);
    if (!spec || !(spec.drive_W > 0)) refuse(409, 'no_drive');
    const endPos = [roundMm(pos[0]), roundMm(pos[1])];
    const terrain = site.provider.bounds, r = radiusOf(original, spec);
    const inBounds = (p) => !terrain || (p[0] - r >= terrain[0] && p[1] - r >= terrain[1] && p[0] + r <= terrain[2] && p[1] + r <= terrain[3]);
    if (!inBounds(endPos)) {
      throw refusal(409, 'out_of_bounds', { field: 'pos', reason: 'outside the site' });
    }
    if (!mayStand(site, original, spec, endPos)) throw refusal(409, 'no_entry', { field: 'pos', reason: 'another owner\'s land' });
    const state = checkpointAt(original, cutoff);
    const waypoints = [state.pos];
    for (const p of rawPath ?? []) {
      const q = [roundMm(p[0]), roundMm(p[1])];
      if (!inBounds(q)) throw refusal(409, 'out_of_bounds', { field: 'path', reason: 'outside the site' });
      if (distance(waypoints[waypoints.length - 1], q) > 0.05) waypoints.push(q);
    }
    if (distance(waypoints[waypoints.length - 1], endPos) > 0.05 || waypoints.length === 1) waypoints.push(endPos);
    const lessor = site.lessor(original.id);
    const stonesIn = site.provider.obstacles;
    let moved = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      const a = waypoints[i], b = waypoints[i + 1], segLen = distance(a, b);
      moved += segLen;
      if (moved > MAX_MANUAL_DRIVE_M) {
        throw refusal(409, 'too_far', { reason: 'farther than one hand drive may cover' });
      }
      const steps = Math.max(1, Math.ceil(segLen / MANUAL_PATH_STEP_M));
      let stones = null;
      if (stonesIn && segLen > 0) {
        const near = stonesIn(Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r);
        for (const s of near) if (Math.hypot(s.x - state.pos[0], s.z - state.pos[1]) >= s.radius + r) (stones ??= []).push(s);
      }
      for (let k = 1; k <= steps; k++) {
        const u = k / steps, mx = a[0] + (b[0] - a[0]) * u, mz = a[1] + (b[1] - a[1]) * u;
        if (!inBounds([mx, mz])) throw refusal(409, 'out_of_bounds', { field: 'pos', reason: 'outside the site' });
        if (!mayStand(site, original, spec, [mx, mz])) throw refusal(409, 'no_entry', { field: 'pos', reason: 'another owner\'s land' });
        if (site.ground.materialAt(mx, mz) === 'ice' || site.ground.baseMaterialAt(mx, mz) === 'ice') {
          throw refusal(409, 'blocked', { reason: 'cannot drive across ice' });
        }
        if (stones) {
          for (const s of stones) if (Math.hypot(s.x - mx, s.z - mz) < s.radius + r) refuse(409, 'blocked');
        }
      }
      if (blockedRoute(site, original, r, a, b, false, undefined, lessor)) refuse(409, 'blocked');
    }
    const loadKg = publicState(state).load_kg;
    const loose = driveRates(spec, loadKg, 'loose')(0);
    const graded = driveRates(spec, loadKg, 'graded')(0);
    const maxSpeed = Math.min(12, Math.max((graded.speed_mps || 0) * 3, 6));
    const lastAt = Math.max(original.manualDriveAt ?? 0, original.plan?.at(-1)?.t1 ?? 0, original.state?.t ?? 0);
    if (lastAt > 0) {
      const elapsedS = Math.max(0, (t - lastAt) / 1000);
      if (moved > maxSpeed * elapsedS + 2) {
        throw refusal(409, 'too_fast', { reason: 'farther than the machine could drive in that time' });
      }
    }
    const floorJPerM = loose.speed_mps > 0 && Number.isFinite(loose.Wh_per_m) ? loose.Wh_per_m * 3600
      : graded.speed_mps > 0 && Number.isFinite(graded.Wh_per_m) ? graded.Wh_per_m * 3600
      : 0.15 * 3.721 * (spec.mass_kg + loadKg);
    const floor_mJ = Math.ceil(floorJPerM * moved * 1000);
    const held_mJ = millijoules(state.battery_Wh);
    if (floor_mJ > held_mJ) throw refusal(409, 'no_charge', { reason: 'the battery holds less than that drive takes' });
    const spent_mJ = Math.min(held_mJ, Math.max(floor_mJ, Math.round(energy_J * 1000)));
    settleNow(site, original, cutoff);
    const changed = transact(() => {
      const settled = finish(site, original, cutoff);
      const end = settled.thing.state;
      const battery_mJ = Math.max(0, millijoules(end.battery_Wh) - spent_mJ);
      const normHeading = Math.round((((heading % 360) + 540) % 360 - 180) * 100) / 100 || 0;
      const driven = { ...settled.thing, due: null, wait: null, manualDriveAt: t,
        state: { ...end, pos: endPos, heading: normHeading, battery_Wh: battery_mJ / MJ_PER_WH },
        pending_mJ: (settled.thing.pending_mJ ?? 0) + spent_mJ };
      const rows = [...settled.meterRows];
      if (spent_mJ && t >= site.meterStart) {
        rows.push({ site: site.id, owner_id: original.owner.id, thing_id: original.id, sol: marsTime(t).sol, kind: 'drive', mJ: spent_mJ, ms: 0 });
      }
      write(site, t, driven, { ...settled, meterRows: rows,
        energy: { ...settled.energy, owner_id: original.owner.id, thing_id: original.id, spent_J: (settled.energy?.spent_J ?? 0) + spent_mJ / 1000 },
        cut: cutoff });
      return driven;
    });
    schedule();
    return record(changed, t, owner);
  }

  // A machine built on Mars starts with an empty battery and cannot drive to a charger:
  // only a bank or generator of its owner already within reach of where it is put can
  // charge it. Said when the build is ordered, before the energy goes in. Not a refusal.
  // Bounds on that read, for the whole request: spots looked at round the fabricator,
  // and designs looked at.
  const START_WARNING = { spots: 64, designs: 3 };
  function startWarnings(site, fabricator, program, t) {
    const designs = new Set(), warnings = [], budget = { spots: START_WARNING.spots };
    let looked = 0;
    const walk = (steps) => {
      for (const step of steps ?? []) {
        if (step?.kind === 'build' && typeof step.design_id === 'string') designs.add(step.design_id);
        for (const list of Object.values(step?.on ?? {})) walk(list);
        walk(step?.steps);
        walk(step?.then);
        walk(step?.else);
      }
    };
    walk(program);
    for (const designId of designs) {
      const design = site.buildDesign(designId, fabricator.owner.id);
      if (!design || design.kind === 'structure') continue;
      const spec = model(designId);
      if (!(spec.drive_W > 0 && spec.battery_Wh > 0)) continue;
      if (++looked > START_WARNING.designs || budget.spots <= 0) break;
      const pos = productSpot(site, fabricator, designId, t, budget);
      if (!pos) continue;
      const product = { id: '', kind: 'machine', deployed: true, owner: fabricator.owner, state: { pos } };
      const near = nearestSource(site, product, spec, pos);
      if (near.in_reach) continue;
      warnings.push({ code: 'start_uncharged', design_id: designId,
        reason: 'the machine is built with an empty battery and cannot drive to a charger; no bank or generator of yours is within charge reach of about where it will be put (product_pos, beside the fabricator)',
        product_pos: pos.map((v) => Math.round(v * 100) / 100), ...near });
    }
    return warnings;
  }

  const reservedOwner = (owner) => owner.id === founder || store.player(owner.id)?.name === 'PUBLIC';
  function playerOwner(owner) {
    if (typeof owner?.id !== 'string') refuse(400, 'bad_input');
    const player = store.player(owner.id);
    if (!player) refuse(404, 'not_found');
    if (reservedOwner(player)) refuse(403, 'reserved_owner');
    return player;
  }

  function setOwner(id, owner, time = now()) {
    const before = lookup(id), site = siteFor(before.site);
    writable(time, null, null, site.id);
    // A flyer changes hands once it has landed, at the site it landed on.
    if (before.inFlight) refuse(409, 'in_flight');
    if (reservedOwner(before.owner)) refuse(403, 'reserved_owner');
    owner = playerOwner(owner);
    if (owner.id === before.owner.id) return record(before, time, owner);
    if (time < Math.max(before.powerTime, db.latestTime())) refuse(409, 'past_time');
    if (before.booksHold || before.designHold) {
      // The frozen checkpoint and the original settlement belong to their own
      // time. A transfer changes title without reopening either.
      const returnedTo = before.booksHold?.bank && site.lessor(id) === owner.id ? owner.id : undefined;
      const row = before.designHold
        ? { ...stopped(before, 'invalid_design'), owner, designHold: { ...before.designHold, reason: null } }
        : { ...before, owner, replaced: undefined, booksHold: { ...before.booksHold, retitled: true, ...(returnedTo && { returnedTo }) } };
      transact(() => {
        write(site, time, row, { changeOwner: true, holdBooks: true });
        // An unpaid delivery still needs its original order and hold.
        if (!before.booksHold) ownerChanged(id, before.owner.id);
      });
      return record(row, time, owner);
    }
    const row = transact(() => {
      // A source changing hands can end permission for approaches to its port.
      const spec = model(before.design_id), port = isBank(before, spec) || before.kind === 'placement' && (spec.hopper_m3 > 0 || spec.tank_m3 > 0);
      const plot = port && site.land.at(...before.state.pos).find((p) => p.kind === 'plot');
      const visits = plot ? site.positions.find(machineFootprints(plot.rect), null).filter((key) => {
        const visitor = site.things.get(key);
        return visitor.visit?.source === id && visitor.plan?.length && !visitor.link;
      }) : [];
      closeCharges(site, id, time, visits);
      const original = settleSource(site, site.things.get(id), time);
      // A program the old owner left running ends here: the row says why and between whom.
      const lessor = site.lessor(id), ended = before.program && {
        step: 'owner_changed', from_id: before.owner.id, from_name: before.owner.name, to_id: owner.id, to_name: owner.name,
        ...(lessor === owner.id && { rental: 'returned' }) };
      const changed = cutProgram(site, original, time, ended ? 'owner_changed' : null, { owner, ...(ended && { outcome: ended }) }, true);
      ownerChanged(id, before.owner.id);
      return changed;
    });
    schedule();
    return record(row, time, owner);
  }

  function add(batch, time = now()) {
    writable(time);
    const ids = new Set();
    for (const thing of batch) {
      if (things.has(thing.id) || ids.has(thing.id)) throw new Error('invalid_thing_seed');
      ids.add(thing.id);
      siteFor(thing.site);
    }
    transact(() => {
      for (const thing of batch) {
        if (!designModels(thing.design_id).current) continue;
        const due = thing.due === null ? null : Math.max(thing.due, time);
        write(siteFor(thing.site), time, { ...thing, due, powerTime: time });
      }
    });
    schedule();
  }

  function* seedChanges(content) {
    for (const [id, thing] of [...books].sort(([a], [b]) => compareIds(a, b))) {
      if (id === thing.booksHold.root) yield { booksRoot: id };
    }
    if (deferBoot) yield { startup: true };
    for (const [id, entries] of content ?? []) {
      const site = sites.get(id);
      if (!site) continue;
      const present = new Set(entries.map(({ id }) => id));
      for (const thing of [...site.things.values()]) {
        if (thing.owner.id !== founder || present.has(thing.id)) continue;
        // A machine the layout once seeded and no longer lists goes too.
        if (thing.kind === 'placement' || thing.seed !== undefined) yield { site, remove: thing };
      }
      for (const entry of entries) yield { site, entry };
    }
  }

  function reconcile({ site, entry, remove }, time) {
    const existing = entry && site.things.get(entry.id);
    if (existing && existing.owner.id !== entry.owner.id) throw new Error('seed_owner_mismatch');
    if (existing?.designHold || remove?.designHold || existing?.booksHold || remove?.booksHold ||
        entry && !designModels(entry.design_id).current) return;
    // Close a machine's plan where it stands before its orders change.
    const settle = (original) => {
      const cutoff = original.resume?.checkpoint ?? original.resume?.from ?? time;
      const settled = finish(site, original, cutoff);
      drafts.delete(original.id);
      return { settled, options: { ...settled, others: [...settled.others, ...unlink(site, original, cutoff)], cut: cutoff } };
    };
    const release = (original) => wakeWaiter(site, original.lease ?? original.wait?.box, time, original.id);
    if (entry?.kind === 'machine' && existing) {
      // A machine keeps its place and whatever program it has now (the lead may
      // have set one), unless the layout's own program for it has changed.
      const seed = seedKey(entry.program);
      if (existing.seed === undefined || existing.seed === seed) return;
      const { settled, options } = settle(existing);
      const changed = entry.program
        ? { ...stopped(settled.thing, null), program: JSON.parse(JSON.stringify(entry.program)), due: time, seed }
        : { ...stopped(settled.thing, 'cancelled'), seed };
      write(site, time, changed, options);
      release(existing);
      return;
    }
    if (existing && existing.design_id === entry.design_id && existing.name === entry.name &&
      existing.state.heading === entry.heading && distance(existing.state.pos, entry.pos) === 0) return;
    if (remove?.kind === 'machine') {
      const { settled, options } = settle(remove);
      // Cargo is never destroyed: a machine that still carries soil, ore, or stock stays, stopped.
      const st = settled.thing.state;
      if (st.soil[0] + st.soil[1] > EPS || Boolean(sanitizeOre(st.ore)) || stockMass_kg(st.stock) > EPS) {
        if (remove.program || remove.plan?.length) write(site, time, stopped(settled.thing, 'cancelled'), options);
      } else write(site, time, null, { ...options, removed: remove.id });
      release(remove);
    } else if (remove) write(site, time, null, { removed: remove.id });
    else if (!existing) {
      const capacity = model(entry.design_id).battery_Wh;
      write(site, time, newThing({ ...entry, time, seeded: entry.kind === 'machine',
        battery_Wh: capacity * (entry.battery_fraction ?? 1) }));
    } else {
      const spec = model(entry.design_id), fabricator = isFabricator(existing, spec), refinery = isRefinery(existing, spec);
      // Wait for room before applying a correction that reduces capacity.
      // A seed must never erase stock or an unfinished build or refining batch.
      const heldState = binAt(site, existing, time).state, heldPub = publicState(heldState);
      const heldSolidKg = heldPub.load_kg - stockMass_kg(heldState.stock, { phase: 'fluid' });
      const oldSpec = model(existing.design_id);
      if (heldPub.load_m3 > spec.hopper_m3 + EPS ||
          heldSolidKg > spec.hopper_kg + EPS ||
          ((heldPub.fluid_m3 ?? 0) > (spec.tank_m3 ?? 0) + EPS && (spec.tank_m3 ?? 0) < (oldSpec.tank_m3 ?? 0)) ||
          energyAt(site, existing, time) > spec.battery_Wh + EPS ||
          !fabricator && existing.fabrication ||
          !refinery && existing.refining ||
          !fabricator && !refinery && existing.program) return;
      closeCharges(site, existing.id, time);
      const source = settleSource(site, site.things.get(entry.id), time);
      const { settled, options } = settle(source);
      const { thing } = settled;
      const state = { ...thing.state, pos: entry.pos, heading: entry.heading || 0 };
      write(site, time, { ...thing, state, design_id: entry.design_id, name: entry.name, link: null,
        wait: null, due: thing.program ? time : null }, options);
      release(source);
    }
  }

  // ---- Land ----------------------------------------------------------------
  // What the land policy cannot see for itself.
  function surroundings(site, time, landing = false) {
    return {
      keepOut: (rect) => site.space.query(rect, null, ({ center, r }) => hitsBox(center, r, rect)),
      road: (rect) => site.roads.query(rect, null, ({ a, b, r }) => segmentMeetsRect(a, b, rect, r)),
      occupied: (owner, rect) => site.positions.query(landing ? machineFootprints(rect) : rect, null, (id) => {
        const thing = site.things.get(id);
        if (!thing || thing.kind !== 'machine') return false;
        if (landing) return pathMeets(site, thing, rect, time, true);
        if (thing.owner.id === owner.id) return false;
        const [x, z] = checkpointAt(thing, Math.min(time, cutoffOf(thing))).pos;
        return x >= rect[0] && x <= rect[2] && z >= rect[1] && z <= rect[3];
      }),
      cutsPassage: (_owner, rect) => !landing && site.reach.cuts(rect, site.land.config.passage_window_m, site.land.config.gap_m / 2),
    };
  }

  function saveParcel(site, parcel, time, note) {
    const old = site.land.parcels.get(parcel.id);
    transact(() => {
      const before = site.land.revision;
      db.writeParcel(parcel);
      addParcel(site, parcel);
      noteParcel(site, before, parcel.rect);
      turn.undo.push(() => old ? site.land.add(old) : site.land.remove(parcel.id));
      publish(site, time, { v: 2, things: [], land: [parcelView(parcel)], box: parcel.rect, ...(note && { note }) });
    });
    site.reach.invalidate(parcel.rect);
  }

  function noteParcel(site, before, rect) {
    site.recentParcels.push({ before, after: site.land.revision, rect });
    if (site.recentParcels.length > 256) site.recentParcels.shift();
  }

  // Position boxes index centres. Both deployed and stowed machine radii
  // are capped at 3 m, which bounds the search for an overlapping hull.
  const machineFootprints = ([x0, z0, x1, z1]) => bounds([x0, z0], [x1, z1], 3);

  function pathMeets(site, thing, rect, time, lawfulParking = false) {
    const spec = model(thing.design_id), radius = radiusOf(thing, spec);
    const cutoff = cutoffOf(thing), cut = Math.min(time, cutoff), now = checkpointAt(thing, cut);
    const plan = thing.plan ?? [];
    const current = lawfulParking && time < cutoff ? plan[planIndex(plan, cut)] : null;
    const visit = current?.t0 <= cut ? standingVisit(thing, current) : undefined;
    if (hitsBox(now.pos, radius, rect) && (!lawfulParking || mayStand(site, thing, spec, now.pos, visit))) return true;
    for (const leg of plan) {
      if (leg.t1 <= cut) continue;
      if (lawfulParking && leg.start.pos === leg.end.pos &&
          !mayStand(site, thing, spec, leg.end.pos, standingVisit(thing, leg))) continue;
      const points = leg.legs?.filter(([ms]) => leg.t0 + ms > cut).map(([, x, z]) => [x, z]) ?? [leg.end.pos];
      let from = leg.t0 <= cut ? now.pos : leg.start.pos;
      for (const to of points) {
        if (segmentMeetsRect(from, to, rect, radius)) return true;
        from = to;
      }
    }
    return false;
  }

  function clearBuild(site, pos, radius, kind, time, owner, plot) {
    if (!site.land.mayEnter(owner, ...pos, radius, kind === 'machine' ? plot : undefined)) return false;
    const box = bounds(pos, pos, radius), terrain = site.provider.bounds;
    if (terrain && (box[0] < terrain[0] || box[1] < terrain[1] || box[2] > terrain[2] || box[3] > terrain[3])) return false;
    if (site.provider.iceAt?.(...pos) || site.provider.obstacles?.(...box).some((stone) =>
      Math.hypot(stone.x - pos[0], stone.z - pos[1]) < stone.radius + radius)) return false;
    const gap = kind === 'placement' ? LANDING.aisle_m ?? 2 * LANDING.clear_m : LANDING.gap_m;
    if (site.space.query(bounds(pos, pos, radius + gap), null, (entry) =>
      distance(pos, entry.center) < radius + (kind === 'machine' ? entry.vehicle_r ?? entry.r : entry.r) + gap)) return false;
    const passage = bounds(pos, pos, radius + LANDING.gap_m);
    return !activeOverlapping(site, passage, null) && !site.roads.query(passage, null, ({ a, b, r }) => segmentMeetsRect(a, b, passage, r)) &&
      !site.positions.query(machineFootprints(passage), null, (id) => {
        const machine = site.things.get(id);
        return machine.kind === 'machine' && pathMeets(site, machine, passage, time, true);
      });
  }

  function setParcelOwner(id, owner, time = now()) {
    const { site, parcel } = findParcel(id);
    writable(time, null, null, site.id);
    if (parcel.kind !== 'plot' || reservedOwner(parcel.owner)) refuse(403, 'reserved_owner');
    owner = playerOwner(owner);
    if (owner.id === parcel.owner.id) return { time, parcel: parcelView(parcel) };
    if (time < Math.max(parcel.created, db.latestTime())) refuse(409, 'past_time');
    const previous = parcel.owner.id;
    const affected = new Set(site.positions.find(machineFootprints(parcel.rect), null).filter((key) => {
      const thing = site.things.get(key);
      if (thing.kind !== 'machine' && !thing.fabricator_W && !thing.refinery_W || thing.owner.id === owner.id || !thing.plan?.length) return false;
      return (thing.owner.id === previous || site.lessor(key) === previous || thing.visit?.plot === id) &&
        pathMeets(site, thing, parcel.rect, time);
    }));
    for (const key of site.edits.find(parcel.rect, null)) {
      if (site.things.get(key).owner.id === previous) affected.add(key);
    }
    const programs = [...(site.programs.get(previous)?.keys() ?? [])].sort(compareIds);
    const remaining = (site.land.plots(previous) - 1) * PROGRAMS_PER_PLOT;
    for (const id of programs.filter((key) => !affected.has(key)).slice(remaining)) affected.add(id);
    transact(() => {
      for (const key of [...affected].sort(compareIds)) {
        cutProgram(site, site.things.get(key), time, 'owner_changed');
      }
      saveParcel(site, { ...parcel, owner }, time, 'owner_changed');
    });
    schedule();
    return { time, parcel: parcelView(site.land.parcels.get(id)) };
  }

  // A plot's `ship` is the order its owner's ships landed in. The ship's own number
  // (1 to 3, as in ships_list and manifest_add) belongs to the ship that landed the
  // plot, whoever holds it now: looked up by the plot's ship ID, once per plot.
  const plotShips = new Map();
  function shipNumbers(rows) {
    return rows.map((row) => {
      if (row.kind !== 'plot' || row.ship === undefined) return row;
      if (!plotShips.has(row.id)) {
        const number = row.id.startsWith('plot-') ? store.shipHold?.(row.id.slice(5))?.ship?.number : undefined;
        plotShips.set(row.id, Number.isSafeInteger(number) ? number : null);
      }
      const number = plotShips.get(row.id);
      return { ...row, landing_order: row.ship, ...(number !== null && { ship_number: number }) };
    });
  }

  function landShips({ time, landings, record, onDemand = false }) {
    if (!Number.isSafeInteger(time) || time > now()) refuse(400, 'bad_input');
    const landed = [], skipped = [];
    const hasPlot = (ship) => [...sites.values()].some((site) => site.land.parcels.has('plot-' + ship));
    const pending = landings.filter(({ ship_id }) => {
      if (!hasPlot(ship_id)) return true;
      skipped.push(ship_id);
      return false;
    });
    if (onDemand) {
      if (!pending.length) return { landed, skipped };
      // If the reserved window close is due at or before this instant, let the window
      // close run first and clear `landingAt` rather than clobbering its reservation.
      if (landingAt !== null && time >= landingAt) refuse(503, 'overloaded');
    } else {
      if (!pending.length && landingAt !== time) return { landed, skipped };
      if (landingAt !== null && time !== landingAt) refuse(400, 'bad_input');
    }
    // A live caller reserves the window before it closes. A late first call
    // can still replay up to the job, as long as no later write got there first.
    if (db.latestTime() > time && pending.length) refuse(409, 'landing_late');
    replayingLanding = true;
    drafts.clear();
    try { while (runTurn(time)) { /* Drain jobs through the closing instant, then land. */ } }
    finally { replayingLanding = false; }
    const refused = [];
    transact(() => {
      for (const { ship_id, site: id, owner: who, rect, things: pieces } of pending) {
        const site = siteFor(id), owner = playerOwner(who), plotId = 'plot-' + ship_id;
        if (hasPlot(ship_id)) { skipped.push(ship_id); continue; }
        // A ship the land rules refuse stays in transit and the others land: one
        // bad plot must never hold the landing, or the world, for everyone.
        const side = site.land.config.plot_side_m;
        if (!Array.isArray(rect) || rect.length !== 4 || rect[2] - rect[0] !== side || rect[3] - rect[1] !== side) { refused.push({ ship_id, reason: 'bad_input' }); continue; }
        const problem = site.land.problem(owner, rect, 'plot', surroundings(site, time, true));
        if (problem) { refused.push({ ship_id, reason: 'landing_' + problem }); continue; }
        const cargo = pieces.filter(({ design_id }) => designModels(design_id).current);
        const ids = new Set(cargo.map(({ id }) => id));
        if (ids.size !== cargo.length || [...ids].some((key) => things.has(key))) {
          refused.push({ ship_id, reason: 'landing_thing_exists' });
          continue;
        }
        saveParcel(site, { id: plotId, kind: 'plot', site: id, owner, rect, open: false,
          ship: ships(owner.id) + 1, created: time, worked: time }, time, 'landed');
        for (const { id: thingId, design_id, pos, heading } of cargo) {
          const { current: spec } = designModels(design_id);
          const design = db.design(design_id);
          write(site, time, newThing({ id: thingId, site: id, owner, design_id, name: design.name, pos, heading,
            kind: design.kind === 'structure' ? 'placement' : 'machine', battery_Wh: spec.battery_Wh * LANDING.charge_fraction, time }));
        }
        landed.push(ship_id);
      }
      if (record && landed.length) record({ landed: [...landed] });
    });
    if (!onDemand || time === landingAt) {
      landingAt = null;
      landingExpires = Infinity;
    }
    schedule();
    return { landed, skipped, ...(refused.length && { refused }) };
  }

  /**
   * The landing job records a new reservation after landing_late. The old
   * hold may have expired, or the world may already have landed some ships
   * before the job could record the result.
   */
  function moveLanding(time) {
    if (reservedLanding === null || !Number.isSafeInteger(time) || time <= Math.max(now(), db.latestTime())) refuse(400, 'bad_input');
    landingAt = time;
    landingExpires = time + LANDING_GRACE_MS;
    schedule();
    return { landingAt };
  }

  function dropParcel(site, parcel, time, note) {
    const run = () => {
      const before = site.land.revision;
      db.removeParcel(parcel.id);
      site.land.remove(parcel.id);
      noteParcel(site, before, parcel.rect);
      turn.undo.push(() => site.land.add(parcel));
      publish(site, time, { v: 2, things: [], land_removed: [parcel.id], box: parcel.rect, note });
    };
    if (turn) run();
    else transact(run);
    site.reach.invalidate(parcel.rect);
  }

  function findParcel(id) {
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(id)) badInput('id', 'expected a plot or claim id from land_get');
    for (const site of sites.values()) {
      const parcel = site.land.parcels.get(id);
      if (parcel) return { site, parcel };
    }
    return refuse(404, 'not_found');
  }

  function ownParcel(owner, id) {
    const found = findParcel(id);
    if (found.parcel.owner.id !== owner.id || found.parcel.kind === 'area') refuse(403, 'not_owner');
    return found;
  }

  const land = {
    claim(owner, id, input) {
      mayOrder(owner);
      if (!landConfig.claims_per_ship) refuse(404, 'not_found');
      const site = siteFor(id), time = now();
      writable(time);
      const parcel = { id: 'claim-' + randomUUID(), ...site.land.claim(owner, input, time, surroundings(site, time)) };
      saveParcel(site, parcel, time);
      return { time, parcel: parcelView(parcel) };
    },
    release(owner, id) {
      mayOrder(owner);
      if (!landConfig.claims_per_ship) refuse(404, 'not_found');
      const { site, parcel } = ownParcel(owner, id), time = now();
      writable(time);
      if (parcel.kind !== 'claim') refuse(409, 'not_a_claim');
      dropParcel(site, parcel, time, 'released');
      return { time, released: id };
    },
    open(owner, id, open) {
      mayOrder(owner);
      const { site, parcel } = ownParcel(owner, id), time = now();
      if (typeof open !== 'boolean') badInput('open', 'expected true (let others drive through) or false (close it)');
      writable(time);
      if (parcel.open === open) return { time, parcel: parcelView(parcel) };
      if (!open && site.positions.query(machineFootprints(parcel.rect), null, (key) => {
        const thing = site.things.get(key);
        return thing.owner.id !== owner.id && thing.kind === 'machine' &&
          !site.land.admits(thing.owner.id, parcel, thing.visit?.plot, site.lessor(key)) &&
          thing.plan?.length && pathMeets(site, thing, parcel.rect, time);
      })) refuse(409, 'blocked');
      const { lapse, saved, ...row } = parcel;
      saveParcel(site, { ...row, open }, time);
      return { time, parcel: parcelView(site.land.parcels.get(id)) };
    },
    grant(owner, id, input) {
      mayOrder(owner);
      if (!devPlacement) refuse(404, 'not_found');
      const site = siteFor(id), time = now();
      writable(time);
      if (ships(owner.id) >= site.land.config.dev_plots) refuse(409, 'plot_limit');
      const made = site.land.plot(owner, input?.pos, input?.side_m ?? site.land.config.plot_side_m, time, surroundings(site, time), ships(owner.id) + 1);
      const parcel = { id: 'plot-' + randomUUID(), ...made };
      saveParcel(site, parcel, time);
      return { time, parcel: parcelView(parcel) };
    },
    near(id, pos = [0, 0], radius = DEFAULT_RADIUS_M) {
      const site = siteFor(id);
      needPoint(pos);
      needRange(radius, 'radius_m', 1, 2048);
      const parcels = site.land.near(bounds(pos, pos, radius)).sort((a, b) => compareIds(a.id, b.id));
      return { time: now(), seq: site.seq, limits: site.land.limits(),
      parcels: shipNumbers(parcels.slice(0, 200).map(parcelView)), more: parcels.length > 200 };
    },
    mine(owner) {
      mayOrder(owner);
      const out = [];
      for (const site of sites.values()) out.push(...site.land.owned(owner.id).map(parcelView));
      return { time: now(), parcels: shipNumbers(out) };
    },
  };

  // ---- Reads ---------------------------------------------------------------
  function regionBites(site, box, time, future = false) {
    const ids = site.edits.find(box, null);
    const result = [];
    for (const id of ids) {
      const thing = site.things.get(id);
      if (!thing || !overlaps(thing.lease, box)) continue;
      for (const s of thing.plan) {
        if (!s.bite || !overlaps(biteBounds(s.bite), box)) continue;
        const t = s.t1;
        const paused = thing.resume;
        const cutoff = paused?.checkpoint ?? paused?.from;
        if (t > (cutoff ?? time) && !future) continue;
        result.push({ ...s.bite, time: paused && t > cutoff ? t + paused.to - cutoff : t,
          thing_id: id, plan_seq: thing.plan_seq });
      }
    }
    return result.sort((a, b) => a.time - b.time || compareIds(a.thing_id, b.thing_id));
  }

  // A tile's wire form is made once and kept until the tile changes. A tile
  // that changes is a new object, so the old entry goes with it.
  const wireTiles = new WeakMap();
  const round = (v) => Math.round(v * WIRE_M) / WIRE_M || 0;
  function wireTile(tile) {
    let json = wireTiles.get(tile);
    if (!json) {
      const { tx, tz, cells, spoil: _spoil, ...layers } = encodeTile(tile);
      for (let i = 1; i < cells.length; i += 3) {
        cells[i] = round(cells[i]);
        cells[i + 1] = round(cells[i + 1]);
      }
      for (const list of Object.values(layers)) for (let i = 0; i < list.length; i++) list[i] = round(list[i]);
      wireTiles.set(tile, json = JSON.stringify({ tx, tz, cells, ...layers }));
    }
    return json;
  }

  // The ground of a region: stored tiles, and on the first page the bites of
  // plans still running. A region with a month of works on it is megabytes of
  // tiles, so a page stops at `byteLimit` and says where to carry on: pass
  // `after` back. Tiles come in order of (tx, tz).
  function tilesText(id, pos, size = 2, time = now(), byteLimit = Infinity, radius = size * 4, after = null) {
    const site = siteFor(id);
    needPoint(pos);
    if (!Number.isInteger(size) || size < 1 || size > 3) badInput('size', 'expected a whole number of tiles from 1 to 3', { min: 1, max: 3 });
    needRange(radius, 'radius_m', 1, 128);
    let from = null;
    if (after !== null && after !== undefined && after !== '') {
      const match = typeof after === 'string' && /^(-?\d{1,7}),(-?\d{1,7})$/.exec(after);
      if (!match) badInput('after', 'expected the after value of the previous page');
      from = [Number(match[1]), Number(match[2])];
    }
    const box = bounds(pos, pos, radius);
    const [tx0, tz0, tx1, tz1] = box.map((v) => Math.floor(v / 8));
    const entries = [], bites = [];
    let bytes = 0, more = null, fresh = 0;
    scan: for (let x = from ? Math.max(tx0, from[0]) : tx0; x <= tx1; x++) {
      for (let z = from && x === from[0] ? Math.max(tz0, from[1] + 1) : tz0; z <= tz1; z++) {
        const tile = site.ground.tileAt(x, z);
        if (!tile || !tile.cells.size) continue;
        // A tile that has changed since it was last sent has to be encoded
        // again, which is the one costly thing here: a page does a few of those.
        if (!wireTiles.has(tile) && ++fresh > FRESH_TILES && entries.length) break scan;
        const json = wireTile(tile);
        if (entries.length && bytes + json.length > byteLimit) break scan;
        bytes += json.length + 1;
        entries.push(json);
        more = x + ',' + z;
        if (bytes > byteLimit) break scan;
      }
      if (x === tx1) more = null;
    }
    if (!from) for (const bite of regionBites(site, box, time, true)) bites.push(JSON.stringify(bite));
    return '{"time":' + time + ',"seq":' + site.seq + ',"terrain":' + JSON.stringify(site.terrain) + ',"bounds":' + JSON.stringify(box) +
      ',"through_seq":' + site.through.seq + ',"through_time":' + site.through.time + ',"tiles":[' + entries.join(',') +
      '],"bites":[' + bites.join(',') + ']' + (more ? ',"more":true,"after":"' + more + '"' : '') + '}';
  }
  const tiles = (...args) => JSON.parse(tilesText(...args));

  // The nearest things to a point, in order of (distance, id), after a cursor.
  // Cells of the position grid are visited nearest first and only where they
  // can hold something past the cursor, so a page costs what lies in a band
  // round the cursor's distance, not everything in the radius.
  function nearest(site, pos, radius, time, limit, after, kind = null) {
    // Things are filed under the ground their plans cross, kept up to date as
    // plans change. Nothing is rebuilt for a read.
    const index = site.positions, best = [], grid = index.grid;
    const order = (a, b) => a.d - b.d || compareIds(a.thing.id, b.thing.id);
    const beyond = (d, id) => !after || d > after.d || d === after.d && id > after.id;
    let total = 0;
    const consider = (id, cx, cz) => {
      const thing = site.things.get(id);
      if (kind && thing.kind !== kind) return;
      const p = checkpointAt(thing, Math.min(time, cutoffOf(thing))).pos;
      // A thing is filed under every cell it crosses in this stretch. Count it where it is.
      if (cx !== undefined && (Math.floor(p[0] / grid) !== cx || Math.floor(p[1] / grid) !== cz)) return;
      const d = distance(pos, p);
      if (d > radius || !beyond(d, id)) return;
      total++;
      const item = { thing, d };
      if (best.length > limit && order(item, best[limit]) >= 0) return;
      let lo = 0, hi = best.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (order(best[mid], item) < 0) lo = mid + 1;
        else hi = mid;
      }
      best.splice(lo, 0, item);
      if (best.length > limit + 1) best.pop();
    };
    for (const id of index.large) consider(id);
    const cells = [];
    const [x0, z0, x1, z1] = bounds(pos, pos, radius).map((v) => Math.floor(v / grid));
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) {
      const ids = index.cell(cx, cz);
      if (!ids) continue;
      const nx = Math.max(cx * grid, Math.min(pos[0], (cx + 1) * grid)), nz = Math.max(cz * grid, Math.min(pos[1], (cz + 1) * grid));
      const fx = Math.max(Math.abs(pos[0] - cx * grid), Math.abs(pos[0] - (cx + 1) * grid));
      const fz = Math.max(Math.abs(pos[1] - cz * grid), Math.abs(pos[1] - (cz + 1) * grid));
      const min = Math.hypot(pos[0] - nx, pos[1] - nz);
      if (min > radius || after && Math.hypot(fx, fz) < after.d) continue;
      cells.push({ min, cx, cz, ids });
    }
    cells.sort((a, b) => a.min - b.min);
    for (const cell of cells) {
      // Everything in the cells still to come is at least this far away.
      if (best.length > limit && best[limit].d <= cell.min) return { rows: best.slice(0, limit), more: true };
      for (const id of cell.ids) if (!index.large.has(id)) consider(id, cell.cx, cell.cz);
    }
    return { rows: best.slice(0, limit), more: total > limit };
  }

  let builds = { second: 0, count: 0 };
  const cursor = (after) => {
    if (after === undefined || after === '' || after === null) return null;
    const match = typeof after === 'string' && /^([0-9.e+-]{1,32}):([a-z0-9_-]{1,128})$/.exec(after);
    if (!match || !(Number(match[1]) >= 0)) badInput('after', 'expected the after value of the previous page, or nothing for the first');
    return { d: Number(match[1]), id: match[2] };
  };

  function rowJson(site, thing, time) {
    const source = !thing.designHold && !thing.program &&
      (site.charging.has(thing.id) || thing.kind === 'placement' && model(thing.design_id).battery_Wh);
    if (source || thing.resume || thing.fabrication || thing.refining || site.feeds.has(thing.id)) {
      const { current, next, ...data } = record(thing, time).thing;
      return JSON.stringify(data);
    }
    // A row is true from its event until the next one. stateAt() does the rest.
    let json = rows.get(thing);
    if (!json) rows.set(thing, json = JSON.stringify(keepOut(thing, view(thing, last(thing.plan) ? thing.plan[0].t0 : time))));
    return site.lessor(thing.id) ? JSON.stringify(rental(site, thing, JSON.parse(json))) : json;
  }

  function snapshot(id, fresh = false, after = '', pos = [0, 0], radius = DEFAULT_RADIUS_M, kind) {
    const site = siteFor(id), time = now();
    // `kind: 'machine'` is the page a wide view of a base wants: the machines alone (a base has
    // twenty fixed things to every machine), out to as far as a stream may follow, and no ground,
    // which a viewer reads only where it looks closely. Such pages snap to a coarser grid.
    const wide = kind === 'machine';
    if (kind !== undefined && !wide) badInput('kind', 'expected machine, or nothing', { allowed: 'machine' });
    needPoint(pos);
    needRange(radius, 'radius_m', 1, wide ? WIDE_RADIUS_M : 128);
    const from = cursor(after);
    // Views share pages: the centre snaps to a 16 m grid and the radius to 32, 64 or 128 m.
    const grid = wide && radius > 128 ? WIDE_GRID_M : PAGE_GRID_M;
    const centre = pos.map((v) => Math.round(v / grid) * grid || 0);
    const reach = radius <= 32 ? 32 : radius <= 64 ? 64 : radius <= 128 ? 128 : radius <= 256 ? 256 : radius <= 512 ? 512 : WIDE_RADIUS_M;
    const key = id + '|' + centre + '|' + reach + '|' + (after ?? '') + (wide ? '|m' : '');
    const cached = pages.get(key);
    if (!fresh && cached?.expires > time && cached.seq >= site.floor) return cached.body;
    // A page that is not in hand has to be built, and the server builds only so many a second.
    if (auto) {
      const second = Math.floor(time / 1000);
      if (second !== builds.second) builds = { second, count: 0 };
      if (++builds.count > SNAPSHOT_BUILDS) refuse(503, 'overloaded');
    }
    observedThrough = Math.max(observedThrough, time);
    const { rows: found, more } = nearest(site, centre, reach, time, MAX_PAGE, from, wide ? 'machine' : null);
    const list = [];
    let bytes = 0, lastRow = null;
    for (const item of found) {
      const row = rowJson(site, item.thing, time);
      bytes += Buffer.byteLength(row) + 1;
      if (bytes > MAX_SNAPSHOT_BYTES && list.length) break;
      list.push(row);
      lastRow = item;
    }
    const partial = more || list.length < found.length;
    const meta = JSON.stringify({ site: id, time, seq: site.seq, epoch, terrain: site.terrain,
      center: centre, radius_m: reach, summary: site.occupancy.summary(),
      after: partial && lastRow ? lastRow.d + ':' + lastRow.thing.id : null,
      land: wide ? [] : site.land.near(bounds(centre, centre, reach)).slice(0, 100).map(parcelView) });
    const body = meta.slice(0, -1) + (from || wide ? '' : ',"ground":' + tilesText(id, centre, 2, time, MAX_SNAPSHOT_GROUND_BYTES, reach)) +
      ',"things":[' + list.join(',') + ']}';
    if (pages.size >= 512) pages.clear();
    pages.set(key, { expires: time + PAGE_CACHE_MS, seq: site.seq, body });
    return body;
  }

  function changesText(id, since, box) {
    const site = siteFor(id), time = now();
    needSeq(since);
    const reset = since > site.seq || since < site.floor;
    const { rows: found, through } = reset ? { rows: [], through: site.seq } : eventsSince(site, since, MAX_EVENTS, box);
    const more = through < site.seq;
    return '{"seq":' + site.seq + ',"time":' + time + ',"epoch":' + JSON.stringify(epoch) + ',"reset":' + reset + ',"more":' + more +
      ',"through":' + through +
      ',"events":[' + found.map((e) => '{"seq":' + e.seq + ',"time":' + e.time + ',' + e.json.slice(1)).join(',') + ']}';
  }

  const region = (input) => {
    if (input === undefined || input === null) return undefined;
    const { pos, radius_m = DEFAULT_RADIUS_M } = input;
    needPoint(pos);
    needRange(radius_m, 'radius_m', 1, 2048);
    return bounds(pos, pos, radius_m);
  };
  // A stream costs its site every event in its region for as long as it is
  // open, so a public one is kept to what a camera at a base can see.
  const streamRegion = (input) => {
    if (input === undefined || input === null) refuse(400, 'region_required');
    if (input.radius_m > FOUNDER_STREAM.radius_m) needRange(input.radius_m, 'radius_m', 1, FOUNDER_STREAM.radius_m);
    return region(input);
  };

  function connect(req, res, id, since, options = {}) {
    siteFor(id);
    needSeq(since);
    if (options.epoch !== undefined && typeof options.epoch !== 'string') badInput('epoch', 'expected the epoch text from a snapshot');
    stream.connect(req, res, id, since, { box: streamRegion(options.region), epoch: options.epoch, read: options.read });
  }

  // `limits`: SCAN for a public read (the routes pass it), SCAN_ANY for the engine's own callers.
  function scan(id, pos, count = 9, spacing = 1, limits = SCAN_ANY, options = {}) {
    const site = siteFor(id);
    // Nodes of the lattice, at a bounded cost (world-scan.js). Nothing is caught up for a
    // read: the ground is the engine's as it stands, which the scheduler keeps up to date.
    needPoint(pos);
    const opts = options ?? {};
    if (opts.depth_m !== undefined && !(Number.isFinite(opts.depth_m) && opts.depth_m >= 0 && opts.depth_m <= 10)) {
      badInput('depth_m', 'expected a depth from 0 to 10 m');
    }
    if (opts.include_minerals !== undefined && typeof opts.include_minerals !== 'boolean') {
      badInput('include_minerals', 'expected true or false');
    }
    const grid = scanGrid(pos, count, spacing, limits);
    if (!grid) {
      const detail = { max_count: limits.max_count, max_sparse_count: limits.max_sparse_count, min_spacing_m: limits.min_spacing_m, max_spacing_m: limits.max_spacing_m };
      if (!(Number.isFinite(spacing) && spacing >= limits.min_spacing_m && spacing <= limits.max_spacing_m)) {
        badInput('spacing_m', `expected ${limits.min_spacing_m} to ${limits.max_spacing_m} m, a multiple of ${LATTICE_M}`, detail);
      }
      badInput('count', `expected a whole number of samples a side: 1 to ${limits.max_count} at ${LATTICE_M} m spacing, 1 to ${limits.max_sparse_count} wider`, detail);
    }
    const origin = [grid.gx0 * LATTICE_M, grid.gz0 * LATTICE_M], far = origin.map((v) => v + (count - 1) * grid.step * LATTICE_M);
    if (!point(origin) || !point(far)) needPoint(null);
    const time = now(), ground = site.stale ? site.ground : site.live;
    observedThrough = Math.max(observedThrough, time);
    site.scanner ??= makeScanner(site.provider, site.minerals);
    const extra = site.scanner.assay
      ? site.scanner.assay(grid, ground, { include_minerals: Boolean(opts.include_minerals), depth_m: opts.depth_m ?? 0 })
      : null;
    return { time, seq: site.seq, origin, count, spacing_m: grid.step * LATTICE_M,
      ground_time: site.stale || !Number.isFinite(site.at) ? null : Math.min(site.at, time),
      cells: site.scanner.cells(grid, ground), ...(extra && extra) };
  }

  function minerals(id, options = {}) {
    const site = siteFor(id);
    const opts = options ?? {};
    if (opts.pos !== undefined) needPoint(opts.pos);
    if (opts.radius_m !== undefined && !(Number.isFinite(opts.radius_m) && opts.radius_m >= 10 && opts.radius_m <= 50000)) {
      badInput('radius_m', 'expected 10 to 50000 m');
    }
    if (opts.bbox !== undefined) {
      if (!(Array.isArray(opts.bbox) && opts.bbox.length === 4 &&
          opts.bbox.every(Number.isFinite) && opts.bbox[2] > opts.bbox[0] && opts.bbox[3] > opts.bbox[1] &&
          (opts.bbox[2] - opts.bbox[0] >= 1 || opts.bbox[3] - opts.bbox[1] >= 1))) {
        badInput('bbox', 'expected [x0, z0, x1, z1] with x1 > x0, z1 > z0 and span >= 1 m');
      }
      needPoint([opts.bbox[0], opts.bbox[1]]);
      needPoint([opts.bbox[2], opts.bbox[3]]);
    }
    if (opts.step_m !== undefined && !(Number.isFinite(opts.step_m) && opts.step_m >= 5 && opts.step_m <= 5000)) {
      badInput('step_m', 'expected 5 to 5000 m');
    }
    if (opts.depth_m !== undefined && !(Number.isFinite(opts.depth_m) && opts.depth_m >= 0 && opts.depth_m <= 10)) {
      badInput('depth_m', 'expected 0 to 10 m');
    }
    if (opts.mineral !== undefined && !isMineralKey(opts.mineral)) {
      badInput('mineral', 'expected one of ' + MINERAL_KEYS.join(', '), { allowed: MINERAL_KEYS });
    }
    return {
      time: now(),
      site: id,
      minerals: MINERALS,
      zones: site.minerals.zones(),
      grid: site.minerals.regionalGrid({
        ...(opts.pos && { pos: opts.pos }),
        ...(opts.radius_m !== undefined && { radius_m: opts.radius_m }),
        ...(opts.bbox && { bbox: opts.bbox }),
        ...(opts.step_m !== undefined && { step_m: opts.step_m }),
        depth_m: opts.depth_m ?? 0.5,
        ...(opts.mineral && { mineral: opts.mineral }),
      }),
    };
  }

  // `rows: 'compact'` leaves out what a reader of many rows rarely needs and pays for
  // twice: the packed plan, the current and next segments, and the row's copy of the
  // state (the state stays beside it). machine_get has the whole row.
  const rowsOption = (rows) => rows === undefined || rows === 'full' || rows === 'compact' ? rows ?? 'full'
    : badInput('rows', 'expected compact or full', { allowed: 'compact, full' });
  const compactThing = ({ plan, current, next, state, ...thing }) => thing;

  function near(id, pos, radius = 32, options) {
    const rows = options?.rows;
    const site = siteFor(id);
    needPoint(pos);
    needRange(radius, 'radius_m', 0, 128);
    const compact = rowsOption(rows) === 'compact';
    const time = now();
    observedThrough = Math.max(observedThrough, time);
    const { rows: found, more } = nearest(site, pos, radius, time, MAX_PAGE, null);
    return { time, seq: site.seq, things: found.map(({ thing, d }) => {
      const data = record(thing, time);
      return { thing: compact ? compactThing(data.thing) : data.thing, state: data.state, distance_m: d };
    }), more, ...(compact && { rows: 'compact' }) };
  }

  // A row of the owner's list is read as the owner, so it shows what only they may see of a
  // delivery under way; the program itself stays with machine_get, as it always was.
  const listed = ({ program, ...row }) => row;
  function list(owner, after = '') {
    mayOrder(owner);
    if (after !== '' && !thingId(after)) badInput('after', 'expected the after value of the previous page, or nothing for the first');
    const time = now(), ids = db.ownerMachines(owner.id, after, MAX_PAGE + 1);
    observedThrough = Math.max(observedThrough, time);
    return { time, machines: ids.slice(0, MAX_PAGE).map(({ id }) => listed(record(things.get(id), time, owner))),
      after: ids.length > MAX_PAGE ? ids[MAX_PAGE - 1].id : null };
  }

  function command(owner, id, action) {
    if (!(validAction(action, true) || validBuild(action) || validRefine(action) || validEscapeDig(action)) ||
        ['wait', 'load'].includes(action.kind) || action.on_full !== undefined) throw refusal(400, 'bad_input', commandProblem(action));
    return changeProgram(owner, id, action.kind === 'deploy' ? null : [action], action.kind === 'deploy', true);
  }

  function program(owner, id, steps) {
    const error = validateWorldProgram(steps);
    if (error) throw refusal(400, error, worldProgramProblem(steps, error));
    return changeProgram(owner, id, steps);
  }

  // The lead's door to FOUNDER's machines (the admin routes). The layout seeds
  // a machine's program; what is set here replaces it until the layout's own
  // program for that machine changes.
  const founderOwner = { id: founder, name: 'FOUNDER' };
  const founderMachine = (id) => {
    if (lookup(id).owner.id !== founder) refuse(403, 'not_owner');
    return id;
  };
  const admin = {
    machines(siteId, after = '') {
      if (after !== '' && !thingId(after)) badInput('after', 'expected the after value of the previous page, or nothing for the first');
      const time = now(), found = [];
      for (const site of siteId === undefined ? sites.values() : [siteFor(siteId)]) {
        for (const thing of site.things.values()) {
          if ((thing.kind === 'machine' || thing.fabricator_W || thing.refinery_W) && thing.owner.id === founder && thing.id > after) found.push(thing);
        }
      }
      found.sort((a, b) => compareIds(a.id, b.id));
      return { time, mode, machines: found.slice(0, MAX_PAGE).map((thing) => record(thing, time, founderOwner)),
        after: found.length > MAX_PAGE ? found[MAX_PAGE - 1].id : null };
    },
    program: (id, steps) => program(founderOwner, founderMachine(id), steps),
    stop: (id) => changeProgram(founderOwner, founderMachine(id), null),
    command: (id, action) => command(founderOwner, founderMachine(id), action),
    status() {
      const time = now(), out = { time, mode, epoch, turn: { ...turnStats }, checkpoints: store.checkpoints?.() ?? null, sites: {} };
      for (const site of sites.values()) {
        const states = {};
        for (const thing of site.things.values()) {
          if (thing.kind !== 'machine') continue;
          const row = view(thing, time), key = row.status + (row.reason ? ':' + row.reason : '');
          states[key] = (states[key] ?? 0) + 1;
        }
        out.sites[site.id] = { seq: site.seq, floor: site.floor, machines: states, followers: stream.followers(site.id),
          tiles: site.ground.tileRefs().length, bites_logged: site.logged.size, retained_events: site.log.seq.length - site.log.head };
      }
      return out;
    },
  };

  if (seeds || deferBoot || books.size) pendingSeeds = { id: '', due: deferBoot ? boot : now(), phase: 1, iterator: seedChanges(seeds) };
  if (auto) {
    heartbeat = setInterval(() => {
      try { store.stageTransaction(() => db.runtime(now(), lastClock)); }
      catch (error) { if (error.status !== 503) console.error('world heartbeat:', error); }
    }, 2000);
    heartbeat.unref();
  }
  function cachedChunkExport(site, c) {
    const hit = site.voxelCache.get(c.key);
    if (hit && hit.rev === c.rev) return { cx: c.cx, cy: c.cy, cz: c.cz, rev: c.rev, b64: hit.b64 };
    const b64 = rleToBase64(encodeChunkRLE(c));
    site.voxelCache.set(c.key, { rev: c.rev, b64 });
    return { cx: c.cx, cy: c.cy, cz: c.cz, rev: c.rev, b64 };
  }

  // The voxel chunks round a point: every 4 m SDF chunk that differs from the
  // virgin ground, as v2 RLE bytes in base64 (shared/voxels.js), by (cx, cy, cz).
  function voxelsText(id, pos, radius = 256) {
    const site = siteFor(id);
    needPoint(pos);
    if (!(Number.isFinite(radius) && radius > 0 && radius <= VOXEL_LIMITS.radius_m)) {
      badInput('radius_m', `expected a number above 0 and up to ${VOXEL_LIMITS.radius_m} m`, { max: VOXEL_LIMITS.radius_m });
    }
    const [x, z] = pos;
    let list = site.voxels.chunksInBox(x - radius, z - radius, x + radius, z + radius);
    let truncated = false;
    if (list.length > VOXEL_LIMITS.max_chunks_read) {
      truncated = true;
      const chunkM = CHUNK_SIZE * VOXEL_M;
      list.sort((a, b) => {
        const da = Math.hypot((a.cx + 0.5) * chunkM - x, (a.cz + 0.5) * chunkM - z);
        const db = Math.hypot((b.cx + 0.5) * chunkM - x, (b.cz + 0.5) * chunkM - z);
        return da - db || a.cx - b.cx || a.cy - b.cy || a.cz - b.cz;
      });
      list = list.slice(0, VOXEL_LIMITS.max_chunks_read);
    }
    list.sort((a, b) => a.cx - b.cx || a.cy - b.cy || a.cz - b.cz);
    const chunks = list.map((c) => cachedChunkExport(site, c));
    return JSON.stringify({ time: now(), seq: site.seq, terrain: { name: site.terrain.name, version: site.terrain.version },
      center: [x, z], radius_m: radius, ...(truncated && { truncated: true }), chunks });
  }

  // A dig or a placement in 3D, by a shape (shared/voxels.js). Allowed on the
  // caller's own land, or anywhere on a test server (ADF_DEV_PLACE).
  function editVoxels(caller, id, body) {
    if (!caller) refuse(401, 'auth_required');
    mayOrder(caller);
    const site = siteFor(id);
    const op = body?.op;
    if (op !== 'dig' && op !== 'place') badInput('op', 'expected dig or place');
    const { spec, box } = voxelSpec(body.spec, op);
    // Reject oversized volumes up front before visiting voxels or snapshotting chunks.
    const estLimit = spec.shape === 'box' || spec.shape === 'voxels' ? VOXEL_LIMITS.voxels : VOXEL_LIMITS.voxels * 2;
    const estVoxels = estimateShapeVoxels(spec);
    if (estVoxels > estLimit) {
      badInput('spec', `shape spans ~${estVoxels} voxels; at most ${VOXEL_LIMITS.voxels} a call`, { max: VOXEL_LIMITS.voxels });
    }
    // Bound vertical edits to a realistic band around the virgin surface so callers
    // cannot allocate arbitrary chunks kilometres above or below Mars.
    const surfaceY = site.voxels.virginHeightAt((box[0] + box[3]) * 0.5, (box[2] + box[5]) * 0.5);
    if (box[1] < surfaceY - VOXEL_LIMITS.min_below_m || box[4] > surfaceY + VOXEL_LIMITS.max_above_m) {
      badInput('spec', `vertical bounds must stay within ${VOXEL_LIMITS.min_below_m} m below to ${VOXEL_LIMITS.max_above_m} m above the surface`);
    }
    if (!devPlacement) {
      const rect = [box[0], box[2], box[3], box[5]];
      const own = site.land.mayWork(caller.id, rect);
      if (!own || caller.id !== founder && site.land.closedIn(caller.id, rect).length) refuse(403, 'forbidden');
    }
    const time = now();
    writable(time, null, null, site.id);
    return transact(() => {
      const seq = db.peekSeq();
      guardVoxels(site, [box[0], box[2], box[3], box[5]]);
      // Soil that slumps after the cut stays on ground the caller may work, as the cut does.
      const result = op === 'dig'
        ? site.voxels.digRegion(spec, devPlacement ? {} : { mayChange: mayChangeFor(site, caller.id) })
        : site.voxels.placeRegion(spec);
      const count = op === 'dig' ? result.removedCount : result.placedCount;
      if (count > VOXEL_LIMITS.voxels) badInput('spec', `changes ${count} voxels; at most ${VOXEL_LIMITS.voxels} a call`, { max: VOXEL_LIMITS.voxels });
      if (result.touchedChunks.length > VOXEL_LIMITS.max_chunks_edit) {
        badInput('spec', `touches ${result.touchedChunks.length} chunks; at most ${VOXEL_LIMITS.max_chunks_edit} a call`, { max: VOXEL_LIMITS.max_chunks_edit });
      }
      if (!devPlacement && site.voxels.stats().chunks > VOXEL_LIMITS.max_site_chunks) {
        refuse(429, 'rate_limit');
      }
      let chunks = [], at = site.seq;
      if (result.touchedChunks.length) {
        const { rows, deltas } = voxelRows(site, result.touchedChunks, seq);
        const b = result.bounds;
        at = publish(site, time, { v: 2, things: [], box: [b[0], b[2], b[3], b[5]], voxels: deltas }, '__voxels__');
        db.writeVoxels(site.id, rows);
        chunks = deltas;
      }
      return { ok: true, seq: at, time, op, ...(op === 'dig' ? { removedCount: count } : { placedCount: count }),
        volume_m3: result.volume_m3, ...(op === 'dig' && { materials: result.materials, slumped_m3: result.slumped_m3 ?? 0 }),
        bounds: result.bounds, chunks };
    });
  }

  // ---- The v3 seam (world.v3) ------------------------------------------------
  // Bubbles (MuJoCo), thermal and flights write through these. Every write is
  // checked as a command would be, and lands in one transaction or not at all.
  const isMap = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const v3Point = (pos) => Array.isArray(pos) && pos.length >= 2 && Number.isFinite(pos[0]) && Number.isFinite(pos[1]);
  const v3Heading = (heading, fallback) => Number.isFinite(heading)
    ? Math.round((((heading % 360) + 540) % 360 - 180) * 100) / 100 || 0 : fallback;
  // A missing or null payload leaves the stored one as it is: only an object changes it.
  const v3Payload = (prev, payload) => payload === undefined || payload === null ? prev
    : isMap(payload) ? { ...(isMap(prev) ? prev : {}), ...payload } : payload;
  // Rented out (the lessor still has a claim) or promised on the market or as a gift.
  function isEncumbered(thingId, time = now()) {
    const thing = lookup(thingId);
    if (siteFor(thing.site).lessor(thing.id)) return { encumbered: true, reason: 'rented' };
    if (promised(thing.id, time)) return { encumbered: true, reason: 'promised' };
    return { encumbered: false, reason: null };
  }

  // A draw, checked before anything is written. Its time is clamped to now and
  // never runs back before what the thing has already settled.
  function v3Draw(input, currentNow) {
    const { thingId, kind = 'actuate', mJ = 0, ms = 0, tStartMs, tEndMs, pos, heading, payload, allowInFlightBeforeMs } = input ?? {};
    if (kind !== 'actuate' && kind !== 'heat') badInput('kind', 'expected actuate or heat');
    if (!Number.isSafeInteger(mJ) || mJ < 0) badInput('mJ', 'expected non-negative integer millijoules');
    if (!Number.isSafeInteger(ms) || ms < 0) badInput('ms', 'expected non-negative integer milliseconds');
    const original = lookup(thingId);
    const hasPos = v3Point(pos);
    // Only a machine's battery pays for work or heat: a bank placement's energy is the power roster's.
    if (original.kind !== 'machine' && (mJ > 0 || hasPos)) refuse(409, 'not_machine');
    if (original.booksHold || original.designHold) refuse(409, 'held');
    const asked = Number.isSafeInteger(tEndMs) ? Math.min(tEndMs, currentNow) : currentNow;
    const t = Math.max(asked, Math.min(original.powerTime ?? -Infinity, currentNow));
    const t0 = Number.isSafeInteger(tStartMs) && tStartMs <= t ? tStartMs : t;
    // A flyer's last bubble checkpoint may end at or before its launch.
    const allowInFlight = Number.isSafeInteger(allowInFlightBeforeMs) && t <= allowInFlightBeforeMs;
    writable(t, original, null, { allowInFlight });
    return { thingId: original.id, kind, mJ, ms, t, t0, pos: hasPos ? [roundMm(pos[0]), roundMm(pos[1])] : null,
      heading, payload, siteId: original.site };
  }

  // Voxel edits, all checked before any chunk changes: shape, size, height band
  // and the actor's right to work the whole footprint.
  function v3Voxels(voxelEdits, actorOf) {
    if (voxelEdits == null) return [];
    if (!Array.isArray(voxelEdits)) badInput('voxelEdits', 'expected a list of { op, spec }');
    const out = [];
    for (const [i, edit] of voxelEdits.entries()) {
      if (!isMap(edit) || (edit.op !== 'dig' && edit.op !== 'place')) badInput(`voxelEdits[${i}].op`, 'expected dig or place');
      const actor = actorOf(edit);
      if (actor.kind !== 'machine') refuse(409, 'not_machine');
      if (actor.booksHold || actor.designHold) refuse(409, 'held');
      if (actor.inFlight) refuse(409, 'in_flight');
      const site = siteFor(actor.site);
      const { spec, box } = voxelSpec(edit.spec, edit.op);
      const estLimit = spec.shape === 'box' || spec.shape === 'voxels' ? VOXEL_LIMITS.voxels : VOXEL_LIMITS.voxels * 2;
      const estVoxels = estimateShapeVoxels(spec);
      if (estVoxels > estLimit) {
        badInput(`voxelEdits[${i}].spec`, `shape spans ~${estVoxels} voxels; at most ${VOXEL_LIMITS.voxels} a call`, { max: VOXEL_LIMITS.voxels });
      }
      const surfaceY = site.voxels.virginHeightAt((box[0] + box[3]) * 0.5, (box[2] + box[5]) * 0.5);
      if (box[1] < surfaceY - VOXEL_LIMITS.min_below_m || box[4] > surfaceY + VOXEL_LIMITS.max_above_m) {
        badInput(`voxelEdits[${i}].spec`, `vertical bounds must stay within ${VOXEL_LIMITS.min_below_m} m below to ${VOXEL_LIMITS.max_above_m} m above the surface`);
      }
      const rect = [box[0], box[2], box[3], box[5]], owner = actor.owner.id;
      if (!site.land.mayWork(owner, rect) || owner !== founder && site.land.closedIn(owner, rect).length) refuse(403, 'forbidden');
      out.push({ site, op: edit.op, spec, rect, owner, actorId: actor.id });
    }
    return out;
  }

  // Inside a transaction: snapshot every chunk the edits can reach (undone on
  // rollback), apply them, then save and publish the changed chunks per site as
  // editVoxels does. Also records removed world volume per digging actor so
  // v3Settle never credits soil without a matching world excavation.
  const V3_SOIL_DENSITY_KG_M3 = 1500;
  function v3ApplyVoxels(prepared, time, excavationOut = null) {
    if (!prepared.length) return [];
    for (const { site, rect } of prepared) guardVoxels(site, rect);
    const bySite = new Map();
    for (const { site, op, spec, owner, actorId } of prepared) {
      const result = op === 'dig' ? site.voxels.digRegion(spec, { mayChange: mayChangeFor(site, owner) }) : site.voxels.placeRegion(spec);
      if (op === 'dig' && excavationOut && actorId) {
        excavationOut.digActors.add(actorId);
        const vol = Number.isFinite(result.volume_m3) && result.volume_m3 > 0 ? result.volume_m3 : 0;
        excavationOut.removedVol.set(actorId, (excavationOut.removedVol.get(actorId) ?? 0) + vol);
      }
      const count = op === 'dig' ? result.removedCount : result.placedCount;
      if (count > VOXEL_LIMITS.voxels) badInput('voxelEdits', `changes ${count} voxels; at most ${VOXEL_LIMITS.voxels} a call`, { max: VOXEL_LIMITS.voxels });
      if (result.touchedChunks.length > VOXEL_LIMITS.max_chunks_edit) {
        badInput('voxelEdits', `touches ${result.touchedChunks.length} chunks; at most ${VOXEL_LIMITS.max_chunks_edit} a call`, { max: VOXEL_LIMITS.max_chunks_edit });
      }
      let entry = bySite.get(site);
      if (!entry) bySite.set(site, entry = { keys: new Set(), box: null });
      for (const key of result.touchedChunks) entry.keys.add(key);
      if (result.bounds) entry.box = join(entry.box, [result.bounds[0], result.bounds[2], result.bounds[3], result.bounds[5]]);
    }
    const applied = [];
    for (const [site, { keys, box }] of bySite) {
      if (!devPlacement && site.voxels.stats().chunks > VOXEL_LIMITS.max_site_chunks) refuse(429, 'rate_limit');
      if (!keys.size) continue;
      const { rows: voxelRowsOut, deltas } = voxelRows(site, [...keys], db.peekSeq());
      publish(site, time, { v: 2, things: [], ...(box && { box }), voxels: deltas }, '__voxels__');
      db.writeVoxels(site.id, voxelRowsOut);
      applied.push(...deltas.map((delta) => ({ site: site.id, ...delta })));
    }
    return applied;
  }

  // Inside a transaction: close the thing's plan at the draw's time, take the
  // energy from its battery, meter it, and write the new pose and payload.
  function v3Settle(draw, excavation = null) {
    const original = lookup(draw.thingId), site = siteFor(original.site);
    if (original.site !== draw.siteId) refuse(409, 'wrong_site');
    const { kind, mJ, ms, t, t0, pos, heading } = draw;
    let { payload } = draw;
    const cutoff = Math.min(t, cutoffOf(original));
    settleNow(site, original, cutoff);
    const settled = finish(site, original, cutoff);
    const end = settled.thing.state;
    const held_mJ = millijoules(end.battery_Wh ?? 0);
    const spent_mJ = Math.min(held_mJ, mJ);
    const battery_mJ = Math.max(0, held_mJ - spent_mJ);
    const nextPos = pos ?? end.pos;
    if (pos) {
      const r = radiusOf(original, model(original.design_id));
      if (!site.land.mayEnter(original.owner.id, nextPos[0], nextPos[1], r) || blockedRoute(site, original, r, nextPos, nextPos, false)) {
        refuse(409, 'blocked');
      }
    }
    if (payload && typeof payload === 'object' && !Array.isArray(payload)
      && Number.isFinite(payload.soil_kg) && (excavation?.strict || excavation?.digActors?.has(draw.thingId))) {
      const prevKg = Number.isFinite(end.v3_payload?.soil_kg) ? end.v3_payload.soil_kg : 0;
      if (payload.soil_kg > prevKg) {
        const removedVol = excavation.removedVol.get(draw.thingId) ?? 0;
        const maxKg = Math.round((prevKg + Math.floor(removedVol * V3_SOIL_DENSITY_KG_M3 * 1e4) / 1e4) * 1e4) / 1e4;
        if (payload.soil_kg > maxKg) payload = { ...payload, soil_kg: maxKg };
      }
    }
    const nextState = {
      ...end,
      pos: nextPos,
      heading: v3Heading(heading, end.heading),
      battery_Wh: battery_mJ / MJ_PER_WH,
      ...(payload !== undefined && { v3_payload: v3Payload(end.v3_payload, payload) }),
    };
    const updated = {
      ...settled.thing,
      // finish() leaves a thing due to plan again: only one with a program has anything to plan.
      ...(!settled.thing.program && { due: null, wait: null }),
      state: nextState,
      // Work goes into the load the machine carries; survival heat does not.
      ...(original.kind === 'machine' && { pending_mJ: (settled.thing.pending_mJ ?? 0) + (kind === 'actuate' ? spent_mJ : 0) }),
    };
    // A machine in the middle of its physical step stays held there, now at the bubble's pose:
    // planned again every checkpoint, it would be billed for planning it never needed.
    if (settled.thing.program) Object.assign(updated, physicsHold(updated, original, t));
    const rows = [...settled.meterRows];
    if ((spent_mJ > 0 || ms > 0) && t >= site.meterStart) {
      const from = Math.max(t0, site.meterStart);
      const spans = t > from ? [...solSpans(site, from, t)] : [];
      if (spans.length > 1) {
        const totalDur = spans.reduce((sum, [a, b]) => sum + (b - a), 0) || 1;
        let rem_mJ = spent_mJ, rem_ms = ms;
        spans.forEach(([a, b, { sol }], idx) => {
          const lastSpan = idx === spans.length - 1;
          const part_mJ = lastSpan ? rem_mJ : Math.floor(spent_mJ * ((b - a) / totalDur));
          const part_ms = lastSpan ? rem_ms : Math.floor(ms * ((b - a) / totalDur));
          rem_mJ -= part_mJ;
          rem_ms -= part_ms;
          if (part_mJ || part_ms) rows.push({ site: site.id, owner_id: original.owner.id, thing_id: original.id, sol, kind, mJ: part_mJ, ms: part_ms });
        });
      } else {
        rows.push({ site: site.id, owner_id: original.owner.id, thing_id: original.id, sol: marsTime(t).sol, kind, mJ: spent_mJ, ms });
      }
    }
    write(site, t, updated, {
      ...settled,
      meterRows: rows,
      energy: { ...settled.energy, owner_id: original.owner.id, thing_id: original.id, spent_J: (settled.energy?.spent_J ?? 0) + spent_mJ / 1000 },
      cut: cutoff,
    });
    return { thingId: original.id, thing: updated, spent_mJ, battery_mJ };
  }

  // The hold of a machine whose physical step is still running, from `t` at its new state;
  // nothing when it was not held for one or the hold has run out (it then plans again).
  function physicsHold(thing, original, t) {
    const wait = original.wait;
    if (!original.physics || wait?.reason !== 'physics' || original.terminal || !(wait.until > t) ||
        last(original.plan)?.kind !== 'waiting') return {};
    return { plan: [idling(thing, segment('waiting', t, wait.until - t, thing.state, thing.state, { reason: 'physics' }))],
      wait, due: wait.until, physics: original.physics };
  }

  // The machine's physical step, checked before the bubble's answer is written to it.
  function physicsSubject(machineId, key, t) {
    const original = lookup(machineId);
    if (!original.physics || !original.program) refuse(409, 'no_physics_step');
    if (key !== undefined && key !== null && key !== original.physics.key) refuse(409, 'stale_step');
    if (original.booksHold || original.designHold) refuse(409, 'held');
    writable(t, original, original.program);
    return original;
  }

  // Close the machine's hold at `t` with the bubble's last pose, ready for `next(row)` to
  // decide what the program does now. One transaction; the next step is planned after it.
  function endPhysicsStep(original, t, { pos, heading, payload } = {}, next) {
    const site = siteFor(original.site), cutoff = Math.min(t, cutoffOf(original));
    settleNow(site, original, cutoff);
    const hasPos = v3Point(pos);
    if (hasPos) {
      const r = radiusOf(original, model(original.design_id));
      const at = [roundMm(pos[0]), roundMm(pos[1])];
      if (!site.land.mayEnter(original.owner.id, at[0], at[1], r) || blockedRoute(site, original, r, at, at, false)) refuse(409, 'blocked');
    }
    const changed = transact(() => {
      const settled = finish(site, original, cutoff);
      const end = settled.thing.state;
      const state = {
        ...end,
        ...(hasPos && { pos: [roundMm(pos[0]), roundMm(pos[1])] }),
        heading: v3Heading(heading, end.heading),
        ...(payload !== undefined && payload !== null && { v3_payload: v3Payload(end.v3_payload, payload) }),
      };
      const base = { ...settled.thing, state, physics: undefined, wait: null, plan: null, due: t };
      const row = next(base);
      drafts.delete(original.id);
      write(site, t, row, { ...settled, others: [...settled.others, ...unlink(site, original, cutoff)], cut: cutoff });
      wakeWaiter(site, original.lease ?? original.wait?.box, t, original.id);
      return row;
    });
    schedule();
    return record(changed, t, original.owner);
  }

  // A thing whose plan has ended can be patched once the plan is closed; one
  // still working (a plan, a link, a build or a refine) is busy.
  function v3Idle(thing, t) {
    if (thing.inFlight) refuse(409, 'in_flight');
    if (thing.booksHold || thing.designHold) refuse(409, 'held');
    if (thing.refining || thing.fabrication || thing.link || (thing.plan ?? []).some((s) => s.t1 > t)) refuse(409, 'busy');
  }

  schedule();
  return {
    enabled: true, mode, epoch, rateScale, land, limits: { budget, land: landConfig }, founder: { id: founder, name: 'FOUNDER' },
    runTurn, wake: schedule, add, landShips, moveLanding, setOwner, setParcelOwner, chargePlanning, checkMarketWrite, atomic, closeEnergyOrder, closeSoilOrder, gridEnergyReserved,
    gridEndpoint, gridHasGeneration, gridPowerIds, socketIds, recheckSocket, settleGridPowerSource, settleGridPower, gridElapsed, gridTransfer, snapshot, tiles, tilesText, connect, scan, minerals, near, list, devPlacement, time: now, changesText, region,
    /**
     * An owner's banks at a site, read-only: from the power roster, and the banks held
     * for an invalid design or a books error (frozen, their energy still the owner's).
     * Each { id, name, pos, stored_J, capacity_J, frozen? }, by id.
     */
    banks(id, ownerId, time = now()) {
      const site = siteFor(id), roster = site.power.get(ownerId), out = [];
      for (const key of roster?.bankIds ?? []) {
        const thing = site.things.get(key);
        if (!thing) continue;
        out.push({ id: key, name: thing.name, pos: thing.state.pos, stored_J: millijoules(energyAt(site, thing, time)) / 1000,
          capacity_J: roster.banks.get(key) / 1000 });
      }
      for (const thing of site.frozenBanks.values()) {
        if (thing.owner.id !== ownerId) continue;
        const { current, prior } = designModels(thing.design_id);
        out.push({ id: thing.id, name: thing.name, pos: thing.state.pos, stored_J: millijoules(thing.state.battery_Wh) / 1000,
          capacity_J: millijoules((current ?? prior)?.battery_Wh ?? 0) / 1000, frozen: true });
      }
      return out.sort((a, b) => compareIds(a.id, b.id));
    },
    bankEnergy(id, time = now(), only) {
      const site = siteFor(id), energy = new Map();
      const roster = only === undefined ? site.power : [[only, site.power.get(only) ?? {}]];
      for (const [owner, { bankIds = [] }] of roster) {
        if (bankIds.length) energy.set(owner, bankIds.reduce((sum, key) =>
          sum + millijoules(energyAt(site, site.things.get(key), time)), 0) / 1000);
      }
      // The energy still belongs to this owner. A held bank is off the power
      // roster, so none of this stock can be drawn until the design recovers.
      for (const thing of site.frozenBanks.values()) {
        const owner = thing.owner.id;
        if (only !== undefined && only !== owner) continue;
        energy.set(owner, (Math.round((energy.get(owner) ?? 0) * 1000) + millijoules(thing.state.battery_Wh)) / 1000);
      }
      if (quoting?.site === id && quoting.source && (only === undefined || only === quoting.source.owner.id)) {
        const owner = quoting.source.owner.id;
        energy.set(owner, (Math.round((energy.get(owner) ?? 0) * 1000) +
          chargeReading(quoting.leg, time).discharged) / 1000);
      }
      return energy;
    },
    /** Where a thing was made and the energy it came with there, or null for a thing the world no longer has. */
    thingBirth(id) {
      const thing = things.get(id);
      return thing ? { site: thing.born_site ?? thing.site, mJ: thing.born_mJ ?? 0 } : null;
    },
    /** Every thing's battery at a site at `time`, settled as a read would show it: Map(id -> mJ). */
    batteryLevels(id, time = now()) {
      const site = siteFor(id), levels = new Map();
      for (const thing of site.things.values()) levels.set(thing.id, millijoules(record(thing, time).state.battery_Wh ?? 0));
      for (const thing of site.frozenBanks.values()) if (!levels.has(thing.id)) levels.set(thing.id, millijoules(thing.state.battery_Wh ?? 0));
      return levels;
    },
    energyNow(id, time = now()) {
      const site = siteFor(id), rows = [];
      for (const source of powerSources(site)) sourceMeter(site, source, time, rows);
      for (const thing of site.things.values()) {
        const cut = Math.min(time, cutoffOf(thing));
        machineMeter(site, thing, cut, rows);
        buildMeter(site, thing, cut, rows);
        refineMeter(site, thing, cut, rows);
      }
      return rows;
    },
    /** The tiles route: a patch by `size`, or a region by `radius_m`, in pages. */
    tilePage: (id, pos, size, radius, after) => radius === undefined ? tilesText(id, pos, size, now(), TILE_PAGE_BYTES, undefined, after)
      : tilesText(id, pos, 2, now(), TILE_PAGE_BYTES, radius, after),
    changes(id, since, where, options) {
      const compact = rowsOption(options?.rows) === 'compact', page = JSON.parse(changesText(id, since, region(where)));
      if (!compact) return page;
      // A change's rows without their packed plans: what changed, not how it will move.
      for (const event of page.events) if (event.things) event.things = event.things.map(({ plan, ...thing }) => thing);
      return { ...page, rows: 'compact' };
    },
    admin,
    followers: (id) => stream.followers(id),
    marketThing: (id, time = now()) => record(lookup(id), time),
    booksErrors(site) {
      return [...books.values()].filter((thing) => thing.site === site).map(({ id, booksHold }) =>
        ({ site, thing_id: id, time: booksHold.at, settlement: booksHold.root }));
    },
    heldBankDebits(siteId) {
      const debits = new Map();
      for (const { site, owner, booksHold } of books.values()) {
        if (site !== siteId || !booksHold.bankDelta_mJ) continue;
        const { bankDelta_mJ: delta, original, returnedTo } = booksHold;
        const net = new Map([[owner.id, delta]]);
        if (returnedTo) {
          // A rental return offset the opening stock with title. Recovery
          // corrects that offset as well as changing the current bank level.
          net.set(original.owner.id, (net.get(original.owner.id) ?? 0) + delta);
          net.set(returnedTo, (net.get(returnedTo) ?? 0) - delta);
        }
        for (const [id, mJ] of net) if (mJ < 0) debits.set(id, (debits.get(id) ?? 0) - mJ);
      }
      return debits;
    },
    deadlineFailures: () => [...deferred.values()],
    powerLegs(siteId, _time, owner) {
      const site = siteFor(siteId), legs = [];
      for (const [source, periods] of site.chargeRates) {
        if (owner !== undefined && site.things.get(source)?.owner.id !== owner) continue;
        for (const [thing_id, { segment, cutoff }] of periods) {
          if (segment === quoting?.leg) continue;
          if ((segment.kind === 'charge' || segment.kind === 'build' || segment.kind === 'refine' || segment.power.tag?.kind === 'energy') &&
            cutoff > segment.t0) legs.push({ ...segment, cutoff, thing_id });
        }
      }
      // Frozen legs can no longer move power, but their pending payments still reserve funds.
      if (books.size) for (const held of books.values()) {
        if (held.site !== siteId) continue;
        const { original, at } = held.booksHold, segment = last(original.plan);
        if (segment?.power?.tag == null || owner !== undefined && site.things.get(segment.power.source)?.owner.id !== owner) continue;
        legs.push({ ...segment, cutoff: Math.min(at, segment.t1, cutoffOf(original)), thing_id: held.id });
      }
      return legs;
    },
    get(id, owner) {
      const time = now();
      observedThrough = Math.max(observedThrough, time);
      return record(lookup(id), time, owner);
    },
    voxelsText, editVoxels,
    command, program, manualDrive, stop: (owner, id) => changeProgram(owner, id, null),
    place(owner, id, input) {
      mayOrder(owner);
      if (!devPlacement) refuse(404, 'not_found');
      const site = siteFor(id);
      // A test plot on its own, or a thing, or both.
      const granted = input?.plot ? land.grant(owner, id, input.plot) : null;
      if (input?.design_id === undefined && granted) return granted;
      const pos = input?.pos;
      if (!point(pos) || typeof input.design_id !== 'string' || !/^[a-f0-9]{12}$/.test(input.design_id)) {
        refuse(400, 'bad_input');
      }
      const design = store.ownedDesign(owner.id, input.design_id);
      if (!design) refuse(404, 'not_found');
      const { current: spec } = designModels(input.design_id);
      if (!spec) refuse(409, 'invalid_design');
      const made = { id: '', owner, kind: 'machine', deployed: true };
      if (blockedRoute(site, made, radiusOf(made, spec), pos, pos, false) || !site.land.mayEnter(owner.id, pos[0], pos[1])) refuse(409, 'blocked');
      const time = now(), thing = newThing({ id: 'dev-' + randomUUID(), site: id, owner,
        design_id: input.design_id, name: design.name, pos, battery_Wh: spec.battery_Wh, time });
      add([thing], time);
      return { ...record(thing, time, owner), ...(granted && { parcel: granted.parcel }) };
    },
    // Narrow lead-owned V3 seam (M5) so Orch 2 (MuJoCo bubbles), Orch 3 (thermal),
    // and Orch 4 (methalox flights) never need to edit server/world.js directly.
    v3: {
      siteIds: () => [...sites.keys()],
      /** Whether the thing is a machine built to an `adf/1` design, whose physical steps run in MuJoCo. */
      isAdf1Vehicle: (machineId) => adf1Vehicle(things.get(machineId)),
      /** The physical step a machine is held for, `{ key, pc, kind, legs, since }`, or null. */
      physicsStep(machineId) {
        const thing = things.get(machineId);
        return thing?.physics && thing.program ? { ...thing.physics, legs: thing.physics.legs.map((l) => ({ ...l, pos: [...l.pos] })) } : null;
      },
      /**
       * Take the MuJoCo side of `adf/1` programs: `handler(note)` hears, after each commit,
       * `{ type: 'start', machineId, siteId, key, action, mode, step, legs, targetPos }` when a
       * machine begins (or, its hold run out, still waits for) a physical step, and
       * `{ type: 'stop', machineId, siteId, key, action, reason }` when it no longer runs one
       * (done, failed, cancelled, replaced, or on to a step that is not physical). Machines
       * already waiting are told at once. Returns a function that removes the handler.
       */
      registerPhysicsDriver(handler) {
        if (typeof handler !== 'function') badInput('handler', 'expected a function');
        physicsDrivers.add(handler);
        const waiting = [];
        for (const thing of things.values()) {
          if (thing.physics && thing.program && thing.wait?.reason === 'physics') waiting.push(physicsStart(thing));
        }
        if (waiting.length) {
          queueMicrotask(() => {
            if (!physicsDrivers.has(handler)) return;
            for (const note of waiting) {
              try { handler(note); } catch (error) { console.error('world physics driver:', error); }
            }
          });
        }
        return () => physicsDrivers.delete(handler);
      },
      /**
       * The bubble reached the goal of the machine's physical step: the program moves on to its
       * next step, planned at once. `key` (from the start note) refuses an answer for a step the
       * machine has left. A pose given here is checked as a checkpoint's is.
       */
      completePhysicsStep(machineId, { key, pos, heading, payload } = {}) {
        const t = now(), original = physicsSubject(machineId, key, t);
        return endPhysicsStep(original, t, { pos, heading, payload }, (row) => {
          finishAction(row);
          return row;
        });
      },
      /**
       * The bubble found the machine cannot finish its physical step (`stalled`, `high_centered`,
       * `tipped`, `browned_out`). The step's `on` fallback for that reason runs if it has one;
       * otherwise the program stops with that reason, the machine where the physics left it.
       */
      failPhysicsStep(machineId, reason, detail = {}, { key } = {}) {
        // `blocked`, `no_entry`, `no_rights`: the bubble kept trying and the world kept refusing
        // the machine's pose (or its dig) there; these are ordinary stop reasons.
        const reasons = [...PHYSICAL_FAILURES, 'blocked', 'no_entry', 'no_rights'];
        if (!reasons.includes(reason)) badInput('reason', `expected one of ${reasons.join(', ')}`);
        const t = now(), original = physicsSubject(machineId, key, t);
        const { kind, legs } = original.physics;
        const why = { ...(isMap(detail) ? detail : {}), step: kind, target: last(legs).pos };
        return endPhysicsStep(original, t, {}, (row) => {
          const probe = { ...row, loops: { ...row.loops } };
          const ins = instruction(probe, model(row.design_id), t, new Map());
          if (ins.step && probe.pc === original.physics.pc && fallback(probe, ins.on, reason)) return probe;
          return { ...stopped(row, reason, { ...why, at: row.state.pos }), terminal_detail: undefined };
        });
      },
      /** Whether a deal holds the thing where it is: `{ encumbered, reason: 'rented' | 'promised' | null }`. */
      isEncumbered: (thingId) => isEncumbered(thingId),
      siteThings(siteId, time = now()) {
        const site = siteFor(siteId);
        const out = [];
        for (const thing of site.things.values()) {
          const rec = record(thing, time);
          out.push({
            thing,
            state: rec.state,
            spec: model(thing.design_id),
            siteId: site.id,
            battery_mJ: millijoules(rec.state.battery_Wh ?? 0),
          });
        }
        return out;
      },
      getMachineSnapshot(thingId, time = now()) {
        const thing = lookup(thingId);
        const rec = record(thing, time);
        return {
          thing,
          state: rec.state,
          spec: model(thing.design_id),
          siteId: thing.site,
          battery_mJ: millijoules(rec.state.battery_Wh ?? 0),
        };
      },
      /**
       * Atomically settle a V3 machine energy draw (`kind: 'actuate' | 'heat'`), optional
       * pose/payload update, and optional bubble-level `voxelEdits[]` in one transaction (H3).
       * Clamps the draw to `min(held_mJ, mJ)` and its time to `now()`, merges `v3_payload`,
       * and checks it as a command: machines only, not held, not in flight (unless the draw
       * ends by `allowInFlightBeforeMs`), land and blockers for a pose, work rights over each
       * edit's whole footprint. Voxel edits are published as a `voxels` event.
       */
      settleMachineDraw({ voxelEdits, ...input } = {}) {
        const draw = v3Draw(input, now());
        const prepared = v3Voxels(voxelEdits, () => lookup(draw.thingId));
        const changed = transact(() => {
          const excavation = { digActors: new Set(), removedVol: new Map() };
          const voxels = v3ApplyVoxels(prepared, draw.t, excavation);
          const settled = v3Settle(draw, excavation);
          return { thing: settled.thing, spent_mJ: settled.spent_mJ, battery_mJ: settled.battery_mJ, voxels };
        });
        schedule();
        return changed;
      },
      /**
       * Settle a whole bubble checkpoint: every machine's draw (`entries`, each as
       * settleMachineDraw takes it) and every voxel edit (`[{ op, spec, actorId }]`, worked
       * under the actor's land rights; the first entry's machine when no actor is named) in
       * ONE transaction. Any refusal rolls back every machine and every chunk.
       */
      settleBubbleCheckpoint({ entries = [], voxelEdits = [] } = {}) {
        if (!Array.isArray(entries)) badInput('entries', 'expected a list of machine draws');
        const currentNow = now(), seen = new Set();
        const draws = entries.map((entry) => {
          const draw = v3Draw(entry, currentNow);
          if (seen.has(draw.thingId)) badInput('entries', 'a machine may appear once per checkpoint');
          seen.add(draw.thingId);
          return draw;
        });
        const fallbackActor = draws[0]?.thingId;
        const prepared = v3Voxels(voxelEdits, (edit) => {
          const id = edit.actorId ?? fallbackActor;
          if (id === undefined) badInput('voxelEdits', 'expected an actorId');
          return lookup(id);
        });
        const voxelTime = draws.reduce((t, draw) => Math.max(t, draw.t), -Infinity);
        const committed = transact(() => {
          // The ground first: a machine refused after it puts every chunk back too.
          const excavation = { digActors: new Set(), removedVol: new Map(), strict: true };
          const voxels = v3ApplyVoxels(prepared, Number.isFinite(voxelTime) ? voxelTime : currentNow, excavation);
          const results = draws.map((draw) => v3Settle(draw, excavation));
          return { results, voxels };
        });
        schedule();
        return committed;
      },
      /**
       * The site's ground around (cx, cz) as a bubble should collide with it
       * (shared/terrain/patch.js extractPhysicsTerrainPatch): surface heights (edits and digs
       * included) on the 0.25 m lattice over +-`halfExtentM`, row by row (z outer, x inner),
       * 129 x 129 for the default 16 m and at most 257 x 257; `rocks`, the site's stones down to
       * 0.10 m as solid bodies; `sdf_meshes` and `sdf_masked_columns`, the smooth surface of the
       * edited 4 m columns, which own collision there; `voxel_boxes` (empty, kept for old
       * workers); and `edited_chunks`, where edits are. `grid`, if given, sets the step instead
       * (2 * halfExtentM / (grid - 1)). The centre is put on the step's lattice: `origin`.
       */
      getTerrainPatch(siteId, cx, cz, halfExtentM = 16, grid) {
        const site = siteFor(siteId);
        if (!Number.isFinite(cx) || !Number.isFinite(cz)) badInput('pos', 'expected finite metres');
        const half = Math.min(256, Math.max(0.5, Number.isFinite(halfExtentM) ? halfExtentM : 16));
        const stepM = Number.isSafeInteger(grid) && grid >= 2 ? (2 * half) / (Math.min(MAX_PATCH_GRID, grid) - 1) : VOXEL_M;
        const heightAt = typeof site.ground?.heightAt === 'function' ? (x, z) => site.ground.heightAt(x, z) : site.provider.heightAt;
        return extractPhysicsTerrainPatch({
          siteId: site.id, heightAt, virginHeightAt: site.provider.heightAt, stones: site.stones, voxels: site.voxels,
          cx, cz, halfExtentM: half, stepM,
        });
      },
      /**
       * Validate whether `ownerId` may land a flyer at `pos` on `siteId` without colliding
       * with forbidden land or static blockers (M9).
       */
      checkLandingSpot(siteId, ownerId, pos, thingId = null) {
        const site = siteFor(siteId);
        if (!Array.isArray(pos) || pos.length < 2 || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) {
          return { ok: false, reason: 'bad_pos' };
        }
        let r = 0;
        let orig = null;
        if (thingId) {
          try {
            orig = lookup(thingId);
            r = radiusOf(orig, model(orig.design_id));
          } catch { orig = null; }
        }
        if (ownerId && !site.land.mayEnter(ownerId, pos[0], pos[1], r)) {
          return { ok: false, reason: 'land_forbidden' };
        }
        if (orig && blockedRoute(site, orig, r, pos, pos, false)) {
          return { ok: false, reason: 'blocked' };
        }
        return { ok: true, reason: null };
      },
      /**
       * Atomically commit stock/ore/stock_mJ/v3_payload updates across one or two co-located
       * things in a SINGLE transaction (M9). Both must be writable, on the ground, not held and
       * not busy; a plan that has already ended is closed first so the next plan starts from
       * the patched state.
       */
      transferStock({ fromId, toId = null, fromPatch = null, toPatch = null }) {
        const t = now();
        if (toId && toId === fromId) refuse(400, 'same_thing');
        const fromOrig = lookup(fromId);
        const site = siteFor(fromOrig.site);
        const toOrig = toId ? lookup(toId) : null;
        if (toOrig && toOrig.site !== fromOrig.site) refuse(409, 'wrong_site');
        for (const orig of [fromOrig, toOrig]) {
          if (!orig) continue;
          if (orig.inFlight) refuse(409, 'in_flight');
          writable(t, orig, null);
          v3Idle(orig, t);
        }
        const applyPatch = (orig, patch) => {
          if (!patch) return orig;
          const nextState = { ...orig.state };
          if ('stock' in patch) {
            if (patch.stock && Object.keys(patch.stock).length > 0) nextState.stock = patch.stock;
            else delete nextState.stock;
          }
          if ('ore' in patch) {
            if (patch.ore && Object.keys(patch.ore).length > 0) nextState.ore = patch.ore;
            else delete nextState.ore;
          }
          if ('v3_payload' in patch) nextState.v3_payload = v3Payload(orig.state?.v3_payload, patch.v3_payload);
          const nextThing = { ...orig, state: nextState };
          if ('stock_mJ' in patch) {
            if (patch.stock_mJ && Object.keys(patch.stock_mJ).length > 0) nextThing.stock_mJ = patch.stock_mJ;
            else delete nextThing.stock_mJ;
          }
          return nextThing;
        };
        for (const orig of [fromOrig, toOrig]) if (orig?.plan?.length) settleNow(site, orig, Math.min(t, cutoffOf(orig)));
        const committed = transact(() => {
          // A finished plan is closed at its end before the patch, so starting the next
          // plan cannot put the old state back over it.
          const close = (orig) => {
            if (!orig?.plan?.length) return { thing: orig, settled: null };
            const cut = Math.min(t, cutoffOf(orig));
            const settled = finish(site, orig, cut);
            return { thing: { ...settled.thing, ...(!settled.thing.program && { due: null, wait: null }) }, settled: { ...settled, cut } };
          };
          const from = close(fromOrig), to = close(toOrig);
          const nextFrom = applyPatch(from.thing, fromPatch);
          const nextTo = to.thing ? applyPatch(to.thing, toPatch) : null;
          if (!from.settled && !to.settled) {
            write(site, t, nextFrom, { others: nextTo ? [nextTo] : [], cut: t });
          } else {
            write(site, t, nextFrom, from.settled ?? { cut: t });
            if (nextTo) write(site, t, nextTo, to.settled ?? { cut: t });
          }
          return { from: nextFrom, to: nextTo };
        });
        schedule();
        return committed;
      },
      /**
       * Atomically relocate a machine within a site or across sites (e.g. Jezero <-> Korolev)
       * for Orch 4 methalox flights (M5, M6). May land an airborne flyer. Across sites the plan
       * is closed and metered at the old site, the row moves in place (its saved program kept),
       * and the battery it carries leaves the old site's books (`relocate_out`) and enters the
       * new site's (`relocate_in`) in the same transaction.
       */
      relocateMachine({ thingId, toSite, pos, heading, inFlight, payload }) {
        const original = lookup(thingId);
        const fromSite = siteFor(original.site);
        const targetSite = toSite ? siteFor(toSite) : fromSite;
        const cross = targetSite.id !== fromSite.id;
        const t = now();
        writable(t, original, null, { allowInFlight: true });
        if (cross) {
          if (original.kind !== 'machine') refuse(409, 'not_machine');
          if (original.booksHold || original.designHold) refuse(409, 'held');
          if (original.fabrication || original.refining || original.link && original.link.until > t) refuse(409, 'busy');
          // A rented or promised machine stays where its deal can reach it. A flyer already in the
          // air was checked when it took off: it must always be able to land.
          if (!original.inFlight) {
            const encumbered = isEncumbered(original.id, t);
            if (encumbered.encumbered) refuse(409, encumbered.reason);
          }
        }
        const cutoff = Math.min(t, cutoffOf(original));
        settleNow(fromSite, original, cutoff);
        const moved = transact(() => {
          const settled = finish(fromSite, original, cutoff);
          const end = settled.thing.state;
          const nextState = {
            ...end,
            pos: v3Point(pos) ? [roundMm(pos[0]), roundMm(pos[1])] : end.pos,
            heading: v3Heading(heading, end.heading),
            ...(payload !== undefined && { v3_payload: v3Payload(end.v3_payload, payload) }),
          };
          const flag = inFlight !== undefined && { inFlight: Boolean(inFlight) };
          if (!cross) {
            const nextThing = { ...settled.thing, due: null, wait: null, ...flag, state: nextState };
            write(fromSite, t, nextThing, { ...settled, cut: cutoff });
            return nextThing;
          }
          // Close the plan and its energy where it ran, as any write would.
          const left = { ...settled.thing, due: null, wait: null };
          write(fromSite, t, left, { ...settled, cut: cutoff });
          const id = original.id, departed = fromSite.things.get(id);
          // The site it was made at, kept from its first move: the books start a thing made since
          // their mark from its born energy there, wherever the thing is now.
          const arrived = { ...departed, site: targetSite.id, born_site: departed.born_site ?? fromSite.id,
            plan: null, plan_seq: null, ...flag, state: nextState };
          const moved_mJ = millijoules(arrived.state.battery_Wh ?? 0);
          // Every move across sites is metered, a flat battery too: the books find a thing that left
          // by its relocate_out row. Each row carries 1 ms, so a sol's merged row counts its moves
          // in ms (a 0 mJ row is kept for its ms).
          const sol = marsTime(t).sol, row = { owner_id: original.owner.id, thing_id: id, sol, mJ: moved_mJ, ms: 1 };
          const carried = [
            ...(t >= fromSite.meterStart ? [{ site: fromSite.id, ...row, kind: 'relocate_out' }] : []),
            ...(t >= targetSite.meterStart ? [{ site: targetSite.id, ...row, kind: 'relocate_in' }] : []),
          ];
          if (carried.length) emitMeter(carried, null, null, { id, time: t });
          // The caches follow the transaction: a rollback puts the thing back where it was.
          turn.undo.push(() => {
            if (targetSite.things.has(id)) updateThing(targetSite, id, null);
            if (!fromSite.things.has(id)) updateThing(fromSite, id, departed);
          });
          const box = extent(departed).box;
          updateThing(fromSite, id, null);
          publish(fromSite, t, { v: 2, things: [], ...(box && { box }), removed: id }, id);
          db.moveThingSite(arrived);
          updateThing(targetSite, id, arrived);
          const row2 = keepOut(arrived, view(arrived, t));
          rows.set(arrived, JSON.stringify(row2));
          const arrivedBox = extent(arrived).box;
          publish(targetSite, t, { v: 2, things: [row2], ...(arrivedBox && { box: arrivedBox }) }, id);
          return arrived;
        });
        schedule();
        return record(moved, t, original.owner);
      },
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      stream.close();
      try {
        for (const site of sites.values()) flush(site, Infinity, Infinity, true);
        store.stageTransaction(() => {
          db.runtime(now(), lastClock);
          db.epoch(epoch, true);
        });
      } catch (error) { if (error.status !== 503) throw error; }
    },
  };
}
