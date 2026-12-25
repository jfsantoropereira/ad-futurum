"""V3.5 Stage 1 worker terrain: 0.25 m site patches, stone colliders and smooth SDF meshes.

Run with the other worker tests:
    python -m unittest discover -s physics-worker -p 'test_*.py' -v

Every scene here is built the way server/physics-bridge.js sends a site patch: heights in
Z-up row order, rocks and SDF meshes in ADF Y-up site metres, masked 4 m columns.
"""

from __future__ import annotations

import math
import os
import sys
import unittest

import mujoco
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bubble import PhysicsBubble
from mjcf_builder import (
    SDF_FLOOR_MARGIN_M,
    SDF_MAX_PIECES,
    build_bubble_model,
    _mesh_world_zup,
    build_terrain_patch,
    sdf_mesh_convex_pieces,
)
from replay import verify_replay_envelope

STEP = 0.25
W = 4.0  # chunk_world_m


def site_heights(fn, size_m: float = 32.0, grid: int = 129, cx: float = 0.0, cz: float = 0.0) -> list[list[float]]:
    """Heights rows in Z-up row order (row 0 = most -Z_zup = most +Z ADF), as the bridge sends them."""
    half = 0.5 * size_m
    step = size_m / (grid - 1)
    xs = [cx - half + i * step for i in range(grid)]
    return [[float(fn(x, cz + half - r * step)) for x in xs] for r in range(grid)]


def _oriented(a, b, c, air) -> tuple:
    """Order a triangle so it is counter-clockwise seen from the air side (normal toward `air`)."""
    n = np.cross(np.subtract(b, a), np.subtract(c, a))
    return (a, b, c) if float(np.dot(n, air)) > 0.0 else (a, c, b)


def meshes_from_triangles(tris: list[tuple], y0: float = -4.0) -> tuple[list[dict], list[list[int]]]:
    """Bucket world ADF triangles into per-column chunk meshes (indexed, shared vertices)."""
    cols: dict[tuple[int, int], dict] = {}
    for tri in tris:
        cxm = sum(p[0] for p in tri) / 3.0
        czm = sum(p[2] for p in tri) / 3.0
        col = (int(math.floor(cxm / W)), int(math.floor(czm / W)))
        ent = cols.setdefault(col, {"index": {}, "vertices": [], "faces": []})
        origin = (col[0] * W, y0, col[1] * W)
        for p in tri:
            key = (round(p[0], 6), round(p[1], 6), round(p[2], 6))
            if key not in ent["index"]:
                ent["index"][key] = len(ent["vertices"]) // 3
                ent["vertices"].extend([p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]])
            ent["faces"].append(ent["index"][key])
    meshes = []
    for col in sorted(cols):
        ent = cols[col]
        meshes.append(
            {
                "key": f"{col[0]},{int(y0 // W)},{col[1]}",
                "origin": [col[0] * W, y0, col[1] * W],
                "vertices": ent["vertices"],
                "faces": ent["faces"],
                "material_hint": "regolith",
            }
        )
    return meshes, [list(c) for c in sorted(cols)]


def surface_nets_tris(fn, cols: list[tuple[int, int]]) -> list[tuple]:
    """Triangles of a height surface y = fn(x, z) the way Surface Nets places them on the 0.25 m
    lattice: one vertex per cell (at the cell centre in x, z), one quad between four cells, each
    column padded by one cell so neighbouring columns stitch."""
    tris = []
    for cx, cz in cols:
        # Cell-centre vertices -1..15 along each axis: 16 x 16 quads per column.
        for k in range(-1, 15):
            for i in range(-1, 15):
                x0 = cx * W + (i + 0.5) * STEP
                z0 = cz * W + (k + 0.5) * STEP
                x1, z1 = x0 + STEP, z0 + STEP
                a = (x0, fn(x0, z0), z0)
                b = (x1, fn(x1, z0), z0)
                c = (x1, fn(x1, z1), z1)
                d = (x0, fn(x0, z1), z1)
                tris.append(_oriented(a, b, c, (0.0, 1.0, 0.0)))
                tris.append(_oriented(a, c, d, (0.0, 1.0, 0.0)))
    return tris


def rect_tris(p0, e1, e2, air, n1: int, n2: int) -> list[tuple]:
    """A rectangle p0 + s e1 + t e2 cut into n1 x n2 quads (0.25 m like the mesher), air side `air`."""
    out = []
    p0, e1, e2 = np.asarray(p0, float), np.asarray(e1, float), np.asarray(e2, float)
    for j in range(n2):
        for i in range(n1):
            a = tuple(p0 + e1 * (i / n1) + e2 * (j / n2))
            b = tuple(p0 + e1 * ((i + 1) / n1) + e2 * (j / n2))
            c = tuple(p0 + e1 * ((i + 1) / n1) + e2 * ((j + 1) / n2))
            d = tuple(p0 + e1 * (i / n1) + e2 * ((j + 1) / n2))
            out.append(_oriented(a, b, c, air))
            out.append(_oriented(a, c, d, air))
    return out


def _cells(length: float) -> int:
    return max(1, int(round(abs(length) / STEP)))


# --- Scenes -----------------------------------------------------------------------------------

BOWL_R = 4.0
BOWL_D = 0.8


def bowl_height(x: float, z: float) -> float:
    """A smooth (C1) pit 0.8 m deep and 8 m across, centred on the origin."""
    s = (x * x + z * z) / (BOWL_R * BOWL_R)
    return -BOWL_D * (1.0 - s) ** 2 if s < 1.0 else 0.0


def bowl_cfg() -> dict:
    cols = [(cx, cz) for cx in (-2, -1, 0, 1) for cz in (-2, -1, 0, 1)]
    meshes, _ = meshes_from_triangles(surface_nets_tris(bowl_height, cols))
    return {
        "kind": "site",
        "size_m": 32.0,
        "grid": 129,
        "step_m": STEP,
        "heights": site_heights(bowl_height),
        "voxels": [],
        "voxel_boxes": [],
        "rocks": [],
        "sdf_meshes": meshes,
        "sdf_masked_columns": [list(c) for c in cols],
        "chunk_world_m": W,
    }


HILL_X = 3.0
HILL_Y = 3.0
TUN_Z = 1.5
TUN_Y = 1.8


def hill_height(x: float, z: float) -> float:
    """The top surface (what the heightfield alone would say): a 3 m mesa across the path."""
    return HILL_Y if abs(x) <= HILL_X and abs(z) <= 8.0 else 0.0


def tunnel_cfg(with_sdf: bool = True) -> dict:
    tris: list[tuple] = []
    up, down = (0, 1, 0), (0, -1, 0)
    # Ground in front of and behind the mesa (inside the masked columns).
    for xa in (-4.0, HILL_X):
        tris += rect_tris((xa, 0, -8), (1.0, 0, 0), (0, 0, 16), up, _cells(1.0), _cells(16))
    # Mesa top.
    tris += rect_tris((-HILL_X, HILL_Y, -8), (2 * HILL_X, 0, 0), (0, 0, 16), up, _cells(2 * HILL_X), _cells(16))
    # Cliff faces with the tunnel mouth cut out.
    for xf, air in ((-HILL_X, (-1, 0, 0)), (HILL_X, (1, 0, 0))):
        tris += rect_tris((xf, 0, -8), (0, 0, 8 - TUN_Z), (0, HILL_Y, 0), air, _cells(8 - TUN_Z), _cells(HILL_Y))
        tris += rect_tris((xf, 0, TUN_Z), (0, 0, 8 - TUN_Z), (0, HILL_Y, 0), air, _cells(8 - TUN_Z), _cells(HILL_Y))
        tris += rect_tris((xf, TUN_Y, -TUN_Z), (0, 0, 2 * TUN_Z), (0, HILL_Y - TUN_Y, 0), air, _cells(2 * TUN_Z), _cells(HILL_Y - TUN_Y))
    # Tunnel floor, roof and walls.
    tris += rect_tris((-HILL_X, 0, -TUN_Z), (2 * HILL_X, 0, 0), (0, 0, 2 * TUN_Z), up, _cells(2 * HILL_X), _cells(2 * TUN_Z))
    tris += rect_tris((-HILL_X, TUN_Y, -TUN_Z), (2 * HILL_X, 0, 0), (0, 0, 2 * TUN_Z), down, _cells(2 * HILL_X), _cells(2 * TUN_Z))
    tris += rect_tris((-HILL_X, 0, -TUN_Z), (2 * HILL_X, 0, 0), (0, TUN_Y, 0), (0, 0, 1), _cells(2 * HILL_X), _cells(TUN_Y))
    tris += rect_tris((-HILL_X, 0, TUN_Z), (2 * HILL_X, 0, 0), (0, TUN_Y, 0), (0, 0, -1), _cells(2 * HILL_X), _cells(TUN_Y))
    meshes, cols = meshes_from_triangles(tris)
    cfg = {
        "kind": "site",
        "size_m": 32.0,
        "grid": 129,
        "step_m": STEP,
        "heights": site_heights(hill_height),
        "voxels": [],
        "voxel_boxes": [],
        "rocks": [],
        "sdf_meshes": meshes if with_sdf else [],
        "sdf_masked_columns": cols if with_sdf else [],
        "chunk_world_m": W,
    }
    return cfg


def flat_cfg(rocks: list[dict] | None = None, grid: int = 129, size_m: float = 32.0) -> dict:
    return {
        "kind": "site",
        "size_m": size_m,
        "grid": grid,
        "step_m": size_m / (grid - 1),
        "heights": site_heights(lambda x, z: 0.0, size_m=size_m, grid=grid),
        "voxels": [],
        "voxel_boxes": [],
        "rocks": rocks or [],
        "sdf_meshes": [],
        "sdf_masked_columns": [],
        "chunk_world_m": W,
    }


def rover_bubble(cfg: dict, pos_xz: tuple[float, float], name: str = "b") -> PhysicsBubble:
    return PhysicsBubble(
        bubble_id=name,
        site="proving",
        machines_cfg=[{"id": "r", "pos": [pos_xz[0], pos_xz[1]], "control_mode": "manual_drive", "battery_mJ": 5e10}],
        terrain_cfg=cfg,
        t_start_ms=1796585000000,
    )


def chassis(b: PhysicsBubble) -> np.ndarray:
    return b.data.xpos[b.machines[0].root_body_id].copy()


def settle(b: PhysicsBubble, ticks: int = 60) -> None:
    b.set_manual_command("r", {"throttle": 0.0, "brake": 1})
    for _ in range(ticks):
        b.step_control_tick()


def _rx(a):
    c, s = math.cos(a), math.sin(a)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])


def _ry(a):
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def _rz(a):
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


# --- Distance from compiled piece hulls to the drawn mesh ------------------------------------


def _closest_on_tris(p: np.ndarray, A: np.ndarray, B: np.ndarray, C: np.ndarray) -> np.ndarray:
    """Closest point to p on each triangle (Ericson, vectorised over triangles)."""
    ab, ac, ap = B - A, C - A, p - A
    d1, d2 = (ab * ap).sum(1), (ac * ap).sum(1)
    bp = p - B
    d3, d4 = (ab * bp).sum(1), (ac * bp).sum(1)
    cp = p - C
    d5, d6 = (ab * cp).sum(1), (ac * cp).sum(1)
    va, vb, vc = d3 * d6 - d5 * d4, d5 * d2 - d1 * d6, d1 * d4 - d3 * d2
    den = va + vb + vc
    den = np.where(np.abs(den) < 1e-18, 1e-18, den)
    res = A + ab * (vb / den)[:, None] + ac * (vc / den)[:, None]
    safe = lambda x: np.where(x == 0, 1e-18, x)  # noqa: E731
    m = (vc <= 0) & (d1 >= 0) & (d3 <= 0)
    res[m] = (A + ab * (d1 / safe(d1 - d3))[:, None])[m]
    m = (vb <= 0) & (d2 >= 0) & (d6 <= 0)
    res[m] = (A + ac * (d2 / safe(d2 - d6))[:, None])[m]
    m = (va <= 0) & ((d4 - d3) >= 0) & ((d5 - d6) >= 0)
    res[m] = (B + (C - B) * ((d4 - d3) / safe((d4 - d3) + (d5 - d6)))[:, None])[m]
    m = (d1 <= 0) & (d2 <= 0)
    res[m] = A[m]
    m = (d3 >= 0) & (d4 <= d3)
    res[m] = B[m]
    m = (d6 >= 0) & (d5 <= d6)
    res[m] = C[m]
    return res


def max_hull_intrusion(model, data, tris_zup: np.ndarray) -> float:
    """How far (m) any compiled SDF piece hull reaches into the air side of the drawn mesh.

    Samples every hull vertex, face centre and edge midpoint of every `sdf_*` mesh geom and
    takes its signed distance to the mesh (positive on the air side of the nearest triangle).
    """
    A, B, C = tris_zup[:, 0], tris_zup[:, 1], tris_zup[:, 2]
    N = np.cross(B - A, C - A)
    N /= np.linalg.norm(N, axis=1)[:, None]
    worst = -1.0
    for g in range(model.ngeom):
        if not (mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, g) or "").startswith("sdf_"):
            continue
        mid = model.geom_dataid[g]
        va, vn = model.mesh_vertadr[mid], model.mesh_vertnum[mid]
        fa, fn = model.mesh_faceadr[mid], model.mesh_facenum[mid]
        V = model.mesh_vert[va : va + vn].astype(np.float64) @ data.geom_xmat[g].reshape(3, 3).T + data.geom_xpos[g]
        F = model.mesh_face[fa : fa + fn]
        pts = np.concatenate([V, V[F].mean(1)] + [0.5 * (V[F[:, a]] + V[F[:, b]]) for a, b in ((0, 1), (1, 2), (2, 0))])
        for p in pts:
            q = _closest_on_tris(p, A, B, C)
            d = np.linalg.norm(p - q, axis=1)
            k = int(np.argmin(d))
            close = d <= d[k] + 1e-6
            side = float(np.dot(p - q[k], N[close].mean(0)))
            worst = max(worst, d[k] if side > 0 else -d[k])
    return worst


def wall_cfg(kind: str) -> dict:
    """One masked column (0, 0) holding a wall: 'cliff' (vertical, flat top), 'ridge' (vertical
    face whose top falls away behind at 30 deg: a 60 deg knife edge) or 'incline' (60 deg wall)."""
    up = (0, 1, 0)
    tris: list[tuple] = []
    if kind == "cliff":
        tris += rect_tris((0, 0, 0.25), (2, 0, 0), (0, 0, 3.5), up, 8, 14)
        tris += rect_tris((2, 0, 0.25), (0, 1, 0), (0, 0, 3.5), (-1, 0, 0), 4, 14)
        tris += rect_tris((2, 1, 0.25), (2, 0, 0), (0, 0, 3.5), up, 8, 14)
        top = lambda x, z: 1.0 if x >= 2.0 else 0.0  # noqa: E731
    elif kind == "ridge":
        run = 1.0 / math.tan(math.radians(30.0))
        tris += rect_tris((0, 0, 0.25), (2, 0, 0), (0, 0, 3.5), up, 8, 14)
        tris += rect_tris((2, 0, 0.25), (0, 1, 0), (0, 0, 3.5), (-1, 0, 0), 4, 14)
        tris += rect_tris((2, 1, 0.25), (run, -1, 0), (0, 0, 3.5), (0.5, 0.866, 0), 8, 14)
        tris += rect_tris((2 + run, 0, 0.25), (4 - 2 - run, 0, 0), (0, 0, 3.5), up, 1, 14)
        top = lambda x, z: 0.0 if x < 2.0 or x > 2 + run else 1.0 - (x - 2.0) / run  # noqa: E731
    else:
        run = 1.0 / math.tan(math.radians(60.0))
        tris += rect_tris((0, 0, 0.25), (1.5, 0, 0), (0, 0, 3.5), up, 6, 14)
        tris += rect_tris((1.5, 0, 0.25), (run, 1, 0), (0, 0, 3.5), (-0.866, 0.5, 0), 5, 14)
        tris += rect_tris((1.5 + run, 1, 0.25), (4 - 1.5 - run, 0, 0), (0, 0, 3.5), up, 8, 14)
        top = lambda x, z: 0.0 if x < 1.5 else min(1.0, (x - 1.5) / run)  # noqa: E731
    meshes, cols = meshes_from_triangles(tris)
    return dict(flat_cfg(), heights=site_heights(top), sdf_meshes=meshes, sdf_masked_columns=cols)


def rough_height(x: float, z: float) -> float:
    return 0.35 * math.sin(1.3 * x) * math.cos(1.1 * z) + 0.2 * math.sin(0.7 * x + 0.4 * z)


def scripted_dig(cfg: dict, dx: float, z_tip: float, passes: int) -> tuple[float, int, PhysicsBubble]:
    """Drive the excavation check along a fixed scoop path (no dynamics): bookkeeping only."""
    b = PhysicsBubble(
        bubble_id="kin", site="proving",
        machines_cfg=[{"id": "r", "pos": [-6.0, 4.0], "control_mode": "brake_hold", "battery_mJ": 5e10}],
        terrain_cfg=cfg, t_start_ms=0,
    )
    m = b.machines[0]
    off = np.array([0.36, 0.0, -0.12])
    for _ in range(passes):
        for x in np.arange(-1.0, 3.0, dx):
            b.data.xmat[m.scoop_body_id] = np.eye(3).ravel()
            b.data.xpos[m.scoop_body_id] = np.array([x, 0.0, z_tip]) - off
            b.sim_time_ms += 250.0
            b._check_voxel_excavation(m, True)
    return m.payload_soil_kg, len(b._pending_voxel_edits), b


def flat_meshed_cfg() -> dict:
    cols = [(cx, cz) for cx in range(-2, 4) for cz in (-2, -1, 0, 1)]
    meshes, _ = meshes_from_triangles(surface_nets_tris(lambda x, z: 0.0, cols))
    return dict(flat_cfg(), sdf_meshes=meshes, sdf_masked_columns=[list(c) for c in cols])


_C = np.array([[1.0, 0, 0], [0, 0, -1.0], [0, 1.0, 0]])  # ADF Y-up -> Z-up


class TestSiteTerrainSdf(unittest.TestCase):
    # ---------------------------------------------------------------- build, grids, hashes

    def test_grids_129_257_and_legacy_33_build(self) -> None:
        """0.25 m site grids (129 for 32 m, 257 for 64 m) and an older 33 grid all compile."""
        for grid, size in ((129, 32.0), (257, 64.0), (33, 32.0)):
            with self.subTest(grid=grid):
                b = rover_bubble(flat_cfg(grid=grid, size_m=size), (0.0, 0.0), name=f"g{grid}")
                self.assertEqual((int(b.model.hfield_nrow[0]), int(b.model.hfield_ncol[0])), (grid, grid))
                self.assertAlmostEqual(float(b.model.hfield_size[0, 0]), size / 2, places=6)
                step = 2 * float(b.model.hfield_size[0, 0]) / (grid - 1)
                if grid != 33:
                    self.assertAlmostEqual(step, 0.25, places=9)
                settle(b, 25)
                self.assertGreater(float(chassis(b)[2]), 0.3)

    def test_hashes_deterministic_and_sensitive(self) -> None:
        """Same cfg -> same terrain_patch_hash and model_hash; any rock or mesh change -> new hashes."""
        rock = {"pos": [3.0, 0.1, -0.7], "radii": [0.2, 0.15, 0.18], "rot_rad": 0.4, "tilt_rad": 0.1, "kind": 1, "material": "rock"}
        cfg = tunnel_cfg()
        cfg["rocks"] = [rock]
        a = rover_bubble(cfg, (-10.0, 0.0), name="h1")
        b = rover_bubble(tunnel_cfg() | {"rocks": [dict(rock)]}, (-10.0, 0.0), name="h2")
        self.assertEqual(a.terrain_patch_hash, b.terrain_patch_hash)
        self.assertEqual(a.model_hash, b.model_hash)

        c = rover_bubble(tunnel_cfg() | {"rocks": [dict(rock, radii=[0.21, 0.15, 0.18])]}, (-10.0, 0.0), name="h3")
        self.assertNotEqual(a.terrain_patch_hash, c.terrain_patch_hash)
        self.assertNotEqual(a.model_hash, c.model_hash)

        moved = tunnel_cfg() | {"rocks": [dict(rock)]}
        moved["sdf_meshes"] = [dict(m) for m in moved["sdf_meshes"]]
        moved["sdf_meshes"][0] = dict(moved["sdf_meshes"][0], vertices=list(moved["sdf_meshes"][0]["vertices"]))
        moved["sdf_meshes"][0]["vertices"][1] += 0.01
        d = rover_bubble(moved, (-10.0, 0.0), name="h4")
        self.assertNotEqual(a.terrain_patch_hash, d.terrain_patch_hash)

        # A cfg without the new keys keeps the hash a plain heightfield patch always had.
        plain = build_terrain_patch((0.0, 0.0), size_m=32.0, heights=flat_cfg()["heights"])
        with_empty = build_terrain_patch((0.0, 0.0), size_m=32.0, heights=flat_cfg()["heights"], rocks=[], sdf_meshes=[], sdf_masked_columns=[])
        self.assertEqual(plain.compute_hash(), with_empty.compute_hash())

    def test_masked_columns_push_heightfield_under_mesh_floor(self) -> None:
        """Samples inside masked columns go below the column's lowest mesh vertex - 0.5 m; borders with unmasked ground stay."""
        cfg = tunnel_cfg()
        t = build_terrain_patch(
            (0.0, 0.0), size_m=32.0, heights=cfg["heights"], sdf_meshes=cfg["sdf_meshes"],
            sdf_masked_columns=cfg["sdf_masked_columns"], chunk_world_m=W,
        )
        self.assertEqual(len(t.sdf_owned_columns), len(cfg["sdf_masked_columns"]))
        xs, zs = t.sample_coords_adf()
        floor = min(m["vertices"][1::3][i] + m["origin"][1] for m in cfg["sdf_meshes"] for i in range(len(m["vertices"]) // 3))
        # Pushed down: samples at least two in from unmeshed ground (the first one in stays up so
        # the heightfield overlaps the mesh edge, which ends half a cell short of the border).
        inside = np.outer((zs > -8.0 + STEP + 1e-6) & (zs < 8.0 - STEP - 1e-6), (xs > -4.0 + STEP + 1e-6) & (xs < 4.0 - STEP - 1e-6))
        self.assertTrue(np.array_equal(inside, t.sdf_mask))
        self.assertTrue(np.all(t.heights_m[inside] <= floor - SDF_FLOOR_MARGIN_M + 1e-9))
        self.assertTrue(np.array_equal(t.heights_m[~inside], np.asarray(cfg["heights"])[~inside]))
        # The normalised hfield still spans every sample, pushed-down ones included.
        back = t.z_min + t.normalized_hfield_data().reshape(t.nrow, t.ncol).astype(np.float64) * t.z_span
        self.assertLess(float(np.max(np.abs(back - t.heights_m))), 1e-5)
        # Pieces are cut and stay within budget.
        self.assertGreater(len(t.sdf_pieces), 0)
        self.assertLessEqual(len(t.sdf_pieces), SDF_MAX_PIECES)

    def test_merge_flat_and_keep_concave(self) -> None:
        """A flat 512-triangle chunk merges to a handful of pieces; a concave trough is not filled."""
        tris = surface_nets_tris(lambda x, z: 0.0, [(0, 0)])
        meshes, _ = meshes_from_triangles(tris)
        m = meshes[0]
        v = np.asarray(m["vertices"]).reshape(-1, 3) + np.asarray(m["origin"])
        vz = np.stack([v[:, 0], -v[:, 2], v[:, 1]], axis=1)
        pieces = sdf_mesh_convex_pieces(vz, np.asarray(m["faces"]).reshape(-1, 3))
        self.assertEqual(len(tris), 512)
        self.assertLess(len(pieces), len(tris) // 8)
        for p in pieces:
            self.assertLess(float(np.max(np.abs(p[: len(p) // 2, 2]))), 1e-9)  # tops on the surface
        # V-trough: no piece may reach above the surface it was cut from.
        trough = surface_nets_tris(lambda x, z: 0.5 * abs(x - 2.0), [(0, 0)])
        tm, _ = meshes_from_triangles(trough)
        v = np.asarray(tm[0]["vertices"]).reshape(-1, 3) + np.asarray(tm[0]["origin"])
        vz = np.stack([v[:, 0], -v[:, 2], v[:, 1]], axis=1)
        for p in sdf_mesh_convex_pieces(vz, np.asarray(tm[0]["faces"]).reshape(-1, 3)):
            top = p[: len(p) // 2]
            self.assertTrue(np.all(np.abs(top[:, 2] - 0.5 * np.abs(top[:, 0] - 2.0)) < 0.021))

    # ---------------------------------------------------------------- (a) rocks

    def test_rock_orientation_matches_rocks_js(self) -> None:
        """Stone geoms: ellipsoid / box (kind 2), half extents and THREE.Euler(tilt, rot, tilt/2) XYZ orientation."""
        rocks = [
            {"pos": [2.0, 0.1, 1.0], "radii": [0.3, 0.12, 0.2], "rot_rad": 0.7, "tilt_rad": 0.2, "kind": 1, "material": "rock"},
            {"pos": [-2.0, 0.2, -1.0], "radii": [0.6, 0.25, 0.4], "rot_rad": -1.1, "tilt_rad": 0.15, "kind": 2, "material": "ice",
             "euler_xyz": [0.15, -1.1, 0.075]},
        ]
        b = rover_bubble(flat_cfg(rocks), (8.0, 8.0), name="rot")
        for i, r in enumerate(rocks):
            gid = mujoco.mj_name2id(b.model, mujoco.mjtObj.mjOBJ_GEOM, f"rock_{i}")
            self.assertGreaterEqual(gid, 0)
            want_type = mujoco.mjtGeom.mjGEOM_BOX if r["kind"] == 2 else mujoco.mjtGeom.mjGEOM_ELLIPSOID
            self.assertEqual(int(b.model.geom_type[gid]), int(want_type))
            self.assertEqual(int(b.model.geom_group[gid]), 1)
            rx, ry, rz = r["radii"]
            np.testing.assert_allclose(b.model.geom_size[gid], [rx, rz, ry], atol=1e-5)
            tilt, rot = r["tilt_rad"], r["rot_rad"]
            R_adf = _rx(tilt) @ _ry(rot) @ _rz(0.5 * tilt)
            R_zup = _C @ R_adf @ _C.T
            np.testing.assert_allclose(b.data.geom_xmat[gid].reshape(3, 3), R_zup, atol=1e-5)
            np.testing.assert_allclose(b.data.geom_xpos[gid], [r["pos"][0], -r["pos"][2], r["pos"][1]], atol=1e-6)
        ice = mujoco.mj_name2id(b.model, mujoco.mjtObj.mjOBJ_GEOM, "rock_1")
        self.assertLess(float(b.model.geom_friction[ice][0]), 0.5)

    def _drive_over(self, rocks: list[dict]) -> tuple[float, float, float]:
        b = rover_bubble(flat_cfg(rocks), (-3.0, 0.0), name="rock-drive")
        settle(b, 40)
        wfl = b.machines[0].link_body_ids[1]  # wheel_fl: Z-up +Y side = ADF -Z
        z0 = float(b.data.xpos[wfl][2])
        b.set_manual_command("r", {"throttle": 0.3})
        rise = 0.0
        for _ in range(450):
            b.step_control_tick()
            rise = max(rise, float(b.data.xpos[wfl][2]) - z0)
        return rise, float(chassis(b)[0]), float(b.data.xpos[wfl][1])

    def test_rover_lifted_by_20cm_rock_and_passes_clear_ground(self) -> None:
        """(a) A 0.2 m stone under the left wheel track lifts that wheel; with no stone the wheel stays on the ground."""
        wfl_y_adf_z = -0.70
        rock = {"pos": [2.0, 0.08, wfl_y_adf_z], "radii": [0.2, 0.2, 0.2], "rot_rad": 0.3, "tilt_rad": 0.1, "kind": 1, "material": "rock"}
        small = {"pos": [6.0, 0.0, 6.0], "radii": [0.1, 0.07, 0.09], "rot_rad": 0.0, "tilt_rad": 0.0, "kind": 0, "material": "rock"}
        rise, x_end, _ = self._drive_over([rock, small])
        self.assertGreater(rise, 0.15, f"wheel only rose {rise:.3f} m over a 0.2 m stone")
        self.assertGreater(x_end, 2.5, "the rover should climb over and carry on")
        rise_clear, x_clear, _ = self._drive_over([small])
        self.assertLess(rise_clear, 0.02, f"wheel rose {rise_clear:.3f} m on clear ground")
        self.assertGreater(x_clear, 2.5)

    # ---------------------------------------------------------------- (b) smooth pit

    def test_ball_settles_on_smooth_pit_floor(self) -> None:
        """(b) A ball rolled into a 0.25 m Surface-Nets pit (heightfield pushed under it) settles on the floor, not a hull."""
        cfg = bowl_cfg()
        t = build_terrain_patch(
            (0.0, 0.0), size_m=32.0, heights=cfg["heights"], sdf_meshes=cfg["sdf_meshes"],
            sdf_masked_columns=cfg["sdf_masked_columns"], chunk_world_m=W,
        )
        bundle = build_bubble_model([], t)
        # Damped free joint so the ball comes to rest instead of rolling to and fro for minutes.
        ball = (
            '<body name="ball" pos="-3.2 0.3 0.45"><joint type="free" damping="4"/>'
            '<geom type="sphere" size="0.3" mass="20" friction="0.9 0.02 0.01"/></body>'
        )
        model = mujoco.MjModel.from_xml_string(bundle.xml.replace("</worldbody>", ball + "\n  </worldbody>"))
        model.hfield_data[:] = t.normalized_hfield_data()
        data = mujoco.MjData(model)
        zs = []
        for i in range(7500):
            mujoco.mj_step(model, data)
            if i % 5 == 0:
                zs.append(float(data.qpos[2]))
            if i > 300:
                # Rolling down the side the ball rides the true surface: its lowest point is never
                # more than 2.5 cm off the analytic pit (a hull over the pit would hold it ~0.8 m up).
                bx, by, bz = (float(v) for v in data.qpos[:3])
                self.assertLess(abs(bz - 0.3 - bowl_height(bx, -by)), 0.025, f"step {i}: ball off the surface")
        x, y, z = (float(v) for v in data.qpos[:3])
        floor = bowl_height(x, -y)
        self.assertLess(abs(np.hypot(x, y)), 1.5, "ball should roll into the pit")
        self.assertAlmostEqual(z - 0.3, floor, delta=0.03)
        self.assertLess(float(np.linalg.norm(data.qvel[:3])), 0.05)
        self.assertLess(float(np.max(np.abs(np.diff(zs)))), 0.03)

    def test_rover_drives_into_smooth_pit_without_stair_steps(self) -> None:
        """(b) Driving down the pit side the chassis height falls smoothly (no jump > 3 cm per tick) and rests on the floor."""
        b = rover_bubble(bowl_cfg(), (-7.0, 0.0), name="pit")
        self.assertGreater(len(b.terrain.sdf_pieces), 0)
        settle(b, 60)
        rest = float(chassis(b)[2])  # on flat ground (height 0) outside the pit
        b.set_manual_command("r", {"throttle": 0.3})
        xs, zs = [], []
        for _ in range(900):
            b.step_control_tick()
            p = chassis(b)
            xs.append(float(p[0]))
            zs.append(float(p[2]))
            if p[0] >= 0.0:
                break
        self.assertGreaterEqual(xs[-1], 0.0, "rover should reach the pit centre")
        zs_a = np.asarray(zs)
        self.assertLess(float(np.max(np.abs(np.diff(zs_a)))), 0.03)
        # Descent: from the front wheels entering the pit until the rover is centred, height only goes down.
        xa = np.asarray(xs)
        seg = zs_a[(xa > -BOWL_R + 0.9) & (xa < -0.3)]
        self.assertGreater(len(seg), 50)
        self.assertLess(float(np.max(np.diff(seg))), 0.005, "height should fall monotonically along the slope")
        settle(b, 100)
        p = chassis(b)
        wheels = [(p[0] + dx, p[1] + dy) for dx in (-0.72, 0.72) for dy in (-0.70, 0.70)]
        expect = rest + float(np.mean([bowl_height(x, -y) for x, y in wheels]))
        self.assertAlmostEqual(float(p[2]), expect, delta=0.04)
        self.assertLess(float(p[2]), rest - 0.6, "the rover must be down in the pit, not on a hull over it")

    # ---------------------------------------------------------------- (c) tunnel

    def test_rover_drives_through_tunnel_under_high_heightfield(self) -> None:
        """(c) Where the heightfield says 3 m mesa but the SDF mesh has a tunnel, the rover drives through at floor height."""
        b = rover_bubble(tunnel_cfg(), (-10.0, 0.0), name="tunnel")
        settle(b, 40)
        rest = float(chassis(b)[2])
        b.set_manual_command("r", {"throttle": 0.3})
        zmax = -1e9
        inside = []
        for _ in range(1300):
            b.step_control_tick()
            p = chassis(b)
            zmax = max(zmax, float(p[2]))
            if -HILL_X < p[0] < HILL_X:
                inside.append(float(p[2]))
            if p[0] > 7.0:
                break
        self.assertGreater(float(chassis(b)[0]), 7.0, "rover should come out the far side")
        self.assertGreater(len(inside), 100)
        self.assertLess(zmax, rest + 0.05)
        self.assertLess(float(np.max(np.abs(np.asarray(inside) - rest))), 0.05)
        self.assertEqual(b.machines[0].status, "ok")

        # Without the meshes the same heightfield is a wall.
        wall = rover_bubble(tunnel_cfg(with_sdf=False), (-10.0, 0.0), name="wall")
        settle(wall, 40)
        wall.set_manual_command("r", {"throttle": 0.3})
        for _ in range(700):
            wall.step_control_tick()
        self.assertLess(float(chassis(wall)[0]), -HILL_X)

    # ---------------------------------------------------------------- live edits & snapshots

    def test_live_edits_keep_masked_cells_down_and_snapshot_round_trip(self) -> None:
        """Place/carve inside a masked column never raise its cells; hibernate/restore keeps the terrain; replay is exact."""
        cfg = tunnel_cfg()
        b = rover_bubble(cfg, (-10.0, 0.0), name="edits")
        before = b.terrain.heights_m.copy()
        mask = b.terrain.sdf_mask.copy()
        self.assertTrue(mask.any())
        self.assertFalse(b.apply_voxel_edit({"op": "place", "spec": {"shape": "box", "min": [-1, 0, -1], "max": [1, 2.5, 1]}}))
        self.assertFalse(b.apply_voxel_edit({"op": "dig", "spec": {"shape": "box", "min": [-1, -9, -1], "max": [1, 0.5, 1]}}))
        np.testing.assert_array_equal(b.terrain.heights_m, before)
        # Outside the masked columns the heightfield still takes edits.
        self.assertTrue(b.apply_voxel_edit({"op": "dig", "spec": {"shape": "box", "min": [-9, -0.3, -1], "max": [-8.5, 0.2, 1]}}))
        self.assertTrue(np.any(b.terrain.heights_m[~mask] < 0.0))
        np.testing.assert_array_equal(b.terrain.heights_m[mask], before[mask])

        b.set_manual_command("r", {"throttle": 0.4})
        for _ in range(30):
            b.step_control_tick()
        receipt, envelope = b.emit_checkpoint()
        for _ in range(20):
            b.step_control_tick()
        _, envelope2 = b.emit_checkpoint()
        res = verify_replay_envelope(envelope2, require_same_arch=True)
        self.assertTrue(res.ok, f"replay failed: {res}")
        snap = b.capture_snapshot()
        self.assertEqual(snap["sdf_owned_columns"], [list(c) for c in b.terrain.sdf_owned_columns])

        # Hibernate -> reopen on the same patch: identical terrain and state.
        again = rover_bubble(cfg, (-10.0, 0.0), name="edits")
        again.restore_snapshot(snap)
        np.testing.assert_array_equal(again.terrain.heights_m, b.terrain.heights_m)
        self.assertEqual(again.compute_state_hash(), b.compute_state_hash())
        self.assertEqual(again.terrain_patch_hash, b.terrain_patch_hash)
        self.assertEqual(again.terrain_patch_hash, b.terrain.compute_hash())

        # Reopen on a newer patch where the edit was filled back in: no pushed-down cell is left without a mesh.
        plain = rover_bubble(tunnel_cfg(with_sdf=False), (-10.0, 0.0), name="edits")
        plain.restore_snapshot(snap)
        self.assertGreaterEqual(float(plain.terrain.heights_m.min()), -0.31)
        np.testing.assert_array_equal(plain.terrain.heights_m[mask], np.asarray(cfg["heights"])[mask])

        # A snapshot of an older, coarser grid does not crash a 0.25 m bubble and leaves its heights alone.
        old = rover_bubble(flat_cfg(grid=65, size_m=32.0), (-10.0, 0.0), name="coarse")
        fine = rover_bubble(cfg, (-10.0, 0.0), name="fine")
        h0 = fine.terrain.heights_m.copy()
        fine.restore_snapshot(old.capture_snapshot())
        np.testing.assert_array_equal(fine.terrain.heights_m, h0)

    def test_dig_inside_masked_column_finds_the_mesh_floor(self) -> None:
        """Excavation over an SDF-owned column measures clearance against the mesh, not the pushed-down heightfield."""
        b = PhysicsBubble(
            bubble_id="dig-sdf",
            site="proving",
            machines_cfg=[{"id": "r", "pos": [-3.6, 0.0], "control_mode": "stock_firmware", "waypoint": [-1.0, 0.0], "dig": True, "battery_mJ": 5e10}],
            terrain_cfg=bowl_cfg(),
            t_start_ms=1796585000000,
        )
        for _ in range(50):
            b.step_control_tick()
        receipt, _ = b.emit_checkpoint()
        self.assertGreater(len(receipt["voxel_edits"]), 0)
        for e in receipt["voxel_edits"]:
            lo, hi = e["spec"]["min"][1], e["spec"]["max"][1]
            self.assertGreater(lo, -BOWL_D - 0.4, "bite must be taken at the mesh surface, not 0.5 m under the pit")
            self.assertLess(hi, 0.3)


    # ---------------------------------------------------------------- review round 1

    def test_no_slot_at_border_with_unmeshed_ground(self) -> None:
        """Chunk meshes end 0.125 m short of a border with unmeshed ground; the heightfield's first
        sample inside stays up, so a 5 cm sphere dropped in that band rests on the surface."""
        cfg = bowl_cfg()  # masked x, z in [-8, 8]; its meshes stop at 7.875 on the + sides
        t = build_terrain_patch(
            (0.0, 0.0), size_m=32.0, heights=cfg["heights"], sdf_meshes=cfg["sdf_meshes"],
            sdf_masked_columns=cfg["sdf_masked_columns"], chunk_world_m=W,
        )
        bundle = build_bubble_model([], t)
        places = ((7.94, 2.0), (7.98, -3.0), (2.0, 7.94), (-1.0, 7.9), (7.94, 7.94), (-7.94, 1.0))
        drops = [(x, z, r) for x, z in places for r in (0.05, 0.1)]
        # All in one model, each on its own slide. Their contact masks let them meet the ground, not each other.
        balls = "".join(f'<body pos="{x} {-z} {r + 0.3}"><joint type="slide" axis="0 0 1"/>'
                        f'<geom type="sphere" size="{r}" mass="1" contype="1" conaffinity="0"/></body>\n' for x, z, r in drops)
        model = mujoco.MjModel.from_xml_string(bundle.xml.replace("</worldbody>", balls + "  </worldbody>"))
        model.hfield_data[:] = t.normalized_hfield_data()
        data = mujoco.MjData(model)
        while data.time < 2.0:  # a 0.3 m fall takes 0.4 s
            mujoco.mj_step(model, data)
        for i, (x, z, r) in enumerate(drops):
            with self.subTest(x=x, z=z, r=r):
                self.assertAlmostEqual(0.3 + float(data.qpos[i]), bowl_height(x, z), delta=0.02)

    def test_dig_in_owned_column_uses_up_ground_like_heightfield(self) -> None:
        """Bites in SDF-owned columns lower a tracked ground, so repeated bites go deeper or take nothing."""
        meshed, plain = flat_meshed_cfg(), flat_cfg()
        # Same scripted scoop path: identical bites and soil (pure bookkeeping).
        for dx, z_tip, passes in ((0.14, -0.06, 1), (0.05, -0.06, 1), (0.1, -0.2, 3)):
            with self.subTest(dx=dx, z_tip=z_tip, passes=passes):
                kg_s, n_s, _ = scripted_dig(meshed, dx, z_tip, passes)
                kg_p, n_p, _ = scripted_dig(plain, dx, z_tip, passes)
                self.assertEqual(n_s, n_p)
                self.assertAlmostEqual(kg_s, kg_p, delta=0.01 * kg_p)
        # Full physics, digging crawl for 20 s: within 20 % (on the heightfield the scoop also
        # sinks into its own trench; the mesh stays put until the server sends a new patch).
        kg = []
        for cfg in (meshed, plain):
            b = PhysicsBubble(
                bubble_id="crawl", site="proving",
                machines_cfg=[{"id": "r", "pos": [-2.0, 0.0], "control_mode": "stock_firmware", "dig": True, "battery_mJ": 5e10}],
                terrain_cfg=cfg, t_start_ms=0,
            )
            for _ in range(20 * 50):
                b.step_control_tick()
            kg.append(b.machines[0].payload_soil_kg)
        self.assertGreater(kg[1], 50.0)
        self.assertLess(abs(kg[0] - kg[1]) / kg[1], 0.20, f"soil sdf {kg[0]:.1f} kg vs heightfield {kg[1]:.1f} kg")

        # The bitten ground rides through hibernate/restore and through replay.
        _, _, b = scripted_dig(meshed, 0.14, -0.06, 1)
        snap = b.capture_snapshot()
        self.assertGreater(len(snap["sdf_dug"]), 0)
        again = PhysicsBubble(
            bubble_id="kin", site="proving",
            machines_cfg=[{"id": "r", "pos": [-6.0, 4.0], "control_mode": "brake_hold", "battery_mJ": 5e10}],
            terrain_cfg=meshed, t_start_ms=0,
        )
        again.restore_snapshot(snap)
        np.testing.assert_array_equal(np.isfinite(again.terrain.sdf_dug_m), np.isfinite(b.terrain.sdf_dug_m))
        np.testing.assert_array_equal(np.nan_to_num(again.terrain.sdf_dug_m), np.nan_to_num(b.terrain.sdf_dug_m))
        tip = np.array([0.5, 0.0, 0.0])
        self.assertEqual(again._sdf_ground_at(tip), b._sdf_ground_at(tip))
        self.assertLess(b._sdf_ground_at(tip), -0.05)

    def test_piece_budget_is_hard_and_keeps_nearest_columns(self) -> None:
        """Past the budget the farthest masked columns go back to the heightfield; pieces never exceed it."""
        cols = [(cx, cz) for cx in range(-4, 4) for cz in range(-2, 2)]
        meshes, _ = meshes_from_triangles(surface_nets_tris(rough_height, cols))
        heights = site_heights(rough_height)
        t = build_terrain_patch((0.0, 0.0), size_m=32.0, heights=heights, sdf_meshes=meshes, sdf_masked_columns=cols, chunk_world_m=W)
        self.assertLessEqual(len(t.sdf_pieces), SDF_MAX_PIECES)
        self.assertGreater(len(t.sdf_owned_columns), 0)
        self.assertLess(len(t.sdf_owned_columns), len(cols))
        dist = lambda c: math.hypot((c[0] + 0.5) * W, (c[1] + 0.5) * W)  # noqa: E731
        kept = set(t.sdf_owned_columns)
        self.assertLessEqual(max(dist(c) for c in kept), min(dist(c) for c in cols if c not in kept) + 1e-9)
        # Dropped columns are plain heightfield: nothing pushed down there.
        xs, zs = t.sample_coords_adf()
        col_of = np.floor(xs / W)[None, :] + 1j * np.floor(zs / W)[:, None]
        dropped = np.isin(col_of, [complex(c[0], c[1]) for c in cols if c not in kept])
        np.testing.assert_array_equal(t.heights_m[dropped], np.asarray(heights)[dropped])
        self.assertFalse(t.sdf_mask[dropped].any())
        b = rover_bubble(dict(flat_cfg(), heights=heights, sdf_meshes=meshes, sdf_masked_columns=[list(c) for c in cols]), (0.0, 0.0), name="cap")
        self.assertLessEqual(len(b.terrain.sdf_pieces), SDF_MAX_PIECES)

    def test_pieces_stay_on_steep_walls(self) -> None:
        """No piece hull reaches more than 2.5 cm into the air on a vertical cliff, a 60 deg
        knife-edge ridge or a 60 deg incline."""
        for kind in ("cliff", "ridge", "incline"):
            with self.subTest(kind=kind):
                cfg = wall_cfg(kind)
                t = build_terrain_patch(
                    (0.0, 0.0), size_m=32.0, heights=cfg["heights"], sdf_meshes=cfg["sdf_meshes"],
                    sdf_masked_columns=cfg["sdf_masked_columns"], chunk_world_m=W,
                )
                self.assertGreater(len(t.sdf_pieces), 0)
                bundle = build_bubble_model([], t)
                mujoco.mj_forward(bundle.model, bundle.data)
                tris = np.concatenate([_mesh_world_zup(m)[m["faces"]] for m in t.sdf_meshes])
                self.assertLess(max_hull_intrusion(bundle.model, bundle.data, tris), 0.025)

    # ---------------------------------------------------------------- review round 2

    def test_restore_reports_current_terrain_hash(self) -> None:
        """After digs, a bubble reopened from the snapshot reports the dug terrain's hash, not the fresh patch's."""
        meshed = flat_meshed_cfg()
        _, n, b = scripted_dig(meshed, 0.14, -0.06, 1)
        self.assertGreater(n, 0)
        b.apply_voxel_edit({"op": "dig", "spec": {"shape": "box", "min": [-15.0, -0.3, -1.0], "max": [-14.0, 0.1, 1.0]}})
        self.assertEqual(b.terrain_patch_hash, b.terrain.compute_hash())
        snap = b.capture_snapshot()
        again = PhysicsBubble(
            bubble_id="kin", site="proving",
            machines_cfg=[{"id": "r", "pos": [-6.0, 4.0], "control_mode": "brake_hold", "battery_mJ": 5e10}],
            terrain_cfg=meshed, t_start_ms=0,
        )
        fresh = again.terrain_patch_hash
        again.restore_snapshot(snap)
        self.assertNotEqual(again.terrain_patch_hash, fresh)
        self.assertEqual(again.terrain_patch_hash, again.terrain.compute_hash())
        self.assertEqual(again.terrain_patch_hash, b.terrain_patch_hash)

    def test_restore_ignores_malformed_owned_columns(self) -> None:
        """A snapshot with junk in sdf_owned_columns (or sdf_dug) restores instead of raising."""
        cfg = tunnel_cfg()
        b = rover_bubble(cfg, (-10.0, 0.0), name="junk")
        snap = b.capture_snapshot()
        for junk in ([["bad", 0]], [[1]], [None, "x", 5, {"a": 1}], [[float("nan"), 1], [1e400, 2]], "nope", 7):
            with self.subTest(junk=junk):
                bad = dict(snap, sdf_owned_columns=junk, sdf_dug=[["r", 0, 1.0], [None], [0, 0, "x"]])
                again = rover_bubble(cfg, (-10.0, 0.0), name="junk")
                again.restore_snapshot(bad)
                np.testing.assert_array_equal(again.terrain.heights_m, b.terrain.heights_m)

    def test_degenerate_pieces_never_break_the_model(self) -> None:
        """Slivers, pinches, fins and folded sheets build; a piece MuJoCo cannot hull is dropped, not fatal."""
        # (a) A 1 m sliver 3 um high: passes the area filter, collapses at 1e-5 m rounding.
        for h in (4e-6, 2.5e-6):
            v = np.array([[0, 0, 0], [1.0, 0, 0], [0.5, h, 0]], float)
            for piece in sdf_mesh_convex_pieces(v, np.array([[0, 1, 2]])):
                self.assertGreater(np.linalg.svd(np.round(piece, 5) - np.round(piece, 5).mean(0), compute_uv=False)[-1], 1e-5)
        # (b) A small up-facing triangle whose corners are shared by big down-facing fans: the
        # vertex normals point nearly opposite the piece, so extrusion along them would flatten it.
        up = np.array([[0, 0, 0], [0.05, 0, 0], [0, 0.05, 0]], float)
        V, F = list(up), [[0, 1, 2]]
        for vi in range(3):
            for k in range(6):
                a0, a1 = 2 * math.pi * k / 6, 2 * math.pi * (k + 1) / 6
                V += [up[vi] + 0.5 * np.array([math.cos(a0), math.sin(a0), 0.02]), up[vi] + 0.5 * np.array([math.cos(a1), math.sin(a1), 0.03])]
                F.append([vi, len(V) - 1, len(V) - 2])
        pieces = sdf_mesh_convex_pieces(np.array(V), np.array(F))
        self.assertGreater(len(pieces), 0)
        for piece in pieces:
            k = len(piece) // 2
            n = np.cross(piece[1] - piece[0], piece[2] - piece[0]) if k >= 3 else None
            depth = np.abs((piece[k:] - piece[:k]) @ (n / np.linalg.norm(n))) if n is not None and np.linalg.norm(n) > 1e-9 else None
            if depth is not None:
                self.assertTrue(np.all(depth >= 0.2 * 0.12 - 1e-9))
        # (c) Whole patches: folded zero-thickness sheet, 1 cm fin, near-180 deg pinch, sliver.
        up3 = (0, 1, 0)
        fold = rect_tris((0.5, 1.0, 0.5), (3, 0, 0), (0, 0, 3), up3, 12, 12) + rect_tris((0.5, 1.0, 0.5), (3, 0, 0), (0, 0, 3), (0, -1, 0), 12, 12)
        fin = rect_tris((0, 0, 0.25), (4, 0, 0), (0, 0, 3.5), up3, 16, 14)
        fin += rect_tris((2.0, 0, 0.25), (0, 1, 0), (0, 0, 3.5), (-1, 0, 0), 4, 14)
        fin += rect_tris((2.01, 0, 0.25), (0, 1, 0), (0, 0, 3.5), (1, 0, 0), 4, 14)
        fin += rect_tris((2.0, 1, 0.25), (0.01, 0, 0), (0, 0, 3.5), up3, 1, 14)
        pinch = rect_tris((0, 0, 0.25), (2, 1, 0), (0, 0, 3.5), (-0.45, 0.9, 0), 8, 14)
        pinch += rect_tris((2, 1, 0.25), (-1.9, -1.0, 0), (0, 0, 3.5), (0.47, -0.88, 0), 8, 14)
        sliver = [_oriented((1.0, 0.5, 1.0), (2.0, 0.5, 1.0), (1.5, 0.5 + 3e-6, 1.0 + 1e-7), (0, 0, 1))]
        sliver += rect_tris((0, 0, 0.25), (4, 0, 0), (0, 0, 0.5), up3, 16, 2)
        for name, tris in (("fold", fold), ("fin", fin), ("pinch", pinch), ("sliver", sliver)):
            with self.subTest(case=name):
                meshes, cols = meshes_from_triangles(tris)
                b = rover_bubble(dict(flat_cfg(), sdf_meshes=meshes, sdf_masked_columns=cols), (-10.0, 0.0), name=name)
                self.assertGreater(len(b.terrain.sdf_pieces), 0)
                b.step_control_tick()
        # (d) Last guard: a piece that slipped through (all points in one plane) is dropped at compile.
        meshes, cols = meshes_from_triangles(surface_nets_tris(lambda x, z: 0.0, [(0, 0)]))
        t = build_terrain_patch((0.0, 0.0), size_m=32.0, heights=flat_cfg()["heights"], sdf_meshes=meshes, sdf_masked_columns=cols, chunk_world_m=W)
        n_ok = len(t.sdf_pieces)
        flat_piece = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0.5, 0.5, 0], [0.2, 0.7, 0]], float)
        t.sdf_pieces.insert(3, flat_piece)
        t.sdf_piece_friction.insert(3, "1 0.02 0.002")
        bundle = build_bubble_model([], t)
        self.assertEqual(len(t.sdf_pieces), n_ok)
        self.assertEqual(sum(1 for g in range(bundle.model.ngeom) if (mujoco.mj_id2name(bundle.model, mujoco.mjtObj.mjOBJ_GEOM, g) or "").startswith("sdf_")), n_ok)

if __name__ == "__main__":
    unittest.main(verbosity=2)
