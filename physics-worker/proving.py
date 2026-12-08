"""Headless proving run: four physics checks on one vehicle, on the live bubble engine (V3.5 Stage 3).

The vehicle is built once with mjcf_builder.build_bubble_model inside a PhysicsBubble (Mars
gravity, implicitfast, dt 0.004 s, the 0.25 m terrain patch with rock and SDF colliders) and
then moved to each zone of the proving course by resetting its state, so every check runs the
same model, the same 250 Hz substep, the same actuator power limits and energy accounting and
the same excavation code a live site bubble runs. Only the controller is the proving script's.

Checks:
  settle           brakes on, 1.5 s on the flat pad: sag, ground clearance, damping, belly contact
  boulders_moguls  drive across staggered cross-axle moguls and 10-30 cm rocks: wheel contact,
                   roll/pitch, belly scrapes, shock, stall, high-centring, tipping
  slopes_handling  15 and 25 degree ramps, then a straight run and a full turn on the apron:
                   climb, speed, Wh/km, turning radius
  dig_bank         diggers only: reach and bite into the regolith bank and the ice bank

run_proving() returns plain JSON (see the module docstring of server.py's proving_run RPC).
"""

from __future__ import annotations

import itertools
import math
import time
from typing import Any, Callable, Sequence

import mujoco
import numpy as np

import mjcf_builder as mb
from bubble import (
    ARRIVAL_TOL_M,
    STOCK_MAX_SPEED_MPS,
    TIP_COS,
    MachineRuntimeState,
    PhysicsBubble,
    _tilt_cos_from_zup_quat,
    _yaw_from_zup_quat,
)
from excavation import drill_world_frame_zup, ground_height_at_tip, scoop_tip_world_zup
from protocol import DIG_BREACH_DEFAULTS, MARS_GRAVITY_MS2, zup_quat_to_adf, zup_vec_to_adf

COURSE_VERSION = "pg-v35-1"
COURSE_SIZE_M = 64.0
COURSE_GRID = 257  # 0.25 m lattice over 64 m
G0 = 9.80665  # peak accelerations are reported in standard g
SOIL_DENSITY_KG_M3 = 1500.0  # the bubble books bites at this bulk density (excavation.SOIL_DENSITY_KG_M3)

# The Stage 3 course zones (ADF Y-up site metres: [x, z]; heading 0 faces +X, 180 faces -X, -90 faces +Z).
DEFAULT_ZONES: dict[str, Any] = {
    "settle_pad": {"spawn": [0.0, 0.0], "heading_deg": 0.0},
    "boulders_moguls": {"spawn": [7.0, 0.0], "target": [26.0, 0.0], "heading_deg": 0.0},
    "slopes_handling": {
        "ramp_15": {"spawn": [-9.0, -6.0], "target": [-25.0, -6.0], "heading_deg": 180.0},
        "ramp_25": {"spawn": [-9.0, 6.0], "target": [-25.0, 6.0], "heading_deg": 180.0},
        "turning_apron": {"spawn": [-6.0, -19.0], "target": [8.0, -19.0], "heading_deg": 0.0},
    },
    "dig_bank": {
        "regolith_bank": {"spawn": [-4.0, 13.0], "target": [-4.0, 16.2], "face_z": 16.5, "heading_deg": -90.0},
        "ice_bank": {"spawn": [8.0, 13.0], "target": [8.0, 16.2], "face_z": 16.5, "heading_deg": -90.0},
    },
    "drill_bore": {"spawn": [-2.0, -4.0], "heading_deg": 0.0},
}

# Stage lengths (simulated seconds). Each stage starts with a short brake-held pre-roll so the
# 2 cm spawn drop is not scored as a jolt.
PRE_ROLL_S = 0.4
SETTLE_S = 1.5
BOULDERS_S = 9.0
BOULDERS_SPEED_MPS = 0.9  # rough-terrain pace: the firmware cruises at 1.8 m/s on open ground
BOULDERS_SCORE_FROM_M = 2.5  # score contact and shock once the vehicle is on the rough section
RAMP_MAX_S = 6.0
RAMP_CLIMB_GOAL_M = 1.0  # stop a ramp run early once this much height is gained
APRON_STRAIGHT_S = 3.5
APRON_TURN_S = 8.0
APRON_TURN_DONE_DEG = 100.0
APRON_TURN_OFFSET_M = 6.0
DIG_APPROACH_MAX_S = 3.5
DIG_ENGAGE_S = 1.6
DIG_CURL_S = 1.0
DIG_RAISE_S = 0.5
DRILL_ENGAGE_S = 1.0
DRILL_BORE_S = 2.0

# Pass limits.
SETTLE_MAX_TILT_DEG = 25.0
SETTLE_MAX_VZ_END_MPS = 0.10
SETTLE_MIN_CLEARANCE_M = 0.03
BOULDERS_MIN_WHEEL_CONTACT_PCT = 75.0
BOULDERS_MIN_DISTANCE_M = 4.0
BOULDERS_MAX_TILT_DEG = 30.0
BOULDERS_MAX_PEAK_ACCEL_G = 1.2
RAMP_MIN_CLIMB_M = 0.6
TURN_MAX_RADIUS_M = 25.0
TURN_MIN_DEG = 45.0
APRON_MIN_AVG_SPEED_MPS = 0.3
DIG_MAX_TILT_DEG = 30.0
DIG_MIN_BREACH_M = float(DIG_BREACH_DEFAULTS["min_breach_m"])
DRILL_MAX_TILT_DEG = 30.0
DRILL_MIN_RPM = float(DIG_BREACH_DEFAULTS["min_drill_rpm"])
DIG_PENETRATION_M = 0.30  # how far past the face the scoop tip is aimed
SCOOP_TIP_LOCAL = np.array([0.36, 0.0, -0.12], dtype=np.float64)  # fallback when design lacks scoop_edge


# ----------------------------------------------------------------------------------------------
# Fallback course (Node always sends the real Stage 1 patch; this keeps the worker testable alone)
# ----------------------------------------------------------------------------------------------

def _smooth(a: float, b: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _ramp_profile(x: np.ndarray, x_start: float, x_end: float, tan_slope: float) -> np.ndarray:
    """shared/terrain/proving-ground.js rampProfileX: C1 incline rising towards -X onto a plateau."""
    u = x_start - x
    r = 0.5
    L = x_start - x_end
    h = np.where(u <= -r, 0.0,
        np.where(u < r, tan_slope * (u + r) ** 2 / (4 * r),
        np.where(u <= L - r, tan_slope * u,
        np.where(u < L + r, tan_slope * L - tan_slope * (L + r - u) ** 2 / (4 * r), tan_slope * L))))
    return np.where(x < -28.0, h * _smooth(-31.5, -28.0, x), h)


def _virgin_height(X: np.ndarray, Z: np.ndarray) -> np.ndarray:
    """Port of shared/terrain/proving-ground.js virginHeightAt (ADF x, z -> y)."""
    h = np.zeros_like(X)
    mog = (X > 10) & (X < 23) & (Z > -5) & (Z < 5)
    env_x = _smooth(10.0, 11.5, X) * (1 - _smooth(21.5, 23.0, X))
    env_z = _smooth(-5.0, -3.5, Z) * (1 - _smooth(3.5, 5.0, Z))
    side = 2 * _smooth(-1.2, 1.2, Z) - 1
    h += np.where(mog, 0.16 * env_x * env_z * np.sin(2 * math.pi * (X - 10.0) / 3.4 + 0.5 * math.pi * side), 0.0)
    wash = (X >= 23) & (X < 27.5) & (Z > -5) & (Z < 5)
    w_env = _smooth(23.0, 23.75, X) * (1 - _smooth(26.75, 27.5, X)) * _smooth(-5.0, -4.0, Z) * (1 - _smooth(4.0, 5.0, Z))
    h += np.where(wash, 0.06 * w_env * np.sin(2 * math.pi * (X - 23.0) / 1.2), 0.0)
    ramps = (X < -11.5) & (X > -31.5)
    z15 = _smooth(-11.0, -9.5, Z) * (1 - _smooth(-2.5, -0.5, Z))
    z25 = _smooth(0.5, 2.5, Z) * (1 - _smooth(9.5, 11.5, Z))
    h += np.where(ramps & (Z > -11.0) & (Z < -0.5), _ramp_profile(X, -12.0, -22.0, math.tan(math.radians(15))) * z15, 0.0)
    h += np.where(ramps & (Z > 0.5) & (Z < 11.5), _ramp_profile(X, -12.0, -20.0, math.tan(math.radians(25))) * z25, 0.0)
    return h


def build_fallback_terrain_cfg(seed: int = 0) -> dict[str, Any]:
    """A deterministic 64 x 64 m, 0.25 m heightfield copy of the Stage 3 course.

    Node always sends the real patch (shared/terrain/proving-ground.js through
    extractPhysicsTerrainPatch); this keeps the worker testable on its own. The ground is an
    exact port of the course's virginHeightAt (cross-axle moguls 0.16 m / 3.4 m, washboard,
    15 and 25 degree ramps from x = -12 with fillets and side batters). The two SDF banks are
    heightfield here: regolith (x -7..-1) slumped at 35 degrees from z 16.5 to a 1.6 m crest,
    the ice cliff (x 4.5..11.5) a 2.25 m wall at z 16.5. Rocks (10-25 cm proud) lie in
    alternating wheel tracks along the mogul corridor, as on the course.
    """
    n = COURSE_GRID
    half = 0.5 * COURSE_SIZE_M
    xs = np.linspace(-half, half, n)
    zs = np.linspace(half, -half, n)  # row 0 = most +Z ADF (physics-bridge row order)
    X, Z = np.meshgrid(xs, zs)
    h = _virgin_height(X, Z)

    def band(v: np.ndarray, lo: float, hi: float, edge: float) -> np.ndarray:
        return np.clip((v - lo) / edge, 0.0, 1.0) * np.clip((hi - v) / edge, 0.0, 1.0)

    face = 16.5
    reg = np.minimum(np.clip((Z - face) * math.tan(math.radians(35.0)), 0.0, 1.6),
                     np.clip((20.5 - Z) * math.tan(math.radians(35.0)), 0.0, 1.6)) * band(X, -7.0, -1.0, 0.5)
    ice = np.where((Z >= face) & (Z <= 19.5), 2.25, 0.0) * band(X, 4.5, 11.5, 0.25)
    bank = np.maximum(reg, ice)
    h = np.where(bank > 0.0, np.maximum(h, bank), h)

    rng = np.random.default_rng(int(seed) + 3501)
    rocks: list[dict[str, Any]] = []
    for i in range(16):
        x = 9.9 + i * 1.02 + rng.uniform(-0.21, 0.21)
        lane = -1.0 if i % 2 == 0 else 1.0
        zr = lane * (0.35 + rng.uniform(0, 0.65) if i % 4 == 2 else 0.95 + rng.uniform(0, 1.35))
        if math.hypot(x - 26.0, zr) < 0.85:
            continue
        ry = float(rng.uniform(0.08, 0.14))
        protrusion = float(rng.uniform(0.10, 0.25))
        r_xz = float(rng.uniform(0.13, 0.24))
        ground = float(_virgin_height(np.array([x]), np.array([zr]))[0])
        rocks.append({"pos": [float(x), ground + protrusion - ry, float(zr)], "radii": [r_xz, ry, r_xz * 0.9],
                      "rot_rad": float(rng.uniform(0, 2 * math.pi)), "tilt_rad": 0.0, "kind": 0, "material": "rock"})

    return {
        "kind": "proving",
        "size_m": COURSE_SIZE_M,
        "grid": n,
        "step_m": COURSE_SIZE_M / (n - 1),
        "heights": h.tolist(),
        "rocks": rocks,
        "sdf_meshes": [],
        "sdf_masked_columns": [],
        "chunk_world_m": 4.0,
    }


_FALLBACK_CACHE: dict[int, dict[str, Any]] = {}


def _fallback_cfg(seed: int) -> dict[str, Any]:
    cfg = _FALLBACK_CACHE.get(seed)
    if cfg is None:
        cfg = _FALLBACK_CACHE[seed] = build_fallback_terrain_cfg(seed)
    return cfg


# ----------------------------------------------------------------------------------------------
# The bubble with a proving controller
# ----------------------------------------------------------------------------------------------

ControlFn = Callable[["ProvingBubble", MachineRuntimeState], tuple[list[float], bool]]


class ProvingBubble(PhysicsBubble):
    """A PhysicsBubble whose machine targets come from the proving script when one is set.

    Everything downstream of the targets (power limits, mj_step, energy, excavation) is the
    bubble's own code.
    """

    proving_ctrl: ControlFn | None = None

    def _resolve_machine_controls(self, m: MachineRuntimeState) -> tuple[list[float], bool]:
        fn = self.proving_ctrl
        if fn is None:
            return super()._resolve_machine_controls(m)
        if m.battery_mj <= 0.0:
            m.status = "browned_out"
            return self._compute_brake_hold_targets(m), False
        quat_zup = self.data.qpos[m.root_qpos_adr + 3: m.root_qpos_adr + 7]
        m.status = "tipped" if _tilt_cos_from_zup_quat(quat_zup) < TIP_COS else "ok"
        return fn(self, m)

    def proving_tick(self) -> None:
        """One 50 Hz control tick: the live tick without the lidar sweep (nothing reads it here)."""
        for _ in range(self.substeps_per_tick):
            self.step_substep()
        self.tick += 1
        self.t_world_ms += int(round(self.substeps_per_tick * self.dt_s * 1000.0))
        self._update_contact_flags()
        for m in self.machines:
            self._update_goal_progress(m)


# ----------------------------------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------------------------------

def _r(v: float, nd: int = 3) -> float:
    return round(float(v), nd) if math.isfinite(float(v)) else 0.0


def _heading_quat_zup(heading_deg: float) -> np.ndarray:
    h = math.radians(float(heading_deg))
    return np.array([math.cos(0.5 * h), 0.0, 0.0, math.sin(0.5 * h)], dtype=np.float64)


def _zone(zones: dict[str, Any], *path: str) -> dict[str, Any]:
    node: Any = zones
    dflt: Any = DEFAULT_ZONES
    for p in path:
        node = node.get(p) if isinstance(node, dict) else None
        dflt = dflt[p]
    out = dict(dflt)
    if isinstance(node, dict):
        out.update({k: v for k, v in node.items() if v is not None})
    return out


def _is_digger(design: dict[str, Any], m: MachineRuntimeState) -> bool:
    comps = design.get("components") or []
    if any(isinstance(c, dict) and c.get("type") == "scoop_edge" for c in comps):
        return True
    return any(a.role in ("arm_boom", "arm_scoop") for a in m.spec.actuators)


def _has_drill(design: dict[str, Any], m: MachineRuntimeState) -> bool:
    if m.spec.drills:
        return True
    comps = design.get("components") or []
    return any(isinstance(c, dict) and c.get("type") == "drill" for c in comps)


def _scoop_tip_local(m: MachineRuntimeState) -> np.ndarray:
    if m.spec.scoop is not None:
        return np.asarray(m.spec.scoop.tip_local_zup, dtype=np.float64)
    return SCOOP_TIP_LOCAL


class _Rig:
    """Per-run state: the bubble, the machine, joint bookkeeping and the replay trace."""

    def __init__(self, bubble: ProvingBubble, design: dict[str, Any], replay_hz: float) -> None:
        self.b = bubble
        self.model = bubble.model
        self.data = bubble.data
        self.m = bubble.machines[0]
        self.design = design
        self.resolved = mb._resolve_adf1_params(design) if design.get("format") == "adf/1" else None
        m = self.m
        self.n_wheels = len(m.wheel_body_ids)
        self.wheel_slots = {s for s, *_ in m.wheel_drives}
        self.steer_slots = {s for s, *_ in m.steer_joints}
        self.drill_slots = {i for i, a in enumerate(m.spec.actuators) if a.role == "drill"}
        self.arm_slots = [i for i, a in enumerate(m.spec.actuators)
                          if a.mode == "position" and i not in self.steer_slots and i not in self.wheel_slots and i not in self.drill_slots]
        self.susp = self.b.suspension_joints(m)
        self.root_geoms = [g for g in range(self.model.ngeom) if int(self.model.geom_bodyid[g]) == m.root_body_id]
        self.mass_kg = float(sum(self.model.body_mass[b] for b in m.link_body_ids))
        self.digger = _is_digger(design, m)
        self.driller = _has_drill(design, m)
        # Commanded hold pose of every non-drive position actuator.
        self.stow = [0.0] * len(m.spec.actuators)
        for i in self.arm_slots:
            self.stow[i] = self._clamp(i, 0.0)
        self.dig_pose: list[float] | None = None
        self.dig_info: dict[str, Any] = {}
        # Controller state
        self.mode = "hold"
        self.arm_targets = list(self.stow)
        self.drill_targets: dict[int, float] = {}
        self.dig_flag = False
        self.speed_scale = 1.0
        self.pivot_side = 1.0
        # Replay
        self.replay_hz = max(1.0, float(replay_hz))
        self.frames: list[dict[str, Any]] = []
        self.t_offset = 0.0
        self.stage_name = ""
        self.stage_t0_ms = 0.0
        self.next_frame_t = 0.0
        bubble.proving_ctrl = self._control

    # -- control ---------------------------------------------------------------------------

    def _clamp(self, slot: int, v: float) -> float:
        lim = self.m.spec.actuators[slot].limits_si
        if lim is not None:
            return max(float(lim[0]), min(float(lim[1]), v))
        return v

    def _control(self, b: ProvingBubble, m: MachineRuntimeState) -> tuple[list[float], bool]:
        n = len(m.spec.actuators)
        if self.mode == "pivot":
            targets = self._pivot_targets()
        elif self.mode == "drive" and m.failure_reason is None:
            targets, _ = b._compute_stock_firmware_targets(m)
            targets = list(targets)
            if self.speed_scale != 1.0:
                for s in self.wheel_slots:
                    targets[s] *= self.speed_scale
        else:
            targets = [0.0] * n
        for i, act in enumerate(m.spec.actuators):
            if i in self.wheel_slots or i in self.steer_slots:
                if self.mode == "pivot":
                    continue
                if self.mode != "drive" or m.failure_reason is not None:
                    targets[i] = 0.0
            elif i in self.drill_slots:
                targets[i] = float(self.drill_targets.get(i, 0.0))
            elif act.mode == "position":
                targets[i] = self.arm_targets[i]
            else:
                targets[i] = 0.0
        return targets, bool(self.dig_flag and self.mode in ("dig", "drill"))

    def _pivot_targets(self) -> list[float]:
        """Skid-steer turn at full authority: the outside wheels at cruise speed forwards, the inside
        ones the same backwards (the firmware's own turn asks for far less, so its velocity servos
        cannot reach the torque a skid turn needs). `pivot_side` +1 turns left, -1 right."""
        m = self.m
        targets = [0.0] * len(m.spec.actuators)
        reach = max((abs(lat) for _, lat, *_ in m.wheel_drives), default=0.5)
        omega = self.pivot_side * STOCK_MAX_SPEED_MPS / max(0.1, reach)
        for slot, lateral, radius, sign, gear in m.wheel_drives:
            targets[slot] = sign * gear * (-omega * lateral) / max(0.05, radius)
        return targets

    # -- placement -------------------------------------------------------------------------

    def place(self, xz: Sequence[float], heading_deg: float) -> None:
        """Put the machine at a zone spawn, at rest, with fresh goal and failure state."""
        model, data, m, b = self.model, self.data, self.m, self.b
        x_adf, z_adf = float(xz[0]), float(xz[1])
        h_rad = math.radians(float(heading_deg))
        if self.resolved is not None:
            y = mb._adf1_required_spawn_y(self.resolved, b.terrain, x_adf, z_adf, h_rad)
        else:
            y = b.terrain.sample_surface_zup(x_adf, -z_adf) + 0.62
        data.qpos[:] = model.qpos0
        a = m.root_qpos_adr
        data.qpos[a: a + 3] = (x_adf, -z_adf, y)
        data.qpos[a + 3: a + 7] = _heading_quat_zup(heading_deg)
        for i in self.arm_slots:
            data.qpos[m.actuator_qpos_adrs[i]] = self.stow[i]
        data.qvel[:] = 0.0
        if model.na:
            data.act[:] = 0.0
        data.ctrl[:] = 0.0
        data.xfrc_applied[:] = 0.0
        data.qacc_warmstart[:] = 0.0
        mujoco.mj_forward(model, data)
        m.waypoint_adf = None
        m.goal_reached = False
        m.failure_reason = None
        m.failure_detail = {}
        m.progress_anchor = None
        m.tilt_since_ms = -1.0
        m.last_power_w = 0.0
        m.status = "ok"
        m.excavation.reset()
        self.mode = "hold"
        self.arm_targets = list(self.stow)
        self.drill_targets.clear()
        self.dig_flag = False
        self.speed_scale = 1.0
        b._update_contact_flags()

    # -- stepping and replay ---------------------------------------------------------------

    def begin_stage(self, name: str) -> None:
        self.stage_name = name
        self.stage_t0_ms = self.b.sim_time_ms

    def stage_t(self) -> float:
        return (self.b.sim_time_ms - self.stage_t0_ms) / 1000.0

    def tick(self) -> None:
        self.b.proving_tick()
        t = self.b.sim_time_ms / 1000.0
        if t + 1e-9 >= self.next_frame_t:
            self.frames.append(self._frame(t))
            self.next_frame_t = t + 1.0 / self.replay_hz

    def _frame(self, t: float) -> dict[str, Any]:
        m, d = self.m, self.data
        links = []
        for bid in m.link_body_ids:
            p = zup_vec_to_adf(d.xpos[bid])
            q = zup_quat_to_adf(d.xquat[bid])
            links.append([round(p[0], 4), round(p[1], 4), round(p[2], 4),
                          round(q[0], 4), round(q[1], 4), round(q[2], 4), round(q[3], 4)])
        tel = self.b.machine_telemetry(m)
        root = zup_vec_to_adf(d.xpos[m.root_body_id])
        return {
            "t": round(t, 3),
            "stage": self.stage_name,
            "pos": [round(root[0], 4), round(root[1], 4), round(root[2], 4)],
            "links": links,
            "speed_mps": tel["speed_mps"],
            "tilt_deg": tel["tilt_deg"],
            "power_w": tel["power_w"],
            "wheel_contacts": tel["wheel_contacts"],
            "susp_travel": tel["susp_travel"],
            "torque_nm": tel["torque_nm"],
        }

    # -- state probes ----------------------------------------------------------------------

    def root_pos(self) -> np.ndarray:
        a = self.m.root_qpos_adr
        return np.array(self.data.qpos[a: a + 3], dtype=np.float64)

    def root_quat(self) -> np.ndarray:
        a = self.m.root_qpos_adr
        return np.array(self.data.qpos[a + 3: a + 7], dtype=np.float64)

    def yaw(self) -> float:
        return _yaw_from_zup_quat(self.root_quat())

    def up_cos(self) -> float:
        return _tilt_cos_from_zup_quat(self.root_quat())

    def tilt_deg(self) -> float:
        return math.degrees(math.acos(max(-1.0, min(1.0, self.up_cos()))))

    def roll_pitch_deg(self) -> tuple[float, float]:
        R = self.data.xmat[self.m.root_body_id].reshape(3, 3)
        pitch = math.degrees(math.asin(max(-1.0, min(1.0, float(R[2, 0])))))
        roll = math.degrees(math.atan2(float(R[2, 1]), float(R[2, 2])))
        return roll, pitch

    def root_vel(self) -> np.ndarray:
        a = self.m.root_qvel_adr
        return np.array(self.data.qvel[a: a + 3], dtype=np.float64)

    def finite(self) -> bool:
        return bool(np.all(np.isfinite(self.data.qpos)) and np.all(np.isfinite(self.data.qvel)))

    def susp_q(self) -> list[float]:
        return [float(self.data.qpos[adr]) for adr, _ in self.susp]

    def chassis_clearance(self) -> float:
        """Lowest point of the chassis (root link) geoms above the ground under it."""
        d, model, terr = self.data, self.model, self.b.terrain
        best = math.inf
        for g in self.root_geoms:
            R = d.geom_xmat[g].reshape(3, 3)
            c_local = model.geom_aabb[g][:3]
            half = model.geom_aabb[g][3:]
            c = d.geom_xpos[g] + R @ c_local
            bottom = float(c[2] - np.sum(np.abs(R[2, :]) * half))
            # Ground under the box footprint: the highest of its centre and four bottom corners.
            ground = -math.inf
            for sx, sy in ((0, 0), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                p = c + R @ np.array([sx * half[0], sy * half[1], 0.0])
                ground = max(ground, terr.sample_surface_zup(float(p[0]), float(p[1])))
            best = min(best, bottom - ground)
        return best if math.isfinite(best) else 0.0

    def ground_under_root(self) -> float:
        p = self.root_pos()
        return self.b.terrain.sample_surface_zup(float(p[0]), float(p[1]))

    def tipped_now(self) -> bool:
        return self.up_cos() < TIP_COS


# ----------------------------------------------------------------------------------------------
# Arm poses (diggers): searched with forward kinematics on a scratch MjData
# ----------------------------------------------------------------------------------------------

def _arm_dofs(rig: _Rig) -> list[tuple[int, int, int, float, float, tuple[float, float]]]:
    """(slot, qpos adr, dof adr, kp, max effort, limits) of every arm position actuator."""
    m = rig.m
    out = []
    for i in rig.arm_slots:
        act = m.spec.actuators[i]
        lim = act.limits_si or (-1.2, 1.2)
        out.append((i, m.actuator_qpos_adrs[i], m.actuator_dof_adrs[i], max(1e-6, float(act.kp) * float(act.gear or 1.0) ** 2),
                    float(act.max_effort), (float(lim[0]), float(lim[1]))))
    return out


def _arm_equilibrium(rig: _Rig, scratch: mujoco.MjData, targets: Sequence[float], dofs: list) -> tuple[np.ndarray, bool]:
    """Where a P servo really holds the arm under Mars gravity, chassis level: kp (target - q) = gravity
    torque, or the joint stop when the gravity torque is beyond the actuator's effort.
    Returns the joint angles and whether every joint holds without saturating."""
    model = rig.model
    q = np.array([min(max(targets[i], lim[0]), lim[1]) for i, _, _, _, _, lim in dofs], dtype=np.float64)
    bias = np.zeros(model.nv, dtype=np.float64)
    holds = True
    for _ in range(14):
        for k, (_, qa, _, _, _, _) in enumerate(dofs):
            scratch.qpos[qa] = q[k]
        mujoco.mj_kinematics(model, scratch)
        mujoco.mj_comPos(model, scratch)
        mujoco.mj_rne(model, scratch, 0, bias)
        holds = True
        q_new = q.copy()
        for k, (i, _, da, kp, eff, lim) in enumerate(dofs):
            tau = float(bias[da])
            if abs(tau) > eff:
                holds = False
                q_new[k] = lim[0] if tau > 0 else lim[1]
            else:
                q_new[k] = min(max(targets[i] - tau / kp, lim[0]), lim[1])
        if float(np.max(np.abs(q_new - q))) < 1e-4:
            q = q_new
            break
        q = 0.5 * (q + q_new)
    for k, (_, qa, _, _, _, _) in enumerate(dofs):
        scratch.qpos[qa] = q[k]
    mujoco.mj_kinematics(model, scratch)
    return q, holds


def _arm_pose_table(rig: _Rig) -> list[dict[str, Any]]:
    """Arm poses over a grid of servo targets, each evaluated where gravity lets the servos hold it:
    scoop tip and lowest arm point in the root frame."""
    m, model = rig.m, rig.model
    slots = rig.arm_slots
    if not slots or m.scoop_body_id < 0:
        return []
    dofs = _arm_dofs(rig)
    per = max(3, min(7, int(round(400 ** (1.0 / len(slots))))))
    axes = [np.linspace(lim[0], lim[1], per) for *_, lim in dofs]
    scratch = mujoco.MjData(model)
    scratch.qpos[:] = model.qpos0
    root = m.root_body_id
    first_arm_bodies = [int(model.jnt_bodyid[model.actuator_trnid[m.spec.actuators[i].index, 0]]) for i in slots]
    arm_bodies = [b for b in m.link_body_ids if b != root and any(rig.b._is_ancestor(a, b) for a in first_arm_bodies)]
    arm_geoms = [g for g in range(model.ngeom) if int(model.geom_bodyid[g]) in arm_bodies]
    tip_local = _scoop_tip_local(m)
    out = []
    for combo in itertools.product(*axes):
        targets = list(rig.stow)
        for i, v in zip(slots, combo):
            targets[i] = float(v)
        q, holds = _arm_equilibrium(rig, scratch, targets, dofs)
        R0 = scratch.xmat[root].reshape(3, 3)
        p0 = scratch.xpos[root]
        Rs = scratch.xmat[m.scoop_body_id].reshape(3, 3)
        tip = R0.T @ (scratch.xpos[m.scoop_body_id] + Rs @ tip_local - p0)
        low = math.inf
        for g in arm_geoms:
            Rg = scratch.geom_xmat[g].reshape(3, 3)
            c = R0.T @ (scratch.geom_xpos[g] + Rg @ model.geom_aabb[g][:3] - p0)
            Rl = R0.T @ Rg
            low = min(low, float(c[2] - np.sum(np.abs(Rl[2, :]) * model.geom_aabb[g][3:])))
        out.append({"targets": targets, "q": q, "tip": tip, "low": low, "holds": holds})
    return out


def _body_front_extent(rig: _Rig) -> float:
    """Most forward point (root frame, +X) of everything but the arm, at the built pose."""
    model, m = rig.model, rig.m
    scratch = mujoco.MjData(model)
    scratch.qpos[:] = model.qpos0
    mujoco.mj_kinematics(model, scratch)
    root = m.root_body_id
    R0 = scratch.xmat[root].reshape(3, 3)
    p0 = scratch.xpos[root]
    arm_joint_bodies = [int(model.jnt_bodyid[model.actuator_trnid[m.spec.actuators[i].index, 0]]) for i in rig.arm_slots]
    front = 0.0
    for g in range(model.ngeom):
        bid = int(model.geom_bodyid[g])
        if bid not in m.link_body_ids or any(rig.b._is_ancestor(a, bid) for a in arm_joint_bodies):
            continue
        Rg = scratch.geom_xmat[g].reshape(3, 3)
        c = R0.T @ (scratch.geom_xpos[g] + Rg @ model.geom_aabb[g][:3] - p0)
        Rl = R0.T @ Rg
        front = max(front, float(c[0] + np.sum(np.abs(Rl[0, :]) * model.geom_aabb[g][3:])))
    return front


def _choose_stow(rig: _Rig, table: list[dict[str, Any]], ride_h: float) -> None:
    """Travel pose: the arm tucked in (least forward reach) and held well off the ground
    (clearing 30 cm boulders over cross-axle moguls); failing that, the pose that holds the arm highest."""
    best = None
    for margin in (0.60, 0.45, 0.35):
        for e in table:
            if not e["holds"] or e["low"] < -ride_h + margin:
                continue
            score = float(e["tip"][0])
            if best is None or score < best[0]:
                best = (score, e["targets"])
        if best is not None:
            break
    if best is None and table:
        best = (0.0, max(table, key=lambda e: e["low"])["targets"])
    if best is not None:
        rig.stow = list(best[1])
        rig.arm_targets = list(rig.stow)


# ----------------------------------------------------------------------------------------------
# The checks
# ----------------------------------------------------------------------------------------------

def _pre_roll(rig: _Rig) -> None:
    rig.mode = "hold"
    for _ in range(int(round(PRE_ROLL_S / 0.02))):
        rig.tick()


def _check_settle(rig: _Rig, zone: dict[str, Any]) -> dict[str, Any]:
    rig.place(zone["spawn"], zone["heading_deg"])
    rig.begin_stage("settle")
    z_spawn = float(rig.root_pos()[2])
    rig.mode = "hold"
    n = int(round(SETTLE_S / 0.02))
    tail = int(round(0.3 / 0.02))
    max_tilt, max_vz_end, belly, finite = 0.0, 0.0, False, True
    wheels_down = 0
    for i in range(n):
        rig.tick()
        if not rig.finite():
            finite = False
            break
        max_tilt = max(max_tilt, rig.tilt_deg())
        belly = belly or rig.m.chassis_ground_contact
        if i >= n - tail:
            max_vz_end = max(max_vz_end, abs(float(rig.root_vel()[2])))
    wheels_down = rig.m.wheel_ground_contacts
    z_end = float(rig.root_pos()[2])
    # Unloaded ride height is the spawn height less the 2 cm spawn clearance.
    sag = max(0.0, (z_spawn - 0.02) - z_end)
    clearance = rig.chassis_clearance() if finite else 0.0
    ride_h = z_end - rig.ground_under_root() if finite else 0.0
    failures = []
    if not finite:
        failures.append("settle: simulation blew up (non-finite state)")
    if max_tilt >= SETTLE_MAX_TILT_DEG:
        failures.append(f"settle: not upright at rest, tilt {max_tilt:.1f} deg >= {SETTLE_MAX_TILT_DEG:.0f}")
    if max_vz_end >= SETTLE_MAX_VZ_END_MPS:
        failures.append(f"settle: still bouncing after {SETTLE_S:.1f} s, |vz| {max_vz_end:.3f} m/s >= {SETTLE_MAX_VZ_END_MPS}")
    if belly:
        failures.append("settle: chassis rests on the ground (belly contact)")
    if rig.n_wheels and wheels_down < rig.n_wheels:
        failures.append(f"settle: only {wheels_down} of {rig.n_wheels} wheels on the ground at rest")
    if clearance < SETTLE_MIN_CLEARANCE_M:
        failures.append(f"settle: ground clearance {clearance:.3f} m < {SETTLE_MIN_CLEARANCE_M} m")
    return {
        "passed": not failures,
        "sag_m": _r(sag, 4),
        "min_clearance_m": _r(clearance, 4),
        "ride_height_m": _r(ride_h, 4),
        "belly_scrape": bool(belly),
        "max_vz_end_mps": _r(max_vz_end, 4),
        "max_tilt_deg": _r(max_tilt, 2),
        "wheels_on_ground": int(wheels_down),
        "wheels": int(rig.n_wheels),
        "has_suspension": bool(rig.susp),
        "suspension_joints": len(rig.susp),
        "failures": failures,
    }


def _drive_to(rig: _Rig, target_adf: Sequence[float]) -> None:
    rig.b.set_waypoint(rig.m.spec.machine_id, target_adf, dig=False, _record=False)
    rig.mode = "drive"


def _check_boulders(rig: _Rig, zone: dict[str, Any]) -> dict[str, Any]:
    rig.place(zone["spawn"], zone["heading_deg"])
    rig.begin_stage("boulders_moguls")
    _pre_roll(rig)
    p0 = rig.root_pos()
    tx, tz = float(zone["target"][0]), float(zone["target"][1])
    dirv = np.array([tx - p0[0], -tz - p0[1]])
    dirv /= max(1e-9, float(np.linalg.norm(dirv)))
    _drive_to(rig, (tx, tz))
    rig.speed_scale = BOULDERS_SPEED_MPS / STOCK_MAX_SPEED_MPS
    n = int(round(BOULDERS_S / 0.02))
    scored = 0
    contact_sum, belly_events, belly_prev = 0.0, 0, False
    max_roll = max_pitch = max_tilt = 0.0
    vz_hist: list[float] = []
    peak_acc = 0.0
    tipped, finite = False, True
    hc_ticks = 0
    high_centered = False
    q_lo = [math.inf] * len(rig.susp)
    q_hi = [-math.inf] * len(rig.susp)
    progress_hist: list[float] = []
    ticks = 0
    for _ in range(n):
        rig.tick()
        ticks += 1
        if not rig.finite():
            finite = False
            break
        m = rig.m
        p = rig.root_pos()
        on_field = float(np.dot(p[:2] - p0[:2], dirv)) >= BOULDERS_SCORE_FROM_M
        frac = (m.wheel_ground_contacts / rig.n_wheels) if rig.n_wheels else 0.0
        if on_field:
            contact_sum += frac
            scored += 1
        belly = bool(m.chassis_ground_contact)
        if belly and not belly_prev:
            belly_events += 1
        belly_prev = belly
        hc_ticks = hc_ticks + 1 if (belly and frac < 0.5) else 0
        if hc_ticks * 0.02 >= 1.0:
            high_centered = True
        roll, pitch = rig.roll_pitch_deg()
        max_roll, max_pitch = max(max_roll, abs(roll)), max(max_pitch, abs(pitch))
        max_tilt = max(max_tilt, rig.tilt_deg())
        tipped = tipped or rig.tipped_now()
        vz_hist.append(float(rig.root_vel()[2]))
        if on_field and len(vz_hist) >= 3:
            peak_acc = max(peak_acc, abs(vz_hist[-1] - vz_hist[-3]) / 0.04)
        for k, q in enumerate(rig.susp_q()):
            q_lo[k], q_hi[k] = min(q_lo[k], q), max(q_hi[k], q)
        progress_hist.append(float(np.dot(p[:2] - p0[:2], dirv)))
        if m.goal_reached:
            break
    dist = progress_hist[-1] if progress_hist else 0.0
    contact_pct = 100.0 * contact_sum / scored if scored else 0.0
    reached_field = scored > 0
    travel = 0.0
    travel_unit = "deg"
    for k, (adr_hinge) in enumerate(rig.susp):
        if not math.isfinite(q_lo[k]):
            continue
        rng = q_hi[k] - q_lo[k]
        if adr_hinge[1]:
            travel = max(travel, math.degrees(rng))
        else:
            travel = max(travel, rng)
            travel_unit = "m"
    # Stalled: the firmware gave up, or under 0.1 m/s over the last 2 s short of the target.
    last = int(round(2.0 / 0.02))
    recent = (progress_hist[-1] - progress_hist[-last]) / 2.0 if len(progress_hist) > last else dist / max(1e-6, ticks * 0.02)
    rig.speed_scale = 1.0
    fr = rig.m.failure_reason
    stalled = fr == "stalled" or (not rig.m.goal_reached and recent < 0.1)
    high_centered = high_centered or fr == "high_centered"
    tipped = tipped or fr == "tipped"
    failures = []
    if not finite:
        failures.append("boulders_moguls: simulation blew up (non-finite state)")
    if not reached_field:
        failures.append(f"boulders_moguls: never reached the rough section ({BOULDERS_SCORE_FROM_M:.1f} m in)")
    elif contact_pct < BOULDERS_MIN_WHEEL_CONTACT_PCT:
        failures.append(f"boulders_moguls: wheels lifted off over the cross-axle moguls, wheel contact {contact_pct:.0f}% < {BOULDERS_MIN_WHEEL_CONTACT_PCT:.0f}%")
    if not rig.susp:
        failures.append("boulders_moguls: rigid chassis, no suspension joint to articulate (0 travel)")
    if belly_events:
        failures.append(f"boulders_moguls: chassis scraped the ground {belly_events}x")
    if peak_acc / G0 > BOULDERS_MAX_PEAK_ACCEL_G:
        failures.append(f"boulders_moguls: chassis shock {peak_acc / G0:.2f} g > {BOULDERS_MAX_PEAK_ACCEL_G:.1f} g")
    if stalled:
        failures.append(f"boulders_moguls: stalled ({recent:.2f} m/s over the last 2 s)")
    if high_centered:
        failures.append("boulders_moguls: high-centred (chassis on the ground, most wheels off it)")
    if tipped or max_tilt >= BOULDERS_MAX_TILT_DEG:
        failures.append(f"boulders_moguls: tipped or near tipping, tilt {max_tilt:.1f} deg")
    if dist < BOULDERS_MIN_DISTANCE_M:
        failures.append(f"boulders_moguls: covered {dist:.2f} m in {ticks * 0.02:.1f} s < {BOULDERS_MIN_DISTANCE_M:.0f} m")
    return {
        "passed": not failures,
        "distance_m": _r(dist),
        "time_s": _r(ticks * 0.02, 2),
        "wheel_contact_pct": _r(contact_pct, 1),
        "max_roll_deg": _r(max_roll, 2),
        "max_pitch_deg": _r(max_pitch, 2),
        "belly_scrapes": int(belly_events),
        "peak_vertical_accel_g": _r(peak_acc / G0, 3),
        "suspension_travel_deg_or_m": _r(travel, 3),
        "suspension_travel_unit": travel_unit,
        "stalled": bool(stalled),
        "high_centered": bool(high_centered),
        "tipped": bool(tipped),
        "failures": failures,
    }


def _ramp_run(rig: _Rig, zone: dict[str, Any], name: str) -> dict[str, Any]:
    rig.place(zone["spawn"], zone["heading_deg"])
    rig.begin_stage(f"slopes_handling.{name}")
    _pre_roll(rig)
    z0 = float(rig.root_pos()[2])
    p0 = rig.root_pos()
    tx, tz = float(zone["target"][0]), float(zone["target"][1])
    dirv = np.array([tx - p0[0], -tz - p0[1]])
    dirv /= max(1e-9, float(np.linalg.norm(dirv)))
    _drive_to(rig, (tx, tz))
    climb_max, tipped, max_tilt, finite = 0.0, False, 0.0, True
    progress, best_progress = 0.0, 0.0
    for _ in range(int(round(RAMP_MAX_S / 0.02))):
        rig.tick()
        if not rig.finite():
            finite = False
            break
        p = rig.root_pos()
        climb_max = max(climb_max, float(p[2]) - z0)
        progress = float(np.dot(p[:2] - p0[:2], dirv))
        best_progress = max(best_progress, progress)
        max_tilt = max(max_tilt, rig.tilt_deg())
        tipped = tipped or rig.tipped_now() or rig.m.failure_reason == "tipped"
        if climb_max >= RAMP_CLIMB_GOAL_M or rig.m.goal_reached or rig.m.failure_reason is not None:
            break
    slid_back = best_progress - progress > 0.5
    passed = finite and not tipped and not slid_back and climb_max >= RAMP_MIN_CLIMB_M
    return {"climb_m": climb_max, "passed": passed, "tipped": tipped, "max_tilt_deg": max_tilt,
            "progress_m": progress, "slid_back": slid_back, "finite": finite,
            "failure": rig.m.failure_reason}


def _apron_run(rig: _Rig, zone: dict[str, Any]) -> dict[str, Any]:
    rig.place(zone["spawn"], zone["heading_deg"])
    rig.begin_stage("slopes_handling.turning_apron")
    _pre_roll(rig)
    m = rig.m
    p0 = rig.root_pos()
    e0 = m.cum_elec_j
    _drive_to(rig, zone["target"])
    max_speed, tipped, max_tilt, finite = 0.0, False, 0.0, True
    path = 0.0
    prev = p0.copy()
    n = int(round(APRON_STRAIGHT_S / 0.02))
    for _ in range(n):
        rig.tick()
        if not rig.finite():
            finite = False
            break
        p = rig.root_pos()
        path += float(np.hypot(*(p[:2] - prev[:2])))
        prev = p
        max_speed = max(max_speed, float(np.hypot(*rig.root_vel()[:2])))
        max_tilt = max(max_tilt, rig.tilt_deg())
        tipped = tipped or rig.tipped_now()
    straight_s = n * 0.02
    elec_j = m.cum_elec_j - e0
    wh_per_km = (elec_j / 3600.0) / (path / 1000.0) if path > 0.5 else None
    avg_speed = path / straight_s
    # Full-lock turn: a goal 6 m to the right makes the firmware steer (or skid) hard over.
    yaw = rig.yaw()
    p = rig.root_pos()
    tgt_zup = (float(p[0]) + APRON_TURN_OFFSET_M * math.sin(yaw), float(p[1]) - APRON_TURN_OFFSET_M * math.cos(yaw))
    _drive_to(rig, (tgt_zup[0], -tgt_zup[1]))
    m.failure_reason = None
    if not m.steer_joints:
        rig.pivot_side = -1.0  # the goal is to the right
        rig.mode = "pivot"
    yaws = [yaw]
    xy = [p[:2].copy()]
    for _ in range(int(round(APRON_TURN_S / 0.02))):
        rig.tick()
        if not rig.finite():
            finite = False
            break
        yaws.append(rig.yaw())
        xy.append(rig.root_pos()[:2].copy())
        max_tilt = max(max_tilt, rig.tilt_deg())
        tipped = tipped or rig.tipped_now()
        if (rig.mode != "pivot" and m.goal_reached) or abs(math.degrees(math.remainder(yaws[-1] - yaws[0], 2 * math.pi))) >= APRON_TURN_DONE_DEG:
            break
    rig.mode = "hold"
    dyaw = np.array([math.remainder(yaws[i + 1] - yaws[i], 2 * math.pi) for i in range(len(yaws) - 1)])
    ds = np.array([float(np.hypot(*(xy[i + 1] - xy[i]))) for i in range(len(xy) - 1)])
    total_turn = abs(float(np.sum(dyaw))) if len(dyaw) else 0.0
    radius = None
    if len(dyaw) and math.degrees(total_turn) >= TURN_MIN_DEG:
        rate = np.abs(dyaw)
        sel = rate >= 0.5 * float(np.max(rate))
        turned = float(np.sum(rate[sel]))
        if turned > 1e-6:
            radius = float(np.sum(ds[sel])) / turned
    return {
        "max_speed_mps": max_speed, "avg_speed_mps": avg_speed, "wh_per_km": wh_per_km,
        "straight_m": path, "turning_radius_m": radius, "turn_deg": math.degrees(total_turn),
        "tipped": tipped, "max_tilt_deg": max_tilt, "finite": finite,
        "steering": "ackermann" if rig.m.steer_joints else "skid",
    }


def _check_slopes(rig: _Rig, zones: dict[str, Any]) -> dict[str, Any]:
    r15 = _ramp_run(rig, _zone(zones, "slopes_handling", "ramp_15"), "ramp_15")
    r25 = _ramp_run(rig, _zone(zones, "slopes_handling", "ramp_25"), "ramp_25")
    ap = _apron_run(rig, _zone(zones, "slopes_handling", "turning_apron"))
    tipped = bool(r15["tipped"] or r25["tipped"] or ap["tipped"])
    finite = bool(r15["finite"] and r25["finite"] and ap["finite"])
    radius = ap["turning_radius_m"]
    wh = ap["wh_per_km"]
    failures = []
    if not finite:
        failures.append("slopes_handling: simulation blew up (non-finite state)")
    if not r15["passed"]:
        why = "tipped" if r15["tipped"] else ("slid back" if r15["slid_back"] else f"climbed only {r15['climb_m']:.2f} m < {RAMP_MIN_CLIMB_M} m")
        failures.append(f"slopes_handling: could not climb the 15 deg ramp ({why})")
    if tipped:
        failures.append("slopes_handling: tipped over")
    if ap["avg_speed_mps"] < APRON_MIN_AVG_SPEED_MPS:
        failures.append(f"slopes_handling: average speed {ap['avg_speed_mps']:.2f} m/s < {APRON_MIN_AVG_SPEED_MPS} m/s on the flat")
    if radius is None or not math.isfinite(radius) or radius >= TURN_MAX_RADIUS_M:
        rtxt = "no turn" if radius is None else f"{radius:.1f} m"
        failures.append(f"slopes_handling: could not complete the turn ({rtxt}, turned {ap['turn_deg']:.0f} deg)")
    if wh is None or not math.isfinite(wh) or wh <= 0.0:
        failures.append("slopes_handling: no measurable energy use per km")
    return {
        "passed": not failures,
        "ramp_15_climb_m": _r(r15["climb_m"]),
        "ramp_15_passed": bool(r15["passed"]),
        "ramp_25_climb_m": _r(r25["climb_m"]),
        "ramp_25_passed": bool(r25["passed"]),
        "max_ramp_tilt_deg": _r(max(r15["max_tilt_deg"], r25["max_tilt_deg"]), 2),
        "max_speed_mps": _r(ap["max_speed_mps"]),
        "avg_speed_mps": _r(ap["avg_speed_mps"]),
        "wh_per_km": _r(wh, 2) if wh is not None and math.isfinite(wh) else None,
        "turning_radius_m": _r(radius) if radius is not None else None,
        "turn_deg": _r(ap["turn_deg"], 1),
        "steering": ap["steering"],
        "tipped": tipped,
        "failures": failures,
    }


def _bank_surface_z(b: ProvingBubble, x: float, z_adf: float, ground: float) -> float:
    y_zup = -z_adf
    if b.terrain.sdf_owned_zup(x, y_zup):
        g = b._ray_ground(x, y_zup, ground + 4.0, 4.5)
        if g is not None:
            return float(g)
    return float(b.terrain.sample_surface_zup(x, y_zup))


def _dig_one(rig: _Rig, zone: dict[str, Any], label: str, table: list[dict[str, Any]],
             front: float, ride_h: float) -> dict[str, Any]:
    """Approach a bank face, physically breach the scoop into it (<= -0.03 m), curl, lift."""
    b, m = rig.b, rig.m
    terr = b.terrain
    face = float(zone["face_z"])
    x = float(zone["spawn"][0])
    sz = float(zone["spawn"][1])
    toward = 1.0 if face >= sz else -1.0
    ground = terr.sample_surface_zup(x, -sz)
    top = max(_bank_surface_z(b, x, face + toward * d, ground) for d in (0.4, 0.8, 1.2))
    bank_h = top - ground
    # Aim just under the bank crest so the tip physically breaches inside the bank face
    # while staying within the SDF downward raycast capture window (+0.5 m).
    tip_h = max(0.08, bank_h - 0.14)
    tip_rel_z = tip_h - ride_h
    at_height = [e for e in table if abs(e["tip"][2] - tip_rel_z) <= 0.14 and abs(e["tip"][1]) <= 0.6]
    cands = [(e["targets"], e["tip"]) for e in at_height if e["holds"]]
    # No pose the servos hold against gravity lifts the scoop that high (they sag instead).
    sag_only = not cands and not any(e["holds"] and e["tip"][2] >= tip_rel_z - 0.14 for e in table)
    best = max(cands, key=lambda c: c[1][0]) if cands else None
    reach = float(best[1][0]) if best else 0.0
    reach_ok = best is not None and reach >= front + 0.2
    res = {
        "bite_m3": 0.0,
        "carved_m3": 0.0,
        "min_clearance_m": 1.0,
        "breached": False,
        "max_tilt_deg": 0.0,
        "tipped": False,
        "reach_ok": bool(reach_ok),
        "reach_m": reach,
        "sag_only": sag_only,
        "bank_h_m": bank_h,
        "finite": True,
    }
    rig.place(zone["spawn"], zone["heading_deg"])
    rig.begin_stage(f"dig_bank.{label}")
    _pre_roll(rig)
    if not reach_ok:
        return res
    # Drive so the tip lands DIG_PENETRATION_M past the face; never past the zone target.
    root_goal = face + toward * DIG_PENETRATION_M - toward * reach
    tgt = zone.get("target")
    if tgt is not None:
        root_goal = min(root_goal, float(tgt[1])) if toward > 0 else max(root_goal, float(tgt[1]))
    if (root_goal - sz) * toward > 0.05:
        _drive_to(rig, (x, root_goal + toward * (ARRIVAL_TOL_M - 0.05)))
        for _ in range(int(round(DIG_APPROACH_MAX_S / 0.02))):
            rig.tick()
            if m.goal_reached or m.failure_reason is not None:
                break
            if (float(-rig.root_pos()[1]) - root_goal) * toward >= -0.02:
                break
    rig.mode = "dig"
    kg0 = m.payload_soil_kg
    carved0 = m.excavation.carved_volume_m3
    min_clearance = 1.0
    max_tilt, tipped = 0.0, False
    pose = list(best[0])
    curl = list(pose)
    # Curl: the last arm joint (the bucket) rolls back towards the opposite end of its travel.
    if rig.arm_slots:
        last = rig.arm_slots[-1]
        lim = m.spec.actuators[last].limits_si or (-1.2, 1.2)
        far = lim[0] if abs(pose[last] - lim[0]) > abs(pose[last] - lim[1]) else lim[1]
        curl[last] = pose[last] + 0.6 * (far - pose[last])
    for phase, targets, secs, dig in (("engage", pose, DIG_ENGAGE_S, True), ("curl", curl, DIG_CURL_S, True),
                                      ("raise", rig.stow, DIG_RAISE_S, False)):
        rig.arm_targets = list(targets)
        rig.dig_flag = dig
        for _ in range(int(round(secs / 0.02))):
            rig.tick()
            if not rig.finite():
                res["finite"] = False
                break
            if dig and m.spec.scoop is not None:
                min_clearance = min(min_clearance, float(m.excavation.scoop_clearance_m))
            max_tilt = max(max_tilt, rig.tilt_deg())
            tipped = tipped or rig.tipped_now()
    rig.dig_flag = False
    rig.mode = "hold"
    carved_m3 = max(0.0, m.excavation.carved_volume_m3 - carved0)
    bite_m3 = max(0.0, (m.payload_soil_kg - kg0) / SOIL_DENSITY_KG_M3)
    res.update({
        "bite_m3": bite_m3,
        "carved_m3": carved_m3,
        "min_clearance_m": min_clearance,
        "breached": bool(min_clearance <= -DIG_MIN_BREACH_M),
        "max_tilt_deg": max_tilt,
        "tipped": tipped,
    })
    return res


def _check_dig(rig: _Rig, zones: dict[str, Any], ride_h: float, table: list[dict[str, Any]]) -> dict[str, Any]:
    if not rig.digger:
        return {"applicable": False, "passed": True, "regolith_bite_m3": 0.0, "ice_bite_m3": 0.0,
                "max_tilt_deg": 0.0, "tipped": False, "reach_ok": True, "failures": []}
    front = _body_front_extent(rig)
    reg = _dig_one(rig, _zone(zones, "dig_bank", "regolith_bank"), "regolith_bank", table, front, ride_h)
    ice = _dig_one(rig, _zone(zones, "dig_bank", "ice_bank"), "ice_bank", table, front, ride_h)
    max_tilt = max(reg["max_tilt_deg"], ice["max_tilt_deg"])
    tipped = bool(reg["tipped"] or ice["tipped"])
    reach_ok = bool(reg["reach_ok"] and ice["reach_ok"])
    breached = bool(reg["breached"] and ice["breached"])
    failures = []
    if not table:
        failures.append("dig_bank: digging hardware but no position-controlled arm joint to move the scoop")
    if not reach_ok and (reg["sag_only"] or ice["sag_only"]):
        failures.append("dig_bank: the arm servos cannot hold the scoop up at the bank crest against gravity (they sag at full effort or past a joint stop)")
    elif not reach_ok:
        failures.append(f"dig_bank: scoop cannot reach the bank face past the chassis (reach {min(reg['reach_m'], ice['reach_m']):.2f} m, front {front:.2f} m)")
    if reach_ok and not reg["breached"]:
        failures.append(f"dig_bank: scoop did not breach regolith bank (min clearance {reg['min_clearance_m']:.3f} m > -{DIG_MIN_BREACH_M:.2f} m)")
    if reach_ok and not ice["breached"]:
        failures.append(f"dig_bank: scoop did not breach ice bank (min clearance {ice['min_clearance_m']:.3f} m > -{DIG_MIN_BREACH_M:.2f} m)")
    if reach_ok and (reg["bite_m3"] <= 0.0 or reg["carved_m3"] <= 0.0):
        failures.append("dig_bank: no honest carved bite taken from the regolith bank")
    if reach_ok and (ice["bite_m3"] <= 0.0 or ice["carved_m3"] <= 0.0):
        failures.append("dig_bank: no honest carved bite taken from the ice bank")
    if tipped or max_tilt >= DIG_MAX_TILT_DEG:
        failures.append(f"dig_bank: unstable while digging, tilt {max_tilt:.1f} deg")
    if not (reg["finite"] and ice["finite"]):
        failures.append("dig_bank: simulation blew up (non-finite state)")
    return {
        "applicable": True,
        "passed": not failures,
        "regolith_bite_m3": _r(reg["bite_m3"], 4),
        "ice_bite_m3": _r(ice["bite_m3"], 4),
        "regolith_min_clearance_m": _r(reg["min_clearance_m"], 4),
        "ice_min_clearance_m": _r(ice["min_clearance_m"], 4),
        "breached": breached,
        "max_tilt_deg": _r(max_tilt, 2),
        "tipped": tipped,
        "reach_ok": reach_ok,
        "reach_m": _r(min(reg["reach_m"], ice["reach_m"])),
        "failures": failures,
    }


def _find_drill_plunge_pose(rig: _Rig, ride_h: float) -> list[float]:
    """Find ancestor arm/mast position actuator targets that plunge a drill tip deepest below ground.

    Filters candidate actuators strictly to kinematic ancestors of each drill link, searches across
    all drills on the vehicle, and enforces a hard evaluation budget so multi-arm rigs cannot stall.
    """
    m, model = rig.m, rig.model
    if not rig.arm_slots or not m.spec.drills:
        return list(rig.stow)
    all_dofs = _arm_dofs(rig)
    if not all_dofs:
        return list(rig.stow)
    scratch = mujoco.MjData(model)
    root = m.root_body_id
    MAX_EVALS_PER_DRILL = 64

    best_score: tuple[int, float] = (2, math.inf)
    best_targets = list(rig.stow)

    def _eval_drill(drill: Any, drill_dofs: list[tuple[int, int, int, float, float, tuple[float, float]]], targets: list[float]) -> tuple[int, float]:
        scratch.qpos[:] = model.qpos0
        _q, _holds = _arm_equilibrium(rig, scratch, targets, drill_dofs)
        R0 = scratch.xmat[root].reshape(3, 3)
        p0 = scratch.xpos[root]
        Rd = scratch.xmat[drill.body_id].reshape(3, 3)
        tip_local = np.asarray(drill.tip_local_zup, dtype=np.float64)
        axis_local = np.asarray(drill.axis_local_zup, dtype=np.float64)
        tip_rel = R0.T @ (scratch.xpos[drill.body_id] + Rd @ tip_local - p0)
        axis_rel = R0.T @ (Rd @ axis_local)
        anorm = float(np.linalg.norm(axis_rel))
        down_z = float(axis_rel[2] / anorm) if anorm > 1e-9 else 0.0
        tip_h = float(tip_rel[2]) + ride_h
        return (0 if down_z <= -0.5 else 1, tip_h)

    for drill in m.spec.drills:
        if drill.body_id < 0:
            continue
        drill_dofs = [
            d for d in all_dofs
            if rig.b._is_ancestor(
                int(model.jnt_bodyid[model.actuator_trnid[m.spec.actuators[d[0]].index, 0]]),
                drill.body_id,
            )
        ]
        if not drill_dofs:
            continue

        slots = [d[0] for d in drill_dofs]
        if len(drill_dofs) <= 3:
            per = max(2, min(7, int(MAX_EVALS_PER_DRILL ** (1.0 / len(drill_dofs)))))
            axes = [np.linspace(lim[0], lim[1], per) for *_, lim in drill_dofs]
            evals = 0
            for combo in itertools.product(*axes):
                if evals >= MAX_EVALS_PER_DRILL:
                    break
                targets = list(rig.stow)
                for slot, v in zip(slots, combo):
                    targets[slot] = float(v)
                sc = _eval_drill(drill, drill_dofs, targets)
                evals += 1
                if sc < best_score:
                    best_score = sc
                    best_targets = targets
        else:
            # Coordinate sweep with a hard budget when a drill has >3 ancestor arm actuators
            cur_targets = list(rig.stow)
            cur_score = _eval_drill(drill, drill_dofs, cur_targets)
            evals = 1
            if cur_score < best_score:
                best_score = cur_score
                best_targets = list(cur_targets)
            samples = 5
            for _pass in range(2):
                for d in drill_dofs:
                    slot, lim = d[0], d[5]
                    best_v = cur_targets[slot]
                    for v in np.linspace(lim[0], lim[1], samples):
                        if evals >= MAX_EVALS_PER_DRILL:
                            break
                        cand = list(cur_targets)
                        cand[slot] = float(v)
                        sc = _eval_drill(drill, drill_dofs, cand)
                        evals += 1
                        if sc < cur_score:
                            cur_score = sc
                            best_v = float(v)
                            if sc < best_score:
                                best_score = sc
                                best_targets = cand
                    cur_targets[slot] = best_v
                    if evals >= MAX_EVALS_PER_DRILL:
                        break
                if evals >= MAX_EVALS_PER_DRILL:
                    break
    return best_targets


def _check_drill_bore(rig: _Rig, zone: dict[str, Any], ride_h: float) -> dict[str, Any]:
    """Verify cylindrical drill bore: actuated spin >= 15 rpm, breach <= -0.03 m, honest carving, H2 draw."""
    m = rig.m
    if not m.spec.drills:
        return {
            "applicable": False,
            "passed": False,
            "max_rpm": 0.0,
            "min_clearance_m": 1.0,
            "max_depth_m": 0.0,
            "carved_volume_m3": 0.0,
            "soil_kg": 0.0,
            "elec_wh": 0.0,
            "max_tilt_deg": 0.0,
            "tipped": False,
            "failures": ["drill_bore: no actuated drill component on design"],
        }

    rig.place(zone["spawn"], zone["heading_deg"])
    rig.begin_stage("drill_bore")
    _pre_roll(rig)

    plunge_targets = _find_drill_plunge_pose(rig, ride_h)
    rig.mode = "drill"
    # Keep dig_flag False so a mixed scoop+drill rig cannot satisfy drill_bore with its scoop
    rig.dig_flag = False
    for slot in rig.drill_slots:
        act = m.spec.actuators[slot]
        if act.mode == "effort":
            rig.drill_targets[slot] = 0.6 * float(act.max_effort)
        else:
            rig.drill_targets[slot] = 10.0  # ~95 rpm target (>> 15 rpm minimum)

    drill_carved0 = m.excavation.drill_carved_volume_m3
    drill_kg0 = m.excavation.drill_soil_kg
    drill_work0 = m.excavation.drill_work_j
    edits0 = len(rig.b._pending_voxel_edits)
    elec0 = m.cum_elec_j
    max_rpm = 0.0
    min_clearance = 1.0
    max_depth = 0.0
    max_tilt = 0.0
    tipped = False
    finite = True

    for secs, targets in ((DRILL_ENGAGE_S, plunge_targets), (DRILL_BORE_S, plunge_targets)):
        rig.arm_targets = list(targets)
        for _ in range(int(round(secs / 0.02))):
            rig.tick()
            if not rig.finite():
                finite = False
                break
            max_rpm = max(max_rpm, float(m.excavation.drill_rpm))
            max_depth = max(max_depth, float(m.excavation.drill_depth_m))
            for drill in m.spec.drills:
                if drill.body_id >= 0:
                    _base, _axis, tip = drill_world_frame_zup(rig.data, drill)
                    gz = ground_height_at_tip(rig.b, tip)
                    if gz is not None:
                        min_clearance = min(min_clearance, float(tip[2]) - gz)
            max_tilt = max(max_tilt, rig.tilt_deg())
            tipped = tipped or rig.tipped_now()
        if not finite:
            break

    rig.drill_targets.clear()
    rig.dig_flag = False
    rig.arm_targets = list(rig.stow)
    rig.mode = "hold"

    carved_m3 = max(0.0, m.excavation.drill_carved_volume_m3 - drill_carved0)
    soil_kg = max(0.0, m.excavation.drill_soil_kg - drill_kg0)
    drill_work_j = max(0.0, m.excavation.drill_work_j - drill_work0)
    has_cyl_edit = any(
        isinstance(e, dict) and isinstance(e.get("spec"), dict) and e["spec"].get("shape") == "cylinder"
        for e in rig.b._pending_voxel_edits[edits0:]
    )
    elec_j = max(0.0, m.cum_elec_j - elec0)
    failures = []
    if not finite:
        failures.append("drill_bore: simulation blew up (non-finite state)")
    if max_rpm < DRILL_MIN_RPM:
        failures.append(f"drill_bore: drill spin {max_rpm:.1f} rpm < {DRILL_MIN_RPM:.0f} rpm minimum")
    if min_clearance > -DIG_MIN_BREACH_M:
        failures.append(f"drill_bore: drill bit did not breach ground (min clearance {min_clearance:.3f} m > -{DIG_MIN_BREACH_M:.2f} m)")
    if carved_m3 <= 0.0 or soil_kg <= 0.0 or not has_cyl_edit:
        failures.append("drill_bore: no cylindrical borehole volume carved")
    if elec_j <= 0.0 or drill_work_j <= 0.0:
        failures.append("drill_bore: no measurable H2 electrical energy draw on drill actuator")
    if tipped or max_tilt >= DRILL_MAX_TILT_DEG:
        failures.append(f"drill_bore: unstable while drilling, tilt {max_tilt:.1f} deg")
    return {
        "applicable": True,
        "passed": not failures,
        "max_rpm": _r(max_rpm, 1),
        "min_clearance_m": _r(min_clearance, 4),
        "max_depth_m": _r(max_depth, 4),
        "carved_volume_m3": _r(carved_m3, 4),
        "soil_kg": _r(soil_kg, 3),
        "elec_wh": _r(elec_j / 3600.0, 4),
        "max_tilt_deg": _r(max_tilt, 2),
        "tipped": bool(tipped),
        "failures": failures,
    }


# ----------------------------------------------------------------------------------------------
# Entry point
# ----------------------------------------------------------------------------------------------

def run_proving(
    design: dict[str, Any],
    *,
    terrain_cfg: dict[str, Any] | None = None,
    link_physics: list[dict[str, Any]] | None = None,
    course_version: str = COURSE_VERSION,
    zones: dict[str, Any] | None = None,
    seed: int = 0,
    replay_hz: float = 10,
    center: Sequence[float] = (0.0, 0.0),
    bubble_id: str = "proving",
    battery_mj: float | None = None,
    stages: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Run the proving checks on one design and return the JSON result."""
    t_start = time.perf_counter()
    if not isinstance(design, dict):
        raise ValueError("design must be an object")
    zones = zones if isinstance(zones, dict) else {}
    tcfg = terrain_cfg if terrain_cfg else _fallback_cfg(int(seed))
    settle_zone = _zone(zones, "settle_pad")
    cfg: dict[str, Any] = {
        "id": "proving-vehicle",
        "design": design,
        "pos": [float(settle_zone["spawn"][0]), float(settle_zone["spawn"][1])],
        "heading": float(settle_zone["heading_deg"]),
        "control_mode": "stock_firmware",
    }
    if link_physics:
        cfg["links_physics"] = link_physics
    if battery_mj is not None:
        cfg["battery_mJ"] = float(battery_mj)
    bubble = ProvingBubble(
        bubble_id=bubble_id,
        site="proving_ground",
        machines_cfg=[cfg],
        center_adf=(float(center[0]), float(center[1])),
        terrain_cfg=tcfg,
        seed=int(seed),
    )
    build_ms = (time.perf_counter() - t_start) * 1000.0
    rig = _Rig(bubble, design, replay_hz)

    settle = _check_settle(rig, settle_zone)
    ride_h = float(settle.get("ride_height_m") or 0.0)
    table = _arm_pose_table(rig) if rig.digger and rig.arm_slots else []
    if table:
        _choose_stow(rig, table, ride_h)
    boulders = _check_boulders(rig, _zone(zones, "boulders_moguls"))
    slopes = _check_slopes(rig, zones)
    dig = _check_dig(rig, zones, ride_h, table)

    checks: dict[str, Any] = {
        "settle": settle,
        "boulders_moguls": boulders,
        "slopes_handling": slopes,
        "dig_bank": dig,
    }
    want_drill = rig.driller or (stages is not None and "drill_bore" in stages)
    if want_drill:
        checks["drill_bore"] = _check_drill_bore(rig, _zone(zones, "drill_bore"), ride_h)
    failures = [f for c in checks.values() for f in c.get("failures", [])]
    passed = all(bool(c.get("passed")) for c in checks.values())
    m = rig.m
    wall_ms = (time.perf_counter() - t_start) * 1000.0
    summary = {
        "name": str(design.get("name") or ""),
        "format": str(design.get("format") or "adf/0"),
        "mass_kg": _r(rig.mass_kg, 2),
        "wheels": rig.n_wheels,
        "steering": "ackermann" if m.steer_joints else "skid",
        "has_suspension": bool(rig.susp),
        "digger": bool(rig.digger),
        "sim_s": _r(bubble.sim_time_ms / 1000.0, 2),
        "build_ms": _r(build_ms, 1),
        "realtime_factor": _r((bubble.sim_time_ms / 1000.0) / max(1e-6, wall_ms / 1000.0), 1),
        "energy_wh": _r(m.cum_elec_j / 3600.0, 3),
        "wheel_contact_pct": boulders["wheel_contact_pct"],
        "max_speed_mps": slopes["max_speed_mps"],
        "wh_per_km": slopes["wh_per_km"],
        "turning_radius_m": slopes["turning_radius_m"],
        "ramp_15_climb_m": slopes["ramp_15_climb_m"],
        "ramp_25_climb_m": slopes["ramp_25_climb_m"],
        "checks_passed": [k for k, c in checks.items() if c.get("passed")],
        "model_hash": bubble.model_hash,
        "terrain_patch_hash": bubble.terrain_patch_hash,
        "mujoco_version": mujoco.__version__,
        "gravity_mps2": MARS_GRAVITY_MS2,
        "dt_s": bubble.dt_s,
        "terrain": "site_patch" if terrain_cfg else "fallback",
    }
    if want_drill:
        summary["driller"] = bool(rig.driller)
    return {
        "passed": bool(passed),
        "course_version": str(course_version),
        "wall_ms": _r(wall_ms, 1),
        "summary": summary,
        "checks": checks,
        "replay": {"hz": float(replay_hz), "link_ids": list(m.spec.link_ids), "frames": rig.frames},
        "failures": failures,
    }


def run_proving_request(msg: dict[str, Any]) -> dict[str, Any]:
    """A `proving_run` worker message -> run_proving result. Module level so a process pool can run it."""
    design = msg.get("design")
    if not isinstance(design, dict):
        raise ValueError("proving_run needs a design object")
    lp = msg.get("link_physics", msg.get("links_physics"))
    center = msg.get("center")
    zones = msg.get("zones")
    stages = msg.get("stages")
    return run_proving(
        design,
        terrain_cfg=msg.get("terrain") or None,
        link_physics=lp if isinstance(lp, list) else None,
        course_version=str(msg.get("course_version") or COURSE_VERSION),
        zones=zones if isinstance(zones, dict) else None,
        seed=int(msg.get("seed") or 0),
        replay_hz=float(msg.get("replay_hz") or 10),
        center=center if isinstance(center, (list, tuple)) and len(center) >= 2 else (0.0, 0.0),
        bubble_id=f"proving-{msg.get('req_id', 'run')}",
        stages=stages if isinstance(stages, (list, tuple)) else None,
    )


def warm() -> bool:
    """Pool warm-up: imports MuJoCo and builds the fallback course once in this process."""
    _fallback_cfg(0)
    return True


__all__ = ["COURSE_VERSION", "DEFAULT_ZONES", "ProvingBubble", "build_fallback_terrain_cfg", "run_proving", "run_proving_request"]
