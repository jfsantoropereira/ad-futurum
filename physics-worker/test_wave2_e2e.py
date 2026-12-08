"""Combined Wave 1 + Wave 2 end-to-end integration test.

Verifies that Track B (multi-vehicle collision bubble + parked proxy),
Track C (Mode A joint damper + Mode B spatial tendon damper runtime tuning),
Track D (cylindrical drill bore + resistive soil + honest voxel edits + H2 energy),
and Track E (`adf-ctrl/1` 50 Hz code controller + live telemetry + v2 replay)
all compose cleanly in one live MuJoCo 4.1 bubble with bit-identical replay.
"""

from __future__ import annotations

import copy
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bubble import PhysicsBubble  # noqa: E402
from protocol import REPLAY_ENVELOPE_VERSION  # noqa: E402
from replay import verify_replay_envelope  # noqa: E402
import test_suspension as ts  # noqa: E402
from test_excavation import _drill_rover_design, _flat_terrain_cfg  # noqa: E402


class TestWave1And2CombinedE2E(unittest.TestCase):
    def test_code_controller_tunes_mode_a_and_b_dampers_drills_soil_in_collision_bubble_and_replays(self) -> None:
        design = copy.deepcopy(_drill_rover_design(hopper_capacity_kg=80.0, drill_length=0.65))
        # Add both Mode A (joint damper on front-left arm) and Mode B (spatial tendon strut on front-right)
        design["components"].extend(
            [
                {
                    "type": "damper",
                    "id": "arm_damp_fl",
                    "link": "chassis",
                    "joint": "j_arm_fl",
                    "damping": 20.0,
                    "min_damping": 5.0,
                    "max_damping": 500.0,
                },
                {
                    "type": "damper",
                    "id": "strut_fr",
                    "link": "chassis",
                    "pos": [0.4, 0.1, 0.35],
                    "link2": "arm_fr",
                    "pos2": [-0.15, 0.0, 0.0],
                    "damping": 60.0,
                    "stiffness": 400.0,
                    "min_damping": 10.0,
                    "max_damping": 600.0,
                    "rest_length": 0.45,
                },
            ]
        )

        # Multi-vehicle bubble: damped drill rig + nearby companion rover + parked proxy obstacle
        b = PhysicsBubble(
            bubble_id="wave2-e2e",
            site="jezero",
            machines_cfg=[
                {
                    "id": "driller",
                    "design": design,
                    "pos": [-2.0, 0.0],
                    "battery_mJ": 2_000_000_000,
                    "control_mode": "brake_hold",
                },
                {
                    "id": "scout",
                    "pos": [3.5, 0.0],
                    "battery_mJ": 2_000_000_000,
                    "control_mode": "brake_hold",
                },
            ],
            parked=[{"id": "parked-hauler", "pos": [0.0, 5.0], "heading": 0.0, "size": [2.4, 1.8, 1.4]}],
            terrain_cfg=_flat_terrain_cfg(grid=129, size_m=32.0),
            t_start_ms=1_796_585_000_000,
            seed=42,
        )

        # Verify both Mode A and Mode B dampers are compiled & exposed to code control
        m_drill = b.machines_by_id["driller"]
        self.assertGreater(int(b.model.ntendon), 0)
        self.assertIn("arm_damp_fl", m_drill.damper_meta)
        self.assertIn("strut_fr", m_drill.damper_meta)
        self.assertEqual(len(m_drill.damper_meta["strut_fr"]["tendons"]), 1)

        # Settle briefly, start a clean checkpoint window
        for _ in range(25):
            b.step_control_tick()
        b.emit_checkpoint()

        # Upload an adf-ctrl/1 program that stiffens both dampers, plunges & spins the drill,
        # watches live Track D `drill_depth_m` and `payload_soil_kg`, and terminates cleanly.
        program = {
            "format": "adf-ctrl/1",
            "initial": "brace_and_drill",
            "max_runtime_s": 20,
            "vars": {"max_depth": 0},
            "states": {
                "brace_and_drill": {
                    "outputs": {
                        "brake": True,
                        "drill": True,
                        "drill_speed": 0.85,
                        "joint_targets": {"j_drill_feed": -0.85},
                        "dampers": {"arm_damp_fl": 220, "strut_fr": 340},
                    },
                    "set_vars": {"max_depth": "max(max_depth, drill_depth_m)"},
                    "transitions": [
                        {"when": "payload_soil_kg >= 5.0 && drill_depth_m >= 0.05", "to": "retract"},
                    ],
                },
                "retract": {
                    "outputs": {
                        "brake": True,
                        "drill": False,
                        "joint_targets": {"j_drill_feed": 0.05},
                        "dampers": {"arm_damp_fl": 40, "strut_fr": 80},
                    },
                    "transitions": [{"when": "state_t_s >= 0.4", "to": "done"}],
                },
                "done": {"terminal": True, "outputs": {"brake": True}},
            },
        }
        b.set_control_program("driller", program)

        # Also command companion scout via timed actuate so both vehicles run simultaneously
        b.set_actuate_command("scout", {"throttle": 0.3, "duration_s": 1.0})

        states_seen: list[str] = []
        for _ in range(300):
            b.step_control_tick()
            st = m_drill.program.state
            if not states_seen or states_seen[-1] != st:
                states_seen.append(st)
            if m_drill.control_mode != "program":
                break

        tele = b.get_machine_telemetry("driller")
        self.assertEqual(states_seen, ["brace_and_drill", "retract", "done"])
        self.assertEqual(tele["control_mode"], "brake_hold")
        self.assertEqual(tele["program"]["stopped_reason"], "terminal:done")
        self.assertGreaterEqual(tele["payload_soil_kg"], 5.0)
        self.assertGreaterEqual(tele["program"]["vars"]["max_depth"], 0.05)
        self.assertEqual(tele["dampers"], {"arm_damp_fl": 40.0, "strut_fr": 80.0})

        # Verify MuJoCo model tendon_damping & dof_damping reflect the final program damper outputs
        tid = m_drill.damper_meta["strut_fr"]["tendons"][0]
        self.assertAlmostEqual(float(b.model.tendon_damping[tid]), 80.0, places=9)

        # Verify honest cylinder voxel edits, H2 energy draw, and bit-identical v2 replay through JSON
        receipt, envelope = b.emit_checkpoint()
        self.assertEqual(envelope["version"], REPLAY_ENVELOPE_VERSION)
        cyl_edits = [e for e in receipt["voxel_edits"] if (e.get("spec") or {}).get("shape") == "cylinder"]
        self.assertGreater(len(cyl_edits), 0, "drill must emit real cylinder voxel edits")
        drill_rec = next(r for r in receipt["machines"] if r["id"] == "driller")
        self.assertGreater(drill_rec["elec_draw_mJ"], 0, "drill actuator must draw real H2 electrical energy")

        replayed = verify_replay_envelope(json.loads(json.dumps(envelope)))
        self.assertTrue(replayed.ok, f"combined Wave 1+2 replay failed: {replayed}")
        self.assertEqual(replayed.actual_final_hash, envelope["final_state_hash"])

    def test_council_r1_replay_window0_lidar_and_toolless_multi_window_yaw_rate(self) -> None:
        # 1. Window-0 replay with lidar obstacle and program armed at bubble open
        terrain_rock = {
            "size_m": 32.0,
            "grid": 65,
            "heights": [[0.0] * 65 for _ in range(65)],
            "rocks": [{"pos": [3.0, 0.35, 0.0], "radii": [0.45, 0.45, 0.45], "euler_xyz": [0.0, 0.0, 0.0], "kind": 0, "material": "rock"}],
        }
        lidar_prog = {
            "format": "adf-ctrl/1",
            "initial": "scan",
            "max_runtime_s": 10,
            "states": {
                "scan": {
                    "outputs": {
                        "throttle": "lidar_front_m < 5.0 ? 0.15 : 0.6",
                        "steer": "lidar_front_m < 5.0 ? 0.5 : 0.0",
                    },
                },
            },
        }
        from control_program import ControlProgram
        b0 = PhysicsBubble(
            bubble_id="r1-window0-lidar",
            site="jezero",
            machines_cfg=[{
                "id": "r0",
                "pos": [0.0, 0.0],
                "battery_mJ": 5e10,
                "control_mode": "program",
                "control": {"program": ControlProgram(lidar_prog).to_snapshot()},
            }],
            terrain_cfg=terrain_rock,
            t_start_ms=1_000_000,
        )
        self.assertEqual(b0.machines[0].control_mode, "program")
        self.assertLess(b0.get_machine_telemetry("r0")["lidar_front_m"], 5.0)
        for _ in range(40):
            b0.step_control_tick()
        self.assertEqual(b0.get_machine_telemetry("r0")["program"]["tick"], 40)
        self.assertAlmostEqual(b0.machines[0].program_cmd.get("steer", 0.0), 0.5, places=4)
        _, env0 = b0.emit_checkpoint()
        rep0 = verify_replay_envelope(json.loads(json.dumps(env0)))
        self.assertTrue(rep0.ok, f"Window-0 lidar replay failed: {rep0}")

        # 2. Tool-less rover reading yaw_rate_deg_s across 4 consecutive checkpoint windows
        toolless, _ = ts.trailing_arm_rover()
        yaw_prog = {
            "format": "adf-ctrl/1",
            "initial": "turn",
            "max_runtime_s": 20,
            "states": {
                "turn": {
                    "outputs": {
                        "throttle": "0.35",
                        "steer": "clamp(0.4 - yaw_rate_deg_s / 50.0, -1.0, 1.0)",
                    },
                },
            },
        }
        b1 = PhysicsBubble(
            bubble_id="r1-toolless-yaw",
            site="jezero",
            machines_cfg=[{
                "id": "tl",
                "design": toolless,
                "pos": [0.0, 0.0],
                "battery_mJ": 5e10,
                "control_mode": "program",
                "control": {"program": ControlProgram(yaw_prog).to_snapshot()},
            }],
            terrain_cfg=_flat_terrain_cfg(grid=65),
            t_start_ms=2_000_000,
        )
        self.assertEqual(b1.machines[0].control_mode, "program")
        for win in range(4):
            for _ in range(50):
                b1.step_control_tick()
            _, env = b1.emit_checkpoint()
            rep = verify_replay_envelope(json.loads(json.dumps(env)))
            self.assertTrue(rep.ok, f"tool-less yaw_rate replay failed on window {win}: {rep}")
        self.assertGreater(b1.get_machine_telemetry("tl")["program"]["tick"], 150)

    def test_council_r1_narrow_bore_zero_world_voxels_rock_bitmasks_parked_ray_and_committed_telemetry(self) -> None:
        import mujoco
        from excavation import carve_cylinder_honest

        terrain_cfg = {
            "size_m": 32.0,
            "grid": 129,
            "heights": [[0.0] * 129 for _ in range(129)],
            "rocks": [{"pos": [2.0, 0.25, 0.0], "radii": [0.35, 0.35, 0.35], "euler_xyz": [0.0, 0.0, 0.0], "kind": 0, "material": "rock"}],
            "voxel_boxes": [{"pos": [4.0, 0.25, 0.0], "size": [0.5, 0.5, 0.5]}],
        }
        b = PhysicsBubble(
            bubble_id="r1-exc-guards",
            site="jezero",
            machines_cfg=[{
                "id": "r",
                "pos": [-2.0, 0.0],
                "battery_mJ": 5e10,
                "committed_soil_kg": 10.0,
                "control_mode": "brake_hold",
            }],
            terrain_cfg=terrain_cfg,
            parked=[{"id": "p0", "pos": [0.0, 0.0], "heading": 0.0, "size": [2.0, 1.4, 1.5]}],
            t_start_ms=3_000_000,
        )
        # 1. Rebuilt bubble telemetry & adf-ctrl/1 vars report total hopper soil (committed + delta),
        # while checkpoint receipt reports delta-since-open (0.0) for physics-bridge soil_base addition.
        tele = b.get_machine_telemetry("r")
        self.assertAlmostEqual(tele["payload_soil_kg"], 10.0, places=4)
        self.assertAlmostEqual(b._program_vars(b.machines[0])["payload_soil_kg"], 10.0, places=4)
        receipt, _ = b.emit_checkpoint()
        self.assertAlmostEqual(receipt["machines"][0]["payload"]["soil_kg"], 0.0, places=4)

        # 2. Rocks & placed voxel boxes use bitmask (3, 3) so tools (2, 2) collide with them
        rock_gid = mujoco.mj_name2id(b.model, mujoco.mjtObj.mjOBJ_GEOM, "rock_0")
        vox_gid = mujoco.mj_name2id(b.model, mujoco.mjtObj.mjOBJ_GEOM, "voxel_0")
        self.assertEqual((int(b.model.geom_contype[rock_gid]), int(b.model.geom_conaffinity[rock_gid])), (3, 3))
        self.assertEqual((int(b.model.geom_contype[vox_gid]), int(b.model.geom_conaffinity[vox_gid])), (3, 3))

        # 3. _ray_ground skips parked_0_box so digging beside a parked proxy never hits its roof
        g_under_parked = b._ray_ground(0.0, 0.0, 3.0, 5.0)
        self.assertTrue(g_under_parked is None or g_under_parked < 0.2, f"expected parked proxy skipped, got {g_under_parked}")

        # 4. Narrow borehole (r=0.04m) centered between 0.25m world voxel samples credits ZERO soil
        vol_miss, hf_miss, sdf_miss = carve_cylinder_honest(b, 0.125, 0.125, 0.04, -0.5, 0.05)
        self.assertEqual(vol_miss, 0.0)
        self.assertFalse(hf_miss)
        self.assertFalse(sdf_miss)

        # Same radius centered on a lattice node (0.0, 0.0) DOES remove world voxels and carves honestly
        vol_hit, hf_hit, _ = carve_cylinder_honest(b, 0.0, 0.0, 0.04, -0.5, 0.05)
        self.assertGreater(vol_hit, 0.0)
        self.assertTrue(hf_hit)

    def test_council_r3_soil_delta_sync_replay_and_preserve_code_control(self) -> None:
        from server import PhysicsWorkerServer

        # 1. payload_soil_delta_kg adjusts live hopper/telemetry and replays bit-identically
        b = PhysicsBubble(
            bubble_id="r3-soil-sync",
            site="jezero",
            machines_cfg=[{
                "id": "r",
                "pos": [0.0, 0.0],
                "battery_mJ": 5e10,
                "committed_soil_kg": 10.0,
                "control_mode": "brake_hold",
            }],
            terrain_cfg=_flat_terrain_cfg(grid=65),
            t_start_ms=4_000_000,
        )
        b.machines[0].payload_soil_kg = 12.5
        b.emit_checkpoint()
        for _ in range(10):
            b.step_control_tick()
        b.apply_machine_update({"machine_id": "r", "payload_soil_delta_kg": -3.25})
        for _ in range(10):
            b.step_control_tick()
        self.assertAlmostEqual(b.machines[0].payload_soil_kg, 9.25, places=4)
        self.assertAlmostEqual(b.get_machine_telemetry("r")["payload_soil_kg"], 19.25, places=4)
        receipt, env = b.emit_checkpoint()
        self.assertAlmostEqual(receipt["machines"][0]["ext"]["soil_adjust_kg"], -3.25, places=4)
        snap = b.capture_snapshot()
        self.assertAlmostEqual(snap["machines"][0]["soil_adjust_kg"], -3.25, places=4)
        rep = verify_replay_envelope(json.loads(json.dumps(env)))
        self.assertTrue(rep.ok, f"payload_soil_delta_kg replay failed: {rep}")

        # 2. preserve_code_control keeps an active program running when a concurrent actuate is rejected,
        #    falls back to stock_firmware on speculative_mode failure when idle, and keeps live-steered manual_drive.
        srv = PhysicsWorkerServer(worker_id="r3-test", host="127.0.0.1", port=0)
        srv.open_bubble({
            "bubble_id": "r3-pcc",
            "site": "jezero",
            "terrain": _flat_terrain_cfg(grid=65),
            "machines": [{"id": "r", "pos": [0.0, 0.0], "battery_mJ": 5e10, "control_mode": "brake_hold"}],
        })
        # Idle machine: speculative_mode=True manual_drive falls back to stock_firmware, while non-speculative live drive stays manual_drive
        ack_spec = srv.control_mode_rpc({
            "bubble_id": "r3-pcc", "machine_id": "r",
            "mode": "manual_drive", "preserve_code_control": True, "speculative_mode": True,
            "waypoint": [4.0, 0.0], "dig": False,
        })
        self.assertEqual(ack_spec["mode"], "stock_firmware")
        ack_live = srv.control_mode_rpc({
            "bubble_id": "r3-pcc", "machine_id": "r",
            "mode": "manual_drive", "preserve_code_control": True,
            "waypoint": [6.0, 0.0], "dig": False,
        })
        self.assertEqual(ack_live["mode"], "manual_drive")

        prog = {
            "format": "adf-ctrl/1",
            "initial": "go",
            "states": {"go": {"outputs": {"throttle": 0.4}, "transitions": []}},
        }
        srv.machine_control_rpc("machine_control_program", {
            "bubble_id": "r3-pcc", "machine_id": "r", "action": "set", "program": prog,
        })
        with self.assertRaises(ValueError):
            srv.machine_control_rpc("machine_actuate", {
                "bubble_id": "r3-pcc", "machine_id": "r",
                "cmd": {"joint_targets": {"no_such_joint": 1.0}, "duration_s": 2.0},
            })
        rec = srv._bubbles["r3-pcc"]
        m_state = rec.bubble.machines_by_id["r"]
        self.assertEqual(m_state.control_mode, "program")
        self.assertTrue(m_state.program is not None and m_state.program.active)
        ack = srv.control_mode_rpc({
            "bubble_id": "r3-pcc", "machine_id": "r",
            "mode": "manual_drive", "preserve_code_control": True, "speculative_mode": True,
            "waypoint": [10.0, 0.0], "dig": False,
        })
        self.assertEqual(ack["mode"], "program")
        self.assertEqual(m_state.control_mode, "program")
        self.assertTrue(m_state.program.active)
        self.assertEqual(m_state.waypoint_adf, [10.0, 0.0])

    def test_council_r7_idempotent_soil_adjust_target_and_replay(self) -> None:
        b = PhysicsBubble(
            bubble_id="r7-soil-target",
            site="jezero",
            machines_cfg=[{
                "id": "r",
                "pos": [0.0, 0.0],
                "battery_mJ": 5e10,
                "committed_soil_kg": 0.0,
                "control_mode": "brake_hold",
            }],
            terrain_cfg=_flat_terrain_cfg(grid=65),
            t_start_ms=5_000_000,
        )
        b.machines[0].payload_soil_kg = 11.0
        b.emit_checkpoint()
        for _ in range(5):
            b.step_control_tick()
        # First delivery of cumulative target -10.0 (with legacy delta also present)
        b.apply_machine_update({
            "machine_id": "r",
            "soil_adjust_target_kg": -10.0,
            "payload_soil_delta_kg": -10.0,
        })
        # Duplicate retry of the exact same target after an ambiguous RPC timeout must be a no-op
        b.apply_machine_update({
            "machine_id": "r",
            "soil_adjust_target_kg": -10.0,
            "payload_soil_delta_kg": -10.0,
        })
        self.assertAlmostEqual(b.machines[0].payload_soil_kg, 1.0, places=4)
        self.assertAlmostEqual(b.machines[0].soil_adjust_kg, -10.0, places=4)
        for _ in range(5):
            b.step_control_tick()
        # Further clip target -10.5 subtracts only the remaining -0.5 kg
        b.apply_machine_update({
            "machine_id": "r",
            "soil_adjust_target_kg": -10.5,
            "payload_soil_delta_kg": -0.5,
        })
        self.assertAlmostEqual(b.machines[0].payload_soil_kg, 0.5, places=4)
        self.assertAlmostEqual(b.machines[0].soil_adjust_kg, -10.5, places=4)
        for _ in range(5):
            b.step_control_tick()
        receipt, env = b.emit_checkpoint()
        self.assertAlmostEqual(receipt["machines"][0]["ext"]["soil_adjust_kg"], -10.5, places=4)
        rep = verify_replay_envelope(json.loads(json.dumps(env)))
        self.assertTrue(rep.ok, f"idempotent soil_adjust_target_kg replay failed: {rep}")


if __name__ == "__main__":
    unittest.main()
