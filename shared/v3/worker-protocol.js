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

/**
 * How the server groups a site's live machines into bubbles, so vehicles near each other
 * share one MuJoCo scene and collide. Machines in different bubbles cannot touch: two that
 * come within `merge_radius_m` of each other are brought into one bubble (up to
 * `max_machines`). A bubble splits again only when its machines fall into groups more than
 * `split_radius_m` apart for `split_dwell_ms` (or at once past `hard_split_m`, beyond which
 * its terrain patch no longer covers them), so it never flaps at the boundary. A bubble of
 * more than one machine is opened on a `multi_patch_half_m` terrain patch around their
 * centroid. Vehicles near a bubble that are not simulated in it (parked, or hibernated with
 * their own bubble) go in as static boxes, `bubble_open.parked`, at most `max_parked`.
 */
export const BUBBLE_CLUSTERING = Object.freeze({
  merge_radius_m: 18,
  split_radius_m: 34,
  split_dwell_ms: 10_000,
  hard_split_m: 48,
  max_machines: 6,
  multi_patch_half_m: 32,
  max_parked: 32,
});

/**
 * One parked-vehicle proxy as `bubble_open.parked[]` carries it, or null when malformed:
 * `{ id, pos: [x, z] (ADF metres, footprint centre), heading (deg about +Y), size: [length_x,
 * height_y, width_z] (full metres) }`. The worker stands the box on its ground.
 */
export function parkedProxy({ id, pos, heading = 0, size } = {}) {
  if (typeof id !== 'string' || !id) return null;
  if (!Array.isArray(pos) || pos.length !== 2 || !pos.every(Number.isFinite)) return null;
  if (!Array.isArray(size) || size.length !== 3 || !size.every((v) => Number.isFinite(v) && v > 0)) return null;
  const h = Number.isFinite(heading) ? heading : 0;
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return { id, pos: [r3(pos[0]), r3(pos[1])], heading: r3(h), size: size.map((v) => r3(Math.min(24, Math.max(0.2, v)))) };
}

export const REPLAY_ENVELOPE_VERSION = 2;

export const WORKER_MESSAGE_TYPES = Object.freeze([
  'worker_hello',
  'worker_heartbeat',
  'bubble_open',              // server -> worker (initial battery_mJ per machine; `parked` static proxies)
  'bubble_opened',            // worker -> server
  'bubble_machine_update',    // server -> worker (recharge battery_mJ, machine join/leave)
  'bubble_voxel_edit',        // server -> worker ONLY (external terrain changes pushed into live bubble)
  'bubble_checkpoint',        // worker -> server (atomic pose + elec_draw_mJ + voxel_edits[] + payload)
  'bubble_hibernate',         // server <-> worker
  'bubble_error',             // worker -> server
  // Wave 2: live telemetry, bounded actuation, runtime damper tuning, and 50 Hz code controller
  'machine_telemetry_req',    // server -> worker
  'machine_telemetry_res',    // worker -> server
  'machine_actuate',          // server -> worker
  'machine_actuate_ack',      // worker -> server
  'machine_set_damping',      // server -> worker (canonical single write path for damper tuning)
  'machine_set_damping_ack',  // worker -> server
  'machine_control_program',  // server -> worker (upload/stop adf-ctrl/1 program)
  'machine_control_program_ack', // worker -> server
]);

export const CONTROL_MODES = Object.freeze([
  'stock_firmware', // built-in baseline controller driving the same MuJoCo actuators
  'external_ws',    // player's remote ML / RL / MPC policy streaming at 10-50 Hz
  'manual_drive',   // browser keyboard/gamepad interactive drive
  'brake_hold',     // dead-man's switch, browned_out, or parked hold
  'program',        // 50 Hz deterministic in-worker adf-ctrl/1 code controller
]);

// Frozen control_log op names shared between bubble.py and replay.py (Sub-Orch 3 + Sub-Orch 4).
// Both `machine_set_damping` and `machine_actuate.dampers` MUST emit the single canonical
// `set_damping` op so replay stays unified.
export const CONTROL_LOG_OPS = Object.freeze([
  'mode', 'waypoint', 'manual', 'ctrl', 'machine_update', 'voxel_edit',
  'set_damping', 'actuate', 'program_set', 'program_stop',
]);

// Frozen per-machine snapshot & state-hash extension keys (v2).
export const MACHINE_SNAPSHOT_KEYS = Object.freeze([
  'dampers',    // { [damper_id]: float } applied to model.dof_damping / model.tendon_damping
  'excavation', // { last_dig_sim_ms, dig_phase, drill_depth_m, drill_active }
  'actuate',    // { active, deadline_sim_ms, cmd }
  'program',    // { format, state, tick, vars, source } or null
]);

export const ACTUATE_LIMITS = Object.freeze({
  min_duration_s: 0.05,
  max_duration_s: 15.0,
  default_duration_s: 2.0,
  max_joint_targets: 16,
  max_dampers_per_call: 32,
});

export const CONTROL_PROGRAM_FORMAT = 'adf-ctrl/1';

export const CONTROL_PROGRAM_LIMITS = Object.freeze({
  max_bytes: 16_384,
  max_states: 32,
  max_transitions_per_state: 16,
  max_transitions_total: 64,
  max_vars: 32,
  max_expr_len: 160,
  max_ast_nodes: 64,
  max_parse_depth: 16,
  max_runtime_s: 600,
});

// Pure deterministic telemetry variables available inside `adf-ctrl/1` expressions.
// Precomputed in Python at tick start from fresh `self.data` (no libm transcendentals needed).
export const CONTROL_PROGRAM_VARS = Object.freeze([
  't_s', 'state_t_s', 'tick',
  'x', 'y', 'z', 'vx', 'vy', 'vz', 'speed_mps',
  'heading_deg', 'tilt_deg', 'yaw_rate_deg_s',
  'wheel_contacts', 'chassis_contact', 'contact_flags',
  'battery_frac', 'power_w', 'payload_soil_kg',
  'lidar_min_m', 'lidar_front_m', 'lidar_left_m', 'lidar_right_m', 'lidar_rear_m',
  'scoop_clearance_m', 'scoop_breached', 'drill_depth_m', 'drill_active',
  'target_x', 'target_z', 'target_dist_m', 'target_bearing_deg',
]);

// Pure algebraic helpers allowed in `adf-ctrl/1` expressions (no `**`, no libm sin/cos/atan2
// so results are bit-identical across x86_64 glibc and arm64 macOS).
export const CONTROL_PROGRAM_FUNCS = Object.freeze([
  'abs', 'min', 'max', 'clamp', 'sqrt', 'sign', 'wrap_deg',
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
  version = REPLAY_ENVELOPE_VERSION,
}) {
  return {
    version,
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

const SLUG_RE = /^[a-z][a-z0-9_]{0,47}$/;
const ACTUATE_UNIT_KEYS = Object.freeze(['throttle', 'steer', 'arm_pitch', 'scoop_pitch', 'scoop_curl']);
const ACTUATE_BOOL_KEYS = Object.freeze(['dig', 'drill', 'brake']);
const ACTUATE_ALLOWED_KEYS = new Set([
  ...ACTUATE_UNIT_KEYS, ...ACTUATE_BOOL_KEYS,
  'drill_speed', 'joint_targets', 'dampers', 'duration_s',
]);

/**
 * Validate and sanitize a bounded `machine_actuate` command (MCP or HTTP).
 * Clamps unit inputs to [-1, 1], bounds `duration_s` to ACTUATE_LIMITS, and validates
 * `joint_targets` and `dampers` maps. Returns `{ ok, cmd, errors }`.
 */
export function sanitizeActuateCommand(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, cmd: null, errors: ['actuate command must be an object'] };
  }
  for (const k of Object.keys(raw)) {
    if (!ACTUATE_ALLOWED_KEYS.has(k)) errors.push(`unknown field "${k}"`);
  }
  const cmd = {};
  for (const k of ACTUATE_UNIT_KEYS) {
    if (raw[k] !== undefined) {
      if (typeof raw[k] !== 'number' || !Number.isFinite(raw[k])) {
        errors.push(`${k}: finite number required`);
      } else {
        cmd[k] = Math.max(-1, Math.min(1, raw[k]));
      }
    }
  }
  if (cmd.scoop_curl !== undefined) {
    cmd.scoop_pitch ??= cmd.scoop_curl;
    delete cmd.scoop_curl;
  }
  for (const k of ACTUATE_BOOL_KEYS) {
    if (raw[k] !== undefined) {
      if (typeof raw[k] === 'boolean') cmd[k] = raw[k];
      else if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) cmd[k] = raw[k] > 0.5;
      else errors.push(`${k}: boolean required`);
    }
  }
  if (raw.drill_speed !== undefined) {
    if (typeof raw.drill_speed !== 'number' || !Number.isFinite(raw.drill_speed)) {
      errors.push('drill_speed: finite number in [-1, 1] required');
    } else {
      cmd.drill_speed = Math.max(-1, Math.min(1, raw.drill_speed));
    }
  }
  if (raw.joint_targets !== undefined) {
    if (!raw.joint_targets || typeof raw.joint_targets !== 'object' || Array.isArray(raw.joint_targets)) {
      errors.push('joint_targets: object mapping joint_id -> finite SI target required');
    } else {
      const entries = Object.entries(raw.joint_targets);
      if (entries.length > ACTUATE_LIMITS.max_joint_targets) {
        errors.push(`joint_targets: max ${ACTUATE_LIMITS.max_joint_targets} entries`);
      }
      const jt = {};
      for (const [jid, val] of entries) {
        if (!SLUG_RE.test(jid)) errors.push(`joint_targets.${jid}: invalid joint id`);
        else if (typeof val !== 'number' || !Number.isFinite(val)) errors.push(`joint_targets.${jid}: finite number required`);
        else jt[jid] = val;
      }
      cmd.joint_targets = jt;
    }
  }
  if (raw.dampers !== undefined) {
    if (!raw.dampers || typeof raw.dampers !== 'object' || Array.isArray(raw.dampers)) {
      errors.push('dampers: object mapping damper_id -> finite damping >= 0 required');
    } else {
      const entries = Object.entries(raw.dampers);
      if (entries.length > ACTUATE_LIMITS.max_dampers_per_call) {
        errors.push(`dampers: max ${ACTUATE_LIMITS.max_dampers_per_call} entries`);
      }
      const dm = {};
      for (const [did, val] of entries) {
        if (!SLUG_RE.test(did)) errors.push(`dampers.${did}: invalid damper id`);
        else if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) errors.push(`dampers.${did}: finite number >= 0 required`);
        else dm[did] = val;
      }
      cmd.dampers = dm;
    }
  }
  const dur = raw.duration_s === undefined ? ACTUATE_LIMITS.default_duration_s : raw.duration_s;
  if (typeof dur !== 'number' || !Number.isFinite(dur) || dur < ACTUATE_LIMITS.min_duration_s || dur > ACTUATE_LIMITS.max_duration_s) {
    errors.push(`duration_s: must be in [${ACTUATE_LIMITS.min_duration_s}, ${ACTUATE_LIMITS.max_duration_s}] s`);
  } else {
    cmd.duration_s = dur;
  }
  return { ok: errors.length === 0, cmd: errors.length === 0 ? cmd : null, errors };
}

const SET_PROGRAM_VARS = new Set(CONTROL_PROGRAM_VARS);
const SET_PROGRAM_FUNCS = new Set(CONTROL_PROGRAM_FUNCS);
const PROGRAM_OUTPUT_KEYS = new Set([
  'throttle', 'steer', 'arm_pitch', 'scoop_pitch', 'dig', 'drill', 'drill_speed', 'brake',
  'target_x', 'target_z', 'joint_targets', 'dampers',
]);
const PROGRAM_ROOT_KEYS = new Set(['format', 'initial', 'vars', 'max_runtime_s', 'states']);
const PROGRAM_STATE_KEYS = new Set(['outputs', 'set_vars', 'transitions', 'terminal']);
const PROGRAM_TRANSITION_KEYS = new Set(['when', 'to']);

// Lightweight tokenizer + recursive-descent syntax validator for `adf-ctrl/1` pure expressions.
// Mirrors Python `physics-worker/control_program.py`: no `**`, no libm transcendentals, bounded AST.
function validateControlExpr(expr, userVars, path, errors) {
  if (typeof expr === 'number') {
    if (!Number.isFinite(expr)) errors.push(`${path}: non-finite number`);
    return;
  }
  if (typeof expr === 'boolean') return;
  if (typeof expr !== 'string' || expr.trim().length === 0) {
    errors.push(`${path}: expression string, number, or boolean required`);
    return;
  }
  if (expr.length > CONTROL_PROGRAM_LIMITS.max_expr_len) {
    errors.push(`${path}: expression exceeds ${CONTROL_PROGRAM_LIMITS.max_expr_len} chars`);
    return;
  }
  if (expr.includes('**')) {
    errors.push(`${path}: exponentiation "**" is forbidden`);
    return;
  }
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    const two = expr.slice(i, i + 2);
    if (['<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ t: 'op', v: two }); i += 2; continue;
    }
    if ('+-*/%<>!?:(),'.includes(ch)) {
      tokens.push({ t: 'op', v: ch }); i += 1; continue;
    }
    if (/[0-9.]/.test(ch)) {
      const m = /^[0-9]+(?:\.[0-9]+)?|^\.[0-9]+/.exec(expr.slice(i));
      if (!m || !Number.isFinite(Number(m[0]))) {
        errors.push(`${path}: invalid number near "${expr.slice(i, i + 12)}"`);
        return;
      }
      tokens.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(expr.slice(i));
      tokens.push({ t: 'id', v: m[0] }); i += m[0].length; continue;
    }
    errors.push(`${path}: illegal character "${ch}"`);
    return;
  }
  let pos = 0;
  let nodes = 0;
  const peek = () => tokens[pos] ?? null;
  const next = () => tokens[pos++] ?? null;
  const bump = () => {
    nodes += 1;
    if (nodes > CONTROL_PROGRAM_LIMITS.max_ast_nodes) throw new Error('ast_limit');
  };
  const parseExpr = (d) => parseTernary(d);
  const parseTernary = (d) => {
    if (d > CONTROL_PROGRAM_LIMITS.max_parse_depth) throw new Error('depth_limit');
    parseOr(d);
    if (peek()?.t === 'op' && peek().v === '?') {
      bump(); next();
      parseExpr(d + 1);
      if (next()?.v !== ':') throw new Error('expected ":" in ternary');
      parseExpr(d + 1);
    }
  };
  const parseBin = (d, ops, sub) => {
    sub(d);
    while (peek()?.t === 'op' && ops.includes(peek().v)) {
      bump(); next(); sub(d);
    }
  };
  const parseOr = (d) => parseBin(d, ['||'], parseAnd);
  const parseAnd = (d) => parseBin(d, ['&&'], parseEq);
  const parseEq = (d) => parseBin(d, ['==', '!='], parseRel);
  const parseRel = (d) => parseBin(d, ['<', '<=', '>', '>='], parseAdd);
  const parseAdd = (d) => parseBin(d, ['+', '-'], parseMul);
  const parseMul = (d) => parseBin(d, ['*', '/', '%'], parseUnary);
  const parseUnary = (d) => {
    if (d > CONTROL_PROGRAM_LIMITS.max_parse_depth) throw new Error('depth_limit');
    if (peek()?.t === 'op' && ['+', '-', '!'].includes(peek().v)) {
      bump(); next(); parseUnary(d + 1); return;
    }
    parsePrimary(d);
  };
  const parsePrimary = (d) => {
    if (d > CONTROL_PROGRAM_LIMITS.max_parse_depth) throw new Error('depth_limit');
    const tok = next();
    if (!tok) throw new Error('unexpected end of expression');
    bump();
    if (tok.t === 'num') return;
    if (tok.t === 'op' && tok.v === '(') {
      parseExpr(d + 1);
      if (next()?.v !== ')') throw new Error('missing ")"');
      return;
    }
    if (tok.t === 'id') {
      if (tok.v === 'true' || tok.v === 'false') return;
      if (peek()?.t === 'op' && peek().v === '(') {
        if (!SET_PROGRAM_FUNCS.has(tok.v)) throw new Error(`disallowed function "${tok.v}"`);
        next(); // '('
        let argc = 0;
        if (!(peek()?.t === 'op' && peek().v === ')')) {
          while (true) {
            parseExpr(d + 1);
            argc += 1;
            if (peek()?.t === 'op' && peek().v === ',') { next(); continue; }
            break;
          }
        }
        if (next()?.v !== ')') throw new Error(`missing ")" after ${tok.v}(...)`);
        const expected = tok.v === 'clamp' ? 3 : (tok.v === 'min' || tok.v === 'max') ? 2 : 1;
        if (argc !== expected) throw new Error(`${tok.v}() expects ${expected} arg(s), got ${argc}`);
        return;
      }
      if (!SET_PROGRAM_VARS.has(tok.v) && !userVars.has(tok.v)) {
        throw new Error(`unknown identifier "${tok.v}"`);
      }
      return;
    }
    throw new Error(`unexpected token "${tok.v}"`);
  };
  try {
    parseExpr(0);
    if (pos !== tokens.length) throw new Error(`unexpected trailing token "${tokens[pos].v}"`);
  } catch (err) {
    errors.push(`${path}: ${err.message}`);
  }
}

/**
 * Validate a deterministic `adf-ctrl/1` programmatic vehicle controller.
 * Pure, safe, bounded FSM + expression validator shared by MCP / HTTP / bridge.
 */
export function validateControlProgram(program) {
  const errors = [];
  if (!program || typeof program !== 'object' || Array.isArray(program)) {
    return { ok: false, errors: ['program must be an object'] };
  }
  const bytes = JSON.stringify(program).length;
  if (bytes > CONTROL_PROGRAM_LIMITS.max_bytes) {
    return { ok: false, errors: [`program JSON (${bytes} B) exceeds ${CONTROL_PROGRAM_LIMITS.max_bytes} B`] };
  }
  for (const k of Object.keys(program)) {
    if (!PROGRAM_ROOT_KEYS.has(k)) errors.push(`program.${k}: unknown field`);
  }
  if (program.format !== CONTROL_PROGRAM_FORMAT) {
    errors.push(`program.format: expected "${CONTROL_PROGRAM_FORMAT}"`);
  }
  if (program.max_runtime_s !== undefined) {
    if (typeof program.max_runtime_s !== 'number' || !Number.isFinite(program.max_runtime_s)
      || program.max_runtime_s <= 0 || program.max_runtime_s > CONTROL_PROGRAM_LIMITS.max_runtime_s) {
      errors.push(`program.max_runtime_s: must be in (0, ${CONTROL_PROGRAM_LIMITS.max_runtime_s}] s`);
    }
  }
  const userVars = new Set();
  if (program.vars !== undefined) {
    if (!program.vars || typeof program.vars !== 'object' || Array.isArray(program.vars)) {
      errors.push('program.vars: object mapping var_name -> finite number required');
    } else {
      const entries = Object.entries(program.vars);
      if (entries.length > CONTROL_PROGRAM_LIMITS.max_vars) {
        errors.push(`program.vars: max ${CONTROL_PROGRAM_LIMITS.max_vars} variables`);
      }
      for (const [k, v] of entries) {
        if (!SLUG_RE.test(k) || SET_PROGRAM_VARS.has(k) || SET_PROGRAM_FUNCS.has(k)) {
          errors.push(`program.vars.${k}: invalid or reserved variable name`);
        } else if (typeof v !== 'number' || !Number.isFinite(v)) {
          errors.push(`program.vars.${k}: finite number required`);
        } else {
          userVars.add(k);
        }
      }
    }
  }
  if (!program.states || typeof program.states !== 'object' || Array.isArray(program.states)) {
    errors.push('program.states: object required');
    return { ok: false, errors };
  }
  const stateNames = Object.keys(program.states);
  if (stateNames.length === 0 || stateNames.length > CONTROL_PROGRAM_LIMITS.max_states) {
    errors.push(`program.states: 1..${CONTROL_PROGRAM_LIMITS.max_states} states required`);
  }
  const stateSet = new Set(stateNames);
  if (typeof program.initial !== 'string' || !stateSet.has(program.initial)) {
    errors.push(`program.initial: must name a defined state`);
  }
  let totalTransitions = 0;
  for (const sname of stateNames) {
    const sp = `program.states.${sname}`;
    if (!SLUG_RE.test(sname)) errors.push(`${sp}: invalid state slug`);
    const st = program.states[sname];
    if (!st || typeof st !== 'object' || Array.isArray(st)) {
      errors.push(`${sp}: object required`);
      continue;
    }
    for (const k of Object.keys(st)) {
      if (!PROGRAM_STATE_KEYS.has(k)) errors.push(`${sp}.${k}: unknown field`);
    }
    if (st.terminal !== undefined && typeof st.terminal !== 'boolean') {
      errors.push(`${sp}.terminal: boolean required`);
    }
    if (st.outputs !== undefined) {
      if (!st.outputs || typeof st.outputs !== 'object' || Array.isArray(st.outputs)) {
        errors.push(`${sp}.outputs: object required`);
      } else {
        for (const [ok, ov] of Object.entries(st.outputs)) {
          if (!PROGRAM_OUTPUT_KEYS.has(ok)) {
            errors.push(`${sp}.outputs.${ok}: unsupported output key`);
          } else if (ok === 'joint_targets' || ok === 'dampers') {
            if (!ov || typeof ov !== 'object' || Array.isArray(ov)) {
              errors.push(`${sp}.outputs.${ok}: object required`);
            } else {
              for (const [id, expr] of Object.entries(ov)) {
                if (!SLUG_RE.test(id)) errors.push(`${sp}.outputs.${ok}.${id}: invalid id`);
                else validateControlExpr(expr, userVars, `${sp}.outputs.${ok}.${id}`, errors);
              }
            }
          } else {
            validateControlExpr(ov, userVars, `${sp}.outputs.${ok}`, errors);
          }
        }
      }
    }
    if (st.set_vars !== undefined) {
      if (!st.set_vars || typeof st.set_vars !== 'object' || Array.isArray(st.set_vars)) {
        errors.push(`${sp}.set_vars: object required`);
      } else {
        for (const [vk, expr] of Object.entries(st.set_vars)) {
          if (!userVars.has(vk)) errors.push(`${sp}.set_vars.${vk}: must be declared in program.vars`);
          else validateControlExpr(expr, userVars, `${sp}.set_vars.${vk}`, errors);
        }
      }
    }
    if (st.transitions !== undefined) {
      if (!Array.isArray(st.transitions)) {
        errors.push(`${sp}.transitions: array required`);
      } else {
        if (st.transitions.length > CONTROL_PROGRAM_LIMITS.max_transitions_per_state) {
          errors.push(`${sp}.transitions: max ${CONTROL_PROGRAM_LIMITS.max_transitions_per_state}`);
        }
        st.transitions.forEach((tr, ti) => {
          totalTransitions += 1;
          const tp = `${sp}.transitions[${ti}]`;
          if (!tr || typeof tr !== 'object' || Array.isArray(tr)) {
            errors.push(`${tp}: object required`);
            return;
          }
          for (const k of Object.keys(tr)) {
            if (!PROGRAM_TRANSITION_KEYS.has(k)) errors.push(`${tp}.${k}: unknown field`);
          }
          if (typeof tr.to !== 'string' || !stateSet.has(tr.to)) {
            errors.push(`${tp}.to: unknown target state "${tr.to}"`);
          }
          validateControlExpr(tr.when, userVars, `${tp}.when`, errors);
        });
      }
    }
  }
  if (totalTransitions > CONTROL_PROGRAM_LIMITS.max_transitions_total) {
    errors.push(`program: ${totalTransitions} transitions exceed max ${CONTROL_PROGRAM_LIMITS.max_transitions_total}`);
  }
  return { ok: errors.length === 0, errors };
}
