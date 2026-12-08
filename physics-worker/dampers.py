"""Sprung-mass suspension auto-damping and attachable/tunable dampers (Track C).

Implements:
- Track C.1: Automatic sprung-mass critical damping (`DEFAULT_SUSPENSION_DAMPING_RATIO = 0.65`)
  on passive sprung suspension joints that omit `joint_damping` (while respecting explicit `0`).
- Track C.2: Mode A (passive joint damper) and Mode B (point-to-point spatial `<tendon>`)
  MJCF XML emission and metadata extraction.
- Track C.3: Canonical runtime damping mutation (`model.dof_damping` / `model.tendon_damping`),
  snapshot/restore, and deterministic state hashing.
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

import mujoco

from protocol import (
    DAMPER_LIMITS,
    DEFAULT_SUSPENSION_DAMPING_RATIO,
    adf_vec_to_zup,
)

DEG_TO_RAD = math.pi / 180.0
DEFAULT_GEOM_DENSITY_KG_M3 = 1000.0  # MuJoCo default density when <inertial> is omitted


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


def _euler_deg_to_quat_wxyz(rot_deg: Sequence[float]) -> tuple[float, float, float, float]:
    rx = float(rot_deg[0]) * DEG_TO_RAD
    ry = float(rot_deg[1]) * DEG_TO_RAD
    rz = float(rot_deg[2]) * DEG_TO_RAD
    cx, sx = math.cos(rx * 0.5), math.sin(rx * 0.5)
    cy, sy = math.cos(ry * 0.5), math.sin(ry * 0.5)
    cz, sz = math.cos(rz * 0.5), math.sin(rz * 0.5)
    w = cx * cy * cz - sx * sy * sz
    x = sx * cy * cz + cx * sy * sz
    y = cx * sy * cz - sx * cy * sz
    z = cx * cy * sz + sx * sy * cz
    n = math.sqrt(w * w + x * x + y * y + z * z) or 1.0
    return (w / n, x / n, y / n, z / n)


def _quat_conj(q: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    return (q[0], -q[1], -q[2], -q[3])


def _quat_mul(
    a: tuple[float, float, float, float],
    b: tuple[float, float, float, float],
) -> tuple[float, float, float, float]:
    aw, ax, ay, az = a
    bw, bx, by, bz = b
    return (
        aw * bw - ax * bx - ay * by - az * bz,
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
    )


def _quat_rotate_vec(q: tuple[float, float, float, float], v: tuple[float, float, float]) -> tuple[float, float, float]:
    qv = (0.0, float(v[0]), float(v[1]), float(v[2]))
    res = _quat_mul(_quat_mul(q, qv), _quat_conj(q))
    return (res[1], res[2], res[3])


@dataclass
class DamperSpec:
    damper_id: str
    mode: str  # "joint" (Mode A) | "tendon" (Mode B)
    target_name: str  # prefixed MuJoCo joint name (Mode A) or spatial tendon name (Mode B)
    min_damping: float
    max_damping: float
    default_damping: float
    base_joint_damping: float = 0.0  # Mode A only: authored passive joint_damping underneath damper
    stiffness: float = 0.0
    dof_adr: int = -1  # Mode A resolved index into model.dof_damping
    tendon_id: int = -1  # Mode B resolved index into model.tendon_damping


@dataclass
class DamperBuildPlan:
    specs: list[DamperSpec] = field(default_factory=list)
    mode_a_joint_ids: set[str] = field(default_factory=set)
    joint_damping_add: dict[str, float] = field(default_factory=dict)
    joint_stiffness_add: dict[str, float] = field(default_factory=dict)
    sites_by_link: dict[str, list[str]] = field(default_factory=dict)
    tendon_xml: str = ""


def _estimate_prim_volume(prim: dict[str, Any]) -> float:
    ptype = prim.get("type")
    if ptype == "box":
        sx, sy, sz = prim.get("size_adf", (0.5, 0.2, 0.5))
        return max(0.0, float(sx) * float(sy) * float(sz))
    if ptype == "cylinder":
        r = float(prim.get("radius", 0.2))
        h = float(prim.get("height", 0.2))
        return math.pi * r * r * h
    if ptype == "capsule":
        r = float(prim.get("radius", 0.1))
        h = float(prim.get("height", 0.4))
        cyl_h = max(0.0, h - 2.0 * r)
        return math.pi * r * r * cyl_h + (4.0 / 3.0) * math.pi * (r ** 3)
    r = float(prim.get("radius", 0.2))
    return (4.0 / 3.0) * math.pi * (r ** 3)


def _estimate_link_mass_kg(
    link: dict[str, Any],
    physics_by_link: Mapping[str, dict[str, Any]],
    extract_prims_fn: Callable[[dict[str, Any] | None], list[dict[str, Any]]] | None,
) -> float:
    lp = physics_by_link.get(link["id"])
    if isinstance(lp, dict):
        m = _fnum(lp.get("mass_kg"))
        if m is not None and m > 0.0:
            return m
    if extract_prims_fn is None:
        return 0.0
    vol = 0.0
    for solid in link.get("solids") or ():
        for prim in extract_prims_fn(solid.get("cad") if isinstance(solid, dict) else None):
            vol += _estimate_prim_volume(prim)
    return vol * DEFAULT_GEOM_DENSITY_KG_M3


def _fk_poses_and_pivots(
    design: dict[str, Any],
) -> tuple[
    dict[str, tuple[tuple[float, float, float], tuple[float, float, float, float]]],
    dict[str, tuple[tuple[float, float, float], tuple[float, float, float]]],
    dict[str, list[str]],
]:
    """Compute q=0 link poses, joint pivot/axis in root ADF frame, and child-link adjacency."""
    links = design.get("links") or []
    joints = design.get("joints") or []
    if not links:
        return {}, {}, {}
    link_map = {lk["id"]: lk for lk in links}
    root_link = next((lk for lk in links if lk.get("root")), links[0])
    children_by_parent: dict[str, list[dict[str, Any]]] = {lk["id"]: [] for lk in links}
    child_ids_by_parent: dict[str, list[str]] = {lk["id"]: [] for lk in links}
    for j in joints:
        children_by_parent.setdefault(j["parent"], []).append(j)
        child_ids_by_parent.setdefault(j["parent"], []).append(j["child"])

    poses: dict[str, tuple[tuple[float, float, float], tuple[float, float, float, float]]] = {}
    pivots: dict[str, tuple[tuple[float, float, float], tuple[float, float, float]]] = {}

    def walk(link_id: str, p_pos: tuple[float, float, float], p_q: tuple[float, float, float, float]) -> None:
        poses[link_id] = (p_pos, p_q)
        for j in children_by_parent.get(link_id, ()):
            cid = j["child"]
            if cid in poses or cid not in link_map:
                continue
            ppos = _vec3(j.get("parent_pos"))
            prot = j.get("parent_rot") or [0.0, 0.0, 0.0]
            cpos = _vec3(j.get("child_pos"))
            crot = j.get("child_rot") or [0.0, 0.0, 0.0]
            qp = _euler_deg_to_quat_wxyz(prot)
            qc = _euler_deg_to_quat_wxyz(crot)
            q_rel = _quat_mul(qp, _quat_conj(qc))
            off_c = _quat_rotate_vec(q_rel, cpos)
            rel_pos = (ppos[0] - off_c[0], ppos[1] - off_c[1], ppos[2] - off_c[2])
            r_off = _quat_rotate_vec(p_q, rel_pos)
            c_pos = (p_pos[0] + r_off[0], p_pos[1] + r_off[1], p_pos[2] + r_off[2])
            c_q = _quat_mul(p_q, q_rel)

            piv_off = _quat_rotate_vec(p_q, ppos)
            piv_root = (p_pos[0] + piv_off[0], p_pos[1] + piv_off[1], p_pos[2] + piv_off[2])
            raw_axis = _vec3(j.get("axis"), (0.0, 1.0, 0.0))
            ax_in_child = _quat_rotate_vec(qc, raw_axis)
            ax_root = _quat_rotate_vec(c_q, ax_in_child)
            ax_norm = math.sqrt(ax_root[0] ** 2 + ax_root[1] ** 2 + ax_root[2] ** 2) or 1.0
            pivots[j["id"]] = (piv_root, (ax_root[0] / ax_norm, ax_root[1] / ax_norm, ax_root[2] / ax_norm))

            walk(cid, c_pos, c_q)

    walk(root_link["id"], (0.0, 0.0, 0.0), (1.0, 0.0, 0.0, 0.0))
    return poses, pivots, child_ids_by_parent


def _subtree_links(start_id: str, child_ids_by_parent: Mapping[str, Sequence[str]]) -> list[str]:
    out: list[str] = []
    stack = [start_id]
    seen: set[str] = set()
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        out.append(cur)
        for nxt in child_ids_by_parent.get(cur, ()):
            if nxt not in seen:
                stack.append(nxt)
    return out


def compute_sprung_auto_damping(
    design: dict[str, Any],
    physics_by_link: Mapping[str, dict[str, Any]],
    *,
    mode_a_joint_ids: set[str] | None = None,
    extract_prims_fn: Callable[[dict[str, Any] | None], list[dict[str, Any]]] | None = None,
) -> dict[str, float]:
    """Compute critical sprung-mass auto-damping (`zeta = 0.65`) for passive sprung joints omitting `joint_damping`.

    - Uses `m_sprung = sprung_chassis_mass / n_sprung_joints` (NOT child wheel subtree mass).
    - Prismatic: `b_auto = 2 * zeta * sqrt(k * m_sprung)`.
    - Revolute: `I_eff = m_sprung * max(0.25, L)^2`, `b_auto = 2 * zeta * sqrt(k * I_eff)` where `L`
      is the perpendicular lever arm from the joint pivot to the child wheel/link center.
    - Respects explicit `joint_damping: 0` (only fires when `joint_damping` is omitted / `None`).
    - Skips joints that already carry a Mode A damper component (so the damper owns `[min, max]`).
    """
    links = design.get("links") or []
    joints = design.get("joints") or []
    components = design.get("components") or []
    if not links or not joints:
        return {}

    sprung_joints: list[dict[str, Any]] = []
    for j in joints:
        if j.get("type") not in ("prismatic", "revolute"):
            continue
        if j.get("actuator") is not None:
            continue
        k = _fnum(j.get("joint_stiffness"))
        if k is not None and k > 0.0:
            sprung_joints.append(j)
    if not sprung_joints:
        return {}

    poses, pivots, child_ids_by_parent = _fk_poses_and_pivots(design)
    unsprung_ids: set[str] = set()
    for j in sprung_joints:
        unsprung_ids.update(_subtree_links(j["child"], child_ids_by_parent))

    root_link = next((lk for lk in links if lk.get("root")), links[0])
    sprung_mass_total = 0.0
    for lk in links:
        if lk["id"] not in unsprung_ids:
            sprung_mass_total += _estimate_link_mass_kg(lk, physics_by_link, extract_prims_fn)
    if sprung_mass_total <= 1e-6:
        sprung_mass_total = max(10.0, _estimate_link_mass_kg(root_link, physics_by_link, extract_prims_fn))

    m_sprung = sprung_mass_total / float(len(sprung_joints))
    wheel_link_ids = {
        c.get("link")
        for c in components
        if isinstance(c, dict) and c.get("type") == "wheel_drive" and isinstance(c.get("link"), str)
    }
    mode_a = mode_a_joint_ids or set()
    zeta = float(DEFAULT_SUSPENSION_DAMPING_RATIO)
    max_b = float(DAMPER_LIMITS["max_damping"])

    result: dict[str, float] = {}
    for j in sprung_joints:
        jid = j["id"]
        # Explicit joint_damping (including 0) is strictly respected.
        if j.get("joint_damping") is not None:
            continue
        if jid in mode_a:
            continue
        k = float(j["joint_stiffness"])
        if j["type"] == "prismatic":
            b_auto = 2.0 * zeta * math.sqrt(k * m_sprung)
        else:
            piv_pos, piv_axis = pivots.get(jid, ((0.0, 0.0, 0.0), (0.0, 0.0, 1.0)))
            sub_ids = _subtree_links(j["child"], child_ids_by_parent)
            target_ids = [lid for lid in sub_ids if lid in wheel_link_ids] or sub_ids
            arms: list[float] = []
            for lid in target_ids:
                lpose = poses.get(lid)
                if lpose is None:
                    continue
                lpos, lq = lpose
                lp = physics_by_link.get(lid)
                if isinstance(lp, dict) and lp.get("com") is not None:
                    com_off = _quat_rotate_vec(lq, _vec3(lp.get("com")))
                    center = (lpos[0] + com_off[0], lpos[1] + com_off[1], lpos[2] + com_off[2])
                else:
                    center = lpos
                dx = center[0] - piv_pos[0]
                dy = center[1] - piv_pos[1]
                dz = center[2] - piv_pos[2]
                proj = dx * piv_axis[0] + dy * piv_axis[1] + dz * piv_axis[2]
                px = dx - proj * piv_axis[0]
                py = dy - proj * piv_axis[1]
                pz = dz - proj * piv_axis[2]
                arms.append(math.sqrt(px * px + py * py + pz * pz))
            lever_m = max(arms) if arms else 0.25
            lever_eff = max(0.25, lever_m)
            i_eff = m_sprung * lever_eff * lever_eff
            b_auto = 2.0 * zeta * math.sqrt(k * i_eff)
        result[jid] = min(max_b, max(0.0, float(b_auto)))
    return result


def _fmt_f64(val: float) -> str:
    """Exact IEEE-754 shortest round-trip string so XML compilation matches float64 restore bit-for-bit."""
    v = float(val)
    if v == 0.0:
        return "0"
    return f"{v:.17g}"


def extract_design_dampers(design: dict[str, Any], prefix: str) -> DamperBuildPlan:
    """Parse `damper` components into Mode A joint additions, Mode B spatial tendons, and specs."""
    plan = DamperBuildPlan()
    joints = design.get("joints") or []
    links = design.get("links") or []
    components = design.get("components") or []
    joint_by_id = {j["id"]: j for j in joints if isinstance(j, dict) and isinstance(j.get("id"), str)}
    link_ids = {lk["id"] for lk in links if isinstance(lk, dict) and isinstance(lk.get("id"), str)}

    max_lim = float(DAMPER_LIMITS["max_damping"])
    max_k = float(DAMPER_LIMITS["max_stiffness"])
    max_len = float(DAMPER_LIMITS["max_rest_length_m"])
    tendon_lines: list[str] = []

    for ci, comp in enumerate(components):
        if not isinstance(comp, dict) or comp.get("type") != "damper":
            continue
        cid = comp.get("id")
        if not isinstance(cid, str) or not cid:
            cid = f"damper_{ci}"
        d_raw = _fnum(comp.get("damping"))
        if d_raw is None or d_raw <= 0.0:
            continue
        min_d = _fnum(comp.get("min_damping"))
        max_d = _fnum(comp.get("max_damping"))
        lo = max(0.0, min(max_lim, min_d if min_d is not None else 0.0))
        hi = max(lo, min(max_lim, max_d if max_d is not None else max_lim))
        d_val = max(lo, min(hi, d_raw))
        stiff_raw = _fnum(comp.get("stiffness"))
        stiff = max(0.0, min(max_k, stiff_raw)) if stiff_raw is not None else 0.0

        jid = comp.get("joint")
        link2 = comp.get("link2")
        if isinstance(jid, str) and jid and not link2:
            # Mode A: passive joint damper
            j = joint_by_id.get(jid)
            if j is None or j.get("type") == "fixed" or j.get("actuator") is not None:
                continue
            explicit_jd = _fnum(j.get("joint_damping"))
            base_jd = max(0.0, explicit_jd) if explicit_jd is not None else 0.0
            plan.mode_a_joint_ids.add(jid)
            plan.joint_damping_add[jid] = plan.joint_damping_add.get(jid, 0.0) + d_val
            if stiff > 0.0:
                plan.joint_stiffness_add[jid] = plan.joint_stiffness_add.get(jid, 0.0) + stiff
            plan.specs.append(
                DamperSpec(
                    damper_id=cid,
                    mode="joint",
                    target_name=f"{prefix}{jid}",
                    min_damping=lo,
                    max_damping=hi,
                    default_damping=d_val,
                    base_joint_damping=base_jd,
                    stiffness=stiff,
                )
            )
        elif isinstance(link2, str) and link2 and not jid:
            # Mode B: point-to-point spatial tendon damper
            link1 = comp.get("link")
            if not isinstance(link1, str) or link1 not in link_ids or link2 not in link_ids or link1 == link2:
                continue
            p1_z = adf_vec_to_zup(_vec3(comp.get("pos")))
            p2_z = adf_vec_to_zup(_vec3(comp.get("pos2")))
            site_a = f"{prefix}dmp_{cid}_a"
            site_b = f"{prefix}dmp_{cid}_b"
            plan.sites_by_link.setdefault(link1, []).append(
                f'<site name="{site_a}" pos="{_fmt_f64(p1_z[0])} {_fmt_f64(p1_z[1])} {_fmt_f64(p1_z[2])}" size="0.02"/>'
            )
            plan.sites_by_link.setdefault(link2, []).append(
                f'<site name="{site_b}" pos="{_fmt_f64(p2_z[0])} {_fmt_f64(p2_z[1])} {_fmt_f64(p2_z[2])}" size="0.02"/>'
            )
            tname = f"{prefix}td_{cid}"
            attrs = [f'name="{tname}"', f'damping="{_fmt_f64(d_val)}"']
            if stiff > 0.0:
                attrs.append(f'stiffness="{_fmt_f64(stiff)}"')
            rest_len = _fnum(comp.get("rest_length"))
            if rest_len is not None and 0.0 <= rest_len <= max_len:
                attrs.append(f'springlength="{_fmt_f64(rest_len)}"')
            rng = comp.get("range")
            if isinstance(rng, (list, tuple)) and len(rng) == 2:
                r0, r1 = _fnum(rng[0]), _fnum(rng[1])
                if r0 is not None and r1 is not None and 0.0 <= r0 < r1 <= max_len:
                    attrs.append(f'limited="true" range="{_fmt_f64(r0)} {_fmt_f64(r1)}"')
            tendon_lines.append(
                f'    <spatial {" ".join(attrs)}>\n'
                f'      <site site="{site_a}"/>\n'
                f'      <site site="{site_b}"/>\n'
                f'    </spatial>'
            )
            plan.specs.append(
                DamperSpec(
                    damper_id=cid,
                    mode="tendon",
                    target_name=tname,
                    min_damping=lo,
                    max_damping=hi,
                    default_damping=d_val,
                    stiffness=stiff,
                )
            )

    plan.tendon_xml = "\n".join(tendon_lines)
    return plan


def resolve_damper_ids(model: mujoco.MjModel, machine_specs: Sequence[Any]) -> None:
    """Resolve compiled MuJoCo `dof_adr` (Mode A) and `tendon_id` (Mode B) on every `DamperSpec`."""
    for spec in machine_specs:
        for d in getattr(spec, "dampers", ()):
            if d.mode == "joint":
                jid = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, d.target_name))
                if jid < 0:
                    raise RuntimeError(f"Damper joint {d.target_name!r} missing from compiled MuJoCo model")
                d.dof_adr = int(model.jnt_dofadr[jid])
            elif d.mode == "tendon":
                tid = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_TENDON, d.target_name))
                if tid < 0:
                    raise RuntimeError(f"Damper tendon {d.target_name!r} missing from compiled MuJoCo model")
                d.tendon_id = tid


def init_machine_dampers(spec: Any) -> dict[str, float]:
    """Return initial sorted `{damper_id: default_damping}` map for a machine."""
    dampers: Sequence[DamperSpec] = getattr(spec, "dampers", ())
    return {d.damper_id: float(d.default_damping) for d in sorted(dampers, key=lambda x: x.damper_id)}


def apply_machine_dampers(model: mujoco.MjModel, spec: Any, values: Mapping[str, float]) -> None:
    """Write all damper values for a machine into `model.dof_damping` / `model.tendon_damping`."""
    dampers: Sequence[DamperSpec] = getattr(spec, "dampers", ())
    if not dampers:
        return
    max_lim = float(DAMPER_LIMITS["max_damping"])
    dof_totals: dict[int, float] = {}
    dof_bases: dict[int, float] = {}
    for d in dampers:
        val = float(values.get(d.damper_id, d.default_damping))
        if d.mode == "joint" and d.dof_adr >= 0:
            dof_bases[d.dof_adr] = d.base_joint_damping
            dof_totals[d.dof_adr] = dof_totals.get(d.dof_adr, 0.0) + val
        elif d.mode == "tendon" and d.tendon_id >= 0:
            model.tendon_damping[d.tendon_id] = max(0.0, min(max_lim, val))
    for dof_adr, added in dof_totals.items():
        model.dof_damping[dof_adr] = max(0.0, min(max_lim, dof_bases[dof_adr] + added))


def set_machine_dampers(
    model: mujoco.MjModel,
    spec: Any,
    current_values: dict[str, float],
    updates: Mapping[str, float],
) -> dict[str, float]:
    """Validate, clamp, persist, and apply runtime damper updates; returns sorted `{damper_id: applied}`."""
    if not isinstance(updates, Mapping):
        raise ValueError("dampers must be a mapping of damper_id -> damping")
    by_id: dict[str, DamperSpec] = {d.damper_id: d for d in getattr(spec, "dampers", ())}
    max_lim = float(DAMPER_LIMITS["max_damping"])
    applied: dict[str, float] = {}
    # Validate all keys & values first so partial updates never leak on error
    validated: list[tuple[str, float]] = []
    for did in sorted(updates.keys()):
        if did not in by_id:
            raise KeyError(f"dampers.{did}: no damper component with this id (machine {spec.machine_id!r})")
        raw = _fnum(updates[did])
        if raw is None:
            raise ValueError(f"Non-finite damping value for damper {did!r}: {updates[did]!r}")
        d = by_id[did]
        lo = max(0.0, d.min_damping)
        hi = min(max_lim, d.max_damping)
        clamped = max(lo, min(hi, raw))
        validated.append((did, clamped))
    for did, clamped in validated:
        current_values[did] = clamped
        applied[did] = clamped
    apply_machine_dampers(model, spec, current_values)
    return applied


def snapshot_dampers(values: Mapping[str, float]) -> dict[str, float]:
    """Return sorted JSON-safe `{damper_id: float}` snapshot dict."""
    return {k: float(values[k]) for k in sorted(values.keys())}


def restore_dampers(
    model: mujoco.MjModel,
    spec: Any,
    current_values: dict[str, float],
    snap_dampers: Mapping[str, Any] | None,
) -> None:
    """Restore damper values from snapshot and re-apply to MuJoCo `model`."""
    dampers: Sequence[DamperSpec] = getattr(spec, "dampers", ())
    current_values.clear()
    snap = snap_dampers if isinstance(snap_dampers, Mapping) else {}
    max_lim = float(DAMPER_LIMITS["max_damping"])
    for d in sorted(dampers, key=lambda x: x.damper_id):
        raw = _fnum(snap.get(d.damper_id))
        if raw is None:
            val = float(d.default_damping)
        else:
            val = max(max(0.0, d.min_damping), min(min(max_lim, d.max_damping), raw))
        current_values[d.damper_id] = val
    apply_machine_dampers(model, spec, current_values)


def hash_dampers(hasher: Any, values: Mapping[str, float]) -> None:
    """Update a SHA-256 hasher deterministically with sorted damper values."""
    if not values:
        return
    hasher.update(b"dampers:")
    for k in sorted(values.keys()):
        hasher.update(k.encode("utf-8"))
        hasher.update(b"=")
        hasher.update(struct.pack("<d", float(values[k])))
