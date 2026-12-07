"""MuJoCo 4.1 physics proof for the adf/1 suspension, linkage and tyre schema (V3.5 Stage 2.1).

Every model here goes through mjcf_builder.build_bubble_model, the same path a live bubble takes,
so the proof covers the emitted joints, <equality> constraints and wheel contact attributes.

Run:
  /srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python -m unittest discover -s physics-worker -p 'test_suspension.py' -v
"""

from __future__ import annotations

import math
import unittest
from typing import Any

import mujoco
import numpy as np

import mjcf_builder as mb
from protocol import MARS_GRAVITY_MS2

DT = 0.004
WHEEL_R = 0.3
HALF_WB = 0.7  # half wheelbase (m)
HALF_TR = 0.65  # half track (m)
ARM_L = 0.4  # trailing arm length (m)
CORNERS = {"fl": (HALF_WB, -HALF_TR), "fr": (HALF_WB, HALF_TR), "rl": (-HALF_WB, -HALF_TR), "rr": (-HALF_WB, HALF_TR)}
# Same motors on both vehicles of the comparison: velocity servo, 600 W, 55 N·m stall cap.
WHEEL_ACT = {"mode": "velocity", "power_w": 600, "damping": 60, "max_effort": 55}
# Corner spring: 70 N·m/rad preloaded by springref. Under the static load the arms ride ~6 deg
# compressed, leaving ~34 deg of droop before the spring unloads: on a twist field a wheel stays on
# the ground only while it can droop further than the static sag.
ARM_K = 70.0
ARM_C = 15.0
ARM_REF_DEG = 28.9
TOTAL_MASS = 150.0


# ---- design helpers (adf/1 JSON, ADF Y-up: +X forward, +Y up, +Z right) ----------------------

def _box_inertia(m: float, sx: float, sy: float, sz: float) -> list[list[float]]:
    return [[m * (sy * sy + sz * sz) / 12, 0, 0], [0, m * (sx * sx + sz * sz) / 12, 0], [0, 0, m * (sx * sx + sy * sy) / 12]]


def _wheel_inertia(m: float, r: float, h: float) -> list[list[float]]:
    a = m * (3 * r * r + h * h) / 12
    return [[a, 0, 0], [0, a, 0], [0, 0, 0.5 * m * r * r]]


def _box_solid(size: list[float], pos: list[float] | None = None) -> list[dict[str, Any]]:
    cad: dict[str, Any] = {"op": "box", "size": size}
    if pos:
        cad["pos"] = pos
    return [{"material": "aluminum", "cad": cad}]


def _wheel_link(lid: str, r: float = WHEEL_R) -> dict[str, Any]:
    return {"id": lid, "solids": [{"material": "aluminum", "cad": {"op": "cylinder", "radius": r, "height": 0.2, "rot": [90, 0, 0]}}]}


def _phys(lid: str, mass: float, inertia: list[list[float]], com: list[float] | None = None) -> dict[str, Any]:
    return {"id": lid, "mass_kg": mass, "com": com or [0.0, 0.0, 0.0], "inertia_3x3": inertia}


def rigid_box_rover(friction: Any = 0.9, tire_k: float | None = None, tire_b: float | None = None):
    """Un-suspended 4-wheel box: wheels spin on axles fixed to the chassis."""
    links = [{"id": "chassis", "root": True, "solids": _box_solid([1.6, 0.25, 0.8])}] + [_wheel_link(f"wheel_{c}") for c in CORNERS]
    joints = [
        {"id": f"j_wheel_{c}", "type": "continuous", "parent": "chassis", "child": f"wheel_{c}",
         "parent_pos": [x, -0.15, z], "axis": [0, 0, -1], "actuator": dict(WHEEL_ACT)}
        for c, (x, z) in CORNERS.items()
    ]
    wheel = {"type": "wheel_drive", "radius": WHEEL_R, "width": 0.2, "friction": friction}
    if tire_k is not None:
        wheel["tire_stiffness"] = tire_k
    if tire_b is not None:
        wheel["tire_damping"] = tire_b
    comps = [dict(wheel, link=f"wheel_{c}", joint=f"j_wheel_{c}") for c in CORNERS]
    lp = [_phys("chassis", 118.0, _box_inertia(118.0, 1.6, 0.25, 0.8))]
    lp += [_phys(f"wheel_{c}", 8.0, _wheel_inertia(8.0, WHEEL_R, 0.2)) for c in CORNERS]
    design = {"format": "adf/1", "name": "Rigid Box", "kind": "vehicle", "links": links, "joints": joints, "components": comps}
    return design, lp


def trailing_arm_rover(k: float = ARM_K, c: float = ARM_C, ref_deg: float = ARM_REF_DEG,
                       tire_k: float | None = 6000.0, tire_b: float | None = 120.0):
    """4-corner spring-damper trailing-arm rover with compliant tyres; same mass, motors, wheelbase."""
    links = [{"id": "chassis", "root": True, "solids": _box_solid([1.6, 0.25, 0.8])}]
    joints: list[dict[str, Any]] = []
    lp = [_phys("chassis", 110.0, _box_inertia(110.0, 1.6, 0.25, 0.8))]
    for cn, (x, z) in CORNERS.items():
        links.append({"id": f"arm_{cn}", "solids": _box_solid([ARM_L, 0.06, 0.05], [-ARM_L / 2, 0, 0])})
        links.append(_wheel_link(f"wheel_{cn}"))
        joints.append({
            "id": f"j_arm_{cn}", "type": "revolute", "parent": "chassis", "child": f"arm_{cn}",
            "parent_pos": [x + ARM_L, -0.15, z * 0.85], "axis": [0, 0, 1], "limits": [-35, 35],
            "joint_stiffness": k, "springref": ref_deg, "joint_damping": c, "armature": 0.02,
        })
        joints.append({
            "id": f"j_wheel_{cn}", "type": "continuous", "parent": f"arm_{cn}", "child": f"wheel_{cn}",
            "parent_pos": [-ARM_L, 0, z * 0.15], "axis": [0, 0, -1], "actuator": dict(WHEEL_ACT),
        })
        lp.append(_phys(f"arm_{cn}", 2.0, _box_inertia(2.0, ARM_L, 0.06, 0.05), [-ARM_L / 2, 0, 0]))
        lp.append(_phys(f"wheel_{cn}", 8.0, _wheel_inertia(8.0, WHEEL_R, 0.2)))
    wheel: dict[str, Any] = {"type": "wheel_drive", "radius": WHEEL_R, "width": 0.2, "friction": 0.9}
    if tire_k is not None:
        wheel["tire_stiffness"] = tire_k
    if tire_b is not None:
        wheel["tire_damping"] = tire_b
    comps = [dict(wheel, link=f"wheel_{c}", joint=f"j_wheel_{c}") for c in CORNERS]
    design = {"format": "adf/1", "name": "Trailing Arm", "kind": "vehicle", "links": links, "joints": joints, "components": comps}
    return design, lp


def rocker_differential_rover(with_differential: bool = True):
    """Two rockers (front + rear wheel each) coupled by a differential: q_left = -q_right."""
    r = 0.25
    links = [
        {"id": "chassis", "root": True, "solids": _box_solid([1.0, 0.2, 0.6])},
        {"id": "rocker_l", "solids": _box_solid([1.2, 0.08, 0.06])},
        {"id": "rocker_r", "solids": _box_solid([1.2, 0.08, 0.06])},
    ] + [_wheel_link(f"wheel_{c}", r) for c in ("fl", "rl", "fr", "rr")]
    joints: list[dict[str, Any]] = []
    for side, zs in (("l", -1.0), ("r", 1.0)):
        joints.append({"id": f"j_rocker_{side}", "type": "revolute", "parent": "chassis", "child": f"rocker_{side}",
                       "parent_pos": [0, -0.1, 0.5 * zs], "axis": [0, 0, 1], "limits": [-35, 35],
                       "joint_damping": 4.0, "armature": 0.05})
        for end, x in (("f", 0.55), ("r", -0.55)):
            joints.append({"id": f"j_wheel_{end}{side}", "type": "continuous", "parent": f"rocker_{side}", "child": f"wheel_{end}{side}",
                           "parent_pos": [x, -0.15, 0.12 * zs], "axis": [0, 0, -1],
                           "actuator": {"mode": "velocity", "power_w": 300, "damping": 40, "max_effort": 40}})
    comps = [{"type": "wheel_drive", "link": f"wheel_{c}", "joint": f"j_wheel_{c}", "radius": r, "width": 0.2} for c in ("fl", "rl", "fr", "rr")]
    lp = [_phys("chassis", 60.0, _box_inertia(60.0, 1.0, 0.2, 0.6))]
    lp += [_phys(f"rocker_{s}", 4.0, _box_inertia(4.0, 1.2, 0.08, 0.06)) for s in ("l", "r")]
    lp += [_phys(f"wheel_{c}", 6.0, _wheel_inertia(6.0, r, 0.2)) for c in ("fl", "rl", "fr", "rr")]
    design = {"format": "adf/1", "name": "Rocker Diff", "kind": "vehicle", "links": links, "joints": joints, "components": comps}
    if with_differential:
        design["equality"] = [{"type": "joint", "joint1": "j_rocker_l", "joint2": "j_rocker_r", "polycoef": [0, -1, 0, 0, 0]}]
    return design, lp


def four_bar_rig(relpose: bool = True):
    """Parallelogram four-bar closed by a `connect`, plus a latch held to the coupler by a `weld`.

    Base pivots A (crank) and D (rocker) are 0.6 m apart; links are 0.4 m tall. The rocker and
    latch sit 0.12 m to the side (ADF +Z) so a wrong Y-up/Z-up anchor conversion would be caught.
    """
    links = [
        {"id": "base", "root": True, "solids": _box_solid([1.2, 0.2, 0.5])},
        {"id": "crank", "solids": _box_solid([0.04, 0.4, 0.04], [0, 0.2, 0])},
        {"id": "coupler", "solids": _box_solid([0.6, 0.04, 0.04], [0.3, 0, 0])},
        {"id": "rocker", "solids": _box_solid([0.04, 0.4, 0.04], [0, 0.2, 0])},
        {"id": "latch", "solids": _box_solid([0.1, 0.1, 0.03], [0.05, 0, 0])},
    ]
    joints = [
        {"id": "j_crank", "type": "revolute", "parent": "base", "child": "crank", "parent_pos": [-0.3, 0.1, 0.0],
         "axis": [0, 0, 1], "limits": [-70, 70], "joint_damping": 0.5,
         "actuator": {"mode": "position", "power_w": 200, "stiffness": 400, "damping": 20, "max_effort": 80}},
        {"id": "j_coupler", "type": "revolute", "parent": "crank", "child": "coupler", "parent_pos": [0, 0.4, 0],
         "axis": [0, 0, 1], "limits": [-90, 90], "joint_damping": 0.05},
        {"id": "j_rocker", "type": "revolute", "parent": "base", "child": "rocker", "parent_pos": [0.3, 0.1, 0.12],
         "axis": [0, 0, 1], "limits": [-90, 90], "joint_damping": 0.05},
        {"id": "j_latch", "type": "revolute", "parent": "rocker", "child": "latch", "parent_pos": [0, 0.4, 0],
         "axis": [0, 0, 1], "limits": [-120, 120], "joint_damping": 0.05},
    ]
    weld: dict[str, Any] = {"type": "weld", "body1": "coupler", "body2": "latch", "solref": [0.02, 1]}
    if relpose:
        # Latch origin sits at the coupler's far end, 0.12 m to the side, same orientation.
        weld["relpose"] = [0.6, 0.0, 0.12, 1.0, 0.0, 0.0, 0.0]
    equality = [
        {"type": "connect", "body1": "coupler", "body2": "rocker", "anchor": [0.6, 0.0, 0.12], "solref": [0.02, 1]},
        weld,
    ]
    lp = [_phys("base", 200.0, _box_inertia(200.0, 1.2, 0.2, 0.5))]
    lp += [_phys(n, 1.0, _box_inertia(1.0, 0.04, 0.4, 0.04), [0, 0.2, 0]) for n in ("crank", "rocker")]
    lp += [_phys("coupler", 1.5, _box_inertia(1.5, 0.6, 0.04, 0.04), [0.3, 0, 0]), _phys("latch", 0.3, _box_inertia(0.3, 0.1, 0.1, 0.03), [0.05, 0, 0])]
    design = {"format": "adf/1", "name": "Four Bar", "kind": "machine", "links": links, "joints": joints,
              "equality": equality, "components": []}
    return design, lp


# ---- terrain ------------------------------------------------------------------------------------

def _grid(size_m: float = 32.0, n: int = 129):
    xs = np.linspace(-0.5 * size_m, 0.5 * size_m, n)
    zs = np.linspace(0.5 * size_m, -0.5 * size_m, n)  # row 0 = most +Z ADF (physics-bridge order)
    return np.meshgrid(xs, zs)


def rough_course_patch(seed: int = 7, amp: float = 0.15, lam: float = 2.8, x0: float = -10.0, x1: float = -1.0):
    """Stage 1 style 0.25 m site patch: staggered cross-axle moguls plus 15-25 cm rocks in the tracks.

    The moguls are out of phase left vs right (a twist field, wavelength 2x the wheelbase), so a
    rigid chassis is rocked onto diagonal wheel pairs; rocks sit in alternating wheel tracks.
    """
    X, Z = _grid()
    ramp = np.clip((X - x0) / 1.5, 0, 1) * np.clip((x1 - X) / 1.5, 0, 1)
    heights = amp * ramp * np.sin(2 * math.pi * (X - x0) / lam) * np.tanh(Z / 0.35)
    rng = np.random.default_rng(seed)
    flat = mb.build_terrain_patch((0.0, 0.0), size_m=32.0, heights=heights)
    rocks: list[dict[str, Any]] = []
    for i, x in enumerate(np.arange(x0 + 2.0, x1 - 1.0, 1.7)):
        for side in (-1, 1):
            if (i + (side > 0)) % 2:
                continue
            xr = float(x + rng.uniform(-0.2, 0.2))
            zr = float(side * HALF_TR + rng.uniform(-0.08, 0.08))
            protrusion = 0.15 + 0.10 * float(rng.uniform())
            ry = 0.14
            ground = flat.sample_surface_zup(xr, -zr)
            rocks.append({"pos": [xr, float(ground + protrusion - ry), zr], "radii": [0.2, ry, 0.2], "material": "rock",
                          "protrusion_m": protrusion})
    patch = mb.build_terrain_patch((0.0, 0.0), size_m=32.0, heights=heights, rocks=rocks)
    return patch, rocks


def flat_patch():
    return mb.build_terrain_patch((0.0, 0.0), size_m=32.0, grid=129)


def bump_patch(height: float, xc: float, length: float, z_lo: float | None = None, z_hi: float | None = None):
    """Cosine bump across the patch (or only between ADF z_lo..z_hi, tapered over 0.2 m)."""
    X, Z = _grid()
    u = np.clip((X - xc) / (0.5 * length), -1, 1)
    h = 0.5 * height * (1 + np.cos(math.pi * u))
    if z_lo is not None and z_hi is not None:
        lat = np.clip((Z - z_lo) / 0.2, 0, 1) * np.clip((z_hi - Z) / 0.2, 0, 1)
        h = h * lat
    return mb.build_terrain_patch((0.0, 0.0), size_m=32.0, heights=h)


# ---- simulation helpers -------------------------------------------------------------------------

def build(design, lp, patch, x: float = 0.0, y: float | None = None, z: float = 0.0):
    bundle = mb.build_bubble_model([{"id": "m", "design": design, "links_physics": lp, "pos": [x, y, z]}], patch)
    return bundle


def _id(m, kind, name: str) -> int:
    i = mujoco.mj_name2id(m, kind, name)
    if i < 0:
        raise KeyError(name)
    return i


def qpos_of(m, d, joint: str) -> float:
    return float(d.qpos[m.jnt_qposadr[_id(m, mujoco.mjtObj.mjOBJ_JOINT, joint)]])


def pitch_of(d, body: int) -> float:
    """World pitch (nose up positive) of a body's +X axis, radians (Z-up)."""
    R = d.xmat[body].reshape(3, 3)
    return math.atan2(R[2, 0], math.hypot(R[0, 0], R[1, 0]))


def bad_warnings(d) -> dict[str, int]:
    out = {}
    for w in (mujoco.mjtWarning.mjWARN_BADQACC, mujoco.mjtWarning.mjWARN_BADQVEL, mujoco.mjtWarning.mjWARN_BADQPOS,
              mujoco.mjtWarning.mjWARN_CONTACTFULL, mujoco.mjtWarning.mjWARN_CNSTRFULL):
        n = int(d.warning[int(w)].number)
        if n:
            out[w.name] = n
    return out


def drive_course(design, lp, patch, *, T: float = 15.0, omega: float = 2.5, x_start: float = -11.5,
                 finish_x: float | None = None) -> dict[str, Any]:
    """Settle 1.5 s, then command every wheel servo to `omega` rad/s for T seconds; measure."""
    bundle = build(design, lp, patch, x=x_start)
    m, d = bundle.model, bundle.data
    spec = bundle.machines[0]
    root = _id(m, mujoco.mjtObj.mjOBJ_BODY, spec.root_body_name)
    wheel_bodies = {i for i in range(m.nbody) if (mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_BODY, i) or "").startswith("r0_wheel_")}
    chassis_geoms = {g for g in range(m.ngeom) if m.geom_bodyid[g] == root}
    static_geoms = {g for g in range(m.ngeom) if m.geom_bodyid[g] == 0}
    for _ in range(int(1.5 / DT)):
        mujoco.mj_step(m, d)
    x0 = float(d.xpos[root][0])
    for a in spec.actuators:
        d.ctrl[a.index] = omega
    n = int(T / DT)
    wheel_contacts = 0
    belly_steps = 0
    rates = np.zeros((n, 2))
    min_up = 1.0
    samples = []
    finish_t = None
    for i in range(n):
        mujoco.mj_step(m, d)
        touching = set()
        belly = False
        for ci in range(d.ncon):
            con = d.contact[ci]
            for ga, gb in ((con.geom1, con.geom2), (con.geom2, con.geom1)):
                if gb in static_geoms:
                    bid = int(m.geom_bodyid[ga])
                    if bid in wheel_bodies:
                        touching.add(bid)
                    if ga in chassis_geoms:
                        belly = True
        wheel_contacts += len(touching)
        belly_steps += belly
        R = d.xmat[root].reshape(3, 3)
        min_up = min(min_up, float(R[2, 2]))
        w_body = R.T @ d.cvel[root][:3]
        rates[i] = (w_body[0], w_body[1])
        if i % int(0.5 / DT) == 0:
            samples.append(float(d.xpos[root][0]))
        if finish_x is not None and finish_t is None and d.xpos[root][0] >= finish_x:
            finish_t = (i + 1) * DT
    speeds = np.diff(samples) / 0.5
    return {
        "dist_m": float(d.xpos[root][0]) - x0,
        "wheel_contact_frac": wheel_contacts / (n * len(wheel_bodies)),
        "roll_rate_rms": float(np.sqrt(np.mean(rates[:, 0] ** 2))),
        "pitch_rate_rms": float(np.sqrt(np.mean(rates[:, 1] ** 2))),
        "max_tilt_deg": math.degrees(math.acos(max(-1.0, min(1.0, min_up)))),
        "stall_frac": float(np.mean(speeds < 0.1)),
        "belly_frac": belly_steps / n,
        "finish_t": finish_t,
        "finite": bool(np.all(np.isfinite(d.qpos)) and np.all(np.isfinite(d.qvel))),
        "warnings": bad_warnings(d),
        "tipped": min_up < math.cos(math.radians(60)),
    }


def _ang_rate(r: dict[str, Any]) -> float:
    """Combined chassis roll + pitch rate RMS (rad/s)."""
    return math.hypot(r["roll_rate_rms"], r["pitch_rate_rms"])


def _fmt(r: dict[str, Any]) -> str:
    ft = "DNF" if r["finish_t"] is None else f"{r['finish_t']:.1f}s"
    return (f"dist={r['dist_m']:.2f} m  wheel_contact={100 * r['wheel_contact_frac']:.1f}%  "
            f"roll_rate_rms={r['roll_rate_rms']:.3f} rad/s  pitch_rate_rms={r['pitch_rate_rms']:.3f} rad/s  "
            f"max_tilt={r['max_tilt_deg']:.1f} deg  stalled={100 * r['stall_frac']:.0f}%  belly={100 * r['belly_frac']:.1f}%  "
            f"finish={ft}")


# ---- tests --------------------------------------------------------------------------------------

class TestSuspensionPhysics(unittest.TestCase):
    def test_a_rocker_bogie_differential_couples_rockers_and_averages_pitch(self) -> None:
        # 20 cm cosine bump under the left wheel track only (ADF z ~ -0.62).
        patch = bump_patch(0.20, xc=0.0, length=1.6, z_lo=-1.0, z_hi=-0.3)
        design, lp = rocker_differential_rover()
        bundle = build(design, lp, patch, x=-3.0)
        m, d = bundle.model, bundle.data
        self.assertEqual(m.neq, 1)
        self.assertEqual(int(m.eq_type[0]), int(mujoco.mjtEq.mjEQ_JOINT))
        np.testing.assert_allclose(m.eq_data[0][:5], [0, -1, 0, 0, 0])
        root = _id(m, mujoco.mjtObj.mjOBJ_BODY, "r0_chassis")
        rl = _id(m, mujoco.mjtObj.mjOBJ_BODY, "r0_rocker_l")
        rr = _id(m, mujoco.mjtObj.mjOBJ_BODY, "r0_rocker_r")
        for _ in range(int(1.5 / DT)):
            mujoco.mj_step(m, d)
        for a in bundle.machines[0].actuators:
            d.ctrl[a.index] = 2.0
        x0 = float(d.xpos[root][0])
        coupling_err, avg_err, ql_peak, pitch_peak, rocker_l_world_peak = 0.0, 0.0, 0.0, 0.0, 0.0
        for _ in range(int(10.0 / DT)):
            mujoco.mj_step(m, d)
            ql, qr = qpos_of(m, d, "r0_j_rocker_l"), qpos_of(m, d, "r0_j_rocker_r")
            th, pl, pr = pitch_of(d, root), pitch_of(d, rl), pitch_of(d, rr)
            coupling_err = max(coupling_err, abs(ql + qr))
            avg_err = max(avg_err, abs(th - 0.5 * (pl + pr)))
            if abs(ql) > abs(ql_peak):
                ql_peak = ql
            pitch_peak = max(pitch_peak, abs(th))
            rocker_l_world_peak = max(rocker_l_world_peak, abs(pl))
        dist = float(d.xpos[root][0]) - x0
        print(f"\n[a] differential: travelled {dist:.2f} m over the 20 cm left-side bump; peak |q_left| = {math.degrees(abs(ql_peak)):.2f} deg, "
              f"max |q_left + q_right| = {math.degrees(coupling_err):.3f} deg; left rocker world pitch peak = {math.degrees(rocker_l_world_peak):.2f} deg, "
              f"chassis pitch peak = {math.degrees(pitch_peak):.2f} deg; max |chassis - mean(rockers)| = {math.degrees(avg_err):.3f} deg")
        self.assertGreater(dist, 4.5, "rover (rear wheels included) must cross the obstacle")
        self.assertGreater(abs(ql_peak), math.radians(3.0), "left rocker must articulate over the bump")
        self.assertLess(coupling_err, 0.05 * abs(ql_peak), "differential must enforce q_left = -q_right")
        self.assertLess(avg_err, math.radians(0.5), "chassis pitch must be the mean of the two rocker pitches")
        self.assertLess(pitch_peak, 0.6 * rocker_l_world_peak, "differential halves the bump pitch seen by the chassis")
        self.assertGreater(pitch_peak, 0.3 * rocker_l_world_peak)
        self.assertEqual(bad_warnings(d), {})

        # Negative control: with the chassis CoM 0.2 m forward of the rocker pivots, the differential
        # holds the chassis level (both rockers would have to rotate the same way, which it forbids);
        # without it the chassis noses over onto its stops.
        pitches = {}
        for coupled in (True, False):
            des, phys = rocker_differential_rover(with_differential=coupled)
            phys[0]["com"] = [0.2, 0.0, 0.0]
            fb = build(des, phys, flat_patch(), x=-3.0)
            self.assertEqual(fb.model.neq, 1 if coupled else 0)
            froot = _id(fb.model, mujoco.mjtObj.mjOBJ_BODY, "r0_chassis")
            for _ in range(int(3.0 / DT)):
                mujoco.mj_step(fb.model, fb.data)
            pitches[coupled] = math.degrees(abs(pitch_of(fb.data, froot)))
        print(f"[a] CoM 0.2 m forward: chassis pitch with differential {pitches[True]:.2f} deg, without {pitches[False]:.2f} deg")
        self.assertLess(pitches[True], 1.0)
        self.assertGreater(pitches[False], 10.0, "uncoupled rockers leave chassis pitch unconstrained")

    def test_b_spring_damper_trailing_arm_drop_settle_and_bump(self) -> None:
        design, lp = trailing_arm_rover()
        bundle = build(design, lp, flat_patch(), x=0.0, y=0.95)  # chassis 0.5 m above its rest height
        m, d = bundle.model, bundle.data
        j = _id(m, mujoco.mjtObj.mjOBJ_JOINT, "r0_j_arm_fl")
        self.assertAlmostEqual(float(m.jnt_stiffness[j]), ARM_K, places=6)
        self.assertAlmostEqual(float(m.qpos_spring[m.jnt_qposadr[j]]), math.radians(ARM_REF_DEG), places=5)
        self.assertAlmostEqual(float(m.dof_damping[m.jnt_dofadr[j]]), ARM_C, places=6)
        self.assertAlmostEqual(float(m.dof_armature[m.jnt_dofadr[j]]), 0.02, places=6)
        self.assertAlmostEqual(MARS_GRAVITY_MS2, 3.721, places=3)
        self.assertAlmostEqual(-float(m.opt.gravity[2]), 3.721, places=3)
        root = _id(m, mujoco.mjtObj.mjOBJ_BODY, "r0_chassis")
        chassis_geoms = {g for g in range(m.ngeom) if m.geom_bodyid[g] == root}
        zs, belly, vmax = [], 0, 0.0
        for _ in range(int(8.0 / DT)):
            mujoco.mj_step(m, d)
            zs.append(float(d.xpos[root][2]))
            vmax = max(vmax, float(np.max(np.abs(d.qvel))))
            belly += any(d.contact[i].geom1 in chassis_geoms or d.contact[i].geom2 in chassis_geoms for i in range(d.ncon))
        zs = np.array(zs)
        z_rest = float(zs[-1])
        clearance = z_rest - 0.125  # chassis half-height; flat ground at z = 0
        arms = [qpos_of(m, d, f"r0_j_arm_{c}") for c in CORNERS]
        sag_deg = [ARM_REF_DEG - math.degrees(q) for q in arms]
        tail = zs[int(6.0 / DT):]
        ripple = float(tail.max() - tail.min())
        settled_t = DT * (1 + max(i for i, z in enumerate(zs) if abs(z - z_rest) > 0.005))
        # Oscillation peaks after first impact must shrink (damped, not sustained or growing).
        imp = int(np.argmin(zs[: int(3.0 / DT)]))
        dev = zs[imp:] - z_rest
        peaks = [abs(dev[i]) for i in range(1, len(dev) - 1) if abs(dev[i]) >= abs(dev[i - 1]) and abs(dev[i]) >= abs(dev[i + 1]) and abs(dev[i]) > 1e-4]
        print(f"\n[b] drop 0.5 m on Mars g: rest chassis z = {z_rest:.3f} m, ground clearance = {clearance:.3f} m, "
              f"static sag = {np.mean(sag_deg):.1f} deg (arms at {np.degrees(np.mean(arms)):+.2f} deg), settled (5 mm) at {settled_t:.2f} s, "
              f"ripple 6-8 s = {1000 * ripple:.3f} mm, first peaks = {[round(1000 * float(p), 1) for p in peaks[:4]]} mm, max |qvel| = {vmax:.2f}")
        self.assertTrue(np.all(np.isfinite(d.qpos)))
        self.assertEqual(bad_warnings(d), {})
        self.assertLess(vmax, 30.0, "no numerical blow-up")
        self.assertEqual(belly, 0, "chassis must never bottom out on the drop")
        self.assertGreater(clearance, 0.15)
        for s in sag_deg:
            self.assertGreater(s, 15.0)
            self.assertLess(s, 45.0, "static spring deflection stays bounded")
        for q in arms:
            self.assertLess(abs(math.degrees(q)), 8.0, "springref preload keeps the arms near level, inside the 35 deg travel")
        self.assertLess(settled_t, 4.0)
        self.assertLess(ripple, 0.001)
        self.assertGreaterEqual(len(peaks), 1)
        if len(peaks) >= 2:
            self.assertLess(peaks[1], peaks[0])

        # Bump: both vehicles roll over a 12 cm full-width bump. The suspension must take the edge off
        # (lower peak chassis acceleration), keep every wheel down, stay off the arm stops and settle.
        # (This soft ~0.5 Hz droop-tuned spring rides the slow heave more than the rigid box does, so
        # RMS heave is not asserted; the peak jolt is what a suspension is for.)
        patch = bump_patch(0.12, xc=0.0, length=0.8)
        results = {}
        for name, (des, phys) in (("rigid", rigid_box_rover()), ("suspended", trailing_arm_rover())):
            b = build(des, phys, patch, x=-4.0)
            mm, dd = b.model, b.data
            rid = _id(mm, mujoco.mjtObj.mjOBJ_BODY, "r0_chassis")
            wheels = {i for i in range(mm.nbody) if (mujoco.mj_id2name(mm, mujoco.mjtObj.mjOBJ_BODY, i) or "").startswith("r0_wheel_")}
            static = {g for g in range(mm.ngeom) if mm.geom_bodyid[g] == 0}
            for _ in range(int(4.0 / DT)):
                mujoco.mj_step(mm, dd)
            for a in b.machines[0].actuators:
                dd.ctrl[a.index] = 2.0
            vz, xs, zs, contacts, arm_peak = [], [], [], [], 0.0
            for _ in range(int(14.0 / DT)):
                mujoco.mj_step(mm, dd)
                vz.append(float(dd.cvel[rid][5]))  # world linear z velocity of the chassis
                xs.append(float(dd.xpos[rid][0]))
                zs.append(float(dd.xpos[rid][2]))
                touching = set()
                for ci in range(dd.ncon):
                    con = dd.contact[ci]
                    for ga, gb in ((con.geom1, con.geom2), (con.geom2, con.geom1)):
                        if gb in static and int(mm.geom_bodyid[ga]) in wheels:
                            touching.add(int(mm.geom_bodyid[ga]))
                contacts.append(len(touching) / len(wheels))
                if name == "suspended":
                    arm_peak = max(arm_peak, max(abs(qpos_of(mm, dd, f"r0_j_arm_{c}")) for c in CORNERS))
            xs, zs, contacts = np.array(xs), np.array(zs), np.array(contacts)
            acc = np.gradient(np.convolve(np.array(vz), np.ones(10) / 10, mode="same"), DT)  # 40 ms smoothing
            on_bump = (xs > -1.4) & (xs < 1.8)
            tail = zs[-int(2.0 / DT):]
            results[name] = {"acc_peak": float(np.max(np.abs(acc[on_bump]))), "contact": float(np.mean(contacts[on_bump])),
                             "x": float(xs[-1]), "arm_peak_deg": math.degrees(arm_peak), "tail_ripple": float(tail.max() - tail.min()),
                             "warn": bad_warnings(dd)}
        r, s = results["rigid"], results["suspended"]
        print(f"[b] 12 cm bump: chassis vertical accel peak rigid {r['acc_peak']:.2f} vs suspended {s['acc_peak']:.2f} m/s^2; "
              f"wheel contact on bump rigid {100 * r['contact']:.1f}% vs suspended {100 * s['contact']:.1f}%; "
              f"peak arm angle {s['arm_peak_deg']:.1f} deg (stops at 35); ripple 2 s after bump {1000 * s['tail_ripple']:.2f} mm")
        for v in (r, s):
            self.assertGreater(v["x"], 2.5, "vehicle must clear the bump")
            self.assertEqual(v["warn"], {})
        self.assertLess(s["acc_peak"], 0.8 * r["acc_peak"])
        self.assertGreater(s["contact"], 0.97)
        self.assertLess(s["arm_peak_deg"], 34.0, "the arms must not hit their stops")
        self.assertLess(s["tail_ripple"], 0.01)

    def test_c_closed_loop_connect_and_weld_constraints_hold(self) -> None:
        for use_relpose in (True, False):
            design, lp = four_bar_rig(relpose=use_relpose)
            bundle = build(design, lp, flat_patch(), x=0.0, y=0.12)
            m, d = bundle.model, bundle.data
            self.assertEqual(m.neq, 2)
            self.assertEqual([int(t) for t in m.eq_type], [int(mujoco.mjtEq.mjEQ_CONNECT), int(mujoco.mjtEq.mjEQ_WELD)])
            # connect anchor [0.6, 0, 0.12] ADF -> Z-up [0.6, -0.12, 0]
            np.testing.assert_allclose(m.eq_data[0][:3], [0.6, -0.12, 0.0], atol=1e-9)
            bid = {n: _id(m, mujoco.mjtObj.mjOBJ_BODY, f"r0_{n}") for n in ("coupler", "rocker", "latch")}
            crank_act = bundle.machines[0].actuators[0]
            # Intended points: coupler anchor C (its frame) and rocker tip (its frame), Z-up.
            c_in_coupler = np.array([0.6, -0.12, 0.0])
            c_in_rocker = np.array([0.0, 0.0, 0.4])

            def world(body: int, p: np.ndarray) -> np.ndarray:
                return d.xpos[body] + d.xmat[body].reshape(3, 3) @ p

            mujoco.mj_forward(m, d)
            rel0_pos = d.xmat[bid["coupler"]].reshape(3, 3).T @ (d.xpos[bid["latch"]] - d.xpos[bid["coupler"]])
            if use_relpose:
                np.testing.assert_allclose(rel0_pos, [0.6, -0.12, 0.0], atol=1e-6)
            conn_res, weld_pos_res, weld_rot_res, crank_range = 0.0, 0.0, 0.0, [0.0, 0.0]
            rocker_track = 0.0
            for i in range(int(6.0 / DT)):
                t = i * DT
                d.ctrl[crank_act.index] = math.radians(45.0) * math.sin(2 * math.pi * 0.5 * t)
                mujoco.mj_step(m, d)
                conn_res = max(conn_res, float(np.linalg.norm(world(bid["coupler"], c_in_coupler) - world(bid["rocker"], c_in_rocker))))
                Rc = d.xmat[bid["coupler"]].reshape(3, 3)
                Rl = d.xmat[bid["latch"]].reshape(3, 3)
                rel = Rc.T @ (d.xpos[bid["latch"]] - d.xpos[bid["coupler"]])
                weld_pos_res = max(weld_pos_res, float(np.linalg.norm(rel - rel0_pos)))
                cosang = (np.trace(Rc.T @ Rl) - 1.0) / 2.0
                weld_rot_res = max(weld_rot_res, math.degrees(math.acos(max(-1.0, min(1.0, cosang)))))
                qc = qpos_of(m, d, "r0_j_crank")
                crank_range = [min(crank_range[0], qc), max(crank_range[1], qc)]
                rocker_track = max(rocker_track, abs(qpos_of(m, d, "r0_j_rocker") - qc))
            print(f"\n[c] four-bar (weld relpose={'set' if use_relpose else 'qpos0'}): crank swept {math.degrees(crank_range[0]):.1f}..{math.degrees(crank_range[1]):.1f} deg; "
                  f"max connect residual = {1000 * conn_res:.3f} mm, max weld residual = {1000 * weld_pos_res:.3f} mm / {weld_rot_res:.3f} deg, "
                  f"parallelogram |q_rocker - q_crank| <= {math.degrees(rocker_track):.3f} deg")
            self.assertTrue(np.all(np.isfinite(d.qpos)))
            self.assertEqual(bad_warnings(d), {})
            self.assertGreater(crank_range[1] - crank_range[0], math.radians(60.0), "the loop must actually move")
            self.assertLess(conn_res, 0.005)
            self.assertLess(weld_pos_res, 0.005)
            self.assertLess(weld_rot_res, 0.5)
            self.assertLess(rocker_track, math.radians(1.0))

    def test_d_wheel_traction_and_tyre_compliance(self) -> None:
        patch = flat_patch()
        design, lp = rigid_box_rover(friction=[1.05, 0.03, 0.012], tire_k=6000.0, tire_b=120.0)
        b = build(design, lp, patch)
        m = b.model
        wheel_geoms = [g for g in range(m.ngeom) if (mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_GEOM, g) or "").startswith("r0_wheel_")]
        chassis_geom = _id(m, mujoco.mjtObj.mjOBJ_GEOM, "r0_chassis_s0")
        self.assertEqual(len(wheel_geoms), 4)
        for g in wheel_geoms:
            np.testing.assert_allclose(m.geom_friction[g], [1.05, 0.03, 0.012])
            np.testing.assert_allclose(m.geom_solref[g], [-6000.0, -120.0])
            np.testing.assert_allclose(m.geom_solimp[g], [0.9, 0.95, 0.001, 0.5, 2.0])
        np.testing.assert_allclose(m.geom_solref[chassis_geom], [0.02, 1.0])
        # Defaults: friction [0.85, 0.02, 0.015], no tyre fields -> MuJoCo default solref.
        dflt, lpd = rigid_box_rover(friction=None)
        for c in dflt["components"]:
            del c["friction"]
        md = build(dflt, lpd, patch).model
        g0 = _id(md, mujoco.mjtObj.mjOBJ_GEOM, "r0_wheel_fl_s0")
        np.testing.assert_allclose(md.geom_friction[g0], [0.85, 0.02, 0.015])
        np.testing.assert_allclose(md.geom_solref[g0], [0.02, 1.0])
        # Only damping given -> critical stiffness (b / 2)^2; absurd SI values are capped and stay stable.
        only_b, lpb = rigid_box_rover(tire_b=100.0)
        np.testing.assert_allclose(build(only_b, lpb, patch).model.geom_solref[g0], [-2500.0, -100.0])
        huge, lph = rigid_box_rover(tire_k=200000.0, tire_b=2000.0)
        hb = build(huge, lph, patch)
        np.testing.assert_allclose(hb.model.geom_solref[g0], [-mb.TIRE_MAX_STIFFNESS, -mb.TIRE_MAX_DAMPING])
        for _ in range(int(3.0 / DT)):
            mujoco.mj_step(hb.model, hb.data)
        self.assertTrue(np.all(np.isfinite(hb.data.qpos)))
        self.assertLess(float(np.max(np.abs(hb.data.qvel))), 0.05, "capped stiff tyre rests quietly")

        def static_compression(tire_k: float) -> tuple[float, float]:
            des, phys = rigid_box_rover(tire_k=tire_k)
            bb = build(des, phys, patch)
            mm, dd = bb.model, bb.data
            for _ in range(int(4.0 / DT)):
                mujoco.mj_step(mm, dd)
            wg = {g for g in range(mm.ngeom) if (mujoco.mj_id2name(mm, mujoco.mjtObj.mjOBJ_GEOM, g) or "").startswith("r0_wheel_")}
            pen = [-dd.contact[i].dist for i in range(dd.ncon) if dd.contact[i].geom1 in wg or dd.contact[i].geom2 in wg]
            root = _id(mm, mujoco.mjtObj.mjOBJ_BODY, "r0_chassis")
            return float(np.mean(pen)), float(dd.xpos[root][2])

        soft_pen, soft_z = static_compression(800.0)
        stiff_pen, stiff_z = static_compression(16000.0)

        def traction(tire_k: float) -> float:
            des, phys = rigid_box_rover(tire_k=tire_k)
            r = drive_course(des, phys, patch, T=6.0, omega=2.5, x_start=-8.0)
            self.assertEqual(r["warnings"], {})
            return r["dist_m"]

        soft_d, stiff_d = traction(800.0), traction(16000.0)
        ideal = 2.5 * WHEEL_R * 6.0
        print(f"\n[d] tyres under {TOTAL_MASS:.0f} kg on Mars g: soft (k=800) compresses {1000 * soft_pen:.4f} mm, stiff (k=16000) {1000 * stiff_pen:.4f} mm "
              f"(x{soft_pen / stiff_pen:.1f}); chassis z {soft_z:.5f} vs {stiff_z:.5f} m; 6 s drive soft {soft_d:.2f} m vs stiff {stiff_d:.2f} m (no-slip {ideal:.2f} m)")
        self.assertGreater(soft_pen, 5.0 * stiff_pen)
        self.assertLess(soft_z, stiff_z)
        self.assertGreater(soft_d, 0.9 * ideal)
        self.assertGreater(stiff_d, 0.9 * ideal)
        self.assertLess(abs(soft_d - stiff_d), 0.05 * ideal)

    def test_e_rough_terrain_rigid_box_vs_suspended_rover(self) -> None:
        patch, rocks = rough_course_patch(seed=11)
        prot = [r["protrusion_m"] for r in rocks]
        self.assertEqual(patch.nrow, 129)
        self.assertAlmostEqual(patch.size_m / (patch.ncol - 1), 0.25)
        self.assertGreaterEqual(len(patch.rocks), 4)
        self.assertGreaterEqual(min(prot), 0.15)
        self.assertLessEqual(max(prot), 0.25)
        course_m = 7.0
        finish_x = -11.5 + course_m
        rigid = drive_course(*rigid_box_rover(), patch, T=15.0, omega=2.0, finish_x=finish_x)
        susp = drive_course(*trailing_arm_rover(), patch, T=15.0, omega=2.0, finish_x=finish_x)
        print(f"\n[e] 0.25 m patch, twist moguls +/-15 cm, {len(rocks)} rocks {min(prot) * 100:.0f}-{max(prot) * 100:.0f} cm, 15 s at 2.0 rad/s, {course_m:.0f} m course")
        print(f"[e] rigid box : {_fmt(rigid)}")
        print(f"[e] suspended : {_fmt(susp)}")
        for r in (rigid, susp):
            self.assertTrue(r["finite"])
            self.assertEqual(r["warnings"], {})
            self.assertFalse(r["tipped"])
        self.assertIsNotNone(susp["finish_t"], "suspended rover must complete the course")
        self.assertIsNone(rigid["finish_t"], "rigid box must not complete the course in the same time")
        self.assertGreater(susp["dist_m"], 1.3 * rigid["dist_m"])
        self.assertGreater(susp["wheel_contact_frac"], 0.8)
        self.assertGreater(susp["wheel_contact_frac"], rigid["wheel_contact_frac"] + 0.25)
        self.assertLess(susp["roll_rate_rms"], 0.75 * rigid["roll_rate_rms"])
        self.assertLess(susp["pitch_rate_rms"], 0.9 * rigid["pitch_rate_rms"])
        self.assertLess(_ang_rate(susp), 0.85 * _ang_rate(rigid))
        self.assertLess(susp["max_tilt_deg"], 0.8 * rigid["max_tilt_deg"])
        self.assertLess(susp["stall_frac"], rigid["stall_frac"])
        self.assertLess(susp["belly_frac"], 0.01)

    def test_e2_rough_terrain_advantage_is_robust_across_rocks_and_speeds(self) -> None:
        ratios, tilts_r, tilts_s = [], [], []
        print()
        for seed in (7, 11, 23):
            patch, _ = rough_course_patch(seed=seed)
            for omega in (1.5, 2.0, 2.5):
                r = drive_course(*rigid_box_rover(), patch, T=15.0, omega=omega)
                s = drive_course(*trailing_arm_rover(), patch, T=15.0, omega=omega)
                ratios.append(s["dist_m"] / r["dist_m"])
                tilts_r.append(r["max_tilt_deg"])
                tilts_s.append(s["max_tilt_deg"])
                print(f"[e2] seed {seed:2d} omega {omega:.1f}: rigid dist {r['dist_m']:5.2f} m contact {100 * r['wheel_contact_frac']:4.1f}% roll {r['roll_rate_rms']:.3f} tilt {r['max_tilt_deg']:4.1f} | "
                      f"suspended dist {s['dist_m']:5.2f} m contact {100 * s['wheel_contact_frac']:4.1f}% roll {s['roll_rate_rms']:.3f} tilt {s['max_tilt_deg']:4.1f}")
                self.assertEqual(r["warnings"], {})
                self.assertEqual(s["warnings"], {})
                self.assertGreater(s["wheel_contact_frac"], r["wheel_contact_frac"] + 0.2)
                self.assertLess(_ang_rate(s), _ang_rate(r))
        wins = sum(x > 1.0 for x in ratios)
        print(f"[e2] suspended/rigid distance ratio: mean {np.mean(ratios):.2f}, min {np.min(ratios):.2f}, suspended farther in {wins}/{len(ratios)}; "
              f"mean max tilt rigid {np.mean(tilts_r):.1f} vs suspended {np.mean(tilts_s):.1f} deg")
        self.assertGreater(float(np.mean(ratios)), 1.25)
        self.assertGreaterEqual(wins, len(ratios) - 2)
        self.assertLess(float(np.mean(tilts_s)), 0.8 * float(np.mean(tilts_r)))

    def test_f_shell_wrapper_geoms_and_tall_template_spawn_and_drive(self) -> None:
        """Wrapped CAD ops (shell/fillet/transform/boolean) keep accurate dims, and tall templates spawn cleanly."""
        import json
        import os
        import re
        from bubble import PhysicsBubble

        # 1) Direct CAD wrapper unwrapping (shell -> fillet -> transform -> box)
        wrapped = {
            "format": "adf/1",
            "name": "Wrapped Box",
            "kind": "vehicle",
            "links": [{
                "id": "chassis",
                "root": True,
                "solids": [{
                    "id": "hull",
                    "material": "aluminum",
                    "cad": {
                        "op": "shell",
                        "thickness": 0.008,
                        "target": {
                            "op": "fillet",
                            "radius": 0.02,
                            "target": {
                                "op": "transform",
                                "pos": [0.1, 0.0, 0.0],
                                "target": {"op": "box", "size": [1.8, 0.44, 1.06]},
                            },
                        },
                    },
                }],
            }],
            "joints": [],
            "components": [],
        }
        wb = mb.build_bubble_model([{"id": "w", "design": wrapped, "pos": [0.0, 0.0]}], flat_patch())
        gid = _id(wb.model, mujoco.mjtObj.mjOBJ_GEOM, "r0_chassis_s0")
        # ADF [1.8, 0.44, 1.06] -> Z-up half-sizes [0.9, 0.53, 0.22]
        np.testing.assert_allclose(wb.model.geom_size[gid], [0.9, 0.53, 0.22], atol=1e-4)
        np.testing.assert_allclose(wb.model.geom_pos[gid], [0.1, 0.0, 0.0], atol=1e-4)

        # 2) All 4 official docs/DESIGN_FORMAT.md adf/1 templates spawn with zero interpenetration and drive cleanly
        doc_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "DESIGN_FORMAT.md")
        with open(doc_path, encoding="utf-8") as fh:
            blocks = re.findall(r"```json\n(\{[\s\S]*?\})\n```", fh.read())
        templates = [json.loads(b) for b in blocks if '"format": "adf/1"' in b]
        self.assertGreaterEqual(len(templates), 4)
        for tmpl in templates:
            b = PhysicsBubble(
                bubble_id=f"tmpl-{tmpl['name']}",
                site="jezero",
                center_adf=(0.0, 0.0),
                machines_cfg=[{"id": "m1", "pos": [0.0, 0.0], "design": tmpl}],
                terrain_cfg={"size_m": 32.0, "grid": 129},
            )
            cgid = _id(b.model, mujoco.mjtObj.mjOBJ_GEOM, "r0_chassis_s0")
            # None of the shell hulls should fall back to the 0.45 x 0.35 x 0.15 placeholder box
            self.assertFalse(np.allclose(b.model.geom_size[cgid], [0.45, 0.35, 0.15], atol=1e-3), tmpl["name"])
            b.set_waypoint("m1", [5.0, 0.0], dig=False)
            max_vz = 0.0
            ck = None
            for _ in range(6):
                for _ in range(250):
                    b.step_substep()
                    v = b.data.qvel[b.machines[0].root_qvel_adr : b.machines[0].root_qvel_adr + 3]
                    max_vz = max(max_vz, abs(float(v[2])))
                res = b.emit_checkpoint()
                ck = res[0] if isinstance(res, tuple) else res
            m = ck["machines"][0]
            self.assertEqual(bad_warnings(b.data), {}, tmpl["name"])
            self.assertLess(max_vz, 2.5, f"{tmpl['name']} catapulted on spawn (max|vz|={max_vz:.2f})")
            self.assertEqual(m["status"], "ok", f"{tmpl['name']} failed: {m}")
            self.assertGreater(m["root_pos"][0], 2.0, f"{tmpl['name']} did not drive forward: {m['root_pos']}")


if __name__ == "__main__":
    unittest.main()
