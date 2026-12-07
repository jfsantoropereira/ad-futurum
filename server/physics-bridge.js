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
  CONTROL_MODES,
  CTRL_FRAME_BYTES,
  PHYSICS_DEFAULTS,
  SUPPORTED_ARCHS,
  decodeControlFrame,
  encodeControlFrame,
  makeReplayEnvelope,
  validateCheckpointReceipt,
  validateCheckpointSequence,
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
  // bubble_id -> timer that hibernates it once none of its machines runs a program step
  const parkTimers = new Map();
  let detachProgramDriver = null;

  let closed = false;
  let sweepTimer = null;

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

  function sendRpc(workerEntry, msg, timeoutMs = 8000) {
    if (workerEntry.adapter) {
      return Promise.resolve(workerEntry.adapter.rpc(msg));
    }
    if (!workerEntry.ws || workerEntry.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`worker ${workerEntry.worker_id} is not connected`));
    }
    const req_id = msg.req_id || randomUUID();
    const payload = { ...msg, req_id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(req_id);
        reject(new Error(`worker RPC timeout (${msg.type}) on ${workerEntry.worker_id}`));
      }, timeoutMs);
      pendingRpc.set(req_id, { resolve, reject, timer });
      workerEntry.ws.send(JSON.stringify(payload));
    });
  }

  function connectWorkerPoseSocket(workerEntry) {
    if (workerEntry.adapter || workerEntry.poseWs || !workerEntry.endpoints?.pose || closed) return;
    const poseUrl = `${workerEntry.endpoints.pose}/*`;
    const ws = new WebSocket(poseUrl, { headers: authHeaders(), perMessageDeflate: false });
    workerEntry.poseWs = ws;
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
        if (msg?.type === 'pose_frame') {
          fanOutPoseFrame(msg);
        }
      } catch { /* ignore malformed pose frame */ }
    });
    ws.on('close', () => {
      if (workerEntry.poseWs === ws) workerEntry.poseWs = null;
    });
    ws.on('error', () => {
      if (workerEntry.poseWs === ws) workerEntry.poseWs = null;
    });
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
        connectWorkerPoseSocket(workerEntry);
        events.emit('worker_online', workerEntry);
        for (const goal of programGoals.values()) if (goal.status === 'pending') dispatchProgramGoal(goal);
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
        try {
          handleCheckpoint(msg, { worker: workerEntry });
        } catch (err) {
          events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: err });
        }
        break;
      }
      case 'bubble_error': {
        events.emit('bubble_error', msg);
        break;
      }
      default:
        break;
    }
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
        const ws = new WebSocket(cfg.url, { headers: authHeaders(), perMessageDeflate: false });
        entry.ws = ws;
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve(entry);
          }
        };
        ws.on('open', () => {
          entry.last_heartbeat_ms = now();
        });
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
            handleWorkerMessage(entry, msg);
            if (msg?.type === 'worker_hello') finish();
          } catch { /* skip malformed worker msg */ }
        });
        ws.on('close', () => {
          entry.status = 'offline';
          if (entry.poseWs) {
            try { entry.poseWs.close(); } catch { /* ignore */ }
            entry.poseWs = null;
          }
          finish();
        });
        ws.on('error', () => {
          entry.status = 'offline';
          finish();
        });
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
    return w.active_bubbles < w.capacity;
  }

  /**
   * Pick the best online worker honoring arch pinning and balancing load across
   * registered `x86_64` and `arm64` workers.
   */
  function selectWorker({ pinnedArch = null } = {}) {
    const t = now();
    const candidates = [];
    for (const w of workers.values()) {
      if (!workerIsHealthy(w, t)) continue;
      if (pinnedArch && w.arch !== pinnedArch) continue;
      candidates.push(w);
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const loadA = a.active_bubbles / a.capacity;
      const loadB = b.active_bubbles / b.capacity;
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
      } catch { /* machine may not exist in test-only mock stage */ }
    }
    return {
      ...machineInput,
      id,
      pos: pos ?? [0, 0],
      heading: heading ?? 0,
      battery_mJ: battery_mJ ?? 500 * 3_600_000,
      control_mode: machineModes.get(id) ?? machineInput.control_mode ?? 'stock_firmware',
      committed_soil_kg: committedSoilKg,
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
  function seedTerrain(site, pos) {
    if (typeof stage?.v3?.getTerrainPatch !== 'function' || !Array.isArray(pos)) return null;
    try {
      const patch = stage.v3.getTerrainPatch(site, pos[0], pos[1]);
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

    const worker = selectWorker({ pinnedArch: requiredArch });
    if (!worker) {
      throw new Error(
        requiredArch
          ? `no_online_worker_for_arch:${requiredArch}`
          : 'no_online_physics_worker'
      );
    }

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
    let resolvedCenter = center || (!resync && existing?.center) || (
      machineSpecs[0]?.pos ? [machineSpecs[0].pos[0], machineSpecs[0].pos[1]] : [0, 0]
    );
    let resolvedTerrain = Object.keys(terrain).length > 0 ? terrain : (!resync && existing?.terrain) || {};
    if (resync && Object.keys(terrain).length === 0) {
      const seeded = seedTerrain(resolvedSite, resolvedCenter);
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

    // Capture each machine's generation before awaiting the worker RPC: if a machine launches
    // or lands while bubble_open is in flight, this open must never overwrite a newer binding
    // or replay buffered receipts for the departed machine.
    const startGens = new Map(machineSpecs.map((m) => [m.id, generationOf(m.id)]));

    // Receipts can race the bubble_opened reply; hold them until the bubble is registered.
    openingBubbles.set(bid, { worker_id: worker.worker_id, buffered: [] });
    let reply;
    try {
      reply = await sendRpc(worker, openMsg);
      if (reply.arch && reply.arch !== worker.arch) {
        throw new Error(`worker_arch_mismatch: expected ${worker.arch}, got ${reply.arch}`);
      }
    } catch (err) {
      openingBubbles.delete(bid);
      throw err;
    }
    const buffered = openingBubbles.get(bid)?.buffered ?? [];
    openingBubbles.delete(bid);

    const staleIds = new Set(machineSpecs.filter((m) => generationOf(m.id) !== startGens.get(m.id)).map((m) => m.id));
    if (staleIds.size > 0 && staleIds.size === machineSpecs.length) {
      // Every machine in this open was detached while bubble_open was in flight: shut down the
      // worker's bubble directly without touching bubbles, machineToBubble, or buffered receipts,
      // so a newer destination binding cannot be overwritten or erased.
      await sendRpc(worker, { type: 'bubble_hibernate', bubble_id: bid }).catch(() => {});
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
    const chainId = (!resync && existing?.chain_id) ? existing.chain_id : `${bid}#${++nextChainId}`;
    if (resync && existing?.chain_id) lastCheckpoints.delete(existing.chain_id);
    worker.active_bubbles += 1;
    // A worker restored from its own snapshot already carries the soil it counted; a fresh
    // one starts at zero and is offset by what the world has committed.
    const restored = Boolean(openMsg.snapshot);
    const soilBase = new Map();
    for (const m of liveSpecs) {
      const kept = restored ? existing?.soil_base?.get(m.id) : undefined;
      // Only a machine the snapshot already holds carries its count in the worker; one added
      // on this open starts at zero there and keeps the world's committed soil as its base.
      const inSnapshot = restored && Boolean(existing?.machines?.includes(m.id));
      soilBase.set(m.id, kept ?? (inSnapshot ? 0 : (m.committed_soil_kg ?? 0)));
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
      resync: staleIds.size > 0,
      recentering: false,
      machines: liveSpecs.map((m) => m.id),
      machine_specs: liveSpecs,
      machine_states: existing?.machine_states || new Map(),
      soil_base: soilBase,
      last_activity_ms: now(),
      last_t_ms: tStartMs,
      snapshot: null,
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
      }
      await hibernateBubble(bid).catch(() => {});
      return entry;
    }
    events.emit('bubble_opened', entry);
    for (const receipt of buffered) {
      try {
        handleCheckpoint(receipt, { worker });
      } catch (err) {
        events.emit('checkpoint_error', { bubble_id: bid, error: err });
      }
    }
    return entry;
  }

  async function hibernateBubble(bubbleId) {
    const entry = bubbles.get(bubbleId);
    if (!entry || entry.status !== 'active') return { ok: false, reason: 'not_active' };
    const worker = workers.get(entry.worker_id);
    entry.status = 'hibernated';
    if (worker) {
      worker.active_bubbles = Math.max(0, worker.active_bubbles - 1);
      try {
        const reply = await sendRpc(worker, { type: 'bubble_hibernate', bubble_id: bubbleId });
        if (reply?.snapshot && !entry.resync) entry.snapshot = reply.snapshot;
        if (reply?.final_checkpoint) {
          handleCheckpoint(reply.final_checkpoint, { worker, bubble: entry });
        }
      } catch (err) {
        events.emit('bubble_error', { bubble_id: bubbleId, error: String(err?.message ?? err) });
      }
    }
    if (entry.resync) entry.snapshot = null;
    events.emit('bubble_hibernated', entry);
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
    if (closed || !entry || entry.status !== 'active' || entry.recentering) return null;
    if (entry.terrain?.kind !== 'site' || typeof stage?.v3?.getTerrainPatch !== 'function') return null;
    const prevCenter = Array.isArray(entry.center) ? [...entry.center] : [0, 0];
    entry.recentering = true;
    entry.resync = true;
    try {
      await hibernateBubble(bubbleId);
      if (closed || bubbles.get(bubbleId) !== entry || entry.machines.length === 0) return null;
      const shouldResume = entry.machines.some((mid) => programGoals.has(mid)
        || (activeCtrlHandles.get(mid)?.size ?? 0) > 0
        || machineModes.get(mid) === 'external_ws'
        || machineModes.get(mid) === 'manual_drive');
      if (!shouldResume) return null;
      const reopened = await openBubble({
        bubbleId,
        site: entry.site,
        arch: entry.arch,
        paceRealtime: entry.pace_realtime,
      });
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
      const b = bubbles.get(existingBid);
      if (b && b.status === 'active') {
        b.last_activity_ms = now();
        return b;
      }
      if (b && b.status === 'hibernated') {
        const st = b.machine_states?.get(machineId);
        if (st?.root_pos && posNearPatchEdge(b, st.root_pos[0], st.root_pos[2])) {
          b.resync = true;
        }
        return openBubble({ bubbleId: b.bubble_id, site: b.site, arch: b.arch });
      }
    }
    const spec = buildMachineOpenSpec({ id: machineId, ...opts });
    const site = opts.site || spec.site || 'jezero';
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
      // A machine driving a program step is busy however long since anyone touched it.
      if (hasCtrlClient || b.machines.some((mid) => programGoals.has(mid))) {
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
      return refuseReceipt('sequence_violation', seqCheck.errors);
    }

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
        // The world has refused writes for a long time: stop simulating unpaid work.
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
    bubble.resync = true;
    bubble.diverged = true;
    if (bubble.status === 'active') hibernateBubble(msg.bubble_id).catch(() => {});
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
    // Receipts queued before the bubble diverged settle energy alone as well.
    if (bubble.diverged) item.energyOnly = true;
    const ms = Math.max(0, msg.t_end_ms - msg.t_start_ms);
    const rawEdits = Array.isArray(msg.voxel_edits) ? msg.voxel_edits : [];
    const entries = msg.machines.map((m) => {
      const launchedAt = item.launchedAt?.get(m.id);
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
          pos: [m.root_pos[0], m.root_pos[2]],
          heading: headingDegFromAdfQuat(m.root_quat),
          ...(m.payload !== undefined ? { payload: payloadWithBase(bubble, m.id, m.payload) } : {}),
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
        // The world refused a pose or voxel write (blocked, forbidden, voxel limits) and wrote
        // nothing: charge the energy alone, then rebuild the bubble from the world.
        events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'pose_refused', message: code });
        item.energyOnly = true;
        bubble.resync = true;
        bubble.diverged = true;
        const res = settleReceipt(item);
        if ((res.ok || res.retry) && bubble.status === 'active') hibernateBubble(msg.bubble_id).catch(() => {});
        return res.ok ? { ...res, energy_only: true, refused: code } : res;
      }
      return settleFailed(item, err);
    }

    return commitReceipt(item, ms);
  }

  /** Bookkeeping after the world transaction committed: states, thermal, replay, cursor. */
  function commitReceipt(item, ms) {
    const { msg, bubble } = item;
    const settlements = [];
    const thermalSamples = [];
    const site = bubble?.site || msg.ext?.site || null;
    const worker = workers.get(bubble.worker_id);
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

      bubble.machine_states.set(m.id, {
        status: m.status,
        root_pos: m.root_pos,
        root_quat: m.root_quat,
        joint_q: m.joint_q,
        payload: item.energyOnly ? (bubble.machine_states.get(m.id)?.payload ?? null) : payloadWithBase(bubble, m.id, m.payload),
        battery_mJ: settled ? settled.battery_mJ : m.ext?.battery_mJ,
        t_ms: msg.t_end_ms,
      });

      // Sync authoritative server battery back to worker if a recharge diverged it
      if (settled && worker && bubble.status === 'active' && typeof m.ext?.battery_mJ === 'number'
        && Math.abs(settled.battery_mJ - m.ext.battery_mJ) > 10_000) {
        sendRpc(worker, {
          type: 'bubble_machine_update',
          bubble_id: msg.bubble_id,
          machine_id: m.id,
          battery_mJ: settled.battery_mJ,
        }).catch(() => {});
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
    bubble.last_t_ms = msg.t_end_ms;

    // Record deterministic replay envelope for Stage 2 spot-audit readiness
    const envelope = makeReplayEnvelope({
      bubble_id: msg.bubble_id,
      arch: msg.arch,
      model_hash: msg.model_hash,
      mujoco_version: msg.ext?.mujoco_version || PHYSICS_DEFAULTS.mujoco_version,
      integrator: msg.ext?.integrator || PHYSICS_DEFAULTS.integrator,
      seed: msg.replay_meta?.seed ?? bubble?.seed ?? 0,
      terrain_patch_hash: msg.ext?.terrain_patch_hash || msg.replay_meta?.terrain_patch_hash || bubble?.terrain_patch_hash || '',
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

    // Commit idempotency cursor ONLY after settlement succeeds, and only if this run is still current.
    if (bubbles.get(msg.bubble_id) === bubble) {
      lastCheckpoints.set(bubble.chain_id, msg);
    } else {
      lastCheckpoints.delete(bubble.chain_id);
    }
    events.emit('checkpoint', { receipt: msg, settlements, thermalSamples, envelope: envelopeRecord });
    // Only now, with the pose, energy and soil of this second written, may a program step end.
    if (programGoals.size && !item.energyOnly) {
      for (const m of msg.machines) reviewProgramGoal(m, msg);
    }

    // Recenter site terrain patch before any active machine can roll off the heightfield edge.
    if (!item.energyOnly && bubble.status === 'active' && !bubble.recentering && bubbles.get(msg.bubble_id) === bubble) {
      const stillDriving = bubble.machines.some((mid) => programGoals.has(mid)
        || (activeCtrlHandles.get(mid)?.size ?? 0) > 0
        || machineModes.get(mid) === 'external_ws'
        || machineModes.get(mid) === 'manual_drive');
      if (stillDriving && msg.machines.some((m) => Array.isArray(m.root_pos) && posNearPatchEdge(bubble, m.root_pos[0], m.root_pos[2]))) {
        recenterBubble(bubble.bubble_id).catch(() => {});
      }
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
    if (worker) {
      await sendRpc(worker, {
        type: 'machine_control_mode',
        bubble_id: bubble.bubble_id,
        machine_id: machineId,
        mode,
        ...(opts.waypoint !== undefined ? { waypoint: opts.waypoint } : {}),
        ...(opts.dig !== undefined ? { dig: opts.dig } : {}),
        ...(opts.manual !== undefined ? { manual: opts.manual } : {}),
      });
    }
    machineModes.set(machineId, mode);
    const spec = bubble.machine_specs?.find((m) => m.id === machineId);
    if (spec) spec.control_mode = mode;
    return {
      machine_id: machineId,
      mode,
      bubble_id: bubble.bubble_id,
      site: bubble.site,
      arch: bubble.arch,
      worker_id: bubble.worker_id,
      ws_control_path: `/ws/v3/control/${encodeURIComponent(machineId)}`,
      ws_pose_path: `/ws/v3/poses/${encodeURIComponent(bubble.site)}`,
    };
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
        if (known.status === 'pending' || (known.status === 'active' && bubble?.status !== 'active')) dispatchProgramGoal(known);
        return;
      }
      const legs = Array.isArray(note.legs) && note.legs.length ? note.legs
        : [{ pos: note.targetPos, dig: note.action === 'dig' || note.action === 'grade' }];
      const goal = {
        machineId: id, key: note.key, siteId: note.siteId, action: note.action, legs, leg: 0,
        status: 'waking', dispatches: 0, dispatchedAt: null, since: now(),
      };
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
    const mode = machineModes.get(machineId);
    const steered = (mode === 'external_ws' || mode === 'manual_drive') && (activeCtrlHandles.get(machineId)?.size ?? 0) > 0;
    return steered ? mode : 'stock_firmware';
  }

  async function dispatchProgramGoal(goal) {
    const id = goal.machineId, leg = goal.legs[goal.leg], token = ++goal.dispatches;
    goal.status = 'waking';
    try {
      const reply = await setControlMode(id, programMode(id), {
        ...(goal.siteId ? { site: goal.siteId } : {}),
        waypoint: [leg.pos[0], leg.pos[1]],
        dig: Boolean(leg.dig),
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
      // No worker, or the wake was refused: the machine waits where it is. The world asks
      // again when its hold runs out, and a worker coming online picks it up at once.
      if (programGoals.get(id) === goal && goal.dispatches === token) goal.status = 'pending';
      events.emit('program_error', { machine_id: id, key: goal.key, error: String(err?.message ?? err) });
    }
  }

  function clearWorkerGoal(machineId) {
    const bubble = bubbles.get(machineToBubble.get(machineId));
    if (!bubble || bubble.status !== 'active') return;
    const worker = workers.get(bubble.worker_id);
    if (!worker) return;
    sendRpc(worker, {
      type: 'machine_control_mode',
      bubble_id: bubble.bubble_id,
      machine_id: machineId,
      mode: machineModes.get(machineId) ?? 'stock_firmware',
      waypoint: null,
      dig: false,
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
    const busy = b.machines.some((mid) => programGoals.has(mid)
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
          return {
            id: mid,
            control_mode: machineModes.get(mid) ?? 'stock_firmware',
            state: b.machine_states.get(mid) ?? null,
            ...(goal && { program_step: { key: goal.key, action: goal.action, leg: goal.leg, legs: goal.legs, status: goal.status } }),
          };
        }),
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
      try { w.poseWs?.close(); } catch { /* ignore */ }
      try { w.ws?.close(); } catch { /* ignore */ }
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
    setControlMode,
    attachControlClient,
    subscribeSitePoses,
    pushVoxelEdit,
    getLatestReplay,
    getControlMode: (machineId) => machineModes.get(machineId) ?? 'stock_firmware',
    attachProgramDriver,
    handleProgramNote,
    programStep: (machineId) => {
      const goal = programGoals.get(machineId);
      return goal ? { key: goal.key, action: goal.action, leg: goal.leg, legs: goal.legs, status: goal.status } : null;
    },
    getBubbleForMachine: (machineId) => bubbles.get(machineToBubble.get(machineId)) ?? null,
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
