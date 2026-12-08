"""Headless MuJoCo 4.1 persistent Mars physics bubble engine (250 Hz / 50 Hz control / 20 Hz pose & lidar)."""

from __future__ import annotations

import hashlib
import json
import math
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Sequence

import mujoco
import numpy as np

from control_program import ControlProgram, ControlProgramError, sanitize_actuate_command
from dampers import (
    hash_dampers,
    init_machine_dampers,
    restore_dampers,
    set_machine_dampers,
    snapshot_dampers,
)
from excavation import (
    ExcavationState,
    apply_soil_resistance,
    carve_box_honest,
    carve_cylinder_honest,
    ground_height_at_tip,
    scoop_tip_world_zup,
    step_machine_excavation,
    step_scoop_excavation,
    validate_box_spec,
    validate_cylinder_spec,
)
from lidar import FastLidar
from mjcf_builder import (
    ActuatorSpec,
    BubbleModelBundle,
    MachineModelSpec,
    TerrainPatch,
    _normalize_columns,
    build_bubble_model,
    build_terrain_patch,
)
from protocol import (
    ACTUATE_LIMITS,
    CONTROL_MODES,
    DAMPER_LIMITS,
    DEFAULT_MOTOR_EFFICIENCY,
    PHYSICS_DEFAULTS,
    REPLAY_ENVELOPE_VERSION,
    ControlFrame,
    actuator_effort_limit,
    decode_control_frame,
    detect_arch,
    encode_observation_frame,
    integrate_actuator_energy_j,
    telescoping_delta_mj,
    zup_quat_to_adf,
    zup_vec_to_adf,
)


# Stock firmware goal keeping and the physical failures it reports (server/world-program.js
# PHYSICAL_FAILURES). A program step ends when the bubble says the goal is reached or failed.
ARRIVAL_TOL_M = 0.6            # goal reached within this of the waypoint (the machine brakes there)
STOCK_MAX_SPEED_MPS = 1.8
PROGRESS_M = 0.15              # less than this ...
PROGRESS_TURN_RAD = 0.35       # ... and less turning than this over a window is no progress
STALL_WINDOW_MS = 4500.0
HIGH_CENTER_WINDOW_MS = 3500.0
TIP_COS = 0.35                 # body up axis this close to horizontal (about 70 degrees) is tipped
TIP_SUSTAIN_MS = 500.0         # ... for this long: a bounce is not a tip
STEER_NAME_HINTS = ("steer", "knuckle", "ackermann")
STICK_NAME_HINTS = ("stick", "dipper")
# What `target_dist_m` reads in an adf-ctrl/1 program while the machine has no target.
NO_TARGET_DIST_M = 1.0e6
FAILURE_STATUS = {"stalled": "stuck", "high_centered": "stuck", "tipped": "tipped", "browned_out": "browned_out"}

# Manual-drive keys accepted from JSON control (same allowlist as Node's sanitizeControlJson).
# `scoop_curl` is an alias of `scoop_pitch`; `dig` and `brake` are on/off (> 0.5 means on).
MANUAL_COMMAND_KEYS = ("throttle", "steer", "arm_pitch", "scoop_pitch", "scoop_curl", "dig", "brake")


def pace_deadline(deadline_s: float) -> None:
    """Sleep accurately until `deadline_s` (perf_counter seconds).

    On macOS (`sys.platform == 'darwin'`), uses hybrid sleep-then-spinwait
    (sleep until 8 ms before deadline, spin-wait the final 8 ms window) to
    eliminate the ~7.5 ms macOS SSH timer coalescing oversleep measured in
    Phase 0B benchmarks.
    """
    now = time.perf_counter()
    rem = deadline_s - now
    if rem <= 0.0:
        return
    if sys.platform == "darwin":
        spin_window = 0.008  # 8 ms spin window eliminates ~7.5 ms macOS oversleep
        if rem > spin_window:
            time.sleep(rem - spin_window)
        while time.perf_counter() < deadline_s:
            pass
    else:
        spin_window = 0.0004
        if rem > spin_window:
            time.sleep(rem - spin_window)
        while time.perf_counter() < deadline_s:
            pass


@dataclass
class MachineRuntimeState:
    spec: MachineModelSpec
    control_mode: str
    battery_mj: float
    cum_elec_j: float = 0.0
    cum_waste_heat_j: float = 0.0
    ckpt_start_elec_j: float = 0.0
    ckpt_start_waste_heat_j: float = 0.0
    status: str = "ok"
    payload_soil_kg: float = 0.0
    soil_adjust_kg: float = 0.0
    # Cached MuJoCo IDs
    root_body_id: int = -1
    root_qpos_adr: int = -1
    root_qvel_adr: int = -1
    link_body_ids: list[int] = field(default_factory=list)
    scoop_body_id: int = -1
    lidar_body_id: int = -1
    actuator_dof_adrs: list[int] = field(default_factory=list)
    actuator_qpos_adrs: list[int] = field(default_factory=list)
    actuator_gears: list[float] = field(default_factory=list)
    # Control state
    ext_ctrl: list[float] = field(default_factory=list)
    ext_deadline_sim_ms: float = -1.0
    ext_emergency_stop: bool = False
    ext_last_seq: int = 0
    manual_cmd: dict[str, float] = field(default_factory=dict)
    waypoint_adf: list[float] | None = None
    stock_dig: bool = False
    # Telemetry / sensors
    lidar_ranges: np.ndarray = field(default_factory=lambda: np.full(32, 30.0, dtype=np.float32))
    lidar_last_sim_ms: float = -1e9
    last_power_w: float = 0.0
    contact_flags: int = 0
    obs_seq: int = 0
    # Track C/D modular state
    dampers: dict[str, float] = field(default_factory=dict)
    excavation: ExcavationState = field(default_factory=ExcavationState)
    # Goal telemetry for the current waypoint (a program step's leg)
    goal_reached: bool = False
    failure_reason: str | None = None
    failure_detail: dict[str, Any] = field(default_factory=dict)
    progress_anchor: list[float] | None = None  # [x_zup, y_zup, yaw, sim_ms] of the last real progress
    tilt_since_ms: float = -1.0
    wheel_ground_contacts: int = 0
    chassis_ground_contact: bool = False
    # Drive geometry from the model (not state): per wheel (slot, lateral_m, radius_m, forward_sign, gear),
    # per steering joint (slot, x_m, sign); the wheel bodies, for ground contact.
    wheel_drives: list[tuple[int, float, float, float, float]] = field(default_factory=list)
    steer_joints: list[tuple[int, float, float]] = field(default_factory=list)
    wheel_body_ids: list[int] = field(default_factory=list)
    # Steering geometry: x of the axle the machine turns about, wheelbase to the steered wheels,
    # and the largest steering angle every steering joint can reach.
    steer_ref_x: float = 0.0
    steer_base_m: float = 1.0
    steer_max_rad: float = 0.6
    # Code control (Track E): timed `actuate` command, `adf-ctrl/1` program and its last outputs.
    # Damper metadata (`damper_meta`) is derived from `spec.dampers` (Track C).
    battery_capacity_mj: float = 0.0
    damper_meta: dict[str, dict[str, Any]] = field(default_factory=dict)
    drill_joints: list[str] = field(default_factory=list)
    actuate: dict[str, Any] | None = None
    program: ControlProgram | None = None
    program_cmd: dict[str, Any] = field(default_factory=dict)

    @property
    def last_dig_sim_ms(self) -> float:
        return self.excavation.last_dig_sim_ms

    @last_dig_sim_ms.setter
    def last_dig_sim_ms(self, value: float) -> None:
        self.excavation.last_dig_sim_ms = float(value)


def build_terrain_patch_from_cfg(tcfg: dict[str, Any], center_adf: Sequence[float]) -> TerrainPatch:
    """Terrain patch from a `bubble_open.terrain` cfg (server/physics-bridge.js terrainPatchToWorkerCfg).

    Keys: kind, size_m, grid, step_m, heights (rows in Z-up row order), voxels / voxel_boxes
    (legacy boxes), rocks, sdf_meshes, sdf_masked_columns (ADF Y-up site metres), chunk_world_m.
    """
    heights = tcfg.get("heights")
    size_m = tcfg.get("size_m")
    if size_m is None:
        step = tcfg.get("step_m")
        if step is not None and heights is not None and len(heights) >= 2:
            # Only the lattice step was given: the patch spans (n - 1) steps.
            size_m = float(step) * (len(heights[0]) - 1)
        else:
            size_m = 64.0
    voxels = tcfg.get("voxels") or tcfg.get("voxel_boxes") or ()
    return build_terrain_patch(
        center_adf=center_adf,
        size_m=float(size_m),
        grid=int(tcfg.get("grid", 65)),
        heights=heights,
        terrain_kind=str(tcfg.get("kind", "flat")),
        voxels=voxels,
        rocks=tcfg.get("rocks") or (),
        sdf_meshes=tcfg.get("sdf_meshes") or (),
        sdf_masked_columns=tcfg.get("sdf_masked_columns") or (),
        chunk_world_m=float(tcfg.get("chunk_world_m") or 4.0),
    )


def _wrap_angle(a: float) -> float:
    return (a + math.pi) % (2.0 * math.pi) - math.pi


def _yaw_from_zup_quat(q: Sequence[float]) -> float:
    w, x, y, z = float(q[0]), float(q[1]), float(q[2]), float(q[3])
    return math.atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (y * y + z * z))


def _tilt_cos_from_zup_quat(q: Sequence[float]) -> float:
    w, x, y, z = float(q[0]), float(q[1]), float(q[2]), float(q[3])
    # Z component of body +Z axis in world Z-up frame
    return 1.0 - 2.0 * (x * x + y * y)


def _plain(x: Any) -> Any:
    """A JSON-safe deep copy (dicts, lists, numbers, bools, strings)."""
    if isinstance(x, dict):
        return {str(k): _plain(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [_plain(v) for v in x]
    return x


def _canon(x: Any) -> Any:
    """Numbers as floats, so a snapshot that went through JSON (where 1.0 may come back as 1)
    hashes the same."""
    if isinstance(x, bool) or x is None or isinstance(x, str):
        return x
    if isinstance(x, (int, float)):
        return float(x) + 0.0  # -0.0 comes back from JSON as 0
    if isinstance(x, dict):
        return {str(k): _canon(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [_canon(v) for v in x]
    return str(x)


class PhysicsBubble:
    """Persistent, arch-pinned MuJoCo 4.1 physics bubble."""

    def __init__(
        self,
        bubble_id: str,
        site: str,
        machines_cfg: Sequence[dict[str, Any]],
        *,
        center_adf: Sequence[float] = (0.0, 0.0),
        terrain_cfg: dict[str, Any] | None = None,
        t_start_ms: int = 0,
        seed: int = 0,
        arch: str | None = None,
        dt_s: float = PHYSICS_DEFAULTS["dt_s"],
        integrator: str = PHYSICS_DEFAULTS["integrator"],
        motor_efficiency: float = DEFAULT_MOTOR_EFFICIENCY,
        parked: Sequence[dict[str, Any]] | None = None,
    ) -> None:
        self.bubble_id = str(bubble_id)
        self.site = str(site)
        self.arch = arch or detect_arch()
        self.seed = int(seed)
        self.dt_s = float(dt_s)
        self.integrator = str(integrator)
        self.motor_efficiency = float(motor_efficiency)
        self.substeps_per_tick = PHYSICS_DEFAULTS["substeps_per_tick"]  # 5 -> 50 Hz ticks at 250 Hz physics

        tcfg = terrain_cfg or {}
        self.terrain: TerrainPatch = build_terrain_patch_from_cfg(tcfg, center_adf)
        self.bundle: BubbleModelBundle = build_bubble_model(
            machines_cfg,
            self.terrain,
            dt_s=self.dt_s,
            integrator=self.integrator,
            parked=parked,
        )
        self.model = self.bundle.model
        self.data = self.bundle.data
        self.model_hash = self.bundle.model_hash
        self.terrain_patch_hash = self.bundle.terrain_patch_hash
        self.lidar = FastLidar(num_rays=PHYSICS_DEFAULTS["lidar_rays"])

        # Preserve initialization config for deterministic replay
        self._init_machines_cfg = [dict(c) for c in machines_cfg]
        self._init_center_adf = (float(center_adf[0]), float(center_adf[1]))
        self._init_terrain_cfg = dict(tcfg)
        self._init_parked = [dict(p) for p in (parked or []) if isinstance(p, dict)]
        self.parked_ids = list(self.bundle.parked_ids)

        # World-time & tick tracking
        self.t_world_ms = int(t_start_ms)
        self.ckpt_t_start_ms = int(t_start_ms)
        self.tick = 0
        self.ckpt_tick_start = 0
        self.substep_count = 0
        self.sim_time_ms = 0.0

        # Build per-machine runtime states
        self.machines: list[MachineRuntimeState] = []
        self.machines_by_id: dict[str, MachineRuntimeState] = {}
        for spec, cfg in zip(self.bundle.machines, machines_cfg):
            mode = spec.initial_control_mode
            if mode not in CONTROL_MODES:
                mode = "stock_firmware"
            m = MachineRuntimeState(
                spec=spec,
                control_mode=mode,
                battery_mj=max(0.0, float(spec.initial_battery_mj)),
                ext_ctrl=[0.0] * len(spec.actuators),
                waypoint_adf=list(cfg["waypoint"]) if cfg.get("waypoint") else None,
                stock_dig=bool(cfg.get("dig", False)),
            )
            m.root_body_id = int(mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_BODY, spec.root_body_name))
            rj_id = int(mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_JOINT, spec.root_joint_name))
            m.root_qpos_adr = int(self.model.jnt_qposadr[rj_id])
            m.root_qvel_adr = int(self.model.jnt_dofadr[rj_id])
            m.link_body_ids = [
                int(mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_BODY, bname))
                for bname in spec.link_body_names
            ]
            if spec.scoop_body_name:
                m.scoop_body_id = int(
                    mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_BODY, spec.scoop_body_name)
                )
            if spec.lidar_body_name:
                m.lidar_body_id = int(
                    mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_BODY, spec.lidar_body_name)
                )
            else:
                m.lidar_body_id = m.root_body_id

            for act in spec.actuators:
                jid = int(self.model.actuator_trnid[act.index, 0])
                m.actuator_dof_adrs.append(int(self.model.jnt_dofadr[jid]))
                m.actuator_qpos_adrs.append(int(self.model.jnt_qposadr[jid]))
                m.actuator_gears.append(float(self.model.actuator_gear[act.index, 0]))

            m.dampers = init_machine_dampers(spec)
            raw_committed = cfg.get("committed_soil_kg", 0.0)
            if isinstance(raw_committed, (int, float)) and not isinstance(raw_committed, bool) and math.isfinite(float(raw_committed)):
                m.excavation.committed_soil_kg = max(0.0, float(raw_committed))
            self.machines.append(m)
            self.machines_by_id[spec.machine_id] = m

        self._derive_drive_geometry()
        for m, cfg in zip(self.machines, machines_cfg):
            self._init_machine_control(m, cfg)

        # Perform initial lidar sweep at t=0 BEFORE capturing Window-0 snapshot/hash
        # so replay starts with identical lidar ranges and scan cadence.
        self._refresh_lidar(force=True)

        self._pending_voxel_edits: list[dict[str, Any]] = []
        self._window_control_log: list[dict[str, Any]] = []
        self.ckpt_initial_state_hash: str = self.compute_state_hash()
        self._ckpt_initial_snapshot: dict[str, Any] = self.capture_snapshot()

    @property
    def control_log(self) -> list[dict[str, Any]]:
        """Alias for current checkpoint window control log."""
        return self._window_control_log

    # ------------------------------------------------------------------
    # State hashing & snapshots (Arch-pinned deterministic replay)
    # ------------------------------------------------------------------

    def compute_state_hash(self) -> str:
        """SHA-256 over qpos, qvel, act, energy accumulators, soil payload, dampers, and excavation state."""
        h = hashlib.sha256()
        h.update(np.ascontiguousarray(self.data.qpos, dtype="<f8").tobytes())
        h.update(np.ascontiguousarray(self.data.qvel, dtype="<f8").tobytes())
        h.update(np.ascontiguousarray(self.data.act, dtype="<f8").tobytes())
        accum = np.empty((len(self.machines), 4), dtype="<f8")
        for i, m in enumerate(self.machines):
            accum[i, 0] = m.cum_elec_j
            accum[i, 1] = m.cum_waste_heat_j
            accum[i, 2] = m.battery_mj
            accum[i, 3] = m.payload_soil_kg
        h.update(accum.tobytes())
        for m in self.machines:
            hash_dampers(h, m.dampers)
            m.excavation.hash_into(h)
        control = self._control_state_bytes()
        if control:
            h.update(control)
        return f"sha256:{h.hexdigest()}"

    def capture_snapshot(self) -> dict[str, Any]:
        """Capture exact deterministic state for checkpoint replay verification."""
        return {
            "qpos": self.data.qpos.astype(np.float64).tolist(),
            "qvel": self.data.qvel.astype(np.float64).tolist(),
            "act": self.data.act.astype(np.float64).tolist(),
            # The Newton solver starts from last step's accelerations: without them a window
            # replayed (or a bubble reopened) mid-motion drifts from the original run.
            "qacc_warmstart": self.data.qacc_warmstart.astype(np.float64).tolist(),
            "time": float(self.data.time),
            "sim_time_ms": float(self.sim_time_ms),
            "t_world_ms": int(self.t_world_ms),
            "tick": int(self.tick),
            "substep_count": int(self.substep_count),
            "heights_m": self.terrain.heights_m.astype(np.float64).tolist(),
            # Which columns were pushed under SDF meshes when these heights were taken.
            "sdf_owned_columns": [list(c) for c in self.terrain.sdf_owned_columns],
            # Ground already bitten in those columns this session: [row, col, height] (sparse).
            "sdf_dug": self._dug_entries(),
            "machines": [
                {
                    "id": m.spec.machine_id,
                    "control_mode": m.control_mode,
                    "battery_mJ": float(m.battery_mj),
                    "cum_elec_J": float(m.cum_elec_j),
                    "cum_waste_heat_J": float(m.cum_waste_heat_j),
                    "payload_soil_kg": float(m.payload_soil_kg),
                    "soil_adjust_kg": float(m.soil_adjust_kg),
                    "status": m.status,
                    "waypoint_adf": list(m.waypoint_adf) if m.waypoint_adf is not None else None,
                    "stock_dig": bool(m.stock_dig),
                    "ext_ctrl": list(m.ext_ctrl),
                    "ext_deadline_sim_ms": float(m.ext_deadline_sim_ms),
                    "ext_emergency_stop": bool(m.ext_emergency_stop),
                    "manual_cmd": dict(m.manual_cmd),
                    "last_power_w": float(m.last_power_w),
                    "goal_reached": bool(m.goal_reached),
                    "failure_reason": m.failure_reason,
                    "failure_detail": dict(m.failure_detail),
                    "progress_anchor": list(m.progress_anchor) if m.progress_anchor is not None else None,
                    "tilt_since_ms": float(m.tilt_since_ms),
                    "dampers": snapshot_dampers(m.dampers),
                    "excavation": m.excavation.to_dict(),
                    **self._control_snapshot(m),
                    "sensors": self._sensor_snapshot(m),
                }
                for m in self.machines
            ],
        }

    get_snapshot = capture_snapshot

    def restore_snapshot(self, snap: dict[str, Any]) -> None:
        """Restore exact deterministic state from a captured snapshot."""
        self.data.qpos[:] = np.asarray(snap["qpos"], dtype=np.float64)
        self.data.qvel[:] = np.asarray(snap["qvel"], dtype=np.float64)
        if len(snap.get("act", [])) == len(self.data.act):
            self.data.act[:] = np.asarray(snap["act"], dtype=np.float64)
        self.data.xfrc_applied[:] = 0.0
        self.data.time = float(snap.get("time", 0.0))
        self.sim_time_ms = float(snap.get("sim_time_ms", 0.0))
        self.t_world_ms = int(snap.get("t_world_ms", self.t_world_ms))
        self.tick = int(snap.get("tick", 0))
        self.substep_count = int(snap.get("substep_count", 0))
        if "heights_m" in snap:
            self._restore_heights(snap)
        self._restore_dug(snap.get("sdf_dug") or [])
        # Heights and bitten ground came back with the snapshot: report the terrain as it is now
        # (bubble_opened and every later receipt carry this hash).
        self.terrain_patch_hash = self.terrain.compute_hash()
        for m, ms in zip(self.machines, snap["machines"]):
            m.control_mode = ms["control_mode"]
            m.battery_mj = float(ms["battery_mJ"])
            m.cum_elec_j = float(ms["cum_elec_J"])
            m.cum_waste_heat_j = float(ms["cum_waste_heat_J"])
            m.ckpt_start_elec_j = m.cum_elec_j
            m.ckpt_start_waste_heat_j = m.cum_waste_heat_j
            m.payload_soil_kg = float(ms.get("payload_soil_kg", 0.0))
            m.soil_adjust_kg = float(ms.get("soil_adjust_kg", 0.0))
            m.status = ms.get("status", "ok")
            m.waypoint_adf = list(ms["waypoint_adf"]) if ms.get("waypoint_adf") is not None else None
            m.stock_dig = bool(ms.get("stock_dig", False))
            m.ext_ctrl = list(ms.get("ext_ctrl", [0.0] * len(m.spec.actuators)))
            m.ext_deadline_sim_ms = float(ms.get("ext_deadline_sim_ms", -1.0))
            m.ext_emergency_stop = bool(ms.get("ext_emergency_stop", False))
            m.manual_cmd = dict(ms.get("manual_cmd", {}))
            # Feeds the low-battery effort scale, so replays must start from the same value.
            m.last_power_w = float(ms.get("last_power_w", 0.0))
            m.goal_reached = bool(ms.get("goal_reached", False))
            fr = ms.get("failure_reason")
            m.failure_reason = fr if fr in FAILURE_STATUS else None
            m.failure_detail = dict(ms.get("failure_detail") or {})
            pa = ms.get("progress_anchor")
            m.progress_anchor = [float(v) for v in pa] if isinstance(pa, (list, tuple)) and len(pa) == 4 else None
            m.tilt_since_ms = float(ms.get("tilt_since_ms", -1.0))
            restore_dampers(self.model, m.spec, m.dampers, ms.get("dampers"))
            m.excavation.from_dict(ms.get("excavation"))
            self._restore_control(m, ms)
            self._restore_sensors(m, ms.get("sensors"), has_excavation=("excavation" in ms))
        mujoco.mj_forward(self.model, self.data)
        if len(snap.get("qacc_warmstart", [])) == len(self.data.qacc_warmstart):
            self.data.qacc_warmstart[:] = np.asarray(snap["qacc_warmstart"], dtype=np.float64)
        self.ckpt_tick_start = self.tick
        self.ckpt_t_start_ms = self.t_world_ms
        self.ckpt_initial_state_hash = self.compute_state_hash()
        self._ckpt_initial_snapshot = self.capture_snapshot()
        self._window_control_log.clear()
        self._pending_voxel_edits.clear()

    def _restore_heights(self, snap: dict[str, Any]) -> None:
        """Put a snapshot's heights back, keeping the pushed-down SDF columns consistent.

        The bubble may be reopened on a newer patch than the snapshot was taken on. Samples the
        snapshot had pushed under meshes, or that this patch pushes under meshes, take this
        patch's value: an old push-down with no mesh above it would be a hole, and a newly
        owned column must not get its heightfield back. A snapshot of another grid size (a
        bubble hibernated before the 0.25 m patches) is not applied: this patch's heights
        already carry the edits.
        """
        snap_h = np.asarray(snap["heights_m"], dtype=np.float64)
        cur = self.terrain.heights_m
        if snap_h.shape != cur.shape or not np.all(np.isfinite(snap_h)):
            return
        raw_cols = snap.get("sdf_owned_columns")
        old_cols = _normalize_columns(raw_cols if isinstance(raw_cols, (list, tuple)) else [])
        if old_cols or self.terrain.sdf_owned_columns:
            old_mask, _ = self.terrain.owned_sample_mask({c: 0.0 for c in old_cols})
            keep = old_mask
            if self.terrain.sdf_mask is not None:
                keep = keep | self.terrain.sdf_mask
            snap_h = np.where(keep, cur, snap_h)
        cur[:] = snap_h
        self.model.hfield_data[:] = self.terrain.normalized_hfield_data()

    def _dug_entries(self) -> list[list[float]]:
        dug = self.terrain.sdf_dug_m
        if dug is None:
            return []
        rows, cols = np.nonzero(np.isfinite(dug))
        return [[int(r), int(c), float(dug[r, c])] for r, c in zip(rows.tolist(), cols.tolist())]

    def _restore_dug(self, entries: Sequence[Any]) -> None:
        """Bitten ground from a snapshot, kept only where this patch still hands samples to meshes."""
        dug = self.terrain.sdf_dug_m
        if dug is None:
            return
        dug[:] = np.nan
        mask = self.terrain.sdf_mask
        for e in entries:
            try:
                r, c, v = int(e[0]), int(e[1]), float(e[2])
            except (TypeError, ValueError, IndexError):
                continue
            if 0 <= r < dug.shape[0] and 0 <= c < dug.shape[1] and math.isfinite(v) and mask is not None and mask[r, c]:
                dug[r, c] = v

    # ------------------------------------------------------------------
    # Control inputs & server updates
    # ------------------------------------------------------------------

    def set_control_mode(self, machine_id: str, mode: str, *, _record: bool = True) -> None:
        if mode not in CONTROL_MODES:
            raise ValueError(f"Unsupported control mode {mode!r}")
        m = self.machines_by_id.get(machine_id)
        if m is None:
            raise KeyError(f"Unknown machine {machine_id!r} in bubble {self.bubble_id}")
        if mode == "program" and not (m.program is not None and m.program.active):
            raise ValueError("no active control program: upload one with machine_control_program")
        self._control_mode_changed(m, mode)
        m.control_mode = mode
        if mode == "external_ws":
            # Require a fresh packet within deadman window before moving
            m.ext_emergency_stop = False
            m.ext_deadline_sim_ms = -1.0
        if _record:
            self._window_control_log.append(
                {"tick": self.tick, "op": "mode", "machine_id": machine_id, "mode": mode}
            )

    def set_waypoint(self, machine_id: str, target_adf: Sequence[float] | None, *, dig: bool | None = None, _record: bool = True) -> None:
        m = self.machines_by_id[machine_id]
        m.waypoint_adf = [float(target_adf[0]), float(target_adf[1])] if target_adf is not None else None
        if dig is not None:
            m.stock_dig = bool(dig)
        # A new goal (or none) starts its own account of progress and failure.
        m.goal_reached = False
        m.failure_reason = None
        m.failure_detail = {}
        m.progress_anchor = None
        m.tilt_since_ms = -1.0
        if _record:
            self._window_control_log.append(
                {"tick": self.tick, "op": "waypoint", "machine_id": machine_id, "target_adf": m.waypoint_adf, "dig": m.stock_dig}
            )

    def set_manual_command(self, machine_id: str, cmd: dict[str, Any], *, _record: bool = True) -> None:
        m = self.machines_by_id[machine_id]
        clean: dict[str, float] = {}
        for k in MANUAL_COMMAND_KEYS:
            v = cmd.get(k)
            if isinstance(v, bool):
                v = 1.0 if v else 0.0
            if isinstance(v, (int, float)) and math.isfinite(float(v)):
                clean[k] = float(v)
        if "scoop_curl" in clean:
            clean.setdefault("scoop_pitch", clean["scoop_curl"])
            del clean["scoop_curl"]
        m.manual_cmd = clean
        # A live driver's command takes over from a timed actuation.
        if m.actuate is not None and m.actuate.get("active"):
            m.actuate["active"] = False
        if _record:
            self._window_control_log.append(
                {"tick": self.tick, "op": "manual", "machine_id": machine_id, "cmd": dict(m.manual_cmd)}
            )

    def apply_control_frame_bytes(self, frame_bytes: bytes, *, machine_id: str | None = None, _record: bool = True) -> ControlFrame:
        frame = decode_control_frame(frame_bytes)
        self.apply_control_frame(frame, machine_id=machine_id, _record=_record)
        return frame

    def apply_control_frame(self, frame: ControlFrame, *, machine_id: str | None = None, _record: bool = True) -> None:
        if machine_id is not None:
            m = self.machines_by_id.get(machine_id)
        elif 0 <= frame.robot_slot < len(self.machines):
            m = self.machines[frame.robot_slot]
        else:
            m = None
        if m is None:
            raise KeyError(f"Unknown machine target (id={machine_id}, slot={frame.robot_slot})")

        n_act = len(m.spec.actuators)
        ctrl = [0.0] * n_act
        for i in range(min(n_act, frame.actuator_count)):
            ctrl[i] = float(frame.ctrl[i])
        m.ext_ctrl = ctrl
        m.ext_last_seq = frame.seq
        m.ext_emergency_stop = frame.emergency_stop
        # Enforce effective TTL = min(ttl_ms, 100 ms)
        eff_ttl = min(int(frame.ttl_ms), PHYSICS_DEFAULTS["deadman_ms"])
        m.ext_deadline_sim_ms = self.sim_time_ms + float(eff_ttl)
        if _record:
            self._window_control_log.append(
                {
                    "tick": self.tick,
                    "op": "ctrl",
                    "machine_id": m.spec.machine_id,
                    "seq": frame.seq,
                    "ttl_ms": eff_ttl,
                    "emergency_stop": frame.emergency_stop,
                    "ctrl": ctrl,
                }
            )

    def apply_machine_update(self, msg: dict[str, Any], *, _record: bool = True) -> None:
        """Handle `bubble_machine_update` (e.g., server-authoritative battery recharge)."""
        mid = msg.get("machine_id") or msg.get("id")
        if mid not in self.machines_by_id:
            return
        m = self.machines_by_id[mid]
        if "battery_mJ" in msg and msg["battery_mJ"] is not None:
            m.battery_mj = max(0.0, float(msg["battery_mJ"]))
            if m.battery_mj > 0.0 and m.status == "browned_out":
                m.status = "ok"
        if "soil_adjust_target_kg" in msg and msg["soil_adjust_target_kg"] is not None:
            target = float(msg["soil_adjust_target_kg"])
            if math.isfinite(target) and target < float(m.soil_adjust_kg) - 1e-9:
                delta = round(target - float(m.soil_adjust_kg), 4)
                m.payload_soil_kg = round(max(0.0, float(m.payload_soil_kg) + delta), 4)
                m.soil_adjust_kg = round(target, 4)
        elif "payload_soil_delta_kg" in msg and msg["payload_soil_delta_kg"] is not None:
            delta = float(msg["payload_soil_delta_kg"])
            if math.isfinite(delta):
                m.payload_soil_kg = round(max(0.0, float(m.payload_soil_kg) + delta), 4)
                m.soil_adjust_kg = round(float(m.soil_adjust_kg) + delta, 4)
        if "control_mode" in msg and msg["control_mode"] in CONTROL_MODES:
            if msg["control_mode"] != "program" or (m.program is not None and m.program.active):
                self._control_mode_changed(m, msg["control_mode"])
                m.control_mode = msg["control_mode"]
        if _record:
            ev: dict[str, Any] = {
                "tick": self.tick,
                "op": "machine_update",
                "machine_id": mid,
                "battery_mJ": m.battery_mj,
                "control_mode": m.control_mode,
            }
            if "soil_adjust_target_kg" in msg and msg["soil_adjust_target_kg"] is not None:
                target = float(msg["soil_adjust_target_kg"])
                if math.isfinite(target):
                    ev["soil_adjust_target_kg"] = target
            elif "payload_soil_delta_kg" in msg and msg["payload_soil_delta_kg"] is not None:
                delta = float(msg["payload_soil_delta_kg"])
                if math.isfinite(delta):
                    ev["payload_soil_delta_kg"] = delta
            self._window_control_log.append(ev)

    def set_damping(
        self,
        machine_id: str,
        dampers: dict[str, float],
        *,
        _record: bool = True,
    ) -> dict[str, float]:
        """The single canonical write path for runtime damper tuning on `model.dof_damping` / `model.tendon_damping`."""
        m = self.machines_by_id.get(machine_id)
        if m is None:
            raise KeyError(f"Unknown machine {machine_id!r} in bubble {self.bubble_id}")
        if not isinstance(dampers, dict) or not dampers:
            raise ValueError("dampers: non-empty object mapping damper_id -> damping required")
        if len(dampers) > ACTUATE_LIMITS["max_dampers_per_call"]:
            raise ValueError(f"dampers: max {ACTUATE_LIMITS['max_dampers_per_call']} entries")
        clean: dict[str, float] = {}
        for did, v in dampers.items():
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(float(v)) or float(v) < 0.0:
                raise ValueError(f"dampers.{did}: finite number >= 0 required")
            clean[str(did)] = float(v)
        applied = set_machine_dampers(self.model, m.spec, m.dampers, clean)
        if _record:
            self._window_control_log.append(
                {
                    "tick": self.tick,
                    "op": "set_damping",
                    "machine_id": machine_id,
                    "dampers": dict(applied),
                }
            )
        return dict(applied)

    def apply_voxel_edit(self, edit: dict[str, Any], *, _record: bool = True) -> bool:
        """Apply incoming server->worker `bubble_voxel_edit` to live terrain heightfield & SDF dug tracker."""
        op = edit.get("op")
        spec = edit.get("spec")
        if not isinstance(spec, dict):
            return False
        changed = False
        if spec.get("shape") == "cylinder" and op == "dig":
            cyl = validate_cylinder_spec(spec)
            if cyl is None:
                return False
            _, changed, _ = carve_cylinder_honest(self, *cyl)
        else:
            box = validate_box_spec(spec)
            if box is None:
                return False
            bmin, bmax = box
            if op == "dig":
                _, changed, _ = carve_box_honest(self, bmin, bmax)
            elif op == "place":
                changed = self.terrain.place_box_adf(bmin, bmax)
                if changed:
                    self.model.hfield_data[:] = self.terrain.normalized_hfield_data()
                    self.terrain_patch_hash = self.terrain.compute_hash()
            else:
                return False
        if _record:
            self._window_control_log.append({"tick": self.tick, "op": "voxel_edit", "edit": edit})
        return changed

    # ------------------------------------------------------------------
    # Controllers (all driving the EXACT same MuJoCo actuators)
    # ------------------------------------------------------------------

    def _compute_brake_hold_targets(self, m: MachineRuntimeState) -> list[float]:
        targets: list[float] = []
        for idx, act in enumerate(m.spec.actuators):
            if act.mode == "velocity":
                targets.append(0.0)
            elif act.mode == "position":
                q_cur = float(self.data.qpos[m.actuator_qpos_adrs[idx]])
                targets.append(q_cur)
            else:
                targets.append(0.0)
        return targets

    def _derive_drive_geometry(self) -> None:
        """Which actuators drive wheels and which steer, read from the model in its built pose.

        A wheel is a velocity actuator on a hinge whose axis lies across the body (or one the
        builder named wheel_l / wheel_r); its lateral offset, radius and which way of turning
        rolls it forward come from where the model puts it. A steering joint is a position
        actuator on a hinge whose axis is near vertical and that carries a wheel (or is named
        steer / knuckle / ackermann). Uses a scratch MjData, so the bubble's state is untouched.
        """
        scratch = mujoco.MjData(self.model)
        mujoco.mj_kinematics(self.model, scratch)
        hinge = int(mujoco.mjtJoint.mjJNT_HINGE)
        for m in self.machines:
            root = m.root_body_id
            r_root = scratch.xmat[root].reshape(3, 3)
            p_root = scratch.xpos[root]
            wheels: list[tuple[int, float, float, float, float]] = []
            wheel_bodies: list[int] = []
            candidates_steer: list[tuple[int, int, float, float, str]] = []
            for idx, act in enumerate(m.spec.actuators):
                if act.role == "drill":
                    continue
                jid = int(self.model.actuator_trnid[act.index, 0])
                if int(self.model.jnt_type[jid]) != hinge:
                    continue
                body = int(self.model.jnt_bodyid[jid])
                axis = r_root.T @ np.asarray(scratch.xaxis[jid], dtype=np.float64)
                rel = r_root.T @ (np.asarray(scratch.xpos[body], dtype=np.float64) - p_root)
                name = act.joint_name.lower()
                named_wheel = act.role in ("wheel_l", "wheel_r")
                if act.mode == "velocity" and (named_wheel or abs(float(axis[1])) > 0.7):
                    # Turning about +Y (left) rolls the wheel towards +X: forward is the sign of axis Y.
                    sign = 1.0 if float(axis[1]) >= -1e-6 else -1.0
                    if abs(float(axis[1])) < 0.3:
                        sign = 1.0
                    radius = self._wheel_radius(body, m.spec.wheel_radius_m)
                    lateral = float(rel[1])
                    if abs(lateral) < 1e-3 and named_wheel:
                        lateral = (0.5 if act.role == "wheel_l" else -0.5) * m.spec.track_width_m
                    wheels.append((idx, lateral, radius, sign, float(act.gear or 1.0)))
                    wheel_bodies.append(body)
                elif act.mode == "position" and (abs(float(axis[2])) > 0.7 or any(h in name for h in STEER_NAME_HINTS)):
                    candidates_steer.append((idx, body, float(rel[0]), 1.0 if float(axis[2]) >= 0.0 else -1.0, name))
            steers: list[tuple[int, float, float]] = []
            steer_bodies: list[int] = []
            for idx, body, x, sign, name in candidates_steer:
                carries_wheel = any(self._is_ancestor(body, wb) for wb in wheel_bodies)
                if carries_wheel or any(h in name for h in STEER_NAME_HINTS):
                    steers.append((idx, x, sign))
                    steer_bodies.append(body)
            m.wheel_drives = wheels
            m.steer_joints = steers
            m.wheel_body_ids = wheel_bodies
            if steers:
                # The machine turns about its unsteered axle (its centre when every wheel steers).
                fixed_x = [float((r_root.T @ (np.asarray(scratch.xpos[wb], dtype=np.float64) - p_root))[0])
                           for wb in wheel_bodies if not any(self._is_ancestor(sb, wb) for sb in steer_bodies)]
                m.steer_ref_x = sum(fixed_x) / len(fixed_x) if fixed_x else 0.0
                m.steer_base_m = max(0.3, max(abs(x - m.steer_ref_x) for _, x, _ in steers))
                reach = 0.6
                for idx, _, _ in steers:
                    lim = m.spec.actuators[idx].limits_si
                    if lim is not None:
                        reach = min(reach, abs(float(lim[0])), abs(float(lim[1])))
                m.steer_max_rad = max(0.1, reach)

    def _is_ancestor(self, ancestor: int, body: int) -> bool:
        b = body
        while b > 0:
            if b == ancestor:
                return True
            b = int(self.model.body_parentid[b])
        return False

    def _wheel_radius(self, body: int, fallback: float) -> float:
        best = 0.0
        start = int(self.model.body_geomadr[body])
        for g in range(start, start + int(self.model.body_geomnum[body])):
            gtype = int(self.model.geom_type[g])
            size = self.model.geom_size[g]
            if gtype in (int(mujoco.mjtGeom.mjGEOM_CYLINDER), int(mujoco.mjtGeom.mjGEOM_SPHERE), int(mujoco.mjtGeom.mjGEOM_CAPSULE)):
                best = max(best, float(size[0]))
            elif gtype == int(mujoco.mjtGeom.mjGEOM_ELLIPSOID):
                best = max(best, float(size[0]), float(size[2]))
        return best if best > 0.02 else max(0.1, float(fallback))

    def _goal_vector(self, m: MachineRuntimeState) -> tuple[float, float, float] | None:
        """(dx, dy, dist) in world Z-up from the root to the waypoint, or None without one."""
        if m.waypoint_adf is None:
            return None
        pos_zup = self.data.qpos[m.root_qpos_adr : m.root_qpos_adr + 3]
        # Target in Z-up: (x_adf, -z_adf)
        dx = m.waypoint_adf[0] - float(pos_zup[0])
        dy = -m.waypoint_adf[1] - float(pos_zup[1])
        return dx, dy, math.hypot(dx, dy)

    def _compute_stock_firmware_targets(self, m: MachineRuntimeState) -> tuple[list[float], bool]:
        """Built-in waypoint/heading/digging controller using the same MuJoCo actuators.

        Skid steer (any number of wheels, by their lateral offsets), Ackermann or four-wheel
        steering where the design has steering joints, braking to a stop within ARRIVAL_TOL_M,
        and the boom and scoop lowered into the ground while digging.
        """
        quat_zup = self.data.qpos[m.root_qpos_adr + 3 : m.root_qpos_adr + 7]
        yaw_zup = _yaw_from_zup_quat(quat_zup)

        v_lin = 0.0
        omega = 0.0
        tan_delta = 0.0
        dig_active = False
        steering = bool(m.steer_joints)

        goal = self._goal_vector(m)
        if goal is not None:
            dx, dy, dist = goal
            if m.goal_reached or dist <= ARRIVAL_TOL_M:
                m.goal_reached = True
            else:
                desired_yaw = math.atan2(dy, dx)
                yaw_err = _wrap_angle(desired_yaw - yaw_zup)
                speed = min(STOCK_MAX_SPEED_MPS, 0.9 * dist)
                if steering:
                    # Bicycle model about the unsteered axle: the yaw rate follows from the steering
                    # angle, so the wheels never fight the geometry. A goal behind, or inside the
                    # tightest circle the steering allows, is reached by backing up on opposite lock.
                    base, reach = m.steer_base_m, m.steer_max_rad
                    r_min = base / math.tan(reach)
                    side = 1.0 if yaw_err >= 0.0 else -1.0
                    cy, sy = math.cos(yaw_zup), math.sin(yaw_zup)
                    bx, by = cy * dx + sy * dy, -sy * dx + cy * dy
                    inside = math.hypot(bx, by - side * r_min) < 0.95 * r_min
                    if abs(yaw_err) > 1.9 or inside:
                        v_lin = -min(0.6, speed)
                        delta = -side * reach
                    else:
                        v_lin = speed * max(0.35, math.cos(yaw_err))
                        delta = max(-reach, min(reach, 1.5 * yaw_err))
                    tan_delta = math.tan(delta)
                    omega = v_lin * tan_delta / base
                else:
                    # Skid steer: turn on the spot first, then drive in while correcting heading.
                    omega = max(-1.2, min(1.2, 2.2 * yaw_err))
                    v_lin = 0.0 if abs(yaw_err) > 0.6 else speed * math.cos(yaw_err)
                dig_active = m.stock_dig and dist < 6.0 and v_lin >= 0.0
        elif m.stock_dig:
            # Slow forward crawl while digging
            v_lin = 0.55
            dig_active = True

        n_act = len(m.spec.actuators)
        targets: list[float] = [0.0] * n_act
        assigned = [False] * n_act
        if m.wheel_drives:
            for slot, lateral, radius, sign, gear in m.wheel_drives:
                # Each wheel rolls at the ground speed of its own track: v - omega * (left offset).
                targets[slot] = sign * gear * (v_lin - omega * lateral) / max(0.05, radius)
                assigned[slot] = True
        if steering:
            for slot, x, sign in m.steer_joints:
                act = m.spec.actuators[slot]
                # Each steered wheel points along its own arc about the turning centre.
                delta_i = math.atan((x - m.steer_ref_x) * tan_delta / m.steer_base_m)
                lo, hi = act.limits_si if act.limits_si is not None else (-0.6, 0.6)
                targets[slot] = max(lo, min(hi, sign * delta_i))
                assigned[slot] = True

        r = max(0.1, m.spec.wheel_radius_m)
        half_track = 0.5 * m.spec.track_width_m
        w_left = (v_lin - omega * half_track) / r
        w_right = (v_lin + omega * half_track) / r
        for idx, act in enumerate(m.spec.actuators):
            if assigned[idx]:
                continue
            name = act.joint_name.lower()
            if act.role == "wheel_l":
                targets[idx] = w_left
            elif act.role == "wheel_r":
                targets[idx] = w_right
            elif act.role == "arm_boom":
                # Lower boom so scoop cutting edge cleanly breaches >= 3 cm below surface while boom clears ground
                targets[idx] = 0.58 if dig_active else -0.35
            elif act.role == "arm_scoop":
                targets[idx] = 0.25 if dig_active else -0.45
            elif act.role == "drill":
                if dig_active:
                    targets[idx] = 6.0 if act.mode == "velocity" else (0.5 * act.max_effort if act.mode == "effort" else 0.0)
                else:
                    targets[idx] = 0.0
            elif act.mode == "position" and any(h in name for h in STICK_NAME_HINTS):
                targets[idx] = 0.45 if dig_active else 0.0
        return targets, dig_active

    def _update_goal_progress(self, m: MachineRuntimeState) -> None:
        """Once per control tick: has the machine reached its waypoint, or physically failed to?

        Failures are judged only for stock firmware with a goal still ahead: `browned_out` (no
        energy left to move), `tipped` (rolled past ~70 degrees for TIP_SUSTAIN_MS, or upside
        down at once), `high_centered` (chassis on the ground, most wheels off it, no progress
        for HIGH_CENTER_WINDOW_MS), `stalled` (no progress for STALL_WINDOW_MS while driving).
        """
        goal = self._goal_vector(m)
        if goal is None:
            m.progress_anchor = None
            m.tilt_since_ms = -1.0
            return
        dx, dy, dist = goal
        if not m.goal_reached and dist <= ARRIVAL_TOL_M and m.failure_reason is None:
            m.goal_reached = True
        if m.goal_reached or m.failure_reason is not None or m.control_mode != "stock_firmware":
            m.progress_anchor = None
            return
        pos_zup = self.data.qpos[m.root_qpos_adr : m.root_qpos_adr + 3]
        quat_zup = self.data.qpos[m.root_qpos_adr + 3 : m.root_qpos_adr + 7]
        x, y = float(pos_zup[0]), float(pos_zup[1])
        yaw = _yaw_from_zup_quat(quat_zup)
        t = float(self.sim_time_ms)
        here = zup_vec_to_adf(pos_zup)
        where = {"at": [round(float(here[0]), 3), round(float(here[2]), 3)],
                 "target": [round(m.waypoint_adf[0], 3), round(m.waypoint_adf[1], 3)],
                 "distance_m": round(dist, 3)}

        if m.battery_mj <= 0.0:
            self._fail(m, "browned_out", {**where, "battery_mJ": 0})
            return
        tilt = _tilt_cos_from_zup_quat(quat_zup)
        if tilt < 0.0:
            self._fail(m, "tipped", {**where, "tilt_deg": round(math.degrees(math.acos(max(-1.0, min(1.0, tilt)))), 1)})
            return
        if tilt < TIP_COS:
            if m.tilt_since_ms < 0.0:
                m.tilt_since_ms = t
            elif t - m.tilt_since_ms >= TIP_SUSTAIN_MS:
                self._fail(m, "tipped", {**where, "tilt_deg": round(math.degrees(math.acos(max(-1.0, min(1.0, tilt)))), 1)})
                return
        else:
            m.tilt_since_ms = -1.0

        a = m.progress_anchor
        if a is None:
            m.progress_anchor = [x, y, yaw, t]
            return
        moved = math.hypot(x - a[0], y - a[1])
        turned = abs(_wrap_angle(yaw - a[2]))
        if moved >= PROGRESS_M or turned >= PROGRESS_TURN_RAD:
            m.progress_anchor = [x, y, yaw, t]
            return
        elapsed = t - a[3]
        n_wheels = len(m.wheel_body_ids)
        wheel_frac = (m.wheel_ground_contacts / n_wheels) if n_wheels else 1.0
        detail = {**where, "window_s": round(elapsed / 1000.0, 2), "moved_m": round(moved, 3),
                  "wheels_on_ground": m.wheel_ground_contacts, "wheels": n_wheels,
                  "chassis_on_ground": bool(m.chassis_ground_contact)}
        if m.chassis_ground_contact and wheel_frac < 0.5 and elapsed >= HIGH_CENTER_WINDOW_MS:
            self._fail(m, "high_centered", detail)
        elif elapsed >= STALL_WINDOW_MS:
            self._fail(m, "stalled", detail)

    def _fail(self, m: MachineRuntimeState, reason: str, detail: dict[str, Any]) -> None:
        m.failure_reason = reason
        m.failure_detail = detail
        m.progress_anchor = None

    def _compute_manual_drive_targets(self, m: MachineRuntimeState, cmd: dict[str, Any] | None = None) -> tuple[list[float], bool]:
        cmd = m.manual_cmd if cmd is None else cmd
        throttle = max(-1.0, min(1.0, float(cmd.get("throttle", 0.0))))
        steer = max(-1.0, min(1.0, float(cmd.get("steer", 0.0))))
        arm_pitch = float(cmd.get("arm_pitch", -0.30))
        scoop_pitch = float(cmd.get("scoop_pitch", cmd.get("scoop_curl", -0.30)))
        dig_active = bool(float(cmd.get("dig", 0.0)) > 0.5)
        braking = bool(float(cmd.get("brake", 0.0)) > 0.5)

        # Brake holds the wheels at zero speed; the arm keeps following its command.
        v_lin = 0.0 if braking else throttle * 2.5
        # Client convention: steer > 0 turns right (clockwise from above = negative Z-up yaw rate).
        steering = bool(m.steer_joints) and m.steer_base_m > 0.1
        if steering:
            delta_ref = 0.0 if braking else -steer * 0.52
            tan_delta = math.tan(delta_ref)
            omega = v_lin * tan_delta / m.steer_base_m
        else:
            tan_delta = 0.0
            omega = 0.0 if braking else -steer * 1.4

        n_act = len(m.spec.actuators)
        targets: list[float] = [0.0] * n_act
        assigned = [False] * n_act
        if m.wheel_drives:
            for slot, lateral, radius, sign, gear in m.wheel_drives:
                targets[slot] = sign * gear * (v_lin - omega * lateral) / max(0.05, radius)
                assigned[slot] = True
        if steering:
            for slot, x, sign in m.steer_joints:
                act = m.spec.actuators[slot]
                delta_i = math.atan((x - m.steer_ref_x) * tan_delta / m.steer_base_m)
                lo, hi = act.limits_si if act.limits_si is not None else (-0.6, 0.6)
                targets[slot] = max(lo, min(hi, sign * delta_i))
                assigned[slot] = True

        r = max(0.1, m.spec.wheel_radius_m)
        half_track = 0.5 * m.spec.track_width_m
        w_left = (v_lin - omega * half_track) / r
        w_right = (v_lin + omega * half_track) / r
        for idx, act in enumerate(m.spec.actuators):
            if assigned[idx]:
                continue
            name = act.joint_name.lower()
            if act.role == "wheel_l":
                targets[idx] = w_left
            elif act.role == "wheel_r":
                targets[idx] = w_right
            elif act.role == "arm_boom":
                targets[idx] = 0.58 if dig_active else arm_pitch
            elif act.role == "arm_scoop":
                targets[idx] = 0.25 if dig_active else scoop_pitch
            elif act.role == "drill":
                targets[idx] = 10.0 if dig_active else 0.0
            elif act.mode == "position" and any(h in name for h in STICK_NAME_HINTS):
                targets[idx] = 0.45 if dig_active else 0.5 * arm_pitch
        return targets, dig_active

    def _resolve_machine_controls(self, m: MachineRuntimeState) -> tuple[list[float], bool]:
        """Resolve actuator targets, dead-man switch, brown-out override, and status."""
        quat_zup = self.data.qpos[m.root_qpos_adr + 3 : m.root_qpos_adr + 7]
        tipped = _tilt_cos_from_zup_quat(quat_zup) < 0.35

        if m.battery_mj <= 0.0:
            m.status = "browned_out"
            return self._compute_brake_hold_targets(m), False

        if m.control_mode == "brake_hold":
            m.status = "tipped" if tipped else "ok"
            return self._compute_brake_hold_targets(m), False

        if m.control_mode == "external_ws":
            expired = (m.ext_deadline_sim_ms < 0.0) or (self.sim_time_ms > m.ext_deadline_sim_ms + 1e-9)
            if m.ext_emergency_stop or expired:
                m.status = "deadman"
                return self._compute_brake_hold_targets(m), False
            m.status = "tipped" if tipped else "ok"
            # Allow external ML policies to excavate when lowering boom/scoop into ground
            dig_active = False
            for idx, act in enumerate(m.spec.actuators):
                if act.role == "arm_boom" and idx < len(m.ext_ctrl) and m.ext_ctrl[idx] > 0.45:
                    dig_active = True
            return list(m.ext_ctrl), dig_active

        if m.control_mode == "manual_drive":
            m.status = "tipped" if tipped else "ok"
            if m.actuate is not None and m.actuate.get("active"):
                return self._compute_command_targets(m, m.actuate.get("cmd") or {})
            return self._compute_manual_drive_targets(m)

        if m.control_mode == "program":
            m.status = "tipped" if tipped else "ok"
            return self._compute_command_targets(m, m.program_cmd)

        # Default: stock_firmware. A machine that has physically failed its goal holds where it is.
        m.status = "tipped" if tipped else "ok"
        if m.failure_reason is not None:
            if FAILURE_STATUS.get(m.failure_reason) == "stuck":
                m.status = "stuck"
            return self._compute_brake_hold_targets(m), False
        return self._compute_stock_firmware_targets(m)

    # ------------------------------------------------------------------
    # Substep (250 Hz) & Tick (50 Hz) execution
    # ------------------------------------------------------------------

    def _read_actuator_velocities(self) -> np.ndarray:
        """Compute exact actuator-space velocity `gear * qvel[dof]` for every actuator."""
        v = np.zeros(self.model.nu, dtype=np.float64)
        for m in self.machines:
            for act, dof_adr, gear in zip(m.spec.actuators, m.actuator_dof_adrs, m.actuator_gears):
                v[act.index] = gear * float(self.data.qvel[dof_adr])
        return v

    def _check_voxel_excavation(self, m: MachineRuntimeState, dig_active: bool) -> None:
        step_scoop_excavation(self, m, dig_active)

    _STATIC_GROUP = np.array([0, 1, 0, 0, 0, 0], dtype=np.uint8)
    _RAY_NUDGES = ((0.0, 0.0), (1.3e-3, 0.7e-3), (-0.9e-3, 1.1e-3), (0.6e-3, -1.4e-3))

    def _ray_ground(self, x: float, y: float, z_from: float, max_drop: float) -> float | None:
        """Height of the first static group-1 terrain surface (SDF piece / heightfield, skipping rocks) below (x, y, z_from)."""
        vec = np.array([0.0, 0.0, -1.0], dtype=np.float64)
        gid = np.zeros(1, dtype=np.int32)
        z_floor = z_from - max_drop
        for ox, oy in self._RAY_NUDGES:
            cur_z = z_from
            for _ in range(16):
                rem = cur_z - z_floor
                if rem <= 1e-6:
                    break
                pnt = np.array([x + ox, y + oy, cur_z], dtype=np.float64)
                dist = mujoco.mj_ray(self.model, self.data, pnt, vec, self._STATIC_GROUP, 1, -1, gid)
                if not (0.0 <= dist <= rem):
                    break
                hit_z = float(cur_z - dist)
                hit_gid = int(gid[0])
                gname = mujoco.mj_id2name(self.model, mujoco.mjtObj.mjOBJ_GEOM, hit_gid) or ""
                if gname.startswith("rock_") or gname.startswith("parked_"):
                    cur_z = hit_z - 1e-3
                    continue
                return hit_z
        return None

    def _sdf_ground_at(self, tip_zup: np.ndarray) -> float | None:
        """Ground under a point in SDF-owned columns: the mesh, lowered by bites already taken."""
        x, y = float(tip_zup[0]), float(tip_zup[1])
        g = self._ray_ground(x, y, float(tip_zup[2]) + 0.5, 2.5)
        if g is None:
            return None
        dug = self.terrain.sdf_dug_m
        if dug is None or not np.isfinite(dug).any():
            return g
        t = self.terrain
        u, v = t._uv(x, y)
        u = min(max(u, 0.0), t.ncol - 1.0)
        v = min(max(v, 0.0), t.nrow - 1.0)
        c0, r0 = int(math.floor(u)), int(math.floor(v))
        c1, r1 = min(c0 + 1, t.ncol - 1), min(r0 + 1, t.nrow - 1)
        fu, fv = u - c0, v - r0

        def at(r: int, c: int) -> float:
            h = dug[r, c]
            return float(h) if math.isfinite(h) else g

        bil = (1 - fu) * (1 - fv) * at(r0, c0) + fu * (1 - fv) * at(r0, c1) + (1 - fu) * fv * at(r1, c0) + fu * fv * at(r1, c1)
        return min(g, bil)

    def _record_sdf_dig(self, bmin: Sequence[float], bmax: Sequence[float]) -> bool:
        """Lower the bitten ground of SDF-owned samples inside an ADF dig box (the mesh itself is static).

        Mirrors carve_box_adf on the heightfield: each sample's ground goes down to the box
        floor, so a second bite in the same place finds nothing left to take there.
        """
        t = self.terrain
        dug = t.sdf_dug_m
        if dug is None or t.sdf_mask is None or not t.sdf_owned_columns:
            return False
        masks = t._box_masks(bmin, bmax)
        if masks is None:
            return False
        row_mask, col_mask = masks
        target = float(min(bmin[1], bmax[1]))
        top = float(max(bmin[1], bmax[1]))
        cx, cy = t.center_zup
        xs = np.linspace(cx - t.half_m, cx + t.half_m, t.ncol)
        ys = np.linspace(cy - t.half_m, cy + t.half_m, t.nrow)
        changed = False
        for r in np.nonzero(row_mask)[0].tolist():
            for c in np.nonzero(col_mask)[0].tolist():
                if not t.sdf_mask[r, c]:
                    continue
                cur = dug[r, c]
                if not math.isfinite(cur):
                    g = self._ray_ground(float(xs[c]), float(ys[r]), top + 0.2, top - target + 2.5)
                    if g is None:
                        continue
                    cur = g
                new = min(cur, target)
                if not (dug[r, c] == new):
                    dug[r, c] = new
                    changed = True
        return changed

    def _update_contact_flags(self) -> None:
        touching: list[set[int]] = []
        for m in self.machines:
            m.contact_flags = 0
            m.chassis_ground_contact = False
            touching.append(set())
        for ci in range(int(self.data.ncon)):
            con = self.data.contact[ci]
            b1 = int(self.model.geom_bodyid[con.geom1])
            b2 = int(self.model.geom_bodyid[con.geom2])
            for i, m in enumerate(self.machines):
                if b1 in m.link_body_ids or b2 in m.link_body_ids:
                    if b1 == 0 or b2 == 0:
                        m.contact_flags |= 1  # ground/voxel contact
                        other = b2 if b1 == 0 else b1
                        if other == m.root_body_id:
                            m.chassis_ground_contact = True
                        elif other in m.wheel_body_ids:
                            touching[i].add(other)
                    if b1 == m.scoop_body_id or b2 == m.scoop_body_id:
                        m.contact_flags |= 2  # scoop contact
                    if b1 == m.root_body_id or b2 == m.root_body_id:
                        m.contact_flags |= 4  # chassis body contact
                    if b1 != 0 and b2 != 0 and not (b1 in m.link_body_ids and b2 in m.link_body_ids):
                        m.contact_flags |= 8  # another vehicle (live or a parked proxy)
        for m, bodies in zip(self.machines, touching):
            m.wheel_ground_contacts = len(bodies)
            if m.excavation.scoop_breached or m.excavation.drill_active:
                m.contact_flags |= 2  # tool ground-breach contact

    def _refresh_lidar(self, *, force: bool = False) -> None:
        lidar_period_ms = 1000.0 / PHYSICS_DEFAULTS["lidar_hz"]  # 50 ms = 20 Hz
        for m in self.machines:
            if not force and (self.sim_time_ms - m.lidar_last_sim_ms) < lidar_period_ms - 1e-6:
                continue
            bid = m.lidar_body_id if m.lidar_body_id >= 0 else m.root_body_id
            rot = self.data.xmat[bid].reshape(3, 3)
            # Mount lidar 0.35 m above chassis/lidar link center
            origin = self.data.xpos[bid] + rot @ np.array([0.75, 0.0, 0.35], dtype=np.float64)
            m.lidar_ranges = self.lidar.scan(
                self.model,
                self.data,
                self.terrain,
                origin,
                rot,
                exclude_body_id=bid,
            )
            m.lidar_last_sim_ms = self.sim_time_ms

    def _battery_effort_scale(self, m: MachineRuntimeState) -> float:
        """Fraction of full effort the remaining battery can pay for this substep (1.0 when ample).

        Uses the previous substep's actual draw as the estimate, so the last partial substep
        spends what is left instead of decaying towards zero without ever emptying.
        """
        last_j = m.last_power_w * self.dt_s
        battery_j = m.battery_mj / 1000.0
        if last_j <= 0.0 or battery_j >= last_j:
            return 1.0
        return max(0.0, battery_j / last_j)

    def step_substep(self) -> None:
        """Advance physics by exactly one 250 Hz substep (dt = 0.004 s) with exact energy accounting."""
        v_prev = self._read_actuator_velocities()
        limits = np.zeros(self.model.nu, dtype=np.float64)
        dig_flags: list[bool] = []

        # 1. Resolve controls and clamp actuator force/power limits BEFORE mj_step (H2)
        for m in self.machines:
            targets, dig_active = self._resolve_machine_controls(m)
            if m.battery_mj <= 0.0:
                # Browned out: no electrical energy to spend, so every actuator goes limp
                # (zero force range, zero ctrl). Passive joint damping and friction stop the
                # machine; the motors draw nothing until the server recharges it.
                dig_flags.append(False)
                for act in m.spec.actuators:
                    ai = act.index
                    limits[ai] = 0.0
                    self.model.actuator_forcerange[ai, 0] = 0.0
                    self.model.actuator_forcerange[ai, 1] = 0.0
                    self.data.ctrl[ai] = 0.0
                continue
            dig_flags.append(dig_active)
            # Near empty: scale effort down so this substep cannot draw (much) more than is left.
            scale = self._battery_effort_scale(m)
            for idx, act in enumerate(m.spec.actuators):
                ai = act.index
                lim = actuator_effort_limit(v_prev[ai], act.power_w, act.max_effort) * scale
                limits[ai] = lim
                self.model.actuator_forcerange[ai, 0] = -lim
                self.model.actuator_forcerange[ai, 1] = lim
                cmd = float(targets[idx]) if idx < len(targets) else 0.0
                if act.mode == "effort":
                    cmd = max(-lim, min(lim, cmd))
                elif act.mode == "position" and act.limits_si is not None:
                    cmd = max(act.limits_si[0], min(act.limits_si[1], cmd))
                self.data.ctrl[ai] = cmd

        # 1b. Apply smooth bounded resistive soil forces & drill cutting torque (Track D)
        apply_soil_resistance(self)

        # 2. Step MuJoCo 4.1 under implicitfast
        mujoco.mj_step(self.model, self.data)
        self.substep_count += 1
        self.sim_time_ms = self.substep_count * self.dt_s * 1000.0
        if any(m.spec.scoop is not None or m.spec.drills for m in self.machines):
            mujoco.mj_kinematics(self.model, self.data)
            mujoco.mj_comPos(self.model, self.data)
            mujoco.mj_comVel(self.model, self.data)

        # 3. Exact actuator-space energy & waste heat integration (H2, H4)
        v_next = self._read_actuator_velocities()
        tau_acts = self.data.actuator_force
        for m, dig_active in zip(self.machines, dig_flags):
            step_elec_j = 0.0
            step_waste_j = 0.0
            for act in m.spec.actuators:
                ai = act.index
                tau_act = float(tau_acts[ai])
                lim = float(limits[ai])
                clamped = (lim <= 1e-12) or (abs(tau_act) >= lim - 1e-9)
                # Under implicitfast, motor (kv=0) and force-clamped actuators have zero implicit vel derivative
                kv_eff = act.kv if (act.kv > 0.0 and not clamped) else 0.0
                _, _, elec_j, waste_j = integrate_actuator_energy_j(
                    tau_act=tau_act,
                    kv=kv_eff,
                    v_prev=float(v_prev[ai]),
                    v_next=float(v_next[ai]),
                    dt=self.dt_s,
                    efficiency=self.motor_efficiency,
                    power_w=act.power_w,
                    max_effort=act.max_effort,
                    force_clamped=clamped,
                )
                step_elec_j += elec_j
                step_waste_j += waste_j

            # Energy conservation: a substep can never draw more than the battery holds. The
            # effort scaling above keeps the overshoot small; this clamp makes it exact, so the
            # elec_draw_mJ reported at checkpoints never exceeds the battery it came from.
            battery_j = m.battery_mj / 1000.0
            emptied = False
            if step_elec_j >= battery_j:
                if step_elec_j > 0.0:
                    step_waste_j *= battery_j / step_elec_j
                step_elec_j = battery_j
                emptied = True

            m.cum_elec_j += step_elec_j
            m.cum_waste_heat_j += step_waste_j
            m.last_power_w = step_elec_j / self.dt_s
            m.battery_mj = 0.0 if emptied else max(0.0, m.battery_mj - step_elec_j * 1000.0)
            if m.battery_mj <= 0.0:
                m.battery_mj = 0.0
                m.status = "browned_out"
                dig_active = False

            step_machine_excavation(self, m, dig_active, powered=(m.battery_mj > 0.0))

    def step_control_tick(self) -> None:
        """Advance one 50 Hz control tick (5 x 250 Hz MuJoCo substeps = 20 ms)."""
        self._control_tick_start()
        for _ in range(self.substeps_per_tick):
            self.step_substep()
        self.tick += 1
        self.t_world_ms += int(round(self.substeps_per_tick * self.dt_s * 1000.0))
        if not any(m.spec.scoop is not None or m.spec.drills for m in self.machines):
            mujoco.mj_kinematics(self.model, self.data)
            mujoco.mj_comPos(self.model, self.data)
            mujoco.mj_comVel(self.model, self.data)
        self._update_contact_flags()
        for m in self.machines:
            self._update_goal_progress(m)
        self._refresh_lidar(force=False)

    # ------------------------------------------------------------------
    # Code control (Track E): telemetry, timed actuation, dampers, adf-ctrl/1 programs.
    # Parsing and evaluation live in control_program.py; these are the bubble's hooks.
    # ------------------------------------------------------------------

    DRILL_MAX_RAD_S = 4.0 * math.pi  # 120 rpm at drill_speed 1

    def _machine(self, machine_id: str) -> MachineRuntimeState:
        m = self.machines_by_id.get(machine_id)
        if m is None:
            raise KeyError(f"Unknown machine {machine_id!r} in bubble {self.bubble_id}")
        return m

    def _init_machine_control(self, m: MachineRuntimeState, cfg: dict[str, Any]) -> None:
        """Battery capacity, damper metadata, and the control state a handoff carries (`cfg.control`)."""
        cap = cfg.get("battery_capacity_mJ")
        m.battery_capacity_mj = float(cap) if isinstance(cap, (int, float)) and math.isfinite(float(cap)) and cap > 0 else m.battery_mj
        p = m.spec.prefix
        meta: dict[str, dict[str, Any]] = {}
        for d in getattr(m.spec, "dampers", ()):
            meta[d.damper_id] = {
                "dofs": [d.dof_adr] if d.mode == "joint" and d.dof_adr >= 0 else [],
                "tendons": [d.tendon_id] if d.mode == "tendon" and d.tendon_id >= 0 else [],
                "default": float(d.default_damping),
                "min": float(d.min_damping),
                "max": float(d.max_damping),
            }
        m.damper_meta = meta
        drills: list[str] = []
        for ds in getattr(m.spec, "drills", ()):
            jid = ds.joint_name[len(p):] if ds.joint_name.startswith(p) else ds.joint_name
            if jid not in drills:
                drills.append(jid)
        if not drills:
            design = cfg.get("design") if isinstance(cfg.get("design"), dict) else {}
            for comp in design.get("components") or ():
                if isinstance(comp, dict) and comp.get("type") == "drill" and isinstance(comp.get("joint"), str):
                    if comp["joint"] not in drills:
                        drills.append(comp["joint"])
        m.drill_joints = drills
        ctl = cfg.get("control")
        if not isinstance(ctl, dict):
            if m.control_mode == "program":
                m.control_mode = "brake_hold"
            return
        if isinstance(ctl.get("dampers"), dict):
            known = {k: v for k, v in ctl["dampers"].items() if k in meta and isinstance(v, (int, float))}
            if known:
                self.set_damping(m.spec.machine_id, known, _record=False)
        prog = ctl.get("program")
        if isinstance(prog, dict):
            try:
                restored = ControlProgram.from_snapshot(prog)
            except (ControlProgramError, TypeError, ValueError):
                restored = None
            if restored is not None:
                m.program = restored
                if restored.active:
                    m.control_mode = "program"
        act = ctl.get("actuate")
        if isinstance(act, dict) and isinstance(act.get("cmd"), dict):
            remaining = act.get("remaining_ms")
            if isinstance(remaining, (int, float)) and remaining > 0:
                m.actuate = {"active": True, "deadline_sim_ms": float(int(remaining)), "cmd": dict(act["cmd"])}
                m.control_mode = "manual_drive"
        if m.control_mode == "program" and not (m.program is not None and m.program.active):
            m.control_mode = "brake_hold"

    def _control_mode_changed(self, m: MachineRuntimeState, mode: str) -> None:
        """Another mode takes over: a running program stops, a timed actuation is cancelled."""
        if mode != "program" and m.program is not None and m.program.active:
            m.program.stop("mode_change")
            m.program_cmd = {}
        if mode != "manual_drive" and m.actuate is not None and m.actuate.get("active"):
            m.actuate["active"] = False

    def _actuator_slot_by_joint(self, m: MachineRuntimeState) -> dict[str, int]:
        p = m.spec.prefix
        out: dict[str, int] = {}
        for idx, act in enumerate(m.spec.actuators):
            jid = act.joint_name[len(p):] if act.joint_name.startswith(p) else act.joint_name
            out[jid] = idx
        return out

    def _check_refs(self, m: MachineRuntimeState, joint_ids: Sequence[str], damper_ids: Sequence[str]) -> None:
        slots = self._actuator_slot_by_joint(m)
        bad_j = sorted(j for j in joint_ids if j not in slots)
        bad_d = sorted(d for d in damper_ids if d not in m.damper_meta)
        errs = [f"joint_targets.{j}: no actuated joint with this id" for j in bad_j]
        errs += [f"dampers.{d}: no damper component with this id" for d in bad_d]
        if errs:
            raise ValueError("; ".join(errs))

    def _compute_command_targets(self, m: MachineRuntimeState, cmd: dict[str, Any]) -> tuple[list[float], bool]:
        """Targets for an actuate or program command: the manual-drive mapping, then drills and
        per-joint targets on top (each clamped to the joint's limits in step_substep)."""
        targets, dig_active = self._compute_manual_drive_targets(m, cmd)
        drills = m.drill_joints
        slots = self._actuator_slot_by_joint(m) if (drills or cmd.get("joint_targets")) else {}
        if drills:
            on = bool(cmd.get("drill", False))
            speed = float(cmd.get("drill_speed", 1.0)) if on else 0.0
            for jid in drills:
                idx = slots.get(jid)
                if idx is None:
                    continue
                act = m.spec.actuators[idx]
                if act.mode == "velocity":
                    targets[idx] = speed * self.DRILL_MAX_RAD_S
                elif act.mode == "effort":
                    targets[idx] = speed * act.max_effort
        for jid, value in (cmd.get("joint_targets") or {}).items():
            idx = slots.get(jid)
            if idx is not None:
                targets[idx] = float(value)
        return targets, dig_active

    # -- timed actuation -------------------------------------------------

    def set_actuate_command(self, machine_id: str, cmd: dict[str, Any], *, _record: bool = True) -> dict[str, Any]:
        """Drive a machine directly for `duration_s` of simulation time, then hold it (brake_hold).

        Dampers in the command go through set_damping (its own canonical `set_damping` log op);
        the `actuate` op carries the rest. A command that holds only dampers moves nothing.
        """
        m = self._machine(machine_id)
        clean = sanitize_actuate_command(cmd)
        dampers = clean.pop("dampers", None)
        duration_s = float(clean.pop("duration_s"))
        self._check_refs(m, list((clean.get("joint_targets") or {}).keys()), list((dampers or {}).keys()))
        applied = self.set_damping(machine_id, dampers, _record=_record) if dampers else {}
        if not clean:
            return {"active": bool(m.actuate and m.actuate.get("active")), "dampers": applied}
        if m.program is not None and m.program.active:
            m.program.stop("actuate")
            m.program_cmd = {}
        deadline = self.sim_time_ms + int(round(duration_s * 1000.0))
        m.actuate = {"active": True, "deadline_sim_ms": float(deadline), "cmd": clean}
        m.control_mode = "manual_drive"
        if _record:
            self._window_control_log.append(
                {"tick": self.tick, "op": "actuate", "machine_id": machine_id, "cmd": {**clean, "duration_s": duration_s}}
            )
        return {"active": True, "deadline_sim_ms": float(deadline), "duration_s": duration_s, "cmd": dict(clean), "dampers": applied}

    # -- adf-ctrl/1 programs ---------------------------------------------

    def set_control_program(self, machine_id: str, program: dict[str, Any], *, _record: bool = True) -> dict[str, Any]:
        """Install an `adf-ctrl/1` program and switch the machine to `program` mode."""
        m = self._machine(machine_id)
        prog = ControlProgram(program)
        joints: set[str] = set()
        dampers: set[str] = set()
        for st in prog.source["states"].values():
            outs = st.get("outputs") or {}
            joints.update((outs.get("joint_targets") or {}).keys())
            dampers.update((outs.get("dampers") or {}).keys())
        self._check_refs(m, sorted(joints), sorted(dampers))
        if m.actuate is not None and m.actuate.get("active"):
            m.actuate["active"] = False
        m.program = prog
        m.program_cmd = {}
        m.control_mode = "program"
        if _record:
            self._window_control_log.append(
                {"tick": self.tick, "op": "program_set", "machine_id": machine_id, "program": prog.source}
            )
        return prog.runtime_state()

    def stop_control_program(self, machine_id: str, *, _record: bool = True) -> dict[str, Any] | None:
        """Stop the machine's program (if any) and hold it where it is."""
        m = self._machine(machine_id)
        if m.program is not None and m.program.active:
            m.program.stop("stopped")
        if m.control_mode == "program":
            m.control_mode = "brake_hold"
        m.program_cmd = {}
        if _record:
            self._window_control_log.append({"tick": self.tick, "op": "program_stop", "machine_id": machine_id})
        return m.program.runtime_state() if m.program is not None else None

    def _control_tick_start(self) -> None:
        """Once per 50 Hz tick, before stepping: expire actuations, run one tick of each program."""
        for m in self.machines:
            a = m.actuate
            if a is not None and a.get("active") and self.sim_time_ms >= float(a["deadline_sim_ms"]) - 1e-9:
                a["active"] = False
                if m.control_mode == "manual_drive":
                    m.control_mode = "brake_hold"
            if m.control_mode != "program":
                continue
            prog = m.program
            out = prog.step(self._program_vars(m)) if prog is not None else None
            if out is None:
                m.control_mode = "brake_hold"
                m.program_cmd = {}
                continue
            dm = out.pop("dampers", None)
            if dm:
                meta = m.damper_meta
                changed = {k: v for k, v in dm.items() if k in meta and m.dampers.get(k) != min(meta[k]["max"], max(meta[k]["min"], v))}
                if changed:
                    # Program outputs replay identically, so this write is not logged.
                    self.set_damping(m.spec.machine_id, changed, _record=False)
            m.program_cmd = out

    # -- telemetry -------------------------------------------------------

    def _drill_commanded(self, m: MachineRuntimeState) -> bool:
        """Until excavation state reports it, a drill is active while its command runs it."""
        if not m.drill_joints:
            return False
        if m.control_mode == "program":
            return bool(m.program_cmd.get("drill"))
        a = m.actuate
        return bool(m.control_mode == "manual_drive" and a is not None and a.get("active") and (a.get("cmd") or {}).get("drill"))

    def _scoop_clearance(self, m: MachineRuntimeState) -> float | None:
        if m.spec.scoop is not None and m.spec.scoop.body_id >= 0:
            tip = scoop_tip_world_zup(self.data, m.spec.scoop)
            ground = ground_height_at_tip(self, tip)
            if ground is None:
                return None
            return float(tip[2]) - float(ground)
        if m.scoop_body_id < 0:
            return None
        pos = self.data.xpos[m.scoop_body_id]
        ground = ground_height_at_tip(self, pos)
        if ground is None:
            return None
        return float(pos[2]) - float(ground)

    def _telemetry_core(self, m: MachineRuntimeState) -> dict[str, Any]:
        """Kinematics, contacts, energy, lidar, excavation and target, fresh from `self.data`."""
        d = self.data
        ra, va = m.root_qpos_adr, m.root_qvel_adr
        pos_zup = d.qpos[ra: ra + 3]
        quat = d.qpos[ra + 3: ra + 7]
        vel_zup = d.qvel[va: va + 3]
        rot = d.xmat[m.root_body_id].reshape(3, 3)
        ang_world = rot @ np.asarray(d.qvel[va + 3: va + 6], dtype=np.float64)
        x, y, z = (float(v) for v in zup_vec_to_adf(pos_zup))
        vx, vy, vz = (float(v) for v in zup_vec_to_adf(vel_zup))
        yaw = _yaw_from_zup_quat(quat)
        tilt_cos = max(-1.0, min(1.0, _tilt_cos_from_zup_quat(quat)))
        ranges = [float(r) for r in m.lidar_ranges]
        n = len(ranges)

        def sector(center: int) -> float:
            if n == 0:
                return 30.0
            half = max(1, n // 10)
            return min(ranges[(center + k) % n] for k in range(-half, half + 1))

        exc = m.excavation
        clearance: float | None = None
        breached = False
        if m.spec.scoop is not None or m.scoop_body_id >= 0:
            # Prefer fresh geometry-derived clearance from self.data; fall back to excavation state.
            clearance = self._scoop_clearance(m)
            if clearance is None and math.isfinite(exc.scoop_clearance_m):
                clearance = float(exc.scoop_clearance_m)
            breached = bool(exc.scoop_breached) or (clearance is not None and clearance <= -0.03)
        drill_depth_m = float(exc.drill_depth_m) if math.isfinite(exc.drill_depth_m) else 0.0
        drill_active = bool(exc.drill_active) or self._drill_commanded(m)
        target = None
        if m.program is not None and m.program.target is not None:
            target = list(m.program.target)
        elif m.waypoint_adf is not None:
            target = [float(m.waypoint_adf[0]), float(m.waypoint_adf[1])]
        dist = bearing = None
        if target is not None:
            dx, dz = target[0] - x, target[1] - z
            dist = math.hypot(dx, dz)
            # Relative bearing, + to the right (the sign `steer` turns towards).
            bearing = -math.degrees(_wrap_angle(math.atan2(-dz, dx) - yaw)) if dist > 1e-9 else 0.0
        cap = m.battery_capacity_mj if m.battery_capacity_mj > 0 else max(m.battery_mj, 1.0)
        return {
            "pos": [x, y, z],
            "vel": [vx, vy, vz],
            "speed_mps": math.hypot(float(vel_zup[0]), float(vel_zup[1])),
            "heading_deg": math.degrees(yaw),
            "tilt_deg": math.degrees(math.acos(tilt_cos)),
            "yaw_rate_deg_s": math.degrees(float(ang_world[2])),
            "wheel_contacts": int(m.wheel_ground_contacts),
            "chassis_contact": bool(m.chassis_ground_contact),
            "contact_flags": int(m.contact_flags),
            "battery_mJ": float(m.battery_mj),
            "battery_frac": max(0.0, min(1.0, m.battery_mj / cap)),
            "power_w": float(m.last_power_w),
            "payload_soil_kg": round(float(m.excavation.committed_soil_kg) + float(m.payload_soil_kg), 4),
            "lidar_min_m": min(ranges) if ranges else 30.0,
            "lidar_front_m": sector(0),
            "lidar_left_m": sector(n // 4),
            "lidar_rear_m": sector(n // 2),
            "lidar_right_m": sector(3 * n // 4),
            "lidar_ranges_m": ranges,
            "scoop_clearance_m": clearance,
            "scoop_breached": bool(breached),
            "drill_depth_m": drill_depth_m,
            "drill_active": bool(drill_active),
            "target_x": target[0] if target else None,
            "target_z": target[1] if target else None,
            "target_dist_m": dist,
            "target_bearing_deg": bearing,
        }

    def _program_vars(self, m: MachineRuntimeState) -> dict[str, float]:
        """The tick-start values an `adf-ctrl/1` expression reads (all finite floats)."""
        c = self._telemetry_core(m)
        x, y, z = c["pos"]
        vx, vy, vz = c["vel"]
        num = lambda v, default=0.0: float(v) if isinstance(v, (int, float)) and math.isfinite(float(v)) else default  # noqa: E731
        return {
            "x": x, "y": y, "z": z, "vx": vx, "vy": vy, "vz": vz,
            "speed_mps": c["speed_mps"], "heading_deg": c["heading_deg"], "tilt_deg": c["tilt_deg"],
            "yaw_rate_deg_s": c["yaw_rate_deg_s"],
            "wheel_contacts": float(c["wheel_contacts"]), "chassis_contact": 1.0 if c["chassis_contact"] else 0.0,
            "contact_flags": float(c["contact_flags"]),
            "battery_frac": c["battery_frac"], "power_w": c["power_w"], "payload_soil_kg": c["payload_soil_kg"],
            "lidar_min_m": c["lidar_min_m"], "lidar_front_m": c["lidar_front_m"], "lidar_left_m": c["lidar_left_m"],
            "lidar_right_m": c["lidar_right_m"], "lidar_rear_m": c["lidar_rear_m"],
            # No scoop: a clearance no rule will mistake for touching the ground.
            "scoop_clearance_m": num(c["scoop_clearance_m"], 99.0),
            "scoop_breached": 1.0 if c["scoop_breached"] else 0.0,
            "drill_depth_m": c["drill_depth_m"], "drill_active": 1.0 if c["drill_active"] else 0.0,
            # No target: the machine's own position, a distance no arrival rule mistakes for
            # being there (NO_TARGET_DIST_M), bearing 0.
            "target_x": num(c["target_x"], x), "target_z": num(c["target_z"], z),
            "target_dist_m": num(c["target_dist_m"], NO_TARGET_DIST_M), "target_bearing_deg": num(c["target_bearing_deg"]),
        }

    def get_machine_telemetry(self, machine_id: str) -> dict[str, Any]:
        """Full live telemetry of one machine, computed now from `self.data` (never a cached pose)."""
        m = self._machine(machine_id)
        d = self.data
        c = self._telemetry_core(m)
        p = m.spec.prefix
        joints: dict[str, dict[str, float]] = {}
        actuators: list[dict[str, Any]] = []
        for idx, act in enumerate(m.spec.actuators):
            jid = act.joint_name[len(p):] if act.joint_name.startswith(p) else act.joint_name
            q = float(d.qpos[m.actuator_qpos_adrs[idx]])
            qd = float(d.qvel[m.actuator_dof_adrs[idx]])
            joints[jid] = {"q": q, "qd": qd}
            force = float(d.actuator_force[act.index])
            vel = m.actuator_gears[idx] * qd
            actuators.append({
                "slot": idx, "joint_id": jid, "mode": act.mode, "role": act.role,
                "ctrl": float(d.ctrl[act.index]), "effort": force, "velocity": vel,
                "power_w": abs(force * vel), "max_effort": float(act.max_effort), "power_limit_w": float(act.power_w),
            })
        a = m.actuate
        active = bool(a is not None and a.get("active"))
        remaining = max(0.0, (float(a["deadline_sim_ms"]) - self.sim_time_ms) / 1000.0) if active else 0.0
        prog = m.program
        return {
            "machine_id": machine_id,
            "bubble_id": self.bubble_id,
            "sim_time_ms": float(self.sim_time_ms),
            "t_world_ms": int(self.t_world_ms),
            "tick": int(self.tick),
            "control_mode": m.control_mode,
            "status": m.status,
            **c,
            "joints": joints,
            "actuators": actuators,
            "dampers": snapshot_dampers(m.dampers),
            "actuate": {"active": active, "remaining_s": remaining, **({"cmd": dict(a["cmd"])} if active else {})},
            "program": {
                "active": bool(prog.active), "state": prog.state, "tick": int(prog.tick), "t_s": prog.t_s,
                "state_t_s": prog.state_t_s, "vars": dict(prog.vars), "terminal": bool(prog.terminal),
                "stopped_reason": prog.stopped_reason, "outputs": _plain(m.program_cmd) if prog.active else {},
            } if prog is not None else {"active": False, "state": None, "tick": 0, "vars": {}, "terminal": False, "stopped_reason": None},
            "goal": {"waypoint": list(m.waypoint_adf) if m.waypoint_adf is not None else None,
                     "goal_reached": bool(m.goal_reached), "failure_reason": m.failure_reason},
        }

    # -- snapshot, hash, receipts ----------------------------------------

    def _control_snapshot(self, m: MachineRuntimeState) -> dict[str, Any]:
        return {
            "actuate": _plain(m.actuate) if m.actuate is not None else None,
            "program": m.program.to_snapshot() if m.program is not None else None,
            "program_cmd": _plain(m.program_cmd),
        }

    def _sensor_snapshot(self, m: MachineRuntimeState) -> dict[str, Any]:
        """Readings cached between ticks that the next tick consumes (programs read contacts and
        lidar; digging is rate-limited by the last bite): a replay must start from the same ones."""
        return {
            "contact_flags": int(m.contact_flags),
            "wheel_ground_contacts": int(m.wheel_ground_contacts),
            "chassis_ground_contact": bool(m.chassis_ground_contact),
            "lidar_ranges": [float(r) for r in m.lidar_ranges],
            "lidar_last_sim_ms": float(m.lidar_last_sim_ms),
            "last_dig_sim_ms": float(m.last_dig_sim_ms),
        }

    def _restore_sensors(self, m: MachineRuntimeState, sn: Any, *, has_excavation: bool = False) -> None:
        if not isinstance(sn, dict):
            return
        m.contact_flags = int(sn.get("contact_flags", m.contact_flags))
        m.wheel_ground_contacts = int(sn.get("wheel_ground_contacts", m.wheel_ground_contacts))
        m.chassis_ground_contact = bool(sn.get("chassis_ground_contact", m.chassis_ground_contact))
        lr = sn.get("lidar_ranges")
        if isinstance(lr, list) and len(lr) == len(m.lidar_ranges):
            m.lidar_ranges = np.asarray(lr, dtype=m.lidar_ranges.dtype)
        m.lidar_last_sim_ms = float(sn.get("lidar_last_sim_ms", m.lidar_last_sim_ms))
        if not has_excavation and "last_dig_sim_ms" in sn:
            m.last_dig_sim_ms = float(sn["last_dig_sim_ms"])

    def _restore_control(self, m: MachineRuntimeState, ms: dict[str, Any]) -> None:
        a = ms.get("actuate")
        m.actuate = None
        if isinstance(a, dict) and isinstance(a.get("cmd"), dict):
            m.actuate = {"active": bool(a.get("active")), "deadline_sim_ms": float(a.get("deadline_sim_ms", 0.0)), "cmd": _plain(a["cmd"])}
        p = ms.get("program")
        m.program = None
        if isinstance(p, dict):
            try:
                m.program = ControlProgram.from_snapshot(p)
            except (ControlProgramError, TypeError, ValueError):
                m.program = None
        m.program_cmd = _plain(ms.get("program_cmd") or {})
        if m.control_mode == "program" and not (m.program is not None and m.program.active):
            m.control_mode = "brake_hold"

    def _control_state_bytes(self) -> bytes:
        """Canonical bytes of every machine's code-control state, or b'' when none has any."""
        rows = []
        for m in self.machines:
            snap = self._control_snapshot(m)
            if snap["actuate"] is None and snap["program"] is None and not snap["program_cmd"]:
                continue
            rows.append([m.spec.machine_id, _canon(snap)])
        if not rows:
            return b""
        return json.dumps(rows, sort_keys=True, separators=(",", ":")).encode("utf-8")

    def _control_receipt_ext(self, m: MachineRuntimeState) -> dict[str, Any]:
        """What a checkpoint receipt tells the server about code control (it re-arms a handoff)."""
        out: dict[str, Any] = {}
        if m.dampers:
            out["dampers"] = {k: float(v) for k, v in m.dampers.items()}
        a = m.actuate
        if a is not None:
            active = bool(a.get("active"))
            out["actuate"] = {
                "active": active,
                "remaining_ms": max(0, int(round(float(a["deadline_sim_ms"]) - self.sim_time_ms))) if active else 0,
                **({"cmd": _plain(a["cmd"])} if active else {}),
            }
        if m.program is not None:
            out["program"] = m.program.runtime_state()
        return out

    # ------------------------------------------------------------------
    # Outputs: 20 Hz Poses, 50 Hz Binary Observations, 1 Hz Checkpoints
    # ------------------------------------------------------------------

    def suspension_joints(self, m: MachineRuntimeState) -> list[tuple[int, bool]]:
        """(qpos address, is_hinge) of the machine's suspension: passive hinge/slide joints that are
        limited or sprung. Hinges about a near-vertical axis are passive steering, not suspension.
        Read once from the built pose on a scratch MjData and cached."""
        cache = self.__dict__.setdefault("_susp_cache", {})
        hit = cache.get(m.spec.machine_id)
        if hit is not None:
            return hit
        scratch = mujoco.MjData(self.model)
        mujoco.mj_kinematics(self.model, scratch)
        r_root = scratch.xmat[m.root_body_id].reshape(3, 3)
        actuated = {int(self.model.actuator_trnid[a.index, 0]) for a in m.spec.actuators}
        bodies = set(m.link_body_ids)
        hinge, slide = int(mujoco.mjtJoint.mjJNT_HINGE), int(mujoco.mjtJoint.mjJNT_SLIDE)
        out: list[tuple[int, bool]] = []
        for j in range(self.model.njnt):
            jt = int(self.model.jnt_type[j])
            if jt not in (hinge, slide) or j in actuated or int(self.model.jnt_bodyid[j]) not in bodies:
                continue
            if not (bool(self.model.jnt_limited[j]) or float(self.model.jnt_stiffness[j]) > 0.0):
                continue
            if jt == hinge and abs(float((r_root.T @ scratch.xaxis[j])[2])) > 0.7:
                continue
            out.append((int(self.model.jnt_qposadr[j]), jt == hinge))
        cache[m.spec.machine_id] = out
        return out

    def machine_telemetry(self, m: MachineRuntimeState) -> dict[str, Any]:
        """Live proving telemetry: speed, tilt, power, per-wheel ground contact (terrain heightfield,
        rocks and SDF pieces: every static geom is on the world body), suspension travel (deg for
        hinges, m for slides), total wheel torque, payload and chassis ground contact."""
        d = self.data
        on_ground: set[int] = set()
        belly = False
        wheels = set(m.wheel_body_ids)
        for ci in range(int(d.ncon)):
            con = d.contact[ci]
            b1 = int(self.model.geom_bodyid[con.geom1])
            b2 = int(self.model.geom_bodyid[con.geom2])
            if b1 != 0 and b2 != 0:
                continue
            other = b2 if b1 == 0 else b1
            if other in wheels:
                on_ground.add(other)
            elif other == m.root_body_id:
                belly = True
        vel = d.qvel[m.root_qvel_adr: m.root_qvel_adr + 3]
        tilt_cos = _tilt_cos_from_zup_quat(d.qpos[m.root_qpos_adr + 3: m.root_qpos_adr + 7])
        susp = [round(math.degrees(float(d.qpos[adr])) if is_hinge else float(d.qpos[adr]), 3)
                for adr, is_hinge in self.suspension_joints(m)]
        torque = 0.0
        for slot, *_rest in m.wheel_drives:
            act = m.spec.actuators[slot]
            torque += abs(float(d.actuator_force[act.index]) * float(act.gear or 1.0))
        out: dict[str, Any] = {
            "speed_mps": round(math.hypot(float(vel[0]), float(vel[1])), 3),
            "tilt_deg": round(math.degrees(math.acos(max(-1.0, min(1.0, tilt_cos)))), 2),
            "power_w": round(float(m.last_power_w), 1),
            "wheel_contacts": [1 if b in on_ground else 0 for b in m.wheel_body_ids],
            "susp_travel": susp,
            "torque_nm": round(torque, 1),
            "payload_kg": round(float(m.excavation.committed_soil_kg + m.payload_soil_kg), 3),
            "belly_contact": belly,
        }
        if m.spec.scoop is not None:
            out["scoop_clearance_m"] = round(float(m.excavation.scoop_clearance_m), 4)
            out["scoop_breached"] = bool(m.excavation.scoop_breached)
        if m.spec.drills:
            out["drill_depth_m"] = round(float(m.excavation.drill_depth_m), 4)
            out["drill_active"] = bool(m.excavation.drill_active)
            out["drill_rpm"] = round(float(m.excavation.drill_rpm), 1)
        return out

    def get_pose_frame(self) -> dict[str, Any]:
        """Extract 20 Hz WebGL pose frame in site ADF Y-up coordinates (`design.links[]` order).

        Proving-ground bubbles (site `proving_*`) also carry per-machine `telemetry`; site
        bubbles send exactly the frame they always have.
        """
        proving = self.site.startswith("proving_")
        machines_out = []
        for m in self.machines:
            links_poses = []
            for bid in m.link_body_ids:
                p_adf = zup_vec_to_adf(self.data.xpos[bid])
                q_adf = zup_quat_to_adf(self.data.xquat[bid])
                links_poses.append(
                    [
                        round(p_adf[0], 5),
                        round(p_adf[1], 5),
                        round(p_adf[2], 5),
                        round(q_adf[0], 5),
                        round(q_adf[1], 5),
                        round(q_adf[2], 5),
                        round(q_adf[3], 5),
                    ]
                )
            entry = {
                "id": m.spec.machine_id,
                "link_ids": m.spec.link_ids,
                "links": links_poses,
                "status": m.status,
            }
            if proving:
                entry["telemetry"] = self.machine_telemetry(m)
            machines_out.append(entry)
        return {
            "type": "pose_frame",
            "bubble_id": self.bubble_id,
            "site": self.site,
            "tick": self.tick,
            "t_ms": self.t_world_ms,
            "machines": machines_out,
        }

    def get_observation_bytes(self, machine_id: str) -> bytes:
        """Encode 380-byte binary sensor observation frame for external ML client."""
        m = self.machines_by_id[machine_id]
        m.obs_seq += 1
        p_adf = zup_vec_to_adf(self.data.xpos[m.root_body_id])
        q_adf = zup_quat_to_adf(self.data.xquat[m.root_body_id])
        lv_zup = self.data.qvel[m.root_qvel_adr : m.root_qvel_adr + 3]
        av_zup = self.data.qvel[m.root_qvel_adr + 3 : m.root_qvel_adr + 6]
        acc_zup = self.data.qacc[m.root_qvel_adr : m.root_qvel_adr + 3]
        lv_adf = zup_vec_to_adf(lv_zup)
        av_adf = zup_vec_to_adf(av_zup)
        acc_adf = zup_vec_to_adf(acc_zup)

        joint_q = [float(self.data.qpos[adr]) for adr in m.actuator_qpos_adrs]
        joint_qd = [float(self.data.qvel[adr]) for adr in m.actuator_dof_adrs]
        yaw = _yaw_from_zup_quat(self.data.xquat[m.root_body_id])
        lidar_age = max(0.0, self.sim_time_ms - m.lidar_last_sim_ms)
        telemetry = [
            float(m.excavation.committed_soil_kg) + float(m.payload_soil_kg),
            m.last_power_w,
            m.cum_elec_j,
            m.cum_waste_heat_j,
            lidar_age,
            yaw,
            0.0,
            0.0,
        ]
        return encode_observation_frame(
            seq=m.obs_seq,
            sim_time_ms=float(self.t_world_ms),
            robot_slot=m.spec.slot,
            status=m.status,
            joint_count=len(joint_q),
            contact_flags=m.contact_flags,
            battery_mj=m.battery_mj,
            root_pos=p_adf,
            root_quat=q_adf,
            root_linvel=lv_adf,
            imu_angvel=av_adf,
            imu_accel=acc_adf,
            joint_q=joint_q,
            joint_qd=joint_qd,
            telemetry=telemetry,
            lidar_ranges=m.lidar_ranges,
        )

    def emit_checkpoint(self) -> tuple[dict[str, Any], dict[str, Any]]:
        """Emit authoritative 1 Hz `bubble_checkpoint` receipt + deterministic `replay_envelope`."""
        final_hash = self.compute_state_hash()
        machines_out = []
        for m in self.machines:
            elec_mJ = telescoping_delta_mj(m.ckpt_start_elec_j, m.cum_elec_j)
            waste_mJ = telescoping_delta_mj(m.ckpt_start_waste_heat_j, m.cum_waste_heat_j)
            m.ckpt_start_elec_j = m.cum_elec_j
            m.ckpt_start_waste_heat_j = m.cum_waste_heat_j

            p_adf = list(zup_vec_to_adf(self.data.xpos[m.root_body_id]))
            q_adf = list(zup_quat_to_adf(self.data.xquat[m.root_body_id]))
            joint_q = [float(self.data.qpos[adr]) for adr in m.actuator_qpos_adrs]

            machines_out.append(
                {
                    "id": m.spec.machine_id,
                    "elec_draw_mJ": int(elec_mJ),
                    "waste_heat_mJ": int(waste_mJ),
                    "root_pos": p_adf,
                    "root_quat": q_adf,
                    "joint_q": joint_q,
                    "status": m.status,
                    "payload": {"soil_kg": round(m.payload_soil_kg, 4)},
                    # The goal this second ran under, and how it stands: the server ends a
                    # program step on goal_reached, or on failure_reason with failure_detail.
                    "waypoint": list(m.waypoint_adf) if m.waypoint_adf is not None else None,
                    "goal_dig": bool(m.stock_dig),
                    "goal_reached": bool(m.goal_reached),
                    "failure_reason": m.failure_reason,
                    "failure_detail": dict(m.failure_detail),
                    "ext": {
                        "battery_mJ": int(round(m.battery_mj)),
                        "control_mode": m.control_mode,
                        "power_w": round(m.last_power_w, 3),
                        "soil_adjust_kg": round(float(m.soil_adjust_kg), 4),
                        **self._control_receipt_ext(m),
                    },
                }
            )

        receipt: dict[str, Any] = {
            "type": "bubble_checkpoint",
            "bubble_id": self.bubble_id,
            "arch": self.arch,
            "model_hash": self.model_hash,
            "tick_start": int(self.ckpt_tick_start),
            "tick_end": int(self.tick),
            "t_start_ms": int(self.ckpt_t_start_ms),
            "t_end_ms": int(self.t_world_ms),
            "initial_state_hash": self.ckpt_initial_state_hash,
            "final_state_hash": final_hash,
            "voxel_edits": list(self._pending_voxel_edits),
            "machines": machines_out,
            "ext": {
                "site": self.site,
                "terrain_patch_hash": self.terrain_patch_hash,
                "integrator": self.integrator,
                "mujoco_version": mujoco.__version__,
            },
        }

        envelope: dict[str, Any] = {
            "version": REPLAY_ENVELOPE_VERSION,
            "bubble_id": self.bubble_id,
            "site": self.site,
            "arch": self.arch,
            "model_hash": self.model_hash,
            "mujoco_version": mujoco.__version__,
            "integrator": self.integrator,
            "seed": self.seed,
            "terrain_patch_hash": self.terrain_patch_hash,
            "tick_start": int(self.ckpt_tick_start),
            "tick_end": int(self.tick),
            "t_start_ms": int(self.ckpt_t_start_ms),
            "t_end_ms": int(self.t_world_ms),
            "initial_state_hash": self.ckpt_initial_state_hash,
            "final_state_hash": final_hash,
            "control_log": list(self._window_control_log),
            "initial_snapshot": self._ckpt_initial_snapshot,
            "bubble_config": {
                "site": self.site,
                "center_adf": list(self._init_center_adf),
                "terrain_cfg": self._init_terrain_cfg,
                "machines": self._init_machines_cfg,
                **({"parked": self._init_parked} if self._init_parked else {}),
                "dt_s": self.dt_s,
                "motor_efficiency": self.motor_efficiency,
            },
        }

        # Advance checkpoint window atomically
        self.ckpt_tick_start = self.tick
        self.ckpt_t_start_ms = self.t_world_ms
        self.ckpt_initial_state_hash = final_hash
        self._ckpt_initial_snapshot = self.capture_snapshot()
        self._pending_voxel_edits.clear()
        self._window_control_log.clear()

        return receipt, envelope
