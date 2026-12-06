"""Headless MuJoCo 4.1 persistent Mars physics bubble engine (250 Hz / 50 Hz control / 20 Hz pose & lidar)."""

from __future__ import annotations

import hashlib
import math
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Sequence

import mujoco
import numpy as np

from lidar import FastLidar
from mjcf_builder import (
    ActuatorSpec,
    BubbleModelBundle,
    MachineModelSpec,
    TerrainPatch,
    build_bubble_model,
    build_terrain_patch,
)
from protocol import (
    CONTROL_MODES,
    DEFAULT_MOTOR_EFFICIENCY,
    PHYSICS_DEFAULTS,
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
    last_dig_sim_ms: float = -1e9
    contact_flags: int = 0
    obs_seq: int = 0


def _wrap_angle(a: float) -> float:
    return (a + math.pi) % (2.0 * math.pi) - math.pi


def _yaw_from_zup_quat(q: Sequence[float]) -> float:
    w, x, y, z = float(q[0]), float(q[1]), float(q[2]), float(q[3])
    return math.atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (y * y + z * z))


def _tilt_cos_from_zup_quat(q: Sequence[float]) -> float:
    w, x, y, z = float(q[0]), float(q[1]), float(q[2]), float(q[3])
    # Z component of body +Z axis in world Z-up frame
    return 1.0 - 2.0 * (x * x + y * y)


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
        self.terrain: TerrainPatch = build_terrain_patch(
            center_adf=center_adf,
            size_m=float(tcfg.get("size_m", 64.0)),
            grid=int(tcfg.get("grid", 65)),
            heights=tcfg.get("heights"),
            terrain_kind=str(tcfg.get("kind", "flat")),
            voxels=tcfg.get("voxels") or (),
        )
        self.bundle: BubbleModelBundle = build_bubble_model(
            machines_cfg,
            self.terrain,
            dt_s=self.dt_s,
            integrator=self.integrator,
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

            self.machines.append(m)
            self.machines_by_id[spec.machine_id] = m

        self._pending_voxel_edits: list[dict[str, Any]] = []
        self._window_control_log: list[dict[str, Any]] = []
        self.ckpt_initial_state_hash: str = self.compute_state_hash()
        self._ckpt_initial_snapshot: dict[str, Any] = self.capture_snapshot()

        # Perform initial lidar sweep at t=0
        self._refresh_lidar(force=True)

    # ------------------------------------------------------------------
    # State hashing & snapshots (Arch-pinned deterministic replay)
    # ------------------------------------------------------------------

    def compute_state_hash(self) -> str:
        """SHA-256 over qpos, qvel, act, cum_elec_J, cum_waste_heat_J, battery_mJ."""
        h = hashlib.sha256()
        h.update(np.ascontiguousarray(self.data.qpos, dtype="<f8").tobytes())
        h.update(np.ascontiguousarray(self.data.qvel, dtype="<f8").tobytes())
        h.update(np.ascontiguousarray(self.data.act, dtype="<f8").tobytes())
        accum = np.empty((len(self.machines), 3), dtype="<f8")
        for i, m in enumerate(self.machines):
            accum[i, 0] = m.cum_elec_j
            accum[i, 1] = m.cum_waste_heat_j
            accum[i, 2] = m.battery_mj
        h.update(accum.tobytes())
        return f"sha256:{h.hexdigest()}"

    def capture_snapshot(self) -> dict[str, Any]:
        """Capture exact deterministic state for checkpoint replay verification."""
        return {
            "qpos": self.data.qpos.astype(np.float64).tolist(),
            "qvel": self.data.qvel.astype(np.float64).tolist(),
            "act": self.data.act.astype(np.float64).tolist(),
            "time": float(self.data.time),
            "sim_time_ms": float(self.sim_time_ms),
            "t_world_ms": int(self.t_world_ms),
            "tick": int(self.tick),
            "substep_count": int(self.substep_count),
            "heights_m": self.terrain.heights_m.astype(np.float64).tolist(),
            "machines": [
                {
                    "id": m.spec.machine_id,
                    "control_mode": m.control_mode,
                    "battery_mJ": float(m.battery_mj),
                    "cum_elec_J": float(m.cum_elec_j),
                    "cum_waste_heat_J": float(m.cum_waste_heat_j),
                    "payload_soil_kg": float(m.payload_soil_kg),
                    "status": m.status,
                    "waypoint_adf": list(m.waypoint_adf) if m.waypoint_adf is not None else None,
                    "stock_dig": bool(m.stock_dig),
                    "ext_ctrl": list(m.ext_ctrl),
                    "ext_deadline_sim_ms": float(m.ext_deadline_sim_ms),
                    "ext_emergency_stop": bool(m.ext_emergency_stop),
                    "manual_cmd": dict(m.manual_cmd),
                    "last_power_w": float(m.last_power_w),
                }
                for m in self.machines
            ],
        }

    def restore_snapshot(self, snap: dict[str, Any]) -> None:
        """Restore exact deterministic state from a captured snapshot."""
        self.data.qpos[:] = np.asarray(snap["qpos"], dtype=np.float64)
        self.data.qvel[:] = np.asarray(snap["qvel"], dtype=np.float64)
        if len(snap.get("act", [])) == len(self.data.act):
            self.data.act[:] = np.asarray(snap["act"], dtype=np.float64)
        self.data.time = float(snap.get("time", 0.0))
        self.sim_time_ms = float(snap.get("sim_time_ms", 0.0))
        self.t_world_ms = int(snap.get("t_world_ms", self.t_world_ms))
        self.tick = int(snap.get("tick", 0))
        self.substep_count = int(snap.get("substep_count", 0))
        if "heights_m" in snap:
            self.terrain.heights_m[:] = np.asarray(snap["heights_m"], dtype=np.float64)
            self.model.hfield_data[:] = self.terrain.normalized_hfield_data()
        for m, ms in zip(self.machines, snap["machines"]):
            m.control_mode = ms["control_mode"]
            m.battery_mj = float(ms["battery_mJ"])
            m.cum_elec_j = float(ms["cum_elec_J"])
            m.cum_waste_heat_j = float(ms["cum_waste_heat_J"])
            m.ckpt_start_elec_j = m.cum_elec_j
            m.ckpt_start_waste_heat_j = m.cum_waste_heat_j
            m.payload_soil_kg = float(ms.get("payload_soil_kg", 0.0))
            m.status = ms.get("status", "ok")
            m.waypoint_adf = list(ms["waypoint_adf"]) if ms.get("waypoint_adf") is not None else None
            m.stock_dig = bool(ms.get("stock_dig", False))
            m.ext_ctrl = list(ms.get("ext_ctrl", [0.0] * len(m.spec.actuators)))
            m.ext_deadline_sim_ms = float(ms.get("ext_deadline_sim_ms", -1.0))
            m.ext_emergency_stop = bool(ms.get("ext_emergency_stop", False))
            m.manual_cmd = dict(ms.get("manual_cmd", {}))
            # Feeds the low-battery effort scale, so replays must start from the same value.
            m.last_power_w = float(ms.get("last_power_w", 0.0))
        mujoco.mj_forward(self.model, self.data)
        self.ckpt_tick_start = self.tick
        self.ckpt_t_start_ms = self.t_world_ms
        self.ckpt_initial_state_hash = self.compute_state_hash()
        self._ckpt_initial_snapshot = self.capture_snapshot()
        self._window_control_log.clear()
        self._pending_voxel_edits.clear()

    # ------------------------------------------------------------------
    # Control inputs & server updates
    # ------------------------------------------------------------------

    def set_control_mode(self, machine_id: str, mode: str, *, _record: bool = True) -> None:
        if mode not in CONTROL_MODES:
            raise ValueError(f"Unsupported control mode {mode!r}")
        m = self.machines_by_id.get(machine_id)
        if m is None:
            raise KeyError(f"Unknown machine {machine_id!r} in bubble {self.bubble_id}")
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
        if "control_mode" in msg and msg["control_mode"] in CONTROL_MODES:
            m.control_mode = msg["control_mode"]
        if _record:
            self._window_control_log.append(
                {
                    "tick": self.tick,
                    "op": "machine_update",
                    "machine_id": mid,
                    "battery_mJ": m.battery_mj,
                    "control_mode": m.control_mode,
                }
            )

    def apply_voxel_edit(self, edit: dict[str, Any], *, _record: bool = True) -> bool:
        """Apply incoming server->worker `bubble_voxel_edit` to live terrain heightfield."""
        op = edit.get("op")
        spec = edit.get("spec") or {}
        if "min" not in spec or "max" not in spec:
            return False
        changed = False
        if op == "dig":
            changed = self.terrain.carve_box_adf(spec["min"], spec["max"])
        elif op == "place":
            changed = self.terrain.place_box_adf(spec["min"], spec["max"])
        if changed:
            self.model.hfield_data[:] = self.terrain.normalized_hfield_data()
            self.terrain_patch_hash = self.terrain.compute_hash()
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

    def _compute_stock_firmware_targets(self, m: MachineRuntimeState) -> tuple[list[float], bool]:
        """Built-in PID waypoint/heading/digging controller using the same MuJoCo actuators."""
        pos_zup = self.data.qpos[m.root_qpos_adr : m.root_qpos_adr + 3]
        quat_zup = self.data.qpos[m.root_qpos_adr + 3 : m.root_qpos_adr + 7]
        pos_adf = zup_vec_to_adf(pos_zup)
        yaw_zup = _yaw_from_zup_quat(quat_zup)

        v_lin = 0.0
        omega = 0.0
        dig_active = False

        if m.waypoint_adf is not None:
            # Target in Z-up: (x_adf, -z_adf)
            tx_zup = m.waypoint_adf[0]
            ty_zup = -m.waypoint_adf[1]
            dx = tx_zup - float(pos_zup[0])
            dy = ty_zup - float(pos_zup[1])
            dist = math.hypot(dx, dy)
            if dist > 0.35:
                desired_yaw = math.atan2(dy, dx)
                yaw_err = _wrap_angle(desired_yaw - yaw_zup)
                omega = max(-1.2, min(1.2, 2.2 * yaw_err))
                heading_factor = max(0.0, math.cos(yaw_err))
                v_lin = min(1.8, 0.9 * dist) * heading_factor
                dig_active = m.stock_dig and dist < 6.0
            else:
                dig_active = m.stock_dig
        elif m.stock_dig:
            # Slow forward crawl while digging
            v_lin = 0.55
            dig_active = True

        r = max(0.1, m.spec.wheel_radius_m)
        half_track = 0.5 * m.spec.track_width_m
        # Differential drive wheel angular velocities (rad/s)
        w_left = (v_lin - omega * half_track) / r
        w_right = (v_lin + omega * half_track) / r

        targets: list[float] = []
        for act in m.spec.actuators:
            if act.role == "wheel_l":
                targets.append(w_left)
            elif act.role == "wheel_r":
                targets.append(w_right)
            elif act.role == "arm_boom":
                # Lower boom into regolith when digging, carry stowed otherwise
                targets.append(0.72 if dig_active else -0.35)
            elif act.role == "arm_scoop":
                targets.append(0.35 if dig_active else -0.45)
            else:
                targets.append(0.0)
        return targets, dig_active

    def _compute_manual_drive_targets(self, m: MachineRuntimeState) -> tuple[list[float], bool]:
        throttle = max(-1.0, min(1.0, float(m.manual_cmd.get("throttle", 0.0))))
        steer = max(-1.0, min(1.0, float(m.manual_cmd.get("steer", 0.0))))
        arm_pitch = float(m.manual_cmd.get("arm_pitch", -0.30))
        scoop_pitch = float(m.manual_cmd.get("scoop_pitch", m.manual_cmd.get("scoop_curl", -0.30)))
        dig_active = bool(m.manual_cmd.get("dig", 0.0) > 0.5)
        braking = bool(m.manual_cmd.get("brake", 0.0) > 0.5)

        # Brake holds the wheels at zero speed; the arm keeps following its command.
        v_lin = 0.0 if braking else throttle * 2.5
        omega = 0.0 if braking else steer * 1.4
        r = max(0.1, m.spec.wheel_radius_m)
        half_track = 0.5 * m.spec.track_width_m
        w_left = (v_lin - omega * half_track) / r
        w_right = (v_lin + omega * half_track) / r

        targets: list[float] = []
        for act in m.spec.actuators:
            if act.role == "wheel_l":
                targets.append(w_left)
            elif act.role == "wheel_r":
                targets.append(w_right)
            elif act.role == "arm_boom":
                targets.append(0.72 if dig_active else arm_pitch)
            elif act.role == "arm_scoop":
                targets.append(0.35 if dig_active else scoop_pitch)
            else:
                targets.append(0.0)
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
            return self._compute_manual_drive_targets(m)

        # Default: stock_firmware
        m.status = "tipped" if tipped else "ok"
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
        if not dig_active or m.scoop_body_id < 0:
            return
        # Rate-limit excavation bites to ~4 Hz per machine to keep checkpoint edits compact
        if self.sim_time_ms - m.last_dig_sim_ms < 250.0:
            return
        scoop_pos = self.data.xpos[m.scoop_body_id]
        scoop_rot = self.data.xmat[m.scoop_body_id].reshape(3, 3)
        # Transform scoop cutting edge tip into world Z-up frame
        scoop_tip_zup = scoop_pos + scoop_rot @ np.array([0.36, 0.0, -0.12], dtype=np.float64)
        ground_z = self.terrain.sample_height_zup(float(scoop_tip_zup[0]), float(scoop_tip_zup[1]))
        clearance = float(scoop_tip_zup[2]) - ground_z
        if clearance > 0.14:
            return

        # Excavate a 0.5m x bite_depth x 0.5m regolith bite in ADF Y-up coordinates
        scoop_adf = zup_vec_to_adf(scoop_tip_zup)
        bite_depth = min(0.22, max(0.08, 0.16 - clearance))
        half_w = 0.25
        y_top = ground_z + 0.05
        y_bot = ground_z - bite_depth
        bmin = [round(scoop_adf[0] - half_w, 3), round(y_bot, 3), round(scoop_adf[2] - half_w, 3)]
        bmax = [round(scoop_adf[0] + half_w, 3), round(y_top, 3), round(scoop_adf[2] + half_w, 3)]

        # machine_id names the actor whose land rights the server checks the bite against.
        edit = {"op": "dig", "spec": {"shape": "box", "min": bmin, "max": bmax}, "machine_id": m.spec.machine_id}
        if self.terrain.carve_box_adf(bmin, bmax):
            self.model.hfield_data[:] = self.terrain.normalized_hfield_data()
            self.terrain_patch_hash = self.terrain.compute_hash()
        self._pending_voxel_edits.append(edit)
        # Mars regolith bulk density ~1500 kg/m^3 -> small scoop bite ~2.5-6 kg
        vol_m3 = (2.0 * half_w) * (2.0 * half_w) * bite_depth * 0.12
        m.payload_soil_kg += round(vol_m3 * 1500.0, 4)
        m.last_dig_sim_ms = self.sim_time_ms

    def _update_contact_flags(self) -> None:
        for m in self.machines:
            m.contact_flags = 0
        for ci in range(int(self.data.ncon)):
            con = self.data.contact[ci]
            b1 = int(self.model.geom_bodyid[con.geom1])
            b2 = int(self.model.geom_bodyid[con.geom2])
            for m in self.machines:
                if b1 in m.link_body_ids or b2 in m.link_body_ids:
                    if b1 == 0 or b2 == 0:
                        m.contact_flags |= 1  # ground/voxel contact
                    if b1 == m.scoop_body_id or b2 == m.scoop_body_id:
                        m.contact_flags |= 2  # scoop contact
                    if b1 == m.root_body_id or b2 == m.root_body_id:
                        m.contact_flags |= 4  # chassis body contact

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

        # 2. Step MuJoCo 4.1 under implicitfast
        mujoco.mj_step(self.model, self.data)
        self.substep_count += 1
        self.sim_time_ms = self.substep_count * self.dt_s * 1000.0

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

            self._check_voxel_excavation(m, dig_active)

    def step_control_tick(self) -> None:
        """Advance one 50 Hz control tick (5 x 250 Hz MuJoCo substeps = 20 ms)."""
        for _ in range(self.substeps_per_tick):
            self.step_substep()
        self.tick += 1
        self.t_world_ms += int(round(self.substeps_per_tick * self.dt_s * 1000.0))
        self._update_contact_flags()
        self._refresh_lidar(force=False)

    # ------------------------------------------------------------------
    # Outputs: 20 Hz Poses, 50 Hz Binary Observations, 1 Hz Checkpoints
    # ------------------------------------------------------------------

    def get_pose_frame(self) -> dict[str, Any]:
        """Extract 20 Hz WebGL pose frame in site ADF Y-up coordinates (`design.links[]` order)."""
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
            machines_out.append(
                {
                    "id": m.spec.machine_id,
                    "link_ids": m.spec.link_ids,
                    "links": links_poses,
                    "status": m.status,
                }
            )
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
            m.payload_soil_kg,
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
                    "ext": {
                        "battery_mJ": int(round(m.battery_mj)),
                        "control_mode": m.control_mode,
                        "power_w": round(m.last_power_w, 3),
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
            "version": 1,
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
