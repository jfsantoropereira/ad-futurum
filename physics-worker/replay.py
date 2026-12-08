"""Standalone arch-pinned deterministic replay verifier for Ad Futurum V3 physics bubbles.

Reconstructs a `PhysicsBubble` from a recorded replay envelope, restores its initial
snapshot, replays `control_log` tick-by-tick on the pinned CPU architecture, and
verifies bit-identical `initial_state_hash` -> `final_state_hash`.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from typing import Any

from bubble import PhysicsBubble
from protocol import ControlFrame, detect_arch


@dataclass
class ReplayResult:
    ok: bool
    reason: str
    arch: str
    expected_initial_hash: str
    actual_initial_hash: str
    expected_final_hash: str
    actual_final_hash: str
    ticks_replayed: int


def verify_replay_envelope(envelope: dict[str, Any], *, require_same_arch: bool = True) -> ReplayResult:
    """Deterministically replay a checkpoint window and verify bit-identical hashes."""
    local_arch = detect_arch()
    rec_arch = str(envelope.get("arch", ""))
    exp_init = str(envelope.get("initial_state_hash", ""))
    exp_final = str(envelope.get("final_state_hash", ""))

    if require_same_arch and rec_arch != local_arch:
        return ReplayResult(
            ok=False,
            reason=f"arch_mismatch: envelope recorded on {rec_arch!r}, verifier running on {local_arch!r}",
            arch=local_arch,
            expected_initial_hash=exp_init,
            actual_initial_hash="",
            expected_final_hash=exp_final,
            actual_final_hash="",
            ticks_replayed=0,
        )

    cfg = envelope.get("bubble_config")
    if not isinstance(cfg, dict):
        return ReplayResult(
            ok=False,
            reason="missing bubble_config in replay envelope",
            arch=local_arch,
            expected_initial_hash=exp_init,
            actual_initial_hash="",
            expected_final_hash=exp_final,
            actual_final_hash="",
            ticks_replayed=0,
        )

    bubble = PhysicsBubble(
        bubble_id=envelope["bubble_id"],
        site=cfg.get("site", envelope.get("site", "jezero")),
        machines_cfg=cfg["machines"],
        center_adf=cfg.get("center_adf", [0.0, 0.0]),
        terrain_cfg=cfg.get("terrain_cfg"),
        t_start_ms=int(envelope.get("t_start_ms", 0)),
        seed=int(envelope.get("seed", 0)),
        arch=local_arch,
        dt_s=float(cfg.get("dt_s", 0.004)),
        integrator=str(envelope.get("integrator", "implicitfast")),
        motor_efficiency=float(cfg.get("motor_efficiency", 0.9)),
        parked=cfg.get("parked"),
    )

    if "initial_snapshot" in envelope and envelope["initial_snapshot"] is not None:
        bubble.restore_snapshot(envelope["initial_snapshot"])

    actual_init = bubble.compute_state_hash()
    if actual_init != exp_init:
        return ReplayResult(
            ok=False,
            reason="initial_state_hash_mismatch",
            arch=local_arch,
            expected_initial_hash=exp_init,
            actual_initial_hash=actual_init,
            expected_final_hash=exp_final,
            actual_final_hash="",
            ticks_replayed=0,
        )

    # Group control_log events by tick in exact original order
    events_by_tick: dict[int, list[dict[str, Any]]] = {}
    for ev in envelope.get("control_log", []):
        events_by_tick.setdefault(int(ev["tick"]), []).append(ev)

    tick_start = int(envelope["tick_start"])
    tick_end = int(envelope["tick_end"])
    ticks_replayed = 0

    def _apply_event(ev: dict[str, Any]) -> None:
        op = ev.get("op")
        if op == "mode":
            bubble.set_control_mode(ev["machine_id"], ev["mode"], _record=False)
        elif op == "waypoint":
            bubble.set_waypoint(ev["machine_id"], ev.get("target_adf"), dig=ev.get("dig"), _record=False)
        elif op == "manual":
            bubble.set_manual_command(ev["machine_id"], ev["cmd"], _record=False)
        elif op == "ctrl":
            ctrl_vals = tuple(float(x) for x in ev["ctrl"])
            frame = ControlFrame(
                version=1,
                seq=int(ev.get("seq", 0)),
                client_ts_ms=0.0,
                robot_slot=0,
                ttl_ms=int(ev.get("ttl_ms", 100)),
                effective_ttl_ms=min(int(ev.get("ttl_ms", 100)), 100),
                actuator_count=len(ctrl_vals),
                emergency_stop=bool(ev.get("emergency_stop", False)),
                ctrl=ctrl_vals,
            )
            bubble.apply_control_frame(frame, machine_id=ev["machine_id"], _record=False)
        elif op == "machine_update":
            bubble.apply_machine_update(ev, _record=False)
        elif op == "voxel_edit":
            bubble.apply_voxel_edit(ev["edit"], _record=False)
        elif op == "set_damping":
            bubble.set_damping(ev["machine_id"], ev["dampers"], _record=False)
        elif op == "actuate":
            bubble.set_actuate_command(ev["machine_id"], ev["cmd"], _record=False)
        elif op == "program_set":
            bubble.set_control_program(ev["machine_id"], ev["program"], _record=False)
        elif op == "program_stop":
            bubble.stop_control_program(ev["machine_id"], _record=False)

    for t in range(tick_start, tick_end):
        for ev in events_by_tick.get(t, ()):
            _apply_event(ev)
        bubble.step_control_tick()
        ticks_replayed += 1

    # Replay terminal events recorded at tick_end before emit_checkpoint()
    for ev in events_by_tick.get(tick_end, ()):
        _apply_event(ev)

    actual_final = bubble.compute_state_hash()
    exp_terrain = envelope.get("terrain_patch_hash")
    terrain_ok = (not exp_terrain) or (bubble.terrain_patch_hash == str(exp_terrain))
    ok = (actual_final == exp_final) and terrain_ok
    if actual_final != exp_final:
        reason = "final_state_hash_mismatch"
    elif not terrain_ok:
        reason = "final_terrain_hash_mismatch"
    else:
        reason = "ok"
    return ReplayResult(
        ok=ok,
        reason=reason,
        arch=local_arch,
        expected_initial_hash=exp_init,
        actual_initial_hash=actual_init,
        expected_final_hash=exp_final,
        actual_final_hash=actual_final,
        ticks_replayed=ticks_replayed,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify an Ad Futurum V3 physics bubble replay envelope.")
    parser.add_argument("envelope_json", help="Path to replay envelope JSON file (or '-' for stdin)")
    parser.add_argument("--allow-cross-arch", action="store_true", help="Do not fail early on arch mismatch")
    args = parser.parse_args(argv)

    if args.envelope_json == "-":
        envelope = json.load(sys.stdin)
    else:
        with open(args.envelope_json, "r", encoding="utf-8") as fh:
            envelope = json.load(fh)

    res = verify_replay_envelope(envelope, require_same_arch=not args.allow_cross_arch)
    print(json.dumps(res.__dict__, indent=2))
    return 0 if res.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
