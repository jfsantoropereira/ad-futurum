"""Track E: the `adf-ctrl/1` controller, timed actuation, runtime dampers and their replay.

Run with the worker venv:
    PYTHONPATH=/usr/lib/python3/dist-packages <venv>/bin/python -m pytest physics-worker/test_control_program.py -q
"""

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bubble import NO_TARGET_DIST_M, PhysicsBubble  # noqa: E402
from control_program import (  # noqa: E402
    ControlProgram,
    ControlProgramError,
    compile_expr,
    evaluate,
    sanitize_actuate_command,
    validate_control_program,
)
from replay import verify_replay_envelope  # noqa: E402
from test_suspension import trailing_arm_rover  # noqa: E402

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def ev(expr, env=None, user=()):
    return evaluate(compile_expr(expr, user), env or {})


def rover_bubble(bid="ctl-b1", mode="brake_hold", **cfg):
    machine = {"id": "r", "pos": [0.0, 0.0], "battery_mJ": 2_000_000_000, "control_mode": mode, **cfg}
    return PhysicsBubble(bid, "jezero", [machine], terrain_cfg={"kind": "flat"}, t_start_ms=1_796_585_000_000, seed=7)


def damper_design():
    """The trailing-arm rover with a tunable damper on each arm (Mode A, joint dampers)."""
    design, lp = trailing_arm_rover()
    design["components"] = list(design["components"]) + [
        {"type": "damper", "id": f"d_{c}", "link": "chassis", "joint": f"j_arm_{c}", "damping": 15,
         "min_damping": 2, "max_damping": 400}
        for c in ("fl", "fr", "rl", "rr")
    ]
    return design, lp


def damper_bubble(bid="ctl-damp"):
    design, lp = damper_design()
    machine = {"id": "d", "pos": [0.0, 0.0], "battery_mJ": 2_000_000_000, "control_mode": "brake_hold",
               "design": design, "links_physics": lp}
    return PhysicsBubble(bid, "jezero", [machine], terrain_cfg={"kind": "flat"}, t_start_ms=1_796_585_000_000, seed=3)


DRIVE_TO = {
    "format": "adf-ctrl/1",
    "initial": "wait",
    "vars": {"legs": 0, "peak": 0},
    "max_runtime_s": 60,
    "states": {
        "wait": {"outputs": {"brake": True}, "transitions": [{"when": "state_t_s >= 0.2", "to": "go"}]},
        "go": {
            "outputs": {
                "target_x": 6, "target_z": 3,
                "throttle": "clamp(target_dist_m / 4, 0.25, 0.7)",
                "steer": "clamp(target_bearing_deg / 30, -1, 1)",
            },
            "set_vars": {"peak": "max(peak, speed_mps)"},
            "transitions": [{"when": "target_dist_m < 1", "to": "settle"}],
        },
        "settle": {
            "outputs": {"brake": True},
            "set_vars": {"legs": "legs + 1"},
            "transitions": [{"when": "speed_mps < 0.05 && state_t_s > 0.4", "to": "done"}],
        },
        "done": {"terminal": True},
    },
}


class TestExpressions(unittest.TestCase):
    def test_arithmetic_precedence_and_associativity(self) -> None:
        self.assertEqual(ev("1 + 2 * 3"), 7.0)
        self.assertEqual(ev("(1 + 2) * 3"), 9.0)
        self.assertEqual(ev("10 - 4 - 3"), 3.0)
        self.assertEqual(ev("2 * 3 % 4"), 2.0)
        self.assertEqual(ev("-2 * -3"), 6.0)
        self.assertEqual(ev("- - 4"), 4.0)
        self.assertEqual(ev("+.5 + 0.25"), 0.75)
        self.assertEqual(ev("7 % 3"), 1.0)
        self.assertEqual(ev("-7 % 3"), -1.0, "% truncates like JavaScript")
        self.assertEqual(ev("1 + 2 < 4 == true"), 1.0, "relational binds tighter than equality")

    def test_logic_comparison_and_ternary(self) -> None:
        self.assertEqual(ev("1 < 2 && 2 < 3"), 1.0)
        self.assertEqual(ev("1 > 2 || 0"), 0.0)
        self.assertEqual(ev("!0"), 1.0)
        self.assertEqual(ev("!3"), 0.0)
        self.assertEqual(ev("1 || 0 && 0"), 1.0, "&& binds tighter than ||")
        self.assertEqual(ev("2 >= 2"), 1.0)
        self.assertEqual(ev("2 != 2"), 0.0)
        self.assertEqual(ev("x > 1 ? 10 : 20", {"x": 5}), 10.0)
        self.assertEqual(ev("x > 1 ? 10 : x < 0 ? -1 : 0", {"x": -3}), -1.0, "nested ternary")
        self.assertEqual(ev("true ? false : true"), 0.0)

    def test_all_seven_functions(self) -> None:
        self.assertEqual(ev("abs(-2.5)"), 2.5)
        self.assertEqual(ev("min(3, -1)"), -1.0)
        self.assertEqual(ev("max(3, -1)"), 3.0)
        self.assertEqual(ev("clamp(5, -1, 1)"), 1.0)
        self.assertEqual(ev("clamp(-5, -1, 1)"), -1.0)
        self.assertEqual(ev("clamp(0.3, -1, 1)"), 0.3)
        self.assertEqual(ev("sqrt(16)"), 4.0)
        self.assertEqual(ev("sqrt(-4)"), 0.0, "sqrt of a negative is 0")
        self.assertEqual(ev("sign(-0.2)"), -1.0)
        self.assertEqual(ev("sign(0)"), 0.0)
        self.assertEqual(ev("sign(9)"), 1.0)
        self.assertEqual(ev("wrap_deg(190)"), -170.0)
        self.assertEqual(ev("wrap_deg(-190)"), 170.0)
        self.assertEqual(ev("wrap_deg(180)"), -180.0)
        self.assertEqual(ev("wrap_deg(720 + 45)"), 45.0)

    def test_division_by_zero_and_non_finite_are_zero(self) -> None:
        self.assertEqual(ev("1 / 0"), 0.0)
        self.assertEqual(ev("5 % 0"), 0.0)
        self.assertEqual(ev("x / y", {"x": 3.0, "y": 0.0}), 0.0)
        self.assertEqual(ev("x * x", {"x": 1e300}), 0.0, "overflow to inf becomes 0")
        self.assertEqual(ev("x * x + 2", {"x": 1e300}), 2.0)
        self.assertEqual(ev("x / y", {"x": 1e300, "y": 1e-300}), 0.0)
        self.assertEqual(ev("x", {"x": float("nan")}), 0.0)
        self.assertEqual(ev("x + 1", {"x": float("inf")}), 1.0)

    def test_variables_telemetry_and_user(self) -> None:
        self.assertEqual(ev("speed_mps * 2", {"speed_mps": 1.5}), 3.0)
        self.assertEqual(ev("k + 1", {"k": 2.0}, user=("k",)), 3.0)
        self.assertEqual(ev("true + true"), 2.0)
        self.assertEqual(ev(3), 3.0)
        self.assertEqual(ev(True), 1.0)

    def test_rejections(self) -> None:
        bad = {
            "2 ** 3": "exponentiation",
            "sin(1)": "disallowed function",
            "cos(x)": "disallowed function",
            "atan2(1, 2)": "disallowed function",
            "pow(2, 3)": "disallowed function",
            "unknown_var + 1": "unknown identifier",
            "__import__": "unknown identifier",
            "min(1)": "expects 2 arg",
            "clamp(1, 2)": "expects 3 arg",
            "abs(1, 2)": "expects 1 arg",
            "1 +": "unexpected end",
            "(1 + 2": 'missing ")"',
            "1 2": "trailing token",
            "x = 1": "illegal character",
            "1 & 2": "illegal character",
            "1e5": "trailing token",
            "1.": "invalid number",
            "t_s ? 1": 'expected ":"',
            "'s'": "illegal character",
            "": "expression string",
            "   ": "expression string",
        }
        for expr, why in bad.items():
            with self.subTest(expr=expr):
                with self.assertRaises(ControlProgramError) as cm:
                    compile_expr(expr, ())
                self.assertIn(why, str(cm.exception))
        for obj in (None, [], {}, float("nan"), float("inf")):
            with self.assertRaises(ControlProgramError):
                compile_expr(obj, ())

    def test_ast_depth_and_length_limits(self) -> None:
        # 32 terms joined by + is 63 nodes (ok); 33 is 65 (too many).
        compile_expr(" + ".join(["1"] * 32))
        with self.assertRaises(ControlProgramError) as cm:
            compile_expr("+".join(["1"] * 33))
        self.assertIn("ast_limit", str(cm.exception))
        # Nesting: 15 parens deep is fine, 17 is past max_parse_depth.
        compile_expr("(" * 15 + "1" + ")" * 15)
        with self.assertRaises(ControlProgramError) as cm:
            compile_expr("(" * 17 + "1" + ")" * 17)
        self.assertIn("depth_limit", str(cm.exception))
        with self.assertRaises(ControlProgramError) as cm:
            compile_expr("-" * 17 + "1")
        self.assertIn("depth_limit", str(cm.exception))
        with self.assertRaises(ControlProgramError) as cm:
            compile_expr("x" * 161)
        self.assertIn("exceeds 160 chars", str(cm.exception))

    @unittest.skipUnless(shutil.which("node"), "node is needed to compare with the JS validator")
    def test_python_and_js_validators_agree(self) -> None:
        """Every expression is accepted or refused by both sides alike (shared grammar and limits)."""
        corpus = [
            "1 + 2 * 3", "clamp(target_bearing_deg / 30, -1, 1)", "a ? b : c", "x ** 2", "sin(x)",
            "min(1)", "(" * 16 + "1" + ")" * 16, "(" * 17 + "1" + ")" * 17, "-" * 16 + "1", "-" * 17 + "1",
            " + ".join(["1"] * 32), " + ".join(["1"] * 33), "wrap_deg(heading_deg - 90)", "k * 2", "q * 2",
            "1.5.2", ".5", "1.", "x == 1 || !y && z != 2", "abs()", "sqrt(1, 2)", "t_s > 3 ? 1 : 0",
            "a ? b ? 1 : 2 : 3", "max(min(1,2),clamp(3,4,5))", "lidar_front_m < 2", "tick % 50 == 0",
            "1 +", ")", "foo(1)", "true && false", "  ", "x" * 161, "#", "state_t_s>=0.2",
            "1\ufeff+ 2", "1\x85+ 2", "1\u00a0+\u20282", "\ufeff", "1\x1c+2",
        ]
        user = {"k": 1.0}
        program = {
            "format": "adf-ctrl/1", "initial": "s", "vars": user,
            "states": {"s": {"outputs": {"throttle": "0"}, "transitions": []}},
        }
        js = (
            "import('./shared/v3/worker-protocol.js').then(({validateControlProgram}) => {"
            "const [corpus, base] = JSON.parse(process.argv[1]);"
            "const out = corpus.map((e) => validateControlProgram({...base, states: {s: {outputs: {throttle: e}}}}).ok);"
            "console.log(JSON.stringify(out)); })"
        )
        res = subprocess.run(["node", "-e", js, json.dumps([corpus, program])], cwd=REPO_ROOT,
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stderr)
        js_ok = json.loads(res.stdout.strip().splitlines()[-1])
        for expr, ok_js in zip(corpus, js_ok):
            prog = dict(program, states={"s": {"outputs": {"throttle": expr}}})
            ok_py, errors = validate_control_program(prog)
            self.assertEqual(ok_py, ok_js, f"{expr!r}: python {ok_py} {errors}, js {ok_js}")

    @unittest.skipUnless(shutil.which("node"), "node is needed to compare with the JS validator")
    def test_size_limit_counts_like_javascript(self) -> None:
        """max_bytes is JSON.stringify(program).length: numbers as JS writes them (1e-7, not
        1e-07), strings in UTF-16 units with JSON escapes. Probe both sides of the limit."""
        base = {"format": "adf-ctrl/1", "initial": "s", "vars": {"v": 1e-7, "w": -2.5e21, "u": 0.1}, "max_runtime_s": 600,
                "states": {"s": {"outputs": {"throttle": "0"}}, "z0": {"terminal": True}}}
        res = subprocess.run(["node", "-e", "console.log(JSON.stringify(JSON.parse(process.argv[1])).length)", json.dumps(base)],
                             capture_output=True, text=True, timeout=60)
        from control_program import _json_len
        self.assertEqual(_json_len(base), int(res.stdout.strip()))
        tricky = {"a": [1, 2.5, 'x"y\n\u00e9\U0001F600\u0001', None, True, 1e-7, 1e21, 123456789012345678901234.0, -0.0]}
        res = subprocess.run(["node", "-e", "console.log(JSON.stringify(JSON.parse(process.argv[1])).length)", json.dumps(tricky)],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(_json_len(tricky), int(res.stdout.strip()))


class TestProgramValidation(unittest.TestCase):
    def test_valid_program_compiles(self) -> None:
        ok, errors = validate_control_program(DRIVE_TO)
        self.assertTrue(ok, errors)

    def test_invalid_programs_list_their_errors(self) -> None:
        cases = [
            ({**DRIVE_TO, "format": "adf-ctrl/2"}, "program.format"),
            ({**DRIVE_TO, "initial": "nope"}, "program.initial"),
            ({**DRIVE_TO, "extra": 1}, "program.extra: unknown field"),
            ({**DRIVE_TO, "max_runtime_s": 601}, "max_runtime_s"),
            ({**DRIVE_TO, "vars": {"speed_mps": 1}}, "reserved variable"),
            ({**DRIVE_TO, "vars": {"Bad": 1}}, "reserved variable"),
            ({**DRIVE_TO, "states": {}}, "1..32 states"),
            ({**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {"outputs": {"warp": 1}}}}, "unsupported output key"),
            ({**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {"set_vars": {"zz": "1"}}}}, "must be declared"),
            ({**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {"transitions": [{"when": "1", "to": "x"}]}}}, "unknown target state"),
            ({**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {"transitions": [{"when": "sin(1)", "to": "done"}]}}}, "disallowed function"),
            ({**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {"terminal": "yes"}}}, "boolean required"),
            ({**DRIVE_TO, "states": {f"s{i}": {"terminal": True} for i in range(33)}, "initial": "s0"}, "1..32 states"),
            ({**DRIVE_TO, "vars": {"pad": 1, **{f"v{i}": 1 for i in range(40)}}}, "max 32 variables"),
            ({**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {"outputs": {"note": "x" * 17000}}}}, "exceeds 16384 B"),
        ]
        for prog, why in cases:
            with self.subTest(why=why):
                ok, errors = validate_control_program(prog)
                self.assertFalse(ok)
                self.assertTrue(any(why in e for e in errors), errors)
        many = {f"s{i}": {"transitions": [{"when": "0", "to": "s0"}] * 5} for i in range(14)}
        ok, errors = validate_control_program({"format": "adf-ctrl/1", "initial": "s0", "states": many})
        self.assertFalse(ok)
        self.assertTrue(any("exceed max 64" in e for e in errors), errors)

    def test_fsm_runs_pure_without_a_bubble(self) -> None:
        prog = ControlProgram({
            "format": "adf-ctrl/1", "initial": "a", "vars": {"n": 0},
            "states": {
                "a": {"outputs": {"throttle": 2, "dig": 0.7}, "set_vars": {"n": "n + 1"},
                      "transitions": [{"when": "n >= 3", "to": "b"}, {"when": "n >= 3", "to": "c"}]},
                "b": {"outputs": {"steer": "-n"}, "transitions": [{"when": "state_t_s >= 0.04", "to": "c"}]},
                "c": {"terminal": True},
            },
        })
        outs = [prog.step({}) for _ in range(3)]
        # Tick 0: n=0, no transition; outputs clamp throttle to 1 and dig to a boolean; n -> 1.
        self.assertEqual(outs[0], {"throttle": 1.0, "dig": True})
        self.assertEqual(prog.vars["n"], 3.0)
        self.assertEqual(prog.state, "a")
        out = prog.step({})  # n == 3: first matching transition (to b) wins, only one per tick
        self.assertEqual(prog.state, "b")
        self.assertEqual(out, {"steer": -1.0})
        self.assertEqual(prog.state_tick, 1)
        prog.step({})
        self.assertIsNone(prog.step({}), "state_t_s 0.04 -> c (terminal) stops the program")
        self.assertFalse(prog.active)
        self.assertTrue(prog.terminal)
        self.assertEqual(prog.stopped_reason, "terminal:c")
        snap = json.loads(json.dumps(prog.to_snapshot()))
        again = ControlProgram.from_snapshot(snap)
        self.assertEqual(again.to_snapshot(), prog.to_snapshot())

    def test_max_runtime_stops(self) -> None:
        prog = ControlProgram({"format": "adf-ctrl/1", "initial": "a", "max_runtime_s": 0.1, "states": {"a": {}}})
        steps = 0
        while prog.step({}) is not None:
            steps += 1
        self.assertEqual(steps, 5)
        self.assertEqual(prog.stopped_reason, "max_runtime")


class TestActuateSanitizer(unittest.TestCase):
    def test_clamps_aliases_and_defaults(self) -> None:
        cmd = sanitize_actuate_command({"throttle": 3, "steer": -0.5, "scoop_curl": 0.4, "dig": 1, "brake": False})
        self.assertEqual(cmd, {"throttle": 1.0, "steer": -0.5, "scoop_pitch": 0.4, "dig": True, "brake": False, "duration_s": 2.0})

    def test_refusals(self) -> None:
        for raw, why in (
            ({"throttle": "fast"}, "throttle"), ({"warp": 1}, "unknown field"), ({"duration_s": 20}, "duration_s"),
            ({"duration_s": 0.01}, "duration_s"), ({"dig": "yes"}, "dig"), ({"dampers": {"d": -1}}, "dampers.d"),
            ({"joint_targets": {"Bad Id": 1}}, "invalid id"), ({"joint_targets": {f"j{i}": 0 for i in range(17)}}, "max 16"),
            ({"throttle": float("nan")}, "throttle"), (None, "object"),
        ):
            with self.subTest(why=why):
                with self.assertRaises(ValueError) as cm:
                    sanitize_actuate_command(raw)
                self.assertIn(why, str(cm.exception))


class TestBubbleControl(unittest.TestCase):
    def test_telemetry_is_fresh_and_complete(self) -> None:
        b = rover_bubble()
        t0 = b.get_machine_telemetry("r")
        for key in ("machine_id", "sim_time_ms", "tick", "control_mode", "status", "pos", "vel", "speed_mps", "heading_deg",
                    "tilt_deg", "yaw_rate_deg_s", "wheel_contacts", "chassis_contact", "contact_flags", "battery_mJ",
                    "battery_frac", "power_w", "payload_soil_kg", "lidar_min_m", "lidar_front_m", "lidar_left_m",
                    "lidar_right_m", "lidar_rear_m", "lidar_ranges_m", "joints", "actuators", "dampers", "scoop_clearance_m",
                    "scoop_breached", "drill_depth_m", "drill_active", "target_x", "target_z", "target_dist_m",
                    "target_bearing_deg", "actuate", "program"):
            self.assertIn(key, t0)
        self.assertEqual(len(t0["lidar_ranges_m"]), 32)
        self.assertIn("j_wheel_fl", t0["joints"])
        self.assertIsNone(t0["target_dist_m"])
        b.set_actuate_command("r", {"throttle": 0.8, "duration_s": 1.0})
        for _ in range(25):
            b.step_control_tick()
        t1 = b.get_machine_telemetry("r")
        # Telemetry reads the physics state now, not the last 20 Hz pose or checkpoint.
        self.assertEqual(t1["pos"][0], float(b.data.qpos[b.machines[0].root_qpos_adr]))
        self.assertGreater(t1["speed_mps"], 0.3)
        self.assertGreater(t1["power_w"], 0.0)
        self.assertLess(t1["battery_mJ"], t0["battery_mJ"])
        self.assertTrue(t1["actuate"]["active"])
        self.assertAlmostEqual(t1["actuate"]["remaining_s"], 0.5, places=6)
        b.set_waypoint("r", [t1["pos"][0] + 5.0, t1["pos"][2] + 5.0])
        t2 = b.get_machine_telemetry("r")
        self.assertAlmostEqual(t2["target_dist_m"], math.hypot(5.0, 5.0), places=6)
        self.assertGreater(t2["target_bearing_deg"], 0.0, "+z is to the right of a rover facing +x")

    def test_timed_actuate_expires_in_sim_time_into_brake_hold(self) -> None:
        b = rover_bubble(mode="stock_firmware")
        res = b.set_actuate_command("r", {"throttle": 1.0, "duration_s": 0.5})
        self.assertEqual(res["deadline_sim_ms"], 500.0)
        self.assertEqual(b.machines[0].control_mode, "manual_drive")
        for _ in range(25):  # 25 ticks = 500 ms: still active at the start of the 25th
            self.assertEqual(b.machines[0].control_mode, "manual_drive")
            b.step_control_tick()
        b.step_control_tick()
        m = b.machines[0]
        self.assertEqual(m.control_mode, "brake_hold")
        self.assertFalse(m.actuate["active"])
        x_stop = float(b.data.qpos[m.root_qpos_adr])
        self.assertGreater(x_stop, 0.15, "it drove while the command was live")
        for _ in range(100):
            b.step_control_tick()
        self.assertLess(abs(float(b.data.qpos[m.root_qpos_adr]) - x_stop), 1.0, "then it braked and held")
        self.assertLess(b.get_machine_telemetry("r")["speed_mps"], 0.05)

    def test_another_mode_takes_over_an_actuation(self) -> None:
        b = rover_bubble()
        b.set_actuate_command("r", {"throttle": 1.0, "duration_s": 5})
        b.set_control_mode("r", "stock_firmware")
        self.assertFalse(b.machines[0].actuate["active"])
        for _ in range(300):
            b.step_control_tick()
        self.assertEqual(b.machines[0].control_mode, "stock_firmware", "an expired deadline does not touch another mode")

    def test_program_drives_to_target_and_terminates(self) -> None:
        b = rover_bubble()
        state = b.set_control_program("r", DRIVE_TO)
        self.assertEqual(state["state"], "wait")
        self.assertEqual(b.machines[0].control_mode, "program")
        b.stop_control_program("r")
        self.assertEqual(b.machines[0].control_mode, "brake_hold")
        with self.assertRaises(ValueError):
            b.set_control_mode("r", "program")  # nothing to run
        b.set_control_program("r", DRIVE_TO)
        seen = []
        for _ in range(1500):
            b.step_control_tick()
            st = b.machines[0].program.state
            if not seen or seen[-1] != st:
                seen.append(st)
            if b.machines[0].control_mode != "program":
                break
        m = b.machines[0]
        self.assertEqual(seen, ["wait", "go", "settle", "done"])
        self.assertEqual(m.control_mode, "brake_hold")
        self.assertEqual(m.program.stopped_reason, "terminal:done")
        tele = b.get_machine_telemetry("r")
        self.assertLess(math.hypot(tele["pos"][0] - 6.0, tele["pos"][2] - 3.0), 1.2, tele["pos"])
        self.assertGreater(m.program.vars["peak"], 0.3)
        self.assertGreaterEqual(m.program.vars["legs"], 1.0)
        self.assertEqual(tele["program"]["state"], "done")
        self.assertFalse(tele["program"]["active"])

    def test_program_without_target_reads_far(self) -> None:
        b = rover_bubble()
        b.set_control_program("r", {"format": "adf-ctrl/1", "initial": "a", "states": {
            "a": {"transitions": [{"when": "target_dist_m < 1", "to": "b"}]}, "b": {"terminal": True}}})
        self.assertEqual(b._program_vars(b.machines[0])["target_dist_m"], NO_TARGET_DIST_M)
        for _ in range(10):
            b.step_control_tick()
        self.assertTrue(b.machines[0].program.active)

    def test_program_refs_and_mode_switch_stop(self) -> None:
        b = rover_bubble()
        with self.assertRaises(ValueError):
            b.set_control_program("r", {"format": "adf-ctrl/1", "initial": "a", "states": {"a": {"outputs": {"joint_targets": {"no_joint": 1}}}}})
        with self.assertRaises(ValueError):
            b.set_control_program("r", {"format": "adf-ctrl/1", "initial": "a", "states": {"a": {"outputs": {"dampers": {"d_x": 1}}}}})
        b.set_control_program("r", {"format": "adf-ctrl/1", "initial": "a", "states": {
            "a": {"outputs": {"joint_targets": {"j_arm_boom": "0.6"}, "throttle": 0}}}})
        for _ in range(100):
            b.step_control_tick()
        boom = b.get_machine_telemetry("r")["joints"]["j_arm_boom"]["q"]
        # Position servo under gravity: near the target, far from the stowed -0.3 it holds otherwise.
        self.assertAlmostEqual(boom, 0.6, delta=0.2)
        b.set_control_mode("r", "brake_hold")
        self.assertFalse(b.machines[0].program.active)
        self.assertEqual(b.machines[0].program.stopped_reason, "mode_change")

    def test_set_damping_is_the_canonical_write_path(self) -> None:
        b = damper_bubble()
        m = b.machines[0]
        dof = m.damper_meta["d_fl"]["dofs"][0]
        # trailing_arm_rover has joint_damping=15.0 + Mode A damper d_fl=15.0 baked into MJCF (total 30.0)
        self.assertAlmostEqual(float(b.model.dof_damping[dof]), 30.0, places=6)
        applied = b.set_damping("d", {"d_fl": 120.0, "d_rr": 9999.0, "d_rl": 0.0})
        self.assertEqual(applied, {"d_fl": 120.0, "d_rl": 2.0, "d_rr": 400.0}, "clamped to min/max_damping")
        self.assertAlmostEqual(float(b.model.dof_damping[dof]), 135.0, places=9)
        self.assertEqual(b._window_control_log[-1], {"tick": 0, "op": "set_damping", "machine_id": "d", "dampers": applied})
        with self.assertRaises((KeyError, ValueError)):
            b.set_damping("d", {"d_nope": 3.0})
        with self.assertRaises(ValueError):
            b.set_damping("d", {"d_fl": -1.0})
        # actuate.dampers goes through set_damping: one set_damping op, an actuate op without dampers.
        n = len(b._window_control_log)
        b.set_actuate_command("d", {"throttle": 0.4, "dampers": {"d_fr": 80}, "duration_s": 0.3})
        ops = b._window_control_log[n:]
        self.assertEqual([e["op"] for e in ops], ["set_damping", "actuate"])
        self.assertEqual(ops[0]["dampers"], {"d_fr": 80.0})
        self.assertNotIn("dampers", ops[1]["cmd"])
        # A dampers-only actuation tunes and moves nothing.
        mode = m.control_mode
        b.set_actuate_command("d", {"dampers": {"d_fr": 50}})
        self.assertEqual(m.control_mode, mode)
        self.assertEqual(sum(1 for e in b._window_control_log if e["op"] == "set_damping"), 3)
        tele = b.get_machine_telemetry("d")
        self.assertEqual(tele["dampers"], {"d_fl": 120.0, "d_fr": 50.0, "d_rl": 2.0, "d_rr": 400.0})

    def test_snapshot_round_trip_through_json_keeps_the_hash(self) -> None:
        b = damper_bubble("ctl-snap")
        b.set_damping("d", {"d_fl": 33.0})
        b.set_control_program("d", {**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {
            **DRIVE_TO["states"]["go"], "outputs": {**DRIVE_TO["states"]["go"]["outputs"], "dampers": {"d_rr": "60 + speed_mps"}}}}})
        for _ in range(40):
            b.step_control_tick()
        h = b.compute_state_hash()
        snap = json.loads(json.dumps(b.capture_snapshot()))
        # JSON through JavaScript writes 1.0 as 1: integers must hash like floats.
        snap["machines"][0]["program"]["vars"] = {k: int(v) if float(v).is_integer() else v for k, v in snap["machines"][0]["program"]["vars"].items()}
        fresh = damper_bubble("ctl-snap")
        fresh.restore_snapshot(snap)
        self.assertEqual(fresh.compute_state_hash(), h)
        mf = fresh.machines[0]
        self.assertEqual(mf.control_mode, "program")
        self.assertEqual(mf.program.state, b.machines[0].program.state)
        dof = mf.damper_meta["d_fl"]["dofs"][0]
        self.assertAlmostEqual(float(fresh.model.dof_damping[dof]), 48.0, places=9)
        for _ in range(30):
            b.step_control_tick()
            fresh.step_control_tick()
        self.assertEqual(fresh.compute_state_hash(), b.compute_state_hash())

    def test_handoff_control_in_open_cfg_rearms(self) -> None:
        prog = ControlProgram(DRIVE_TO)
        for _ in range(12):
            prog.step({"target_dist_m": 50.0})
        b = PhysicsBubble("ctl-hand", "jezero", [{
            "id": "r", "pos": [0.0, 0.0], "battery_mJ": 1e9, "control_mode": "program", "battery_capacity_mJ": 4e9,
            "control": {"program": prog.to_snapshot()},
        }], terrain_cfg={"kind": "flat"})
        m = b.machines[0]
        self.assertEqual(m.control_mode, "program")
        self.assertEqual(m.program.state, "go")
        self.assertEqual(m.program.tick, 12)
        self.assertAlmostEqual(b.get_machine_telemetry("r")["battery_frac"], 0.25)
        b2 = PhysicsBubble("ctl-hand2", "jezero", [{
            "id": "r", "pos": [0.0, 0.0], "battery_mJ": 1e9, "control_mode": "manual_drive",
            "control": {"actuate": {"cmd": {"throttle": 0.5}, "remaining_ms": 300}},
        }], terrain_cfg={"kind": "flat"})
        self.assertTrue(b2.machines[0].actuate["active"])
        for _ in range(16):
            b2.step_control_tick()
        self.assertEqual(b2.machines[0].control_mode, "brake_hold")
        b3 = PhysicsBubble("ctl-hand3", "jezero", [{"id": "r", "pos": [0.0, 0.0], "control_mode": "program"}], terrain_cfg={"kind": "flat"})
        self.assertEqual(b3.machines[0].control_mode, "brake_hold", "program mode with no program holds")


class TestReviewFixes(unittest.TestCase):
    def test_shared_joint_dampers_restore_the_same_coefficient(self) -> None:
        design, lp = damper_design()
        design["components"].append({"type": "damper", "id": "d_fl2", "link": "chassis", "joint": "j_arm_fl", "damping": 15,
                                     "min_damping": 0, "max_damping": 400})
        mk = lambda: PhysicsBubble("ctl-share", "jezero", [{"id": "d", "pos": [0.0, 0.0], "battery_mJ": 1e9, "control_mode": "brake_hold",  # noqa: E731
                                                            "design": design, "links_physics": lp}], terrain_cfg={"kind": "flat"})
        b = mk()
        dof = b.machines[0].damper_meta["d_fl"]["dofs"][0]
        base = float(b.model.dof_damping[dof])
        b.set_damping("d", {"d_fl": 200.0})
        self.assertAlmostEqual(float(b.model.dof_damping[dof]), base + 185.0, places=9, msg="dampers on one joint add")
        b.set_damping("d", {"d_fl2": 25.0})
        expect = base + 185.0 + 10.0
        self.assertAlmostEqual(float(b.model.dof_damping[dof]), expect, places=9)
        fresh = mk()
        fresh.restore_snapshot(json.loads(json.dumps(b.capture_snapshot())))
        self.assertEqual(float(fresh.model.dof_damping[dof]), float(b.model.dof_damping[dof]))
        self.assertEqual(fresh.compute_state_hash(), b.compute_state_hash())

    def test_unbound_point_to_point_damper_is_refused(self) -> None:
        design, lp = damper_design()
        design["components"].append({"type": "damper", "id": "d_p2p", "link": "chassis", "link2": "wheel_fl", "damping": 50})
        b = PhysicsBubble("ctl-p2p", "jezero", [{"id": "d", "pos": [0.0, 0.0], "battery_mJ": 1e9, "design": design, "links_physics": lp}],
                          terrain_cfg={"kind": "flat"})
        if int(b.model.ntendon) == 0:
            with self.assertRaises(ValueError) as cm:
                b.set_damping("d", {"d_p2p": 80.0})
            self.assertIn("no tendon or joint", str(cm.exception))

    def test_events_after_the_last_step_replay(self) -> None:
        b = damper_bubble("ctl-tail")
        for _ in range(10):
            b.step_control_tick()
        b.set_damping("d", {"d_rr": 55.0})  # after the last step, as before a hibernate's checkpoint
        b.set_control_program("d", DRIVE_TO)
        _, env = b.emit_checkpoint()
        res = verify_replay_envelope(json.loads(json.dumps(env)))
        self.assertTrue(res.ok, res)

    def test_sensor_driven_program_replays_across_windows(self) -> None:
        b = rover_bubble("ctl-sense")
        b.set_control_program("r", {"format": "adf-ctrl/1", "initial": "a", "states": {
            "a": {"outputs": {"throttle": "wheel_contacts > 0 ? 0.6 : 0", "steer": "lidar_front_m < 20 ? 0.5 : -0.5",
                              "brake": "contact_flags == 0"}}}})
        envs = []
        for _ in range(3):
            for _ in range(50):
                b.step_control_tick()
            envs.append(b.emit_checkpoint()[1])
        for env in envs:
            res = verify_replay_envelope(json.loads(json.dumps(env)))
            self.assertTrue(res.ok, res)

    @unittest.skipUnless(shutil.which("node"), "node is needed for the JSON round trip")
    def test_negative_zero_survives_a_node_round_trip(self) -> None:
        b = rover_bubble("ctl-negz")
        b.set_control_program("r", {"format": "adf-ctrl/1", "initial": "a", "vars": {"q": 1}, "states": {
            "a": {"outputs": {"throttle": "-1 * 0"}, "set_vars": {"q": "-1 * 0"}}}})
        for _ in range(5):
            b.step_control_tick()
        _, env = b.emit_checkpoint()
        for _ in range(20):
            b.step_control_tick()
        _, env = b.emit_checkpoint()
        res = subprocess.run(["node", "-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify(JSON.parse(s))))"],
                             input=json.dumps(env), capture_output=True, text=True, timeout=60)
        self.assertTrue(verify_replay_envelope(json.loads(res.stdout)).ok)


class TestReplay(unittest.TestCase):
    def test_bit_identical_replay_of_actuate_program_and_dampers(self) -> None:
        """A checkpoint window with timed actuation, damper tuning (direct, via actuate, and by
        program output), a program upload, a stop and a second program replays to the same hash."""
        b = damper_bubble("ctl-replay")
        b.step_control_tick()
        b.emit_checkpoint()  # start a fresh window at tick 1
        program = {**DRIVE_TO, "states": {**DRIVE_TO["states"], "go": {
            **DRIVE_TO["states"]["go"],
            "outputs": {**DRIVE_TO["states"]["go"]["outputs"], "dampers": {"d_rl": "clamp(40 + 100 * speed_mps, 2, 400)"}}}}}
        for t in range(1, 181):
            if t == 3:
                b.set_damping("d", {"d_fl": 77.0})
            if t == 5:
                b.set_actuate_command("d", {"throttle": 0.9, "steer": 0.3, "dampers": {"d_fr": 140}, "duration_s": 0.7})
            if t == 60:
                b.set_control_program("d", program)
            if t == 130:
                b.stop_control_program("d")
            if t == 140:
                b.set_control_program("d", {"format": "adf-ctrl/1", "initial": "spin", "vars": {"k": 0}, "states": {
                    "spin": {"outputs": {"throttle": "0.5", "steer": "sign(k - 10)"}, "set_vars": {"k": "k + 1"}}}})
            b.step_control_tick()
        receipt, envelope = b.emit_checkpoint()
        self.assertEqual(envelope["version"], 2)
        ops = [e["op"] for e in envelope["control_log"]]
        self.assertEqual(ops, ["set_damping", "set_damping", "actuate", "program_set", "program_stop", "program_set"])
        ext = receipt["machines"][0]["ext"]
        self.assertEqual(ext["control_mode"], "program")
        self.assertEqual(ext["program"]["state"], "spin")
        self.assertIn("d_rl", ext["dampers"])
        self.assertNotEqual(b.machines[0].dampers["d_rl"], 15.0, "the program tuned a damper")
        moved = math.hypot(*(receipt["machines"][0]["root_pos"][i] for i in (0, 2)))
        self.assertGreater(moved, 1.0)
        # The envelope as the server would hold it: through JSON.
        res = verify_replay_envelope(json.loads(json.dumps(envelope)), require_same_arch=True)
        self.assertTrue(res.ok, res)
        self.assertEqual(res.ticks_replayed, 180)
        # Tampering with the log is caught.
        bad = json.loads(json.dumps(envelope))
        for e in bad["control_log"]:
            if e["op"] == "actuate":
                e["cmd"]["throttle"] = 0.85
        self.assertFalse(verify_replay_envelope(bad, require_same_arch=True).ok)


if __name__ == "__main__":
    unittest.main()
