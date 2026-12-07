"""Proving-ground engine (proving.py) and the worker's proving_run RPC (V3.5 Stage 3).

When Node and the Stage 3 course module are present, the course patch and every template's
links_physics are produced the way design_prove produces them (shared/terrain/proving-ground.js
through terrainPatchToWorkerCfg; validateIncomingDesignAsync for the CAD mass properties), so
these tests run the same inputs the server sends. Otherwise they run on proving.py's fallback
course without link physics.

Run:
  /srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python -m unittest discover -s physics-worker -p 'test_proving.py' -v
"""

from __future__ import annotations

import asyncio
import copy
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from typing import Any

import mujoco
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import proving as P  # noqa: E402
import test_suspension as ts  # noqa: E402
from bubble import PhysicsBubble  # noqa: E402

WALL_BUDGET_MS = 2000.0

# All four Stage 2 templates in docs/DESIGN_FORMAT.md must pass the real proving course.
KNOWN_TEMPLATE_DEFECTS: dict[str, list[str]] = {}

_NODE_COURSE = r"""
import { writeFileSync } from 'node:fs';
const [root, out] = process.argv.slice(2);
const { createProvingGroundSite } = await import(root + '/shared/terrain/proving-ground.js');
const { terrainPatchToWorkerCfg } = await import(root + '/server/physics-bridge.js');
const patch = createProvingGroundSite().extractPatch();
writeFileSync(out, JSON.stringify({ origin: patch.origin, cfg: terrainPatchToWorkerCfg(patch) }));
"""

_NODE_LINK_PHYSICS = r"""
import { readFileSync, writeFileSync } from 'node:fs';
const [root, inp, out] = process.argv.slice(2);
const { validateIncomingDesignAsync } = await import(root + '/server/design-input.js');
const res = {};
for (const d of JSON.parse(readFileSync(inp, 'utf8'))) {
  const e = await validateIncomingDesignAsync(d);
  res[d.name] = e.stats?.ok ? (e.stats?.v3?.links_physics ?? null) : null;
}
writeFileSync(out, JSON.stringify(res));
"""


def doc_templates() -> dict[str, dict[str, Any]]:
    with open(os.path.join(ROOT, "docs", "DESIGN_FORMAT.md"), encoding="utf-8") as fh:
        blocks = re.findall(r"```json\n(\{[\s\S]*?\})\n```", fh.read())
    out = {}
    for b in blocks:
        if '"format": "adf/1"' in b:
            d = json.loads(b)
            out[d["name"]] = d
    return out


def _run_node(script: str, tmp: str, *args: str) -> bool:
    """Run an ES module script from a file (the CAD evaluator's children must not inherit -e flags)."""
    node = shutil.which("node")
    if not node:
        return False
    path = os.path.join(tmp, f"script-{abs(hash(script))}.mjs")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(script)
    try:
        subprocess.run([node, path, *args], check=True, capture_output=True, timeout=120)
        return True
    except (subprocess.SubprocessError, OSError):
        return False


class _Inputs:
    """Course patch and link physics, built once per test run."""

    course: dict[str, Any] | None = None
    course_origin: list[float] = [0.0, 0.0]
    link_physics: dict[str, Any] = {}
    loaded = False

    @classmethod
    def load(cls) -> None:
        if cls.loaded:
            return
        cls.loaded = True
        tmp = tempfile.mkdtemp(prefix="adf-proving-", dir=os.environ.get("DATA_DIR") or None)
        try:
            course_path = os.path.join(tmp, "course.json")
            if os.path.exists(os.path.join(ROOT, "shared", "terrain", "proving-ground.js")) and _run_node(_NODE_COURSE, tmp, ROOT, course_path):
                with open(course_path, encoding="utf-8") as fh:
                    data = json.load(fh)
                if isinstance(data.get("cfg"), dict):
                    cls.course = data["cfg"]
                    cls.course_origin = list(data.get("origin") or [0.0, 0.0])
            designs = list(doc_templates().values())
            src = os.path.join(tmp, "designs.json")
            lp_path = os.path.join(tmp, "lp.json")
            with open(src, "w", encoding="utf-8") as fh:
                json.dump(designs, fh)
            if _run_node(_NODE_LINK_PHYSICS, tmp, ROOT, src, lp_path):
                with open(lp_path, encoding="utf-8") as fh:
                    cls.link_physics = {k: v for k, v in json.load(fh).items() if isinstance(v, list) and v}
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


def _row(name: str, r: dict[str, Any]) -> str:
    c = r["checks"]
    s, b, sl, dg = c["settle"], c["boulders_moguls"], c["slopes_handling"], c["dig_bank"]
    dig = f"{dg['regolith_bite_m3']:.4f}/{dg['ice_bite_m3']:.4f} m3" if dg["applicable"] else "n/a"
    return (f"{name:34s} {'PASS' if r['passed'] else 'FAIL'} {r['wall_ms']:6.0f} ms  sag {s['sag_m']:.3f} m  "
            f"contact {b['wheel_contact_pct']:5.1f}%  shock {b['peak_vertical_accel_g']:.2f} g  travel {b['suspension_travel_deg_or_m']:5.1f}  "
            f"r15 {sl['ramp_15_climb_m']:.2f} m  r25 {'ok' if sl['ramp_25_passed'] else 'no'}  "
            f"vmax {sl['max_speed_mps']:.2f} m/s  {sl['wh_per_km'] or 0:6.1f} Wh/km  R {sl['turning_radius_m'] if sl['turning_radius_m'] is not None else '-'} m  dig {dig}")


class TestProvingEngine(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        _Inputs.load()
        cls.course = _Inputs.course
        cls.lp = _Inputs.link_physics
        cls.templates = doc_templates()
        print(f"\n[proving] course: {'Stage 3 site patch (node)' if cls.course else 'python fallback'}; "
              f"link physics: {'node CAD' if cls.lp else 'none (solid geoms)'}")

    def run_course(self, design: dict[str, Any], lp: Any = None, terrain: Any = "course") -> dict[str, Any]:
        cfg = self.course if terrain == "course" else terrain
        r = P.run_proving(design, terrain_cfg=cfg, link_physics=lp)
        json.dumps(r)  # plain JSON, nothing numpy-only
        return r

    def test_a_fallback_course_geometry(self) -> None:
        cfg = P.build_fallback_terrain_cfg()
        patch = P.mb.build_terrain_patch((0.0, 0.0), size_m=cfg["size_m"], heights=cfg["heights"], rocks=cfg["rocks"])
        self.assertEqual((patch.nrow, patch.ncol), (257, 257))
        self.assertAlmostEqual(patch.size_m / (patch.ncol - 1), 0.25)
        h = lambda x, z: patch.sample_surface_zup(x, -z)  # noqa: E731
        self.assertAlmostEqual(h(0.0, 0.0), 0.0, places=6)                                  # settle pad
        self.assertAlmostEqual(h(-6.0, -19.0), 0.0, places=6)                               # apron
        self.assertAlmostEqual(h(-17.0, -6.0) - h(-15.0, -6.0), 2 * math.tan(math.radians(15)), places=3)
        self.assertAlmostEqual(h(-17.0, 6.0) - h(-15.0, 6.0), 2 * math.tan(math.radians(25)), places=3)
        self.assertGreater(h(-4.0, 18.5), 1.2)                                              # regolith bank
        self.assertGreater(h(8.0, 17.0), 2.0)                                               # ice cliff
        self.assertLess(h(8.0, 16.2), 0.01)
        twist = [h(x, -1.5) - h(x, 1.5) for x in np.arange(11.5, 21.5, 0.25)]
        self.assertGreater(max(twist), 0.15, "left and right tracks are out of phase")
        prot = [r["pos"][1] + r["radii"][1] - h(r["pos"][0], r["pos"][2]) for r in cfg["rocks"]]
        self.assertGreaterEqual(len(prot), 12)
        self.assertGreaterEqual(min(prot), 0.10 - 1e-6)
        self.assertLessEqual(max(prot), 0.25 + 1e-6)
        if self.course:
            n = len(self.course["heights"])
            self.assertEqual(n, 257)
            heights = np.asarray(self.course["heights"])
            mine = np.asarray(cfg["heights"])
            # Outside the banks (SDF on the course, heightfield here) the ground is the same.
            zs = np.linspace(32, -32, n)
            keep = (zs < 15.5) | (zs > 21.5)
            self.assertLess(float(np.max(np.abs(heights[keep] - mine[keep]))), 1e-3)

    def test_b_rigid_box_fails_suspended_rovers_pass(self) -> None:
        print()
        for terrain_name, terrain in (("course", "course"), ("fallback", None)):
            if terrain_name == "course" and not self.course:
                continue
            rigid = self.run_course(*ts.rigid_box_rover(), terrain=terrain)
            print("[b]", terrain_name, _row("rigid_box_rover", rigid))
            self.assertFalse(rigid["passed"])
            self.assertTrue(rigid["checks"]["settle"]["passed"], "a rigid box rests fine on the flat pad")
            b = rigid["checks"]["boulders_moguls"]
            self.assertFalse(b["passed"])
            self.assertLess(b["wheel_contact_pct"], P.BOULDERS_MIN_WHEEL_CONTACT_PCT - 10)
            self.assertEqual(b["suspension_travel_deg_or_m"], 0.0)
            self.assertTrue(any("wheel contact" in f for f in rigid["failures"]), rigid["failures"])
            self.assertTrue(any("rigid chassis" in f for f in rigid["failures"]), rigid["failures"])
            self.assertLess(rigid["wall_ms"], WALL_BUDGET_MS)
            for name, fn in (("trailing_arm_rover", ts.trailing_arm_rover), ("rocker_differential_rover", ts.rocker_differential_rover)):
                r = self.run_course(*fn(), terrain=terrain)
                print("[b]", terrain_name, _row(name, r))
                self.assertTrue(r["passed"], f"{name}: {r['failures']}")
                b2 = r["checks"]["boulders_moguls"]
                self.assertGreater(b2["wheel_contact_pct"], b["wheel_contact_pct"] + 20)
                self.assertGreater(b2["suspension_travel_deg_or_m"], 5.0)
                self.assertLess(b2["peak_vertical_accel_g"], b["peak_vertical_accel_g"])
                self.assertEqual(r["checks"]["dig_bank"]["applicable"], False)
                self.assertLess(r["wall_ms"], WALL_BUDGET_MS)

    def test_c_stage2_templates_on_the_course(self) -> None:
        self.assertEqual(sorted(self.templates), sorted(["Rocker Bogie V3", "Trailing Arm Scout", "Ackermann Hauler", "Articulated Excavator"]))
        print()
        stale = []
        for name, design in self.templates.items():
            lp = self.lp.get(name)
            r = self.run_course(design, lp)
            print("[c]", _row(name, r))
            for f in r["failures"]:
                print("      -", f)
            self.assertLess(r["wall_ms"], WALL_BUDGET_MS, name)
            self.assertTrue(r["checks"]["settle"]["has_suspension"], name)
            self.assertEqual(r["checks"]["dig_bank"]["applicable"], name == "Articulated Excavator")
            self.assertTrue(r["checks"]["slopes_handling"]["ramp_15_passed"], name)
            self.assertFalse(r["checks"]["slopes_handling"]["tipped"], name)
            expected = KNOWN_TEMPLATE_DEFECTS.get(name) if lp else None
            if expected is None:
                if lp or name not in KNOWN_TEMPLATE_DEFECTS:
                    self.assertTrue(r["passed"], f"{name}: {r['failures']}")
                continue
            if r["passed"]:
                stale.append(name)
                continue
            for want in expected:
                self.assertTrue(any(want in f for f in r["failures"]), f"{name}: expected a failure about {want!r}, got {r['failures']}")
        self.assertEqual(stale, [], f"templates now pass: drop them from KNOWN_TEMPLATE_DEFECTS: {stale}")

    def test_d_digger_engages_both_banks(self) -> None:
        exc = self.templates["Articulated Excavator"]
        r = self.run_course(exc, self.lp.get(exc["name"]))
        print("\n[d]", _row(exc["name"], r))
        self.assertTrue(r["passed"], r["failures"])
        dg = r["checks"]["dig_bank"]
        self.assertTrue(dg["applicable"])
        self.assertTrue(dg["passed"], dg["failures"])
        self.assertTrue(dg["reach_ok"])
        self.assertGreater(dg["regolith_bite_m3"], 0.002)
        self.assertGreater(dg["ice_bite_m3"], 0.002)
        self.assertFalse(dg["tipped"])
        stages = {f["stage"] for f in r["replay"]["frames"]}
        self.assertIn("dig_bank.regolith_bank", stages)
        self.assertIn("dig_bank.ice_bank", stages)
        self.assertLess(r["wall_ms"], WALL_BUDGET_MS)

    def test_e_result_schema_replay_and_determinism(self) -> None:
        design, lp = ts.trailing_arm_rover()
        r1 = P.run_proving(design, link_physics=lp, replay_hz=10)
        r2 = P.run_proving(design, link_physics=lp, replay_hz=10)
        self.assertEqual(set(r1), {"passed", "course_version", "wall_ms", "summary", "checks", "replay", "failures"})
        self.assertEqual(r1["course_version"], "pg-v35-1")
        self.assertEqual(set(r1["checks"]), {"settle", "boulders_moguls", "slopes_handling", "dig_bank"})
        for key in ("sag_m", "min_clearance_m", "belly_scrape", "max_vz_end_mps", "max_tilt_deg", "has_suspension"):
            self.assertIn(key, r1["checks"]["settle"])
        for key in ("distance_m", "wheel_contact_pct", "max_roll_deg", "max_pitch_deg", "belly_scrapes", "peak_vertical_accel_g",
                    "suspension_travel_deg_or_m", "stalled", "high_centered", "tipped"):
            self.assertIn(key, r1["checks"]["boulders_moguls"])
        for key in ("ramp_15_climb_m", "ramp_15_passed", "ramp_25_climb_m", "ramp_25_passed", "max_speed_mps", "avg_speed_mps",
                    "wh_per_km", "turning_radius_m"):
            self.assertIn(key, r1["checks"]["slopes_handling"])
        self.assertEqual(r1["checks"]["dig_bank"], {"applicable": False, "passed": True, "regolith_bite_m3": 0.0, "ice_bite_m3": 0.0,
                                                    "max_tilt_deg": 0.0, "tipped": False, "reach_ok": True, "failures": []})
        rep = r1["replay"]
        self.assertEqual(rep["hz"], 10)
        self.assertEqual(rep["link_ids"], [lk["id"] for lk in design["links"]])
        self.assertGreaterEqual(len(rep["frames"]), 150)
        self.assertLessEqual(len(rep["frames"]), 400)
        f0 = rep["frames"][5]
        self.assertEqual(set(f0), {"t", "stage", "pos", "links", "speed_mps", "tilt_deg", "power_w", "wheel_contacts", "susp_travel", "torque_nm"})
        self.assertEqual(len(f0["links"]), len(design["links"]))
        self.assertEqual(len(f0["links"][0]), 7)
        self.assertEqual(len(f0["wheel_contacts"]), 4)
        self.assertEqual(len(f0["susp_travel"]), 4)
        ts_ = [f["t"] for f in rep["frames"]]
        self.assertTrue(all(b > a for a, b in zip(ts_, ts_[1:])))
        self.assertAlmostEqual(float(np.median(np.diff(ts_))), 0.1, places=3)
        self.assertEqual({f["stage"] for f in rep["frames"]}, {"settle", "boulders_moguls", "slopes_handling.ramp_15",
                                                              "slopes_handling.ramp_25", "slopes_handling.turning_apron"})
        # The zones are where the frames say: boulders run along +X from x = 7, the ramps go up -X.
        b0 = next(f for f in rep["frames"] if f["stage"] == "boulders_moguls")
        self.assertAlmostEqual(b0["pos"][0], 7.0, delta=0.3)
        r15 = [f for f in rep["frames"] if f["stage"] == "slopes_handling.ramp_15"]
        self.assertLess(r15[-1]["pos"][0], r15[0]["pos"][0] - 2.0)
        self.assertGreater(r15[-1]["pos"][1], r15[0]["pos"][1] + 0.5)
        # Same inputs, same physics (wall time aside).
        for k in ("passed", "checks", "failures", "replay"):
            self.assertEqual(r1[k], r2[k], k)
        self.assertEqual(r1["summary"]["model_hash"], r2["summary"]["model_hash"])
        self.assertLess(r1["wall_ms"], WALL_BUDGET_MS)

    def test_f_heading_convention_and_zone_override(self) -> None:
        design, lp = ts.rocker_differential_rover()
        zones = {"boulders_moguls": {"spawn": [-6.0, -19.0], "target": [-6.0, -5.0], "heading_deg": -90.0}}
        r = P.run_proving(design, link_physics=lp, zones=zones)
        frames = [f for f in r["replay"]["frames"] if f["stage"] == "boulders_moguls"]
        # heading -90 faces +Z (ADF): the run heads up the apron towards +Z, x unchanged.
        self.assertAlmostEqual(frames[0]["pos"][2], -19.0, delta=0.3)
        self.assertGreater(frames[-1]["pos"][2], frames[0]["pos"][2] + 3.0)
        self.assertAlmostEqual(frames[-1]["pos"][0], -6.0, delta=0.5)
        self.assertGreater(r["checks"]["boulders_moguls"]["distance_m"], 3.0)


class TestPoseTelemetry(unittest.TestCase):
    def _bubble(self, site: str, rocks: list[dict[str, Any]] | None = None) -> PhysicsBubble:
        design, lp = ts.rigid_box_rover()
        tcfg: dict[str, Any] = {"size_m": 32.0, "grid": 129}
        if rocks:
            tcfg["rocks"] = rocks
        return PhysicsBubble("t", site, [{"id": "m", "design": design, "links_physics": lp, "pos": [0.0, 0.0], "control_mode": "brake_hold"}],
                             terrain_cfg=tcfg)

    def test_site_frames_unchanged_proving_frames_carry_telemetry(self) -> None:
        live = self._bubble("jezero")
        frame = live.get_pose_frame()
        self.assertEqual(set(frame["machines"][0]), {"id", "link_ids", "links", "status"})
        prov = self._bubble("proving_ground")
        for _ in range(60):
            prov.step_control_tick()
        tel = prov.get_pose_frame()["machines"][0]["telemetry"]
        self.assertEqual(set(tel), {"speed_mps", "tilt_deg", "power_w", "wheel_contacts", "susp_travel", "torque_nm", "payload_kg", "belly_contact"})
        self.assertEqual(tel["wheel_contacts"], [1, 1, 1, 1])
        self.assertEqual(tel["susp_travel"], [])
        self.assertFalse(tel["belly_contact"])
        self.assertLess(tel["tilt_deg"], 1.0)
        # The site bubble steps the same physics: telemetry is read-only.
        for _ in range(60):
            live.step_control_tick()
        self.assertEqual(live.compute_state_hash(), prov.compute_state_hash())

    def test_wheel_on_a_rock_counts_as_ground_contact(self) -> None:
        # A flat slab under the front-left wheel (ADF x 0.7, z -0.65), proud of the hfield by 6 cm.
        rock = {"pos": [0.7, -0.04, -0.65], "radii": [0.3, 0.1, 0.3], "kind": 2, "material": "rock"}
        b = self._bubble("proving_ground", [rock])
        for _ in range(60):
            b.step_control_tick()
        m = b.machines[0]
        tel = b.machine_telemetry(m)
        rock_geoms = {g for g in range(b.model.ngeom) if int(b.model.geom_bodyid[g]) == 0 and int(b.model.geom_group[g]) == 1}
        self.assertTrue(rock_geoms)
        fl = next(i for i, bid in enumerate(m.wheel_body_ids)
                  if "wheel_fl" in (mujoco.mj_id2name(b.model, mujoco.mjtObj.mjOBJ_BODY, bid) or ""))
        on_rock = any((c.geom1 in rock_geoms or c.geom2 in rock_geoms) for c in (b.data.contact[i] for i in range(b.data.ncon)))
        self.assertTrue(on_rock, "the front-left wheel rests on the rock")
        self.assertEqual(tel["wheel_contacts"][fl], 1)

    def test_manual_drive_moves_adf1_forward_and_steers(self) -> None:
        templates = doc_templates()
        # 1. Rocker Bogie V3: throttle +1 moves forward (+X), steer +1 turns right (-yaw in Z-up, +Z in ADF).
        rb = templates["Rocker Bogie V3"]
        b = PhysicsBubble(
            bubble_id="proving_manual_rb", site="proving_manual_rb",
            machines_cfg=[{"id": "r", "pos": [0.0, 0.0], "heading": 0.0, "control_mode": "manual_drive",
                           "design": rb, "battery_mJ": 50_000_000}],
            terrain_cfg={"size_m": 16.0, "heights": [[0.0] * 17 for _ in range(17)], "rocks": []},
        )
        for _ in range(30):
            b.step_control_tick()
        x0 = float(b.data.qpos[b.machines[0].root_qpos_adr])
        b.set_manual_command("r", {"throttle": 1.0, "steer": 0.0})
        for _ in range(100):
            b.step_control_tick()
        x1 = float(b.data.qpos[b.machines[0].root_qpos_adr])
        self.assertGreater(x1 - x0, 1.5, f"throttle +1 should drive adf/1 forward (+X), got dx={x1 - x0:.3f}")

        # 2. Ackermann Hauler: throttle +1 + steer +1 steers knuckles right and curves toward +Z (ADF) / -Y (Z-up).
        ack = templates["Ackermann Hauler"]
        b2 = PhysicsBubble(
            bubble_id="proving_manual_ack", site="proving_manual_ack",
            machines_cfg=[{"id": "a", "pos": [0.0, 0.0], "heading": 0.0, "control_mode": "manual_drive",
                           "design": ack, "battery_mJ": 50_000_000}],
            terrain_cfg={"size_m": 16.0, "heights": [[0.0] * 17 for _ in range(17)], "rocks": []},
        )
        for _ in range(30):
            b2.step_control_tick()
        b2.set_manual_command("a", {"throttle": 0.8, "steer": 1.0})
        for _ in range(120):
            b2.step_control_tick()
        m2 = b2.machines[0]
        x_end = float(b2.data.qpos[m2.root_qpos_adr])
        y_end = float(b2.data.qpos[m2.root_qpos_adr + 1])
        self.assertGreater(x_end, 1.0, f"Ackermann throttle +0.8 should advance +X, got x={x_end:.3f}")
        self.assertLess(y_end, -0.35, f"Ackermann steer +1 (right) should curve toward -Y (Z-up) / +Z (ADF), got y={y_end:.3f}")


@unittest.skipUnless(importlib.util.find_spec("websockets") is not None, "websockets not installed")
class TestProvingRpc(unittest.TestCase):
    def test_four_runs_capped_at_two_while_a_live_bubble_keeps_time(self) -> None:
        for mode in ("process", "thread"):
            with self.subTest(mode=mode):
                self._four_runs(mode)

    def _four_runs(self, mode: str) -> None:
        import websockets.asyncio.client as ws_client
        from server import PhysicsWorkerServer

        rigid, rigid_lp = ts.rigid_box_rover()
        rocker, rocker_lp = ts.rocker_differential_rover()
        jobs = [(rigid, rigid_lp, False), (rocker, rocker_lp, True), (rigid, rigid_lp, False), (rocker, rocker_lp, True)]

        async def scenario() -> dict[str, Any]:
            srv = PhysicsWorkerServer(host="127.0.0.1", port=0, token="t", pace_realtime=True, proving_concurrency=2, proving_mode=mode)
            port = await srv.start()
            hdr = {"Authorization": "Bearer t"}
            out: dict[str, Any] = {}
            try:
                async with ws_client.connect(f"ws://127.0.0.1:{port}/worker", additional_headers=hdr, max_size=2 ** 24) as ws:
                    json.loads(await ws.recv())  # hello
                    await ws.send(json.dumps({"type": "bubble_open", "req_id": "open", "bubble_id": "live", "site": "jezero",
                                              "machines": [{"id": "live-rover", "pos": [0, 0], "waypoint": [12, 0]}]}))
                    while True:
                        msg = json.loads(await asyncio.wait_for(ws.recv(), 10))
                        if msg.get("req_id") == "open":
                            break
                    rec = srv._bubbles["live"]
                    await asyncio.sleep(1.0 if mode == "process" else 0.5)  # process pool: let the workers finish starting

                    samples: list[tuple[float, int]] = []
                    stop = threading.Event()

                    def sampler() -> None:
                        while not stop.is_set():
                            samples.append((time.perf_counter(), rec.bubble.tick))
                            time.sleep(0.01)

                    th = threading.Thread(target=sampler, daemon=True)
                    th.start()
                    t0 = time.perf_counter()
                    for i, (d, lp, _) in enumerate(jobs):
                        await ws.send(json.dumps({"type": "proving_run", "req_id": f"p{i}", "design": d, "link_physics": lp,
                                                  "course_version": "pg-v35-1", "seed": 0, "replay_hz": 10}))
                    # The reader is not blocked by the runs: a ping is answered at once.
                    tp = time.perf_counter()
                    await ws.send(json.dumps({"type": "ping", "req_id": "ping"}))
                    results: dict[str, Any] = {}
                    ping_ms = None
                    while len(results) < len(jobs):
                        msg = json.loads(await asyncio.wait_for(ws.recv(), 30))
                        if msg.get("req_id") == "ping":
                            ping_ms = (time.perf_counter() - tp) * 1000.0
                        elif msg.get("type") in ("proving_result", "bubble_error") and str(msg.get("req_id", "")).startswith("p"):
                            msg["_done_s"] = time.perf_counter() - t0
                            results[msg["req_id"]] = msg
                    elapsed = time.perf_counter() - t0
                    stop.set()
                    th.join()
                    # A bad request answers bubble_error, not a stored failing proof.
                    await ws.send(json.dumps({"type": "proving_run", "req_id": "bad", "design": "nope"}))
                    while True:
                        msg = json.loads(await asyncio.wait_for(ws.recv(), 10))
                        if msg.get("req_id") == "bad":
                            out["bad"] = msg
                            break
                    out.update(results=results, elapsed=elapsed, ping_ms=ping_ms, samples=samples,
                               peak=srv.proving_peak, runs=srv.proving_runs)
            finally:
                await srv.stop()
            return out

        out = asyncio.run(scenario())
        res = out["results"]
        self.assertEqual(sorted(res), ["p0", "p1", "p2", "p3"])
        for i, (_, _, should_pass) in enumerate(jobs):
            r = res[f"p{i}"]
            self.assertEqual(r["type"], "proving_result", r.get("error"))
            self.assertEqual(r["passed"], should_pass, r.get("failures"))
            self.assertEqual(r["course_version"], "pg-v35-1")
            self.assertIn("worker_id", r)
            self.assertIn("arch", r)
            self.assertGreater(len(r["replay"]["frames"]), 150)
        self.assertEqual(out["bad"]["type"], "bubble_error")
        self.assertIn("design", out["bad"]["error"])
        self.assertEqual(out["peak"], 2, "two runs at once, never more")
        self.assertEqual(out["runs"], 5)
        self.assertIsNotNone(out["ping_ms"])
        self.assertLess(out["ping_ms"], 250.0)
        # Live bubble: 50 Hz control ticks in real time while the runs go.
        s = out["samples"]
        rate = (s[-1][1] - s[0][1]) / (s[-1][0] - s[0][0])
        worst = 0.0
        for k in range(len(s)):
            j = k
            while j < len(s) and s[j][0] - s[k][0] < 0.5:
                j += 1
            if j < len(s):
                worst = max(worst, 0.5 - (s[j][1] - s[k][1]) * 0.02)
        walls = sorted(round(r["wall_ms"]) for r in res.values())
        print(f"\n[rpc:{mode}] 4 runs at concurrency 2 in {out['elapsed']:.2f} s (run wall {walls} ms); ping answered in {out['ping_ms']:.1f} ms; "
              f"live bubble {rate:.1f} Hz over the window, worst 0.5 s window behind real time by {1000 * worst:.0f} ms")
        self.assertGreater(rate, 0.9 * 50.0)
        self.assertLess(worst, 0.15)
        for r in res.values():
            self.assertLess(r["wall_ms"], 2.5 * WALL_BUDGET_MS)


if __name__ == "__main__":
    unittest.main()
