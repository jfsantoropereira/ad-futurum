// Authoritative Node Physics Bridge for Ad Futurum V3 (Orchestrator 2).
//
// Manages multi-host headless MuJoCo 4.1 workers (x86_64 Linux and arm64 Apple
// Silicon over WS), arch-pinned bubble scheduling, hibernation/wake lifecycle,
// separate 50 Hz control & 20 Hz pose routing, replay envelope logging, and
// authoritative 1 Hz checkpoint settlement into `world.v3.settleBubbleCheckpoint()`
// (one transaction for every machine and voxel edit of a checkpoint; H3).

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { CHUNK_WORLD_M } from '../shared/voxels.js';
import {
  BUBBLE_CLUSTERING,
  CONTROL_MODES,
  CTRL_FRAME_BYTES,
  PHYSICS_DEFAULTS,
  SUPPORTED_ARCHS,
  decodeControlFrame,
  encodeControlFrame,
  makeReplayEnvelope,
  parkedProxy,
  sanitizeActuateCommand,
  validateCheckpointReceipt,
  validateCheckpointSequence,
  validateControlProgram,
} from '../shared/v3/worker-protocol.js';

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 20_000;
const DEFAULT_REPLAY_RING_SIZE = 30;
// Receipts held for retry while the world refuses writes with 503 (overloaded / frozen).
// Past this the bubble is hibernated so no more unpaid physics piles up behind them.
const MAX_PENDING_SETTLES = 30;
const SETTLE_RETRY_MS = 1000;
const CTRL_CONNECT_TIMEOUT_MS = 8000;
// After the last program step of a bubble's machines ends, how long the bubble stays up for
// the next step to begin before it is hibernated.
const DEFAULT_PROGRAM_IDLE_GRACE_MS = 1500;
// Ways a bubble can end a program step early (world-program.js PHYSICAL_FAILURES).
const PHYSICAL_FAILURES = new Set(['stalled', 'high_centered', 'tipped', 'browned_out']);
// A receipt's goal is the dispatched leg's when its waypoint is within this of the leg's.
const GOAL_MATCH_M = 0.02;
// A pose the world refuses (a machine clipping a blocker or someone else's land): the bubble
// is rebuilt from the world and tried again, a stuck machine nudged back to the farthest pose
// the world takes and, once, sent round the blocker. Past this many refusals without a metre of
// progress the step fails `blocked` (or a hand-driven machine is left parked, marked blocked).
const MAX_BLOCKED_ATTEMPTS = 3;
const BLOCK_PROGRESS_M = 1.0;
const DETOUR_OFFSETS_M = [3, -3, 6, -6];
// World refusal codes and the program stop reason each ends a step with.
const REFUSAL_STOP = { blocked: 'blocked', land_forbidden: 'no_entry', forbidden: 'no_rights' };
// A program step whose bubble is not running (hibernated by a refusal, a backlog, a failed
// rebuild) is woken again by the bridge itself, backing off from this to the cap.
const DEFAULT_WAKE_SWEEP_MS = 5000;
const WAKE_BACKOFF_MS = 2000;
const WAKE_BACKOFF_CAP_MS = 60_000;
const WORKER_RECONNECT_BASE_MS = 1000;
const WORKER_RECONNECT_CAP_MS = 5_000; // machines stand still until the next try
const WORKER_HANDSHAKE_MS = 10_000;
// Bubbles opened at once when many machines wait for a worker, so that its return is not a stampede.
const WAKES_AT_ONCE = 4;
const RAD_TO_DEG = 180 / Math.PI;
// Proving-ground bubbles (server/v3/proving.js): their id is also their pose "site" and their one
// machine's id. They never touch the world: no settlement, no meter, no voxels or things.
export const PROVING_ID_RE = /^proving_[a-zA-Z0-9_-]{4,48}$/;
export const isProvingId = (id) => typeof id === 'string' && PROVING_ID_RE.test(id);
const PROVING_OPEN_TIMEOUT_MS = 20_000;
const PROVING_CTRL_TIMEOUT_MS = 2000;

/** Extract yaw heading in degrees around +Y (ADF Y-up) from quaternion [w, x, y, z]. */
export function headingDegFromAdfQuat(q) {
  if (!Array.isArray(q) || q.length !== 4) return 0;
  const [w, x, y, z] = q;
  // Matches eulerDegToQuatWxyz([0, deg, 0]) -> [cos(a/2), 0, sin(a/2), 0]
  const yawRad = Math.atan2(2 * (w * y + x * z), 1 - 2 * (y * y + z * z));
  return yawRad * RAD_TO_DEG;
}

/** Derive sibling /ctrl and /pose WebSocket URLs from a worker's /worker URL. */
export function deriveWorkerEndpoints(workerUrl) {
  const u = new URL(workerUrl);
  const basePath = u.pathname.replace(/\/worker\/?$/, '').replace(/\/$/, '');
  const mk = (suffix) => {
    const copy = new URL(u.toString());
    copy.pathname = `${basePath}${suffix}`;
    return copy.toString();
  };
  return {
    worker: u.toString(),
    ctrl: mk('/ctrl'),
    pose: mk('/pose'),
  };
}

/** Parse `ADF_PHYSICS_WORKERS` env var (JSON array or comma-separated ws:// URLs). */
export function parseWorkerEnv(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    // A typo in the env var must not stop the server from booting: run with no workers.
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      console.warn(`ADF_PHYSICS_WORKERS is not valid JSON, starting with no physics workers: ${err?.message ?? err}`);
      return [];
    }
    return Array.isArray(parsed)
      ? parsed.filter((w) => w && typeof w === 'object' && !Array.isArray(w))
      : [];
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((url) => ({ url }));
}

// What one bubble's terrain may carry to the worker, whatever a patch says: a bad
// or oversized patch must not build a model the worker chokes on.
const MAX_WORKER_ROCKS = 1024;
const MAX_WORKER_ROCK_RADIUS_M = 20;          // the largest stone (stones.js) is 9 m
const MAX_WORKER_SDF_MESHES = 64;
const MAX_WORKER_SDF_VERTICES = 16384;        // a 4 m chunk's surface is a few thousand
const MAX_WORKER_SDF_FACES = 32768;           // triangles in one chunk mesh
const MAX_WORKER_SDF_TOTAL_FACES = 262144;    // triangles in one bubble's meshes together
const MAX_WORKER_SDF_LOCAL_M = 64;            // a vertex this far from its chunk corner is not of that chunk
const finite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every(Number.isFinite);

// A rock collider as the worker reads it, or null: centre, positive half extents, angles in radians.
function workerRock(r) {
  if (!r || typeof r !== 'object' || !finite3(r.pos) || !finite3(r.radii)) return null;
  if (!Array.from(r.radii).every((v) => v > 0 && v <= MAX_WORKER_ROCK_RADIUS_M)) return null;
  const angle = (v) => (v === undefined || v === null ? 0 : Number.isFinite(v) ? v : NaN);
  const rot = angle(r.rot_rad), tilt = angle(r.tilt_rad);
  if (!Number.isFinite(rot) || !Number.isFinite(tilt)) return null;
  const kind = r.kind === undefined ? 0 : r.kind;
  if (![0, 1, 2].includes(kind)) return null;
  return {
    pos: Array.from(r.pos, Number), radii: Array.from(r.radii, Number), rot_rad: rot, tilt_rad: tilt,
    ...(finite3(r.euler_xyz) && { euler_xyz: Array.from(r.euler_xyz, Number) }),
    kind, material: typeof r.material === 'string' && r.material ? r.material : 'rock',
  };
}

// An SDF chunk mesh as the worker reads it, or null: whole triangles over existing vertices.
function workerSdfMesh(m) {
  if (!m || typeof m !== 'object' || !finite3(m.origin)) return null;
  const isList = (v) => Array.isArray(v) || ArrayBuffer.isView(v);
  if (!isList(m.vertices) || !isList(m.faces)) return null;
  const vertices = Array.from(m.vertices, Number), faces = Array.from(m.faces, Number);
  const count = vertices.length / 3;
  if (!count || !Number.isInteger(count) || count > MAX_WORKER_SDF_VERTICES) return null;
  if (!vertices.every((v) => Number.isFinite(v) && Math.abs(v) <= MAX_WORKER_SDF_LOCAL_M)) return null;
  if (!faces.length || faces.length % 3 || faces.length / 3 > MAX_WORKER_SDF_FACES) return null;
  if (!faces.every((i) => Number.isInteger(i) && i >= 0 && i < count)) return null;
  for (let f = 0; f < faces.length; f += 3) {
    if (faces[f] === faces[f + 1] || faces[f + 1] === faces[f + 2] || faces[f] === faces[f + 2]) return null;
  }
  return {
    key: typeof m.key === 'string' ? m.key : null, origin: Array.from(m.origin, Number), vertices, faces,
    material_hint: typeof m.material_hint === 'string' && m.material_hint ? m.material_hint : 'regolith',
  };
}

/**
 * Convert `stage.v3.getTerrainPatch()` output (shared/terrain/patch.js: `{ origin, half_extent_m,
 * grid, step_m, heights, rocks, sdf_meshes, sdf_masked_columns, voxel_boxes }`, heights row-major
 * with rows along +Z and columns along +X, as in shared/export/terrain.js) into the worker's
 * `bubble_open.terrain` config. The worker's heightfield rows run along +Y Z-up, which is -Z in
 * ADF, so the rows are reversed; rocks and meshes stay in ADF Y-up metres (the worker turns them
 * with protocol.adf_vec_to_zup). Malformed rocks, meshes and columns are dropped, never thrown on.
 * Returns null when the heights are missing or malformed.
 */
export function terrainPatchToWorkerCfg(patch) {
  if (!patch || typeof patch !== 'object') return null;
  const half = Number(patch.half_extent_m);
  if (!(half > 0)) return null;
  const raw = patch.heights;
  let rows = null;
  if (Array.isArray(raw) && raw.length >= 2 && Array.isArray(raw[0])) {
    rows = raw.map((r) => Array.from(r, Number));
  } else if (raw && typeof raw.length === 'number') {
    const grid = Number.isInteger(patch.grid) ? patch.grid : Math.round(Math.sqrt(raw.length));
    if (grid < 2 || grid * grid !== raw.length) return null;
    rows = [];
    for (let j = 0; j < grid; j++) rows.push(Array.from(raw.slice(j * grid, (j + 1) * grid), Number));
  }
  if (!rows || rows.length < 2 || rows.some((r) => r.length !== rows[0].length || r.length < 2 || !r.every(Number.isFinite))) {
    return null;
  }
  rows.reverse();
  // Legacy solid boxes (`{ pos, size }`, ADF Y-up centre and full edge lengths, as mjcf_builder.py
  // reads them). Chunk descriptors (`{ cx, cy, cz, min, max }`) say where edits are, not that a
  // whole chunk is solid, so anything without a valid pos/size is dropped.
  const voxels = (Array.isArray(patch.voxel_boxes) ? patch.voxel_boxes : []).filter((b) => b
    && Array.isArray(b.pos) && b.pos.length === 3 && b.pos.every(Number.isFinite)
    && Array.isArray(b.size) && b.size.length === 3 && b.size.every((v) => Number.isFinite(v) && v > 0))
    .map((b) => ({ pos: [Number(b.pos[0]), Number(b.pos[1]), Number(b.pos[2])], size: [Number(b.size[0]), Number(b.size[1]), Number(b.size[2])] }));
  const step = Number(patch.step_m);
  const rocks = (Array.isArray(patch.rocks) ? patch.rocks : []).map(workerRock).filter(Boolean).slice(0, MAX_WORKER_ROCKS);
  // A masked column's heightfield is pushed under its meshes, so a column goes to the worker
  // masked only with every one of its meshes whole: one bad mesh unmasks it and drops the rest
  // of its meshes (the heightfield there is the surface's top, which is better than a hole).
  const chunkM = Number(patch.chunk_world_m) > 0 ? Number(patch.chunk_world_m) : CHUNK_WORLD_M;
  const columnOf = (m) => {
    const parts = typeof m?.key === 'string' ? m.key.split(',').map(Number) : null;
    if (parts?.length === 3 && parts.every(Number.isSafeInteger)) return `${parts[0]},${parts[2]}`;
    return finite3(m?.origin) ? `${Math.floor(m.origin[0] / chunkM + 1e-9)},${Math.floor(m.origin[2] / chunkM + 1e-9)}` : null;
  };
  const meshes = new Map(), broken = new Set();
  for (const m of Array.isArray(patch.sdf_meshes) ? patch.sdf_meshes : []) {
    const col = columnOf(m);
    if (col === null) continue;
    const ok = workerSdfMesh(m);
    if (!ok) { broken.add(col); continue; }
    if (!meshes.has(col)) meshes.set(col, []);
    meshes.get(col).push(ok);
  }
  const sdf_masked_columns = [], sdf_meshes = [], seen = new Set();
  let totalFaces = 0;
  for (const c of Array.isArray(patch.sdf_masked_columns) ? patch.sdf_masked_columns : []) {
    if (!Array.isArray(c) || c.length !== 2 || !c.every(Number.isSafeInteger)) continue;
    const col = `${c[0]},${c[1]}`;
    if (seen.has(col) || broken.has(col) || !meshes.has(col)) continue;
    const faces = meshes.get(col).reduce((n, m) => n + m.faces.length / 3, 0);
    if (sdf_meshes.length + meshes.get(col).length > MAX_WORKER_SDF_MESHES || totalFaces + faces > MAX_WORKER_SDF_TOTAL_FACES) continue;
    totalFaces += faces;
    seen.add(col);
    sdf_masked_columns.push([c[0], c[1]]);
    sdf_meshes.push(...meshes.get(col));
  }
  return {
    kind: 'site',
    size_m: 2 * half,
    grid: rows.length,
    step_m: step > 0 ? step : (2 * half) / (rows.length - 1),
    heights: rows,
    // The worker reads `voxels`; `voxel_boxes` carries the same boxes under the patch's name.
    voxels,
    voxel_boxes: voxels,
    rocks,
    sdf_meshes,
    sdf_masked_columns,
    chunk_world_m: chunkM,
  };
}

/**
 * A parked vehicle's box as [length_x, height_y, width_z] metres, from its world model
 * (shared/sim/model.js): the width across it, the length that with that width gives its
 * physical radius, the height twice its centre of mass. Null for something with no size.
 */
export function parkedFootprint(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const r = Number(spec.physical_radius_m) > 0 ? Number(spec.physical_radius_m)
    : Number(spec.radius_m) > 0 ? Number(spec.radius_m) : 0;
  if (!(r > 0)) return null;
  const width = Number(spec.width_m) > 0 ? Math.min(Number(spec.width_m), 2 * r) : Math.SQRT2 * r;
  const halfLen = Math.sqrt(Math.max(0, r * r - (width / 2) ** 2));
  const length = Math.max(0.4, 2 * halfLen, Number(spec.wheelbase_m) > 0 ? Number(spec.wheelbase_m) + 2 * (Number(spec.wheel_radius_m) || 0) : 0);
  const comY = Array.isArray(spec.com) && Number.isFinite(spec.com[1]) ? spec.com[1] : 0.6;
  const height = Math.min(4, Math.max(0.8, 2 * comY));
  return [Math.min(length, 2 * r), height, width];
}

/**
 * Single-linkage groups of `points` ([{ id, pos: [x, z] }]): two points within `radius` metres
 * are in one group. Groups come out in the order of their first point.
 */
export function clusterByRadius(points, radius) {
  const parent = points.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const a = points[i].pos, b = points[j].pos;
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= radius) parent[find(j)] = find(i);
    }
  }
  const groups = new Map();
  points.forEach((p, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(p);
  });
  return [...groups.values()];
}

/** Smallest distance between any point of `a` and any point of `b` ([{ pos: [x, z] }]). */
function gapBetween(a, b) {
  let best = Infinity;
  for (const p of a) for (const q of b) best = Math.min(best, Math.hypot(p.pos[0] - q.pos[0], p.pos[1] - q.pos[1]));
  return best;
}

/**
 * Create the authoritative Node Physics Bridge for a world stage.
 *
 * @param {object} opts
 * @param {object} opts.stage - World/stage handle exposing `stage.v3` (and `stage.enabled`)
 * @param {object} [opts.store] - Optional store handle
 * @param {object} [opts.env] - Environment map (`ADF_PHYSICS_WORKERS`, `ADF_PHYSICS_TOKEN`)
 * @param {Function} [opts.onThermalSample] - Hook receiving `{ bubble_id, site, machine_id, waste_heat_mJ, ... }` for Orch 3 (never metered in econ_meter!)
 * @param {number} [opts.idleTimeoutMs] - Idle bubble hibernation timeout (0 disables auto-timer)
 * @param {number} [opts.heartbeatTimeoutMs] - Worker heartbeat staleness threshold
 * @param {Function} [opts.now] - Clock function (ms)
 * @param {number} [opts.programIdleGraceMs] - How long a bubble whose program steps all ended waits before hibernating
 */
export function createPhysicsBridge({
  stage,
  store = null,
  env = process.env,
  onThermalSample = null,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
  now = () => Date.now(),
  programIdleGraceMs = DEFAULT_PROGRAM_IDLE_GRACE_MS,
  wakeSweepMs = DEFAULT_WAKE_SWEEP_MS,
  workerReconnectBaseMs = WORKER_RECONNECT_BASE_MS,
  workerReconnectCapMs = WORKER_RECONNECT_CAP_MS,
  clustering = BUBBLE_CLUSTERING,
} = {}) {
  const events = new EventEmitter();
  const token = env?.ADF_PHYSICS_TOKEN || '';

  // worker_id -> WorkerEntry
  const workers = new Map();
  // bubble_id -> BubbleEntry
  const bubbles = new Map();
  // machine_id -> bubble_id
  const machineToBubble = new Map();
  // machine_id -> control_mode
  const machineModes = new Map();
  // machine_id -> latest replay envelope ring buffer
  const machineReplays = new Map();
  // proving bubble_id -> proving entry (strictly apart from `bubbles`: never settled to the world)
  const provingBubbles = new Map();
  // chain_id -> last validated checkpoint receipt (for H3 idempotency chaining)
  const lastCheckpoints = new Map();
  // site -> Set<Function(poseFrame)>
  const poseSubscribers = new Map();
  // machine_id -> Set<ClientCtrlHandle>
  const activeCtrlHandles = new Map();
  // Pending RPC requests: req_id -> { resolve, reject, timer }
  const pendingRpc = new Map();
  // machine_id -> in-flight wakeMachine() promise (two wakes for one machine share it)
  const pendingWakes = new Map();
  // bubble_id -> in-flight openBubble() promise
  const pendingOpens = new Map();
  // bubble_id -> { worker_id, buffered: receipt[] } while bubble_open awaits its reply
  const openingBubbles = new Map();
  // chain_id -> [{ msg, bubble, settledIds, voxelsSettled, results, energyOnly }] awaiting a 503 retry
  const pendingSettles = new Map();
  // chain_id -> retry timer
  const settleRetryTimers = new Map();
  let nextChainId = 0;
  // machine_id -> wall time it was detached for launch (its final receipt may settle in flight)
  const detachedAt = new Map();
  // machine_id -> generation, bumped whenever its control sessions are ended (launch, landing),
  // so a wake or control attach that was waiting on the worker across that boundary is dropped.
  const machineGenerations = new Map();
  const generationOf = (machineId) => machineGenerations.get(machineId) ?? 0;
  const bumpGeneration = (machineId) => machineGenerations.set(machineId, generationOf(machineId) + 1);
  const detachedError = () => Object.assign(new Error('detached'), { status: 409, code: 'detached' });

  // machine_id -> the `adf/1` program step its bubble is driving (world.v3.registerPhysicsDriver):
  // { machineId, key, siteId, action, legs, leg, status: 'waking' | 'active' | 'pending', dispatches, dispatchedAt }
  const programGoals = new Map();
  // Program steps waiting their turn to be sent to a worker (wakePending), and how many are on their way.
  const wakeQueue = new Set();
  let wakers = 0;
  // bubble_id -> timer that hibernates it once none of its machines runs a program step
  const parkTimers = new Map();
  let detachProgramDriver = null;
  // machine_id -> { key, attempts, last_pos, reason, code, detail, since, blocked, detoured }:
  // the world's refusals of this machine's poses, and whether the bridge has given up on it.
  const blockStates = new Map();
  // machine_id -> code control the bridge re-arms across a rebuild (merge, split, recenter, refusal):
  // { dampers: {id: value}, program: source | null, programState: runtime | null, actuate: { cmd, until_ms } | null }
  const machineControl = new Map();
  const CL = { ...BUBBLE_CLUSTERING, ...(clustering || {}) };

  let closed = false;
  let sweepTimer = null;
  let sweptAt = -Infinity;
  let wakeTimer = null;

  function authHeaders() {
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  function recordReplay(machineId, envelope) {
    let ring = machineReplays.get(machineId);
    if (!ring) {
      ring = [];
      machineReplays.set(machineId, ring);
    }
    ring.push(envelope);
    if (ring.length > DEFAULT_REPLAY_RING_SIZE) ring.shift();
  }

  function fanOutPoseFrame(frame) {
    if (!frame || !frame.site) return;
    const siteSubs = poseSubscribers.get(frame.site);
    const wildcardSubs = poseSubscribers.get('*');
    if (siteSubs) {
      for (const fn of siteSubs) {
        try { fn(frame); } catch { /* listener error isolated */ }
      }
    }
    if (wildcardSubs) {
      for (const fn of wildcardSubs) {
        try { fn(frame); } catch { /* listener error isolated */ }
      }
    }
    events.emit('pose', frame);
  }

  // ------------------------------------------------------------------
  // Worker registry & RPC transport
  // ------------------------------------------------------------------

  // No word from the worker: whatever was asked of it, it may still be running what it ran.
  const unanswered = (message) => Object.assign(new Error(message), { unanswered: true });

  function sendRpc(workerEntry, msg, timeoutMs = 8000) {
    if (workerEntry.adapter) {
      return Promise.resolve(workerEntry.adapter.rpc(msg));
    }
    if (!workerEntry.ws || workerEntry.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(unanswered(`worker ${workerEntry.worker_id} is not connected`));
    }
    const req_id = msg.req_id || randomUUID();
    const payload = { ...msg, req_id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(req_id);
        reject(unanswered(`worker RPC timeout (${msg.type}) on ${workerEntry.worker_id}`));
      }, timeoutMs);
      pendingRpc.set(req_id, { resolve, reject, timer, worker: workerEntry });
      workerEntry.ws.send(JSON.stringify(payload));
    });
  }

  function connectWorkerPoseSocket(workerEntry) {
    if (workerEntry.adapter || workerEntry.poseWs || !workerEntry.endpoints?.pose || closed) return;
    const poseUrl = `${workerEntry.endpoints.pose}/*`;
    const ws = new WebSocket(poseUrl, { headers: authHeaders(), perMessageDeflate: false, handshakeTimeout: WORKER_HANDSHAKE_MS });
    workerEntry.poseWs = ws;
    ws.on('open', () => { workerEntry.poseAttempt = 0; });
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
        if (msg?.type === 'pose_frame') {
          fanOutPoseFrame(msg);
        }
      } catch { /* ignore malformed pose frame */ }
    });
    ws.on('close', () => {
      if (workerEntry.poseWs !== ws) return;
      workerEntry.poseWs = null;
      // With the control socket still up no hello will come to open this one again.
      if (closed || workerEntry.ws?.readyState !== WebSocket.OPEN || !(workerReconnectBaseMs > 0)) return;
      const timer = setTimeout(() => {
        if (workerEntry.status === 'online') connectWorkerPoseSocket(workerEntry);
      }, reconnectDelay(workerEntry.poseAttempt++));
      timer.unref?.();
    });
    ws.on('error', () => { /* 'close' follows */ });
  }

  // ---- Losing a worker, and getting its machines going again --------------------

  /**
   * The worker may still be running this bubble, so nobody else may have its machines. That ends in two ways
   * only: the worker answers that it has stopped the bubble or does not have it (`reclaim`), or another process
   * says hello at its address, so the one that ran it is gone. A worker that never returns keeps its machines.
   * So a machine is never rebuilt elsewhere while its old worker may be running it, with one exception that no
   * answer can rule out: an open sent just before the loss and read only after "does not have it". That bubble
   * is stopped at its first receipt (`stopLateOpen`).
   */
  function hold(w, bubbleId, machineIds) {
    w.held.set(bubbleId, [...machineIds]);
  }

  const outOfReach = () => new Error('no_online_physics_worker: the worker that had it is out of reach and may still run it');

  /** Whether any of these machines may still be running on a worker that is out of reach. */
  function isHeld(machineIds, bubbleId = null) {
    return [...workers.values()].some((w) => w.held.has(bubbleId)
      || [...w.held.values()].some((held) => machineIds.some((id) => held.includes(id))));
  }

  /** Stop a bubble whose open this server gave up on, if the worker read it after all. True when that is what `bid` is. */
  function stopLateOpen(w, bid) {
    const b = bubbles.get(bid);
    if (!w.unansweredOpens.has(bid) || w.held.has(bid) || openingBubbles.get(bid)?.worker_id === w.worker_id
      || (b?.worker_id === w.worker_id && b.status === 'active')) return false;
    sendRpc(w, { type: 'bubble_hibernate', bubble_id: bid }).catch(() => { /* its next receipt asks again */ });
    return true;
  }

  /** Whether there is any use in waking this machine now: some worker is up, and none out of reach may still run it. */
  function canWake(machineId, arch = null) {
    return [...workers.values()].some((w) => w.status === 'online' && (!arch || w.arch === arch)) && !isHeld([machineId]);
  }

  /**
   * These bubbles (all of the worker's, by default) can no longer be followed: put them down, to be
   * rebuilt from the world, where every machine stands as it was last settled. The program steps
   * they were driving wait to be sent out again, and controllers are told to come back.
   */
  function loseBubbles(w, lost = [...bubbles.values()].filter((b) => b.worker_id === w.worker_id && b.status === 'active')) {
    for (const b of lost) {
      b.status = 'hibernated';
      b.resync = true;
      b.snapshot = null;
      hold(w, b.bubble_id, b.machines);
      for (const id of b.machines) {
        for (const h of [...(activeCtrlHandles.get(id) ?? [])]) if (h.worker_id === w.worker_id) h.terminate('worker_lost');
        const goal = programGoals.get(id);
        if (goal?.status === 'active') Object.assign(goal, { status: 'pending', next_wake_ms: 0 });
      }
      events.emit('bubble_hibernated', b);
    }
  }

  /** A bubble that has gone wrong on a worker still in reach: end it there and build it again, more slowly each time. */
  function restartBubble(w, b) {
    loseBubbles(w, [b]);
    for (const id of b.machines) {
      const goal = programGoals.get(id);
      if (goal?.status === 'pending') goal.next_wake_ms = now() + wakeBackoff(goal.wake_failures = (goal.wake_failures ?? 0) + 1);
    }
    reclaim(w);
  }

  /** Have a worker that is back stop what it was still running for us, then send its machines on. */
  async function reclaim(w) {
    if (w.reclaiming || !w.held.size) return;
    w.reclaiming = true;
    try {
      await Promise.all([...w.held.keys()].map(async (bid) => {
        const reply = await sendRpc(w, { type: 'bubble_hibernate', bubble_id: bid }).catch(() => null);
        if (!reply) return; // asked again at the next sweep
        w.held.delete(bid);
        // Its last receipt counts only if it follows on from the last one settled: then nothing was lost.
        const b = bubbles.get(bid);
        if (reply.final_checkpoint && b?.worker_id === w.worker_id && b.status === 'hibernated') {
          try { handleCheckpoint(reply.final_checkpoint, { worker: w, bubble: b }); } catch (err) { events.emit('checkpoint_error', { bubble_id: bid, error: err }); }
        }
      }));
    } finally {
      w.reclaiming = false;
    }
    wakePending();
  }

  /** Send out the program steps that wait for a worker, a few at a time. */
  function wakePending() {
    if (closed) return; // runWaker takes nothing off the queue any more
    for (const goal of programGoals.values()) if (goal.status === 'pending' && (goal.next_wake_ms ?? 0) <= now()) wakeQueue.add(goal);
    while (!closed && wakers < WAKES_AT_ONCE && wakeQueue.size) runWaker();
  }

  async function runWaker() {
    wakers++;
    try {
      while (wakeQueue.size && !closed) {
        const [goal] = wakeQueue;
        wakeQueue.delete(goal);
        if (programGoals.get(goal.machineId) !== goal || goal.status !== 'pending') continue;
        if (canWake(goal.machineId, bubbles.get(machineToBubble.get(goal.machineId))?.arch)) await dispatchProgramGoal(goal);
      }
    } finally {
      wakers--;
    }
  }

  function handleWorkerMessage(workerEntry, msg) {
    if (!msg || typeof msg !== 'object') return;
    workerEntry.last_heartbeat_ms = now();

    if (msg.req_id && pendingRpc.has(msg.req_id)) {
      const pending = pendingRpc.get(msg.req_id);
      pendingRpc.delete(msg.req_id);
      clearTimeout(pending.timer);
      if (msg.type === 'bubble_error') {
        pending.reject(new Error(msg.error || 'bubble_error'));
      } else {
        pending.resolve(msg);
      }
      return;
    }

    switch (msg.type) {
      case 'worker_hello': {
        if (msg.worker_id && msg.worker_id !== workerEntry.worker_id) {
          // Another process: whatever the one before it was running went with it.
          workerEntry.held.clear();
          workerEntry.unansweredOpens.clear();
          workers.delete(workerEntry.worker_id);
          workerEntry.worker_id = msg.worker_id;
          workers.set(workerEntry.worker_id, workerEntry);
        }
        if (SUPPORTED_ARCHS.includes(msg.arch)) workerEntry.arch = msg.arch;
        if (Number.isInteger(msg.capacity) && msg.capacity > 0) workerEntry.capacity = msg.capacity;
        if (Number.isInteger(msg.active_bubbles)) workerEntry.active_bubbles = msg.active_bubbles;
        workerEntry.mujoco_version = msg.mujoco_version || PHYSICS_DEFAULTS.mujoco_version;
        workerEntry.platform = msg.platform || null;
        workerEntry.status = 'online';
        workerEntry.reconnectAttempt = 0;
        connectWorkerPoseSocket(workerEntry);
        events.emit('worker_online', workerEntry);
        for (const goal of programGoals.values()) if (goal.status === 'pending') goal.next_wake_ms = 0;
        reclaim(workerEntry);
        wakePending();
        break;
      }
      case 'worker_heartbeat': {
        if (Number.isInteger(msg.active_bubbles)) workerEntry.active_bubbles = msg.active_bubbles;
        if (Number.isInteger(msg.capacity) && msg.capacity > 0) workerEntry.capacity = msg.capacity;
        if (typeof msg.ts_ms === 'number') {
          workerEntry.latency_ms = Math.max(0, now() - msg.ts_ms);
        }
        workerEntry.status = 'online';
        break;
      }
      case 'bubble_checkpoint': {
        if (stopLateOpen(workerEntry, msg.bubble_id)) break;
        try {
          handleCheckpoint(msg, { worker: workerEntry });
        } catch (err) {
          events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: err });
        }
        break;
      }
      case 'bubble_error': {
        events.emit('bubble_error', msg);
        if (msg.req_id) break; // the answer to a request given up on: it says nothing about the bubble
        // Not an answer to anything: the bubble has stopped by itself, perhaps before its open was answered.
        const opening = openingBubbles.get(msg.bubble_id);
        if (opening?.worker_id === workerEntry.worker_id) opening.stopped = String(msg.error);
        const b = bubbles.get(msg.bubble_id);
        if (b?.worker_id === workerEntry.worker_id && b.status === 'active') restartBubble(workerEntry, b);
        break;
      }
      default:
        break;
    }
  }

  const reconnectDelay = (attempt) => Math.min(Math.max(workerReconnectBaseMs, workerReconnectCapMs), workerReconnectBaseMs * (2 ** Math.min(20, attempt)));
  const wakeBackoff = (failures) => Math.min(WAKE_BACKOFF_CAP_MS, WAKE_BACKOFF_MS * 2 ** Math.min(10, failures - 1));

  function scheduleWorkerReconnect(entry) {
    if (closed || !entry.url || entry.adapter || entry.reconnectTimer) return;
    if (!(workerReconnectBaseMs > 0)) return;
    const delay = reconnectDelay(entry.reconnectAttempt++);
    const timer = setTimeout(() => {
      if (entry.reconnectTimer === timer) entry.reconnectTimer = null;
      if (closed || entry.ws) return;
      connectWorkerSocket(entry);
    }, delay);
    timer.unref?.();
    entry.reconnectTimer = timer;
  }

  function connectWorkerSocket(entry, onSettled = null) {
    if (closed || !entry.url || entry.adapter) {
      onSettled?.();
      return;
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    const ws = new WebSocket(entry.url, { headers: authHeaders(), perMessageDeflate: false, handshakeTimeout: WORKER_HANDSHAKE_MS });
    entry.ws = ws;
    ws.on('open', () => {
      if (entry.ws !== ws) return;
      entry.last_heartbeat_ms = now();
    });
    ws.on('message', (data) => {
      if (entry.ws !== ws) return;
      try {
        const msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
        handleWorkerMessage(entry, msg);
        if (msg?.type === 'worker_hello') onSettled?.();
      } catch { /* skip malformed worker msg */ }
    });
    ws.on('close', () => {
      if (entry.ws !== ws) return;
      entry.ws = null;
      entry.status = 'offline';
      if (entry.poseWs) {
        try { entry.poseWs.close(); } catch { /* ignore */ }
        entry.poseWs = null;
      }
      loseBubbles(entry);
      for (const [reqId, pending] of pendingRpc) {
        if (pending.worker !== entry) continue;
        pendingRpc.delete(reqId);
        clearTimeout(pending.timer);
        pending.reject(unanswered(`worker ${entry.worker_id} is not connected`));
      }
      onSettled?.();
      scheduleWorkerReconnect(entry);
    });
    ws.on('error', () => {
      if (entry.ws !== ws) return;
      entry.status = 'offline';
      onSettled?.();
    });
  }

  /**
   * Register a remote WS worker (`{ url, arch?, capacity?, worker_id? }`) or
   * a custom/in-process worker adapter (`{ worker_id, arch, capacity, adapter }`).
   */
  function registerWorker(cfg) {
    const workerId = cfg.worker_id || `worker-${randomUUID().slice(0, 8)}`;
    const endpoints = cfg.url ? deriveWorkerEndpoints(cfg.url) : null;
    const entry = {
      worker_id: workerId,
      url: cfg.url || null,
      endpoints,
      arch: cfg.arch && SUPPORTED_ARCHS.includes(cfg.arch) ? cfg.arch : null,
      capacity: Number.isInteger(cfg.capacity) && cfg.capacity > 0 ? cfg.capacity : 32,
      active_bubbles: 0,
      mujoco_version: cfg.mujoco_version || PHYSICS_DEFAULTS.mujoco_version,
      platform: cfg.platform || null,
      status: cfg.adapter ? 'online' : 'connecting',
      last_heartbeat_ms: now(),
      latency_ms: 0,
      ws: null,
      poseWs: null,
      reconnectTimer: null,
      reconnectAttempt: 0,
      poseAttempt: 0,
      // bubble_id -> machine ids it may still be running though this server lost sight of them
      held: new Map(),
      // bubble ids asked of it and never answered for (stopLateOpen)
      unansweredOpens: new Set(),
      reclaiming: false,
      opening: 0,
      adapter: cfg.adapter || null,
      readyPromise: null,
    };
    workers.set(workerId, entry);

    if (cfg.adapter) {
      if (typeof cfg.adapter.onPose === 'function') {
        cfg.adapter.onPose(fanOutPoseFrame);
      }
      if (typeof cfg.adapter.onCheckpoint === 'function') {
        cfg.adapter.onCheckpoint((ckpt) => handleCheckpoint(ckpt, { worker: entry }));
      }
      entry.readyPromise = Promise.resolve(entry);
      return entry;
    }

    if (cfg.url) {
      entry.readyPromise = new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve(entry);
          }
        };
        connectWorkerSocket(entry, finish);
      });
    }
    return entry;
  }

  function workerIsHealthy(w, t = now()) {
    if (w.status !== 'online') return false;
    if (!w.arch || !SUPPORTED_ARCHS.includes(w.arch)) return false;
    if (!w.adapter && heartbeatTimeoutMs > 0 && t - w.last_heartbeat_ms > heartbeatTimeoutMs) {
      return false;
    }
    return w.active_bubbles + w.opening < w.capacity;
  }

  /**
   * Pick the best online worker honoring arch pinning and balancing load across
   * registered `x86_64` and `arm64` workers.
   */
  function selectWorker({ pinnedArch = null, preferWorkerId = null } = {}) {
    const t = now();
    const candidates = [];
    for (const w of workers.values()) {
      if (!workerIsHealthy(w, t)) continue;
      if (pinnedArch && w.arch !== pinnedArch) continue;
      candidates.push(w);
    }
    if (candidates.length === 0) return null;
    // A bubble rebuilt (merged, split, refreshed) stays on its worker when it can, so control
    // sockets bound there keep working.
    const preferred = preferWorkerId ? candidates.find((w) => w.worker_id === preferWorkerId) : null;
    if (preferred) return preferred;
    candidates.sort((a, b) => {
      const loadA = (a.active_bubbles + a.opening) / a.capacity;
      const loadB = (b.active_bubbles + b.opening) / b.capacity;
      if (Math.abs(loadA - loadB) > 1e-6) return loadA - loadB;
      return (a.latency_ms ?? 0) - (b.latency_ms ?? 0);
    });
    return candidates[0];
  }

  // ------------------------------------------------------------------
  // Arch-pinned bubble lifecycle (open / hibernate / wake)
  // ------------------------------------------------------------------

  function buildMachineOpenSpec(machineInput) {
    if (typeof machineInput === 'string') {
      machineInput = { id: machineInput };
    }
    const id = machineInput.id;
    let pos = machineInput.pos;
    let battery_mJ = machineInput.battery_mJ;
    let heading = machineInput.heading;
    let site = machineInput.site;
    let design = machineInput.design;
    let links_physics = machineInput.links_physics;
    let committedSoilKg = 0;
    let capacityMJ = 0;
    if (stage?.v3 && typeof stage.v3.getMachineSnapshot === 'function') {
      try {
        const snap = stage.v3.getMachineSnapshot(id);
        pos ??= snap.state?.pos ? [snap.state.pos[0], snap.state.pos[1]] : [0, 0];
        battery_mJ ??= snap.battery_mJ;
        heading ??= snap.state?.heading ?? 0;
        site ??= snap.siteId;
        design ??= snap.spec?.design;
        links_physics ??= snap.spec?.v3?.links_physics;
        if ((design === undefined || links_physics === undefined) && snap.thing?.design_id && store && typeof store.design === 'function') {
          try {
            const row = store.design(snap.thing.design_id, snap.thing.owner?.id);
            if (row?.json && design === undefined) {
              const parsed = typeof row.json === 'string' ? JSON.parse(row.json) : row.json;
              if (parsed?.format === 'adf/1') design = parsed;
            }
            if (row?.stats_json && links_physics === undefined) {
              const st = typeof row.stats_json === 'string' ? JSON.parse(row.stats_json) : row.stats_json;
              if (Array.isArray(st?.v3?.links_physics)) links_physics = st.v3.links_physics;
            }
          } catch { /* keep fallback spec */ }
        }
        committedSoilKg = committedSoilOf(snap);
        if (Number.isFinite(snap.spec?.battery_Wh) && snap.spec.battery_Wh > 0) capacityMJ = Math.floor(snap.spec.battery_Wh * 3_600_000);
      } catch { /* machine may not exist in test-only mock stage */ }
    }
    const control = controlForOpen(id);
    return {
      ...machineInput,
      id,
      pos: pos ?? [0, 0],
      heading: heading ?? 0,
      battery_mJ: battery_mJ ?? 500 * 3_600_000,
      control_mode: machineModes.get(id) ?? machineInput.control_mode ?? 'stock_firmware',
      committed_soil_kg: committedSoilKg,
      ...(capacityMJ > 0 && { battery_capacity_mJ: capacityMJ }),
      ...(control && { control }),
      site,
      ...(design !== undefined && { design }),
      ...(links_physics !== undefined && { links_physics }),
    };
  }

  /** Soil the world has committed for a machine (its v3 payload), 0 when none. */
  function committedSoilOf(snap) {
    const p = snap?.thing?.state?.v3_payload ?? snap?.state?.v3_payload;
    const kg = p && typeof p === 'object' ? p.soil_kg : undefined;
    return Number.isFinite(kg) && kg > 0 ? kg : 0;
  }

  /**
   * The worker counts `soil_kg` from zero in a freshly built bubble, while the world merges
   * the reported payload over the committed one. A bubble built without a worker snapshot
   * (new, or rebuilt after a refused checkpoint) keeps the committed soil as a base that is
   * added to what its worker reports, so a rebuild never shrinks or forgets the load.
   */
  function payloadWithBase(bubble, machineId, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const base = bubble?.soil_base?.get(machineId) ?? 0;
    if (!(base > 0) || !Number.isFinite(payload.soil_kg)) return payload;
    return { ...payload, soil_kg: Math.round((base + payload.soil_kg) * 10_000) / 10_000 };
  }

  /** Sample the site's authoritative terrain + voxels around `pos` for a new bubble, or null. */
  function seedTerrain(site, pos, halfExtentM = null) {
    if (typeof stage?.v3?.getTerrainPatch !== 'function' || !Array.isArray(pos)) return null;
    try {
      const patch = halfExtentM > 0
        ? stage.v3.getTerrainPatch(site, pos[0], pos[1], halfExtentM)
        : stage.v3.getTerrainPatch(site, pos[0], pos[1]);
      const cfg = terrainPatchToWorkerCfg(patch);
      if (!cfg) return null;
      const origin = Array.isArray(patch.origin) && patch.origin.length >= 2
        && Number.isFinite(patch.origin[0]) && Number.isFinite(patch.origin[1])
        ? [patch.origin[0], patch.origin[1]]
        : [pos[0], pos[1]];
      return { terrain: cfg, center: origin };
    } catch (err) {
      events.emit('bubble_error', { site, error: `terrain_seed_failed: ${String(err?.message ?? err)}` });
      return null;
    }
  }

  /** Mean [x, z] of open specs (`pos: [x, z]`), or null. */
  function centroidOf(specs) {
    const pts = specs.map((m) => m?.pos).filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (!pts.length) return null;
    return [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];
  }

  /** A bubble of one machine keeps the world's default patch; more get room to spread. */
  const patchHalfFor = (count) => (count > 1 ? CL.multi_patch_half_m : null);

  /** Where a bubble member is, [x, z]: its last receipt, else its open spec. */
  function machineXZ(bubble, id) {
    const st = bubble?.machine_states?.get(id);
    if (Array.isArray(st?.root_pos) && st.root_pos.length >= 3 && Number.isFinite(st.root_pos[0]) && Number.isFinite(st.root_pos[2])) {
      return [st.root_pos[0], st.root_pos[2]];
    }
    const spec = bubble?.machine_specs?.find((m) => m.id === id);
    return Array.isArray(spec?.pos) && Number.isFinite(spec.pos[0]) && Number.isFinite(spec.pos[1]) ? [spec.pos[0], spec.pos[1]] : null;
  }

  const memberPoints = (bubble, ids = bubble.machines) => ids
    .map((id) => ({ id, pos: machineXZ(bubble, id) }))
    .filter((p) => p.pos);

  /** Whether a machine is simulated in a running bubble (so it is not a parked proxy anywhere). */
  function liveElsewhere(id) {
    if (pendingWakes.has(id)) return true;
    const b = bubbles.get(machineToBubble.get(id));
    return Boolean(b && b.status === 'active');
  }

  /**
   * Static proxies for the site's vehicles on a bubble's patch that the bubble does not simulate:
   * on the ground, not flying, not live in another bubble (those merge instead). Nearest first.
   */
  function parkedProxiesFor(site, center, terrain, liveIds) {
    if (typeof stage?.v3?.siteThings !== 'function' || !Array.isArray(center)) return [];
    const half = Number(terrain?.size_m) > 0 ? Number(terrain.size_m) / 2 : 16;
    const live = new Set(liveIds);
    let rows;
    try { rows = stage.v3.siteThings(site) ?? []; } catch { return []; }
    const out = [];
    for (const row of rows) {
      const thing = row?.thing;
      if (!thing || thing.kind !== 'machine' || thing.inFlight || live.has(thing.id) || liveElsewhere(thing.id)) continue;
      const pos = row.state?.pos;
      if (!Array.isArray(pos) || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
      const size = parkedFootprint(row.spec);
      if (!size) continue;
      const reach = Math.hypot(size[0], size[2]) / 2;
      if (Math.abs(pos[0] - center[0]) > half + reach || Math.abs(pos[1] - center[1]) > half + reach) continue;
      const proxy = parkedProxy({ id: thing.id, pos: [pos[0], pos[1]], heading: row.state?.heading ?? 0, size });
      if (proxy) out.push({ proxy, d: Math.hypot(pos[0] - center[0], pos[1] - center[1]) });
    }
    out.sort((a, b) => a.d - b.d || (a.proxy.id < b.proxy.id ? -1 : 1));
    return out.slice(0, CL.max_parked).map((o) => o.proxy);
  }

  function openBubble(args = {}) {
    const bid = args.bubbleId || `${args.site || 'jezero'}-b-${randomUUID().slice(0, 8)}`;
    // Two opens of one bubble (two machines of a hibernated bubble waking together) share one RPC.
    const inFlight = pendingOpens.get(bid);
    if (inFlight) return inFlight;
    const p = doOpenBubble({ ...args, bubbleId: bid }).finally(() => {
      if (pendingOpens.get(bid) === p) pendingOpens.delete(bid);
    });
    pendingOpens.set(bid, p);
    return p;
  }

  async function doOpenBubble({
    bubbleId,
    site = 'jezero',
    center = null,
    machines = [],
    arch = null,
    terrain = {},
    seed = 0,
    paceRealtime,
    preferWorkerId = null,
  }) {
    const bid = bubbleId;
    const existing = bubbles.get(bid);

    // Enforce arch pinning on existing/hibernated bubbles
    const requiredArch = existing?.arch || arch || null;
    if (existing && existing.status === 'active') {
      if (arch && arch !== existing.arch) {
        throw new Error(`arch_mismatch: bubble ${bid} is pinned to ${existing.arch}, cannot open on ${arch}`);
      }
      existing.last_activity_ms = now();
      return existing;
    }

    const worker = selectWorker({ pinnedArch: requiredArch, preferWorkerId: preferWorkerId ?? existing?.worker_id ?? null });
    if (!worker) {
      throw new Error(
        requiredArch
          ? `no_online_worker_for_arch:${requiredArch}`
          : 'no_online_physics_worker'
      );
    }
    const asked = machines.length > 0 ? machines.map((m) => (typeof m === 'string' ? m : m.id)) : existing?.machines ?? [];
    if (isHeld(asked, bid)) throw outOfReach();

    // A bubble whose worker state diverged from the world (a refused checkpoint), whose
    // machine membership changed, or that has no snapshot to restore is rebuilt from
    // authoritative machine snapshots and terrain on a fresh receipt chain.
    let machineSpecs;
    if (machines.length > 0) machineSpecs = machines.map(buildMachineOpenSpec);
    else if (existing?.resync || (existing && !existing.snapshot)) machineSpecs = existing.machines.map((id) => buildMachineOpenSpec(id));
    else machineSpecs = (existing?.machine_specs || []).map(buildMachineOpenSpec);
    const sameMembers = Boolean(existing)
      && machineSpecs.length === existing.machines.length
      && machineSpecs.every((m, i) => m.id === existing.machines[i]);
    const resync = Boolean(existing?.resync) || (Boolean(existing) && (!sameMembers || !existing.snapshot));
    const resolvedSite = site || machineSpecs[0]?.site || existing?.site || 'jezero';
    let resolvedCenter = center || (!resync && existing?.center) || centroidOf(machineSpecs) || [0, 0];
    let resolvedTerrain = Object.keys(terrain).length > 0 ? terrain : (!resync && existing?.terrain) || {};
    if (resync && Object.keys(terrain).length === 0) {
      const seeded = seedTerrain(resolvedSite, resolvedCenter, patchHalfFor(machineSpecs.length));
      if (seeded) {
        resolvedTerrain = seeded.terrain;
        resolvedCenter = seeded.center;
      }
    }
    const tStartMs = resync ? now() : (existing?.last_t_ms ?? now());

    const resolvedPace = paceRealtime !== undefined ? paceRealtime : existing?.pace_realtime;
    const openMsg = {
      type: 'bubble_open',
      bubble_id: bid,
      site: resolvedSite,
      arch: worker.arch,
      center: resolvedCenter,
      terrain: resolvedTerrain,
      seed: existing?.seed ?? seed,
      t_start_ms: tStartMs,
      machines: machineSpecs,
      ...(!resync && existing?.snapshot ? { snapshot: existing.snapshot } : {}),
      ...(resolvedPace !== undefined ? { pace_realtime: resolvedPace } : {}),
    };
    // Vehicles nearby that this bubble does not simulate stand in it as static boxes.
    const parked = parkedProxiesFor(resolvedSite, resolvedCenter, resolvedTerrain, machineSpecs.map((m) => m.id));
    if (parked.length) openMsg.parked = parked;

    // Capture each machine's generation and restore state before awaiting the worker RPC:
    // if a machine launches/lands or a queued receipt settles while bubble_open is in flight,
    // this open must never overwrite a newer binding, drop a 409 refusal, or lose a soil delta.
    const startGens = new Map(machineSpecs.map((m) => [m.id, generationOf(m.id)]));
    const restored = Boolean(openMsg.snapshot);
    const openSnapshotReset = Boolean(existing?.chain_reset);
    const openSnapshotAdj = new Map();
    if (restored && Array.isArray(openMsg.snapshot?.machines)) {
      for (const sm of openMsg.snapshot.machines) {
        if (sm && typeof sm.id === 'string') {
          openSnapshotAdj.set(sm.id, Number.isFinite(sm.soil_adjust_kg) ? sm.soil_adjust_kg : 0);
        }
      }
    }

    // Receipts can race the bubble_opened reply; hold them until the bubble is registered.
    openingBubbles.set(bid, { worker_id: worker.worker_id, restored, buffered: [] });
    let reply;
    worker.opening += 1;
    try {
      reply = await sendRpc(worker, openMsg).finally(() => { worker.opening -= 1; });
      if (reply.arch && reply.arch !== worker.arch) {
        throw new Error(`worker_arch_mismatch: expected ${worker.arch}, got ${reply.arch}`);
      }
      const { stopped } = openingBubbles.get(bid) ?? {};
      if (stopped !== undefined) throw Object.assign(new Error(`bubble stopped as it opened: ${stopped}`), { stopped: true });
    } catch (err) {
      openingBubbles.delete(bid);
      // Sent, but never answered: the worker may have opened it all the same. Or it did, and the bubble has
      // stopped: the worker keeps a dead one until told to drop it, and would answer the next open with it.
      if (err.unanswered || err.stopped) {
        hold(worker, bid, machineSpecs.map((m) => m.id));
        if (existing) existing.resync = true; // (it may have run on from the snapshot)
      }
      if (err.unanswered) worker.unansweredOpens.add(bid);
      if (err.stopped) reclaim(worker);
      if (restored && existing && bubbles.get(bid) === existing && existing.status === 'hibernated'
        && existing.snapshot?.machines && existing.soil_adjust_target?.size) {
        const appliedIds = applySoilTargetsToSnapshot(existing, existing.soil_adjust_target);
        if (existing.soil_adjust_sent) {
          for (const mid of appliedIds) {
            const target = existing.soil_adjust_target.get(mid);
            if (Number.isFinite(target)) {
              const prevSent = existing.soil_adjust_sent.get(mid) ?? 0;
              existing.soil_adjust_sent.set(mid, Math.min(prevSent, target));
            }
          }
        }
      }
      throw err;
    }
    worker.unansweredOpens.delete(bid);
    const openingState = openingBubbles.get(bid);
    const buffered = openingState?.buffered ?? [];
    openingBubbles.delete(bid);

    const staleIds = new Set(machineSpecs.filter((m) => generationOf(m.id) !== startGens.get(m.id)).map((m) => m.id));
    if (staleIds.size > 0 && staleIds.size === machineSpecs.length) {
      // Every machine in this open was detached while bubble_open was in flight: shut down the
      // worker's bubble directly without touching bubbles, machineToBubble, or buffered receipts,
      // so a newer destination binding cannot be overwritten or erased.
      // (Held meanwhile, and until the worker is back if it never answers: they may be wanted elsewhere already.)
      hold(worker, bid, [...staleIds]);
      await sendRpc(worker, { type: 'bubble_hibernate', bubble_id: bid }).then(() => worker.held.delete(bid), (err) => { if (!err.unanswered) worker.held.delete(bid); });
      if (existing && bubbles.get(bid) === existing && existing.machines.every((id) => staleIds.has(id))) {
        for (const id of existing.machines) {
          if (machineToBubble.get(id) === bid) machineToBubble.delete(id);
        }
        bubbles.delete(bid);
        lastCheckpoints.delete(existing.chain_id);
      }
      throw detachedError();
    }

    const liveSpecs = staleIds.size > 0 ? machineSpecs.filter((m) => !staleIds.has(m.id)) : machineSpecs;
    const resetChain = Boolean(resync || openSnapshotReset || existing?.chain_reset);
    const chainId = (!resetChain && existing?.chain_id) ? existing.chain_id : `${bid}#${++nextChainId}`;
    if (resetChain && existing?.chain_id) lastCheckpoints.delete(existing.chain_id);
    worker.active_bubbles += 1;
    // A worker restored from its own snapshot already carries the soil it counted; a fresh
    // one starts at zero and is offset by what the world has committed right now.
    const divergedDuringOpen = Boolean(restored && (existing?.resync || existing?.diverged));
    const soilBase = new Map();
    for (const m of liveSpecs) {
      const kept = restored ? existing?.soil_base?.get(m.id) : undefined;
      // Only a machine the snapshot already holds carries its count in the worker; one added
      // on this open (or a fresh rebuild) starts at zero there and keeps the world's live
      // committed soil as its base so a queued dig settling mid-open is never erased.
      const inSnapshot = restored && Boolean(existing?.machines?.includes(m.id));
      const liveSnap = !inSnapshot ? snapshotOf(m.id) : null;
      const liveCommittedSoil = liveSnap ? committedSoilOf(liveSnap) : undefined;
      soilBase.set(m.id, kept ?? (inSnapshot ? 0 : (Number.isFinite(liveCommittedSoil) ? liveCommittedSoil : (m.committed_soil_kg ?? 0))));
    }
    const entry = {
      bubble_id: bid,
      chain_id: chainId,
      site: resolvedSite,
      center: resolvedCenter,
      arch: worker.arch, // Permanently pinned for this bubble's lifetime!
      worker_id: worker.worker_id,
      model_hash: reply.model_hash,
      terrain_patch_hash: reply.terrain_patch_hash || null,
      terrain: openMsg.terrain,
      seed: openMsg.seed,
      pace_realtime: resolvedPace,
      status: 'active',
      resync: staleIds.size > 0 || divergedDuringOpen,
      ...(divergedDuringOpen && existing?.diverged ? { diverged: true } : {}),
      ...(divergedDuringOpen && existing?.pinned?.size ? { pinned: new Map(existing.pinned) } : {}),
      recentering: false,
      machines: liveSpecs.map((m) => m.id),
      machine_specs: liveSpecs,
      machine_states: existing?.machine_states || new Map(),
      soil_base: soilBase,
      soil_adjust_target: restored ? new Map(existing?.soil_adjust_target || []) : new Map(),
      soil_adjust_ack: restored ? new Map(openSnapshotAdj) : new Map(),
      soil_adjust_sent: restored ? new Map(openSnapshotAdj) : new Map(),
      last_activity_ms: now(),
      last_t_ms: restored ? Math.max(tStartMs, existing?.last_t_ms ?? 0) : tStartMs,
      snapshot: null,
      parked: parked.map((p) => p.id),
      parked_pos: new Map(parked.map((p) => [p.id, p.pos])),
      // The split dwell survives a rebuild of the same machines (a recenter).
      split_since: sameMembers ? existing?.split_since ?? null : null,
      reshaping: null,
    };
    bubbles.set(bid, entry);
    for (const m of liveSpecs) {
      machineToBubble.set(m.id, bid);
      if (!machineModes.has(m.id)) machineModes.set(m.id, m.control_mode);
    }
    if (staleIds.size > 0) {
      for (const id of staleIds) {
        entry.machine_states.delete(id);
        entry.soil_base.delete(id);
        entry.soil_adjust_target?.delete(id);
        entry.soil_adjust_ack?.delete(id);
        entry.soil_adjust_sent?.delete(id);
      }
      await hibernateBubble(bid).catch(() => {});
      return entry;
    }
    if (divergedDuringOpen) {
      // A queued receipt was refused/failed while bubble_open restored the stale snapshot:
      // immediately park with resync=true so no pose from the refused run can commit, and
      // rebuild directly from the authoritative world if any non-blocked machine is still driven.
      const workerBefore = new Map(entry.machines.map((id) => [id, existing?.worker_id ?? entry.worker_id]));
      await hibernateBubble(bid).catch(() => {});
      const stillDriven = () => anyDriving(entry.machines.filter((id) => !blockStates.get(id)?.blocked));
      if (!closed && bubbles.get(bid) === entry && entry.status === 'hibernated' && stillDriven()) {
        await drainChains([...new Set([existing?.chain_id, entry.chain_id].filter(Boolean))]);
        if (!closed && bubbles.get(bid) === entry && entry.status === 'hibernated' && stillDriven()) {
          const reopened = await doOpenBubble({
            bubbleId: bid,
            site: entry.site,
            arch: entry.arch,
            preferWorkerId: entry.worker_id,
          });
          dropMovedHandles(reopened.machines, workerBefore, reopened);
          resumeGoals(reopened);
          return reopened;
        }
      }
      return entry;
    }
    if (restored) {
      for (const mid of entry.machines) {
        const target = entry.soil_adjust_target.get(mid) ?? 0;
        const sent = entry.soil_adjust_sent.get(mid) ?? 0;
        if (target < sent - 1e-4) {
          sendBubbleMachineUpdate(entry, worker, mid, {
            soilTarget: target,
            soilDelta: Math.round((target - sent) * 10_000) / 10_000,
          });
        }
      }
    }
    dropMovedHandles(entry.machines, null, entry);
    events.emit('bubble_opened', entry);
    for (const id of entry.machines) refreshProxiesOf(id, entry);
    // A machine boxed in here that came alive while this open was in flight is a ghost: rebuild.
    if (entry.parked.some((pid) => bubbles.get(machineToBubble.get(pid))?.status === 'active' && machineToBubble.get(pid) !== bid)) {
      const pid = entry.parked.find((id) => bubbles.get(machineToBubble.get(id))?.status === 'active' && machineToBubble.get(id) !== bid);
      queueMicrotask(() => refreshProxiesOf(pid, null));
    }
    for (const receipt of buffered) {
      try {
        handleCheckpoint(receipt, { worker });
      } catch (err) {
        events.emit('checkpoint_error', { bubble_id: bid, error: err });
      }
    }
    return entry;
  }

  function stopProgramInSnapshot(bubble, machineId) {
    const snapMachine = bubble?.snapshot?.machines?.find((m) => m.id === machineId);
    if (snapMachine?.program && typeof snapMachine.program === 'object') {
      snapMachine.program = { ...snapMachine.program, active: false, stopped_reason: 'stopped' };
      snapMachine.program_cmd = {};
      if (snapMachine.control_mode === 'program') snapMachine.control_mode = 'brake_hold';
      bubble.chain_reset = true;
      return true;
    }
    return false;
  }

  function applySoilTargetsToSnapshot(bubble, targets) {
    const applied = new Set();
    if (!bubble?.snapshot?.machines || !targets?.size) return applied;
    for (const [mid, target] of targets) {
      if (!Number.isFinite(target)) continue;
      const snapMachine = bubble.snapshot.machines.find((sm) => sm.id === mid);
      if (snapMachine && typeof snapMachine.payload_soil_kg === 'number') {
        const prevAdj = Number.isFinite(snapMachine.soil_adjust_kg) ? snapMachine.soil_adjust_kg : 0;
        if (target < prevAdj - 1e-9) {
          const delta = Math.round((target - prevAdj) * 10_000) / 10_000;
          snapMachine.payload_soil_kg = Math.round(Math.max(0, snapMachine.payload_soil_kg + delta) * 10_000) / 10_000;
          snapMachine.soil_adjust_kg = Math.round(target * 10_000) / 10_000;
          bubble.chain_reset = true;
        }
        applied.add(mid);
      }
    }
    return applied;
  }

  function sendBubbleMachineUpdate(targetBubble, worker, machineId, { battery_mJ, soilTarget, soilDelta } = {}) {
    const hasBattery = battery_mJ !== undefined;
    const hasTarget = soilTarget !== null && soilTarget !== undefined && Number.isFinite(soilTarget);
    const hasDelta = soilDelta !== null && soilDelta !== undefined && Number.isFinite(soilDelta) && Math.abs(soilDelta) > 1e-9;
    if (!worker || (!hasBattery && !hasTarget && !hasDelta)) return;
    if (hasTarget) {
      const prev = targetBubble.soil_adjust_sent?.get(machineId) ?? 0;
      targetBubble.soil_adjust_sent?.set(machineId, Math.min(prev, soilTarget));
    }
    sendRpc(worker, {
      type: 'bubble_machine_update',
      bubble_id: targetBubble.bubble_id,
      machine_id: machineId,
      ...(hasBattery ? { battery_mJ } : {}),
      ...(hasTarget ? { soil_adjust_target_kg: soilTarget } : {}),
      ...(hasDelta ? { payload_soil_delta_kg: soilDelta } : {}),
    }).catch(() => {
      // Reset sent back to the last worker-echoed ack so the next receipt retries the
      // idempotent absolute target (safe even if the worker already applied the update).
      if (hasTarget && targetBubble.soil_adjust_sent) {
        const echoed = targetBubble.soil_adjust_ack?.get(machineId) ?? 0;
        targetBubble.soil_adjust_sent.set(machineId, echoed);
      }
    });
  }

  function syncSoilAdjustFromReceipt(targetBubble, m) {
    if (!targetBubble) return { target: 0, sent: 0, applied: 0, unappliedTarget: 0 };
    const applied = Number.isFinite(m.ext?.soil_adjust_kg) ? m.ext.soil_adjust_kg : 0;
    const prevAck = targetBubble.soil_adjust_ack?.get(m.id) ?? 0;
    const ack = Math.min(prevAck, applied);
    if (ack < prevAck) targetBubble.soil_adjust_ack?.set(m.id, ack);
    let target = targetBubble.soil_adjust_target?.get(m.id) ?? 0;
    let sent = targetBubble.soil_adjust_sent?.get(m.id) ?? 0;
    if (ack < target) {
      target = ack;
      targetBubble.soil_adjust_target?.set(m.id, target);
    }
    if (ack < sent) {
      sent = ack;
      targetBubble.soil_adjust_sent?.set(m.id, sent);
    }
    const unappliedTarget = Math.min(0, Math.round((target - applied) * 10_000) / 10_000);
    return { target, sent, applied, unappliedTarget };
  }

  function adjustedPayloadForSettle(bubble, targetBubble, m) {
    const raw = payloadWithBase(bubble, m.id, m.payload);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Number.isFinite(raw.soil_kg)) return raw;
    const { unappliedTarget } = syncSoilAdjustFromReceipt(targetBubble, m);
    if (!(unappliedTarget < -1e-9)) return raw;
    const base = targetBubble?.soil_base?.get(m.id) ?? bubble?.soil_base?.get(m.id) ?? 0;
    const adjusted = Math.round(Math.max(base, raw.soil_kg + unappliedTarget) * 10_000) / 10_000;
    return { ...raw, soil_kg: adjusted };
  }

  async function hibernateBubble(bubbleId) {
    const entry = bubbles.get(bubbleId);
    if (!entry || entry.status !== 'active') return { ok: false, reason: 'not_active' };
    const worker = workers.get(entry.worker_id);
    entry.status = 'hibernated';
    const done = (async () => {
      if (worker) {
        worker.active_bubbles = Math.max(0, worker.active_bubbles - 1);
        try {
          const reply = await sendRpc(worker, { type: 'bubble_hibernate', bubble_id: bubbleId });
          if (reply?.snapshot && !entry.resync) {
            entry.snapshot = reply.snapshot;
            if (entry.stoppedPrograms?.size) {
              for (const mid of entry.stoppedPrograms) stopProgramInSnapshot(entry, mid);
              entry.stoppedPrograms.clear();
            }
            if (entry.soil_adjust_target?.size) {
              const appliedIds = applySoilTargetsToSnapshot(entry, entry.soil_adjust_target);
              if (entry.soil_adjust_sent) {
                for (const mid of appliedIds) {
                  const target = entry.soil_adjust_target.get(mid);
                  if (Number.isFinite(target)) {
                    const prevSent = entry.soil_adjust_sent.get(mid) ?? 0;
                    entry.soil_adjust_sent.set(mid, Math.min(prevSent, target));
                  }
                }
              }
            }
          }
          if (reply?.final_checkpoint) {
            handleCheckpoint(reply.final_checkpoint, { worker, bubble: entry });
          }
        } catch (err) {
          if (err.unanswered) hold(worker, bubbleId, entry.machines);
          events.emit('bubble_error', { bubble_id: bubbleId, error: String(err?.message ?? err) });
        }
      }
      if (entry.resync) entry.snapshot = null;
      events.emit('bubble_hibernated', entry);
    })();
    entry.hibernating = done;
    try {
      await done;
    } finally {
      if (entry.hibernating === done) entry.hibernating = null;
    }
    return { ok: true, bubble_id: bubbleId, arch: entry.arch, status: entry.status };
  }

  const RECENTER_MARGIN_M = 4.0;

  function posNearPatchEdge(bubble, x, z) {
    if (!bubble || bubble.terrain?.kind !== 'site' || typeof stage?.v3?.getTerrainPatch !== 'function') return false;
    const halfM = Number(bubble.terrain?.size_m) * 0.5;
    if (!(halfM > 4) || !Array.isArray(bubble.center) || bubble.center.length < 2) return false;
    const [cx, cz] = bubble.center;
    if (!Number.isFinite(cx) || !Number.isFinite(cz) || !Number.isFinite(x) || !Number.isFinite(z)) return false;
    const margin = Math.min(RECENTER_MARGIN_M, halfM * 0.25);
    return Math.max(Math.abs(x - cx), Math.abs(z - cz)) >= halfM - margin;
  }

  /**
   * When an active machine approaches the edge of its site terrain heightfield patch, cleanly
   * hibernate (settling the final checkpoint), rebuild the bubble on a fresh terrain patch
   * centered on the machine's authoritative position, and resume any active program goals.
   */
  async function recenterBubble(bubbleId) {
    const entry = bubbles.get(bubbleId);
    if (closed || !entry || entry.status !== 'active' || entry.recentering || entry.reshaping) return null;
    if (entry.terrain?.kind !== 'site' || typeof stage?.v3?.getTerrainPatch !== 'function') return null;
    const prevCenter = Array.isArray(entry.center) ? [...entry.center] : [0, 0];
    entry.recentering = true;
    entry.resync = true;
    try {
      await hibernateBubble(bubbleId);
      if (closed || bubbles.get(bubbleId) !== entry || entry.machines.length === 0) return null;
      const shouldResume = entry.machines.some((mid) => programGoals.has(mid) || codeDriven(mid)
        || (activeCtrlHandles.get(mid)?.size ?? 0) > 0
        || machineModes.get(mid) === 'external_ws'
        || machineModes.get(mid) === 'manual_drive');
      if (!shouldResume) return null;
      const workerBefore = new Map(entry.machines.map((id) => [id, entry.worker_id]));
      const reopened = await openBubble({
        bubbleId,
        site: entry.site,
        arch: entry.arch,
        paceRealtime: entry.pace_realtime,
      });
      dropMovedHandles(reopened.machines, workerBefore, reopened);
      events.emit('bubble_recentered', {
        bubble_id: bubbleId,
        site: reopened.site,
        prev_center: prevCenter,
        center: reopened.center,
      });
      for (const mid of reopened.machines) {
        const goal = programGoals.get(mid);
        if (goal) dispatchProgramGoal(goal);
      }
      return reopened;
    } catch (err) {
      events.emit('bubble_error', { bubble_id: bubbleId, error: `recenter_failed: ${String(err?.message ?? err)}` });
      return null;
    } finally {
      entry.recentering = false;
      const cur = bubbles.get(bubbleId);
      if (cur) cur.recentering = false;
    }
  }

  // ------------------------------------------------------------------
  // Shared bubbles: machines near each other run in one scene and collide
  // ------------------------------------------------------------------

  /** Whether any of these machines is being driven (a program step, a live controller, a hand-driving mode). */
  function anyDriving(ids) {
    return ids.some((mid) => programGoals.has(mid) || codeDriven(mid)
      || (activeCtrlHandles.get(mid)?.size ?? 0) > 0
      || machineModes.get(mid) === 'external_ws'
      || machineModes.get(mid) === 'manual_drive');
  }

  /**
   * The running bubble at `site` that machines at `points` should join: one with a member
   * within the merge radius and room for `count` more. Nearest first. Null when none.
   */
  function mergeTargetFor(site, points, count, excludeBid) {
    if (!points.length) return null;
    let best = null, bestGap = Infinity;
    for (const b of bubbles.values()) {
      if (b.bubble_id === excludeBid || b.site !== site || b.status !== 'active' || b.reshaping || b.recentering) continue;
      if (b.machines.length + count > CL.max_machines) continue;
      const theirs = memberPoints(b);
      const gap = gapBetween(points, theirs);
      if (gap <= CL.merge_radius_m && gap < bestGap && fitsPatch([...theirs, ...points])) {
        best = b;
        bestGap = gap;
      }
    }
    return best;
  }

  /** Whether points fit one shared bubble's patch round their centroid, with the recenter margin to spare. */
  function fitsPatch(points) {
    if (points.length < 2) return true;
    const cx = points.reduce((a, p) => a + p.pos[0], 0) / points.length;
    const cz = points.reduce((a, p) => a + p.pos[1], 0) / points.length;
    const room = CL.multi_patch_half_m - RECENTER_MARGIN_M - 2;
    return points.every((p) => Math.abs(p.pos[0] - cx) <= room && Math.abs(p.pos[1] - cz) <= room);
  }

  /**
   * Wait (bounded) for receipts of retiring runs still queued behind a 503, so a rebuilt bubble
   * is seeded from a world that already has them: a late retry must not move a rebuilt machine back.
   */
  async function drainChains(chainIds, timeoutMs = 10_000) {
    const deadline = now() + timeoutMs;
    const waiting = () => chainIds.some((c) => pendingSettles.get(c)?.length);
    while (!closed && waiting()) {
      for (const c of chainIds) if (pendingSettles.get(c)?.length) drainPendingSettles(c);
      if (!waiting() || now() >= deadline) break;
      await new Promise((resolve) => { const tm = setTimeout(resolve, SETTLE_RETRY_MS); tm.unref?.(); });
    }
    return !waiting();
  }

  /** Control sessions on a machine that moved to another worker end, so their clients reconnect there. */
  function dropMovedHandles(ids, workerBefore, bubble) {
    for (const id of ids) {
      const before = workerBefore?.get(id);
      for (const h of [...(activeCtrlHandles.get(id) ?? [])]) {
        const handleWorker = h.worker_id ?? before;
        if (handleWorker === undefined || handleWorker === bubble.worker_id) continue;
        try { h.terminate('bubble_moved'); } catch { /* one bad handle must not keep the others open */ }
      }
    }
  }

  /** After a rebuild: every member with a program step is sent on with it. */
  function resumeGoals(bubble) {
    for (const mid of bubble?.machines ?? []) {
      const goal = programGoals.get(mid);
      if (goal && goal.status !== 'waking' && !blockStates.get(mid)?.blocked) dispatchProgramGoal(goal);
    }
  }

  /**
   * Run `fn` with `bubbles` marked as being reshaped (merged, split, refreshed), so no wake,
   * recenter or second reshape starts on them until it is done.
   */
  function reshape(list, fn) {
    // Marked before `fn` starts, which runs at once (a refused receipt's hibernation begins
    // inside the call that refused it).
    let settle;
    const p = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    for (const b of list) b.reshaping = p;
    (async () => fn())().then(settle.resolve, settle.reject);
    const clear = () => { for (const b of list) if (b.reshaping === p) b.reshaping = null; };
    p.then(clear, clear);
    return p;
  }

  /**
   * Bring `others` (bubbles) and `extraIds` (machines with no running bubble) into `target`:
   * each is hibernated, which settles its last receipt, and `target` is rebuilt from the world
   * with all of them on one patch around their centroid. Program steps go on; control sessions
   * whose machine changed worker are ended so their clients reconnect.
   */
  function mergeBubbles(target, others = [], extraIds = []) {
    const all = [target, ...others];
    // Generations now, before any wait: a machine that launches (or lands) while this merge
    // waits is left where the world has it, and its new binding is never touched.
    const startGens = new Map();
    for (const id of [...all.flatMap((b) => b.machines), ...extraIds]) startGens.set(id, generationOf(id));
    return reshape(all, async () => {
      const workerBefore = new Map();
      for (const b of all) for (const id of b.machines) workerBefore.set(id, b.worker_id);
      for (const b of all) {
        b.resync = true;
        if (b.status === 'active') await hibernateBubble(b.bubble_id);
      }
      // One of them may be on a worker that has just fallen silent. Its machines have to wait for that worker, so
      // nothing is moved: the others are down for a moment and start again by themselves.
      if (all.some((b) => isHeld(b.machines, b.bubble_id))) throw outOfReach();
      if (closed || bubbles.get(target.bubble_id) !== target) throw new Error('merge_target_gone');
      await drainChains(all.map((b) => b.chain_id));
      const ownedBy = new Set(all.map((b) => b.bubble_id));
      const current = (id) => startGens.has(id) && generationOf(id) === startGens.get(id)
        && (!machineToBubble.has(id) || ownedBy.has(machineToBubble.get(id)));
      const ids = [...new Set([...target.machines, ...others.flatMap((b) => b.machines), ...extraIds])].filter(current);
      if (closed || bubbles.get(target.bubble_id) !== target) throw new Error('merge_target_gone');
      for (const b of others) {
        for (const id of b.machines) {
          const st = b.machine_states.get(id);
          if (st && ids.includes(id)) target.machine_states.set(id, st);
          if (machineToBubble.get(id) === b.bubble_id) machineToBubble.delete(id);
        }
        if (bubbles.get(b.bubble_id) === b) {
          bubbles.delete(b.bubble_id);
          lastCheckpoints.delete(b.chain_id);
        }
        b.machines = [];
        b.status = 'merged';
      }
      for (const id of target.machines) if (!ids.includes(id) && machineToBubble.get(id) === target.bubble_id) machineToBubble.delete(id);
      for (const id of ids) machineToBubble.set(id, target.bubble_id);
      target.machines = ids;
      target.machine_specs = target.machine_specs.filter((m) => ids.includes(m.id));
      if (!ids.length) {
        bubbles.delete(target.bubble_id);
        lastCheckpoints.delete(target.chain_id);
        throw detachedError();
      }
      const reopened = await openBubble({
        bubbleId: target.bubble_id,
        site: target.site,
        arch: target.arch,
        machines: ids.map((id) => ({ id })),
        paceRealtime: target.pace_realtime,
        preferWorkerId: target.worker_id,
      });
      events.emit('bubble_merged', {
        bubble_id: reopened.bubble_id, site: reopened.site, machines: [...reopened.machines],
        absorbed: others.map((b) => b.bubble_id), joined: extraIds.filter((id) => ids.includes(id)),
      });
      dropMovedHandles(reopened.machines, workerBefore, reopened);
      resumeGoals(reopened);
      return reopened;
    });
  }

  /**
   * Split `bubble` into `groups` (lists of member ids): it is hibernated, keeps the largest
   * group, and each other group that is being driven gets a bubble of its own; a group no one
   * drives is left parked (unbound), to stand as a proxy in its neighbours' bubbles.
   */
  function splitBubble(bubble, groups) {
    return reshape([bubble], async () => {
      const workerBefore = new Map(bubble.machines.map((id) => [id, bubble.worker_id]));
      bubble.resync = true;
      if (bubble.status === 'active') await hibernateBubble(bubble.bubble_id);
      if (closed || bubbles.get(bubble.bubble_id) !== bubble) return null;
      await drainChains([bubble.chain_id]);
      if (closed || bubbles.get(bubble.bubble_id) !== bubble) return null;
      const sorted = [...groups].map((g) => g.filter((id) => bubble.machines.includes(id))).filter((g) => g.length)
        .sort((a, b) => b.length - a.length);
      if (!sorted.length) return null;
      const [keep, ...rest] = sorted;
      bubble.split_since = null;
      events.emit('bubble_split', { bubble_id: bubble.bubble_id, site: bubble.site, groups: sorted.map((g) => [...g]) });
      // Every member stays bound to this (reshaping) bubble until its own way on is settled, so
      // a wake meanwhile waits for the split instead of opening the machine a second time.
      const opened = [];
      for (const group of rest) {
        const driven = anyDriving(group);
        for (const id of group) {
          bubble.machine_states.delete(id);
          bubble.soil_base?.delete(id);
        }
        bubble.machines = bubble.machines.filter((id) => !group.includes(id));
        bubble.machine_specs = bubble.machine_specs.filter((m) => !group.includes(m.id));
        if (driven) {
          try {
            opened.push(await openBubble({
              site: bubble.site, paceRealtime: bubble.pace_realtime,
              machines: group.map((id) => ({ id })), preferWorkerId: bubble.worker_id,
            }));
            continue;
          } catch (err) {
            // Its program steps wait for the wake sweep.
            events.emit('bubble_error', { bubble_id: bubble.bubble_id, error: `split_open_failed: ${String(err?.message ?? err)}` });
          }
        }
        for (const id of group) if (machineToBubble.get(id) === bubble.bubble_id) machineToBubble.delete(id);
      }
      if (anyDriving(keep)) {
        opened.push(await openBubble({
          bubbleId: bubble.bubble_id, site: bubble.site, arch: bubble.arch, paceRealtime: bubble.pace_realtime,
          machines: keep.map((id) => ({ id })), preferWorkerId: bubble.worker_id,
        }));
      }
      for (const b of opened) {
        dropMovedHandles(b.machines, workerBefore, b);
        resumeGoals(b);
      }
      return opened;
    });
  }

  /**
   * After a receipt settled: merge with a running neighbour that came within the merge radius,
   * or split once the members have been apart long enough. Returns true when it started one.
   */
  function reshapeAfterReceipt(bubble) {
    if (closed || bubble.status !== 'active' || bubble.reshaping || bubble.recentering || bubbles.get(bubble.bubble_id) !== bubble) return false;
    const points = memberPoints(bubble);
    if (bubble.machines.length > 1 && points.length === bubble.machines.length) {
      let groups = clusterByRadius(points, CL.split_radius_m);
      if (!fitsPatch(points)) {
        // Strung out past what one patch holds (a convoy linked machine to machine): split at
        // once, the member farthest from the centroid out first when nothing else separates them.
        if (groups.length < 2) {
          const cx = points.reduce((a, p) => a + p.pos[0], 0) / points.length;
          const cz = points.reduce((a, p) => a + p.pos[1], 0) / points.length;
          const far = points.reduce((best, p) => (Math.hypot(p.pos[0] - cx, p.pos[1] - cz) > Math.hypot(best.pos[0] - cx, best.pos[1] - cz) ? p : best));
          groups = [points.filter((p) => p !== far), [far]];
        }
        splitBubble(bubble, groups.map((g) => g.map((p) => p.id))).catch((err) => {
          events.emit('bubble_error', { bubble_id: bubble.bubble_id, error: `split_failed: ${String(err?.message ?? err)}` });
        });
        return true;
      }
      if (groups.length > 1) {
        const t = now();
        bubble.split_since ??= t;
        let widest = 0;
        for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) widest = Math.max(widest, gapBetween(groups[i], groups[j]));
        if (widest >= CL.hard_split_m || t - bubble.split_since >= CL.split_dwell_ms) {
          splitBubble(bubble, groups.map((g) => g.map((p) => p.id))).catch((err) => {
            events.emit('bubble_error', { bubble_id: bubble.bubble_id, error: `split_failed: ${String(err?.message ?? err)}` });
          });
          return true;
        }
        return false;
      }
      bubble.split_since = null;
    }
    const target = mergeTargetFor(bubble.site, points, bubble.machines.length, bubble.bubble_id);
    if (!target) return false;
    // The bigger bubble absorbs the smaller (the older on a tie), so a convoy does not churn ids.
    const [into, from] = target.machines.length >= bubble.machines.length ? [target, bubble] : [bubble, target];
    mergeBubbles(into, [from]).catch((err) => {
      events.emit('bubble_error', { bubble_id: into.bubble_id, error: `merge_failed: ${String(err?.message ?? err)}` });
    });
    return true;
  }

  /**
   * A parked machine that is a proxy in running bubbles just woke elsewhere: rebuild those
   * bubbles (from their snapshots, so nothing in them stops) without its stale box.
   */
  function refreshProxiesOf(machineId, except) {
    for (const b of bubbles.values()) {
      if (b === except || b.status !== 'active' || b.reshaping || b.recentering || !b.parked?.includes(machineId)) continue;
      reshape([b], async () => {
        const workerBefore = new Map(b.machines.map((id) => [id, b.worker_id]));
        await hibernateBubble(b.bubble_id);
        if (closed || bubbles.get(b.bubble_id) !== b || !anyDriving(b.machines)) return null;
        await drainChains([b.chain_id]);
        if (closed || bubbles.get(b.bubble_id) !== b) return null;
        const reopened = await openBubble({ bubbleId: b.bubble_id, site: b.site, arch: b.arch, preferWorkerId: b.worker_id });
        dropMovedHandles(reopened.machines, workerBefore, reopened);
        resumeGoals(reopened);
        return reopened;
      }).catch((err) => {
        events.emit('bubble_error', { bubble_id: b.bubble_id, error: `proxy_refresh_failed: ${String(err?.message ?? err)}` });
      });
    }
  }

  /**
   * End every control session bound to `machineId`: the upstream worker socket is closed and
   * each client is told through its `onClose(reason, { code })`, so it reconnects wherever the
   * machine is now. Used when a flyer leaves (launch) and lands at another site.
   */
  function closeControlHandles(machineId, reason = 'machine_detached') {
    bumpGeneration(machineId);
    const set = activeCtrlHandles.get(machineId);
    if (!set) return 0;
    let closedCount = 0;
    for (const h of [...set]) {
      try {
        h.terminate(reason);
        closedCount += 1;
      } catch { /* one bad handle must not keep the others open */ }
    }
    activeCtrlHandles.delete(machineId);
    return closedCount;
  }

  async function detachMachine(machineId) {
    bumpGeneration(machineId);
    programGoals.delete(machineId);
    blockStates.delete(machineId);
    // A launch ends code control: nothing runs a program or an actuation in flight.
    machineControl.delete(machineId);
    if (machineModes.get(machineId) === 'program') machineModes.set(machineId, 'brake_hold');
    // Control sockets go first, even with no bubble bound: none may survive a launch.
    const handlesClosed = closeControlHandles(machineId, 'machine_detached');
    const bid = machineToBubble.get(machineId);
    if (!bid) return { ok: true, detached: false, handles_closed: handlesClosed };
    const entry = bubbles.get(bid);
    // The final receipt covers time up to the detach (a launch): it may settle even though
    // the world already has the machine in flight.
    detachedAt.set(machineId, now());
    try {
      if (entry && entry.status === 'active') {
        await hibernateBubble(bid);
      }
    } finally {
      detachedAt.delete(machineId);
    }
    if (machineToBubble.get(machineId) === bid) machineToBubble.delete(machineId);
    if (entry) {
      entry.machines = entry.machines.filter((id) => id !== machineId);
      entry.machine_specs = entry.machine_specs.filter((m) => m.id !== machineId);
      entry.machine_states.delete(machineId);
      entry.snapshot = null;
      if (entry.machines.length === 0 && bubbles.get(bid) === entry) {
        bubbles.delete(bid);
        lastCheckpoints.delete(entry.chain_id);
      }
    }
    events.emit('machine_detached', { machine_id: machineId, bubble_id: bid });
    return { ok: true, detached: true, bubble_id: bid, handles_closed: handlesClosed };
  }

  function wakeMachine(machineId, opts = {}) {
    // Overlapping wakes for one machine share one open, so it never lands in two bubbles.
    // A wake started before a launch or landing is not shared with one started after it.
    const gen = generationOf(machineId);
    const inFlight = pendingWakes.get(machineId);
    if (inFlight && inFlight.gen === gen) return inFlight;
    const p = doWakeMachine(machineId, opts, gen).finally(() => {
      if (pendingWakes.get(machineId) === p) pendingWakes.delete(machineId);
    });
    p.gen = gen;
    pendingWakes.set(machineId, p);
    return p;
  }

  /**
   * A bubble opened for `machineId` after the machine was detached (launched or landed while
   * bubble_open was in flight): take the machine back out so it is not bound at the old site,
   * and hibernate the bubble to be rebuilt from the world. Receipts that still name the machine
   * are refused as strangers, so nothing it did there settles.
   */
  async function dropStaleWake(machineId, bubble) {
    if (!bubble) return;
    if (machineToBubble.get(machineId) === bubble.bubble_id) machineToBubble.delete(machineId);
    if (!bubble.machines.includes(machineId)) return;
    bubble.machines = bubble.machines.filter((id) => id !== machineId);
    bubble.machine_specs = bubble.machine_specs.filter((m) => m.id !== machineId);
    bubble.machine_states.delete(machineId);
    bubble.soil_base?.delete(machineId);
    bubble.soil_adjust_target?.delete(machineId);
    bubble.soil_adjust_ack?.delete(machineId);
    bubble.soil_adjust_sent?.delete(machineId);
    bubble.resync = true;
    bubble.snapshot = null;
    try {
      if (bubble.status === 'active') await hibernateBubble(bubble.bubble_id);
    } finally {
      if (bubble.machines.length === 0 && bubbles.get(bubble.bubble_id) === bubble) {
        bubbles.delete(bubble.bubble_id);
        lastCheckpoints.delete(bubble.chain_id);
      }
    }
  }

  async function doWakeMachine(machineId, opts, gen = generationOf(machineId)) {
    const opened = await openForWake(machineId, opts);
    if (generationOf(machineId) !== gen) {
      await dropStaleWake(machineId, opened).catch(() => {});
      throw detachedError();
    }
    return opened;
  }

  async function openForWake(machineId, opts) {
    const existingBid = machineToBubble.get(machineId);
    if (existingBid) {
      let b = bubbles.get(existingBid);
      // Being merged, split or refreshed: wait for the rebuild, then look again.
      if (b?.reshaping) {
        await b.reshaping.catch(() => {});
        return openForWake(machineId, opts);
      }
      if (b?.hibernating) {
        await b.hibernating.catch(() => {});
        return openForWake(machineId, opts);
      }
      if (b && b.status === 'active') {
        b.last_activity_ms = now();
        return b;
      }
      if (b && b.status === 'hibernated') {
        // Asked before any merge: that puts the running bubble down first, and it could not be opened again.
        if (isHeld(b.machines, b.bubble_id)) throw outOfReach();
        // Waking next to a running bubble: join it rather than ghost through its machines.
        const target = opts.bubbleId ? null : mergeTargetFor(b.site, memberPoints(b), b.machines.length, b.bubble_id);
        if (target) return mergeBubbles(target, [b]);
        const st = b.machine_states?.get(machineId);
        if (st?.root_pos && posNearPatchEdge(b, st.root_pos[0], st.root_pos[2])) {
          b.resync = true;
        }
        if (b.resync || b.chain_reset) await drainChains([b.chain_id]);
        return openBubble({ bubbleId: b.bubble_id, site: b.site, arch: b.arch });
      }
    }
    // Before any terrain is worked out for it, and before it is merged into a running bubble (as above).
    if (!canWake(machineId, opts.arch)) throw new Error('no_online_physics_worker');
    const spec = buildMachineOpenSpec({ id: machineId, ...opts });
    const site = opts.site || spec.site || 'jezero';
    if (!opts.bubbleId && !opts.center && opts.terrain === undefined) {
      const target = mergeTargetFor(site, [{ id: machineId, pos: [spec.pos[0], spec.pos[1]] }], 1, null);
      if (target) return mergeBubbles(target, [], [machineId]);
    }
    let center = opts.center || [spec.pos[0], spec.pos[1]];
    let terrain = opts.terrain;
    if (terrain === undefined) {
      const seeded = seedTerrain(site, [spec.pos[0], spec.pos[1]]);
      if (seeded) {
        terrain = seeded.terrain;
        if (!opts.center) center = seeded.center;
      }
    }
    return openBubble({
      bubbleId: opts.bubbleId,
      site,
      center,
      machines: [spec],
      arch: opts.arch || null,
      terrain: terrain || {},
      paceRealtime: opts.paceRealtime,
    });
  }

  async function sweepIdleBubbles(t = now()) {
    if (!(idleTimeoutMs > 0)) return [];
    const hibernated = [];
    for (const b of bubbles.values()) {
      if (b.status !== 'active') continue;
      const hasCtrlClient = b.machines.some((mid) => (activeCtrlHandles.get(mid)?.size ?? 0) > 0);
      // A machine driving a program step, an adf-ctrl/1 program or a timed actuation is busy
      // however long since anyone touched it.
      if (hasCtrlClient || b.machines.some((mid) => programGoals.has(mid) || codeDriven(mid))) {
        b.last_activity_ms = t;
        continue;
      }
      if (t - b.last_activity_ms >= idleTimeoutMs) {
        await hibernateBubble(b.bubble_id);
        hibernated.push(b.bubble_id);
      }
    }
    return hibernated;
  }

  /**
   * Wake what should be running and is not: a program step whose machine's bubble is
   * hibernated or gone (a refusal, a settle backlog, a failed rebuild or open), and a machine
   * with a live control session whose bubble went down. Each step backs off after a failed
   * wake. Machines given up on as blocked are left parked. Returns the machine ids woken.
   */
  function sweepStalledBubbles(t = now()) {
    if (closed) return [];
    // (Not when this process itself has just been held up: what the workers said meanwhile is still unread.)
    const listening = t - sweptAt < heartbeatTimeoutMs / 2;
    sweptAt = t;
    for (const w of workers.values()) {
      if (w.ws?.readyState !== WebSocket.OPEN) continue;
      if (listening && t - w.last_heartbeat_ms > heartbeatTimeoutMs) {
        // Open, but nothing comes through it any more: closing it here is what starts the way back.
        w.ws.terminate();
        continue;
      }
      reclaim(w);
    }
    const woken = [];
    for (const goal of [...programGoals.values()]) {
      const st = blockStates.get(goal.machineId);
      if (st?.blocked) {
        // Given up on, but the world was busy when told: tell it again.
        if ((goal.next_wake_ms ?? 0) <= t) {
          goal.next_wake_ms = t + WAKE_BACKOFF_MS;
          endProgramGoal(goal, 'failed', () => stage.v3.failPhysicsStep(goal.machineId, st.reason, st.detail, { key: goal.key }), st.reason);
        }
        continue;
      }
      if (goal.status === 'waking') continue;
      const b = bubbles.get(machineToBubble.get(goal.machineId));
      if (b?.reshaping || b?.recentering) continue;
      if (goal.status === 'active' && b?.status === 'active') continue;
      if ((goal.next_wake_ms ?? 0) > t || !canWake(goal.machineId, b?.arch)) continue;
      // Set before the dispatch, so a wake that hangs is not stacked by the next sweep.
      goal.next_wake_ms = t + Math.min(WAKE_BACKOFF_CAP_MS, WAKE_BACKOFF_MS * 2 ** Math.min(10, goal.wake_failures ?? 0));
      woken.push(goal.machineId);
      events.emit('program_step', { machine_id: goal.machineId, key: goal.key, action: goal.action, phase: 'rewake', bubble_status: b?.status ?? null });
      goal.status = 'pending';
      wakeQueue.add(goal);
    }
    while (!closed && wakers < WAKES_AT_ONCE && wakeQueue.size) runWaker();
    for (const [mid, ctl] of machineControl) {
      if (ctl.pending || !codeDriven(mid) || programGoals.has(mid) || pendingWakes.has(mid) || blockStates.get(mid)?.blocked) continue;
      const b = bubbles.get(machineToBubble.get(mid));
      // Hibernated under it, or left unbound by a rebuild that failed to open (a split).
      if (b && (b.status !== 'hibernated' || b.reshaping || b.recentering)) continue;
      if ((ctl.next_wake_ms ?? 0) > t || !canWake(mid, b?.arch)) continue;
      ctl.wake_failures = (ctl.wake_failures ?? 0) + 1;
      ctl.next_wake_ms = t + Math.min(WAKE_BACKOFF_CAP_MS, WAKE_BACKOFF_MS * 2 ** Math.min(10, ctl.wake_failures - 1));
      woken.push(mid);
      wakeMachine(mid).catch((err) => events.emit('bubble_error', { bubble_id: b?.bubble_id ?? null, machine_id: mid, error: `rewake_failed: ${String(err?.message ?? err)}` }));
    }
    for (const [mid, handles] of activeCtrlHandles) {
      if (!handles.size || programGoals.has(mid) || pendingWakes.has(mid) || blockStates.get(mid)?.blocked) continue;
      const b = bubbles.get(machineToBubble.get(mid));
      if (!b || b.status !== 'hibernated' || b.reshaping || b.recentering || !canWake(mid, b.arch)) continue;
      woken.push(mid);
      wakeMachine(mid).catch((err) => events.emit('bubble_error', { bubble_id: b?.bubble_id ?? null, machine_id: mid, error: `rewake_failed: ${String(err?.message ?? err)}` }));
    }
    return woken;
  }

  if (wakeSweepMs > 0) {
    wakeTimer = setInterval(() => {
      try { sweepStalledBubbles(); } catch { /* the next sweep tries again */ }
    }, wakeSweepMs);
    wakeTimer.unref?.();
  }

  if (idleTimeoutMs > 0) {
    const interval = Math.max(1000, Math.min(15_000, Math.floor(idleTimeoutMs / 2)));
    sweepTimer = setInterval(() => {
      sweepIdleBubbles().catch(() => {});
    }, interval);
    sweepTimer.unref?.();
  }

  // ------------------------------------------------------------------
  // Authoritative 1 Hz Checkpoint Settlement (H3)
  // ------------------------------------------------------------------

  const refuseReceipt = (error, errors) => ({ ok: false, error, errors });

  /**
   * Validate and settle one `bubble_checkpoint` receipt. `worker` is the worker entry it
   * arrived from; receipts from any worker other than the bubble's current one, for an
   * unknown bubble, or naming machines that are not members of the bubble are rejected.
   */
  function handleCheckpoint(msg, { worker = null, bubble: explicitBubble = null } = {}) {
    // ACCOUNTING GUARDRAIL: a proving bubble's receipt never reaches the world (no econ_meter,
    // world_voxels or world_things write); its edits go to its proving session alone.
    if (isProvingId(msg?.bubble_id)) return routeProvingCheckpoint(msg, worker);
    const valid = validateCheckpointReceipt(msg);
    if (!valid.ok) {
      return refuseReceipt('invalid_receipt', valid.errors);
    }

    if (!explicitBubble) {
      const opening = openingBubbles.get(msg.bubble_id);
      if (opening && (!worker || opening.worker_id === worker.worker_id)) {
        if (opening.buffered.length < MAX_PENDING_SETTLES) opening.buffered.push(msg);
        return { ok: false, error: 'bubble_opening', deferred: true };
      }
    }
    const bubble = explicitBubble || bubbles.get(msg.bubble_id);
    if (!bubble) {
      events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'unknown_bubble' });
      return refuseReceipt('unknown_bubble', [`no bubble ${msg.bubble_id} on this server`]);
    }
    if (bubble.arch !== msg.arch) {
      return refuseReceipt('arch_mismatch', [`bubble ${msg.bubble_id} is arch-pinned to ${bubble.arch}, received ${msg.arch}`]);
    }
    if (worker && worker.worker_id !== bubble.worker_id) {
      events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'stale_worker', worker_id: worker.worker_id });
      return refuseReceipt('stale_worker', [`bubble ${msg.bubble_id} runs on ${bubble.worker_id}, not ${worker.worker_id}`]);
    }
    const members = new Set(bubble.machines);
    const strangers = msg.machines.map((m) => m.id).filter((id) => !members.has(id));
    if (strangers.length > 0 || new Set(msg.machines.map((m) => m.id)).size !== msg.machines.length) {
      events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'machine_not_in_bubble', machines: strangers });
      return refuseReceipt('machine_not_in_bubble', strangers.length > 0
        ? strangers.map((id) => `machine ${id} is not a member of bubble ${msg.bubble_id}`)
        : ['machine listed twice']);
    }

    // Receipts chain per worker run (chain_id): after the last settled one, or after the last
    // one still waiting to settle, so a retiring bubble's 503 retry never collides with a rebuild.
    const chainKey = bubble.chain_id;
    const queue = pendingSettles.get(chainKey);
    const prev = queue?.length ? queue[queue.length - 1].msg : (lastCheckpoints.get(chainKey) || null);
    const seqCheck = validateCheckpointSequence(prev, msg);
    if (!seqCheck.ok) {
      events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'sequence_violation', errors: seqCheck.errors });
      // A receipt is missing, so no later one can follow on: nothing this bubble does would ever settle
      // again. (The same receipt twice is no such gap.)
      if (worker?.ws && bubble.status === 'active' && msg.final_state_hash !== prev.final_state_hash) restartBubble(worker, bubble);
      return refuseReceipt('sequence_violation', seqCheck.errors);
    }
    // In sequence from the bubble's current worker: its code-control state is true whether or
    // not the world takes this receipt.
    syncControlFromReceipt(msg, bubble);

    // Captured now, so a receipt that waits for a 503 retry keeps its pre-launch allowance.
    const launchedAt = new Map();
    for (const m of msg.machines) {
      if (detachedAt.has(m.id)) launchedAt.set(m.id, Math.max(detachedAt.get(m.id), msg.t_end_ms));
    }
    // A diverged bubble's receipts (its hibernation's final one too) settle energy alone: the
    // worker still counts soil from a dig the world refused.
    const item = {
      msg, bubble, launchedAt, settledIds: new Set(), voxelsSettled: false, results: new Map(), voxels: null,
      energyOnly: Boolean(bubble.diverged),
    };
    if (queue?.length) {
      if (queue.length >= MAX_PENDING_SETTLES) {
        // The world has refused writes for a long time: stop simulating unpaid work. This receipt
        // is dropped, so the worker's snapshot is past what will settle: rebuild from the world.
        bubble.resync = true;
        if (bubble.status === 'active') hibernateBubble(bubble.bubble_id).catch(() => {});
        events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'settle_backlog' });
        return refuseReceipt('settle_backlog', [`${queue.length} receipts already waiting to settle`]);
      }
      queue.push(item);
      return drainPendingSettles(chainKey, item);
    }
    const res = settleReceipt(item);
    if (res.retry) {
      pendingSettles.set(chainKey, [item]);
      scheduleSettleRetry(chainKey);
      return { ok: false, error: res.error, deferred: true };
    }
    return res;
  }

  function scheduleSettleRetry(chainKey) {
    if (closed || settleRetryTimers.has(chainKey)) return;
    const timer = setTimeout(() => {
      settleRetryTimers.delete(chainKey);
      drainPendingSettles(chainKey);
    }, SETTLE_RETRY_MS);
    timer.unref?.();
    settleRetryTimers.set(chainKey, timer);
  }

  /** Settle queued receipts in order; stop at the first that must wait again. */
  function drainPendingSettles(chainKey, want = null) {
    const queue = pendingSettles.get(chainKey);
    if (!queue) return null;
    let wantResult = null;
    while (queue.length > 0) {
      const item = queue[0];
      const res = settleReceipt(item);
      if (res.retry) {
        scheduleSettleRetry(chainKey);
        if (!wantResult && want) wantResult = { ok: false, error: res.error, deferred: true };
        break;
      }
      queue.shift();
      if (item === want) wantResult = res;
      if (!res.ok) break; // settle_failed already cleared the queue and the chain
    }
    if (queue.length === 0 && pendingSettles.get(chainKey) === queue) pendingSettles.delete(chainKey);
    return wantResult;
  }

  function snapshotOf(id) {
    try { return stage?.v3?.getMachineSnapshot?.(id) ?? null; } catch { return null; }
  }

  function worldPosOf(id) {
    const pos = snapshotOf(id)?.state?.pos;
    return Array.isArray(pos) && Number.isFinite(pos[0]) && Number.isFinite(pos[1]) ? [pos[0], pos[1]] : null;
  }

  /** The nearest other thing to `pos` within 12 m, as context for a refusal, or null. */
  function nearestBlocker(site, id, pos) {
    if (typeof stage?.v3?.siteThings !== 'function') return null;
    let best = null;
    try {
      for (const row of stage.v3.siteThings(site) ?? []) {
        const p = row?.state?.pos;
        if (!row?.thing || row.thing.id === id || !Array.isArray(p)) continue;
        const d = Math.hypot(p[0] - pos[0], p[1] - pos[1]);
        if (d <= 12 && (!best || d < best.distance_m)) {
          best = { id: row.thing.id, kind: row.thing.kind, ...(row.thing.name && { name: row.thing.name }), distance_m: Math.round(d * 100) / 100 };
        }
      }
    } catch { return null; }
    return best;
  }

  /**
   * For each machine of a refused receipt whose pose the world will not take: the farthest pose
   * on its way from where the world has it to where the worker put it that the world does take
   * (null: none, it keeps the world's). Null when no pose is refused (the refusal was a voxel write).
   */
  function nudgeRefusedPoses(item, code) {
    if (typeof stage?.v3?.checkLandingSpot !== 'function') return null;
    const { msg, bubble } = item;
    const poses = new Map(), refusals = [];
    for (const m of msg.machines) {
      const snap = snapshotOf(m.id);
      if (!snap) continue;
      const owner = snap.thing?.owner?.id ?? null;
      const check = (p) => {
        try { return stage.v3.checkLandingSpot(bubble.site, owner, p, m.id) ?? { ok: false }; } catch { return { ok: false, reason: 'error' }; }
      };
      const want = [m.root_pos[0], m.root_pos[2]];
      const verdict = check(want);
      if (verdict.ok) continue;
      const from = Array.isArray(snap.state?.pos) ? [snap.state.pos[0], snap.state.pos[1]] : null;
      let best = null;
      if (from && check(from).ok) {
        best = from;
        let lo = 0, hi = 1;
        for (let i = 0; i < 8; i++) {
          const f = (lo + hi) / 2;
          const p = [from[0] + (want[0] - from[0]) * f, from[1] + (want[1] - from[1]) * f];
          if (check(p).ok) { lo = f; best = p; } else hi = f;
        }
      }
      poses.set(m.id, best);
      refusals.push({ id: m.id, code: verdict.reason || code, refused_pos: want, settled_pos: best ?? from, blocker: nearestBlocker(bubble.site, m.id, want) });
    }
    return poses.size ? { poses, refusals } : null;
  }

  /**
   * Count refusals per machine and program step. Progress (a metre or more since the last one)
   * starts the count again; the second refusal without it sends a program step round the
   * blocker once; at MAX_BLOCKED_ATTEMPTS the step fails with the reason and where it stood.
   */
  function notePoseRefusals(bubble, refusals) {
    for (const r of refusals) {
      const goal = programGoals.get(r.id);
      const key = goal?.key ?? null;
      let st = blockStates.get(r.id);
      if (!st || st.key !== key || st.blocked) st = { key, attempts: 0, last_pos: null, since: now(), blocked: false };
      const progressed = st.last_pos && r.settled_pos
        && Math.hypot(st.last_pos[0] - r.settled_pos[0], st.last_pos[1] - r.settled_pos[1]) > BLOCK_PROGRESS_M;
      st.attempts = progressed ? 1 : st.attempts + 1;
      st.last_pos = r.settled_pos ?? st.last_pos;
      st.code = r.code;
      st.reason = REFUSAL_STOP[r.code] ?? 'blocked';
      st.detail = {
        ...(st.last_pos && { at: st.last_pos.map((v) => Math.round(v * 1000) / 1000) }),
        refused_pos: r.refused_pos.map((v) => Math.round(v * 1000) / 1000),
        refusal: r.code, attempts: st.attempts,
        ...(r.blocker && { blocker: r.blocker }),
        ...(goal && { target: goal.legs[goal.legs.length - 1].pos }),
      };
      blockStates.set(r.id, st);
      if (st.attempts >= MAX_BLOCKED_ATTEMPTS) {
        st.blocked = true;
        events.emit('machine_blocked', { machine_id: r.id, bubble_id: bubble.bubble_id, phase: 'blocked', reason: st.reason, ...st.detail });
        // A program step fails with the reason; a hand-driven machine is left parked until its
        // driver commands it again (setControlMode, a new control session).
        if (goal) endProgramGoal(goal, 'failed', () => stage.v3.failPhysicsStep(r.id, st.reason, st.detail, { key: goal.key }), st.reason);
        continue;
      }
      // One side step per program step, however the count starts over.
      if (goal && st.attempts >= 2 && !goal.detoured) tryDetour(goal, st);
      events.emit('machine_blocked', { machine_id: r.id, bubble_id: bubble.bubble_id, phase: 'recovering', reason: st.reason, ...st.detail });
    }
  }

  /** Put a side step before the leg a machine is stuck on, if the world takes the ground there. */
  function tryDetour(goal, st) {
    goal.detoured = true;
    const from = st.last_pos, leg = goal.legs[goal.leg];
    if (!from || !leg || typeof stage?.v3?.checkLandingSpot !== 'function') return false;
    const dx = leg.pos[0] - from[0], dz = leg.pos[1] - from[1], len = Math.hypot(dx, dz);
    if (!(len > 0.5)) return false;
    const ux = dx / len, uz = dz / len;
    const owner = snapshotOf(goal.machineId)?.thing?.owner?.id ?? null;
    const ok = (p) => {
      try { return Boolean(stage.v3.checkLandingSpot(goal.siteId ?? bubbles.get(machineToBubble.get(goal.machineId))?.site, owner, p, goal.machineId)?.ok); } catch { return false; }
    };
    for (const d of DETOUR_OFFSETS_M) {
      const side = [from[0] - uz * d, from[1] + ux * d];
      const ahead = [side[0] + ux * Math.min(4, len / 2), side[1] + uz * Math.min(4, len / 2)];
      if (!ok(side) || !ok(ahead)) continue;
      const round = (p) => p.map((v) => Math.round(v * 1000) / 1000);
      goal.legs = [...goal.legs.slice(0, goal.leg), { pos: round(side), dig: false, detour: true }, { pos: round(ahead), dig: false, detour: true }, ...goal.legs.slice(goal.leg)];
      events.emit('program_step', { machine_id: goal.machineId, key: goal.key, action: goal.action, phase: 'detour', leg: goal.leg, legs: goal.legs });
      return true;
    }
    return false;
  }

  /** A machine that has moved well clear of where it was refused is no longer recovering. */
  function clearBlockIfMoved(id, rootPos) {
    const st = blockStates.get(id);
    if (!st || st.blocked || !st.last_pos || !Array.isArray(rootPos)) return;
    if (Math.hypot(rootPos[0] - st.last_pos[0], rootPos[2] - st.last_pos[1]) > 2 * BLOCK_PROGRESS_M) blockStates.delete(id);
  }

  /** Rebuild a bubble whose worker state the world refused, from the world, and drive on. */
  function rebuildAfterRefusal(bubble) {
    if (closed || bubble.status !== 'active' || bubble.reshaping) return;
    reshape([bubble], async () => {
      const workerBefore = new Map(bubble.machines.map((id) => [id, bubble.worker_id]));
      await hibernateBubble(bubble.bubble_id);
      // Left parked when only machines given up on as blocked were being driven.
      const stillDriven = () => anyDriving(bubble.machines.filter((id) => !blockStates.get(id)?.blocked));
      if (closed || bubbles.get(bubble.bubble_id) !== bubble || !stillDriven()) return null;
      await drainChains([bubble.chain_id]);
      if (closed || bubbles.get(bubble.bubble_id) !== bubble || !stillDriven()) return null;
      const reopened = await openBubble({ bubbleId: bubble.bubble_id, site: bubble.site, arch: bubble.arch, preferWorkerId: bubble.worker_id });
      dropMovedHandles(reopened.machines, workerBefore, reopened);
      resumeGoals(reopened);
      return reopened;
    }).catch((err) => {
      events.emit('bubble_error', { bubble_id: bubble.bubble_id, error: `rebuild_failed: ${String(err?.message ?? err)}` });
    });
  }

  function liveBubbleOf(bubble) {
    const cur = bubbles.get(bubble.bubble_id);
    return (cur && cur.chain_id === bubble.chain_id && bubble.status !== 'merged') ? cur : null;
  }

  function settleFailed(item, err) {
    const { msg, bubble } = item;
    const chainKey = bubble.chain_id;
    const message = String(err?.message ?? err);
    events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'settle_failed', message });
    // The worker's state no longer matches the world: drop the chain and rebuild on wake.
    lastCheckpoints.delete(chainKey);
    pendingSettles.delete(chainKey);
    const timer = settleRetryTimers.get(chainKey);
    if (timer) {
      clearTimeout(timer);
      settleRetryTimers.delete(chainKey);
    }
    const live = liveBubbleOf(bubble) ?? bubble;
    bubble.resync = true;
    bubble.diverged = true;
    live.resync = true;
    live.diverged = true;
    if (live.status === 'active') hibernateBubble(msg.bubble_id).catch(() => {});
    return { ok: false, error: 'settle_failed', message };
  }

  /**
   * Write one receipt to the world. With `settleBubbleCheckpoint` every machine and voxel edit
   * commits or rolls back together. Returns `{ retry: true }` on a 503 (nothing written), and
   * falls back to energy-only settlement when the world refuses a pose or voxel write (409), so
   * the electricity used is still charged.
   */
  function settleReceipt(item) {
    const { msg, bubble } = item;
    // Receipts queued before the bubble diverged, or belonging to a retired run already
    // superseded by a newer chain/bubble, settle energy alone so a late 503 retry never
    // rolls back a newer pose, payload, or voxel edit.
    const currentBubble = bubbles.get(msg.bubble_id);
    const live = liveBubbleOf(bubble) ?? bubble;
    const superseded = bubble.status === 'merged'
      || Boolean(currentBubble && currentBubble.chain_id !== bubble.chain_id)
      || msg.machines.some((m) => {
        const ownerBid = machineToBubble.get(m.id);
        return Boolean(ownerBid && ownerBid !== msg.bubble_id);
      });
    if (bubble.diverged || live.diverged || superseded) item.energyOnly = true;
    const activePinned = live.pinned?.size ? live.pinned : bubble.pinned;
    if (activePinned?.size) item.refusedIds = new Set([...(item.refusedIds ?? []), ...activePinned.keys()]);
    const ms = Math.max(0, msg.t_end_ms - msg.t_start_ms);
    const rawEdits = Array.isArray(msg.voxel_edits) ? msg.voxel_edits : [];
    const entries = msg.machines.map((m) => {
      const launchedAt = item.launchedAt?.get(m.id);
      // A machine whose pose the world refused settles at the nudged pose (or keeps the world's),
      // for the rest of this worker run too (the worker still has it where it was refused).
      const nudged = Boolean(item.poseOverride?.has(m.id) || activePinned?.has(m.id));
      const override = item.poseOverride?.has(m.id) ? item.poseOverride.get(m.id) : activePinned?.get(m.id) ?? null;
      return {
        thingId: m.id,
        kind: 'actuate',
        // CRITICAL INVARIANT (H3): ONLY `elec_draw_mJ` settles into `econ_meter` (kind='actuate').
        // `waste_heat_mJ` NEVER enters `econ_meter`; it goes to the Orch 3 thermal hook alone.
        mJ: m.elec_draw_mJ,
        ms,
        tStartMs: msg.t_start_ms,
        tEndMs: msg.t_end_ms,
        // A refused pose or voxel write settles energy alone: no pose, and no payload, so a
        // refused dig never credits soil it did not take from the ground.
        ...(item.energyOnly ? {} : {
          ...(!nudged ? { pos: [m.root_pos[0], m.root_pos[2]], heading: headingDegFromAdfQuat(m.root_quat) }
            : override ? { pos: override, heading: headingDegFromAdfQuat(m.root_quat) } : {}),
          ...(m.payload !== undefined ? { payload: adjustedPayloadForSettle(bubble, live, m) } : {}),
        }),
        ...(launchedAt !== undefined ? { allowInFlightBeforeMs: launchedAt } : {}),
      };
    });
    const voxelEdits = item.energyOnly ? [] : rawEdits.map((ed) => ({
      op: ed?.op,
      spec: ed?.spec,
      actorId: typeof ed?.machine_id === 'string' && bubble.machines.includes(ed.machine_id)
        ? ed.machine_id
        : msg.machines[0]?.id,
    }));

    const v3 = stage?.v3;
    try {
      if (v3 && typeof v3.settleBubbleCheckpoint === 'function') {
        const out = v3.settleBubbleCheckpoint({ entries, voxelEdits });
        for (const r of out?.results ?? []) item.results.set(r.thingId, r);
        item.voxels = out?.voxels ?? null;
      } else if (v3 && typeof v3.settleMachineDraw === 'function') {
        // Minimal stages (unit-test mocks) only: one write per machine, so a retry skips the
        // machines already settled instead of charging them twice.
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          if (item.settledIds.has(e.thingId)) continue;
          const withVoxels = !item.voxelsSettled && voxelEdits.length > 0;
          const settled = v3.settleMachineDraw({ ...e, voxelEdits: withVoxels ? voxelEdits : undefined });
          item.settledIds.add(e.thingId);
          item.results.set(e.thingId, settled);
          if (withVoxels) {
            item.voxelsSettled = true;
            item.voxels = settled?.voxels ?? null;
          }
        }
      }
    } catch (err) {
      if (err?.status === 503) {
        return { ok: false, retry: true, error: String(err?.message || 'overloaded') };
      }
      const code = String(err?.message ?? '');
      const status = Number(err?.status);
      if (status >= 400 && status < 500 && status !== 404 && !item.energyOnly && item.settledIds.size === 0) {
        events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'pose_refused', message: code });
        // A pose the world will not take (a machine clipping a blocker): settle every machine,
        // the refused ones nudged back to the farthest pose it takes, so the others keep their
        // second and the stuck one keeps what progress it made.
        if (!item.poseOverride && !item.nudgeTried) {
          item.nudgeTried = true;
          const nudge = nudgeRefusedPoses(item, code);
          if (nudge) {
            // commitReceipt pins them and rebuilds the bubble once this settles (now or on a 503 retry).
            item.poseOverride = nudge.poses;
            item.refusedIds = new Set([...(item.refusedIds ?? []), ...nudge.poses.keys()]);
            item.nudge = nudge;
            const res = settleReceipt(item);
            return res.ok ? { ...res, nudged: [...nudge.poses.keys()], refused: code } : res;
          }
        }
        // Otherwise (a voxel write refused, or no refused pose found) charge the energy alone,
        // then rebuild the bubble from the world.
        item.energyOnly = true;
        item.poseOverride = null;
        item.refusedIds = null;
        item.nudge = null;
        bubble.resync = true;
        bubble.diverged = true;
        live.resync = true;
        live.diverged = true;
        const res = settleReceipt(item);
        if (res.ok || res.retry) {
          // Not a pose: a voxel write. Its machines (all, when the edits name none) carry it.
          const actors = new Set(rawEdits.map((ed) => ed?.machine_id).filter((id) => live.machines.includes(id)));
          notePoseRefusals(live, msg.machines.filter((m) => !actors.size || actors.has(m.id)).map((m) => ({
            id: m.id, code, refused_pos: [m.root_pos[0], m.root_pos[2]], settled_pos: worldPosOf(m.id),
          })));
          rebuildAfterRefusal(live);
        }
        return res.ok ? { ...res, energy_only: true, refused: code } : res;
      }
      return settleFailed(item, err);
    }

    return commitReceipt(item, ms);
  }

  /** Bookkeeping after the world transaction committed: states, thermal, replay, cursor. */
  function commitReceipt(item, ms) {
    const { msg, bubble } = item;
    const targetBubble = liveBubbleOf(bubble);
    const isCurrentChain = Boolean(targetBubble);
    const live = targetBubble ?? bubble;
    // Refused poses settled nudged back: the worker has those machines where the world would
    // not, so they stay pinned for the rest of this run and the bubble is rebuilt from the world.
    const nudge = item.nudge && !item.nudgeApplied ? item.nudge : null;
    if (nudge && isCurrentChain) {
      item.nudgeApplied = true;
      bubble.resync = true;
      live.resync = true;
      const mergedPins = new Map([...(live.pinned ?? bubble.pinned ?? []), ...nudge.poses]);
      bubble.pinned = mergedPins;
      live.pinned = mergedPins;
    }
    const settlements = [];
    const thermalSamples = [];
    const site = live?.site || msg.ext?.site || null;
    const voxelCount = Array.isArray(item.voxels) ? item.voxels.length : 0;

    for (let i = 0; i < msg.machines.length; i++) {
      const m = msg.machines[i];
      const settled = item.results.get(m.id) ?? null;

      const thermalSample = {
        bubble_id: msg.bubble_id,
        site: site || settled?.thing?.site || null,
        machine_id: m.id,
        waste_heat_mJ: m.waste_heat_mJ,
        t_start_ms: msg.t_start_ms,
        t_end_ms: msg.t_end_ms,
        ms,
      };
      thermalSamples.push(thermalSample);
      if (typeof onThermalSample === 'function') {
        try { onThermalSample(thermalSample); } catch { /* hook error isolated */ }
      }
      events.emit('thermal', thermalSample);

      const rawPayload = payloadWithBase(bubble, m.id, m.payload);
      const settledSoil = settled?.thing?.state?.v3_payload?.soil_kg;
      if (isCurrentChain && (!machineToBubble.has(m.id) || machineToBubble.get(m.id) === msg.bubble_id)) {
        const storedPayload = item.energyOnly
          ? (targetBubble.machine_states.get(m.id)?.payload ?? null)
          : (Number.isFinite(settledSoil)
            ? { ...(rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) ? rawPayload : {}), soil_kg: settledSoil }
            : rawPayload);
        targetBubble.machine_states.set(m.id, {
          status: m.status,
          root_pos: m.root_pos,
          root_quat: m.root_quat,
          joint_q: m.joint_q,
          payload: storedPayload,
          battery_mJ: settled ? settled.battery_mJ : m.ext?.battery_mJ,
          t_ms: msg.t_end_ms,
        });
      }

      // Sync authoritative server battery / capped soil back to worker if they diverged.
      // Track monotonic desired clipping (`soil_adjust_target`) separately from delivered/in-flight
      // RPC deltas (`soil_adjust_sent`) and worker echoes (`ext.soil_adjust_kg`) so RPC rejections
      // never lose strict-settle accounting and timed-out-but-applied RPCs never double-subtract.
      const activeWorker = isCurrentChain && targetBubble.status === 'active'
        ? workers.get(targetBubble.worker_id) : null;
      const batterySync = Boolean(settled && activeWorker && typeof m.ext?.battery_mJ === 'number'
        && Math.abs(settled.battery_mJ - m.ext.battery_mJ) > 10_000);
      const base = targetBubble?.soil_base?.get(m.id) ?? 0;
      const reportedSoil = rawPayload && typeof rawPayload === 'object' ? rawPayload.soil_kg : undefined;
      let { target: adjustTarget, sent: alreadySent, unappliedTarget } = isCurrentChain
        ? syncSoilAdjustFromReceipt(targetBubble, m)
        : { target: 0, sent: 0, unappliedTarget: 0 };
      const effectiveTarget = Number.isFinite(settledSoil) ? Math.max(base, settledSoil) : undefined;
      const projectedSoil = Number.isFinite(reportedSoil) ? (reportedSoil + unappliedTarget) : undefined;
      if (!item.energyOnly && isCurrentChain && Number.isFinite(projectedSoil) && Number.isFinite(effectiveTarget)
        && effectiveTarget < projectedSoil - 1e-4) {
        const newClip = Math.round((effectiveTarget - projectedSoil) * 10_000) / 10_000;
        adjustTarget = Math.round((adjustTarget + newClip) * 10_000) / 10_000;
        targetBubble.soil_adjust_target.set(m.id, adjustTarget);
      }
      const soilDelta = !item.energyOnly && isCurrentChain && adjustTarget < alreadySent - 1e-4
        ? Math.round((adjustTarget - alreadySent) * 10_000) / 10_000
        : null;
      if (activeWorker && (batterySync || soilDelta !== null)) {
        sendBubbleMachineUpdate(targetBubble, activeWorker, m.id, {
          ...(batterySync ? { battery_mJ: settled.battery_mJ } : {}),
          ...(soilDelta !== null ? { soilTarget: adjustTarget, soilDelta } : {}),
        });
      } else if (!item.energyOnly && isCurrentChain && targetBubble.status === 'hibernated'
        && !openingBubbles.has(msg.bubble_id) && targetBubble.snapshot?.machines && adjustTarget < -1e-4) {
        // When parked with a live snapshot and no open in flight, apply the cumulative target
        // idempotently to the snapshot. Mid-open and mid-hibernate commits already persist
        // `soil_adjust_target` on `targetBubble` and reconcile automatically when those RPCs finish.
        const appliedIds = applySoilTargetsToSnapshot(targetBubble, new Map([[m.id, adjustTarget]]));
        if (appliedIds.has(m.id)) {
          const prevSent = targetBubble.soil_adjust_sent.get(m.id) ?? 0;
          targetBubble.soil_adjust_sent.set(m.id, Math.min(prevSent, adjustTarget));
        }
      }

      settlements.push({
        machine_id: m.id,
        elec_draw_mJ: m.elec_draw_mJ,
        waste_heat_mJ: m.waste_heat_mJ,
        spent_mJ: settled?.spent_mJ ?? m.elec_draw_mJ,
        battery_mJ: settled?.battery_mJ ?? m.ext?.battery_mJ ?? null,
        voxels: i === 0 ? voxelCount : 0,
      });
    }
    bubble.last_t_ms = Math.max(bubble.last_t_ms ?? 0, msg.t_end_ms);
    if (isCurrentChain) targetBubble.last_t_ms = Math.max(targetBubble.last_t_ms ?? 0, msg.t_end_ms);

    // Record deterministic replay envelope for Stage 2 spot-audit readiness
    const envelope = makeReplayEnvelope({
      bubble_id: msg.bubble_id,
      arch: msg.arch,
      model_hash: msg.model_hash,
      mujoco_version: msg.ext?.mujoco_version || PHYSICS_DEFAULTS.mujoco_version,
      integrator: msg.ext?.integrator || PHYSICS_DEFAULTS.integrator,
      seed: msg.replay_meta?.seed ?? live?.seed ?? 0,
      terrain_patch_hash: msg.ext?.terrain_patch_hash || msg.replay_meta?.terrain_patch_hash || live?.terrain_patch_hash || '',
      initial_state_hash: msg.initial_state_hash,
      final_state_hash: msg.final_state_hash,
      control_log: msg.control_log || [],
    });
    const envelopeRecord = {
      ...envelope,
      tick_start: msg.tick_start,
      tick_end: msg.tick_end,
      t_start_ms: msg.t_start_ms,
      t_end_ms: msg.t_end_ms,
      control_log_len: msg.replay_meta?.control_log_len ?? envelope.control_log.length,
    };
    for (const m of msg.machines) {
      recordReplay(m.id, envelopeRecord);
    }

    // Commit idempotency cursor ONLY after settlement succeeds, and only if this chain is still current.
    if (isCurrentChain) {
      lastCheckpoints.set(bubble.chain_id, msg);
    } else {
      lastCheckpoints.delete(bubble.chain_id);
    }
    events.emit('checkpoint', { receipt: msg, settlements, thermalSamples, envelope: envelopeRecord });
    // Only now, with the pose, energy and soil of this second written, may a program step end.
    // A machine whose pose the world refused (nudged back) has not got where the worker says.
    if (programGoals.size && !item.energyOnly) {
      for (const m of msg.machines) {
        if (item.refusedIds?.has(m.id)) continue;
        const goal = programGoals.get(m.id);
        if (goal) goal.wake_failures = 0;
        reviewProgramGoal(m, msg);
      }
    }
    if (!item.energyOnly) {
      for (const m of msg.machines) if (!item.refusedIds?.has(m.id)) clearBlockIfMoved(m.id, m.root_pos);
    }

    // Merge with a running neighbour, or split; else recenter the site terrain patch before any
    // active machine can roll off the heightfield edge.
    if (!item.energyOnly && isCurrentChain && !live.resync && live.status === 'active' && !live.recentering && !live.reshaping
      && !reshapeAfterReceipt(live)) {
      if (anyDriving(live.machines) && msg.machines.some((m) => Array.isArray(m.root_pos) && posNearPatchEdge(live, m.root_pos[0], m.root_pos[2]))) {
        recenterBubble(live.bubble_id).catch(() => {});
      }
    }
    if (nudge && isCurrentChain) {
      notePoseRefusals(live, nudge.refusals);
      rebuildAfterRefusal(live);
    }

    return { ok: true, settlements, thermalSamples, envelope: envelopeRecord };
  }

  // ------------------------------------------------------------------
  // Control Modes, Separate 50 Hz Control Channel, 20 Hz Pose Fan-Out
  // ------------------------------------------------------------------

  async function setControlMode(machineId, mode, opts = {}) {
    if (!CONTROL_MODES.includes(mode)) {
      throw new RangeError(`Unsupported control mode "${mode}" (expected ${CONTROL_MODES.join(', ')})`);
    }
    if (opts.arch !== undefined && opts.arch !== null && !SUPPORTED_ARCHS.includes(opts.arch)) {
      throw new RangeError(`Unsupported arch "${opts.arch}" (expected ${SUPPORTED_ARCHS.join(' or ')})`);
    }
    // The mode is recorded only once the worker has it: a wake, arch pin or RPC failure leaves
    // the old mode in place (a bubble opened by the wake starts in the old mode, and the RPC
    // below switches it), so bridge and worker never disagree after a refused switch.
    const bubble = await wakeMachine(machineId, opts);
    if (opts.arch && bubble.arch !== opts.arch) {
      throw new Error(`arch_mismatch: bubble ${bubble.bubble_id} is pinned to ${bubble.arch}, cannot run on ${opts.arch}`);
    }
    bubble.last_activity_ms = now();
    const worker = workers.get(bubble.worker_id);
    let effectiveMode = mode;
    if (worker) {
      const reply = await sendRpc(worker, {
        type: 'machine_control_mode',
        bubble_id: bubble.bubble_id,
        machine_id: machineId,
        mode,
        ...(opts.preserveCodeControl ? { preserve_code_control: true } : {}),
        ...(opts.speculativeMode ? { speculative_mode: true } : {}),
        ...(opts.waypoint !== undefined ? { waypoint: opts.waypoint } : {}),
        ...(opts.dig !== undefined ? { dig: opts.dig } : {}),
        ...(opts.manual !== undefined ? { manual: opts.manual } : {}),
      });
      if (CONTROL_MODES.includes(reply?.mode)) effectiveMode = reply.mode;
    }
    machineModes.set(machineId, effectiveMode);
    const spec = bubble.machine_specs?.find((m) => m.id === machineId);
    if (spec) spec.control_mode = effectiveMode;
    // Another mode took over: the worker stopped the program or cancelled the actuation.
    const ctl = machineControl.get(machineId);
    if (ctl && effectiveMode !== 'program' && ctl.program) {
      ctl.program = null;
      if (ctl.programState) ctl.programState = { ...ctl.programState, active: false, stopped_reason: 'mode_change' };
    }
    if (ctl && effectiveMode !== 'manual_drive') ctl.actuate = null;
    return {
      machine_id: machineId,
      mode: effectiveMode,
      bubble_id: bubble.bubble_id,
      site: bubble.site,
      arch: bubble.arch,
      worker_id: bubble.worker_id,
      ws_control_path: `/ws/v3/control/${encodeURIComponent(machineId)}`,
      ws_pose_path: `/ws/v3/poses/${encodeURIComponent(bubble.site)}`,
    };
  }

  // ------------------------------------------------------------------
  // Code control (Track E): live telemetry, timed actuation, damper tuning, adf-ctrl/1 programs
  // ------------------------------------------------------------------

  const controlOf = (machineId) => {
    let ctl = machineControl.get(machineId);
    if (!ctl) {
      ctl = { dampers: {}, program: null, programState: null, actuate: null };
      machineControl.set(machineId, ctl);
    }
    return ctl;
  };
  // A timed actuation runs on simulation time: it is live until the worker reports it over (a
  // receipt, a mode change). The wall-clock guard only stops a lost worker keeping it up forever.
  const ACTUATE_GUARD_MS = 30_000;
  const actuateActive = (machineId) => {
    const a = machineControl.get(machineId)?.actuate;
    return Boolean(a && now() < a.guard_ms);
  };
  /** Whether an adf-ctrl/1 program or a timed actuation is driving this machine (keeps its bubble up). */
  function codeDriven(machineId) {
    const ctl = machineControl.get(machineId);
    if (ctl?.pending) return true;
    const mode = machineModes.get(machineId);
    if (mode === 'program' && ctl?.program) return true;
    return mode === 'manual_drive' && actuateActive(machineId);
  }

  /** What a (re)built bubble must carry on for this machine: dampers, the program where it stood, the rest of an actuation. */
  function controlForOpen(machineId) {
    const ctl = machineControl.get(machineId);
    if (!ctl) return null;
    const out = {};
    if (Object.keys(ctl.dampers).length) out.dampers = { ...ctl.dampers };
    if (ctl.program && machineModes.get(machineId) === 'program') {
      out.program = { format: 'adf-ctrl/1', source: ctl.program, ...(ctl.programState ?? {}), active: true };
    }
    const a = ctl.actuate;
    if (a && machineModes.get(machineId) === 'manual_drive' && actuateActive(machineId) && a.remaining_ms > 0) {
      // The simulation time the worker last reported left (a hibernate's final receipt is exact).
      out.actuate = { cmd: { ...a.cmd }, remaining_ms: a.remaining_ms };
    }
    return Object.keys(out).length ? out : null;
  }

  /**
   * A receipt reports each machine's code control (ext.dampers, ext.actuate, ext.program). When the
   * worker ended a program (terminal state, runtime limit) or an actuation ran out, it switched the
   * machine to brake_hold by itself: the bridge follows, and the bubble may park.
   */
  function syncControlFromReceipt(msg, bubble) {
    for (const m of msg.machines) {
      const ext = m?.ext;
      const ctl = machineControl.get(m.id);
      if (!ext || !ctl) continue;
      ctl.wake_failures = 0;
      if (ext.dampers && typeof ext.dampers === 'object') ctl.dampers = { ...ext.dampers };
      if (ext.program && typeof ext.program === 'object') {
        if (ctl.program !== null || ctl.programState?.stopped_reason !== 'stopped') {
          ctl.programState = { ...ext.program };
        }
      }
      if (ext.actuate && typeof ext.actuate === 'object' && ctl.actuate && !ctl.pending) {
        if (ext.actuate.active && Number.isFinite(ext.actuate.remaining_ms)) {
          ctl.actuate.remaining_ms = ext.actuate.remaining_ms;
          ctl.actuate.guard_ms = now() + ext.actuate.remaining_ms + ACTUATE_GUARD_MS;
        } else if (!ext.actuate.active) ctl.actuate = null;
      }
      // Sold, given or returned: the previous owner's code control ends.
      if (ctl.owner) {
        const owner = snapshotOf(m.id)?.thing?.owner?.id;
        if (owner && owner !== ctl.owner) {
          revokeCodeControl(m.id, 'owner_changed');
          continue;
        }
      }
      if (ctl.pending) continue;
      const was = machineModes.get(m.id);
      const mode = ext.control_mode;
      if (!CONTROL_MODES.includes(mode) || mode === was) continue;
      const programEnded = was === 'program' && ctl.program && ext.program && ext.program.active === false;
      const actuationEnded = was === 'manual_drive' && !ctl.actuate && ext.actuate && ext.actuate.active === false;
      if (!programEnded && !actuationEnded) continue;
      if (programEnded) ctl.program = null;
      machineModes.set(m.id, mode);
      const spec = bubble.machine_specs?.find((s) => s.id === m.id);
      if (spec) spec.control_mode = mode;
      events.emit('code_control_ended', {
        machine_id: m.id, bubble_id: bubble.bubble_id, mode,
        reason: programEnded ? (ext.program.stopped_reason ?? 'stopped') : 'actuate_expired',
      });
      handBackWorldStep(m.id);
      parkSoon(m.id);
    }
  }

  /** A world program step waiting under code control goes on under stock firmware once it ends. */
  function handBackWorldStep(machineId) {
    const goal = programGoals.get(machineId);
    if (goal && !blockStates.get(machineId)?.blocked) dispatchProgramGoal(goal);
  }

  /** End a machine's code control (owner changed): the worker holds it, the bridge forgets it. */
  function revokeCodeControl(machineId, reason) {
    const ctl = machineControl.get(machineId);
    machineControl.delete(machineId);
    const mode = machineModes.get(machineId);
    if (mode !== 'program' && mode !== 'manual_drive') return;
    events.emit('code_control_ended', { machine_id: machineId, mode: 'brake_hold', reason });
    const programs = Boolean(ctl?.program) || mode === 'program';
    setControlMode(machineId, programGoals.has(machineId) ? 'stock_firmware' : 'brake_hold').catch(() => {
      if (programs) machineModes.set(machineId, 'brake_hold');
    }).finally(() => {
      handBackWorldStep(machineId);
      parkSoon(machineId);
    });
  }

  /**
   * Run one code-control write: marked pending (so a world step dispatched meanwhile keeps the
   * mode it is about to get, and nothing parks the bubble), dropped if the machine launched or
   * landed while it waited on the worker.
   */
  async function controlWrite(machineId, fn) {
    const gen = generationOf(machineId);
    const ctl = controlOf(machineId);
    ctl.pending = (ctl.pending ?? 0) + 1;
    try {
      const out = await fn();
      if (generationOf(machineId) !== gen) throw detachedError();
      return out;
    } finally {
      const cur = machineControl.get(machineId);
      if (cur === ctl) {
        cur.pending = Math.max(0, (cur.pending ?? 1) - 1);
        if (!cur.pending) cur.pendingMode = null;
        if (generationOf(machineId) !== gen && !cur.pending) machineControl.delete(machineId);
      }
    }
  }

  /** The machine's bubble, awake (opened or woken), ready for a code-control RPC. */
  async function awakeFor(machineId, { owner: _owner, ...opts } = {}) {
    const bubble = await wakeMachine(machineId, opts);
    if (bubble.status !== 'active') throw new Error('bubble_not_active');
    const worker = workers.get(bubble.worker_id);
    if (!worker) throw new Error('no_online_physics_worker');
    bubble.last_activity_ms = now();
    const timer = parkTimers.get(bubble.bubble_id);
    if (timer) {
      clearTimeout(timer);
      parkTimers.delete(bubble.bubble_id);
    }
    return { bubble, worker };
  }

  function setModeFromWorker(machineId, bubble, mode) {
    if (!CONTROL_MODES.includes(mode)) return;
    machineModes.set(machineId, mode);
    const spec = bubble.machine_specs?.find((m) => m.id === machineId);
    if (spec) spec.control_mode = mode;
  }

  const badInput = (errors) => Object.assign(new RangeError(errors.join('; ')), { status: 400, errors });

  /**
   * Live telemetry from the machine's running bubble (computed by the worker from its physics
   * state this tick), or, with no running bubble, what the world and the last receipt say
   * (`bubble_active: false`). Never wakes a bubble.
   */
  async function getMachineTelemetry(machineId) {
    const bubble = bubbles.get(machineToBubble.get(machineId));
    const base = (b) => ({
      machine_id: machineId,
      bubble_active: Boolean(b && b.status === 'active'),
      bubble_id: b?.bubble_id ?? null,
      site: b?.site ?? snapshotOf(machineId)?.siteId ?? null,
      arch: b?.arch ?? null,
    });
    if (bubble?.status === 'active' && !bubble.reshaping && !bubble.recentering) {
      const worker = workers.get(bubble.worker_id);
      if (worker) {
        try {
          const reply = await sendRpc(worker, { type: 'machine_telemetry_req', bubble_id: bubble.bubble_id, machine_id: machineId }, 4000);
          return { ...base(bubble), worker_id: bubble.worker_id, ...(reply.telemetry ?? {}), source: 'live' };
        } catch { /* fall back to what the world knows */ }
      }
    }
    const snap = snapshotOf(machineId);
    const st = bubble?.machine_states?.get(machineId) ?? null;
    const ctl = machineControl.get(machineId);
    const pos = Array.isArray(snap?.state?.pos) ? snap.state.pos : null;
    return {
      ...base(bubble),
      source: 'parked',
      control_mode: machineModes.get(machineId) ?? 'stock_firmware',
      status: st?.status ?? 'ok',
      pos: Array.isArray(st?.root_pos) ? st.root_pos : (pos ? [pos[0], null, pos[1]] : null),
      heading_deg: Number.isFinite(snap?.state?.heading) ? snap.state.heading : null,
      speed_mps: 0,
      battery_mJ: Number.isFinite(snap?.battery_mJ) ? snap.battery_mJ : null,
      payload_soil_kg: st?.payload?.soil_kg ?? null,
      dampers: { ...(ctl?.dampers ?? {}) },
      actuate: { active: actuateActive(machineId), remaining_s: actuateActive(machineId) ? ctl.actuate.remaining_ms / 1000 : 0 },
      program: ctl?.programState
        ? { ...ctl.programState, active: Boolean(ctl.program) && machineModes.get(machineId) === 'program' }
        : { active: false, state: null, tick: 0, vars: {}, terminal: false, stopped_reason: null },
    };
  }

  /** Drive a machine directly for `duration_s` (sim time), then the worker holds it (brake_hold). */
  async function actuateMachine(machineId, rawCmd, opts = {}) {
    const checked = sanitizeActuateCommand(rawCmd);
    if (!checked.ok) throw badInput(checked.errors);
    const hasMotion = Object.keys(checked.cmd).some((k) => k !== 'dampers' && k !== 'duration_s');
    const ctl0 = controlOf(machineId);
    if (hasMotion) ctl0.pendingMode = 'manual_drive';
    const { bubble, reply } = await controlWrite(machineId, async () => {
      const { bubble, worker } = await awakeFor(machineId, opts);
      return { bubble, reply: await sendRpc(worker, { type: 'machine_actuate', bubble_id: bubble.bubble_id, machine_id: machineId, cmd: checked.cmd }) };
    }).finally(() => { if (!ctl0.pending) ctl0.pendingMode = null; });
    const ctl = controlOf(machineId);
    if (opts.owner) ctl.owner = opts.owner;
    const res = reply.actuate ?? {};
    if (res.dampers && Object.keys(res.dampers).length) Object.assign(ctl.dampers, res.dampers);
    if (res.active && res.cmd) {
      const ms = Math.round(checked.cmd.duration_s * 1000);
      ctl.actuate = { cmd: { ...res.cmd }, remaining_ms: ms, guard_ms: now() + ms + ACTUATE_GUARD_MS };
      ctl.program = null;
    }
    setModeFromWorker(machineId, bubble, reply.control_mode);
    return {
      machine_id: machineId, bubble_id: bubble.bubble_id, site: bubble.site, control_mode: reply.control_mode,
      actuate: { active: Boolean(res.active), duration_s: res.duration_s ?? null, cmd: res.cmd ?? null }, dampers: { ...ctl.dampers },
    };
  }

  /** Runtime damper tuning: the one write path (clamped by the worker to each damper's range). */
  async function setMachineDamping(machineId, dampers, opts = {}) {
    const checked = sanitizeActuateCommand({ dampers });
    if (!checked.ok) throw badInput(checked.errors);
    if (!Object.keys(checked.cmd.dampers).length) throw badInput(['dampers: at least one damper required']);
    const { bubble, reply } = await controlWrite(machineId, async () => {
      const { bubble, worker } = await awakeFor(machineId, opts);
      return { bubble, reply: await sendRpc(worker, { type: 'machine_set_damping', bubble_id: bubble.bubble_id, machine_id: machineId, dampers: checked.cmd.dampers }) };
    });
    const ctl = controlOf(machineId);
    if (opts.owner) ctl.owner = opts.owner;
    ctl.dampers = { ...(reply.dampers ?? { ...ctl.dampers, ...reply.applied }) };
    return { machine_id: machineId, bubble_id: bubble.bubble_id, applied: reply.applied ?? {}, dampers: { ...ctl.dampers } };
  }

  /** Install an adf-ctrl/1 program; the worker runs it at 50 Hz in `program` mode. */
  async function setMachineControlProgram(machineId, program, opts = {}) {
    const checked = validateControlProgram(program);
    if (!checked.ok) throw badInput(checked.errors);
    const ctl0 = controlOf(machineId);
    ctl0.pendingMode = 'program';
    const { bubble, reply } = await controlWrite(machineId, async () => {
      const { bubble, worker } = await awakeFor(machineId, opts);
      return { bubble, reply: await sendRpc(worker, { type: 'machine_control_program', action: 'set', bubble_id: bubble.bubble_id, machine_id: machineId, program }) };
    }).finally(() => { if (!ctl0.pending) ctl0.pendingMode = null; });
    const ctl = controlOf(machineId);
    if (opts.owner) ctl.owner = opts.owner;
    ctl.program = JSON.parse(JSON.stringify(program));
    ctl.programState = reply.program ?? null;
    ctl.actuate = null;
    setModeFromWorker(machineId, bubble, reply.control_mode ?? 'program');
    return { machine_id: machineId, bubble_id: bubble.bubble_id, site: bubble.site, control_mode: machineModes.get(machineId), program: ctl.programState };
  }

  /** Stop the machine's program wherever it is; a running bubble holds the machine (brake_hold). */
  async function stopMachineControlProgram(machineId) {
    const ctl = machineControl.get(machineId);
    // A rebuild in progress would restore the program from what it captured: stop after it.
    for (let i = 0; i < 5; i++) {
      const b = bubbles.get(machineToBubble.get(machineId));
      if (!b?.reshaping && !b?.recentering && !pendingWakes.has(machineId)) break;
      await Promise.resolve(b?.reshaping ?? pendingWakes.get(machineId)).catch(() => {});
      if (b?.recentering) await new Promise((resolve) => { const tm = setTimeout(resolve, 200); tm.unref?.(); });
    }
    const bubble = bubbles.get(machineToBubble.get(machineId));
    let state = ctl?.programState ?? null;
    if (ctl) ctl.program = null; // before any await: nothing re-arms it from here on
    // A hibernated (or hibernating) bubble's worker snapshot reopens as it was: stop the
    // program in it too, and mark the chain for reset because mutating the snapshot changes
    // its initial state hash. If hibernate is still in flight, record the stop so the arriving
    // snapshot is stripped before the bubble can reopen.
    if (bubble && bubble.status !== 'active') {
      if (bubble.snapshot) stopProgramInSnapshot(bubble, machineId);
      if (bubble.hibernating) {
        if (!bubble.stoppedPrograms) bubble.stoppedPrograms = new Set();
        bubble.stoppedPrograms.add(machineId);
      }
    }
    if (bubble?.status === 'active' && workers.get(bubble.worker_id)) {
      const reply = await sendRpc(workers.get(bubble.worker_id), { type: 'machine_control_program', action: 'stop', bubble_id: bubble.bubble_id, machine_id: machineId });
      state = reply.program ?? state;
      setModeFromWorker(machineId, bubble, reply.control_mode);
    } else if (machineModes.get(machineId) === 'program') {
      machineModes.set(machineId, 'brake_hold');
    }
    if (ctl) {
      ctl.program = null;
      ctl.programState = state ? { ...state, active: false, stopped_reason: state.stopped_reason ?? 'stopped' } : null;
    }
    parkSoon(machineId);
    return { machine_id: machineId, bubble_id: bubble?.bubble_id ?? null, control_mode: machineModes.get(machineId) ?? 'stock_firmware', program: ctl?.programState ?? null };
  }

  // ------------------------------------------------------------------
  // adf/1 programs: the world's physical steps, driven in live bubbles
  // ------------------------------------------------------------------

  /** Take the world's `adf/1` physical steps (go_to, dig, dump, grade). Returns a detach function. */
  function attachProgramDriver() {
    if (detachProgramDriver) return detachProgramDriver;
    if (typeof stage?.v3?.registerPhysicsDriver !== 'function') return null;
    const off = stage.v3.registerPhysicsDriver(handleProgramNote);
    detachProgramDriver = () => {
      try { off?.(); } catch { /* the world may already be closed */ }
      detachProgramDriver = null;
    };
    return detachProgramDriver;
  }

  function handleProgramNote(note) {
    if (closed || !note || typeof note.machineId !== 'string') return;
    const id = note.machineId;
    if (note.type === 'start') {
      const known = programGoals.get(id);
      if (known && known.key === note.key) {
        // The world asks again when its hold runs out: wake a bubble that is gone or never came up.
        const bubble = bubbles.get(machineToBubble.get(id));
        if (blockStates.get(id)?.blocked) return;
        if (known.status === 'pending' || (known.status === 'active' && bubble?.status !== 'active')) dispatchProgramGoal(known);
        return;
      }
      const legs = Array.isArray(note.legs) && note.legs.length ? note.legs
        : [{ pos: note.targetPos, dig: note.action === 'dig' || note.action === 'grade' }];
      const goal = {
        machineId: id, key: note.key, siteId: note.siteId, action: note.action, legs, leg: 0,
        status: 'waking', dispatches: 0, dispatchedAt: null, since: now(), wake_failures: 0, next_wake_ms: 0,
      };
      // A new step starts with a clean slate: an old step's refusals do not count against it.
      if (blockStates.get(id)?.key !== note.key) blockStates.delete(id);
      else if (blockStates.get(id)?.blocked) return;
      programGoals.set(id, goal);
      events.emit('program_step', { machine_id: id, key: note.key, action: note.action, phase: 'started', legs });
      dispatchProgramGoal(goal);
      return;
    }
    if (note.type === 'stop') {
      const goal = programGoals.get(id);
      if (goal && goal.key !== note.key) return;
      if (goal) {
        programGoals.delete(id);
        events.emit('program_step', { machine_id: id, key: note.key, action: note.action, phase: 'dropped', reason: note.reason });
      }
      clearWorkerGoal(id);
      parkSoon(id);
    }
  }

  // A machine a player drives through a live controller keeps that mode: the step's goal is set
  // under it, and the step ends when the machine gets there.
  function programMode(machineId) {
    // An upload or actuation still waiting on the worker: the step's mode RPC queues behind it on the same socket.
    const pendingMode = machineControl.get(machineId)?.pendingMode;
    if (pendingMode && machineControl.get(machineId)?.pending) return pendingMode;
    const mode = machineModes.get(machineId);
    // An adf-ctrl/1 program or a timed actuation keeps its mode: a world step only sets the goal.
    if (mode === 'program' || (mode === 'manual_drive' && actuateActive(machineId))) return mode;
    const steered = (mode === 'external_ws' || mode === 'manual_drive') && (activeCtrlHandles.get(machineId)?.size ?? 0) > 0;
    return steered ? mode : 'stock_firmware';
  }

  async function dispatchProgramGoal(goal) {
    const id = goal.machineId, leg = goal.legs[goal.leg], token = ++goal.dispatches;
    goal.status = 'waking';
    try {
      const mode = programMode(id);
      const speculative = mode === 'manual_drive' && (activeCtrlHandles.get(id)?.size ?? 0) === 0;
      const reply = await setControlMode(id, mode, {
        ...(goal.siteId ? { site: goal.siteId } : {}),
        waypoint: [leg.pos[0], leg.pos[1]],
        dig: Boolean(leg.dig),
        preserveCodeControl: true,
        ...(speculative ? { speculativeMode: true } : {}),
      });
      if (programGoals.get(id) !== goal || goal.dispatches !== token) return;
      goal.status = 'active';
      goal.dispatchedAt = now();
      const timer = parkTimers.get(reply.bubble_id);
      if (timer) {
        clearTimeout(timer);
        parkTimers.delete(reply.bubble_id);
      }
    } catch (err) {
      // No worker, or the wake was refused: the machine waits where it is. The wake sweep tries
      // again (backing off), the world asks again when its hold runs out, and a worker coming
      // online picks it up at once.
      if (programGoals.get(id) === goal && goal.dispatches === token) {
        goal.status = 'pending';
        goal.wake_failures = (goal.wake_failures ?? 0) + 1;
        goal.next_wake_ms = now() + wakeBackoff(goal.wake_failures);
      }
      events.emit('program_error', { machine_id: id, key: goal.key, error: String(err?.message ?? err) });
    }
  }

  function clearWorkerGoal(machineId) {
    const bubble = bubbles.get(machineToBubble.get(machineId));
    if (!bubble || bubble.status !== 'active') return;
    const worker = workers.get(bubble.worker_id);
    if (!worker) return;
    const mode = machineModes.get(machineId) ?? 'stock_firmware';
    const speculative = mode === 'manual_drive' && (activeCtrlHandles.get(machineId)?.size ?? 0) === 0;
    const gen = generationOf(machineId);
    const prevActuate = machineControl.get(machineId)?.actuate ?? null;
    sendRpc(worker, {
      type: 'machine_control_mode',
      bubble_id: bubble.bubble_id,
      machine_id: machineId,
      mode,
      preserve_code_control: true,
      ...(speculative ? { speculative_mode: true } : {}),
      waypoint: null,
      dig: false,
    }).then((reply) => {
      if (generationOf(machineId) !== gen) return;
      if (bubbles.get(machineToBubble.get(machineId)) !== bubble || bubble.status !== 'active') return;
      if (reply?.mode && CONTROL_MODES.includes(reply.mode) && machineModes.get(machineId) === mode) {
        if (reply.mode !== mode && mode === 'manual_drive') {
          if ((machineControl.get(machineId)?.actuate ?? null) !== prevActuate
            || (activeCtrlHandles.get(machineId)?.size ?? 0) > 0) return;
        }
        machineModes.set(machineId, reply.mode);
        const spec = bubble.machine_specs?.find((m) => m.id === machineId);
        if (spec) spec.control_mode = reply.mode;
        if (reply.mode !== 'manual_drive') {
          const ctl = machineControl.get(machineId);
          if (ctl) ctl.actuate = null;
          if (mode === 'manual_drive') parkSoon(machineId);
        }
      }
    }).catch(() => {});
  }

  /** Hibernate the machine's bubble once none of its machines runs a program step or a live controller. */
  function parkSoon(machineId) {
    const bid = machineToBubble.get(machineId);
    if (!bid || closed) return;
    const prior = parkTimers.get(bid);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      if (parkTimers.get(bid) === timer) parkTimers.delete(bid);
      parkIfIdle(bid);
    }, Math.max(0, programIdleGraceMs));
    timer.unref?.();
    parkTimers.set(bid, timer);
  }

  function parkIfIdle(bubbleId) {
    const b = bubbles.get(bubbleId);
    if (closed || !b || b.status !== 'active') return;
    const busy = b.machines.some((mid) => programGoals.has(mid) || codeDriven(mid)
      || (activeCtrlHandles.get(mid)?.size ?? 0) > 0
      || machineModes.get(mid) === 'external_ws' || machineModes.get(mid) === 'manual_drive');
    if (busy) return;
    hibernateBubble(bubbleId).catch(() => {});
  }

  /** The failure a receipt reports for a machine, or null. */
  function failureOf(m) {
    if (Object.hasOwn(m, 'failure_reason')) return PHYSICAL_FAILURES.has(m.failure_reason) ? m.failure_reason : null;
    // A worker that predates failure_reason only has its status to go by.
    if (m.status === 'tipped' || m.status === 'browned_out') return m.status;
    return m.status === 'stuck' ? 'stalled' : null;
  }

  /** After a receipt settled: end the machine's program step if the bubble says it is done or cannot be. */
  function reviewProgramGoal(m, msg) {
    const goal = programGoals.get(m.id);
    if (!goal || goal.status !== 'active') return;
    const leg = goal.legs[goal.leg];
    if (Array.isArray(m.waypoint)) {
      if (m.waypoint.length < 2 || Math.hypot(m.waypoint[0] - leg.pos[0], m.waypoint[1] - leg.pos[1]) > GOAL_MATCH_M) return;
    } else if (!(msg.t_start_ms >= goal.dispatchedAt)) return;
    const failure = failureOf(m);
    if (failure) {
      endProgramGoal(goal, 'failed', () => stage.v3.failPhysicsStep(goal.machineId, failure,
        m.failure_detail && typeof m.failure_detail === 'object' ? m.failure_detail : {}, { key: goal.key }), failure);
      return;
    }
    if (m.goal_reached !== true) return;
    if (goal.leg < goal.legs.length - 1) {
      goal.leg += 1;
      events.emit('program_step', { machine_id: goal.machineId, key: goal.key, action: goal.action, phase: 'leg', leg: goal.leg });
      dispatchProgramGoal(goal);
      return;
    }
    endProgramGoal(goal, 'completed', () => stage.v3.completePhysicsStep(goal.machineId, { key: goal.key }));
  }

  function endProgramGoal(goal, phase, write, reason) {
    if (typeof stage?.v3?.completePhysicsStep !== 'function') return;
    try {
      write();
    } catch (err) {
      // Busy (503): the worker still reports the same next second, so it is tried again then.
      if (err?.status === 503) return;
      events.emit('program_error', { machine_id: goal.machineId, key: goal.key, error: String(err?.message ?? err) });
      if (err?.status !== 409) return;
      // The world has moved the machine on (stale_step, no_physics_step): this goal is over.
    }
    if (programGoals.get(goal.machineId) === goal) programGoals.delete(goal.machineId);
    events.emit('program_step', { machine_id: goal.machineId, key: goal.key, action: goal.action, phase, ...(reason && { reason }) });
    clearWorkerGoal(goal.machineId);
    parkSoon(goal.machineId);
  }

  function addCtrlHandle(machineId, handle) {
    if (!activeCtrlHandles.has(machineId)) activeCtrlHandles.set(machineId, new Set());
    activeCtrlHandles.get(machineId).add(handle);
  }

  function dropCtrlHandle(machineId, handle) {
    const set = activeCtrlHandles.get(machineId);
    if (!set) return;
    set.delete(handle);
    if (set.size === 0) activeCtrlHandles.delete(machineId);
  }

  /**
   * Attach a 50 Hz external ML control client for `machineId` over the worker's
   * dedicated `/ctrl/:machineId` socket (completely isolated from `/pose`).
   * `opts.onClose(reason)` runs once if the worker side goes away (so the caller can
   * close its own client socket); it does not run when the caller closes the handle.
   */
  async function attachControlClient(machineId, onObsBytes, { onClose = null } = {}) {
    // A launch or landing while this attach waits ends it: no session may bind the old site.
    const gen = generationOf(machineId);
    const stale = () => generationOf(machineId) !== gen;
    const refuseStale = () => {
      if (typeof onClose === 'function') {
        try { onClose('detached', { code: 4409 }); } catch { /* caller error isolated */ }
      }
      return detachedError();
    };
    let bubble;
    try {
      bubble = await wakeMachine(machineId);
    } catch (err) {
      if (stale()) throw refuseStale();
      throw err;
    }
    if (stale()) throw refuseStale();
    bubble.last_activity_ms = now();
    const worker = workers.get(bubble.worker_id);
    if (!worker) throw new Error(`worker ${bubble.worker_id} unavailable`);

    let handle;
    let finished = false;
    // Idempotent: the handle leaves activeCtrlHandles exactly once, however it ends.
    const finish = (reason, byClient, code = 1011) => {
      if (finished) return;
      finished = true;
      if (handle) {
        handle.closed = true;
        dropCtrlHandle(machineId, handle);
      }
      if (!byClient && typeof onClose === 'function') {
        try { onClose(reason, { code }); } catch { /* caller error isolated */ }
      }
    };

    if (worker.adapter) {
      const adapterCtrl = worker.adapter.attachControl(machineId, onObsBytes, {
        onClose: (reason) => finish(reason || 'worker_closed', false),
      });
      handle = {
        bubble_id: bubble.bubble_id,
        worker_id: worker.worker_id,
        arch: bubble.arch,
        closed: false,
        sendControlFrame(bytes) {
          const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          decodeControlFrame(buf); // Validate 88 B versioned frame
          bubble.last_activity_ms = now();
          adapterCtrl.send(buf);
        },
        sendJson(obj) {
          bubble.last_activity_ms = now();
          adapterCtrl.sendJson?.(obj);
        },
        close() {
          if (finished) return;
          finish('client_closed', true);
          adapterCtrl.close?.();
        },
        // Server-side end (the machine left): the client hears it, then the worker side closes.
        terminate(reason = 'machine_detached') {
          if (finished) return;
          finish(reason, false, 4409);
          adapterCtrl.close?.();
        },
      };
    } else {
      const ctrlUrl = `${worker.endpoints.ctrl}/${encodeURIComponent(machineId)}`;
      const ws = new WebSocket(ctrlUrl, { headers: authHeaders(), perMessageDeflate: false });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(new Error('worker_ctrl_connect_timeout')), CTRL_CONNECT_TIMEOUT_MS);
        timer.unref?.();
        function fail(err) {
          clearTimeout(timer);
          ws.off('open', opened);
          ws.off('error', fail);
          ws.off('close', closedEarly);
          try { ws.terminate(); } catch { /* ignore */ }
          reject(err);
        }
        function closedEarly() { fail(new Error('worker_ctrl_closed')); }
        function opened() {
          clearTimeout(timer);
          ws.off('error', fail);
          ws.off('close', closedEarly);
          resolve();
        }
        ws.once('open', opened);
        ws.on('error', fail);
        ws.once('close', closedEarly);
      }).catch((err) => {
        // Keep one error listener so a late socket error cannot crash the process.
        ws.on('error', () => {});
        if (stale()) throw refuseStale();
        throw err;
      });
      if (stale()) {
        ws.on('error', () => {});
        try { ws.terminate(); } catch { /* ignore */ }
        throw refuseStale();
      }
      // Persistent listeners: a worker that drops or errors tears the handle down once,
      // and an 'error' without a listener would otherwise throw from the EventEmitter.
      ws.on('error', () => finish('worker_error', false));
      ws.on('close', () => finish('worker_closed', false));
      ws.on('message', (data, isBinary) => {
        if (isBinary && typeof onObsBytes === 'function') {
          onObsBytes(data instanceof Uint8Array ? data : new Uint8Array(data));
        }
      });
      const closeUpstream = () => {
        // Send an emergency_stop frame first so the robot enters brake_hold.
        if (ws.readyState === WebSocket.OPEN) {
          try {
            const stopFrame = encodeControlFrame({
              seq: 0,
              client_ts_ms: now(),
              robot_slot: 0,
              ttl_ms: 0,
              ctrl: [],
              emergency_stop: true,
            });
            ws.send(stopFrame, { binary: true });
          } catch { /* ignore */ }
          ws.close();
        } else if (ws.readyState === WebSocket.CONNECTING) {
          try { ws.terminate(); } catch { /* ignore */ }
        }
      };
      handle = {
        bubble_id: bubble.bubble_id,
        worker_id: worker.worker_id,
        arch: bubble.arch,
        closed: false,
        sendControlFrame(bytes) {
          const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (buf.byteLength !== CTRL_FRAME_BYTES) {
            throw new RangeError(`Control frame must be ${CTRL_FRAME_BYTES} bytes`);
          }
          decodeControlFrame(buf); // Strict version, framing & finite-value validation before forwarding
          bubble.last_activity_ms = now();
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(buf, { binary: true });
          }
        },
        sendJson(obj) {
          bubble.last_activity_ms = now();
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(obj));
          }
        },
        close() {
          if (finished) return;
          finish('client_closed', true);
          closeUpstream();
        },
        // Server-side end (the machine left): the client hears it, then the worker side closes.
        terminate(reason = 'machine_detached') {
          if (finished) return;
          finish(reason, false, 4409);
          closeUpstream();
        },
      };
      if (ws.readyState !== WebSocket.OPEN) finish('worker_closed', false);
    }

    if (!finished) addCtrlHandle(machineId, handle);
    else handle.closed = true;
    return handle;
  }

  function subscribeSitePoses(site, listener) {
    if (!poseSubscribers.has(site)) poseSubscribers.set(site, new Set());
    poseSubscribers.get(site).add(listener);
    const pEntry = provingBubbles.get(site);
    if (pEntry) {
      const t = now();
      pEntry.ever_connected = true;
      pEntry.last_client_ms = t;
      pEntry.last_activity_ms = t;
    }
    return () => {
      poseSubscribers.get(site)?.delete(listener);
      const cur = provingBubbles.get(site);
      if (cur) cur.last_client_ms = now();
    };
  }

  async function pushVoxelEdit(bubbleId, edit) {
    const bubble = bubbles.get(bubbleId);
    if (!bubble || bubble.status !== 'active') return { ok: false, reason: 'bubble_not_active' };
    const worker = workers.get(bubble.worker_id);
    if (!worker) return { ok: false, reason: 'worker_offline' };
    return sendRpc(worker, { type: 'bubble_voxel_edit', bubble_id: bubbleId, edit });
  }

  // ------------------------------------------------------------------
  // Proving-ground bubbles (interactive sessions; server/v3/proving.js)
  // ------------------------------------------------------------------

  /**
   * Run one headless proving-ground course on an online worker (`proving_run`, answered by
   * `proving_result`). Nothing here touches the world or a bubble.
   */
  async function runProving(payload, { timeoutMs = 30_000 } = {}) {
    if (closed) throw new Error('bridge_closed');
    const worker = selectWorker();
    if (!worker) throw new Error('no_online_physics_worker');
    const reply = await sendRpc(worker, { ...payload, type: 'proving_run' }, timeoutMs);
    if (reply?.type !== 'proving_result') throw new Error(String(reply?.error || 'bad_proving_reply'));
    return { ...reply, worker_id: worker.worker_id, arch: worker.arch };
  }

  /**
   * Hand a proving bubble's receipt to its session (`onCheckpoint`) and nothing else. A receipt
   * for a closed or unknown proving bubble, or from a worker other than its own, is dropped.
   */
  function routeProvingCheckpoint(msg, worker = null) {
    const entry = provingBubbles.get(msg.bubble_id);
    if (!entry || entry.status !== 'active') return refuseReceipt('proving_bubble_closed', [`no proving bubble ${msg.bubble_id}`]);
    if (worker && worker.worker_id !== entry.worker_id) return refuseReceipt('stale_worker', [`proving bubble ${msg.bubble_id} runs on ${entry.worker_id}`]);
    const edits = Array.isArray(msg.voxel_edits) ? msg.voxel_edits.filter((ed) => ed && (ed.op === 'dig' || ed.op === 'place') && ed.spec && typeof ed.spec === 'object') : [];
    const machines = Array.isArray(msg.machines) ? msg.machines.filter((m) => m?.id === entry.machine_id) : [];
    for (const m of machines) entry.state = m;
    try {
      entry.onCheckpoint?.({ bubble_id: entry.bubble_id, t_start_ms: msg.t_start_ms, t_end_ms: msg.t_end_ms, machines, voxel_edits: edits });
    } catch (err) {
      events.emit('proving_error', { bubble_id: entry.bubble_id, error: String(err?.message ?? err) });
    }
    return { ok: true, proving: true, voxel_edits: edits.length };
  }

  /**
   * Open an interactive proving bubble: one machine (`design`), id = pose site = bubble id, in
   * manual_drive, paced in real time on the given proving terrain. `onCheckpoint(receipt)` gets
   * its 1 Hz receipts (voxel edits included); nothing of it is ever settled to the world.
   */
  async function openProvingBubble({ bubbleId, design, links_physics, terrain, center = [0, 0], pos = null, heading = 0,
    seed = 0, battery_mJ, onCheckpoint = null, paceRealtime = true, arch = null } = {}) {
    if (closed) throw new Error('bridge_closed');
    if (!isProvingId(bubbleId)) throw new Error('bad_proving_bubble_id');
    if (provingBubbles.has(bubbleId)) throw new Error('proving_bubble_exists');
    if (!design || design.format !== 'adf/1') throw new Error('proving_needs_adf1');
    const worker = selectWorker({ pinnedArch: arch });
    if (!worker) throw new Error('no_online_physics_worker');
    const tOpen = now();
    const entry = {
      bubble_id: bubbleId, site: bubbleId, machine_id: bubbleId, worker_id: worker.worker_id, arch: worker.arch,
      status: 'opening', onCheckpoint, state: null, opened_at_ms: tOpen, last_activity_ms: tOpen,
      ever_connected: false, last_client_ms: tOpen, model_hash: null,
      ctrlBusy: false, ctrlNext: null,
    };
    provingBubbles.set(bubbleId, entry);
    const machine = {
      id: bubbleId, pos: Array.isArray(pos) ? pos : [center[0], center[1]], heading, design,
      ...(links_physics !== undefined && { links_physics }),
      battery_mJ: Number.isFinite(battery_mJ) ? battery_mJ : 500 * 3_600_000,
      control_mode: 'manual_drive',
    };
    let reply;
    try {
      reply = await sendRpc(worker, {
        type: 'bubble_open', bubble_id: bubbleId, site: bubbleId, arch: worker.arch, center, terrain: terrain || {},
        seed, t_start_ms: now(), machines: [machine], pace_realtime: paceRealtime,
      }, PROVING_OPEN_TIMEOUT_MS);
    } catch (err) {
      if (provingBubbles.get(bubbleId) === entry) provingBubbles.delete(bubbleId);
      throw err;
    }
    worker.active_bubbles += 1;
    if (provingBubbles.get(bubbleId) !== entry || closed) {
      // Closed while bubble_open was in flight: shut the worker's bubble straight away.
      worker.active_bubbles = Math.max(0, worker.active_bubbles - 1);
      await sendRpc(worker, { type: 'bubble_hibernate', bubble_id: bubbleId }).catch(() => {});
      throw new Error('proving_bubble_closed');
    }
    entry.status = 'active';
    entry.model_hash = reply?.model_hash ?? null;
    entry.terrain_patch_hash = reply?.terrain_patch_hash ?? null;
    events.emit('proving_opened', { bubble_id: bubbleId, worker_id: worker.worker_id });
    return provingInfo(entry);
  }

  function provingClientCount(bubbleId) {
    const entry = provingBubbles.get(bubbleId);
    if (!entry) return 0;
    return (poseSubscribers.get(entry.site)?.size ?? 0) + (activeCtrlHandles.get(entry.machine_id)?.size ?? 0);
  }

  function provingInfo(entry) {
    return {
      bubble_id: entry.bubble_id, site: entry.site, machine_id: entry.machine_id, worker_id: entry.worker_id, arch: entry.arch,
      status: entry.status, model_hash: entry.model_hash, opened_at_ms: entry.opened_at_ms, last_activity_ms: entry.last_activity_ms,
      clients: provingClientCount(entry.bubble_id), ever_connected: Boolean(entry.ever_connected), last_client_ms: entry.last_client_ms,
    };
  }

  /** End a proving bubble: its control and pose clients are told, its worker bubble is dropped unsettled. */
  async function closeProvingBubble(bubbleId, reason = 'proving_closed') {
    const entry = provingBubbles.get(bubbleId);
    if (!entry) return { ok: false, reason: 'not_found' };
    provingBubbles.delete(bubbleId);
    const wasActive = entry.status === 'active';
    entry.status = 'closed';
    closeControlHandles(entry.machine_id, reason);
    const subs = poseSubscribers.get(entry.site);
    if (subs) {
      for (const fn of [...subs]) {
        try { fn({ type: 'proving_closed', bubble_id: bubbleId, reason }); } catch { /* listener error isolated */ }
      }
    }
    const worker = workers.get(entry.worker_id);
    if (worker && wasActive) {
      worker.active_bubbles = Math.max(0, worker.active_bubbles - 1);
      // The reply carries a final receipt: it is dropped, as every proving receipt is for the world.
      await sendRpc(worker, { type: 'bubble_hibernate', bubble_id: bubbleId }).catch(() => {});
    }
    events.emit('proving_closed', { bubble_id: bubbleId, reason });
    return { ok: true, bubble_id: bubbleId };
  }

  /** Push a server-side SDF edit (`{ op, spec }`) into a proving bubble's physics. */
  async function applyProvingVoxelEdit(bubbleId, edit) {
    const entry = provingBubbles.get(bubbleId);
    if (!entry || entry.status !== 'active') return { ok: false, reason: 'proving_bubble_closed' };
    const worker = workers.get(entry.worker_id);
    if (!worker) return { ok: false, reason: 'worker_offline' };
    entry.last_activity_ms = now();
    return sendRpc(worker, { type: 'bubble_voxel_edit', bubble_id: bubbleId, edit });
  }

  /** Send an event (`proving_sdf_edit`, ...) to every pose client of a proving bubble. */
  function broadcastProvingEvent(bubbleId, event) {
    const entry = provingBubbles.get(bubbleId);
    if (!entry) return 0;
    const subs = poseSubscribers.get(entry.site);
    if (!subs) return 0;
    const frame = { ...event, bubble_id: bubbleId, site: entry.site };
    let sent = 0;
    for (const fn of [...subs]) {
      try { fn(frame); sent += 1; } catch { /* listener error isolated */ }
    }
    return sent;
  }

  /**
   * Drive a proving bubble's machine with sanitized control JSON (`{ manual }` or `{ waypoint, dig? }`,
   * orch2-physics.js sanitizeControlJson). Commands are coalesced: while one is with the worker
   * only the newest waiting one is kept.
   */
  function sendProvingControl(bubbleId, safe) {
    const entry = provingBubbles.get(bubbleId);
    if (!entry || entry.status !== 'active') return false;
    entry.last_activity_ms = now();
    entry.ctrlNext = safe;
    if (entry.ctrlBusy) return true;
    const worker = workers.get(entry.worker_id);
    if (!worker) return false;
    entry.ctrlBusy = true;
    (async () => {
      try {
        while (entry.ctrlNext && entry.status === 'active') {
          const cmd = entry.ctrlNext;
          entry.ctrlNext = null;
          const msg = { type: 'machine_control_mode', machine_id: entry.machine_id, bubble_id: bubbleId };
          if (cmd.manual) Object.assign(msg, { mode: 'manual_drive', manual: cmd.manual });
          else if (cmd.waypoint) Object.assign(msg, { mode: 'stock_firmware', waypoint: cmd.waypoint, ...(cmd.dig !== undefined && { dig: cmd.dig }) });
          else continue;
          await sendRpc(worker, msg, PROVING_CTRL_TIMEOUT_MS).catch((err) => {
            events.emit('proving_error', { bubble_id: bubbleId, error: String(err?.message ?? err) });
          });
        }
      } finally {
        entry.ctrlBusy = false;
      }
    })();
    return true;
  }

  /**
   * A control session for a proving bubble's machine, shaped as attachControlClient's handle:
   * JSON commands only (the 88 B binary frames are for Mars machines' external ML clients).
   * Closed with the bubble (closeProvingBubble) through `onClose`.
   */
  function attachProvingControl(bubbleId, { onClose = null } = {}) {
    const entry = provingBubbles.get(bubbleId);
    if (!entry || entry.status !== 'active') throw new Error('proving_bubble_closed');
    const tAttach = now();
    entry.ever_connected = true;
    entry.last_client_ms = tAttach;
    entry.last_activity_ms = tAttach;
    let finished = false;
    const handle = {
      bubble_id: bubbleId, arch: entry.arch, closed: false, proving: true,
      sendControlFrame() { throw new Error('proving_json_only'); },
      sendJson(obj) { if (!finished) sendProvingControl(bubbleId, obj); },
      close() {
        if (finished) return;
        finished = true;
        handle.closed = true;
        dropCtrlHandle(entry.machine_id, handle);
        entry.last_client_ms = now();
      },
      terminate(reason = 'proving_closed') {
        if (finished) return;
        finished = true;
        handle.closed = true;
        dropCtrlHandle(entry.machine_id, handle);
        entry.last_client_ms = now();
        if (typeof onClose === 'function') {
          try { onClose(reason, { code: 4409 }); } catch { /* caller error isolated */ }
        }
      },
    };
    addCtrlHandle(entry.machine_id, handle);
    return handle;
  }

  function clearDriverBlock(machineId) {
    if (!programGoals.has(machineId) && blockStates.get(machineId)?.key === null) blockStates.delete(machineId);
  }

  function blockInfo(machineId) {
    const st = blockStates.get(machineId);
    if (!st) return null;
    return { reason: st.reason, blocked: Boolean(st.blocked), since_ms: st.since, ...st.detail };
  }

  function getLatestReplay(machineId) {
    const ring = machineReplays.get(machineId);
    if (!ring || ring.length === 0) return null;
    return {
      machine_id: machineId,
      latest: ring[ring.length - 1],
      history_count: ring.length,
    };
  }

  function status(siteFilter = null) {
    const t = now();
    const workerList = [];
    for (const w of workers.values()) {
      const stale = !w.adapter && w.status === 'online' && heartbeatTimeoutMs > 0 && (t - w.last_heartbeat_ms > heartbeatTimeoutMs);
      workerList.push({
        worker_id: w.worker_id,
        arch: w.arch,
        platform: w.platform,
        mujoco_version: w.mujoco_version,
        capacity: w.capacity,
        active_bubbles: w.active_bubbles,
        status: stale ? 'stale' : w.status,
        latency_ms: w.latency_ms,
        last_heartbeat_ms: w.last_heartbeat_ms,
      });
    }
    const bubbleList = [];
    for (const b of bubbles.values()) {
      if (siteFilter && b.site !== siteFilter) continue;
      bubbleList.push({
        bubble_id: b.bubble_id,
        site: b.site,
        center: b.center,
        arch: b.arch,
        worker_id: b.worker_id,
        model_hash: b.model_hash,
        status: b.status,
        machines: b.machines.map((mid) => {
          const goal = programGoals.get(mid);
          const blocked = blockInfo(mid);
          return {
            id: mid,
            control_mode: machineModes.get(mid) ?? 'stock_firmware',
            state: b.machine_states.get(mid) ?? null,
            ...(goal && { program_step: { key: goal.key, action: goal.action, leg: goal.leg, legs: goal.legs, status: goal.status } }),
            ...(blocked && { blocked }),
          };
        }),
        parked: [...(b.parked ?? [])],
        last_activity_ms: b.last_activity_ms,
      });
    }
    return {
      workers: workerList,
      bubbles: bubbleList,
      defaults: PHYSICS_DEFAULTS,
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    // Proving bubbles first, while their workers can still be told.
    await Promise.all([...provingBubbles.keys()].map((bid) => Promise.race([
      closeProvingBubble(bid, 'server_closing').catch(() => {}),
      new Promise((resolve) => { const t = setTimeout(resolve, 3000); t.unref?.(); }),
    ])));
    provingBubbles.clear();
    detachProgramDriver?.();
    for (const timer of parkTimers.values()) clearTimeout(timer);
    parkTimers.clear();
    programGoals.clear();
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    if (wakeTimer) {
      clearInterval(wakeTimer);
      wakeTimer = null;
    }
    for (const handles of [...activeCtrlHandles.values()]) {
      for (const h of [...handles]) {
        try { h.close(); } catch { /* ignore */ }
      }
    }
    activeCtrlHandles.clear();
    for (const timer of settleRetryTimers.values()) clearTimeout(timer);
    settleRetryTimers.clear();
    pendingSettles.clear();
    openingBubbles.clear();
    for (const pending of pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('bridge_closed'));
    }
    pendingRpc.clear();
    for (const w of workers.values()) {
      if (w.reconnectTimer) {
        clearTimeout(w.reconnectTimer);
        w.reconnectTimer = null;
      }
      const poseWs = w.poseWs;
      const ws = w.ws;
      w.poseWs = null;
      w.ws = null;
      try { poseWs?.close(); } catch { /* ignore */ }
      try { ws?.close(); } catch { /* ignore */ }
      try { await w.adapter?.close?.(); } catch { /* ignore */ }
    }
    workers.clear();
    poseSubscribers.clear();
  }

  // Auto-register any workers configured via ADF_PHYSICS_WORKERS env var
  for (const cfg of parseWorkerEnv(env?.ADF_PHYSICS_WORKERS)) {
    registerWorker(cfg);
  }

  return {
    events,
    registerWorker,
    selectWorker,
    openBubble,
    hibernateBubble,
    detachMachine,
    wakeMachine,
    sweepIdleBubbles,
    sweepStalledBubbles,
    handleCheckpoint,
    retryPendingSettles: (bubbleId) => {
      let last = null;
      for (const [chainKey, queue] of [...pendingSettles.entries()]) {
        if (queue[0]?.msg?.bubble_id === bubbleId) {
          last = drainPendingSettles(chainKey);
        }
      }
      return last;
    },
    pendingSettleCount: (bubbleId) => {
      let total = 0;
      for (const queue of pendingSettles.values()) {
        for (const item of queue) {
          if (item.msg.bubble_id === bubbleId) total += 1;
        }
      }
      return total;
    },
    activeControlHandles: (machineId) => activeCtrlHandles.get(machineId)?.size ?? 0,
    closeControlHandles,
    // A driver's own command (a mode switch, a new control session) lifts a hand-driven
    // machine's blocked mark; program steps go through the inner functions and never do.
    setControlMode: (machineId, mode, opts) => {
      clearDriverBlock(machineId);
      return setControlMode(machineId, mode, opts);
    },
    attachControlClient: (machineId, onObsBytes, opts) => {
      clearDriverBlock(machineId);
      return attachControlClient(machineId, onObsBytes, opts);
    },
    subscribeSitePoses,
    pushVoxelEdit,
    getLatestReplay,
    getControlMode: (machineId) => machineModes.get(machineId) ?? 'stock_firmware',
    getMachineTelemetry,
    actuateMachine: (machineId, cmd, opts) => {
      clearDriverBlock(machineId);
      return actuateMachine(machineId, cmd, opts);
    },
    setMachineDamping,
    setMachineControlProgram: (machineId, program, opts) => {
      clearDriverBlock(machineId);
      return setMachineControlProgram(machineId, program, opts);
    },
    stopMachineControlProgram,
    codeDriven,
    attachProgramDriver,
    handleProgramNote,
    programStep: (machineId) => {
      const goal = programGoals.get(machineId);
      return goal ? { key: goal.key, action: goal.action, leg: goal.leg, legs: goal.legs, status: goal.status } : null;
    },
    getBubbleForMachine: (machineId) => bubbles.get(machineToBubble.get(machineId)) ?? null,
    /** Where the world refused this machine's poses: `{ reason, refusal, attempts, blocked, at, refused_pos, blocker?, target? }`, or null. */
    blockedState: (machineId) => blockInfo(machineId),
    runProving,
    provingBubbles,
    openProvingBubble,
    closeProvingBubble,
    applyProvingVoxelEdit,
    broadcastProvingEvent,
    sendProvingControl,
    attachProvingControl,
    provingClientCount,
    getProvingBubble: (bubbleId) => {
      const entry = provingBubbles.get(bubbleId);
      return entry ? provingInfo(entry) : null;
    },
    status,
    close,
  };
}
