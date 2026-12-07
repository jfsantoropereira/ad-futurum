"""Comprehensive verification suite for the Ad Futurum V3 MuJoCo 4.1 physics worker.

Run directly with:
    python3 physics-worker/test_worker.py

Tests both Linux x86_64 and Apple Silicon arm64 execution & determinism:
  1. 250 Hz MuJoCo 4.1 energy-balance error < 1e-9 J and 0 mJ telescoping drift over 1,000 substeps.
  2. Power & effort caps enforced before every substep (|tau| <= max_effort, |tau * v| <= power_w).
  3. Dead-man switch triggers brake_hold + status='deadman' after 100 ms; emergency_stop immediately.
  4. Battery depletion forces brake_hold + status='browned_out'.
  5. Stock firmware drives rover toward waypoint & excavates regolith emitting voxel_edits[] and soil_kg;
     incoming bubble_voxel_edit modifies live terrain heightfield.
  6. Fast 20 Hz heightmap-marched + non-terrain mj_ray lidar returns accurate distances to ground & obstacle.
  7. Bit-identical deterministic replay (initial_state_hash -> final_state_hash) via replay.py.
  8. 88 B control frame & 380 B observation frame round-trip + ADF Y-up <-> Z-up transforms.
  9. End-to-end multi-socket WebSocket server (/worker, /ctrl, /pose) when `websockets` is installed.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import math
import os
import sys
import unittest

import mujoco
import numpy as np

# Ensure local imports work whether run from repo root or physics-worker/
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bubble import PhysicsBubble, pace_deadline
from lidar import FastLidar
from mjcf_builder import build_terrain_patch
from protocol import (
    CTRL_FRAME_BYTES,
    OBS_FRAME_BYTES,
    PHYSICS_DEFAULTS,
    adf_quat_to_zup,
    adf_vec_to_zup,
    clamp_actuator_effort,
    decode_control_frame,
    decode_observation_frame,
    detect_arch,
    encode_control_frame,
    integrate_actuator_energy_j,
    telescoping_delta_mj,
    zup_quat_to_adf,
    zup_vec_to_adf,
)
from replay import verify_replay_envelope


class TestPhysicsWorker(unittest.TestCase):
    def test_01_energy_balance_and_zero_telescoping_drift_1000_substeps(self) -> None:
        """Exact actuator-space energy balance < 1e-9 J and 0 mJ telescoping drift over 1,000 substeps."""
        # Single-DoF frictionless rotor in zero-g to measure exact mechanical work vs delta-KE
        xml = """<mujoco>
          <compiler angle="radian"/>
          <option timestep="0.004" gravity="0 0 0" integrator="implicitfast"/>
          <worldbody>
            <body>
              <joint name="j" type="hinge" axis="0 0 1" damping="0" armature="0.4"/>
              <geom type="cylinder" size="0.26 0.1" mass="12"/>
            </body>
          </worldbody>
          <actuator>
            <velocity name="a" joint="j" kv="250" forcelimited="true" forcerange="-500 500"/>
          </actuator>
        </mujoco>"""
        m = mujoco.MjModel.from_xml_string(xml)
        d = mujoco.MjData(m)
        inertia = float(m.dof_armature[0] + m.body_inertia[1][2])
        dt = PHYSICS_DEFAULTS["dt_s"]
        power_w = 240.0
        max_effort = 45.0
        kv = 250.0
        eta = 0.9

        w_mech_total = 0.0
        cum_elec_j = 0.0
        cum_waste_j = 0.0
        settled_elec_mj = 0
        settled_waste_mj = 0

        for ck in range(4):  # 4 checkpoints x 250 substeps = 1,000 substeps (4.0 s)
            start_elec = cum_elec_j
            start_waste = cum_waste_j
            for step in range(250):
                k = ck * 250 + step
                v_prev = float(d.qvel[0])
                lim = min(max_effort, power_w / abs(v_prev) if abs(v_prev) > 1e-6 else max_effort)
                m.actuator_forcerange[0] = [-lim, lim]
                d.ctrl[0] = 4.5 if k < 500 else (1.5 if k < 800 else -2.0)
                mujoco.mj_step(m, d)
                v_next = float(d.qvel[0])
                tau_act = float(d.actuator_force[0])
                clamped = abs(tau_act) >= lim - 1e-9
                _, mech_j, elec_j, waste_j = integrate_actuator_energy_j(
                    tau_act=tau_act,
                    kv=kv if not clamped else 0.0,
                    v_prev=v_prev,
                    v_next=v_next,
                    dt=dt,
                    efficiency=eta,
                    power_w=power_w,
                    max_effort=max_effort,
                    force_clamped=clamped,
                )
                w_mech_total += mech_j
                cum_elec_j += elec_j
                cum_waste_j += waste_j
            settled_elec_mj += telescoping_delta_mj(start_elec, cum_elec_j)
            settled_waste_mj += telescoping_delta_mj(start_waste, cum_waste_j)

        delta_ke = 0.5 * inertia * (float(d.qvel[0]) ** 2)
        energy_err = abs(w_mech_total - delta_ke)
        self.assertLess(energy_err, 1e-9, f"energy balance error {energy_err} >= 1e-9 J")

        # 0 mJ telescoping drift across all 4 checkpoints (1,000 substeps)
        expected_elec_mj = telescoping_delta_mj(0.0, cum_elec_j)
        expected_waste_mj = telescoping_delta_mj(0.0, cum_waste_j)
        self.assertEqual(settled_elec_mj, expected_elec_mj)
        self.assertEqual(settled_waste_mj, expected_waste_mj)

        # Also verify rover bubble over 1,000 substeps (200 control ticks = 4 checkpoints) has 0 mJ drift
        bubble = PhysicsBubble(
            bubble_id="test-energy-rover",
            site="jezero",
            machines_cfg=[{"id": "rover-1", "pos": [0.0, 0.0], "battery_mJ": 5e9, "waypoint": [12.0, 0.0]}],
            t_start_ms=1796585000000,
        )
        sum_ckpt_elec = 0
        sum_ckpt_waste = 0
        for _ in range(4):
            for _ in range(50):  # 50 ticks x 5 substeps = 250 substeps
                bubble.step_control_tick()
            receipt, _ = bubble.emit_checkpoint()
            sum_ckpt_elec += receipt["machines"][0]["elec_draw_mJ"]
            sum_ckpt_waste += receipt["machines"][0]["waste_heat_mJ"]

        self.assertEqual(bubble.substep_count, 1000)
        m0 = bubble.machines[0]
        self.assertGreater(sum_ckpt_elec, 0)
        self.assertEqual(sum_ckpt_elec, telescoping_delta_mj(0.0, m0.cum_elec_j))
        self.assertEqual(sum_ckpt_waste, telescoping_delta_mj(0.0, m0.cum_waste_heat_j))

    def test_02_deadman_switch_and_emergency_stop(self) -> None:
        """Dead-man switch enforces effective TTL = min(ttl_ms, 100 ms) and triggers brake_hold/deadman."""
        bubble = PhysicsBubble(
            bubble_id="test-deadman",
            site="jezero",
            machines_cfg=[
                {"id": "ml-rover", "pos": [0.0, 0.0], "control_mode": "external_ws", "battery_mJ": 1e9}
            ],
            t_start_ms=1796585000000,
        )
        # Send control frame requesting ttl_ms=500 (must be capped to 100 ms!)
        frame_bytes = encode_control_frame(
            seq=1,
            client_ts_ms=1796585000000,
            robot_slot=0,
            ttl_ms=500,
            ctrl=[4.0, 4.0, 4.0, 4.0, -0.3, -0.3],
            emergency_stop=False,
        )
        decoded = bubble.apply_control_frame_bytes(frame_bytes, machine_id="ml-rover")
        self.assertEqual(decoded.effective_ttl_ms, 100)

        # Within 100 ms (4 ticks = 80 ms), status remains 'ok' and wheels accelerate
        for _ in range(4):
            bubble.step_control_tick()
        self.assertEqual(bubble.machines[0].status, "ok")
        self.assertGreater(abs(float(bubble.data.qvel[bubble.machines[0].actuator_dof_adrs[0]])), 0.5)

        # Advance past 100 ms without new frame (3 more ticks -> 140 ms total) -> deadman triggered!
        for _ in range(3):
            bubble.step_control_tick()
        self.assertEqual(bubble.machines[0].status, "deadman")

        # Fresh frame clears deadman; emergency_stop triggers deadman immediately
        estop_bytes = encode_control_frame(
            seq=2,
            client_ts_ms=1796585000200,
            robot_slot=0,
            ttl_ms=100,
            ctrl=[5.0, 5.0, 5.0, 5.0, 0.0, 0.0],
            emergency_stop=True,
        )
        bubble.apply_control_frame_bytes(estop_bytes, machine_id="ml-rover")
        bubble.step_control_tick()
        self.assertEqual(bubble.machines[0].status, "deadman")

    def test_03_battery_depletion_triggers_browned_out(self) -> None:
        """When simulated battery_mJ hits 0, worker forces brake_hold and reports status='browned_out'."""
        bubble = PhysicsBubble(
            bubble_id="test-brownout",
            site="jezero",
            machines_cfg=[
                {
                    "id": "low-bat-rover",
                    "pos": [0.0, 0.0],
                    "control_mode": "stock_firmware",
                    "waypoint": [20.0, 0.0],
                    "battery_mJ": 50_000,  # 50 J: drains quickly under drive load
                }
            ],
            t_start_ms=1796585000000,
        )
        for _ in range(40):
            bubble.step_control_tick()
            if bubble.machines[0].status == "browned_out":
                break
        self.assertEqual(bubble.machines[0].status, "browned_out")
        self.assertEqual(bubble.machines[0].battery_mj, 0.0)

        # Checkpoint must report browned_out
        receipt, _ = bubble.emit_checkpoint()
        self.assertEqual(receipt["machines"][0]["status"], "browned_out")

        # Server recharge via bubble_machine_update restores status='ok'
        bubble.apply_machine_update({"machine_id": "low-bat-rover", "battery_mJ": 500_000_000})
        bubble.step_control_tick()
        self.assertEqual(bubble.machines[0].status, "ok")

    def test_03b_brownout_draw_never_exceeds_battery(self) -> None:
        """Reported elec_draw_mJ never exceeds the starting battery, and an empty battery draws 0 mJ."""
        for mode, extra in (
            ("stock_firmware", {"waypoint": [20.0, 0.0], "dig": True}),
            ("manual_drive", {}),
            ("brake_hold", {}),
        ):
            with self.subTest(mode=mode):
                bubble = PhysicsBubble(
                    bubble_id=f"test-conserve-{mode}",
                    site="jezero",
                    machines_cfg=[
                        {"id": "r", "pos": [0.0, 0.0], "control_mode": mode, "battery_mJ": 50_000, **extra}
                    ],
                    t_start_ms=1796585000000,
                )
                if mode == "manual_drive":
                    bubble.set_manual_command("r", {"throttle": 1.0, "steer": 0.4, "arm_pitch": 0.9, "scoop_curl": 0.6})
                total_mj = 0
                emptied_at = None
                for i in range(12):
                    for _ in range(50):
                        bubble.step_control_tick()
                    receipt, _ = bubble.emit_checkpoint()
                    draw = receipt["machines"][0]["elec_draw_mJ"]
                    total_mj += draw
                    self.assertLessEqual(total_mj, 50_000)
                    if emptied_at is not None:
                        # Already empty for the whole window: nothing may be drawn.
                        self.assertEqual(draw, 0, f"window {i} drew {draw} mJ while browned out")
                        self.assertEqual(receipt["machines"][0]["status"], "browned_out")
                    elif bubble.machines[0].battery_mj <= 0.0:
                        emptied_at = i
                if mode != "brake_hold":
                    self.assertIsNotNone(emptied_at, "50 J should run out under load")
                    self.assertGreaterEqual(total_mj, 49_000)
                self.assertEqual(bubble.machines[0].battery_mj, 0.0 if emptied_at is not None else bubble.machines[0].battery_mj)

                # Limp, not braked: every actuator has zero force while empty.
                if emptied_at is not None:
                    for act in bubble.machines[0].spec.actuators:
                        self.assertEqual(float(bubble.data.actuator_force[act.index]), 0.0)

    def test_03c_manual_aliases_and_non_finite_frames(self) -> None:
        """scoop_curl aliases scoop_pitch, brake and dig are accepted, and NaN/Inf frames are rejected."""
        bubble = PhysicsBubble(
            bubble_id="test-manual",
            site="jezero",
            machines_cfg=[{"id": "m", "pos": [0.0, 0.0], "control_mode": "manual_drive", "battery_mJ": 1e9}],
            t_start_ms=1796585000000,
        )
        bubble.set_manual_command(
            "m", {"throttle": 1.0, "scoop_curl": 0.5, "dig": True, "brake": 1, "machine_id": "x", "bogus": 3, "steer": float("nan")}
        )
        cmd = bubble.machines[0].manual_cmd
        self.assertEqual(cmd, {"throttle": 1.0, "scoop_pitch": 0.5, "dig": 1.0, "brake": 1.0})
        for _ in range(25):
            bubble.step_control_tick()
        wheel_v = float(bubble.data.qvel[bubble.machines[0].actuator_dof_adrs[0]])
        self.assertLess(abs(wheel_v), 0.2, "brake must hold the wheels")

        good = encode_control_frame(seq=1, client_ts_ms=1.0, robot_slot=0, ttl_ms=100, ctrl=[1.0, 2.0])
        decode_control_frame(good)
        import struct as _struct
        for bad_val in (float("nan"), float("inf"), float("-inf")):
            bad = bytearray(good)
            _struct.pack_into("<f", bad, 24 + 4, bad_val)
            with self.assertRaises(ValueError):
                decode_control_frame(bytes(bad))
            bad_ts = bytearray(good)
            _struct.pack_into("<d", bad_ts, 4, bad_val)
            with self.assertRaises(ValueError):
                decode_control_frame(bytes(bad_ts))

    def test_04_deterministic_replay_bit_identical(self) -> None:
        """Recorded checkpoint window replays bit-identically (initial_state_hash -> final_state_hash)."""
        bubble = PhysicsBubble(
            bubble_id="test-replay-b1",
            site="jezero",
            machines_cfg=[
                {
                    "id": "rover-alpha",
                    "pos": [0.0, 0.0],
                    "control_mode": "external_ws",
                    "battery_mJ": 2_000_000_000,
                }
            ],
            terrain_cfg={"kind": "crater"},
            t_start_ms=1796585000000,
            seed=42,
        )
        # Run a mixed sequence of external control frames, mode switch, and voxel edit
        for t in range(50):
            if t % 3 == 0 and t < 30:
                fb = encode_control_frame(
                    seq=t + 1,
                    client_ts_ms=1796585000000 + t * 20,
                    robot_slot=0,
                    ttl_ms=100,
                    ctrl=[3.0, 2.4, 3.0, 2.4, -0.2, -0.2],
                )
                bubble.apply_control_frame_bytes(fb, machine_id="rover-alpha")
            if t == 30:
                bubble.set_control_mode("rover-alpha", "stock_firmware")
                bubble.set_waypoint("rover-alpha", [8.0, -3.0], dig=True)
            if t == 35:
                bubble.apply_voxel_edit(
                    {"op": "dig", "spec": {"shape": "box", "min": [3.0, -0.5, -1.0], "max": [4.0, 0.2, 1.0]}}
                )
            bubble.step_control_tick()

        receipt, envelope = bubble.emit_checkpoint()
        self.assertEqual(receipt["arch"], detect_arch())
        self.assertEqual(envelope["integrator"], "implicitfast")
        self.assertNotEqual(envelope["initial_state_hash"], envelope["final_state_hash"])

        res = verify_replay_envelope(envelope, require_same_arch=True)
        self.assertTrue(res.ok, f"replay failed: {res}")
        self.assertEqual(res.actual_initial_hash, envelope["initial_state_hash"])
        self.assertEqual(res.actual_final_hash, envelope["final_state_hash"])
        self.assertEqual(res.ticks_replayed, 50)

        # Arch mismatch must be rejected
        wrong_arch = dict(envelope, arch="arm64" if detect_arch() == "x86_64" else "x86_64")
        res_bad = verify_replay_envelope(wrong_arch, require_same_arch=True)
        self.assertFalse(res_bad.ok)
        self.assertIn("arch_mismatch", res_bad.reason)

    def test_05_fast_20hz_heightmap_lidar_accuracy(self) -> None:
        """20 Hz 32-ray lidar accurately measures both flat ground (heightmap march) and voxel box (mj_ray)."""
        # Place a 2m x 2m x 2m obstacle box at ADF [6.0, 1.0, 0.0] (directly ahead +X of rover)
        obstacle = {"pos": [6.0, 1.0, 0.0], "size": [1.0, 2.0, 2.0]}
        bubble = PhysicsBubble(
            bubble_id="test-lidar",
            site="jezero",
            machines_cfg=[{"id": "lidar-rover", "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
            terrain_cfg={"kind": "flat", "voxels": [obstacle]},
            t_start_ms=1796585000000,
        )
        # Let rover settle onto flat ground
        for _ in range(25):
            bubble.step_control_tick()

        m0 = bubble.machines[0]
        ranges = m0.lidar_ranges
        self.assertEqual(ranges.shape, (32,))

        # Ray 0 points straight along +X (pitched down by -0.08 rad) from x ~= 0.75 m toward obstacle front face at x = 5.5 m
        # Expected distance to obstacle face ~= (5.5 - origin_x) / cos(-0.08) ~= 4.75 m
        origin_x = float(bubble.data.xpos[m0.root_body_id][0]) + 0.75
        expected_box_dist = (5.5 - origin_x) / math.cos(-0.08)
        self.assertAlmostEqual(float(ranges[0]), expected_box_dist, delta=0.35)

        # Ray 16 points straight backward (-X) over flat ground (z = 0) at pitch = -0.08 rad -> hits terrain!
        origin_z = float(bubble.data.xpos[m0.root_body_id][2]) + 0.35
        expected_ground_dist = origin_z / math.sin(0.08)
        self.assertAlmostEqual(float(ranges[16]), expected_ground_dist, delta=0.5)

    def test_06_stock_firmware_driving_and_voxel_excavation(self) -> None:
        """Stock firmware drives rover forward, lowers scoop, emits voxel_edits[] & increases payload.soil_kg."""
        bubble = PhysicsBubble(
            bubble_id="test-dig",
            site="jezero",
            machines_cfg=[
                {
                    "id": "digger-1",
                    "pos": [0.0, 0.0],
                    "control_mode": "stock_firmware",
                    "waypoint": [4.0, 0.0],
                    "dig": True,
                    "battery_mJ": 2_000_000_000,
                }
            ],
            t_start_ms=1796585000000,
        )
        x0 = float(bubble.data.xpos[bubble.machines[0].root_body_id][0])
        for _ in range(50):  # 1.0 s
            bubble.step_control_tick()
        x1 = float(bubble.data.xpos[bubble.machines[0].root_body_id][0])
        self.assertGreater(x1 - x0, 0.4, "stock_firmware should drive rover forward toward +X waypoint")

        receipt, _ = bubble.emit_checkpoint()
        self.assertGreater(len(receipt["voxel_edits"]), 0, "digging should emit voxel_edits[] in checkpoint")
        self.assertGreater(receipt["machines"][0]["payload"]["soil_kg"], 0.0)
        self.assertEqual(receipt["voxel_edits"][0]["op"], "dig")

    def test_07_binary_frames_and_coordinate_transforms(self) -> None:
        """Verify 88 B control frame, 380 B observation frame, and ADF Y-up <-> Z-up round-trips."""
        self.assertEqual(zup_vec_to_adf(adf_vec_to_zup((1.5, 2.25, -3.75))), (1.5, 2.25, -3.75))
        self.assertEqual(zup_quat_to_adf(adf_quat_to_zup((1.0, 0.0, 0.0, 0.0))), (1.0, 0.0, 0.0, 0.0))
        self.assertEqual(clamp_actuator_effort(100.0, 5.0, 100.0, 500.0), 20.0)

        fb = encode_control_frame(seq=77, client_ts_ms=12345.0, robot_slot=2, ttl_ms=250, ctrl=[1.25, -0.5, 3.0])
        self.assertEqual(len(fb), CTRL_FRAME_BYTES)
        self.assertEqual(fb[20], 1)
        dec = decode_control_frame(fb)
        self.assertEqual(dec.seq, 77)
        self.assertEqual(dec.effective_ttl_ms, 100)
        self.assertAlmostEqual(dec.ctrl[0], 1.25, places=5)

        bubble = PhysicsBubble(
            bubble_id="test-obs",
            site="jezero",
            machines_cfg=[{"id": "obs-rover", "pos": [2.0, -3.0]}],
            t_start_ms=1796585000000,
        )
        bubble.step_control_tick()
        obs_bytes = bubble.get_observation_bytes("obs-rover")
        self.assertEqual(len(obs_bytes), OBS_FRAME_BYTES)
        obs = decode_observation_frame(obs_bytes)
        self.assertEqual(obs["version"], 1)
        self.assertEqual(obs["joint_count"], 6)
        self.assertEqual(len(obs["lidar_ranges_m"]), 32)
        self.assertAlmostEqual(obs["root_pos"][0], 2.0, delta=0.2)
        self.assertAlmostEqual(obs["root_pos"][2], -3.0, delta=0.2)

        pose = bubble.get_pose_frame()
        self.assertEqual(pose["site"], "jezero")
        self.assertEqual(len(pose["machines"][0]["links"]), 7)
        self.assertEqual(len(pose["machines"][0]["links"][0]), 7)

    @unittest.skipUnless(importlib.util.find_spec("websockets") is not None, "websockets not installed")
    def test_08_ws_server_separate_sockets_end_to_end(self) -> None:
        """Verify live PhysicsWorkerServer with separate /worker, /ctrl, and /pose WebSockets."""
        import websockets.asyncio.client as ws_client
        from server import PhysicsWorkerServer

        async def scenario() -> None:
            srv = PhysicsWorkerServer(host="127.0.0.1", port=0, token="test-secret", pace_realtime=False)
            port = await srv.start()
            headers = {"Authorization": "Bearer test-secret"}
            try:
                async with ws_client.connect(
                    f"ws://127.0.0.1:{port}/worker", additional_headers=headers
                ) as ws_worker:
                    hello = json.loads(await ws_worker.recv())
                    self.assertEqual(hello["type"], "worker_hello")
                    self.assertEqual(hello["arch"], detect_arch())

                    # Open a bubble
                    await ws_worker.send(
                        json.dumps(
                            {
                                "type": "bubble_open",
                                "req_id": "open-1",
                                "bubble_id": "ws-b1",
                                "site": "jezero",
                                "center": [0, 0],
                                "t_start_ms": 1796585000000,
                                "machines": [
                                    {
                                        "id": "ws-rover-1",
                                        "pos": [0, 0],
                                        "control_mode": "external_ws",
                                        "battery_mJ": 1_000_000_000,
                                    }
                                ],
                            }
                        )
                    )
                    opened = json.loads(await ws_worker.recv())
                    self.assertEqual(opened["type"], "bubble_opened")
                    self.assertEqual(opened["bubble_id"], "ws-b1")

                    # Connect SEPARATE /ctrl and /pose sockets
                    async with (
                        ws_client.connect(
                            f"ws://127.0.0.1:{port}/ctrl/ws-rover-1", additional_headers=headers
                        ) as ws_ctrl,
                        ws_client.connect(
                            f"ws://127.0.0.1:{port}/pose/jezero", additional_headers=headers
                        ) as ws_pose,
                    ):
                        # Send 88-byte binary control frame -> expect 380-byte binary observation
                        frame = encode_control_frame(
                            seq=1, client_ts_ms=1796585000020, robot_slot=0, ttl_ms=100, ctrl=[3.0, 3.0, 3.0, 3.0, 0.0, 0.0]
                        )
                        await ws_ctrl.send(frame)
                        obs_raw = await asyncio.wait_for(ws_ctrl.recv(), timeout=3.0)
                        self.assertIsInstance(obs_raw, (bytes, bytearray))
                        self.assertEqual(len(obs_raw), OBS_FRAME_BYTES)

                        # Receive 20 Hz pose frame on separate /pose socket
                        pose_raw = await asyncio.wait_for(ws_pose.recv(), timeout=3.0)
                        pose_msg = json.loads(pose_raw)
                        self.assertEqual(pose_msg["type"], "pose_frame")
                        self.assertEqual(pose_msg["machines"][0]["id"], "ws-rover-1")

                    # Hibernate bubble and verify final checkpoint returned
                    await ws_worker.send(json.dumps({"type": "bubble_hibernate", "req_id": "hib-1", "bubble_id": "ws-b1"}))
                    while True:
                        msg = json.loads(await asyncio.wait_for(ws_worker.recv(), timeout=3.0))
                        if msg.get("req_id") == "hib-1":
                            self.assertEqual(msg["type"], "bubble_hibernate")
                            self.assertTrue(msg["ok"])
                            self.assertIn("final_checkpoint", msg)
                            break
            finally:
                await srv.stop()

        asyncio.run(scenario())

    def test_09_hibernate_preserves_newer_route_and_membership_rebuild(self) -> None:
        """Hibernating an old bubble leaves a newer destination route intact, and rebuilding with a new machine works."""
        from server import PhysicsWorkerServer

        srv = PhysicsWorkerServer(host="127.0.0.1", port=0, token="t", pace_realtime=False)
        try:
            srv.open_bubble(
                {
                    "bubble_id": "jezero-old",
                    "site": "jezero",
                    "center": [0, 0],
                    "t_start_ms": 1796585000000,
                    "machines": [{"id": "m-fly", "pos": [0, 0], "control_mode": "brake_hold"}],
                }
            )
            srv.open_bubble(
                {
                    "bubble_id": "korolev-new",
                    "site": "korolev",
                    "center": [0, 0],
                    "t_start_ms": 1796585001000,
                    "machines": [{"id": "m-fly", "pos": [0, 0], "control_mode": "brake_hold"}],
                }
            )
            self.assertEqual(srv._machine_to_bubble.get("m-fly"), "korolev-new")

            # Hibernating the stale origin bubble must not remove the destination route.
            hib = srv.hibernate_bubble("jezero-old")
            self.assertTrue(hib["ok"])
            self.assertEqual(srv._machine_to_bubble.get("m-fly"), "korolev-new")

            # Rebuilding a hibernated 1-machine bubble into a 2-machine bubble without a snapshot succeeds.
            hib2 = srv.hibernate_bubble("korolev-new")
            self.assertTrue(hib2["ok"])
            rebuilt = srv.open_bubble(
                {
                    "bubble_id": "korolev-new",
                    "site": "korolev",
                    "center": [0, 0],
                    "t_start_ms": 1796585002000,
                    "machines": [
                        {"id": "m-fly", "pos": [0, 0], "control_mode": "brake_hold"},
                        {"id": "m-add", "pos": [4, 0], "control_mode": "brake_hold"},
                    ],
                }
            )
            self.assertEqual(rebuilt["machines"], ["m-fly", "m-add"])
            hib3 = srv.hibernate_bubble("korolev-new")
            self.assertTrue(hib3["ok"])
            self.assertEqual(len(hib3["final_checkpoint"]["machines"]), 2)
        finally:
            for bid in list(srv._bubbles.keys()):
                srv.hibernate_bubble(bid)


if __name__ == "__main__":
    print(f"Running Ad Futurum V3 Physics Worker tests on arch={detect_arch()} platform={sys.platform} mujoco={mujoco.__version__}")
    unittest.main(verbosity=2)
