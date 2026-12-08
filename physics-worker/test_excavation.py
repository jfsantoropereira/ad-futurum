"""Unit & physical integration tests for Track D: tool contact bitmasks, soil resistance,
honest ground-breaching scoop excavation (zero air/bedrock minting, hopper cap),
cylindrical drill bores with H2 power draw, tightened proving ground, and bit-identical v2 replay.
"""

from __future__ import annotations

import copy
import os
import sys
import unittest
from typing import Any

import mujoco
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import proving as P  # noqa: E402
import test_proving as tp  # noqa: E402
import test_suspension as ts  # noqa: E402
from bubble import PhysicsBubble  # noqa: E402
from excavation import SOIL_DENSITY_KG_M3  # noqa: E402
from protocol import DIG_BREACH_DEFAULTS, REPLAY_ENVELOPE_VERSION  # noqa: E402
from replay import verify_replay_envelope  # noqa: E402


def _flat_terrain_cfg(grid: int = 129, size_m: float = 32.0) -> dict[str, Any]:
    return {
        "size_m": size_m,
        "grid": grid,
        "heights": [[0.0] * grid for _ in range(grid)],
        "rocks": [],
    }


def _drill_rover_design(*, hopper_capacity_kg: float | None = 120.0, drill_length: float = 0.65) -> dict[str, Any]:
    """Build a driller adf/1 vehicle on top of the proven trailing_arm_rover chassis."""
    base, _ = ts.trailing_arm_rover()
    design = copy.deepcopy(base)
    design["name"] = "Core Drill Rover"
    design["links"].append(
        {
            "id": "drill_mast",
            "solids": [
                {
                    "id": "mast_tube",
                    "material": "aluminum",
                    "cad": {"op": "box", "size": [0.08, 0.22, 0.08], "pos": [0.0, 0.14, 0.0]},
                },
            ],
        }
    )
    design["links"].append(
        {
            "id": "drill_bit",
            "solids": [
                {
                    "id": "auger_cyl",
                    "material": "aluminum",
                    "cad": {
                        "op": "cylinder",
                        "radius": 0.06,
                        "height": drill_length,
                        "pos": [0.0, -0.5 * drill_length, 0.0],
                    },
                }
            ],
        }
    )
    design["joints"].append(
        {
            "id": "j_drill_feed",
            "type": "prismatic",
            "parent": "chassis",
            "child": "drill_mast",
            "parent_pos": [0.92, 0.68, 0.0],
            "child_pos": [0.0, 0.0, 0.0],
            "axis": [0.0, 1.0, 0.0],
            "limits": [-1.05, 0.10],
            "joint_damping": 20.0,
            "actuator": {"mode": "position", "stiffness": 3200.0, "damping": 160.0, "max_effort": 900.0, "power_w": 1200.0},
        }
    )
    design["joints"].append(
        {
            "id": "j_drill_spin",
            "type": "continuous",
            "parent": "drill_mast",
            "child": "drill_bit",
            "parent_pos": [0.0, 0.0, 0.0],
            "child_pos": [0.0, 0.0, 0.0],
            "axis": [0.0, 1.0, 0.0],
            "joint_damping": 0.5,
            "actuator": {"mode": "velocity", "damping": 12.0, "max_effort": 140.0, "power_w": 1500.0},
        }
    )
    design["components"].append(
        {
            "id": "core_drill",
            "type": "drill",
            "link": "drill_bit",
            "joint": "j_drill_spin",
            "pos": [0.0, 0.0, 0.0],
            "axis": [0.0, -1.0, 0.0],
            "radius": 0.14,
            "length": drill_length,
        }
    )
    if hopper_capacity_kg is not None:
        design["components"].append(
            {
                "id": "sample_hopper",
                "type": "hopper_bay",
                "link": "chassis",
                "pos": [-0.2, 0.2, 0.0],
                "capacity_kg": hopper_capacity_kg,
            }
        )
    return design


class TestExcavationAndDrilling(unittest.TestCase):
    def test_contact_bitmasks_separate_tools_from_terrain_while_preserving_vehicle_collisions(self) -> None:
        drill_design = _drill_rover_design()
        b = PhysicsBubble(
            bubble_id="masks",
            site="proving",
            machines_cfg=[
                {"id": "d", "design": drill_design, "pos": [-3.0, 0.0], "control_mode": "brake_hold"},
                {"id": "r", "pos": [3.0, 0.0], "control_mode": "brake_hold"},
            ],
            terrain_cfg=_flat_terrain_cfg(grid=33),
            t_start_ms=0,
        )
        m_model = b.model
        hf_gid = mujoco.mj_name2id(m_model, mujoco.mjtObj.mjOBJ_GEOM, "terrain_hf")
        self.assertEqual((int(m_model.geom_contype[hf_gid]), int(m_model.geom_conaffinity[hf_gid])), (1, 1))

        drill_bid = b.machines[0].spec.drills[0].body_id
        scoop_bid = b.machines[1].scoop_body_id
        chassis_bid = b.machines[1].root_body_id

        drill_geoms = [g for g in range(m_model.ngeom) if int(m_model.geom_bodyid[g]) == drill_bid]
        scoop_geoms = [g for g in range(m_model.ngeom) if int(m_model.geom_bodyid[g]) == scoop_bid]
        chassis_geoms = [g for g in range(m_model.ngeom) if int(m_model.geom_bodyid[g]) == chassis_bid]

        self.assertTrue(drill_geoms and scoop_geoms and chassis_geoms)
        for g in drill_geoms + scoop_geoms:
            self.assertEqual((int(m_model.geom_contype[g]), int(m_model.geom_conaffinity[g])), (2, 2))
            self.assertEqual(int(m_model.geom_contype[g]) & int(m_model.geom_conaffinity[hf_gid]), 0)
        for g in chassis_geoms:
            self.assertEqual((int(m_model.geom_contype[g]), int(m_model.geom_conaffinity[g])), (3, 3))
            self.assertNotEqual(int(m_model.geom_contype[g]) & int(m_model.geom_conaffinity[hf_gid]), 0)

    def test_air_digging_yields_zero_soil_and_fails_proving_dig_bank(self) -> None:
        # 1. Default rover waving scoop in air with dig=True harvests 0 kg and emits 0 voxel edits
        b = PhysicsBubble(
            bubble_id="air-dig",
            site="proving",
            machines_cfg=[{"id": "r", "pos": [0.0, 0.0], "control_mode": "manual_drive", "battery_mJ": 5e10}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=0,
        )
        # arm_pitch = -0.6 lifts boom high in air; throttle = 0.5 moves vehicle while dig = False/True
        b.set_manual_command("r", {"throttle": 0.4, "steer": 0.0, "arm_pitch": -0.6, "scoop_pitch": -0.3, "dig": False})
        for _ in range(40):
            b.step_control_tick()
        # Force dig_active via _check_voxel_excavation while scoop is clearly in the air
        m = b.machines[0]
        self.assertGreater(m.excavation.scoop_clearance_m, 0.3)
        self.assertFalse(m.excavation.scoop_breached)
        for _ in range(20):
            b.step_control_tick()
            b._check_voxel_excavation(m, True)
        self.assertEqual(m.payload_soil_kg, 0.0)
        self.assertEqual(len(b._pending_voxel_edits), 0)

        # 2. Proving ground dig_bank rejects an excavator whose scoop cannot reach/breach the bank
        exc = copy.deepcopy(tp.doc_templates()["Articulated Excavator"])
        for j in exc["joints"]:
            if j["id"] == "j_boom":
                j["limits"] = [55.0, 60.0]  # locked high in the air
            elif j["id"] == "j_stick":
                j["limits"] = [-10.0, 5.0]  # stick held straight up -> scoop stays above bank
        res = P.run_proving(exc, terrain_cfg=P.build_fallback_terrain_cfg())
        dg = res["checks"]["dig_bank"]
        self.assertTrue(dg["applicable"])
        self.assertFalse(dg["passed"], "air-digging excavator must fail dig_bank")

    def test_ground_breaching_scoop_feels_soil_resistance_carves_honestly_and_respects_zmin_and_hopper_cap(self) -> None:
        b = PhysicsBubble(
            bubble_id="scoop-breach",
            site="proving",
            machines_cfg=[
                {"id": "r", "pos": [-2.0, 0.0], "control_mode": "stock_firmware", "dig": True, "battery_mJ": 5e10}
            ],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=0,
        )
        m = b.machines[0]
        max_resist_n = 0.0
        saw_breach = False
        min_clr = 1.0
        for _ in range(180):
            b.step_control_tick()
            min_clr = min(min_clr, float(m.excavation.scoop_clearance_m))
            if m.excavation.scoop_breached:
                saw_breach = True
            fmag = float(np.linalg.norm(b.data.xfrc_applied[m.scoop_body_id, :3]))
            max_resist_n = max(max_resist_n, fmag)

        self.assertTrue(saw_breach, f"scoop should breach <= -0.03 m, got min clearance {min_clr:.4f}")
        self.assertLessEqual(min_clr, -float(DIG_BREACH_DEFAULTS["min_breach_m"]))
        self.assertGreater(max_resist_n, 15.0, "breached scoop must feel non-zero smooth resistive soil force")
        self.assertLessEqual(max_resist_n, 950.0, "resistive force must stay bounded")
        self.assertGreater(m.payload_soil_kg, 5.0)
        self.assertGreater(m.excavation.carved_volume_m3, 0.003)
        self.assertAlmostEqual(
            m.payload_soil_kg,
            m.excavation.carved_volume_m3 * SOIL_DENSITY_KG_M3,
            delta=0.25,
        )
        self.assertTrue(any(e["spec"]["shape"] == "box" for e in b._pending_voxel_edits))
        # Terrain was genuinely lowered
        self.assertLess(float(np.min(b.terrain.heights_m)), -0.03)

        # Zero bedrock minting: digging at exact same spot down to z_min stops crediting soil
        b_bed = PhysicsBubble(
            bubble_id="bedrock-cap",
            site="proving",
            machines_cfg=[{"id": "r", "pos": [-6.0, 4.0], "control_mode": "brake_hold", "battery_mJ": 5e10}],
            terrain_cfg=_flat_terrain_cfg(grid=33),
            t_start_ms=0,
        )
        m_bed = b_bed.machines[0]
        # Force terrain z_min right below surface (-0.12 m)
        b_bed.terrain.z_min = -0.12
        off = np.asarray(m_bed.spec.scoop.tip_local_zup, dtype=np.float64)
        for i in range(16):
            b_bed.data.xmat[m_bed.scoop_body_id] = np.eye(3).ravel()
            # Tiny sweep oscillation so sweep speed >= 0.04 m/s while staying over the same cell
            x_osc = 0.0 + (0.04 if i % 2 == 0 else -0.04)
            b_bed.data.xpos[m_bed.scoop_body_id] = np.array([x_osc, 0.0, -0.25]) - off
            b_bed.sim_time_ms += 250.0
            b_bed._check_voxel_excavation(m_bed, True)
        kg_after_floor = m_bed.payload_soil_kg
        edits_after_floor = len(b_bed._pending_voxel_edits)
        self.assertGreater(kg_after_floor, 0.0)
        # Additional bites at the same floored location must mint ZERO soil and ZERO edits
        for i in range(10):
            b_bed.data.xmat[m_bed.scoop_body_id] = np.eye(3).ravel()
            x_osc = 0.0 + (0.04 if i % 2 == 0 else -0.04)
            b_bed.data.xpos[m_bed.scoop_body_id] = np.array([x_osc, 0.0, -0.25]) - off
            b_bed.sim_time_ms += 250.0
            b_bed._check_voxel_excavation(m_bed, True)
        self.assertEqual(m_bed.payload_soil_kg, kg_after_floor, "no soil may be minted once z_min floor is reached")
        self.assertEqual(len(b_bed._pending_voxel_edits), edits_after_floor)

        # Hopper capacity clamp: small hopper caps payload_soil_kg cleanly
        b_cap = PhysicsBubble(
            bubble_id="hopper-cap",
            site="proving",
            machines_cfg=[
                {"id": "r", "pos": [-2.0, 0.0], "control_mode": "stock_firmware", "dig": True, "battery_mJ": 5e10}
            ],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=0,
        )
        b_cap.machines[0].spec.hopper_capacity_kg = 10.0
        for _ in range(250):
            b_cap.step_control_tick()
        self.assertGreater(b_cap.machines[0].payload_soil_kg, 0.0)
        self.assertLessEqual(b_cap.machines[0].payload_soil_kg, 10.0 + 1e-6)

    def test_cylindrical_drill_bore_energy_carving_length_cap_and_proving_stage(self) -> None:
        design = _drill_rover_design(hopper_capacity_kg=120.0, drill_length=0.65)

        # 1. Compare electrical energy draw spinning in air vs drilling into ground (H2 resistive torque)
        def run_drill_trial(*, plunge: bool, battery_mj: float = 5e10) -> tuple[PhysicsBubble, float, float, float]:
            b = PhysicsBubble(
                bubble_id="drill-trial",
                site="proving",
                machines_cfg=[
                    {"id": "dr", "design": design, "pos": [0.0, 0.0], "control_mode": "external_ws", "battery_mJ": battery_mj}
                ],
                terrain_cfg=_flat_terrain_cfg(),
                t_start_ms=0,
            )
            m = b.machines[0]
            feed_slot = next(a.slot for a in m.spec.actuators if "drill_feed" in a.joint_name)
            spin_slot = next(a.slot for a in m.spec.actuators if a.role == "drill")
            n_act = len(m.spec.actuators)
            ctrl = [0.0] * n_act
            ctrl[feed_slot] = -0.95 if plunge else 0.10
            ctrl[spin_slot] = 10.0
            from protocol import ControlFrame

            max_tau = 0.0
            for seq in range(1, 140):
                b.apply_control_frame(
                    ControlFrame(1, seq, 0.0, 0, 100, 100, n_act, False, tuple(ctrl)),
                    machine_id="dr",
                    _record=False,
                )
                b.step_control_tick()
                drill_bid = m.spec.drills[0].body_id
                max_tau = max(max_tau, float(np.linalg.norm(b.data.xfrc_applied[drill_bid, 3:])))
            return b, m.cum_elec_j, m.payload_soil_kg, max_tau

        b_air, elec_air, kg_air, tau_air = run_drill_trial(plunge=False)
        b_dig, elec_dig, kg_dig, tau_dig = run_drill_trial(plunge=True)
        _, elec_dead, kg_dead, _ = run_drill_trial(plunge=True, battery_mj=0.0)

        self.assertEqual(kg_air, 0.0, "spinning drill in air must carve 0 kg")
        self.assertEqual(kg_dead, 0.0, "unpowered drill must carve 0 kg")
        self.assertGreater(kg_dig, 5.0, "plunged spinning drill must carve real borehole soil")
        self.assertGreater(tau_dig, 1.0, "plunged spinning drill must experience resistive cutting torque")
        self.assertGreater(elec_dig, elec_air, "drilling under soil cutting torque must draw more H2 energy than air spin")
        self.assertGreaterEqual(b_dig.machines[0].excavation.drill_rpm, DIG_BREACH_DEFAULTS["min_drill_rpm"])
        self.assertGreater(b_dig.machines[0].excavation.drill_depth_m, 0.05)
        self.assertLessEqual(b_dig.machines[0].excavation.drill_depth_m, 0.65 + 1e-6)
        cyl_edits = [e for e in b_dig._pending_voxel_edits if e["spec"].get("shape") == "cylinder"]
        self.assertGreater(len(cyl_edits), 0, "drill must emit cylinder voxel edits")
        spec0 = cyl_edits[0]["spec"]
        self.assertEqual(set(spec0.keys()), {"shape", "x", "z", "radius", "y0", "y1"})
        self.assertAlmostEqual(spec0["radius"], 0.14, places=3)
        self.assertLess(spec0["y0"], -0.03)
        # Telemetry exposes drill fields
        tel = b_dig.machine_telemetry(b_dig.machines[0])
        self.assertIn("drill_depth_m", tel)
        self.assertIn("drill_active", tel)
        self.assertIn("drill_rpm", tel)

        # 2. Full proving ground auto-runs `drill_bore` for drillers and PASSES!
        _, lp = ts.trailing_arm_rover()
        res = P.run_proving(design, link_physics=lp, terrain_cfg=P.build_fallback_terrain_cfg())
        self.assertIn("drill_bore", res["checks"])
        db = res["checks"]["drill_bore"]
        self.assertTrue(db["applicable"])
        self.assertTrue(db["passed"], f"drill_bore failed: {db['failures']}")
        self.assertGreaterEqual(db["max_rpm"], DIG_BREACH_DEFAULTS["min_drill_rpm"])
        self.assertLessEqual(db["min_clearance_m"], -DIG_BREACH_DEFAULTS["min_breach_m"])
        self.assertGreater(db["carved_volume_m3"], 0.0)
        self.assertGreater(db["soil_kg"], 0.0)
        self.assertGreater(db["elec_wh"], 0.0)
        self.assertTrue(res["passed"], f"driller full proving failed: {res['failures']}")

        # 3. Explicitly requesting `drill_bore` on a non-driller fails cleanly
        non_driller, lp = ts.trailing_arm_rover()
        res_nd = P.run_proving(non_driller, link_physics=lp, stages=["drill_bore"])
        self.assertIn("drill_bore", res_nd["checks"])
        self.assertFalse(res_nd["checks"]["drill_bore"]["passed"])

    def test_excavation_and_drilling_snapshot_restore_and_v2_replay_are_bit_identical(self) -> None:
        drill_design = _drill_rover_design()
        b = PhysicsBubble(
            bubble_id="exc-replay",
            site="proving",
            machines_cfg=[
                {"id": "scoop", "pos": [-3.0, 0.0], "control_mode": "stock_firmware", "dig": True, "battery_mJ": 5e10},
                {"id": "dr", "design": drill_design, "pos": [3.0, 0.0], "control_mode": "external_ws", "battery_mJ": 5e10},
            ],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=2_000_000,
        )
        m_dr = b.machines[1]
        feed_slot = next(a.slot for a in m_dr.spec.actuators if "drill_feed" in a.joint_name)
        spin_slot = next(a.slot for a in m_dr.spec.actuators if a.role == "drill")
        n_act = len(m_dr.spec.actuators)
        ctrl = [0.0] * n_act
        ctrl[feed_slot] = -0.90
        ctrl[spin_slot] = 10.0

        from protocol import ControlFrame

        # Settle briefly and open checkpoint window
        for _ in range(15):
            b.step_control_tick()
        b.emit_checkpoint()

        for seq in range(1, 100):
            b.apply_control_frame(
                ControlFrame(1, seq, 0.0, 1, 100, 100, n_act, False, tuple(ctrl)),
                machine_id="dr",
            )
            b.step_control_tick()

        self.assertGreater(b.machines[0].payload_soil_kg, 0.0, "scoop should have carved during window")
        self.assertGreater(b.machines[1].payload_soil_kg, 0.0, "drill should have carved during window")

        # Snapshot/restore preserves exact excavation state and hash
        snap = b.get_snapshot()
        self.assertIn("excavation", snap["machines"][0])
        self.assertIn("excavation", snap["machines"][1])
        fresh = PhysicsBubble(
            bubble_id="exc-replay",
            site="proving",
            machines_cfg=b._init_machines_cfg,
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=2_000_000,
        )
        fresh.restore_snapshot(snap)
        self.assertEqual(fresh.compute_state_hash(), b.compute_state_hash())

        # Full v2 replay reproduces bit-identical final_state_hash
        _, envelope = b.emit_checkpoint()
        self.assertEqual(envelope["version"], REPLAY_ENVELOPE_VERSION)
        res = verify_replay_envelope(envelope)
        self.assertTrue(res.ok, f"excavation+drill replay failed: {res.reason}")

    def test_review_regressions_coasting_invalid_drill_committed_hopper_and_canonical_edit(self) -> None:
        from excavation import extract_drill_specs, extract_hopper_capacity_kg
        from protocol import ControlFrame

        # 1. Invalid drill bindings rejected (prismatic spin joint, sibling wheel joint, misaligned axis)
        bad_prismatic = _drill_rover_design()
        for c in bad_prismatic["components"]:
            if c["type"] == "drill":
                c["joint"] = "j_drill_feed"  # real prismatic joint in design!
        self.assertEqual(extract_drill_specs(bad_prismatic, "r0_"), [])

        bad_sibling = _drill_rover_design()
        wheel_jid = next(
            j["id"] for j in bad_sibling["joints"]
            if j.get("type") == "continuous" and j["id"] != "j_drill_spin"
        )
        for c in bad_sibling["components"]:
            if c["type"] == "drill":
                c["joint"] = wheel_jid  # real sibling continuous wheel joint, not ancestor of drill_bit!
        self.assertEqual(extract_drill_specs(bad_sibling, "r0_"), [])

        bad_axis = _drill_rover_design()
        for j in bad_axis["joints"]:
            if j["id"] == "j_drill_spin":
                j["axis"] = [1.0, 0.0, 0.0]  # perpendicular to drill axis [0, -1, 0]!
        self.assertEqual(extract_drill_specs(bad_axis, "r0_"), [])

        # 2. Sizeless hopper_bay defaults to 1.0 * 0.5 * 1.0 * 1500 = 750 kg
        sizeless_design = {"components": [{"id": "hb", "type": "hopper_bay", "link": "chassis"}]}
        self.assertAlmostEqual(float(extract_hopper_capacity_kg(sizeless_design) or 0.0), 750.0, places=4)

        # 3. committed_soil_kg + payload_soil_kg never exceeds hopper_capacity_kg
        b_comm = PhysicsBubble(
            bubble_id="hopper-committed",
            site="proving",
            machines_cfg=[{
                "id": "r",
                "pos": [-2.0, 0.0],
                "control_mode": "stock_firmware",
                "dig": True,
                "battery_mJ": 5e10,
                "committed_soil_kg": 95.0,
            }],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=0,
        )
        b_comm.machines[0].spec.hopper_capacity_kg = 100.0
        for _ in range(180):
            b_comm.step_control_tick()
        self.assertGreater(b_comm.machines[0].payload_soil_kg, 0.0)
        self.assertLessEqual(95.0 + b_comm.machines[0].payload_soil_kg, 100.0 + 1e-9)

        # 4. Coasting drill (motor off / zero torque while spinning) earns 0 kg
        design = _drill_rover_design(hopper_capacity_kg=120.0, drill_length=0.65)
        b_coast = PhysicsBubble(
            bubble_id="drill-coast",
            site="proving",
            machines_cfg=[{"id": "dr", "design": design, "pos": [0.0, 0.0], "control_mode": "external_ws", "battery_mJ": 5e10}],
            terrain_cfg=_flat_terrain_cfg(),
            t_start_ms=0,
        )
        m_c = b_coast.machines[0]
        feed_slot = next(a.slot for a in m_c.spec.actuators if "drill_feed" in a.joint_name)
        spin_slot = next(a.slot for a in m_c.spec.actuators if a.role == "drill")
        n_act = len(m_c.spec.actuators)
        ctrl_plunge = [0.0] * n_act
        ctrl_plunge[feed_slot] = -0.95
        ctrl_plunge[spin_slot] = 0.0
        # Plunge without spinning, then inject free-coasting spin velocity with zero motor drive
        for seq in range(1, 50):
            b_coast.apply_control_frame(ControlFrame(1, seq, 0.0, 0, 100, 100, n_act, False, tuple(ctrl_plunge)), machine_id="dr", _record=False)
            b_coast.step_control_tick()
        drill = m_c.spec.drills[0]
        b_coast.data.qvel[drill.dof_adr] = 12.0  # > 110 rpm free coasting
        b_coast.model.actuator_gainprm[drill.actuator_index, 0] = 0.0  # disable drill motor completely
        b_coast.model.actuator_biasprm[drill.actuator_index, :] = 0.0
        kg_before = m_c.payload_soil_kg
        work_before = m_c.excavation.drill_work_j
        for seq in range(50, 90):
            b_coast.data.qvel[drill.dof_adr] = 12.0
            b_coast.apply_control_frame(ControlFrame(1, seq, 0.0, 0, 100, 100, n_act, False, tuple(ctrl_plunge)), machine_id="dr", _record=False)
            b_coast.step_control_tick()
        self.assertEqual(m_c.payload_soil_kg, kg_before, "unpowered coasting drill must earn 0 kg")
        self.assertEqual(m_c.excavation.drill_work_j, work_before)

        # 5. Isolated spin-only H2 energy comparison at IDENTICAL feed pose (cutting soil vs empty pit)
        def run_isolated_drill(ground_y: float) -> tuple[PhysicsBubble, float]:
            tcfg = {
                "size_m": 32.0,
                "grid": 65,
                "heights": [[ground_y] * 65 for _ in range(65)],
                "z_min": -4.0,
                "z_max": 3.0,
            }
            b_iso = PhysicsBubble(
                bubble_id="drill-iso",
                site="proving",
                machines_cfg=[{"id": "dr", "design": design, "pos": [0.0, 0.0], "control_mode": "external_ws", "battery_mJ": 5e10}],
                terrain_cfg=tcfg,
                t_start_ms=0,
            )
            m_iso = b_iso.machines[0]
            # First settle chassis & plunge mast to the exact same feed target with spin=0
            ctrl0 = [0.0] * n_act
            ctrl0[feed_slot] = -0.95
            for seq in range(1, 50):
                b_iso.apply_control_frame(ControlFrame(1, seq, 0.0, 0, 100, 100, n_act, False, tuple(ctrl0)), machine_id="dr", _record=False)
                b_iso.step_control_tick()
            # Measure energy ONLY during the spin window at identical feed target
            e0 = m_iso.cum_elec_j
            ctrl1 = list(ctrl0)
            ctrl1[spin_slot] = 10.0
            for seq in range(50, 130):
                b_iso.apply_control_frame(ControlFrame(1, seq, 0.0, 0, 100, 100, n_act, False, tuple(ctrl1)), machine_id="dr", _record=False)
                b_iso.step_control_tick()
            return b_iso, m_iso.cum_elec_j - e0

        b_soil, e_soil = run_isolated_drill(0.0)
        # Dig a localized pit directly under the drill (leaving wheels on 0.0 ground) so chassis & mast pose match identically!
        tcfg_pit = {
            "size_m": 32.0,
            "grid": 65,
            "heights": [[0.0] * 65 for _ in range(65)],
            "z_min": -4.0,
            "z_max": 3.0,
        }
        b_pit = PhysicsBubble(
            bubble_id="drill-pit",
            site="proving",
            machines_cfg=[{"id": "dr", "design": design, "pos": [0.0, 0.0], "control_mode": "external_ws", "battery_mJ": 5e10}],
            terrain_cfg=tcfg_pit,
            t_start_ms=0,
        )
        b_pit.apply_voxel_edit({"op": "dig", "spec": {"shape": "cylinder", "x": 0.92, "z": 0.0, "radius": 0.45, "y0": -2.5, "y1": 0.2}}, _record=False)
        ctrl0 = [0.0] * n_act
        ctrl0[feed_slot] = -0.95
        for seq in range(1, 50):
            b_pit.apply_control_frame(ControlFrame(1, seq, 0.0, 0, 100, 100, n_act, False, tuple(ctrl0)), machine_id="dr", _record=False)
            b_pit.step_control_tick()
        e0_pit = b_pit.machines[0].cum_elec_j
        ctrl1 = list(ctrl0)
        ctrl1[spin_slot] = 10.0
        for seq in range(50, 130):
            b_pit.apply_control_frame(ControlFrame(1, seq, 0.0, 0, 100, 100, n_act, False, tuple(ctrl1)), machine_id="dr", _record=False)
            b_pit.step_control_tick()
        e_pit = b_pit.machines[0].cum_elec_j - e0_pit
        self.assertGreater(e_soil, e_pit, "isolated cutting torque must draw strictly more H2 energy at identical feed pose")

        # 6. Canonical edit round-trip produces bit-identical terrain_patch_hash
        edits = list(b_soil._pending_voxel_edits)
        self.assertGreater(len(edits), 0)
        b_rep = PhysicsBubble(
            bubble_id="drill-roundtrip",
            site="proving",
            machines_cfg=[{"id": "dr", "design": design, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg={
                "size_m": 32.0,
                "grid": 65,
                "heights": [[0.0] * 65 for _ in range(65)],
                "z_min": -4.0,
                "z_max": 3.0,
            },
            t_start_ms=0,
        )
        for ev in edits:
            b_rep.apply_voxel_edit(ev, _record=False)
        self.assertEqual(b_rep.terrain_patch_hash, b_soil.terrain_patch_hash)


if __name__ == "__main__":
    unittest.main()
