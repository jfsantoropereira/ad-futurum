"""Ground-breaching scoop excavation, cylindrical drill bores, and resistive soil forces (Track D).

Implements:
- Geometry-derived scoop cutting edge (respecting primitive rotations) & validated rotary drill specs.
- Smooth bounded viscous + Coulomb soil resistance forces and drill cutting torque via `data.xfrc_applied`,
  accumulated per body with proportional force/moment scaling.
- Single canonical box & cylinder terrain carving routines shared by live excavation and `apply_voxel_edit`,
  clipped to edit bounds and `z_min` bedrock floor, with hopper capacity clamping (including `committed_soil_kg`).
- Positive drill actuator work gating so coasting/unpowered drills earn zero soil.
- Deterministic `ExcavationState` snapshot/restore/hashing for bit-identical replay.
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence

import mujoco
import numpy as np

from protocol import (
    DIG_BREACH_DEFAULTS,
    DRILL_LIMITS,
    adf_vec_to_zup,
    zup_vec_to_adf,
)

SOIL_DENSITY_KG_M3 = 1500.0
DEFAULT_HOPPER_SIZE_M = (1.0, 0.5, 1.0)  # Mirrors shared/v3/compat.js default hopper_bay size
EXCAVATION_RATE_LIMIT_MS = 250.0  # 4 Hz voxel edits per machine
MAX_SOIL_FORCE_N = 900.0
MAX_SOIL_TORQUE_NM = 400.0
MAX_DRILL_CUT_TORQUE_NM = 250.0
MIN_DRILL_ACTUATOR_POWER_W = 1.0
MIN_DRILL_VERTICAL_DOT = 0.5  # Within ~60 deg of vertical downward for vertical cylinder bore
DEG_TO_RAD = math.pi / 180.0


def _fnum(v: Any) -> float | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if math.isfinite(f) else None


def _vec3(v: Any, default: tuple[float, float, float] = (0.0, 0.0, 0.0)) -> tuple[float, float, float]:
    if isinstance(v, (list, tuple)) and len(v) >= 3:
        vals = [_fnum(v[i]) for i in range(3)]
        if all(x is not None for x in vals):
            return (float(vals[0]), float(vals[1]), float(vals[2]))  # type: ignore[arg-type]
    return default


def _unit_vec3(v: tuple[float, float, float], fallback: tuple[float, float, float]) -> tuple[float, float, float]:
    n = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    if n < 1e-8:
        return fallback
    return (v[0] / n, v[1] / n, v[2] / n)


def _quat_mul(
    q1: tuple[float, float, float, float],
    q2: tuple[float, float, float, float],
) -> tuple[float, float, float, float]:
    w1, x1, y1, z1 = q1
    w2, x2, y2, z2 = q2
    return (
        w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
        w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
        w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
        w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
    )


def _quat_conj(q: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    return (q[0], -q[1], -q[2], -q[3])


def _quat_rotate_vec(
    q: tuple[float, float, float, float],
    v: tuple[float, float, float],
) -> tuple[float, float, float]:
    w, x, y, z = q
    vx, vy, vz = v
    tx = 2.0 * (y * vz - z * vy)
    ty = 2.0 * (z * vx - x * vz)
    tz = 2.0 * (x * vy - y * vx)
    return (
        vx + w * tx + (y * tz - z * ty),
        vy + w * ty + (z * tx - x * tz),
        vz + w * tz + (x * ty - y * tx),
    )


def _euler_deg_to_quat_wxyz(rot_deg: Any) -> tuple[float, float, float, float]:
    rx, ry, rz = _vec3(rot_deg, (0.0, 0.0, 0.0))
    hx, hy, hz = 0.5 * rx * DEG_TO_RAD, 0.5 * ry * DEG_TO_RAD, 0.5 * rz * DEG_TO_RAD
    qx = (math.cos(hx), math.sin(hx), 0.0, 0.0)
    qy = (math.cos(hy), 0.0, math.sin(hy), 0.0)
    qz = (math.cos(hz), 0.0, 0.0, math.sin(hz))
    return _quat_mul(_quat_mul(qx, qy), qz)


@dataclass
class ScoopSpec:
    link_id: str
    body_name: str
    tip_local_zup: tuple[float, float, float]
    width_m: float = 0.50
    depth_m: float = 0.25
    body_id: int = -1


@dataclass
class DrillSpec:
    drill_id: str
    link_id: str
    body_name: str
    joint_name: str
    base_local_zup: tuple[float, float, float]
    axis_local_zup: tuple[float, float, float]
    tip_local_zup: tuple[float, float, float]
    radius_m: float = DRILL_LIMITS["default_radius_m"]
    length_m: float = DRILL_LIMITS["default_length_m"]
    body_id: int = -1
    joint_id: int = -1
    dof_adr: int = -1
    actuator_slot: int = -1
    actuator_index: int = -1
    max_effort_nm: float = 120.0


@dataclass
class ExcavationState:
    last_dig_sim_ms: float = -1e9
    last_drill_sim_ms: float = -1e9
    dig_phase: str = "idle"  # "idle" | "approaching" | "carving" | "drilling"
    scoop_clearance_m: float = 0.0
    scoop_breached: bool = False
    drill_depth_m: float = 0.0
    drill_active: bool = False
    drill_rpm: float = 0.0
    carved_volume_m3: float = 0.0
    drill_carved_volume_m3: float = 0.0
    drill_soil_kg: float = 0.0
    drill_work_j: float = 0.0
    committed_soil_kg: float = 0.0
    prev_tip_zup: list[float] | None = None
    prev_tip_sim_ms: float = -1e9

    def to_dict(self) -> dict[str, Any]:
        return {
            "last_dig_sim_ms": float(self.last_dig_sim_ms),
            "last_drill_sim_ms": float(self.last_drill_sim_ms),
            "dig_phase": str(self.dig_phase),
            "scoop_clearance_m": float(self.scoop_clearance_m),
            "scoop_breached": bool(self.scoop_breached),
            "drill_depth_m": float(self.drill_depth_m),
            "drill_active": bool(self.drill_active),
            "drill_rpm": float(self.drill_rpm),
            "carved_volume_m3": float(self.carved_volume_m3),
            "drill_carved_volume_m3": float(self.drill_carved_volume_m3),
            "drill_soil_kg": float(self.drill_soil_kg),
            "drill_work_j": float(self.drill_work_j),
            "committed_soil_kg": float(self.committed_soil_kg),
            "prev_tip_zup": [float(x) for x in self.prev_tip_zup] if self.prev_tip_zup is not None else None,
            "prev_tip_sim_ms": float(self.prev_tip_sim_ms),
        }

    def from_dict(self, raw: Mapping[str, Any] | None) -> None:
        if not isinstance(raw, Mapping):
            self.reset()
            return
        self.last_dig_sim_ms = float(raw.get("last_dig_sim_ms", -1e9))
        self.last_drill_sim_ms = float(raw.get("last_drill_sim_ms", -1e9))
        self.dig_phase = str(raw.get("dig_phase", "idle"))
        self.scoop_clearance_m = float(raw.get("scoop_clearance_m", 0.0))
        self.scoop_breached = bool(raw.get("scoop_breached", False))
        self.drill_depth_m = float(raw.get("drill_depth_m", 0.0))
        self.drill_active = bool(raw.get("drill_active", False))
        self.drill_rpm = float(raw.get("drill_rpm", 0.0))
        self.carved_volume_m3 = float(raw.get("carved_volume_m3", 0.0))
        self.drill_carved_volume_m3 = float(raw.get("drill_carved_volume_m3", 0.0))
        self.drill_soil_kg = float(raw.get("drill_soil_kg", 0.0))
        self.drill_work_j = float(raw.get("drill_work_j", 0.0))
        self.committed_soil_kg = max(0.0, float(raw.get("committed_soil_kg", self.committed_soil_kg)))
        pt = raw.get("prev_tip_zup")
        if isinstance(pt, (list, tuple)) and len(pt) == 3 and all(_fnum(x) is not None for x in pt):
            self.prev_tip_zup = [float(pt[0]), float(pt[1]), float(pt[2])]
        else:
            self.prev_tip_zup = None
        self.prev_tip_sim_ms = float(raw.get("prev_tip_sim_ms", -1e9))

    def reset(self, *, clear_committed: bool = False) -> None:
        self.last_dig_sim_ms = -1e9
        self.last_drill_sim_ms = -1e9
        self.dig_phase = "idle"
        self.scoop_clearance_m = 0.0
        self.scoop_breached = False
        self.drill_depth_m = 0.0
        self.drill_active = False
        self.drill_rpm = 0.0
        self.carved_volume_m3 = 0.0
        self.drill_carved_volume_m3 = 0.0
        self.drill_soil_kg = 0.0
        self.drill_work_j = 0.0
        if clear_committed:
            self.committed_soil_kg = 0.0
        self.prev_tip_zup = None
        self.prev_tip_sim_ms = -1e9

    def hash_into(self, hasher: Any) -> None:
        hasher.update(b"exc:")
        hasher.update(self.dig_phase.encode("utf-8"))
        hasher.update(
            struct.pack(
                "<dddddBBddddd",
                float(self.last_dig_sim_ms),
                float(self.last_drill_sim_ms),
                float(self.scoop_clearance_m),
                float(self.drill_depth_m),
                float(self.carved_volume_m3),
                1 if self.scoop_breached else 0,
                1 if self.drill_active else 0,
                float(self.drill_rpm),
                float(self.drill_carved_volume_m3),
                float(self.drill_soil_kg),
                float(self.drill_work_j),
                float(self.committed_soil_kg),
            )
        )
        if self.prev_tip_zup is not None:
            hasher.update(
                struct.pack(
                    "<dddd",
                    float(self.prev_tip_zup[0]),
                    float(self.prev_tip_zup[1]),
                    float(self.prev_tip_zup[2]),
                    float(self.prev_tip_sim_ms),
                )
            )


def _link_solid_surface_adf(
    link: dict[str, Any] | None,
    extract_prims_fn: Callable[[dict[str, Any] | None], list[dict[str, Any]]] | None,
) -> tuple[tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]] | None:
    """Compute rotated primitive AABB (bmin, bmax) and an on-surface front-bottom cutting point in ADF Y-up."""
    if not isinstance(link, dict) or extract_prims_fn is None:
        return None
    pts: list[tuple[float, float, float]] = []
    for solid in link.get("solids") or ():
        for prim in extract_prims_fn(solid.get("cad") if isinstance(solid, dict) else None):
            px, py, pz = prim.get("pos_adf", (0.0, 0.0, 0.0))
            q = prim.get("quat_adf", (1.0, 0.0, 0.0, 0.0))
            ptype = prim.get("type")
            local_pts: list[tuple[float, float, float]] = []
            if ptype == "box":
                sx, sy, sz = prim.get("size_adf", (0.3, 0.2, 0.4))
                hx, hy, hz = 0.5 * sx, 0.5 * sy, 0.5 * sz
                for sx_sign in (-1.0, 1.0):
                    for sy_sign in (-1.0, 1.0):
                        for sz_sign in (-1.0, 1.0):
                            local_pts.append((sx_sign * hx, sy_sign * hy, sz_sign * hz))
                # Include centered front-bottom edge midpoint on the box surface
                local_pts.append((hx, -hy, 0.0))
                local_pts.append((0.0, -hy, 0.0))
            elif ptype in ("cylinder", "capsule"):
                r = float(prim.get("radius", 0.15))
                hh = 0.5 * float(prim.get("height", 0.3))
                if ptype == "capsule":
                    local_pts.append((0.0, -(hh + r), 0.0))
                    local_pts.append((0.0, hh + r, 0.0))
                for y_end in (-hh, hh):
                    for k in range(8):
                        ang = k * (math.pi / 4.0)
                        local_pts.append((r * math.cos(ang), y_end, r * math.sin(ang)))
            else:
                r = float(prim.get("radius", 0.15))
                for vx, vy, vz in (
                    (1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1),
                    (0.7071, -0.7071, 0.0), (-0.7071, -0.7071, 0.0),
                ):
                    local_pts.append((r * vx, r * vy, r * vz))
            for lp in local_pts:
                rp = _quat_rotate_vec(q, lp)
                pts.append((px + rp[0], py + rp[1], pz + rp[2]))
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    zs = [p[2] for p in pts]
    bmin = (min(xs), min(ys), min(zs))
    bmax = (max(xs), max(ys), max(zs))
    z_mid = 0.5 * (bmin[2] + bmax[2])
    # Select an actual surface point maximizing front-bottom cutting edge reach (+x - y),
    # breaking ties toward the link's lateral centerline (z_mid) so the tip stays on the solid.
    best = max(pts, key=lambda p: (p[0] - p[1]) - 0.15 * abs(p[2] - z_mid))
    return (bmin, bmax, best)


def extract_scoop_spec(
    design: dict[str, Any],
    prefix: str,
    extract_prims_fn: Callable[[dict[str, Any] | None], list[dict[str, Any]]] | None = None,
) -> ScoopSpec | None:
    """Derive scoop cutting-edge local tip and dimensions from `scoop_edge` component + link solids."""
    components = design.get("components") or []
    links = design.get("links") or []
    link_map = {lk["id"]: lk for lk in links if isinstance(lk, dict) and isinstance(lk.get("id"), str)}
    comp = next((c for c in components if isinstance(c, dict) and c.get("type") == "scoop_edge"), None)
    if comp is None:
        return None
    link_id = comp.get("link")
    if not isinstance(link_id, str) or link_id not in link_map:
        return None
    surf = _link_solid_surface_adf(link_map.get(link_id), extract_prims_fn)
    bbox = (surf[0], surf[1]) if surf is not None else None

    if comp.get("pos") is not None:
        tip_adf = _vec3(comp.get("pos"))
    elif surf is not None:
        tip_adf = surf[2]
    else:
        tip_adf = (0.30, -0.10, 0.0)

    w_raw = _fnum(comp.get("width"))
    if w_raw is not None and w_raw > 0.0:
        width_m = max(0.15, min(2.5, w_raw))
    elif bbox is not None:
        width_m = max(0.15, min(2.5, bbox[1][2] - bbox[0][2]))
    else:
        width_m = 0.50

    d_raw = _fnum(comp.get("depth"))
    if d_raw is not None and d_raw > 0.0:
        depth_m = max(0.10, min(1.0, d_raw))
    elif bbox is not None:
        depth_m = max(0.10, min(1.0, bbox[1][0] - bbox[0][0]))
    else:
        depth_m = 0.25

    return ScoopSpec(
        link_id=link_id,
        body_name=f"{prefix}{link_id}",
        tip_local_zup=adf_vec_to_zup(tip_adf),
        width_m=width_m,
        depth_m=depth_m,
    )


def _joint_axis_in_target_link_adf(
    joints: Sequence[dict[str, Any]],
    spin_joint: dict[str, Any],
    target_link_id: str,
) -> tuple[float, float, float] | None:
    """Verify `target_link_id` lies in `spin_joint['child']`'s subtree and express the spin axis in `target_link_id`."""
    child_id = spin_joint.get("child")
    if not isinstance(child_id, str):
        return None
    parent_joint_by_child = {
        j["child"]: j
        for j in joints
        if isinstance(j, dict) and isinstance(j.get("child"), str) and isinstance(j.get("parent"), str)
    }
    chain: list[dict[str, Any]] = []
    cur = target_link_id
    visited: set[str] = set()
    while cur != child_id:
        if cur in visited or cur not in parent_joint_by_child:
            return None
        visited.add(cur)
        pj = parent_joint_by_child[cur]
        chain.append(pj)
        cur = str(pj["parent"])
    # Spin joint axis in spin_joint.child local ADF frame (matching mjcf_builder.py)
    qc_spin = _euler_deg_to_quat_wxyz(spin_joint.get("child_rot"))
    raw_axis = _unit_vec3(_vec3(spin_joint.get("axis"), (0.0, 1.0, 0.0)), (0.0, 1.0, 0.0))
    axis = _quat_rotate_vec(qc_spin, raw_axis)
    # Propagate down fixed/intermediate joints from spin_joint.child to target_link_id
    for pj in reversed(chain):
        qp = _euler_deg_to_quat_wxyz(pj.get("parent_rot"))
        qc = _euler_deg_to_quat_wxyz(pj.get("child_rot"))
        q_rel = _quat_mul(qp, _quat_conj(qc))
        axis = _quat_rotate_vec(_quat_conj(q_rel), axis)
    return _unit_vec3(axis, (0.0, 1.0, 0.0))


def extract_drill_specs(design: dict[str, Any], prefix: str) -> list[DrillSpec]:
    """Extract cylindrical `drill` components backed by authored rotary actuated joints driving the bit."""
    components = design.get("components") or []
    links = design.get("links") or []
    joints = design.get("joints") or []
    link_ids = {lk["id"] for lk in links if isinstance(lk, dict) and isinstance(lk.get("id"), str)}
    joint_by_id = {j["id"]: j for j in joints if isinstance(j, dict) and isinstance(j.get("id"), str)}

    specs: list[DrillSpec] = []
    for ci, comp in enumerate(components):
        if not isinstance(comp, dict) or comp.get("type") != "drill":
            continue
        link_id = comp.get("link")
        jid = comp.get("joint")
        if not isinstance(link_id, str) or link_id not in link_ids:
            continue
        if not isinstance(jid, str) or jid not in joint_by_id:
            continue
        j = joint_by_id[jid]
        # Must be an authored actuated rotary joint (reject fixed & prismatic joints)
        if j.get("type") not in ("revolute", "continuous") or not j.get("actuator"):
            continue
        axis_adf = _unit_vec3(_vec3(comp.get("axis"), (0.0, -1.0, 0.0)), (0.0, -1.0, 0.0))
        # Must actually spin the drill bit link and align with the drill axis
        j_axis_in_bit = _joint_axis_in_target_link_adf(joints, j, link_id)
        if j_axis_in_bit is None:
            continue
        align = abs(
            j_axis_in_bit[0] * axis_adf[0]
            + j_axis_in_bit[1] * axis_adf[1]
            + j_axis_in_bit[2] * axis_adf[2]
        )
        if align < 0.85:
            continue
        did = comp.get("id") if isinstance(comp.get("id"), str) and comp.get("id") else f"drill_{ci}"
        r_raw = _fnum(comp.get("radius"))
        radius_m = (
            max(float(DRILL_LIMITS["min_radius_m"]), min(float(DRILL_LIMITS["max_radius_m"]), r_raw))
            if r_raw is not None
            else float(DRILL_LIMITS["default_radius_m"])
        )
        l_raw = _fnum(comp.get("length"))
        length_m = (
            max(float(DRILL_LIMITS["min_length_m"]), min(float(DRILL_LIMITS["max_length_m"]), l_raw))
            if l_raw is not None
            else float(DRILL_LIMITS["default_length_m"])
        )
        base_adf = _vec3(comp.get("pos"), (0.0, 0.0, 0.0))
        base_z = adf_vec_to_zup(base_adf)
        axis_z = _unit_vec3(adf_vec_to_zup(axis_adf), (0.0, 0.0, -1.0))
        tip_z = (
            base_z[0] + axis_z[0] * length_m,
            base_z[1] + axis_z[1] * length_m,
            base_z[2] + axis_z[2] * length_m,
        )
        specs.append(
            DrillSpec(
                drill_id=did,
                link_id=link_id,
                body_name=f"{prefix}{link_id}",
                joint_name=f"{prefix}{jid}",
                base_local_zup=base_z,
                axis_local_zup=axis_z,
                tip_local_zup=tip_z,
                radius_m=radius_m,
                length_m=length_m,
            )
        )
    return specs


def extract_hopper_capacity_kg(design: dict[str, Any]) -> float | None:
    """Total hopper soil capacity (kg) from `hopper_bay` components, or None if design has none."""
    components = design.get("components") or []
    total = 0.0
    found = False
    for comp in components:
        if not isinstance(comp, dict) or comp.get("type") != "hopper_bay":
            continue
        found = True
        cap = _fnum(comp.get("capacity_kg"))
        if cap is not None and cap > 0.0:
            total += cap
            continue
        sz = comp.get("size")
        if isinstance(sz, (list, tuple)) and len(sz) >= 3:
            dims = [_fnum(sz[i]) for i in range(3)]
            if all(d is not None and d > 0.0 for d in dims):
                total += float(dims[0]) * float(dims[1]) * float(dims[2]) * SOIL_DENSITY_KG_M3  # type: ignore[arg-type]
                continue
        # Sizeless hopper_bay falls back to shared/v3/compat.js default [1, 0.5, 1] volume
        total += (
            DEFAULT_HOPPER_SIZE_M[0]
            * DEFAULT_HOPPER_SIZE_M[1]
            * DEFAULT_HOPPER_SIZE_M[2]
            * SOIL_DENSITY_KG_M3
        )
    return total if found and total > 0.0 else None


def excavation_tool_link_ids(
    design: dict[str, Any],
    *,
    scoop: ScoopSpec | None = None,
    drills: Sequence[DrillSpec] | None = None,
) -> set[str]:
    """Non-root, non-wheel links carrying an accepted `scoop_edge` or `drill` that should breach terrain."""
    links = design.get("links") or []
    components = design.get("components") or []
    if not links:
        return set()
    root_id = next((lk["id"] for lk in links if lk.get("root")), links[0]["id"])
    wheel_links = {
        c.get("link")
        for c in components
        if isinstance(c, dict) and c.get("type") == "wheel_drive" and isinstance(c.get("link"), str)
    }
    tools: set[str] = set()
    if scoop is not None or drills is not None:
        if scoop is not None and scoop.link_id != root_id and scoop.link_id not in wheel_links:
            tools.add(scoop.link_id)
        for d in drills or ():
            if d.link_id != root_id and d.link_id not in wheel_links:
                tools.add(d.link_id)
        return tools
    # Standalone fallback when called without pre-extracted specs
    s_spec = extract_scoop_spec(design, "")
    d_specs = extract_drill_specs(design, "")
    return excavation_tool_link_ids(design, scoop=s_spec, drills=d_specs)


def resolve_excavation_ids(model: mujoco.MjModel, machine_specs: Sequence[Any]) -> None:
    """Resolve compiled MuJoCo body/joint/dof/actuator IDs on every machine's `ScoopSpec` and `DrillSpec`."""
    for spec in machine_specs:
        scoop: ScoopSpec | None = getattr(spec, "scoop", None)
        if scoop is not None:
            scoop.body_id = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, scoop.body_name))
        for drill in getattr(spec, "drills", ()):
            drill.body_id = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, drill.body_name))
            jid = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, drill.joint_name))
            drill.joint_id = jid
            drill.dof_adr = int(model.jnt_dofadr[jid]) if jid >= 0 else -1
            for act in getattr(spec, "actuators", ()):
                if act.joint_name == drill.joint_name:
                    drill.actuator_slot = act.slot
                    drill.actuator_index = act.index
                    drill.max_effort_nm = max(5.0, float(act.max_effort))
                    break


def _body_point_velocity_world(
    model: mujoco.MjModel,
    data: mujoco.MjData,
    body_id: int,
    point_world: np.ndarray,
) -> np.ndarray:
    """World-frame linear velocity of `point_world` attached to `body_id`."""
    vel6 = np.zeros(6, dtype=np.float64)
    mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, body_id, vel6, 0)
    omega = vel6[:3]
    v_com = vel6[3:]
    r_arm = point_world - data.xipos[body_id]
    return v_com + np.cross(omega, r_arm)


def ground_height_at_tip(bubble: Any, tip_zup: np.ndarray) -> float | None:
    """Active terrain height under `tip_zup` (SDF mesh minus previous bites, or live heightfield)."""
    tx, ty = float(tip_zup[0]), float(tip_zup[1])
    if not (math.isfinite(tx) and math.isfinite(ty)):
        return None
    if bubble.terrain.sdf_owned_zup(tx, ty):
        return bubble._sdf_ground_at(tip_zup)
    return bubble.terrain.sample_height_zup(tx, ty)


def scoop_tip_world_zup(data: mujoco.MjData, scoop: ScoopSpec) -> np.ndarray:
    pos = data.xpos[scoop.body_id]
    rot = data.xmat[scoop.body_id].reshape(3, 3)
    return pos + rot @ np.asarray(scoop.tip_local_zup, dtype=np.float64)


def drill_world_frame_zup(
    data: mujoco.MjData,
    drill: DrillSpec,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    pos = data.xpos[drill.body_id]
    rot = data.xmat[drill.body_id].reshape(3, 3)
    base = pos + rot @ np.asarray(drill.base_local_zup, dtype=np.float64)
    axis = rot @ np.asarray(drill.axis_local_zup, dtype=np.float64)
    tip = pos + rot @ np.asarray(drill.tip_local_zup, dtype=np.float64)
    return base, axis, tip


def _accumulate_bounded_wrench(
    body_wrenches: dict[int, tuple[np.ndarray, np.ndarray]],
    data: mujoco.MjData,
    body_id: int,
    point_world: np.ndarray,
    force_world: np.ndarray,
    extra_torque_world: np.ndarray | None = None,
) -> None:
    """Accumulate finite tip force + lever-arm moment (scaled proportionally) plus optional pure torque."""
    if not (np.all(np.isfinite(point_world)) and np.all(np.isfinite(force_world))):
        return
    r_arm = point_world - data.xipos[body_id]
    if not np.all(np.isfinite(r_arm)):
        return
    moment = np.cross(r_arm, force_world)
    fnorm = float(np.linalg.norm(force_world))
    mnorm = float(np.linalg.norm(moment))
    scale = 1.0
    if fnorm > MAX_SOIL_FORCE_N:
        scale = min(scale, MAX_SOIL_FORCE_N / fnorm)
    if mnorm > MAX_SOIL_TORQUE_NM:
        scale = min(scale, MAX_SOIL_TORQUE_NM / mnorm)
    f_scaled = force_world * scale
    t_scaled = moment * scale
    if extra_torque_world is not None and np.all(np.isfinite(extra_torque_world)):
        enorm = float(np.linalg.norm(extra_torque_world))
        if enorm > MAX_DRILL_CUT_TORQUE_NM:
            extra_torque_world = extra_torque_world * (MAX_DRILL_CUT_TORQUE_NM / enorm)
        t_scaled = t_scaled + extra_torque_world
    if body_id not in body_wrenches:
        body_wrenches[body_id] = (f_scaled.copy(), t_scaled.copy())
    else:
        bf, bt = body_wrenches[body_id]
        bf += f_scaled
        bt += t_scaled


def apply_soil_resistance(bubble: Any) -> None:
    """Clear `data.xfrc_applied` and apply smooth bounded soil resistance & drill cutting torque."""
    model = bubble.model
    data = bubble.data
    dt = max(1e-4, float(bubble.dt_s))
    data.xfrc_applied[:] = 0.0

    has_tools = any(
        (m.spec.scoop is not None and m.spec.scoop.body_id >= 0) or bool(m.spec.drills)
        for m in bubble.machines
    )
    if not has_tools:
        return

    # Refresh kinematics & body velocities strictly from (qpos, qvel) so live stepping and
    # snapshot-restored replay produce bit-identical tip poses, velocities, and wrenches.
    mujoco.mj_kinematics(model, data)
    mujoco.mj_comPos(model, data)
    mujoco.mj_comVel(model, data)

    min_breach = float(DIG_BREACH_DEFAULTS["min_breach_m"])
    k_soil = float(DIG_BREACH_DEFAULTS["soil_resistance_n_per_m"])
    body_wrenches: dict[int, tuple[np.ndarray, np.ndarray]] = {}

    for m in bubble.machines:
        exc: ExcavationState = m.excavation
        scoop: ScoopSpec | None = m.spec.scoop
        if scoop is not None and scoop.body_id >= 0:
            tip = scoop_tip_world_zup(data, scoop)
            gz = ground_height_at_tip(bubble, tip)
            if gz is not None:
                clearance = float(tip[2]) - gz
                exc.scoop_clearance_m = clearance
                exc.scoop_breached = clearance <= -min_breach
                if clearance < 0.0:
                    pen = min(-clearance, 0.50)
                    v_tip = _body_point_velocity_world(model, data, scoop.body_id, tip)
                    speed = float(np.linalg.norm(v_tip))
                    m_eff = max(2.0, float(model.body_subtreemass[scoop.body_id]))
                    c_cap = 0.25 * m_eff / dt
                    w_scale = max(0.35, min(2.0, scoop.width_m))
                    c_drag = min(c_cap, k_soil * pen * w_scale * 0.16)
                    f_cut = min(k_soil * pen * w_scale * 0.25, 220.0)
                    drag_f = -c_drag * v_tip
                    if speed > 1e-6:
                        drag_f = drag_f - f_cut * (v_tip / (speed + 0.08))
                    f_up = min(k_soil * pen * 0.85, 650.0)
                    force = drag_f + np.array([0.0, 0.0, f_up], dtype=np.float64)
                    _accumulate_bounded_wrench(body_wrenches, data, scoop.body_id, tip, force)
            else:
                exc.scoop_clearance_m = 1.0
                exc.scoop_breached = False

        # Drill bit axial/lateral resistance + cutting torque around spin axis (drains H2 power)
        for drill in m.spec.drills:
            if drill.body_id < 0 or drill.dof_adr < 0:
                continue
            _base, _axis_w, tip = drill_world_frame_zup(data, drill)
            gz = ground_height_at_tip(bubble, tip)
            if gz is None:
                continue
            clearance = float(tip[2]) - gz
            if clearance >= 0.0:
                continue
            pen = min(-clearance, drill.length_m)
            v_tip = _body_point_velocity_world(model, data, drill.body_id, tip)
            speed = float(np.linalg.norm(v_tip))
            m_eff = max(1.5, float(model.body_subtreemass[drill.body_id]))
            c_cap = 0.22 * m_eff / dt
            r_scale = max(0.15, drill.radius_m * 3.0)
            c_drag = min(c_cap, k_soil * pen * r_scale * 0.45)
            force = -c_drag * v_tip
            if speed > 1e-6:
                f_cut = min(k_soil * pen * r_scale * 0.6, 300.0)
                force = force - f_cut * (v_tip / (speed + 0.08))
            f_up = min(k_soil * pen * 0.25, 220.0)
            force = force + np.array([0.0, 0.0, f_up], dtype=np.float64)

            omega_j = float(data.qvel[drill.dof_adr])
            extra_tau = None
            if abs(omega_j) > 1e-3 and drill.joint_id >= 0:
                tau_mag = min(
                    MAX_DRILL_CUT_TORQUE_NM,
                    0.55 * drill.max_effort_nm,
                    k_soil * pen * drill.radius_m * 0.45,
                )
                smooth_sign = omega_j / (abs(omega_j) + 0.25)
                j_axis_w = np.asarray(data.xaxis[drill.joint_id], dtype=np.float64)
                extra_tau = -smooth_sign * tau_mag * j_axis_w
            _accumulate_bounded_wrench(body_wrenches, data, drill.body_id, tip, force, extra_tau)

    # Apply clamped per-body totals so multiple tools on one body never exceed force/torque caps
    for bid, (bf, bt) in body_wrenches.items():
        if not (np.all(np.isfinite(bf)) and np.all(np.isfinite(bt))):
            continue
        fn = float(np.linalg.norm(bf))
        if fn > MAX_SOIL_FORCE_N:
            bf = bf * (MAX_SOIL_FORCE_N / fn)
        tn = float(np.linalg.norm(bt))
        if tn > MAX_SOIL_TORQUE_NM:
            bt = bt * (MAX_SOIL_TORQUE_NM / tn)
        data.xfrc_applied[bid, :3] = bf
        data.xfrc_applied[bid, 3:] = bt


def _cell_area(terrain: Any) -> float:
    dx = terrain.size_m / max(1, terrain.ncol - 1)
    dy = terrain.size_m / max(1, terrain.nrow - 1)
    return float(dx * dy)


def _nearest_cell_in_bounds(terrain: Any, x_zup: float, y_zup: float) -> tuple[int, int] | None:
    u, v = terrain._uv(x_zup, y_zup)
    if u < -0.5 or v < -0.5 or u > terrain.ncol - 0.5 or v > terrain.nrow - 0.5:
        return None
    c = int(max(0, min(terrain.ncol - 1, round(u))))
    r = int(max(0, min(terrain.nrow - 1, round(v))))
    return (r, c)


def validate_box_spec(spec: Mapping[str, Any]) -> tuple[list[float], list[float]] | None:
    bmin_raw = spec.get("min")
    bmax_raw = spec.get("max")
    if not (isinstance(bmin_raw, (list, tuple)) and isinstance(bmax_raw, (list, tuple))):
        return None
    if len(bmin_raw) < 3 or len(bmax_raw) < 3:
        return None
    bmin = [_fnum(bmin_raw[i]) for i in range(3)]
    bmax = [_fnum(bmax_raw[i]) for i in range(3)]
    if any(v is None for v in bmin) or any(v is None for v in bmax):
        return None
    lo = [min(float(bmin[i]), float(bmax[i])) for i in range(3)]  # type: ignore[arg-type]
    hi = [max(float(bmin[i]), float(bmax[i])) for i in range(3)]  # type: ignore[arg-type]
    if hi[0] - lo[0] <= 1e-6 or hi[1] - lo[1] <= 1e-6 or hi[2] - lo[2] <= 1e-6:
        return None
    return lo, hi


def validate_cylinder_spec(spec: Mapping[str, Any]) -> tuple[float, float, float, float, float] | None:
    x = _fnum(spec.get("x"))
    z = _fnum(spec.get("z"))
    r = _fnum(spec.get("radius"))
    y0 = _fnum(spec.get("y0"))
    y1 = _fnum(spec.get("y1"))
    if x is None or z is None or r is None or y0 is None or y1 is None:
        return None
    if r <= 1e-4 or r > 5.0:
        return None
    lo_y, hi_y = min(y0, y1), max(y0, y1)
    if hi_y - lo_y <= 1e-6:
        return None
    return x, z, r, lo_y, hi_y


def carve_box_honest(
    bubble: Any,
    bmin: Sequence[float],
    bmax: Sequence[float],
    *,
    footprint_area_m2: float | None = None,
) -> tuple[float, bool, bool]:
    """Canonical ADF Y-up box carve shared by live excavation and `apply_voxel_edit`.

    Strictly clips each removed column to `[max(z_min, y0), y1]`, clamps total honest volume
    to the geometric edit footprint * clipped depth, and returns `(vol_m3, hf_changed, sdf_changed)`.
    """
    t = bubble.terrain
    area = _cell_area(t)
    target_h = max(float(t.z_min), float(min(bmin[1], bmax[1])))
    top_h = float(max(bmin[1], bmax[1]))
    if target_h >= top_h - 1e-9:
        return 0.0, False, False

    masks = t._box_masks(bmin, bmax)
    cells: list[tuple[int, int]] = []
    if masks is not None:
        row_mask, col_mask = masks
        rows = np.nonzero(row_mask)[0].tolist()
        cols = np.nonzero(col_mask)[0].tolist()
        for r in rows:
            for c in cols:
                cells.append((int(r), int(c)))
    else:
        # Sub-cell coarse grid fallback (e.g., 0.5 m scoop on 1.0 m grid)
        cx_adf = 0.5 * (float(bmin[0]) + float(bmax[0]))
        cz_adf = 0.5 * (float(bmin[2]) + float(bmax[2]))
        rc = _nearest_cell_in_bounds(t, cx_adf, -cz_adf)
        if rc is not None:
            cells.append(rc)

    if not cells:
        return 0.0, False, False

    hf_changed = False
    sdf_changed = False
    vol_removed = 0.0
    max_dh = 0.0
    dug = t.sdf_dug_m
    sdf_mask = t.sdf_mask
    has_sdf = dug is not None and sdf_mask is not None and bool(t.sdf_owned_columns)
    xs = ys = None
    if has_sdf:
        cx, cy = t.center_zup
        xs = np.linspace(cx - t.half_m, cx + t.half_m, t.ncol)
        ys = np.linspace(cy - t.half_m, cy + t.half_m, t.nrow)

    for r, c in cells:
        if has_sdf and sdf_mask[r, c]:
            cur = float(dug[r, c])
            if not math.isfinite(cur):
                g = bubble._ray_ground(float(xs[c]), float(ys[r]), top_h + 0.5, max(2.5, top_h - target_h + 2.5))
                if g is None:
                    continue
                cur = float(g)
            new = min(cur, target_h)
            # Clip removed vertical thickness to [target_h, min(cur, top_h)]
            z_hi = min(cur, top_h)
            dh = max(0.0, z_hi - new)
            if cur - new > 1e-12:
                dug[r, c] = new
                sdf_changed = True
                if dh > 1e-12:
                    vol_removed += dh * area
                    if dh > max_dh:
                        max_dh = dh
        else:
            cur = float(t.heights_m[r, c])
            new = min(cur, target_h)
            z_hi = min(cur, top_h)
            dh = max(0.0, z_hi - new)
            if cur - new > 1e-12:
                t.heights_m[r, c] = new
                hf_changed = True
                if dh > 1e-12:
                    vol_removed += dh * area
                    if dh > max_dh:
                        max_dh = dh

    if hf_changed:
        bubble.model.hfield_data[:] = t.normalized_hfield_data()
    if hf_changed or sdf_changed:
        bubble.terrain_patch_hash = t.compute_hash()
    if vol_removed <= 1e-12:
        return 0.0, hf_changed, sdf_changed
    bx = abs(float(bmax[0]) - float(bmin[0]))
    bz = abs(float(bmax[2]) - float(bmin[2]))
    fp_area = float(footprint_area_m2) if (footprint_area_m2 is not None and footprint_area_m2 > 0.0) else max(1e-6, bx * bz)
    honest_vol = min(vol_removed, fp_area * min(max_dh, max(0.0, top_h - target_h)))
    return float(honest_vol), hf_changed, sdf_changed


_WORLD_VOXEL_M = 0.25
_WORLD_VOXEL_VOL_M3 = _WORLD_VOXEL_M ** 3
_WORLD_SDF_BAND_M = 0.5
_WORLD_SDF_SCALE = 127.0
_WORLD_Q_PER_M = _WORLD_SDF_SCALE / _WORLD_SDF_BAND_M


def _world_quantize_sdf(d: float) -> int:
    q = int(math.floor(d * _WORLD_Q_PER_M + 0.5))
    if q < -127:
        return -127
    if q > 127:
        return 127
    return q


def _world_occupancy(q: int) -> float:
    o = 0.5 - float(q) / (_WORLD_Q_PER_M * _WORLD_VOXEL_M)
    if o <= 0.0:
        return 0.0
    if o >= 1.0:
        return 1.0
    return o


def _world_cylinder_voxel_volume_m3(
    terrain: Any,
    x_adf: float,
    z_adf: float,
    r_m: float,
    y0_adf: float,
    y1_adf: float,
) -> float:
    """Upper bound on volume `shared/voxels.js` `digRegion(cylinder)` removes on the 0.25 m lattice."""
    m = _WORLD_VOXEL_M
    band = _WORLD_SDF_BAND_M
    vx0 = int(math.ceil((x_adf - r_m - band) / m))
    vx1 = int(math.floor((x_adf + r_m + band) / m))
    vz0 = int(math.ceil((z_adf - r_m - band) / m))
    vz1 = int(math.floor((z_adf + r_m + band) / m))
    vy0 = int(math.ceil((y0_adf - band) / m))
    vy1 = int(math.floor((y1_adf + band) / m))
    if vx0 > vx1 or vz0 > vz1 or vy0 > vy1:
        return 0.0
    vol = 0.0
    for vz in range(vz0, vz1 + 1):
        pz = vz * m
        dz = pz - z_adf
        for vx in range(vx0, vx1 + 1):
            px = vx * m
            da = math.hypot(px - x_adf, dz) - r_m
            if da >= band:
                continue
            surf_h = float(terrain.sample_surface_zup(px, -pz))
            for vy in range(vy0, vy1 + 1):
                py = vy * m
                db = max(y0_adf - py, py - y1_adf)
                b = math.hypot(max(da, 0.0), max(db, 0.0)) + min(max(da, db), 0.0)
                if b >= band:
                    continue
                bq = _world_quantize_sdf(b)
                cur_q = _world_quantize_sdf(py - surf_h)
                nq = max(cur_q, -bq)
                if nq > cur_q:
                    taken = _world_occupancy(cur_q) - _world_occupancy(nq)
                    if taken > 0.0:
                        vol += taken * _WORLD_VOXEL_VOL_M3
    return vol


def carve_cylinder_honest(
    bubble: Any,
    x_adf: float,
    z_adf: float,
    radius_m: float,
    y0_adf: float,
    y1_adf: float,
) -> tuple[float, bool, bool]:
    """Canonical vertical cylindrical borehole carve in ADF Y-up, returning `(honest_vol_m3, hf_changed, sdf_changed)`."""
    t = bubble.terrain
    area = _cell_area(t)
    r_m = max(0.01, float(radius_m))
    target_h = max(float(t.z_min), float(min(y0_adf, y1_adf)))
    top_h = float(max(y0_adf, y1_adf))
    if target_h >= top_h - 1e-9:
        return 0.0, False, False

    # Never carve or credit a narrow/shallow borehole that removes zero world voxels on the 0.25 m lattice.
    world_vol_cap = _world_cylinder_voxel_volume_m3(t, float(x_adf), float(z_adf), r_m, target_h, top_h)
    if world_vol_cap <= 1e-12:
        return 0.0, False, False

    x_zup, y_zup = float(x_adf), -float(z_adf)
    cx, cy = t.center_zup
    xs = np.linspace(cx - t.half_m, cx + t.half_m, t.ncol)
    ys = np.linspace(cy - t.half_m, cy + t.half_m, t.nrow)

    dx2 = (xs - x_zup) ** 2
    dy2 = (ys - y_zup) ** 2
    dist2 = dy2[:, None] + dx2[None, :]
    in_cyl = dist2 <= (r_m * r_m)
    rows, cols = np.nonzero(in_cyl)
    cells = [(int(r), int(c)) for r, c in zip(rows.tolist(), cols.tolist())]
    if not cells:
        rc = _nearest_cell_in_bounds(t, x_zup, y_zup)
        if rc is not None:
            cells.append(rc)
    if not cells:
        return 0.0, False, False

    hf_changed = False
    sdf_changed = False
    vol_removed = 0.0
    max_dh = 0.0
    dug = t.sdf_dug_m
    sdf_mask = t.sdf_mask
    has_sdf = dug is not None and sdf_mask is not None and bool(t.sdf_owned_columns)

    for r, c in cells:
        if has_sdf and sdf_mask[r, c]:
            cur = float(dug[r, c])
            if not math.isfinite(cur):
                g = bubble._ray_ground(float(xs[c]), float(ys[r]), top_h + 0.5, max(2.5, top_h - target_h + 2.5))
                if g is None:
                    continue
                cur = float(g)
            new = min(cur, target_h)
            z_hi = min(cur, top_h)
            dh = max(0.0, z_hi - new)
            if cur - new > 1e-12:
                dug[r, c] = new
                sdf_changed = True
                if dh > 1e-12:
                    vol_removed += dh * area
                    if dh > max_dh:
                        max_dh = dh
        else:
            cur = float(t.heights_m[r, c])
            new = min(cur, target_h)
            z_hi = min(cur, top_h)
            dh = max(0.0, z_hi - new)
            if cur - new > 1e-12:
                t.heights_m[r, c] = new
                hf_changed = True
                if dh > 1e-12:
                    vol_removed += dh * area
                    if dh > max_dh:
                        max_dh = dh

    if hf_changed:
        bubble.model.hfield_data[:] = t.normalized_hfield_data()
    if hf_changed or sdf_changed:
        bubble.terrain_patch_hash = t.compute_hash()
    if vol_removed <= 1e-12:
        return 0.0, hf_changed, sdf_changed
    cyl_area = math.pi * r_m * r_m
    honest_vol = min(vol_removed, world_vol_cap, cyl_area * min(max_dh, max(0.0, top_h - target_h)))
    return float(honest_vol), hf_changed, sdf_changed


def _credit_soil(m: Any, vol_m3: float) -> float:
    if vol_m3 <= 1e-12:
        return 0.0
    raw_kg = vol_m3 * SOIL_DENSITY_KG_M3
    cap = getattr(m.spec, "hopper_capacity_kg", None)
    if cap is not None:
        committed = float(getattr(m.excavation, "committed_soil_kg", 0.0))
        room = max(0.0, float(cap) - (committed + float(m.payload_soil_kg)))
        credited = min(raw_kg, room)
        # Round DOWN to 4 decimal places so rounding can never exceed hopper capacity
        credited = math.floor(credited * 1e4) / 1e4
    else:
        credited = round(raw_kg, 4)
    if credited > 0.0:
        m.payload_soil_kg = round(float(m.payload_soil_kg) + credited, 4)
    return credited


def step_scoop_excavation(bubble: Any, m: Any, dig_active: bool) -> None:
    """Honest ground-breaching scoop excavation (requires breach <= -min_breach_m, sweep, and real volume)."""
    exc: ExcavationState = m.excavation
    scoop: ScoopSpec | None = m.spec.scoop
    if scoop is None or scoop.body_id < 0:
        exc.scoop_breached = False
        if not exc.drill_active:
            exc.dig_phase = "idle"
        return

    tip_zup = scoop_tip_world_zup(bubble.data, scoop)
    gz = ground_height_at_tip(bubble, tip_zup)
    min_breach = float(DIG_BREACH_DEFAULTS["min_breach_m"])
    min_sweep = float(DIG_BREACH_DEFAULTS["min_sweep_speed_mps"])
    max_bite = float(DIG_BREACH_DEFAULTS["max_bite_depth_m"])

    if gz is None:
        exc.scoop_clearance_m = 1.0
        exc.scoop_breached = False
        exc.prev_tip_zup = [float(tip_zup[0]), float(tip_zup[1]), float(tip_zup[2])]
        exc.prev_tip_sim_ms = float(bubble.sim_time_ms)
        return

    clearance = float(tip_zup[2]) - gz
    exc.scoop_clearance_m = clearance
    breached = clearance <= -min_breach
    exc.scoop_breached = breached

    # Compute tip sweep/plunge speed from both MuJoCo body velocity and tip displacement
    v_inst = float(np.linalg.norm(_body_point_velocity_world(bubble.model, bubble.data, scoop.body_id, tip_zup)))
    v_disp = 0.0
    if exc.prev_tip_zup is not None:
        dt_s = (float(bubble.sim_time_ms) - float(exc.prev_tip_sim_ms)) / 1000.0
        if dt_s > 1e-6:
            d_tip = tip_zup - np.asarray(exc.prev_tip_zup, dtype=np.float64)
            v_disp = float(np.linalg.norm(d_tip)) / dt_s
    sweep_speed = max(v_inst, v_disp)

    if not dig_active:
        exc.prev_tip_zup = [float(tip_zup[0]), float(tip_zup[1]), float(tip_zup[2])]
        exc.prev_tip_sim_ms = float(bubble.sim_time_ms)
        if not exc.drill_active:
            exc.dig_phase = "idle"
        return

    if not breached:
        exc.dig_phase = "approaching"
        exc.prev_tip_zup = [float(tip_zup[0]), float(tip_zup[1]), float(tip_zup[2])]
        exc.prev_tip_sim_ms = float(bubble.sim_time_ms)
        return

    # Rate-limit excavation bites to 4 Hz
    if float(bubble.sim_time_ms) - float(exc.last_dig_sim_ms) < EXCAVATION_RATE_LIMIT_MS:
        return

    # Update prev_tip snapshot at the 4 Hz gate so slow crawls accumulate clean displacement
    exc.prev_tip_zup = [float(tip_zup[0]), float(tip_zup[1]), float(tip_zup[2])]
    exc.prev_tip_sim_ms = float(bubble.sim_time_ms)

    if sweep_speed < min_sweep:
        exc.dig_phase = "approaching"
        return

    scoop_adf = zup_vec_to_adf(tip_zup)
    pen = -clearance
    bite_depth = min(max_bite, max(min_breach, pen))
    half_w = max(0.12, min(0.75, 0.5 * scoop.width_m))
    half_d = max(0.10, min(0.50, 0.5 * scoop.depth_m))
    y_top = gz + 0.30
    y_bot = max(float(bubble.terrain.z_min), gz - bite_depth)
    if y_bot >= gz - 1e-6:
        exc.dig_phase = "approaching"
        return

    # Construct canonical rounded edit FIRST and carve using the exact same coordinates
    bmin = [round(scoop_adf[0] - half_d, 4), round(y_bot, 4), round(scoop_adf[2] - half_w, 4)]
    bmax = [round(scoop_adf[0] + half_d, 4), round(y_top, 4), round(scoop_adf[2] + half_w, 4)]

    vol_m3, hf_changed, sdf_changed = carve_box_honest(
        bubble,
        bmin,
        bmax,
        footprint_area_m2=(bmax[0] - bmin[0]) * (bmax[2] - bmin[2]),
    )
    if vol_m3 <= 1e-9 or not (hf_changed or sdf_changed):
        exc.dig_phase = "approaching"
        return

    edit = {
        "op": "dig",
        "spec": {"shape": "box", "min": bmin, "max": bmax},
        "machine_id": m.spec.machine_id,
    }
    bubble._pending_voxel_edits.append(edit)
    _credit_soil(m, vol_m3)
    exc.carved_volume_m3 += vol_m3
    exc.last_dig_sim_ms = float(bubble.sim_time_ms)
    exc.dig_phase = "carving"


def step_drill_excavation(bubble: Any, m: Any, *, powered: bool = True) -> None:
    """Honest cylindrical drill bore excavation requiring rotary spin, positive drill motor work, and breach."""
    exc: ExcavationState = m.excavation
    drills: Sequence[DrillSpec] = getattr(m.spec, "drills", ())
    if not drills:
        exc.drill_active = False
        exc.drill_rpm = 0.0
        return

    min_breach = float(DIG_BREACH_DEFAULTS["min_breach_m"])
    min_rpm = float(DIG_BREACH_DEFAULTS["min_drill_rpm"])
    dt_s = max(1e-4, float(bubble.dt_s))
    any_active = False
    max_rpm = 0.0

    for drill in drills:
        if drill.body_id < 0 or drill.dof_adr < 0 or drill.actuator_index < 0:
            continue
        omega_signed = float(bubble.data.qvel[drill.dof_adr])
        omega = abs(omega_signed)
        rpm = omega * 60.0 / (2.0 * math.pi)
        if rpm > max_rpm:
            max_rpm = rpm
        if not powered or rpm < min_rpm:
            continue

        # Gate drilling on positive mechanical drive work by this drill's own actuator (no free coasting!)
        tau_act = float(bubble.data.actuator_force[drill.actuator_index])
        gear = float(bubble.model.actuator_gear[drill.actuator_index, 0])
        act_power_w = tau_act * gear * omega_signed
        if not math.isfinite(act_power_w) or act_power_w < MIN_DRILL_ACTUATOR_POWER_W:
            continue

        _base, axis_w, tip_zup = drill_world_frame_zup(bubble.data, drill)
        axis_norm = float(np.linalg.norm(axis_w))
        if axis_norm < 1e-6 or (float(axis_w[2]) / axis_norm) > -MIN_DRILL_VERTICAL_DOT:
            # Drill bit must be oriented downward to bore a vertical cylindrical shaft
            continue

        gz = ground_height_at_tip(bubble, tip_zup)
        if gz is None:
            continue
        clearance = float(tip_zup[2]) - gz
        if clearance > -min_breach:
            continue

        any_active = True
        exc.dig_phase = "drilling"
        exc.drill_work_j += act_power_w * dt_s

        tx, ty = float(tip_zup[0]), float(tip_zup[1])
        if bubble.terrain.sdf_owned_zup(tx, ty):
            raw_surf = bubble._ray_ground(
                tx, ty, float(tip_zup[2]) + max(1.0, drill.length_m + 0.5), max(3.5, drill.length_m + 2.5)
            )
            surface_z = float(raw_surf) if raw_surf is not None else float(gz)
        else:
            surface_z = bubble.terrain.sample_surface_zup(tx, ty)
        total_depth = min(drill.length_m, max(0.0, surface_z - float(tip_zup[2])))
        if total_depth > exc.drill_depth_m:
            exc.drill_depth_m = total_depth

        if float(bubble.sim_time_ms) - float(exc.last_drill_sim_ms) < EXCAVATION_RATE_LIMIT_MS:
            continue

        # Target borehole floor capped by both drill bit length below original surface and terrain z_min
        max_floor_by_len = surface_z - drill.length_m
        desired_floor = max(float(bubble.terrain.z_min), max_floor_by_len, float(tip_zup[2]))
        if desired_floor >= gz - 1e-6:
            continue

        # Construct canonical rounded cylinder spec FIRST, then carve with those EXACT values
        tip_adf = zup_vec_to_adf(tip_zup)
        y_top = gz + 0.30
        spec = {
            "shape": "cylinder",
            "x": round(tip_adf[0], 4),
            "z": round(tip_adf[2], 4),
            "radius": round(drill.radius_m, 4),
            "y0": round(desired_floor, 4),
            "y1": round(y_top, 4),
        }
        if spec["y0"] >= gz - 1e-6:
            continue

        vol_m3, hf_changed, sdf_changed = carve_cylinder_honest(
            bubble,
            spec["x"],
            spec["z"],
            spec["radius"],
            spec["y0"],
            spec["y1"],
        )
        if vol_m3 <= 1e-9 or not (hf_changed or sdf_changed):
            continue

        edit = {
            "op": "dig",
            "spec": spec,
            "machine_id": m.spec.machine_id,
        }
        bubble._pending_voxel_edits.append(edit)
        credited = _credit_soil(m, vol_m3)
        exc.carved_volume_m3 += vol_m3
        exc.drill_carved_volume_m3 += vol_m3
        exc.drill_soil_kg = round(exc.drill_soil_kg + credited, 4)
        exc.last_drill_sim_ms = float(bubble.sim_time_ms)

    exc.drill_active = any_active
    exc.drill_rpm = max_rpm


def step_machine_excavation(bubble: Any, m: Any, dig_active: bool, *, powered: bool = True) -> None:
    """Run scoop + drill excavation for one machine after `mj_step`."""
    step_scoop_excavation(bubble, m, dig_active and powered)
    step_drill_excavation(bubble, m, powered=powered)
