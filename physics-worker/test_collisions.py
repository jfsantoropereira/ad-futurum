"""Vehicle-to-vehicle collision in a shared MuJoCo bubble, and against parked-vehicle proxies.

Run with:  pytest physics-worker/test_collisions.py
"""

from __future__ import annotations

import os
import sys

import mujoco

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bubble import PhysicsBubble  # noqa: E402
from mjcf_builder import build_bubble_model, build_terrain_patch, normalize_parked  # noqa: E402
from protocol import zup_vec_to_adf  # noqa: E402

T0 = 1796585000000
VEHICLE_BIT = 8


def _pos(bubble: PhysicsBubble, i: int) -> list[float]:
    """ADF [x, y, z] of machine i's root."""
    m = bubble.machines[i]
    return list(zup_vec_to_adf(bubble.data.xpos[m.root_body_id]))


def _vx(bubble: PhysicsBubble, i: int) -> float:
    """World +X velocity of machine i's root (ADF x == Z-up x)."""
    m = bubble.machines[i]
    return float(bubble.data.qvel[m.root_qvel_adr])


def _manual(bubble: PhysicsBubble, mid: str, throttle: float) -> None:
    # Arms raised, so the scoops meet as bumpers instead of wedging under each other.
    bubble.set_manual_command(mid, {"throttle": throttle, "steer": 0.0, "arm_pitch": 1.1, "scoop_pitch": 0.0})


def _settle(bubble: PhysicsBubble, ticks: int = 50) -> None:
    for _ in range(ticks):
        bubble.step_control_tick()


def test_machines_in_one_bubble_have_colliding_geoms() -> None:
    """Every machine geom keeps contype/conaffinity that lets it touch every other machine's geoms."""
    bubble = PhysicsBubble(
        "coll-masks", "jezero",
        [{"id": "a", "pos": [-3.0, 0.0]}, {"id": "b", "pos": [3.0, 0.0]}],
        t_start_ms=T0,
    )
    model = bubble.model
    bodies = [set(m.link_body_ids) for m in bubble.machines]
    geoms = [[g for g in range(model.ngeom) if int(model.geom_bodyid[g]) in b] for b in bodies]
    assert geoms[0] and geoms[1]
    for ga in geoms[0]:
        for gb in geoms[1]:
            assert (model.geom_contype[ga] & model.geom_conaffinity[gb]) or (model.geom_contype[gb] & model.geom_conaffinity[ga])


def test_two_moving_vehicles_collide_head_on_without_passing_through() -> None:
    """Two rovers driven at each other meet, stop each other, and never swap sides."""
    bubble = PhysicsBubble(
        "coll-head-on", "jezero",
        [
            {"id": "a", "pos": [-5.0, 0.0], "heading": 0.0, "control_mode": "manual_drive"},
            {"id": "b", "pos": [5.0, 0.0], "heading": 180.0, "control_mode": "manual_drive"},
        ],
        t_start_ms=T0,
    )
    _manual(bubble, "a", 0.0)
    _manual(bubble, "b", 0.0)
    _settle(bubble, 50)
    _manual(bubble, "a", 1.0)
    _manual(bubble, "b", 1.0)
    peak_closing = 0.0
    touched = False
    min_gap = float("inf")
    for _ in range(600):  # 12 s
        bubble.step_control_tick()
        xa, xb = _pos(bubble, 0)[0], _pos(bubble, 1)[0]
        assert xa < xb, f"rovers passed through each other: a={xa:.3f} b={xb:.3f}"
        min_gap = min(min_gap, xb - xa)
        peak_closing = max(peak_closing, _vx(bubble, 0) - _vx(bubble, 1))
        if bubble.machines[0].contact_flags & VEHICLE_BIT and bubble.machines[1].contact_flags & VEHICLE_BIT:
            touched = True
    assert peak_closing > 0.5, "they were really driving at each other"
    assert touched, "the bubble reported vehicle contact on both rovers"
    # Raised arms reach ~1.3 m ahead of each chassis centre: the centres stay that far apart twice over.
    assert min_gap > 2.5
    # Contact took the closing speed away: they are pressed together, not still closing at speed.
    assert abs(_vx(bubble, 0) - _vx(bubble, 1)) < 0.3 * peak_closing


def test_a_moving_vehicle_pushes_a_stopped_one_momentum_transfer() -> None:
    """A rover driven into a stopped rover in the same bubble shoves it forward."""
    bubble = PhysicsBubble(
        "coll-push", "jezero",
        [
            {"id": "a", "pos": [-4.0, 0.0], "heading": 0.0, "control_mode": "manual_drive"},
            {"id": "b", "pos": [2.0, 0.0], "heading": 0.0, "control_mode": "manual_drive"},
        ],
        t_start_ms=T0,
    )
    _manual(bubble, "a", 0.0)
    _manual(bubble, "b", 0.0)
    _settle(bubble, 50)
    xb0 = _pos(bubble, 1)[0]
    _manual(bubble, "a", 1.0)
    b_peak_vx = 0.0
    for _ in range(600):
        bubble.step_control_tick()
        assert _pos(bubble, 0)[0] < _pos(bubble, 1)[0]
        b_peak_vx = max(b_peak_vx, _vx(bubble, 1))
    assert b_peak_vx > 0.05, "the struck rover was given forward velocity"
    assert _pos(bubble, 1)[0] - xb0 > 0.25, "the struck rover was shoved forward"


def _drive_into_proxy(parked: list[dict] | None) -> tuple[PhysicsBubble, float, bool]:
    bubble = PhysicsBubble(
        "coll-parked", "jezero",
        [{"id": "a", "pos": [-6.0, 0.0], "heading": 0.0, "control_mode": "manual_drive"}],
        t_start_ms=T0,
        parked=parked,
    )
    _manual(bubble, "a", 0.0)
    _settle(bubble, 50)
    _manual(bubble, "a", 1.0)
    max_x = -1e9
    touched = False
    for _ in range(600):
        bubble.step_control_tick()
        max_x = max(max_x, _pos(bubble, 0)[0])
        touched = touched or bool(bubble.machines[0].contact_flags & VEHICLE_BIT)
    return bubble, max_x, touched


def test_a_moving_vehicle_collides_with_a_parked_vehicle_proxy() -> None:
    """A parked vehicle's static box stops a rover that would otherwise drive straight through it."""
    parked = [{"id": "parked-rover", "pos": [4.0, 0.0], "heading": 90.0, "size": [2.0, 1.4, 3.0]}]
    bubble, max_x, touched = _drive_into_proxy(parked)
    assert bubble.parked_ids == ["parked-rover"]
    assert touched, "the rover reported touching the parked vehicle"
    # Heading 90 turns the 2 x 3 m footprint: its near face is at x = 4 - 1.5 = 2.5. The rover's arm
    # reaches ~2.3 m ahead, so its centre stays short of the face minus that reach (plus slack).
    assert max_x < 2.5 - 1.0, f"rover centre reached x={max_x:.2f} into the parked vehicle"
    assert abs(_vx(bubble, 0)) < 0.2, "the rover is stopped against it, not still moving"
    # Not a ground contact: the parked box never counts as belly on the ground.
    assert not bubble.machines[0].chassis_ground_contact

    _, free_x, _ = _drive_into_proxy(None)
    assert free_x > 6.0, "without the proxy the same drive goes past where the parked vehicle stands"


def test_parked_proxies_are_static_bodies_and_change_nothing_when_absent() -> None:
    terrain = build_terrain_patch(size_m=64.0, grid=65)
    plain = build_bubble_model([{"id": "a", "pos": [0.0, 0.0]}], terrain)
    again = build_bubble_model([{"id": "a", "pos": [0.0, 0.0]}], terrain, parked=[])
    assert plain.model_hash == again.model_hash
    assert "parked_" not in plain.xml
    withp = build_bubble_model(
        [{"id": "a", "pos": [0.0, 0.0]}], terrain,
        parked=[{"id": "p", "pos": [5.0, 5.0], "heading": 30.0, "size": [3.0, 1.5, 2.0]}],
    )
    assert withp.parked_ids == ["p"]
    assert withp.model.nq == plain.model.nq, "a proxy adds no degrees of freedom"
    bid = mujoco.mj_name2id(withp.model, mujoco.mjtObj.mjOBJ_BODY, "parked_0")
    assert bid > 0 and int(withp.model.body_weldid[bid]) == 0, "welded to the world"
    # The box stands on the ground: its bottom is at or below the surface under its centre.
    gid = mujoco.mj_name2id(withp.model, mujoco.mjtObj.mjOBJ_GEOM, "parked_0_box")
    zc = float(withp.data.geom_xpos[gid][2])
    hz = float(withp.model.geom_size[gid][2])
    ground = terrain.sample_surface_zup(5.0, -5.0)
    assert zc - hz <= ground + 1e-6 and zc + hz >= ground + 1.4


def test_normalize_parked_drops_malformed_and_caps() -> None:
    good = {"id": "g", "pos": [1.0, 2.0], "heading": 0, "size": [1.0, 1.0, 1.0]}
    bad = [None, {}, {"pos": [1.0]}, {"pos": [1.0, 2.0], "size": [1.0, 1.0]},
           {"pos": [float("nan"), 0.0], "size": [1, 1, 1]}, {"pos": [0, 0], "size": ["x", 1, 1]}]
    out = normalize_parked([*bad, good])
    assert [p["id"] for p in out] == ["g"]
    huge = normalize_parked([{"pos": [0, 0], "size": [500, 500, 500]}])
    assert max(huge[0]["half"]) <= 12.0
    many = normalize_parked([dict(good, id=str(i)) for i in range(100)])
    assert len(many) == 32


def test_replay_of_a_bubble_with_parked_proxies_is_bit_identical() -> None:
    """A window in which the rover hits the proxy replays exactly, and only with the proxy."""
    import copy

    from replay import verify_replay_envelope

    bubble = PhysicsBubble(
        "coll-replay", "jezero",
        [{"id": "a", "pos": [-4.0, 0.0], "heading": 0.0, "control_mode": "manual_drive"}],
        t_start_ms=T0,
        parked=[{"id": "p", "pos": [0.0, 0.0], "heading": 0.0, "size": [2.0, 1.4, 3.0]}],
    )
    _manual(bubble, "a", 0.0)
    _settle(bubble, 50)
    bubble.emit_checkpoint()  # the window under test starts here, the rover at rest
    _manual(bubble, "a", 1.0)
    touched = False
    for _ in range(200):
        bubble.step_control_tick()
        touched = touched or bool(bubble.machines[0].contact_flags & VEHICLE_BIT)
    assert touched, "the window includes contact with the proxy"
    _, envelope = bubble.emit_checkpoint()
    assert envelope["bubble_config"]["parked"][0]["id"] == "p"
    result = verify_replay_envelope(envelope)
    assert result.ok, result.reason
    without = copy.deepcopy(envelope)
    del without["bubble_config"]["parked"]
    assert not verify_replay_envelope(without).ok, "the proxy is part of what is replayed"
