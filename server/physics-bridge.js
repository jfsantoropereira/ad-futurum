// Authoritative Node Physics Bridge for Ad Futurum V3 (Orchestrator 2).
//
// Manages multi-host headless MuJoCo 4.1 workers (Operator Linux x86_64 and
// Apple Silicon macOS arm64 over Tailscale WS), arch-pinned bubble scheduling,
// hibernation/wake lifecycle, separate 50 Hz control & 20 Hz pose routing,
// replay envelope logging, and authoritative 1 Hz checkpoint settlement into
// `world.v3.settleMachineDraw()` (H3).

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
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
const RAD_TO_DEG = 180 / Math.PI;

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
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((url) => ({ url }));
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
 */
export function createPhysicsBridge({
  stage,
  store = null,
  env = process.env,
  onThermalSample = null,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
  now = () => Date.now(),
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
  // bubble_id -> last validated checkpoint receipt (for H3 idempotency chaining)
  const lastCheckpoints = new Map();
  // site -> Set<Function(poseFrame)>
  const poseSubscribers = new Map();
  // machine_id -> Set<ClientCtrlHandle>
  const activeCtrlHandles = new Map();
  // Pending RPC requests: req_id -> { resolve, reject, timer }
  const pendingRpc = new Map();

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
          handleCheckpoint(msg);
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
        cfg.adapter.onCheckpoint((ckpt) => handleCheckpoint(ckpt));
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
   * registered Linux `x86_64` and Mac Mini `arm64` workers.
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
    if (stage?.v3 && typeof stage.v3.getMachineSnapshot === 'function') {
      try {
        const snap = stage.v3.getMachineSnapshot(id);
        pos ??= snap.state?.pos ? [snap.state.pos[0], snap.state.pos[1]] : [0, 0];
        battery_mJ ??= snap.battery_mJ;
        heading ??= snap.state?.heading ?? 0;
        site ??= snap.siteId;
        design ??= snap.spec?.design;
        links_physics ??= snap.spec?.v3?.links_physics;
      } catch { /* machine may not exist in test-only mock stage */ }
    }
    return {
      ...machineInput,
      id,
      pos: pos ?? [0, 0],
      heading: heading ?? 0,
      battery_mJ: battery_mJ ?? 500 * 3_600_000,
      control_mode: machineModes.get(id) ?? machineInput.control_mode ?? 'stock_firmware',
      site,
      ...(design !== undefined && { design }),
      ...(links_physics !== undefined && { links_physics }),
    };
  }

  async function openBubble({
    bubbleId = null,
    site = 'jezero',
    center = null,
    machines = [],
    arch = null,
    terrain = {},
    seed = 0,
    paceRealtime,
  }) {
    const bid = bubbleId || `${site}-b-${randomUUID().slice(0, 8)}`;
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

    const machineSpecs = (machines.length > 0 ? machines : existing?.machine_specs || []).map(buildMachineOpenSpec);
    const resolvedSite = site || machineSpecs[0]?.site || existing?.site || 'jezero';
    const resolvedCenter = center || existing?.center || (
      machineSpecs[0]?.pos ? [machineSpecs[0].pos[0], machineSpecs[0].pos[1]] : [0, 0]
    );
    const tStartMs = existing?.last_t_ms ?? now();

    const openMsg = {
      type: 'bubble_open',
      bubble_id: bid,
      site: resolvedSite,
      arch: worker.arch,
      center: resolvedCenter,
      terrain: Object.keys(terrain).length > 0 ? terrain : (existing?.terrain || {}),
      seed: existing?.seed ?? seed,
      t_start_ms: tStartMs,
      machines: machineSpecs,
      ...(existing?.snapshot ? { snapshot: existing.snapshot } : {}),
      ...(paceRealtime !== undefined ? { pace_realtime: paceRealtime } : {}),
    };

    const reply = await sendRpc(worker, openMsg);
    if (reply.arch && reply.arch !== worker.arch) {
      throw new Error(`worker_arch_mismatch: expected ${worker.arch}, got ${reply.arch}`);
    }

    worker.active_bubbles += 1;
    const entry = {
      bubble_id: bid,
      site: resolvedSite,
      center: resolvedCenter,
      arch: worker.arch, // Permanently pinned for this bubble's lifetime!
      worker_id: worker.worker_id,
      model_hash: reply.model_hash,
      terrain_patch_hash: reply.terrain_patch_hash || null,
      terrain: openMsg.terrain,
      seed: openMsg.seed,
      status: 'active',
      machines: machineSpecs.map((m) => m.id),
      machine_specs: machineSpecs,
      machine_states: existing?.machine_states || new Map(),
      last_activity_ms: now(),
      last_t_ms: tStartMs,
      snapshot: null,
    };
    bubbles.set(bid, entry);
    for (const m of machineSpecs) {
      machineToBubble.set(m.id, bid);
      if (!machineModes.has(m.id)) machineModes.set(m.id, m.control_mode);
    }
    events.emit('bubble_opened', entry);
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
        if (reply?.snapshot) entry.snapshot = reply.snapshot;
        if (reply?.final_checkpoint) {
          handleCheckpoint(reply.final_checkpoint);
        }
      } catch (err) {
        events.emit('bubble_error', { bubble_id: bubbleId, error: String(err?.message ?? err) });
      }
    }
    events.emit('bubble_hibernated', entry);
    return { ok: true, bubble_id: bubbleId, arch: entry.arch, status: entry.status };
  }

  async function detachMachine(machineId) {
    const bid = machineToBubble.get(machineId);
    if (!bid) return { ok: true, detached: false };
    const entry = bubbles.get(bid);
    if (entry && entry.status === 'active') {
      await hibernateBubble(bid);
    }
    machineToBubble.delete(machineId);
    if (entry) {
      entry.machines = entry.machines.filter((id) => id !== machineId);
      entry.machine_specs = entry.machine_specs.filter((m) => m.id !== machineId);
      entry.machine_states.delete(machineId);
      entry.snapshot = null;
      if (entry.machines.length === 0) {
        bubbles.delete(bid);
        lastCheckpoints.delete(bid);
      }
    }
    events.emit('machine_detached', { machine_id: machineId, bubble_id: bid });
    return { ok: true, detached: true, bubble_id: bid };
  }

  async function wakeMachine(machineId, opts = {}) {
    const existingBid = machineToBubble.get(machineId);
    if (existingBid) {
      const b = bubbles.get(existingBid);
      if (b && b.status === 'active') {
        b.last_activity_ms = now();
        return b;
      }
      if (b && b.status === 'hibernated') {
        return openBubble({ bubbleId: b.bubble_id, site: b.site, arch: b.arch });
      }
    }
    const spec = buildMachineOpenSpec({ id: machineId, ...opts });
    return openBubble({
      bubbleId: opts.bubbleId,
      site: opts.site || spec.site || 'jezero',
      center: opts.center || [spec.pos[0], spec.pos[1]],
      machines: [spec],
      arch: opts.arch || null,
      terrain: opts.terrain || {},
      paceRealtime: opts.paceRealtime,
    });
  }

  async function sweepIdleBubbles(t = now()) {
    if (!(idleTimeoutMs > 0)) return [];
    const hibernated = [];
    for (const b of bubbles.values()) {
      if (b.status !== 'active') continue;
      const hasCtrlClient = b.machines.some((mid) => (activeCtrlHandles.get(mid)?.size ?? 0) > 0);
      if (hasCtrlClient) {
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

  function handleCheckpoint(msg) {
    const valid = validateCheckpointReceipt(msg);
    if (!valid.ok) {
      return { ok: false, error: 'invalid_receipt', errors: valid.errors };
    }

    const bubble = bubbles.get(msg.bubble_id);
    if (bubble && bubble.arch !== msg.arch) {
      return {
        ok: false,
        error: 'arch_mismatch',
        errors: [`bubble ${msg.bubble_id} is arch-pinned to ${bubble.arch}, received ${msg.arch}`],
      };
    }

    const prev = lastCheckpoints.get(msg.bubble_id) || null;
    const seqCheck = validateCheckpointSequence(prev, msg);
    if (!seqCheck.ok) {
      events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'sequence_violation', errors: seqCheck.errors });
      return { ok: false, error: 'sequence_violation', errors: seqCheck.errors };
    }

    const ms = Math.max(0, msg.t_end_ms - msg.t_start_ms);
    const settlements = [];
    const thermalSamples = [];
    const site = bubble?.site || msg.ext?.site || null;
    const voxelEdits = Array.isArray(msg.voxel_edits) && msg.voxel_edits.length > 0
      ? msg.voxel_edits
      : undefined;

    for (let i = 0; i < msg.machines.length; i++) {
      const m = msg.machines[i];
      const heading = headingDegFromAdfQuat(m.root_quat);
      const pos2d = [m.root_pos[0], m.root_pos[2]];

      // CRITICAL INVARIANT (H3): ONLY `elec_draw_mJ` settles into `econ_meter` (kind='actuate').
      // `waste_heat_mJ` NEVER enters `econ_meter` — it is routed solely to Orch 3 thermal hook.
      let settled = null;
      if (stage?.v3 && typeof stage.v3.settleMachineDraw === 'function') {
        try {
          settled = stage.v3.settleMachineDraw({
            thingId: m.id,
            kind: 'actuate',
            mJ: m.elec_draw_mJ,
            ms,
            tStartMs: msg.t_start_ms,
            tEndMs: msg.t_end_ms,
            pos: pos2d,
            heading,
            payload: m.payload,
            voxelEdits: i === 0 ? voxelEdits : undefined,
          });
        } catch (err) {
          events.emit('checkpoint_error', { bubble_id: msg.bubble_id, error: 'settle_failed', message: String(err?.message ?? err) });
          if (bubble && bubble.status === 'active') {
            lastCheckpoints.delete(msg.bubble_id);
            hibernateBubble(msg.bubble_id).catch(() => {});
          }
          return { ok: false, error: 'settle_failed', message: String(err?.message ?? err) };
        }
      }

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
        onThermalSample(thermalSample);
      }
      events.emit('thermal', thermalSample);

      if (bubble) {
        bubble.machine_states.set(m.id, {
          status: m.status,
          root_pos: m.root_pos,
          root_quat: m.root_quat,
          joint_q: m.joint_q,
          payload: m.payload,
          battery_mJ: settled ? settled.battery_mJ : m.ext?.battery_mJ,
          t_ms: msg.t_end_ms,
        });
        bubble.last_t_ms = msg.t_end_ms;
      }

      // Sync authoritative server battery back to worker if a recharge diverged it
      if (settled && bubble && typeof m.ext?.battery_mJ === 'number') {
        if (Math.abs(settled.battery_mJ - m.ext.battery_mJ) > 10_000) {
          const worker = workers.get(bubble.worker_id);
          if (worker) {
            sendRpc(worker, {
              type: 'bubble_machine_update',
              bubble_id: msg.bubble_id,
              machine_id: m.id,
              battery_mJ: settled.battery_mJ,
            }).catch(() => {});
          }
        }
      }

      settlements.push({
        machine_id: m.id,
        elec_draw_mJ: m.elec_draw_mJ,
        waste_heat_mJ: m.waste_heat_mJ,
        spent_mJ: settled?.spent_mJ ?? m.elec_draw_mJ,
        battery_mJ: settled?.battery_mJ ?? m.ext?.battery_mJ ?? null,
        voxels: settled?.voxels?.length ?? 0,
      });
    }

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

    // Commit idempotency cursor ONLY after settlement succeeds
    lastCheckpoints.set(msg.bubble_id, msg);
    events.emit('checkpoint', { receipt: msg, settlements, thermalSamples, envelope: envelopeRecord });

    return { ok: true, settlements, thermalSamples, envelope: envelopeRecord };
  }

  // ------------------------------------------------------------------
  // Control Modes, Separate 50 Hz Control Channel, 20 Hz Pose Fan-Out
  // ------------------------------------------------------------------

  async function setControlMode(machineId, mode, opts = {}) {
    if (!CONTROL_MODES.includes(mode)) {
      throw new RangeError(`Unsupported control mode "${mode}" (expected ${CONTROL_MODES.join(', ')})`);
    }
    machineModes.set(machineId, mode);
    const bubble = await wakeMachine(machineId, opts);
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

  /**
   * Attach a 50 Hz external ML control client for `machineId` over the worker's
   * dedicated `/ctrl/:machineId` socket (completely isolated from `/pose`).
   */
  async function attachControlClient(machineId, onObsBytes) {
    const bubble = await wakeMachine(machineId);
    bubble.last_activity_ms = now();
    const worker = workers.get(bubble.worker_id);
    if (!worker) throw new Error(`worker ${bubble.worker_id} unavailable`);

    let handle;
    if (worker.adapter) {
      const adapterCtrl = worker.adapter.attachControl(machineId, onObsBytes);
      handle = {
        bubble_id: bubble.bubble_id,
        arch: bubble.arch,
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
          activeCtrlHandles.get(machineId)?.delete(handle);
          adapterCtrl.close?.();
        },
      };
    } else {
      const ctrlUrl = `${worker.endpoints.ctrl}/${encodeURIComponent(machineId)}`;
      const ws = new WebSocket(ctrlUrl, { headers: authHeaders(), perMessageDeflate: false });
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary && typeof onObsBytes === 'function') {
          onObsBytes(data instanceof Uint8Array ? data : new Uint8Array(data));
        }
      });
      handle = {
        bubble_id: bubble.bubble_id,
        arch: bubble.arch,
        sendControlFrame(bytes) {
          const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (buf.byteLength !== CTRL_FRAME_BYTES) {
            throw new RangeError(`Control frame must be ${CTRL_FRAME_BYTES} bytes`);
          }
          decodeControlFrame(buf); // Strict version & framing validation before forwarding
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
          activeCtrlHandles.get(machineId)?.delete(handle);
          // Immediately transmit emergency_stop frame on disconnect so robot enters brake_hold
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
          }
        },
      };
    }

    if (!activeCtrlHandles.has(machineId)) activeCtrlHandles.set(machineId, new Set());
    activeCtrlHandles.get(machineId).add(handle);
    return handle;
  }

  function subscribeSitePoses(site, listener) {
    if (!poseSubscribers.has(site)) poseSubscribers.set(site, new Set());
    poseSubscribers.get(site).add(listener);
    return () => {
      poseSubscribers.get(site)?.delete(listener);
    };
  }

  async function pushVoxelEdit(bubbleId, edit) {
    const bubble = bubbles.get(bubbleId);
    if (!bubble || bubble.status !== 'active') return { ok: false, reason: 'bubble_not_active' };
    const worker = workers.get(bubble.worker_id);
    if (!worker) return { ok: false, reason: 'worker_offline' };
    return sendRpc(worker, { type: 'bubble_voxel_edit', bubble_id: bubbleId, edit });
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
        machines: b.machines.map((mid) => ({
          id: mid,
          control_mode: machineModes.get(mid) ?? 'stock_firmware',
          state: b.machine_states.get(mid) ?? null,
        })),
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
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    for (const handles of activeCtrlHandles.values()) {
      for (const h of handles) {
        try { h.close(); } catch { /* ignore */ }
      }
    }
    activeCtrlHandles.clear();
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
    setControlMode,
    attachControlClient,
    subscribeSitePoses,
    pushVoxelEdit,
    getLatestReplay,
    getControlMode: (machineId) => machineModes.get(machineId) ?? 'stock_firmware',
    getBubbleForMachine: (machineId) => bubbles.get(machineToBubble.get(machineId)) ?? null,
    status,
    close,
  };
}
