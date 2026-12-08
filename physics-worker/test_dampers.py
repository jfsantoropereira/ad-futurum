"""Unit & physical integration tests for Track C: sprung-mass auto-damping, Mode A/B dampers,
canonical runtime `set_damping()`, snapshot/restore, and bit-identical v2 replay.
"""

from __future__ import annotations

import copy
import math
import os
import sys
import unittest
from typing import Any

import mujoco
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bubble import PhysicsBubble  # noqa: E402
from mjcf_builder import build_bubble_model, build_terrain_patch  # noqa: E402
from protocol import DAMPER_LIMITS, DEFAULT_SUSPENSION_DAMPING_RATIO, REPLAY_ENVELOPE_VERSION  # noqa: E402
from replay import verify_replay_envelope  # noqa: E402


def _flat_terrain_cfg() -> dict[str, Any]:
    return {"size_m": 32.0, "grid": 33, "heights": [[0.0] * 33 for _ in range(33)], "rocks": []}


def _prismatic_drop_rig(
    *,
    joint_damping: float | None = None,
    stiffness: float = 2400.0,
    components: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Minimal 4-post prismatic suspension rover for crisp vertical bounce-settling measurements."""
    links: list[dict[str, Any]] = [
        {
            "id": "chassis",
            "root": True,
            "solids": [
                {"id": "body", "material": "steel", "cad": {"op": "box", "size": [1.4, 0.35, 1.0]}},
            ],
        },
    ]
    joints: list[dict[str, Any]] = []
    comps: list[dict[str, Any]] = list(components or [])
    corners = [
        ("fl", [0.55, -0.25, -0.45]),
        ("fr", [0.55, -0.25, 0.45]),
        ("rl", [-0.55, -0.25, -0.45]),
        ("rr", [-0.55, -0.25, 0.45]),
    ]
    for tag, ppos in corners:
        links.append(
            {
                "id": f"foot_{tag}",
                "solids": [
                    {"id": f"pad_{tag}", "material": "rubber", "cad": {"op": "sphere", "radius": 0.16}},
                ],
            }
        )
        j: dict[str, Any] = {
            "id": f"susp_{tag}",
            "type": "prismatic",
            "parent": "chassis",
            "child": f"foot_{tag}",
            "parent_pos": ppos,
            "child_pos": [0.0, 0.0, 0.0],
            "axis": [0.0, 1.0, 0.0],
            "limits": [-0.25, 0.25],
            "joint_stiffness": stiffness,
            "springref": 0.0,
        }
        if joint_damping is not None:
            j["joint_damping"] = joint_damping
        joints.append(j)
    return {
        "format": "adf/1",
        "name": "prismatic_drop_rig",
        "links": links,
        "joints": joints,
        "components": comps,
    }


def _revolute_arm_rig(
    *,
    joint_damping: float | None = None,
    stiffness: float = 1800.0,
    with_mode_a: bool = False,
    with_mode_b: bool = False,
    mode_a_damping: float = 40.0,
    mode_b_damping: float = 80.0,
) -> dict[str, Any]:
    """4-arm trailing-arm suspension rig supporting Mode A and Mode B dampers."""
    links: list[dict[str, Any]] = [
        {
            "id": "chassis",
            "root": True,
            "solids": [
                {"id": "body", "material": "aluminum", "cad": {"op": "box", "size": [1.4, 0.20, 0.80]}},
            ],
        },
    ]
    joints: list[dict[str, Any]] = []
    comps: list[dict[str, Any]] = []
    arms = [
        ("fl", [0.40, -0.10, -0.72], 0.45),
        ("fr", [0.40, -0.10, 0.72], 0.45),
        ("rl", [-0.40, -0.10, -0.72], -0.45),
        ("rr", [-0.40, -0.10, 0.72], -0.45),
    ]
    for tag, ppos, dx in arms:
        links.append(
            {
                "id": f"arm_{tag}",
                "solids": [
                    {
                        "id": f"bar_{tag}",
                        "material": "aluminum",
                        "cad": {"op": "box", "size": [abs(dx), 0.10, 0.10], "pos": [dx * 0.5, -0.08, 0.0]},
                    },
                ],
            }
        )
        links.append(
            {
                "id": f"wheel_{tag}",
                "solids": [
                    {
                        "id": f"tire_{tag}",
                        "material": "rubber",
                        "cad": {"op": "sphere", "radius": 0.22},
                    },
                ],
            }
        )
        j: dict[str, Any] = {
            "id": f"hinge_{tag}",
            "type": "revolute",
            "parent": "chassis",
            "child": f"arm_{tag}",
            "parent_pos": ppos,
            "child_pos": [0.0, 0.0, 0.0],
            "axis": [0.0, 0.0, 1.0],
            "limits": [-35.0, 35.0],
            "joint_stiffness": stiffness,
            "springref": 0.0,
        }
        if joint_damping is not None:
            j["joint_damping"] = joint_damping
        joints.append(j)
        joints.append(
            {
                "id": f"hub_{tag}",
                "type": "continuous",
                "parent": f"arm_{tag}",
                "child": f"wheel_{tag}",
                "parent_pos": [dx, -0.15, 0.0],
                "child_pos": [0.0, 0.0, 0.0],
                "axis": [0.0, 0.0, 1.0],
                "joint_damping": 0.05,
            }
        )
        if with_mode_a:
            comps.append(
                {
                    "id": f"damp_a_{tag}",
                    "type": "damper",
                    "link": f"arm_{tag}",
                    "joint": f"hinge_{tag}",
                    "damping": mode_a_damping,
                    "min_damping": 0.0,
                    "max_damping": 1200.0,
                }
            )
        if with_mode_b:
            comps.append(
                {
                    "id": f"damp_b_{tag}",
                    "type": "damper",
                    "link": "chassis",
                    "pos": [ppos[0] + dx * 0.8, 0.22, ppos[2]],
                    "link2": f"arm_{tag}",
                    "pos2": [dx * 0.8, -0.04, 0.0],
                    "damping": mode_b_damping,
                    "stiffness": 0.0,
                    "min_damping": 0.0,
                    "max_damping": 2000.0,
                }
            )
    return {
        "format": "adf/1",
        "name": "revolute_arm_rig",
        "links": links,
        "joints": joints,
        "components": comps,
    }


def _drop_bounce_metrics(
    design: dict[str, Any],
    *,
    drop_m: float = 0.35,
    ticks: int = 180,
    dampers_override: dict[str, float] | None = None,
) -> dict[str, float]:
    b = PhysicsBubble(
        bubble_id="drop-test",
        site="proving",
        machines_cfg=[{"id": "rig", "design": design, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
        terrain_cfg=_flat_terrain_cfg(),
        t_start_ms=0,
    )
    if dampers_override:
        b.set_damping("rig", dampers_override)
    m = b.machines[0]
    b.data.qpos[m.root_qpos_adr + 2] += drop_m
    mujoco.mj_forward(b.model, b.data)

    zs: list[float] = []
    vzs: list[float] = []
    for _ in range(ticks):
        b.step_control_tick()
        zs.append(float(b.data.qpos[m.root_qpos_adr + 2]))
        vzs.append(float(b.data.qvel[m.root_qvel_adr + 2]))

    z_eq = float(np.mean(zs[-20:]))
    # Peak rebound overshoot after initial bottom-out
    i_min = int(np.argmin(zs[:60]))
    rebound_peak = max(zs[i_min:]) - z_eq if i_min < len(zs) - 1 else 0.0
    tail_osc = max(zs[-40:]) - min(zs[-40:])
    tail_vz = max(abs(v) for v in vzs[-30:])
    return {
        "z_eq": z_eq,
        "rebound_peak": float(rebound_peak),
        "tail_osc": float(tail_osc),
        "tail_vz": float(tail_vz),
    }


class TestSuspensionDampers(unittest.TestCase):
    def test_sprung_mass_auto_damping_prismatic_and_explicit_zero(self) -> None:
        terrain = build_terrain_patch(size_m=32.0, grid=33, heights=[[0.0] * 33 for _ in range(33)])
        auto_design = _prismatic_drop_rig(joint_damping=None, stiffness=2400.0)
        zero_design = _prismatic_drop_rig(joint_damping=0.0, stiffness=2400.0)

        b_auto = build_bubble_model([{"id": "r", "design": auto_design, "pos": [0.0, 0.0]}], terrain)
        b_zero = build_bubble_model([{"id": "r", "design": zero_design, "pos": [0.0, 0.0]}], terrain)

        # Auto-damping is baked into MJCF XML so model_hash differs deterministically
        self.assertNotEqual(b_auto.model_hash, b_zero.model_hash)

        chassis_bid = mujoco.mj_name2id(b_auto.model, mujoco.mjtObj.mjOBJ_BODY, "r0_chassis")
        chassis_mass = float(b_auto.model.body_mass[chassis_bid])
        m_sprung = chassis_mass / 4.0
        expected_b = 2.0 * DEFAULT_SUSPENSION_DAMPING_RATIO * math.sqrt(2400.0 * m_sprung)

        jid_auto = mujoco.mj_name2id(b_auto.model, mujoco.mjtObj.mjOBJ_JOINT, "r0_susp_fl")
        jid_zero = mujoco.mj_name2id(b_zero.model, mujoco.mjtObj.mjOBJ_JOINT, "r0_susp_fl")
        actual_auto = float(b_auto.model.dof_damping[b_auto.model.jnt_dofadr[jid_auto]])
        actual_zero = float(b_zero.model.dof_damping[b_zero.model.jnt_dofadr[jid_zero]])

        self.assertAlmostEqual(actual_auto, expected_b, delta=max(5.0, 0.10 * expected_b))
        self.assertGreater(actual_auto, 100.0, "sprung-mass auto-damping must use chassis share, not tiny wheel mass")
        self.assertAlmostEqual(actual_zero, 0.0, places=6, msg="explicit joint_damping: 0 must be preserved")

    def test_sprung_mass_auto_damping_revolute_lever_arm(self) -> None:
        terrain = build_terrain_patch(size_m=32.0, grid=33, heights=[[0.0] * 33 for _ in range(33)])
        auto_design = _revolute_arm_rig(joint_damping=None, stiffness=900.0)
        zero_design = _revolute_arm_rig(joint_damping=0.0, stiffness=900.0)

        b_auto = build_bubble_model([{"id": "r", "design": auto_design, "pos": [0.0, 0.0]}], terrain)
        b_zero = build_bubble_model([{"id": "r", "design": zero_design, "pos": [0.0, 0.0]}], terrain)

        jid_auto = mujoco.mj_name2id(b_auto.model, mujoco.mjtObj.mjOBJ_JOINT, "r0_hinge_fl")
        jid_zero = mujoco.mj_name2id(b_zero.model, mujoco.mjtObj.mjOBJ_JOINT, "r0_hinge_fl")
        d_auto = float(b_auto.model.dof_damping[b_auto.model.jnt_dofadr[jid_auto]])
        d_zero = float(b_zero.model.dof_damping[b_zero.model.jnt_dofadr[jid_zero]])

        self.assertGreater(d_auto, 40.0)
        self.assertLessEqual(d_auto, DAMPER_LIMITS["max_damping"])
        self.assertAlmostEqual(d_zero, 0.0, places=6)

    def test_auto_damping_physically_reduces_bounce_overshoot_and_settling(self) -> None:
        m_auto = _drop_bounce_metrics(_prismatic_drop_rig(joint_damping=None, stiffness=2400.0))
        m_zero = _drop_bounce_metrics(_prismatic_drop_rig(joint_damping=0.0, stiffness=2400.0))

        self.assertLess(m_auto["tail_osc"], m_zero["tail_osc"] * 0.25)
        self.assertLess(m_auto["tail_vz"], m_zero["tail_vz"] * 0.25)
        self.assertLess(m_auto["rebound_peak"], m_zero["rebound_peak"])

    def test_mode_a_and_mode_b_dampers_compile_and_physically_damp_bounce(self) -> None:
        design_a = _revolute_arm_rig(joint_damping=0.0, stiffness=260.0, with_mode_a=True, mode_a_damping=1.0)
        design_b = _revolute_arm_rig(joint_damping=0.0, stiffness=260.0, with_mode_b=True, mode_b_damping=2.0)

        # Verify Mode B emits spatial tendons and sites in MuJoCo model
        b_b = PhysicsBubble(
            bubble_id="mode-b-check",
            site="proving",
            machines_cfg=[{"id": "rig", "design": design_b, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=0,
        )
        self.assertEqual(b_b.model.ntendon, 4)
        self.assertEqual(len(b_b.machines[0].spec.dampers), 4)
        self.assertTrue(all(d.mode == "tendon" and d.tendon_id >= 0 for d in b_b.machines[0].spec.dampers))

        # Mode A physical comparison: low vs high damping via runtime set_damping
        low_a = _drop_bounce_metrics(design_a, dampers_override={f"damp_a_{t}": 1.0 for t in ("fl", "fr", "rl", "rr")})
        high_a = _drop_bounce_metrics(design_a, dampers_override={f"damp_a_{t}": 60.0 for t in ("fl", "fr", "rl", "rr")})
        self.assertLess(high_a["tail_osc"], low_a["tail_osc"] * 0.35)
        self.assertLess(high_a["rebound_peak"], low_a["rebound_peak"])

        # Mode B physical comparison: low vs high tendon damping via runtime set_damping
        low_b = _drop_bounce_metrics(design_b, dampers_override={f"damp_b_{t}": 2.0 for t in ("fl", "fr", "rl", "rr")})
        high_b = _drop_bounce_metrics(design_b, dampers_override={f"damp_b_{t}": 400.0 for t in ("fl", "fr", "rl", "rr")})
        self.assertLess(high_b["tail_osc"], low_b["tail_osc"] * 0.35)
        self.assertLess(high_b["rebound_peak"], low_b["rebound_peak"])

    def test_set_damping_validation_clamping_snapshot_restore_and_v2_replay(self) -> None:
        design = _revolute_arm_rig(
            joint_damping=0.0,
            stiffness=900.0,
            with_mode_a=True,
            with_mode_b=True,
            mode_a_damping=40.0,
            mode_b_damping=80.0,
        )
        b = PhysicsBubble(
            bubble_id="damper-replay",
            site="proving",
            machines_cfg=[{"id": "rig", "design": design, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=1_000_000,
        )
        m = b.machines[0]

        # Validation: unknown machine, unknown damper, non-finite value
        with self.assertRaises(KeyError):
            b.set_damping("no-such-machine", {"damp_a_fl": 50.0})
        with self.assertRaises(KeyError):
            b.set_damping("rig", {"no-such-damper": 50.0})
        with self.assertRaises(ValueError):
            b.set_damping("rig", {"damp_a_fl": float("nan")})
        with self.assertRaises(ValueError):
            b.set_damping("rig", {"damp_b_fr": -10.0})

        # Settle briefly and start a clean checkpoint window
        b.data.qpos[m.root_qpos_adr + 2] += 0.25
        mujoco.mj_forward(b.model, b.data)
        for _ in range(10):
            b.step_control_tick()
        b.emit_checkpoint()

        h_before = b.compute_state_hash()
        # Clamping & in-place model mutation
        applied = b.set_damping("rig", {"damp_a_fl": 99999.0, "damp_b_fr": 0.0, "damp_b_fl": 420.0})
        self.assertEqual(applied["damp_a_fl"], 1200.0)
        self.assertEqual(applied["damp_b_fr"], 0.0)
        self.assertEqual(applied["damp_b_fl"], 420.0)

        spec_a = next(d for d in m.spec.dampers if d.damper_id == "damp_a_fl")
        spec_b = next(d for d in m.spec.dampers if d.damper_id == "damp_b_fl")
        self.assertAlmostEqual(float(b.model.dof_damping[spec_a.dof_adr]), 1200.0, places=5)
        self.assertAlmostEqual(float(b.model.tendon_damping[spec_b.tendon_id]), 420.0, places=5)
        self.assertNotEqual(h_before, b.compute_state_hash())

        # Control log recorded canonical op == "set_damping"
        self.assertTrue(any(ev.get("op") == "set_damping" and ev.get("machine_id") == "rig" for ev in b.control_log))

        for _ in range(25):
            b.step_control_tick()
        b.set_damping("rig", {"damp_a_fl": 250.0, "damp_b_fl": 600.0})
        for _ in range(25):
            b.step_control_tick()

        # Snapshot includes sorted dampers and restores in-place into a fresh bubble
        snap = b.get_snapshot()
        self.assertIn("dampers", snap["machines"][0])
        self.assertEqual(list(snap["machines"][0]["dampers"].keys()), sorted(snap["machines"][0]["dampers"].keys()))
        self.assertEqual(snap["machines"][0]["dampers"]["damp_a_fl"], 250.0)
        self.assertEqual(snap["machines"][0]["dampers"]["damp_b_fl"], 600.0)

        fresh = PhysicsBubble(
            bubble_id="damper-replay",
            site="proving",
            machines_cfg=[{"id": "rig", "design": design, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=1_000_000,
        )
        fresh.restore_snapshot(snap)
        self.assertEqual(fresh.compute_state_hash(), b.compute_state_hash())
        self.assertAlmostEqual(float(fresh.model.dof_damping[spec_a.dof_adr]), 250.0, places=5)
        self.assertAlmostEqual(float(fresh.model.tendon_damping[spec_b.tendon_id]), 600.0, places=5)

        # Replay envelope v2 reproduces bit-identical final_state_hash
        _, envelope = b.emit_checkpoint()
        self.assertEqual(envelope["version"], REPLAY_ENVELOPE_VERSION)
        res = verify_replay_envelope(envelope)
        self.assertTrue(res.ok, f"replay failed: {res.reason}")

        # Tampering with logged damper value breaks replay hash
        tampered = copy.deepcopy(envelope)
        for ev in tampered["control_log"]:
            if ev.get("op") == "set_damping":
                ev["dampers"]["damp_b_fl"] = 5.0
                break
        res_bad = verify_replay_envelope(tampered)
        self.assertFalse(res_bad.ok, "tampered set_damping control_log must fail replay hash verification")

    def test_fractional_default_damping_and_terminal_tick_end_replay(self) -> None:
        design = _revolute_arm_rig(
            joint_damping=0.0,
            stiffness=900.0,
            with_mode_a=True,
            with_mode_b=True,
            mode_a_damping=65.1234567,
            mode_b_damping=83.9876543,
        )
        # Tighten one Mode B damper range to verify sub-1e-4 precision survives XML compilation
        for comp in design["components"]:
            if comp["id"] == "damp_b_fr":
                comp["range"] = [0.2, 0.2000001]
        b = PhysicsBubble(
            bubble_id="damper-prec",
            site="proving",
            machines_cfg=[{"id": "rig", "design": design, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=100_000,
        )
        # Immediate snapshot/restore without any set_damping must be bit-identical
        snap0 = b.get_snapshot()
        fresh = PhysicsBubble(
            bubble_id="damper-prec",
            site="proving",
            machines_cfg=[{"id": "rig", "design": design, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=100_000,
        )
        fresh.restore_snapshot(snap0)
        self.assertEqual(fresh.compute_state_hash(), b.compute_state_hash())

        # Record a set_damping right at tick_end (after the final step_control_tick)
        b.emit_checkpoint()
        for _ in range(15):
            b.step_control_tick()
        b.set_damping("rig", {"damp_a_fl": 333.3333333, "damp_b_fl": 777.7777777})
        _, env = b.emit_checkpoint()
        res = verify_replay_envelope(env)
        self.assertTrue(res.ok, f"terminal tick_end set_damping replay failed: {res.reason}")

        # Tampering with that terminal tick_end event must fail replay
        bad_env = copy.deepcopy(env)
        bad_env["control_log"][-1]["dampers"]["damp_a_fl"] = 111.0
        self.assertFalse(verify_replay_envelope(bad_env).ok)

        # Mode A combined damping cap never exceeds DAMPER_LIMITS["max_damping"]
        high_passive = _revolute_arm_rig(
            joint_damping=9000.0,
            stiffness=900.0,
            with_mode_a=True,
            mode_a_damping=4000.0,
        )
        b_cap = PhysicsBubble(
            bubble_id="damper-cap",
            site="proving",
            machines_cfg=[{"id": "rig", "design": high_passive, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=0,
        )
        spec_a = next(d for d in b_cap.machines[0].spec.dampers if d.damper_id == "damp_a_fl")
        self.assertLessEqual(float(b_cap.model.dof_damping[spec_a.dof_adr]), float(DAMPER_LIMITS["max_damping"]) + 1e-9)


if __name__ == "__main__":
    unittest.main()
