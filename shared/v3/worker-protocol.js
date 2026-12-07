// Frozen V3 Physics Bubble Worker & External ML Control IPC Contract.
// Grounded directly in Phase 0B dual-host benchmarks (Operator Linux x86_64 32c +
// Mac Mini M4 arm64 over Tailscale).
//
// Key benchmark-driven invariants:
// 1. Control (50 Hz) and WebGL pose (20 Hz) traffic MUST use separate sockets.
//    Sharing one socket under heavy pose load raises control p99 from 1.36 ms -> 16 ms.
// 2. Each bubble and its replays MUST stay pinned to one CPU architecture
//    (`x86_64` or `arm64`) because MuJoCo is bit-identical within an arch, not across.
// 3. Exact servo electrical energy uses actuator-space quantities (`data.actuator_force[i]`,
//    `data.actuator_velocity[i]`) under `integrator="implicitfast"` with servo velocity gain `kv`:
//      tau_eff = tau_act - kv * (v_next - v_prev)
//      E_mech  = tau_eff * 0.5 * (v_prev + v_next) * dt
//    (Naive actuator_force * actuator_velocity overstates wheel spin-up by ~124%.)
// 4. Telescoping rounding (H4): workers accumulate float64 `cum_elec_J` and `cum_waste_heat_J`
//    inside hashed bubble state and emit `telescopingDelta_mJ(cum_start, cum_end)` per checkpoint.
//    NEVER round per 250 Hz substep.
// 5. Settlement (H3): ONLY `elec_draw_mJ` settles into `econ_meter` (kind `'actuate'`).
//    `waste_heat_mJ` feeds Orch 3's thermal solver and NEVER enters `econ_meter`.

import { MOTOR } from '../materials.js';

export const WORKER_PROTOCOL_VERSION = 1;
export const SUPPORTED_ARCHS = Object.freeze(['x86_64', 'arm64']);
export const MAX_ACTUATORS_PER_PACKET = 16;
export const CTRL_FRAME_BYTES = 24 + MAX_ACTUATORS_PER_PACKET * 4; // 88 B

export const PHYSICS_DEFAULTS = Object.freeze({
  engine: 'mujoco',
  mujoco_version: '4.1.0',
  integrator: 'implicitfast', // required so `tau_eff = tau_act - kv*(v_next - v_prev)` is exact (H2)
  physics_hz: 250,
  dt_s: 0.004,
  control_hz: 50,
  substeps_per_tick: 5, // 250 Hz / 50 Hz
  pose_hz: 20,
  lidar_hz: 20,
  lidar_rays: 32,
  checkpoint_hz: 1,
  deadman_ms: 100, // worker enforces min(ttl_ms, deadman_ms)
  bubble_radius_m: 32, // 64m x 64m local terrain + site_voxels collider patch
  max_robots_per_bubble: 10,
  separate_pose_socket: true,
  arch_pinned: true,
});

export const WORKER_MESSAGE_TYPES = Object.freeze([
  'worker_hello',
  'worker_heartbeat',
  'bubble_open',           // server -> worker (includes initial battery_mJ per machine)
  'bubble_opened',         // worker -> server
  'bubble_machine_update', // server -> worker (recharge battery_mJ, machine join/leave)
  'bubble_voxel_edit',     // server -> worker ONLY (external terrain changes pushed into live bubble)
  'bubble_checkpoint',     // worker -> server (atomic pose + elec_draw_mJ + voxel_edits[] + payload)
  'bubble_hibernate',      // server <-> worker
  'bubble_error',          // worker -> server
]);

export const CONTROL_MODES = Object.freeze([
  'stock_firmware', // built-in baseline controller driving the same MuJoCo actuators
  'external_ws',    // player's remote ML / RL / MPC policy streaming at 10-50 Hz
  'manual_drive',   // browser keyboard/gamepad interactive drive
  'brake_hold',     // dead-man's switch, browned_out, or parked hold
]);

export const MACHINE_CHECKPOINT_STATUSES = Object.freeze([
  'ok', 'tipped', 'stuck', 'stalled', 'high_centered', 'deadman', 'browned_out',
]);
const SET_CHECKPOINT_STATUSES = new Set(MACHINE_CHECKPOINT_STATUSES);

/**
 * Clamp commanded actuator force/torque to physical motor limits (H2):
 *   |tau| <= max_effort  AND  |tau * v| <= power_w
 */
export function clampActuatorEffort({ tau, v, power_w, max_effort }) {
  const capEffort = Math.max(0, max_effort);
  const absV = Math.abs(v);
  const capPower = absV > 1e-6 ? Math.max(0, power_w) / absV : capEffort;
  const limit = Math.min(capEffort, capPower);
  return Math.max(-limit, Math.min(limit, tau));
}

/**
 * Derive static copper/holding loss (W) under load (H2):
 *   hold_loss_W = (1 - eta) * power_w * min(1, (|tau_eff| / max_effort)^2)
 */
export function actuatorHoldLossW({
  tau_eff,
  power_w,
  max_effort,
  efficiency = MOTOR.efficiency,
}) {
  if (!(power_w > 0) || !(max_effort > 0)) return 0;
  const eta = Math.max(0.05, Math.min(1, efficiency));
  const ratio = Math.min(1, Math.abs(tau_eff) / max_effort);
  return (1 - eta) * power_w * ratio * ratio;
}

/**
 * Exact energy integration for one MuJoCo actuator across one physics substep (H2).
 * Verified at 0.000% energy-balance error in Phase 0B benchmarks.
 *
 * All inputs MUST be in actuator space (`data.actuator_force[i]` and `data.actuator_velocity[i]`)
 * under `integrator="implicitfast"`. `kv` is the actuator servo velocity gain (`actuator.damping`),
 * NEVER passive joint damping.
 *
 * @param {object} p
 * @param {number} p.tau_act  MuJoCo `data.actuator_force[i]` (N·m or N, actuator space)
 * @param {number} [p.kv=0]   Actuator servo velocity gain `kv` (0 for pure effort motor)
 * @param {number} p.v_prev   `data.actuator_velocity[i]` at start of substep (actuator space)
 * @param {number} p.v_next   `data.actuator_velocity[i]` at end of substep (actuator space)
 * @param {number} [p.dt=0.004] Physics substep duration in seconds
 * @param {number} [p.efficiency=0.9] Motor electrical-to-mechanical efficiency
 * @param {number} [p.power_w] Optional motor rated power (W) for derived stall hold loss
 * @param {number} [p.max_effort] Optional motor max effort (N·m or N) for derived stall hold loss
 * @param {number} [p.hold_loss_W] Explicit hold loss override (W); if omitted and power_w/max_effort given, derived automatically
 * @returns {{ tau_eff: number, mech_J: number, elec_draw_J: number, waste_heat_J: number, hold_loss_W: number }}
 */
export function integrateActuatorEnergy_J({
  tau_act,
  kv = 0,
  v_prev,
  v_next,
  dt = PHYSICS_DEFAULTS.dt_s,
  efficiency = MOTOR.efficiency,
  power_w,
  max_effort,
  hold_loss_W,
}) {
  const eta = Math.max(0.05, Math.min(1, efficiency));
  const tau_eff = tau_act - kv * (v_next - v_prev);
  const v_mid = 0.5 * (v_prev + v_next);
  const mech_J = tau_eff * v_mid * dt;
  const resolvedHoldW = hold_loss_W !== undefined
    ? Math.max(0, hold_loss_W)
    : (power_w !== undefined && max_effort !== undefined
      ? actuatorHoldLossW({ tau_eff, power_w, max_effort, efficiency: eta })
      : 0);
  const hold_J = resolvedHoldW * dt;

  // Non-regenerative conservative electrical draw (positive mechanical work / eta + hold).
  // Negative mechanical work (braking/back-driving) dissipates as heat in brakes/resistors.
  // ONLY `elec_draw_J` settles into `econ_meter`; `waste_heat_J` goes to Orch 3 thermal only.
  const positive_mech_J = Math.max(0, mech_J);
  const elec_draw_J = positive_mech_J / eta + hold_J;
  const motor_loss_J = positive_mech_J * (1 / eta - 1);
  const brake_heat_J = Math.max(0, -mech_J);
  const waste_heat_J = motor_loss_J + hold_J + brake_heat_J;

  return { tau_eff, mech_J, elec_draw_J, waste_heat_J, hold_loss_W: resolvedHoldW };
}

/**
 * Telescoping cumulative millijoule delta (H4), following `priceIncrease` in `server/econ/money.js`.
 * Worker keeps cumulative float64 joules inside hashed bubble state and emits
 * `telescopingDelta_mJ(cumStart_J, cumEnd_J)` at checkpoint boundaries -> zero drift,
 * and sub-watt actuators never round to zero across substeps.
 */
export function telescopingDelta_mJ(cumStart_J, cumEnd_J) {
  if (!Number.isFinite(cumStart_J) || !Number.isFinite(cumEnd_J) || cumEnd_J < cumStart_J) {
    return 0;
  }
  return Math.max(0, Math.round(cumEnd_J * 1000) - Math.round(cumStart_J * 1000));
}

/**
 * Encode a compact 88-byte binary control frame for 50 Hz external ML / worker uplink.
 * Targets are in SI runtime units (radians, rad/s, N·m, m, m/s, N) ordered by `actuatedJoints(design)`.
 * Worker enforces effective TTL = `min(ttl_ms, PHYSICS_DEFAULTS.deadman_ms)`.
 * Layout (little-endian):
 *   0..3   uint32  seq
 *   4..11  float64 client_ts_ms
 *   12..15 uint32  robot_slot
 *   16..17 uint16  ttl_ms
 *   18     uint8   actuator_count (0..16)
 *   19     uint8   flags (bit 0 = emergency_stop)
 *   20     uint8   version (WORKER_PROTOCOL_VERSION)
 *   21..23 uint8[3] reserved (0)
 *   24..87 float32[16] ctrl targets (SI)
 */
export function encodeControlFrame({
  seq = 0,
  client_ts_ms = Date.now(),
  robot_slot = 0,
  ttl_ms = PHYSICS_DEFAULTS.deadman_ms,
  ctrl = [],
  emergency_stop = false,
  version = WORKER_PROTOCOL_VERSION,
}) {
  const buf = new ArrayBuffer(CTRL_FRAME_BYTES);
  const view = new DataView(buf);
  const count = Math.min(MAX_ACTUATORS_PER_PACKET, ctrl.length);
  view.setUint32(0, seq >>> 0, true);
  view.setFloat64(4, client_ts_ms, true);
  view.setUint32(12, robot_slot >>> 0, true);
  view.setUint16(16, Math.max(0, Math.min(65535, Math.round(ttl_ms))), true);
  view.setUint8(18, count);
  view.setUint8(19, emergency_stop ? 1 : 0);
  view.setUint8(20, version & 0xff);
  view.setUint8(21, 0);
  view.setUint8(22, 0);
  view.setUint8(23, 0);
  for (let i = 0; i < MAX_ACTUATORS_PER_PACKET; i++) {
    const val = i < count && Number.isFinite(ctrl[i]) ? ctrl[i] : 0;
    view.setFloat32(24 + i * 4, val, true);
  }
  return new Uint8Array(buf);
}

export function decodeControlFrame(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== CTRL_FRAME_BYTES) {
    throw new RangeError(`Control frame must be exactly ${CTRL_FRAME_BYTES} bytes`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(20);
  if (version !== WORKER_PROTOCOL_VERSION) {
    throw new RangeError(`Unsupported control frame version ${version} (expected ${WORKER_PROTOCOL_VERSION})`);
  }
  const count = Math.min(MAX_ACTUATORS_PER_PACKET, view.getUint8(18));
  const ctrl = new Array(count);
  for (let i = 0; i < count; i++) {
    const v = view.getFloat32(24 + i * 4, true);
    // NaN or Infinity would poison MuJoCo's ctrl vector (and every state after it).
    if (!Number.isFinite(v)) throw new RangeError(`Control frame ctrl[${i}] is not finite`);
    ctrl[i] = v;
  }
  const client_ts_ms = view.getFloat64(4, true);
  if (!Number.isFinite(client_ts_ms)) throw new RangeError('Control frame client_ts_ms is not finite');
  const ttl_ms = view.getUint16(16, true);
  return {
    version,
    seq: view.getUint32(0, true),
    client_ts_ms,
    robot_slot: view.getUint32(12, true),
    ttl_ms,
    effective_ttl_ms: Math.min(ttl_ms, PHYSICS_DEFAULTS.deadman_ms),
    actuator_count: count,
    emergency_stop: (view.getUint8(19) & 1) !== 0,
    ctrl,
  };
}

/**
 * Validate a worker checkpoint receipt sent from a Physics Worker to the authoritative
 * Node server (`econ_meter` + atomic voxel persistence + replay audit log) (H3).
 */
export function validateCheckpointReceipt(msg) {
  const errors = [];
  if (!msg || typeof msg !== 'object') return { ok: false, errors: ['receipt must be an object'] };
  if (msg.type !== 'bubble_checkpoint') errors.push('type must be "bubble_checkpoint"');
  if (typeof msg.bubble_id !== 'string' || !msg.bubble_id) errors.push('bubble_id required');
  if (!SUPPORTED_ARCHS.includes(msg.arch)) errors.push(`arch must be one of ${SUPPORTED_ARCHS.join(', ')}`);
  if (typeof msg.model_hash !== 'string' || !msg.model_hash) errors.push('model_hash required');
  if (!Number.isInteger(msg.tick_start) || !Number.isInteger(msg.tick_end) || msg.tick_end < msg.tick_start) {
    errors.push('tick_start/tick_end must be ordered integers');
  }
  if (!Number.isSafeInteger(msg.t_start_ms) || !Number.isSafeInteger(msg.t_end_ms) || msg.t_end_ms < msg.t_start_ms) {
    errors.push('t_start_ms/t_end_ms must be ordered integer world timestamps');
  }
  if (typeof msg.initial_state_hash !== 'string' || typeof msg.final_state_hash !== 'string') {
    errors.push('initial_state_hash and final_state_hash required for deterministic replay');
  }
  if (msg.voxel_edits !== undefined) {
    if (!Array.isArray(msg.voxel_edits)) {
      errors.push('voxel_edits must be an array when present');
    } else {
      msg.voxel_edits.forEach((ed, i) => {
        if (!ed || (ed.op !== 'dig' && ed.op !== 'place') || !ed.spec || typeof ed.spec !== 'object') {
          errors.push(`voxel_edits[${i}] must have op ("dig"|"place") and spec object`);
        }
      });
    }
  }
  if (msg.ext !== undefined && (typeof msg.ext !== 'object' || msg.ext === null || Array.isArray(msg.ext))) {
    errors.push('ext must be a plain object when present');
  }
  if (!Array.isArray(msg.machines)) {
    errors.push('machines array required');
  } else {
    msg.machines.forEach((m, i) => {
      if (!m || typeof m.id !== 'string' || !m.id) errors.push(`machines[${i}].id required`);
      if (!Number.isSafeInteger(m?.elec_draw_mJ) || m.elec_draw_mJ < 0) {
        errors.push(`machines[${i}].elec_draw_mJ must be non-negative integer`);
      }
      if (!Number.isSafeInteger(m?.waste_heat_mJ) || m.waste_heat_mJ < 0) {
        errors.push(`machines[${i}].waste_heat_mJ must be non-negative integer`);
      }
      if (!Array.isArray(m?.root_pos) || m.root_pos.length !== 3 || !m.root_pos.every(Number.isFinite)) {
        errors.push(`machines[${i}].root_pos must be finite [x, y, z] (ADF Y-up)`);
      }
      if (!Array.isArray(m?.root_quat) || m.root_quat.length !== 4 || !m.root_quat.every(Number.isFinite)) {
        errors.push(`machines[${i}].root_quat must be finite [w, x, y, z] (ADF Y-up)`);
      }
      if (!Array.isArray(m?.joint_q) || !m.joint_q.every(Number.isFinite)) {
        errors.push(`machines[${i}].joint_q must be finite number array (SI rad/m)`);
      }
      if (!SET_CHECKPOINT_STATUSES.has(m?.status)) {
        errors.push(`machines[${i}].status must be one of ${MACHINE_CHECKPOINT_STATUSES.join(', ')}`);
      }
      if (m?.payload !== undefined && m.payload !== null) {
        if (typeof m.payload !== 'object' || Array.isArray(m.payload)) {
          errors.push(`machines[${i}].payload must be object { soil_kg?, ore? }`);
        } else if (m.payload.soil_kg !== undefined && (!Number.isFinite(m.payload.soil_kg) || m.payload.soil_kg < 0)) {
          errors.push(`machines[${i}].payload.soil_kg must be >= 0`);
        }
      }
      if (m?.ext !== undefined && (typeof m.ext !== 'object' || m.ext === null || Array.isArray(m.ext))) {
        errors.push(`machines[${i}].ext must be a plain object when present`);
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Enforce idempotent checkpoint chaining so resends never double-charge `econ_meter` (H3).
 */
export function validateCheckpointSequence(prev, next) {
  const errors = [];
  if (!prev) return { ok: true, errors };
  if (next.bubble_id !== prev.bubble_id) errors.push('bubble_id mismatch');
  if (next.arch !== prev.arch) errors.push('arch mismatch (bubbles are arch-pinned)');
  if (next.tick_start !== prev.tick_end) {
    errors.push(`tick_start (${next.tick_start}) must equal previous tick_end (${prev.tick_end})`);
  }
  if (next.t_start_ms !== prev.t_end_ms) {
    errors.push(`t_start_ms (${next.t_start_ms}) must equal previous t_end_ms (${prev.t_end_ms})`);
  }
  if (next.initial_state_hash !== prev.final_state_hash) {
    errors.push('initial_state_hash must equal previous final_state_hash');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Replay envelope recorded per checkpoint window — enables Stage 2 deterministic
 * spot-auditing and community compute verification without protocol changes.
 */
export function makeReplayEnvelope({
  bubble_id,
  arch,
  model_hash,
  mujoco_version = PHYSICS_DEFAULTS.mujoco_version,
  integrator = PHYSICS_DEFAULTS.integrator,
  seed = 0,
  terrain_patch_hash,
  initial_state_hash,
  final_state_hash,
  control_log = [],
}) {
  return {
    version: WORKER_PROTOCOL_VERSION,
    bubble_id,
    arch,
    model_hash,
    mujoco_version,
    integrator,
    seed,
    terrain_patch_hash,
    initial_state_hash,
    final_state_hash,
    control_log,
  };
}
