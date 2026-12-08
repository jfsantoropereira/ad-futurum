"""Frozen V3 physics worker protocol, coordinate transforms, binary frames, and exact energy accounting.

Mirrors `shared/v3/contract.js` and `shared/v3/worker-protocol.js` exactly so
Node server and Python MuJoCo 4.1 workers share identical wire formats and math.
"""

from __future__ import annotations

import math
import platform
import struct
from dataclasses import dataclass
from typing import Sequence

WORKER_PROTOCOL_VERSION = 1
REPLAY_ENVELOPE_VERSION = 2
SUPPORTED_ARCHS = ("x86_64", "arm64")
MAX_ACTUATORS_PER_PACKET = 16
CTRL_FRAME_BYTES = 24 + MAX_ACTUATORS_PER_PACKET * 4  # 88 B
OBS_FRAME_BYTES = 380  # 28 B header + 224 B kinematics/state + 128 B (32x float32 lidar)

MARS_GRAVITY_MS2 = 3.721
DEFAULT_MOTOR_EFFICIENCY = 0.9

# Wave 2 frozen constants (mirror shared/v3/contract.js & shared/v3/worker-protocol.js)
DEFAULT_SUSPENSION_DAMPING_RATIO = 0.65

DAMPER_LIMITS = {
    "max_damping": 5000.0,
    "max_stiffness": 50000.0,
    "max_rest_length_m": 12.0,
    "max_per_design": 32,
}

DRILL_LIMITS = {
    "min_radius_m": 0.04,
    "max_radius_m": 0.50,
    "default_radius_m": 0.125,
    "min_length_m": 0.25,
    "max_length_m": 4.0,
    "default_length_m": 0.80,
}

DIG_BREACH_DEFAULTS = {
    "min_breach_m": 0.03,
    "max_bite_depth_m": 0.22,
    "min_sweep_speed_mps": 0.04,
    "min_drill_rpm": 15.0,
    "soil_resistance_n_per_m": 1400.0,
}

PHYSICS_DEFAULTS = {
    "engine": "mujoco",
    "mujoco_version": "4.1.0",
    "integrator": "implicitfast",
    "physics_hz": 250,
    "dt_s": 0.004,
    "control_hz": 50,
    "substeps_per_tick": 5,
    "pose_hz": 20,
    "lidar_hz": 20,
    "lidar_rays": 32,
    "checkpoint_hz": 1,
    "deadman_ms": 100,
    "bubble_radius_m": 32,
    "max_robots_per_bubble": 10,
    "separate_pose_socket": True,
    "arch_pinned": True,
}

CONTROL_MODES = ("stock_firmware", "external_ws", "manual_drive", "brake_hold", "program")
CONTROL_LOG_OPS = (
    "mode", "waypoint", "manual", "ctrl", "machine_update", "voxel_edit",
    "set_damping", "actuate", "program_set", "program_stop",
)
MACHINE_SNAPSHOT_KEYS = ("dampers", "excavation", "actuate", "program")

ACTUATE_LIMITS = {
    "min_duration_s": 0.05,
    "max_duration_s": 15.0,
    "default_duration_s": 2.0,
    "max_joint_targets": 16,
    "max_dampers_per_call": 32,
}

CONTROL_PROGRAM_FORMAT = "adf-ctrl/1"
CONTROL_PROGRAM_LIMITS = {
    "max_bytes": 16_384,
    "max_states": 32,
    "max_transitions_per_state": 16,
    "max_transitions_total": 64,
    "max_vars": 32,
    "max_expr_len": 160,
    "max_ast_nodes": 64,
    "max_parse_depth": 16,
    "max_runtime_s": 600.0,
}
CONTROL_PROGRAM_VARS = (
    "t_s", "state_t_s", "tick",
    "x", "y", "z", "vx", "vy", "vz", "speed_mps",
    "heading_deg", "tilt_deg", "yaw_rate_deg_s",
    "wheel_contacts", "chassis_contact", "contact_flags",
    "battery_frac", "power_w", "payload_soil_kg",
    "lidar_min_m", "lidar_front_m", "lidar_left_m", "lidar_right_m", "lidar_rear_m",
    "scoop_clearance_m", "scoop_breached", "drill_depth_m", "drill_active",
    "target_x", "target_z", "target_dist_m", "target_bearing_deg",
)
CONTROL_PROGRAM_FUNCS = ("abs", "min", "max", "clamp", "sqrt", "sign", "wrap_deg")

MACHINE_STATUSES = ("ok", "tipped", "stuck", "deadman", "browned_out")
STATUS_TO_CODE = {name: idx for idx, name in enumerate(MACHINE_STATUSES)}
CODE_TO_STATUS = {idx: name for idx, name in enumerate(MACHINE_STATUSES)}

# 88-byte binary control frame layout (little-endian, matches shared/v3/worker-protocol.js):
#   0..3   uint32  seq
#   4..11  float64 client_ts_ms
#   12..15 uint32  robot_slot
#   16..17 uint16  ttl_ms
#   18     uint8   actuator_count (0..16)
#   19     uint8   flags (bit 0 = emergency_stop)
#   20     uint8   version (WORKER_PROTOCOL_VERSION)
#   21..23 uint8[3] reserved (0)
#   24..87 float32[16] ctrl targets (SI)
_CTRL_STRUCT = struct.Struct("<IdIHBBBBBB16f")
assert _CTRL_STRUCT.size == CTRL_FRAME_BYTES

# 380-byte binary observation downlink frame layout (little-endian):
#   0..3     uint32      seq
#   4..11    float64     sim_time_ms
#   12..15   uint32      robot_slot
#   16       uint8       version
#   17       uint8       status_code
#   18       uint8       joint_count
#   19       uint8       contact_flags (bit0=ground, bit1=scoop, bit2=body, bit3=another vehicle)
#   20..27   float64     battery_mJ
#   28..39   float32[3]  root_pos (ADF Y-up)
#   40..55   float32[4]  root_quat (ADF Y-up, [w, x, y, z])
#   56..67   float32[3]  root_linvel (ADF Y-up)
#   68..79   float32[3]  imu_angvel (ADF Y-up)
#   80..91   float32[3]  imu_accel (ADF Y-up)
#   92..155  float32[16] joint_q (SI)
#   156..219 float32[16] joint_qd (SI)
#   220..251 float32[8]  telemetry [soil_kg, power_w, cum_elec_J, cum_waste_heat_J, lidar_age_ms, heading_rad, 0, 0]
#   252..379 float32[32] lidar_ranges_m (20 Hz cached)
_OBS_STRUCT = struct.Struct("<IdIBBBBd3f4f3f3f3f16f16f8f32f")
assert _OBS_STRUCT.size == OBS_FRAME_BYTES


def detect_arch() -> str:
    """Return canonical V3 CPU architecture tag ('x86_64' or 'arm64')."""
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        return "arm64"
    if machine in ("x86_64", "amd64", "x64"):
        return "x86_64"
    return machine


def _no_neg_zero(x: float) -> float:
    return 0.0 if x == 0.0 else float(x)


def adf_vec_to_zup(v: Sequence[float]) -> tuple[float, float, float]:
    """Convert ADF Y-up (+X east, +Y up, +Z south) -> MuJoCo Z-up (+X east, +Y north, +Z up)."""
    return (_no_neg_zero(v[0]), _no_neg_zero(-v[2]), _no_neg_zero(v[1]))


def zup_vec_to_adf(v: Sequence[float]) -> tuple[float, float, float]:
    """Convert MuJoCo Z-up -> ADF Y-up."""
    return (_no_neg_zero(v[0]), _no_neg_zero(v[2]), _no_neg_zero(-v[1]))


def adf_quat_to_zup(q: Sequence[float]) -> tuple[float, float, float, float]:
    """Similarity transform of [w, x, y, z] quaternion from ADF Y-up to MuJoCo Z-up."""
    return (_no_neg_zero(q[0]), _no_neg_zero(q[1]), _no_neg_zero(-q[3]), _no_neg_zero(q[2]))


def zup_quat_to_adf(q: Sequence[float]) -> tuple[float, float, float, float]:
    """Similarity transform of [w, x, y, z] quaternion from MuJoCo Z-up to ADF Y-up."""
    return (_no_neg_zero(q[0]), _no_neg_zero(q[1]), _no_neg_zero(q[3]), _no_neg_zero(-q[2]))


def clamp_actuator_effort(tau: float, v: float, power_w: float, max_effort: float) -> float:
    """Clamp actuator effort so |tau| <= max_effort and |tau * v| <= power_w (H2)."""
    cap_effort = max(0.0, float(max_effort))
    abs_v = abs(float(v))
    cap_power = max(0.0, float(power_w)) / abs_v if abs_v > 1e-6 else cap_effort
    limit = min(cap_effort, cap_power)
    if tau > limit:
        return limit
    if tau < -limit:
        return -limit
    return float(tau)


def actuator_effort_limit(v: float, power_w: float, max_effort: float) -> float:
    """Return symmetric positive effort cap min(max_effort, power_w / |v|)."""
    cap_effort = max(0.0, float(max_effort))
    abs_v = abs(float(v))
    if abs_v > 1e-6:
        return min(cap_effort, max(0.0, float(power_w)) / abs_v)
    return cap_effort


def actuator_hold_loss_w(
    tau_eff: float,
    power_w: float,
    max_effort: float,
    efficiency: float = DEFAULT_MOTOR_EFFICIENCY,
) -> float:
    """Copper stall/holding loss (W): (1 - eta) * power_w * min(1, (|tau_eff| / max_effort)^2)."""
    if not (power_w > 0.0) or not (max_effort > 0.0):
        return 0.0
    eta = max(0.05, min(1.0, float(efficiency)))
    ratio = min(1.0, abs(float(tau_eff)) / float(max_effort))
    return (1.0 - eta) * float(power_w) * ratio * ratio


def integrate_actuator_energy_j(
    tau_act: float,
    kv: float,
    v_prev: float,
    v_next: float,
    dt: float = 0.004,
    efficiency: float = DEFAULT_MOTOR_EFFICIENCY,
    power_w: float | None = None,
    max_effort: float | None = None,
    hold_loss_w: float | None = None,
    force_clamped: bool = False,
) -> tuple[float, float, float, float]:
    """Exact actuator-space energy integration across one implicitfast substep (H2).

    Returns (tau_eff, mech_J, elec_draw_J, waste_heat_J).
    Note: under MuJoCo implicitfast, when an actuator is saturated at forcerange
    (force_clamped=True), MuJoCo zeroes the implicit velocity derivative so
    tau_eff == tau_act; otherwise tau_eff == tau_act - kv * (v_next - v_prev).
    """
    eta = max(0.05, min(1.0, float(efficiency)))
    tau_eff = float(tau_act) if force_clamped else (float(tau_act) - float(kv) * (float(v_next) - float(v_prev)))
    v_mid = 0.5 * (float(v_prev) + float(v_next))
    mech_j = tau_eff * v_mid * float(dt)

    if hold_loss_w is not None:
        resolved_hold_w = max(0.0, float(hold_loss_w))
    elif power_w is not None and max_effort is not None:
        resolved_hold_w = actuator_hold_loss_w(tau_eff, power_w, max_effort, eta)
    else:
        resolved_hold_w = 0.0

    hold_j = resolved_hold_w * float(dt)
    pos_mech_j = mech_j if mech_j > 0.0 else 0.0
    neg_mech_j = -mech_j if mech_j < 0.0 else 0.0
    elec_draw_j = pos_mech_j / eta + hold_j
    waste_heat_j = pos_mech_j * (1.0 / eta - 1.0) + hold_j + neg_mech_j
    return tau_eff, mech_j, elec_draw_j, waste_heat_j


def telescoping_delta_mj(cum_start_j: float, cum_end_j: float) -> int:
    """Zero-drift telescoping millijoule delta matching JS Math.round(x*1000) (H4)."""
    if not (math.isfinite(cum_start_j) and math.isfinite(cum_end_j)) or cum_end_j < cum_start_j:
        return 0
    # Match JS Math.round half-towards-+inf for non-negative values
    start_mj = math.floor(cum_start_j * 1000.0 + 0.5)
    end_mj = math.floor(cum_end_j * 1000.0 + 0.5)
    return max(0, int(end_mj - start_mj))


@dataclass(frozen=True)
class ControlFrame:
    version: int
    seq: int
    client_ts_ms: float
    robot_slot: int
    ttl_ms: int
    effective_ttl_ms: int
    actuator_count: int
    emergency_stop: bool
    ctrl: tuple[float, ...]


def encode_control_frame(
    *,
    seq: int = 0,
    client_ts_ms: float = 0.0,
    robot_slot: int = 0,
    ttl_ms: int = PHYSICS_DEFAULTS["deadman_ms"],
    ctrl: Sequence[float] = (),
    emergency_stop: bool = False,
    version: int = WORKER_PROTOCOL_VERSION,
) -> bytes:
    count = min(MAX_ACTUATORS_PER_PACKET, len(ctrl))
    padded = [0.0] * MAX_ACTUATORS_PER_PACKET
    for i in range(count):
        val = float(ctrl[i])
        padded[i] = val if math.isfinite(val) else 0.0
    clamped_ttl = max(0, min(65535, int(round(ttl_ms))))
    flags = 1 if emergency_stop else 0
    return _CTRL_STRUCT.pack(
        int(seq) & 0xFFFFFFFF,
        float(client_ts_ms),
        int(robot_slot) & 0xFFFFFFFF,
        clamped_ttl,
        count,
        flags,
        int(version) & 0xFF,
        0,
        0,
        0,
        *padded,
    )


def decode_control_frame(data: bytes | bytearray | memoryview) -> ControlFrame:
    if len(data) != CTRL_FRAME_BYTES:
        raise ValueError(f"Control frame must be exactly {CTRL_FRAME_BYTES} bytes, got {len(data)}")
    unpacked = _CTRL_STRUCT.unpack(data)
    seq, client_ts_ms, robot_slot, ttl_ms, raw_count, flags, version = unpacked[:7]
    if version != WORKER_PROTOCOL_VERSION:
        raise ValueError(
            f"Unsupported control frame version {version} (expected {WORKER_PROTOCOL_VERSION})"
        )
    count = min(MAX_ACTUATORS_PER_PACKET, raw_count)
    ctrl_vals = tuple(float(x) for x in unpacked[10 : 10 + count])
    # NaN or Infinity would poison MuJoCo's ctrl vector (and every state after it).
    for i, v in enumerate(ctrl_vals):
        if not math.isfinite(v):
            raise ValueError(f"Control frame ctrl[{i}] is not finite")
    if not math.isfinite(client_ts_ms):
        raise ValueError("Control frame client_ts_ms is not finite")
    return ControlFrame(
        version=version,
        seq=seq,
        client_ts_ms=client_ts_ms,
        robot_slot=robot_slot,
        ttl_ms=ttl_ms,
        effective_ttl_ms=min(ttl_ms, PHYSICS_DEFAULTS["deadman_ms"]),
        actuator_count=count,
        emergency_stop=bool(flags & 1),
        ctrl=ctrl_vals,
    )


def encode_observation_frame(
    *,
    seq: int,
    sim_time_ms: float,
    robot_slot: int,
    status: str,
    joint_count: int,
    contact_flags: int,
    battery_mj: float,
    root_pos: Sequence[float],
    root_quat: Sequence[float],
    root_linvel: Sequence[float],
    imu_angvel: Sequence[float],
    imu_accel: Sequence[float],
    joint_q: Sequence[float],
    joint_qd: Sequence[float],
    telemetry: Sequence[float],
    lidar_ranges: Sequence[float],
) -> bytes:
    jq = [0.0] * 16
    jqd = [0.0] * 16
    jc = min(16, max(0, int(joint_count)))
    for i in range(min(jc, len(joint_q))):
        jq[i] = float(joint_q[i])
    for i in range(min(jc, len(joint_qd))):
        jqd[i] = float(joint_qd[i])
    tel = [0.0] * 8
    for i in range(min(8, len(telemetry))):
        tel[i] = float(telemetry[i])
    lidar = [30.0] * 32
    for i in range(min(32, len(lidar_ranges))):
        lidar[i] = float(lidar_ranges[i])
    return _OBS_STRUCT.pack(
        int(seq) & 0xFFFFFFFF,
        float(sim_time_ms),
        int(robot_slot) & 0xFFFFFFFF,
        WORKER_PROTOCOL_VERSION,
        STATUS_TO_CODE.get(status, 0),
        jc,
        int(contact_flags) & 0xFF,
        float(battery_mj),
        float(root_pos[0]), float(root_pos[1]), float(root_pos[2]),
        float(root_quat[0]), float(root_quat[1]), float(root_quat[2]), float(root_quat[3]),
        float(root_linvel[0]), float(root_linvel[1]), float(root_linvel[2]),
        float(imu_angvel[0]), float(imu_angvel[1]), float(imu_angvel[2]),
        float(imu_accel[0]), float(imu_accel[1]), float(imu_accel[2]),
        *jq,
        *jqd,
        *tel,
        *lidar,
    )


def decode_observation_frame(data: bytes | bytearray | memoryview) -> dict:
    if len(data) != OBS_FRAME_BYTES:
        raise ValueError(f"Observation frame must be {OBS_FRAME_BYTES} bytes, got {len(data)}")
    u = _OBS_STRUCT.unpack(data)
    jc = min(16, u[5])
    return {
        "seq": u[0],
        "sim_time_ms": u[1],
        "robot_slot": u[2],
        "version": u[3],
        "status": CODE_TO_STATUS.get(u[4], "ok"),
        "joint_count": jc,
        "contact_flags": u[6],
        "battery_mJ": u[7],
        "root_pos": list(u[8:11]),
        "root_quat": list(u[11:15]),
        "root_linvel": list(u[15:18]),
        "imu_angvel": list(u[18:21]),
        "imu_accel": list(u[21:24]),
        "joint_q": list(u[24 : 24 + jc]),
        "joint_qd": list(u[40 : 40 + jc]),
        "telemetry": list(u[56:64]),
        "lidar_ranges_m": list(u[64:96]),
    }
