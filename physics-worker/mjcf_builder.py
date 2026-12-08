"""Deterministic MuJoCo 4.1 MJCF scene builder for persistent Mars physics bubbles.

Generates:
- Terrain heightfield (`group="2"` so lidar can skip slow heightfield `mj_ray`): the 0.25 m
  site patch (129x129 for 32 m, 257x257 for 64 m) or the older 1 m grids
- `site_voxels` collider boxes, stones and smooth SDF mesh pieces (all static, `group="1"`)
- Articulated Mars robots in MuJoCo Z-up frame (`<compiler angle="radian">`,
  `<option integrator="implicitfast" timestep="0.004" gravity="0 0 -3.721"/>`)
- Deterministic SHA-256 `model_hash` and `terrain_patch_hash`
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import threading
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Sequence

import mujoco
import numpy as np

from dampers import (
    DamperSpec,
    compute_sprung_auto_damping,
    extract_design_dampers,
    resolve_damper_ids,
)
from excavation import (
    DrillSpec,
    ScoopSpec,
    excavation_tool_link_ids,
    extract_drill_specs,
    extract_hopper_capacity_kg,
    extract_scoop_spec,
    resolve_excavation_ids,
)
from protocol import (
    DAMPER_LIMITS,
    MARS_GRAVITY_MS2,
    PHYSICS_DEFAULTS,
    adf_quat_to_zup,
    adf_vec_to_zup,
)

DEG_TO_RAD = math.pi / 180.0
DEFAULT_TERRAIN_SIZE_M = 64.0
DEFAULT_TERRAIN_GRID = 65  # 1.0 m grid spacing over 64m x 64m
TERRAIN_GEOM_GROUP = 2
VOXEL_GEOM_GROUP = 1
ROBOT_GEOM_GROUP = 0
# Contact bitmasks (Track D.1):
# - Bit 0 (1): terrain heightfield & SDF ground surfaces
# - Bit 1 (2): robot bodies, tools, rocks, and parked-vehicle proxies
# Regular robot geoms & parked proxies use (3, 3) to collide with both ground and other machines.
# Non-root, non-wheel excavation tool geoms (scoop_edge / drill) use (2, 2) to pass cleanly into
# soil/SDF banks (resisted by excavation.apply_soil_resistance) while still colliding with vehicles.
REGULAR_CONTACT_ATTRS = 'contype="3" conaffinity="3"'
TOOL_CONTACT_ATTRS = 'contype="2" conaffinity="2"'
# Parked vehicles near a bubble (machines not simulated in it) are static boxes at their world
# pose: each its own fixed body, so touching one is an obstacle contact, not ground. Group 1, so
# the lidar's non-terrain rays see them as they see stones.
PARKED_GEOM_GROUP = VOXEL_GEOM_GROUP
MAX_PARKED_PROXIES = 32
PARKED_MAX_HALF_M = 12.0
PARKED_MIN_HALF_M = 0.1
# Sunk this far below the lowest ground under the footprint, so no wheel slips under its edge.
PARKED_SINK_M = 0.05

# Edited ground (V3.5 Stage 1). Inside a masked 4 m column the smooth SDF mesh is the only
# collider: the heightfield samples there are pushed this far below the column's lowest mesh
# vertex, so overhangs and tunnels work and nothing collides twice.
DEFAULT_CHUNK_WORLD_M = 4.0
SDF_FLOOR_MARGIN_M = 0.5
# MuJoCo 4.1 collides a <mesh> geom as its convex hull, so one mesh per chunk would fill every
# pit and tunnel. Each SDF mesh is cut into convex pieces instead: a patch of near-coplanar
# triangles with a convex outline, each vertex pushed this far into the solid along its own
# vertex normal. Thick enough that a wheel cannot pass through in one 4 ms step, thin enough to
# stay inside a 0.25 m tunnel roof. (Pushing a whole wall straight back along the wall's normal
# came out through the far side of any edge sharper than 90 deg: 6 cm into the air on a wall
# whose top falls away at 31 deg. The vertex normal bisects such an edge and stays inside.)
SDF_PIECE_THICKNESS_M = 0.12
# Cost. Every static geom costs a pose update in mj_kinematics on every step, so one geom per
# triangle is too dear (8192 triangles: 70 us a step against 20 us for the plain hfield).
# Merged, measured on MuJoCo 4.1 x86_64 with the default rover bubble (mj_step 24.8 us on a
# plain 129x129 patch): a smooth 8 m pit over 16 columns, 8192 triangles -> 1660 pieces,
# 30.2 us; a tunnel through a mesa, 8656 -> 786 pieces, 28 us; 32 columns of rough ground,
# 16384 triangles -> capped at 2898 pieces, 37.7 us. Cutting takes 30-85 ms (cached per mesh,
# so a reopen pays it once; columns past the cap are never cut), compiling 20-45 ms.
# A merged piece's top is within 2 * eps of the true surface (eps 1 cm, then 1.5 cm if the
# patch is over budget). The budget is hard: past it the masked columns farthest from the patch
# centre go back to the heightfield (no push-down, no pieces) until the rest fit, so a rough
# patch can never cost more than ~3000 pieces (~12 us a step on top of the plain patch).
SDF_MERGE_EPS_LEVELS_M = (0.01, 0.015)
SDF_MAX_PIECES = 3000
SDF_MERGE_MAX_TRIS = 48
SDF_MERGE_MAX_RADIUS_M = 1.5
SDF_MERGE_NORMAL_COS = math.cos(15.0 * DEG_TO_RAD)
# Contact friction (sliding, torsional, rolling). MuJoCo takes the larger of the two geoms'.
REGOLITH_FRICTION = "1.0 0.02 0.002"
ROCK_FRICTION = "0.9 0.02 0.002"
ICE_FRICTION = "0.3 0.01 0.001"
_ICE_MATERIALS = ("ice", "ice_cemented")
# adf/1 wheel_drive tyre contact (mirrors shared/v3/contract.js). MuJoCo takes the larger friction
# of the two geoms, and the element-wise minimum of two direct-form (negative) solrefs, so a
# compliant tyre's solref always wins over the terrain's default time-constant solref.
DEFAULT_WHEEL_FRICTION = (0.85, 0.02, 0.015)
TIRE_SOLIMP = (0.9, 0.95, 0.001, 0.5, 2.0)
# Direct-form solref is per unit effective mass and explicit in the step; past these caps a tyre
# diverges at the 4 ms timestep (MuJoCo's own refsafe floor: timeconst >= 2 dt, dmax 0.95).
TIRE_MAX_STIFFNESS = 17000.0
TIRE_MAX_DAMPING = 260.0
# Passive joint defaults used when an adf/1 joint leaves them unset (kept from V3 for hash stability).
DEFAULT_JOINT_DAMPING = 0.1
DEFAULT_JOINT_ARMATURE = 0.2
_ROCKLIKE_MATERIALS = ("rock", "concrete", "paved", "ore_iron", "ore_silica", "ore_sulfur")


@dataclass
class ActuatorSpec:
    name: str
    index: int  # index in MuJoCo model.nu
    slot: int  # index within this machine's ctrl[] (0..15)
    mode: str  # 'velocity' | 'position' | 'effort'
    joint_name: str
    joint_type: str  # 'continuous' | 'revolute' | 'prismatic'
    power_w: float
    max_effort: float
    kv: float
    kp: float
    gear: float = 1.0
    role: str = "generic"  # 'wheel_l' | 'wheel_r' | 'arm_boom' | 'arm_scoop' | 'drill' | 'generic'
    limits_si: tuple[float, float] | None = None


@dataclass
class MachineModelSpec:
    machine_id: str
    slot: int
    prefix: str
    root_body_name: str
    root_joint_name: str
    link_ids: list[str]
    link_body_names: list[str]
    actuators: list[ActuatorSpec]
    scoop_body_name: str | None = None
    lidar_body_name: str | None = None
    wheel_radius_m: float = 0.35
    track_width_m: float = 1.4
    initial_battery_mj: float = 1_800_000_000.0  # 500 Wh default
    initial_control_mode: str = "stock_firmware"
    initial_pos_adf: tuple[float, float, float] = (0.0, 0.85, 0.0)
    # Prefixed MJCF <equality> children for this machine (empty when the design has none).
    equality_xml: str = ""
    # Track C: attachable/tunable dampers & Mode B spatial tendons
    dampers: list[DamperSpec] = field(default_factory=list)
    tendon_xml: str = ""
    # Track D: geometry-derived excavation hardware & hopper cap
    scoop: ScoopSpec | None = None
    drills: list[DrillSpec] = field(default_factory=list)
    hopper_capacity_kg: float | None = None


def _bilinear(arr: np.ndarray, u: float, v: float) -> float:
    nrow, ncol = arr.shape
    u = min(max(u, 0.0), ncol - 1.0)
    v = min(max(v, 0.0), nrow - 1.0)
    c0 = int(math.floor(u))
    r0 = int(math.floor(v))
    c1 = min(c0 + 1, ncol - 1)
    r1 = min(r0 + 1, nrow - 1)
    fu = u - c0
    fv = v - r0
    return float(
        (1.0 - fu) * (1.0 - fv) * arr[r0, c0]
        + fu * (1.0 - fv) * arr[r0, c1]
        + (1.0 - fu) * fv * arr[r1, c0]
        + fu * fv * arr[r1, c1]
    )


@dataclass
class TerrainPatch:
    center_adf: tuple[float, float]  # (x, z) in ADF site coords
    size_m: float  # 64.0
    nrow: int
    ncol: int
    heights_m: np.ndarray  # float64 (nrow, ncol) where row=Y_zup(-Z_adf), col=X_zup(+X_adf)
    z_min: float
    z_span: float
    voxels: list[dict[str, Any]] = field(default_factory=list)
    # V3.5 Stage 1 site patch (all normalised by build_terrain_patch; ADF Y-up site metres)
    rocks: list[dict[str, Any]] = field(default_factory=list)
    sdf_meshes: list[dict[str, Any]] = field(default_factory=list)
    sdf_masked_columns: list[tuple[int, int]] = field(default_factory=list)  # as requested
    chunk_world_m: float = DEFAULT_CHUNK_WORLD_M
    # Columns whose meshes passed the cover check and own collision there.
    sdf_owned_columns: list[tuple[int, int]] = field(default_factory=list)
    # Heights as sent (the top surface), before masked samples were pushed down.
    surface_m: np.ndarray | None = None
    # True where a heightfield sample sits inside owned columns and is pushed down.
    sdf_mask: np.ndarray | None = None
    # Lowest ground bitten so far at each pushed-down sample (NaN: untouched this session). The
    # meshes are static until the server sends a new patch, so this is what stops a machine
    # digging the same mesh floor again and again.
    sdf_dug_m: np.ndarray | None = None
    # Convex collision pieces in MuJoCo Z-up world metres, one (k, 3) vertex array each.
    sdf_pieces: list[np.ndarray] = field(default_factory=list)
    sdf_piece_friction: list[str] = field(default_factory=list)
    sdf_merge_eps_m: float = 0.0
    _static_digest: str | None = field(default=None, repr=False)

    @property
    def half_m(self) -> float:
        return 0.5 * self.size_m

    @property
    def center_zup(self) -> tuple[float, float]:
        # ADF (x, z) -> Z-up (x, -z)
        return (self.center_adf[0], -self.center_adf[1])

    @property
    def has_site_extras(self) -> bool:
        return bool(self.rocks or self.sdf_meshes or self.sdf_masked_columns)

    def _uv(self, x_zup: float, y_zup: float) -> tuple[float, float]:
        cx, cy = self.center_zup
        u = (x_zup - (cx - self.half_m)) / self.size_m * (self.ncol - 1)
        v = (y_zup - (cy - self.half_m)) / self.size_m * (self.nrow - 1)
        return u, v

    def sample_height_zup(self, x_zup: float, y_zup: float) -> float:
        """Bilinear sample of the collision heightfield (pushed down in SDF-owned columns), Z-up."""
        u, v = self._uv(x_zup, y_zup)
        return _bilinear(self.heights_m, u, v)

    def sample_surface_zup(self, x_zup: float, y_zup: float) -> float:
        """Bilinear sample of the top surface as sent (ignores the SDF push-down), Z-up."""
        u, v = self._uv(x_zup, y_zup)
        return _bilinear(self.surface_m if self.surface_m is not None else self.heights_m, u, v)

    def sdf_owned_zup(self, x_zup: float, y_zup: float) -> bool:
        """True when the heightfield cell under (x, y) has a pushed-down corner (the SDF mesh rules there)."""
        if self.sdf_mask is None or not self.sdf_owned_columns:
            return False
        u, v = self._uv(x_zup, y_zup)
        if u < 0.0 or v < 0.0 or u > self.ncol - 1 or v > self.nrow - 1:
            return False
        c0, r0 = int(math.floor(u)), int(math.floor(v))
        c1, r1 = min(c0 + 1, self.ncol - 1), min(r0 + 1, self.nrow - 1)
        return bool(self.sdf_mask[r0, c0] or self.sdf_mask[r0, c1] or self.sdf_mask[r1, c0] or self.sdf_mask[r1, c1])

    def sample_heights_zup_vec(self, x_arr: np.ndarray, y_arr: np.ndarray) -> np.ndarray:
        """Vectorized bilinear height sample for numpy arrays in Z-up world coords."""
        cx, cy = self.center_zup
        u = np.clip((x_arr - (cx - self.half_m)) / self.size_m * (self.ncol - 1), 0.0, self.ncol - 1.0)
        v = np.clip((y_arr - (cy - self.half_m)) / self.size_m * (self.nrow - 1), 0.0, self.nrow - 1.0)
        c0 = np.floor(u).astype(np.int32)
        r0 = np.floor(v).astype(np.int32)
        c1 = np.minimum(c0 + 1, self.ncol - 1)
        r1 = np.minimum(r0 + 1, self.nrow - 1)
        fu = u - c0
        fv = v - r0
        h00 = self.heights_m[r0, c0]
        h10 = self.heights_m[r0, c1]
        h01 = self.heights_m[r1, c0]
        h11 = self.heights_m[r1, c1]
        return (
            (1.0 - fu) * (1.0 - fv) * h00
            + fu * (1.0 - fv) * h10
            + (1.0 - fu) * fv * h01
            + fu * fv * h11
        )

    def sample_coords_adf(self) -> tuple[np.ndarray, np.ndarray]:
        """ADF x of every column and ADF z of every row of the heightfield."""
        cx, cy = self.center_zup
        xs = np.linspace(cx - self.half_m, cx + self.half_m, self.ncol)
        ys = np.linspace(cy - self.half_m, cy + self.half_m, self.nrow)
        return xs, -ys

    def column_cover(self, column_levels: dict[tuple[int, int], float]) -> tuple[np.ndarray, np.ndarray]:
        """Samples every 4 m column touching them is in `column_levels`, and the lowest level among those columns.

        A sample on a column edge touches two columns, on a corner four; it is only handed to
        the meshes when all of them are, so the heightfield stays whole at a masked column's
        border with unedited ground (the mesh and the heightfield meet there at the same height).
        """
        mask = np.zeros((self.nrow, self.ncol), dtype=bool)
        level = np.full((self.nrow, self.ncol), np.inf, dtype=np.float64)
        if not column_levels:
            return mask, level
        W = float(self.chunk_world_m)
        tol = 1e-6
        xs, zs = self.sample_coords_adf()
        ix_lo = np.floor((xs - tol) / W).astype(np.int64)
        ix_hi = np.floor((xs + tol) / W).astype(np.int64)
        iz_lo = np.floor((zs - tol) / W).astype(np.int64)
        iz_hi = np.floor((zs + tol) / W).astype(np.int64)
        touching = (1 + (iz_hi != iz_lo).astype(np.int64))[:, None] * (1 + (ix_hi != ix_lo).astype(np.int64))[None, :]
        count = np.zeros((self.nrow, self.ncol), dtype=np.int64)
        for (ci, ck), lv in sorted(column_levels.items()):
            cm = (ix_lo == ci) | (ix_hi == ci)
            rm = (iz_lo == ck) | (iz_hi == ck)
            if not (cm.any() and rm.any()):
                continue
            sub = np.ix_(rm, cm)
            count[sub] += 1
            level[sub] = np.minimum(level[sub], float(lv))
        mask = (count > 0) & (count == touching)
        return mask, level

    def owned_sample_mask(self, column_levels: dict[tuple[int, int], float]) -> tuple[np.ndarray, np.ndarray]:
        """Samples handed to the SDF meshes of the given columns, and how far down they go.

        column_cover() minus one more sample next to any sample that stays: chunk meshes end
        half a cell (0.125 m) short of a column border with unmeshed ground, so the first
        sample inside is kept up as well and the heightfield overlaps the mesh edge instead of
        leaving a slot with no collider.
        """
        cover, level = self.column_cover(column_levels)
        if not cover.any():
            return cover, level
        pad = np.pad(cover, 1, mode="constant", constant_values=True)
        eroded = np.ones_like(cover)
        for dr in (0, 1, 2):
            for dc in (0, 1, 2):
                eroded &= pad[dr : dr + self.nrow, dc : dc + self.ncol]
        return eroded, level

    def normalized_hfield_data(self) -> np.ndarray:
        """Return flattened float32 array in [0, 1] for MuJoCo model.hfield_data."""
        span = max(self.z_span, 1e-3)
        norm = np.clip((self.heights_m - self.z_min) / span, 0.0, 1.0)
        return norm.astype(np.float32).ravel()

    def _box_masks(self, bmin: Sequence[float], bmax: Sequence[float]) -> tuple[np.ndarray, np.ndarray] | None:
        cx, cy = self.center_zup
        x0, x1 = min(bmin[0], bmax[0]), max(bmin[0], bmax[0])
        # ADF Z -> Z-up Y = -Z
        y0, y1 = min(-bmax[2], -bmin[2]), max(-bmax[2], -bmin[2])
        xs = np.linspace(cx - self.half_m, cx + self.half_m, self.ncol)
        ys = np.linspace(cy - self.half_m, cy + self.half_m, self.nrow)
        col_mask = (xs >= x0) & (xs <= x1)
        row_mask = (ys >= y0) & (ys <= y1)
        if not (np.any(col_mask) and np.any(row_mask)):
            return None
        return row_mask, col_mask

    def _apply_box(self, row_mask: np.ndarray, col_mask: np.ndarray, new_sub: np.ndarray, sub: np.ndarray) -> bool:
        if self.sdf_mask is not None:
            # Samples owned by the SDF mesh stay pushed down: a live edit there changes the mesh
            # (server side, on the next patch), never the heightfield.
            new_sub = np.where(self.sdf_mask[np.ix_(row_mask, col_mask)], sub, new_sub)
        if np.array_equal(sub, new_sub):
            return False
        self.heights_m[np.ix_(row_mask, col_mask)] = new_sub
        return True

    def carve_box_adf(self, bmin: Sequence[float], bmax: Sequence[float]) -> bool:
        """Lower heightmap cells inside an ADF Y-up box [min_x, min_y, min_z]..[max_x, max_y, max_z]."""
        masks = self._box_masks(bmin, bmax)
        if masks is None:
            return False
        row_mask, col_mask = masks
        target_h = float(min(bmin[1], bmax[1]))
        sub = self.heights_m[np.ix_(row_mask, col_mask)]
        new_sub = np.minimum(sub, np.maximum(self.z_min, target_h))
        return self._apply_box(row_mask, col_mask, new_sub, sub)

    def place_box_adf(self, bmin: Sequence[float], bmax: Sequence[float]) -> bool:
        """Raise heightmap cells inside an ADF Y-up box."""
        masks = self._box_masks(bmin, bmax)
        if masks is None:
            return False
        row_mask, col_mask = masks
        target_h = float(max(bmin[1], bmax[1]))
        sub = self.heights_m[np.ix_(row_mask, col_mask)]
        new_sub = np.maximum(sub, np.minimum(self.z_min + self.z_span, target_h))
        return self._apply_box(row_mask, col_mask, new_sub, sub)

    def static_digest(self) -> str:
        """Digest of what live edits never change: rocks, SDF meshes, masked columns, chunk size."""
        if self._static_digest is None:
            h = hashlib.sha256()
            h.update(json.dumps(
                {"rocks": self.rocks, "masked": [list(c) for c in self.sdf_masked_columns], "chunk_world_m": self.chunk_world_m},
                sort_keys=True, separators=(",", ":"),
            ).encode())
            for mesh in self.sdf_meshes:
                h.update(json.dumps(
                    {"key": mesh["key"], "origin": list(mesh["origin"]), "material_hint": mesh["material_hint"]},
                    sort_keys=True, separators=(",", ":"),
                ).encode())
                h.update(np.ascontiguousarray(mesh["vertices"], dtype="<f8").tobytes())
                h.update(np.ascontiguousarray(mesh["faces"], dtype="<i8").tobytes())
            self._static_digest = h.hexdigest()
        return self._static_digest

    def compute_hash(self) -> str:
        h = hashlib.sha256()
        h.update(f"{self.center_adf[0]:.6f},{self.center_adf[1]:.6f},{self.size_m:.6f},{self.nrow},{self.ncol}".encode())
        h.update(np.ascontiguousarray(self.heights_m, dtype="<f8").tobytes())
        h.update(json.dumps(self.voxels, sort_keys=True, separators=(",", ":")).encode())
        # Only site patches carry these; older patches keep the hash they always had.
        if self.has_site_extras:
            h.update(self.static_digest().encode())
        if self.sdf_dug_m is not None and np.isfinite(self.sdf_dug_m).any():
            dug = np.where(np.isfinite(self.sdf_dug_m), self.sdf_dug_m, 0.0)
            h.update(b"dug")
            h.update(np.ascontiguousarray(np.isfinite(self.sdf_dug_m)).tobytes())
            h.update(np.ascontiguousarray(dug, dtype="<f8").tobytes())
        return f"sha256:{h.hexdigest()}"


@dataclass
class BubbleModelBundle:
    xml: str
    model: mujoco.MjModel
    data: mujoco.MjData
    terrain: TerrainPatch
    machines: list[MachineModelSpec]
    model_hash: str
    terrain_patch_hash: str
    # Ids of the parked-vehicle proxies built in, in order (parked_0, parked_1, ...).
    parked_ids: list[str] = field(default_factory=list)


def _finite_vec(v: Any, n: int) -> list[float] | None:
    if not isinstance(v, (list, tuple)) or len(v) < n:
        return None
    try:
        out = [float(v[i]) for i in range(n)]
    except (TypeError, ValueError):
        return None
    return out if all(math.isfinite(x) for x in out) else None


def _material_name(m: Any) -> str:
    if isinstance(m, str) and m:
        return m.lower()
    return "regolith"


def _friction_for(material: str, default: str) -> str:
    if material in _ICE_MATERIALS:
        return ICE_FRICTION
    if material in _ROCKLIKE_MATERIALS:
        return ROCK_FRICTION
    return default


def _normalize_rocks(rocks: Sequence[Any]) -> list[dict[str, Any]]:
    """Rocks as shared/terrain/patch.js sends them: pos = centre, radii = half extents (ADF axes)."""
    out: list[dict[str, Any]] = []
    for r in rocks or ():
        if not isinstance(r, dict):
            continue
        pos = _finite_vec(r.get("pos"), 3)
        radii = r.get("radii")
        if isinstance(radii, (int, float)):
            radii = [radii, radii, radii]
        radii = _finite_vec(radii, 3)
        if pos is None or radii is None or min(radii) <= 0.005:
            continue
        try:
            rot = float(r.get("rot_rad", 0.0) or 0.0)
            tilt = float(r.get("tilt_rad", 0.0) or 0.0)
        except (TypeError, ValueError):
            continue
        # rocks.js draws a stone with THREE.Euler(tilt, rot, tilt / 2), order XYZ.
        euler = _finite_vec(r.get("euler_xyz"), 3) or [tilt, rot, 0.5 * tilt]
        if not all(math.isfinite(a) for a in euler):
            continue
        try:
            kind = int(r.get("kind", 0) or 0)
        except (TypeError, ValueError):
            kind = 0
        out.append({"pos": pos, "radii": radii, "euler_xyz": euler, "kind": kind, "material": _material_name(r.get("material") or "rock")})
    return out


def _normalize_columns(cols: Sequence[Any]) -> list[tuple[int, int]]:
    seen: set[tuple[int, int]] = set()
    for c in cols or ():
        if isinstance(c, dict):
            c = [c.get("cx"), c.get("cz")]
        elif isinstance(c, str):
            c = c.split(",")
        try:
            a, b = int(float(c[0])), int(float(c[1]))
        except (TypeError, ValueError, IndexError, OverflowError, KeyError):
            continue  # NaN, infinity, non-numbers and short entries name no column
        seen.add((a, b))
    return sorted(seen)


def _normalize_sdf_meshes(meshes: Sequence[Any], chunk_world_m: float) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for mi, m in enumerate(meshes or ()):
        if not isinstance(m, dict):
            continue
        try:
            raw_v, raw_f = m.get("vertices"), m.get("faces")
            verts = np.asarray([] if raw_v is None else raw_v, dtype=np.float64).reshape(-1, 3)
            faces = np.asarray([] if raw_f is None else raw_f, dtype=np.int64).reshape(-1, 3)
        except (TypeError, ValueError):
            continue
        if len(verts) < 3 or len(faces) < 1 or not np.all(np.isfinite(verts)):
            continue
        faces = faces[np.all((faces >= 0) & (faces < len(verts)), axis=1)]
        if len(faces) == 0:
            continue
        key = str(m["key"]) if m.get("key") is not None else str(mi)
        origin = _finite_vec(m.get("origin"), 3)
        if origin is None:
            try:
                origin = [float(k) * chunk_world_m for k in key.split(",")[:3]]
            except ValueError:
                continue
            if len(origin) != 3:
                continue
        out.append({"key": key, "origin": origin, "vertices": verts, "faces": faces, "material_hint": _material_name(m.get("material_hint"))})
    return out


def _hull_area_2d(pts: list[tuple[float, float]]) -> float:
    """Area of the convex hull of 2D points (monotone chain)."""
    p = sorted(set(pts))
    if len(p) < 3:
        return 0.0

    def cross(o: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower: list[tuple[float, float]] = []
    for q in p:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], q) <= 0.0:
            lower.pop()
        lower.append(q)
    upper: list[tuple[float, float]] = []
    for q in reversed(p):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], q) <= 0.0:
            upper.pop()
        upper.append(q)
    hull = lower[:-1] + upper[:-1]
    a = 0.0
    for i in range(len(hull)):
        x0, y0 = hull[i]
        x1, y1 = hull[(i + 1) % len(hull)]
        a += x0 * y1 - x1 * y0
    return 0.5 * abs(a)


def sdf_mesh_convex_pieces(
    verts_zup: np.ndarray,
    faces: np.ndarray,
    *,
    eps_m: float = SDF_MERGE_EPS_LEVELS_M[0],
    thickness_m: float = SDF_PIECE_THICKNESS_M,
) -> list[np.ndarray]:
    """Cut a triangle surface (Z-up, CCW seen from air) into convex solid pieces.

    Triangles are grown into patches, in face order, while every vertex stays within eps of
    the seed triangle's plane, normals agree within 15 deg and the patch outline stays convex
    (its hull's area equals the summed triangle areas). A patch becomes the hull of its
    vertices plus each vertex moved `thickness_m` into the solid along its angle-weighted
    vertex normal (the bisector at an edge, so a sharp ridge is not pierced from behind; on
    the reviewer's slope patch the worst hull point is 1.2 cm into air). With a convex outline
    and near-planar top, that hull's top face is the surface to within 2 * eps, so pits and
    tunnels are not filled the way one hull per chunk would fill them.
    """
    if len(faces) == 0:
        return []
    # Weld vertices that coincide (to 10 um) so neighbours are found through shared edges.
    keys = np.round(verts_zup / 1e-5).astype(np.int64)
    _, first, inv = np.unique(keys, axis=0, return_index=True, return_inverse=True)
    inv = inv.reshape(-1)
    P = verts_zup[first]
    F = inv[faces]
    a, b, c = P[F[:, 0]], P[F[:, 1]], P[F[:, 2]]
    cr = np.cross(b - a, c - a)
    area2 = np.linalg.norm(cr, axis=1)
    ok = (area2 > 2e-6) & (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 0] != F[:, 2])
    F = F[ok]
    N = cr[ok] / area2[ok][:, None]
    C = (a[ok] + b[ok] + c[ok]) / 3.0
    # Angle-weighted vertex normals over the whole welded mesh (every group a vertex touches):
    # on an edge between two flat faces this is their bisector however the faces are cut up.
    VN = np.zeros_like(P)
    Pa, Pb, Pc = P[F[:, 0]], P[F[:, 1]], P[F[:, 2]]
    for k, (p0, p1, p2) in enumerate(((Pa, Pb, Pc), (Pb, Pc, Pa), (Pc, Pa, Pb))):
        e1, e2 = p1 - p0, p2 - p0
        cosang = (e1 * e2).sum(1) / np.maximum(np.linalg.norm(e1, axis=1) * np.linalg.norm(e2, axis=1), 1e-18)
        ang = np.arccos(np.clip(cosang, -1.0, 1.0))
        np.add.at(VN, F[:, k], N * ang[:, None])
    vlen = np.linalg.norm(VN, axis=1)
    VN = VN / np.maximum(vlen, 1e-12)[:, None]
    m = len(F)
    if m == 0:
        return []

    Pl = P.tolist()
    Fl = F.tolist()
    Nl = N.tolist()
    Cl = C.tolist()
    edge_faces: dict[tuple[int, int], list[int]] = {}
    for fi, (i0, i1, i2) in enumerate(Fl):
        for e in ((i0, i1), (i1, i2), (i2, i0)):
            edge_faces.setdefault((e[0], e[1]) if e[0] < e[1] else (e[1], e[0]), []).append(fi)
    nbrs: list[list[int]] = [[] for _ in range(m)]
    for fs in edge_faces.values():
        for f in fs:
            for g in fs:
                if g != f:
                    nbrs[f].append(g)
    for lst in nbrs:
        lst.sort()

    cos_max = SDF_MERGE_NORMAL_COS
    r2_max = SDF_MERGE_MAX_RADIUS_M * SDF_MERGE_MAX_RADIUS_M
    assigned = [False] * m
    pieces: list[np.ndarray] = []
    for s in range(m):
        if assigned[s]:
            continue
        assigned[s] = True
        n0 = Nl[s]
        c0 = Cl[s]
        # Plane basis (u, w) for the outline test.
        ax = min(range(3), key=lambda k: abs(n0[k]))
        e = [0.0, 0.0, 0.0]
        e[ax] = 1.0
        d = e[0] * n0[0] + e[1] * n0[1] + e[2] * n0[2]
        u = [e[0] - d * n0[0], e[1] - d * n0[1], e[2] - d * n0[2]]
        ul = math.sqrt(u[0] * u[0] + u[1] * u[1] + u[2] * u[2])
        u = [u[0] / ul, u[1] / ul, u[2] / ul]
        w = [n0[1] * u[2] - n0[2] * u[1], n0[2] * u[0] - n0[0] * u[2], n0[0] * u[1] - n0[1] * u[0]]

        def proj(vi: int) -> tuple[float, float]:
            p = Pl[vi]
            dx, dy, dz = p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]
            return (dx * u[0] + dy * u[1] + dz * u[2], dx * w[0] + dy * w[1] + dz * w[2])

        pts2d: dict[int, tuple[float, float]] = {vi: proj(vi) for vi in Fl[s]}

        def tri_area(vs: Sequence[int]) -> float:
            p0, p1, p2 = pts2d_get(vs[0]), pts2d_get(vs[1]), pts2d_get(vs[2])
            return 0.5 * abs((p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]))

        cache: dict[int, tuple[float, float]] = {}

        def pts2d_get(vi: int) -> tuple[float, float]:
            q = pts2d.get(vi)
            if q is None:
                q = cache.get(vi)
                if q is None:
                    q = cache[vi] = proj(vi)
            return q

        area_sum = tri_area(Fl[s])
        group = 1
        queue = list(nbrs[s])
        qi = 0
        while qi < len(queue) and group < SDF_MERGE_MAX_TRIS:
            f = queue[qi]
            qi += 1
            if assigned[f]:
                continue
            nf = Nl[f]
            if nf[0] * n0[0] + nf[1] * n0[1] + nf[2] * n0[2] < cos_max:
                continue
            fits = True
            for vi in Fl[f]:
                p = Pl[vi]
                dx, dy, dz = p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]
                if abs(dx * n0[0] + dy * n0[1] + dz * n0[2]) > eps_m or dx * dx + dy * dy + dz * dz > r2_max:
                    fits = False
                    break
            if not fits:
                continue
            af = tri_area(Fl[f])
            cand = list(pts2d.values()) + [pts2d_get(vi) for vi in Fl[f] if vi not in pts2d]
            # A region that is a graph over the plane has the projected area of its hull only
            # when its outline is convex. The 0.3 % slack (rounding of Surface Nets vertices)
            # lets the hull spill over a neighbour by a sliver of ~1-2 mm at most; it buys a
            # third fewer pieces than an exact test (pit patch: 1798 against 2604).
            if _hull_area_2d(cand) > (area_sum + af) * 1.003 + 1e-9:
                continue
            assigned[f] = True
            group += 1
            area_sum += af
            for vi in Fl[f]:
                if vi not in pts2d:
                    pts2d[vi] = pts2d_get(vi)
            queue.extend(nbrs[f])
        ids = sorted(pts2d.keys())
        top = P[ids]
        nv = np.asarray(n0, dtype=np.float64)
        d = VN[ids]
        # Keep every bottom point at least 0.2 x thickness behind the piece's own plane. Only at
        # a knife edge, a pinch or a folded sheet (faces > ~160 deg apart, or opposite normals
        # cancelling) does the vertex normal lean that far; there it falls back to the plane's
        # normal, since anything near tangent would flatten the hull.
        lean = d @ nv < 0.2
        if lean.any():
            d[lean] = nv
        piece = np.vstack([top, top - thickness_m * d])
        if _piece_ok(piece, nv):
            pieces.append(piece)
    return pieces


def _piece_ok(piece: np.ndarray, normal: np.ndarray) -> bool:
    """False for a piece MuJoCo could not hull once written at 1e-5 m (as _sdf_pieces_xml does).

    A sliver that passes the triangle-area filter can still collapse to a line when rounded,
    and its extrusion then lies in one plane ("coplanar vertices"). Such a piece covers under
    1e-6 m2 of ground, so dropping it leaves no hole anything can fall through.
    """
    r = np.round(piece, 5)
    k = len(r) // 2
    if k < 3:
        return False
    ax = int(np.argmin(np.abs(normal)))
    e = np.zeros(3)
    e[ax] = 1.0
    u = e - float(e @ normal) * normal
    u /= np.linalg.norm(u)
    w = np.cross(normal, u)
    top = r[:k] - r[:k].mean(0)
    if _hull_area_2d([(float(p @ u), float(p @ w)) for p in top]) < 1e-6:
        return False
    sv = np.linalg.svd(r - r.mean(0), compute_uv=False)
    return bool(sv[-1] > 2e-5)


_PIECE_CACHE: "OrderedDict[str, list[np.ndarray]]" = OrderedDict()
_PIECE_CACHE_MAX = 1024
_PIECE_CACHE_LOCK = threading.Lock()  # bubbles may be opened from worker threads


def _mesh_pieces_cached(verts_zup: np.ndarray, faces: np.ndarray, eps_m: float) -> list[np.ndarray]:
    h = hashlib.sha256()
    h.update(f"{eps_m:.6f},{SDF_PIECE_THICKNESS_M:.6f}".encode())
    h.update(np.ascontiguousarray(verts_zup, dtype="<f8").tobytes())
    h.update(np.ascontiguousarray(faces, dtype="<i8").tobytes())
    k = h.hexdigest()
    with _PIECE_CACHE_LOCK:
        hit = _PIECE_CACHE.get(k)
        if hit is not None:
            _PIECE_CACHE.move_to_end(k)
            return hit
    # Pieces are never modified after this, so a cached list can be shared between bubbles.
    pieces = sdf_mesh_convex_pieces(verts_zup, faces, eps_m=eps_m)
    with _PIECE_CACHE_LOCK:
        _PIECE_CACHE[k] = pieces
        while len(_PIECE_CACHE) > _PIECE_CACHE_MAX:
            _PIECE_CACHE.popitem(last=False)
    return pieces


def _mesh_world_zup(mesh: dict[str, Any]) -> np.ndarray:
    v = mesh["vertices"] + np.asarray(mesh["origin"], dtype=np.float64)[None, :]
    # ADF (x, y, z) -> Z-up (x, -z, y): a proper rotation, so CCW-from-air winding is kept.
    return np.stack([v[:, 0], -v[:, 2], v[:, 1]], axis=1)


def _apply_sdf_ownership(patch: TerrainPatch, max_pieces: int = SDF_MAX_PIECES) -> None:
    """Decide which masked columns the meshes own, push their heightfield samples down, cut the pieces."""
    W = patch.chunk_world_m
    requested = set(patch.sdf_masked_columns)
    by_col: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for mesh in patch.sdf_meshes:
        ox, _, oz = mesh["origin"]
        col = (int(math.floor((ox + 1e-6) / W)), int(math.floor((oz + 1e-6) / W)))
        if col in requested:
            by_col.setdefault(col, []).append(mesh)

    surface = patch.surface_m if patch.surface_m is not None else patch.heights_m
    floors: dict[tuple[int, int], float] = {}
    for col in sorted(by_col):
        meshes = by_col[col]
        ys = np.concatenate([m["vertices"][:, 1] + m["origin"][1] for m in meshes])
        y_lo, y_hi = float(ys.min()), float(ys.max())
        # A column only hands over when its meshes reach the top surface the heightfield had
        # there; otherwise pushing the samples down would open a hole with nothing under it.
        inner = _column_samples(patch, col)
        if inner.any() and y_hi < float(surface[inner].max()) - 0.3:
            continue
        floors[col] = y_lo - SDF_FLOOR_MARGIN_M

    # Pieces per column at each merge level; the first level that fits the budget wins. If none
    # does, the columns nearest the patch centre (where the machines are) are kept, nearest
    # first, until the next one would overflow; the rest go back to the heightfield.
    cx, cz = patch.center_adf
    order = sorted(floors, key=lambda c: (math.hypot((c[0] + 0.5) * W - cx, (c[1] + 0.5) * W - cz), c))
    # Cutting stops at the first column that overflows: the bubble opens on the worker's event
    # loop, so columns that will be handed back are never cut.
    per_col: dict[tuple[int, int], tuple[list[np.ndarray], list[str]]] = {}
    keep: list[tuple[int, int]] = []
    eps_used = 0.0
    for eps in SDF_MERGE_EPS_LEVELS_M:
        per_col, keep, total = {}, [], 0
        for col in order:
            ps: list[np.ndarray] = []
            fr: list[str] = []
            for m in by_col[col]:
                got = _mesh_pieces_cached(_mesh_world_zup(m), m["faces"], eps)
                ps.extend(got)
                fr.extend([_friction_for(m["material_hint"], REGOLITH_FRICTION)] * len(got))
            if total + len(ps) > max_pieces:
                break
            per_col[col] = (ps, fr)
            keep.append(col)
            total += len(ps)
        eps_used = eps
        if len(keep) == len(order):
            break

    levels = {c: floors[c] for c in keep}
    patch.sdf_owned_columns = sorted(levels)
    mask, level = patch.owned_sample_mask(levels)
    patch.sdf_mask = mask
    if mask.any():
        patch.heights_m[mask] = np.minimum(patch.heights_m[mask], level[mask])
    patch.sdf_pieces = []
    patch.sdf_piece_friction = []
    patch.sdf_merge_eps_m = eps_used if keep else 0.0
    for col in sorted(keep):
        patch.sdf_pieces.extend(per_col[col][0])
        patch.sdf_piece_friction.extend(per_col[col][1])


def _column_samples(patch: TerrainPatch, col: tuple[int, int]) -> np.ndarray:
    """Samples strictly inside one column (its border may belong to a higher neighbour)."""
    W = patch.chunk_world_m
    xs, zs = patch.sample_coords_adf()
    cm = (xs > col[0] * W + 1e-6) & (xs < (col[0] + 1) * W - 1e-6)
    rm = (zs > col[1] * W + 1e-6) & (zs < (col[1] + 1) * W - 1e-6)
    return np.outer(rm, cm)


def build_terrain_patch(
    center_adf: Sequence[float] = (0.0, 0.0),
    *,
    size_m: float = DEFAULT_TERRAIN_SIZE_M,
    grid: int = DEFAULT_TERRAIN_GRID,
    heights: Sequence[Sequence[float]] | np.ndarray | None = None,
    terrain_kind: str = "flat",
    voxels: Sequence[dict[str, Any]] = (),
    rocks: Sequence[dict[str, Any]] = (),
    sdf_meshes: Sequence[dict[str, Any]] = (),
    sdf_masked_columns: Sequence[Any] = (),
    chunk_world_m: float = DEFAULT_CHUNK_WORLD_M,
    max_sdf_pieces: int = SDF_MAX_PIECES,
) -> TerrainPatch:
    """Create a deterministic terrain heightmap + site_voxels (+ rocks and SDF meshes) patch.

    Heights given as rows in Z-up row order (row 0 = most +Z ADF, as physics-bridge.js sends
    them); any grid works, the 0.25 m site patches being 129x129 (32 m) or 257x257 (64 m).
    """
    cx, cz = float(center_adf[0]), float(center_adf[1])
    if heights is not None:
        arr = np.asarray(heights, dtype=np.float64)
        if arr.ndim != 2 or arr.shape[0] < 2 or arr.shape[1] < 2:
            raise ValueError("terrain heights must be a 2D array with shape >= (2, 2)")
        if not np.all(np.isfinite(arr)):
            raise ValueError("terrain heights must be finite")
        nrow, ncol = arr.shape
    else:
        nrow = ncol = max(5, int(grid))
        xs = np.linspace(-0.5 * size_m, 0.5 * size_m, ncol)
        ys = np.linspace(-0.5 * size_m, 0.5 * size_m, nrow)
        X, Y = np.meshgrid(xs, ys)
        if terrain_kind == "crater":
            # Mild Mars crater & rolling regolith dunes
            r = np.hypot(X - 8.0, Y - 5.0)
            crater = -0.75 * np.exp(-((r / 5.5) ** 2)) + 0.22 * np.exp(-(((r - 7.5) / 2.2) ** 2))
            undulation = 0.08 * np.sin(0.18 * X) * np.cos(0.16 * Y)
            arr = crater + undulation
        elif terrain_kind == "slope":
            arr = 0.05 * X
        else:
            arr = np.zeros((nrow, ncol), dtype=np.float64)

    W = float(chunk_world_m) if chunk_world_m and float(chunk_world_m) > 0 else DEFAULT_CHUNK_WORLD_M
    patch = TerrainPatch(
        center_adf=(cx, cz),
        size_m=float(size_m),
        nrow=nrow,
        ncol=ncol,
        heights_m=arr.copy(),
        z_min=0.0,
        z_span=0.0,
        voxels=[dict(v) for v in voxels],
        rocks=_normalize_rocks(rocks),
        sdf_meshes=_normalize_sdf_meshes(sdf_meshes, W),
        sdf_masked_columns=_normalize_columns(sdf_masked_columns),
        chunk_world_m=W,
        surface_m=arr.copy(),
    )
    if patch.sdf_meshes and patch.sdf_masked_columns:
        _apply_sdf_ownership(patch, max_sdf_pieces)
    if patch.sdf_mask is None:
        patch.sdf_mask = np.zeros((nrow, ncol), dtype=bool)
    patch.sdf_dug_m = np.full((nrow, ncol), np.nan, dtype=np.float64)

    # Reserve generous headroom below/above for live excavation & berm placement. Taken after the
    # push-down, so the normalised hfield still spans every sample.
    z_min = float(np.min(patch.heights_m)) - 4.0
    z_max = float(np.max(patch.heights_m)) + 4.0
    patch.z_min = z_min
    patch.z_span = max(8.0, z_max - z_min)
    return patch


def _euler_deg_to_quat_wxyz(rot_deg: Sequence[float]) -> tuple[float, float, float, float]:
    """Match shared/design.js XYZ intrinsic Euler degrees -> [w, x, y, z]."""
    return _euler_xyz_rad_to_quat_wxyz([float(a) * DEG_TO_RAD for a in rot_deg])


def _euler_xyz_rad_to_quat_wxyz(rot_rad: Sequence[float]) -> tuple[float, float, float, float]:
    """XYZ intrinsic Euler radians (THREE.Euler order 'XYZ': R = Rx Ry Rz) -> [w, x, y, z]."""
    rx, ry, rz = float(rot_rad[0]), float(rot_rad[1]), float(rot_rad[2])
    cx, sx = math.cos(rx * 0.5), math.sin(rx * 0.5)
    cy, sy = math.cos(ry * 0.5), math.sin(ry * 0.5)
    cz, sz = math.cos(rz * 0.5), math.sin(rz * 0.5)
    # q = qx * qy * qz
    w = cx * cy * cz - sx * sy * sz
    x = sx * cy * cz + cx * sy * sz
    y = cx * sy * cz - sx * cy * sz
    z = cx * cy * sz + sx * sy * cz
    n = math.sqrt(w * w + x * x + y * y + z * z) or 1.0
    return (w / n, x / n, y / n, z / n)


def _default_rover_xml(
    slot: int,
    machine_id: str,
    pos_zup: tuple[float, float, float],
    heading_rad: float = 0.0,
) -> tuple[str, str, MachineModelSpec]:
    """Emit a physically realistic 6-actuator Mars rover + excavator scoop in Z-up."""
    p = f"r{slot}_"
    qw = math.cos(0.5 * heading_rad)
    qz = math.sin(0.5 * heading_rad)
    # Links order matches design.links[]
    link_ids = ["chassis", "wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr", "arm_boom", "scoop_bucket"]
    link_bodies = [f"{p}{lid}" for lid in link_ids]

    body_xml = f"""
    <body name="{p}chassis" pos="{pos_zup[0]:.6f} {pos_zup[1]:.6f} {pos_zup[2]:.6f}" quat="{qw:.6f} 0 0 {qz:.6f}">
      <freejoint name="{p}root"/>
      <inertial pos="0 0 0" mass="140.0" diaginertia="28.0 52.0 64.0"/>
      <geom name="{p}chassis_box" type="box" size="0.95 0.52 0.20" group="{ROBOT_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="0.8 0.01 0.001" rgba="0.82 0.78 0.72 1"/>
      <site name="{p}imu_site" pos="0 0 0.15" size="0.03"/>
      <site name="{p}lidar_site" pos="0.75 0 0.35" size="0.04"/>

      <!-- 4 driven wheels (axis = +Y in Z-up, i.e., -Z in ADF; positive angular velocity rolls +X forward) -->
      <body name="{p}wheel_fl" pos="0.72 0.70 -0.22">
        <joint name="{p}j_wheel_fl" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_fl" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="1.1 0.02 0.002"/>
      </body>
      <body name="{p}wheel_fr" pos="0.72 -0.70 -0.22">
        <joint name="{p}j_wheel_fr" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_fr" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="1.1 0.02 0.002"/>
      </body>
      <body name="{p}wheel_rl" pos="-0.72 0.70 -0.22">
        <joint name="{p}j_wheel_rl" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_rl" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="1.1 0.02 0.002"/>
      </body>
      <body name="{p}wheel_rr" pos="-0.72 -0.70 -0.22">
        <joint name="{p}j_wheel_rr" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_rr" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="1.1 0.02 0.002"/>
      </body>

      <!-- 2-DoF front excavator arm + scoop -->
      <body name="{p}arm_boom" pos="0.95 0 0.05">
        <joint name="{p}j_arm_boom" type="hinge" axis="0 1 0" limited="true" range="-0.85 1.15" damping="1.5" armature="0.3"/>
        <inertial pos="0.45 0 0" mass="16.0" diaginertia="0.4 1.6 1.6"/>
        <geom name="{p}g_arm_boom" type="box" pos="0.45 0 0" size="0.48 0.08 0.07" group="{ROBOT_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS}/>
        <body name="{p}scoop_bucket" pos="0.92 0 0">
          <joint name="{p}j_scoop" type="hinge" axis="0 1 0" limited="true" range="-1.20 1.20" damping="1.0" armature="0.15"/>
          <inertial pos="0.18 0 -0.05" mass="10.0" diaginertia="0.3 0.5 0.5"/>
          <geom name="{p}g_scoop" type="box" pos="0.18 0 -0.05" size="0.22 0.34 0.12" group="{ROBOT_GEOM_GROUP}" {TOOL_CONTACT_ATTRS} friction="0.9 0.01 0.001"/>
        </body>
      </body>
    </body>
    """

    act_xml = f"""
    <velocity name="{p}a_wheel_fl" joint="{p}j_wheel_fl" kv="120.0" forcelimited="true" forcerange="-220 220"/>
    <velocity name="{p}a_wheel_fr" joint="{p}j_wheel_fr" kv="120.0" forcelimited="true" forcerange="-220 220"/>
    <velocity name="{p}a_wheel_rl" joint="{p}j_wheel_rl" kv="120.0" forcelimited="true" forcerange="-220 220"/>
    <velocity name="{p}a_wheel_rr" joint="{p}j_wheel_rr" kv="120.0" forcelimited="true" forcerange="-220 220"/>
    <position name="{p}a_arm_boom" joint="{p}j_arm_boom" kp="900.0" kv="90.0" forcelimited="true" forcerange="-350 350"/>
    <position name="{p}a_scoop" joint="{p}j_scoop" kp="500.0" kv="50.0" forcelimited="true" forcerange="-200 200"/>
    """

    actuators = [
        ActuatorSpec(f"{p}a_wheel_fl", -1, 0, "velocity", f"{p}j_wheel_fl", "continuous", 1200.0, 220.0, 120.0, 0.0, 1.0, "wheel_l"),
        ActuatorSpec(f"{p}a_wheel_fr", -1, 1, "velocity", f"{p}j_wheel_fr", "continuous", 1200.0, 220.0, 120.0, 0.0, 1.0, "wheel_r"),
        ActuatorSpec(f"{p}a_wheel_rl", -1, 2, "velocity", f"{p}j_wheel_rl", "continuous", 1200.0, 220.0, 120.0, 0.0, 1.0, "wheel_l"),
        ActuatorSpec(f"{p}a_wheel_rr", -1, 3, "velocity", f"{p}j_wheel_rr", "continuous", 1200.0, 220.0, 120.0, 0.0, 1.0, "wheel_r"),
        ActuatorSpec(f"{p}a_arm_boom", -1, 4, "position", f"{p}j_arm_boom", "revolute", 700.0, 350.0, 90.0, 900.0, 1.0, "arm_boom", (-0.85, 1.15)),
        ActuatorSpec(f"{p}a_scoop", -1, 5, "position", f"{p}j_scoop", "revolute", 450.0, 200.0, 50.0, 500.0, 1.0, "arm_scoop", (-1.20, 1.20)),
    ]

    spec = MachineModelSpec(
        machine_id=machine_id,
        slot=slot,
        prefix=p,
        root_body_name=f"{p}chassis",
        root_joint_name=f"{p}root",
        link_ids=link_ids,
        link_body_names=link_bodies,
        actuators=actuators,
        scoop_body_name=f"{p}scoop_bucket",
        lidar_body_name=f"{p}chassis",
        wheel_radius_m=0.35,
        track_width_m=1.40,
        scoop=ScoopSpec(
            link_id="scoop_bucket",
            body_name=f"{p}scoop_bucket",
            tip_local_zup=(0.36, 0.0, -0.12),
            width_m=0.50,
            depth_m=0.25,
        ),
    )
    return body_xml, act_xml, spec


def _fnum(v: Any) -> float | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if math.isfinite(f) else None


def _normalize_wheel_friction(friction: Any) -> tuple[float, float, float]:
    """wheel_drive.friction (number or [s, t, r]) -> (sliding, torsional, rolling)."""
    f = _fnum(friction)
    if f is not None:
        return (f, DEFAULT_WHEEL_FRICTION[1], DEFAULT_WHEEL_FRICTION[2])
    v = _finite_vec(friction, 3)
    if v is not None and len(friction) == 3:
        return (v[0], v[1], v[2])
    return DEFAULT_WHEEL_FRICTION


def _tire_solref(stiffness: Any, damping: Any) -> tuple[float, float] | None:
    """Direct-form solref (-k, -b), capped for stability; a missing half defaults to critical damping."""
    k = _fnum(stiffness)
    b = _fnum(damping)
    has_k = k is not None and k > 0
    has_b = b is not None and b > 0
    if not has_k and not has_b:
        return None
    kk = k if has_k else (b / 2.0) ** 2
    bb = b if has_b else 2.0 * math.sqrt(k)
    return (-min(kk, TIRE_MAX_STIFFNESS), -min(bb, TIRE_MAX_DAMPING))


def _g(v: float) -> str:
    """Compact deterministic number for XML attributes."""
    out = f"{(0.0 if abs(v) < 1e-12 else float(v)):.6f}".rstrip("0").rstrip(".")
    return "0" if out in ("", "-0") else out


def _gvec(vals: Sequence[float]) -> str:
    return " ".join(_g(float(x)) for x in vals)


def _wheel_contact_attrs_by_link(components: Sequence[Any]) -> dict[str, str]:
    """friction (+ solref/solimp for compliant tyres) per link driven by a wheel_drive component."""
    out: dict[str, str] = {}
    for c in components or ():
        if not isinstance(c, dict) or c.get("type") != "wheel_drive":
            continue
        link = c.get("link")
        if not isinstance(link, str) or link in out:
            continue
        attrs = f'friction="{_gvec(_normalize_wheel_friction(c.get("friction")))}"'
        sr = _tire_solref(c.get("tire_stiffness"), c.get("tire_damping"))
        if sr is not None:
            attrs += f' solref="{_gvec(sr)}" solimp="{_gvec(TIRE_SOLIMP)}"'
        out[link] = attrs
    return out


def _passive_joint_attrs(
    joint: dict[str, Any],
    *,
    auto_damping: float | None = None,
    damping_add: float = 0.0,
    stiffness_add: float = 0.0,
    has_mode_a_damper: bool = False,
) -> str:
    """damping / stiffness / springref / armature for an adf/1 joint (authoring units -> SI)."""
    jtype = joint.get("type")
    damp = _fnum(joint.get("joint_damping"))
    arm = _fnum(joint.get("armature"))
    if damp is not None:
        base_damp = damp
    elif has_mode_a_damper:
        base_damp = 0.0
    elif auto_damping is not None:
        base_damp = auto_damping
    else:
        base_damp = DEFAULT_JOINT_DAMPING
    total_damp = max(0.0, base_damp + float(damping_add))
    if has_mode_a_damper:
        total_damp = min(float(DAMPER_LIMITS["max_damping"]), total_damp)
    damp_str = "0" if total_damp == 0.0 else f"{total_damp:.17g}"
    out = f'damping="{damp_str}" '
    out += f'armature="{(arm if arm is not None else DEFAULT_JOINT_ARMATURE):.5f}"'
    k = _fnum(joint.get("joint_stiffness"))
    if k is not None or stiffness_add > 0.0:
        total_k = max(0.0, (k if k is not None else 0.0) + float(stiffness_add))
        k_str = "0" if total_k == 0.0 else f"{total_k:.17g}"
        out += f' stiffness="{k_str}"'
    ref = _fnum(joint.get("springref"))
    if ref is not None:
        ref_si = ref if jtype == "prismatic" else ref * DEG_TO_RAD
        out += f' springref="{ref_si:.6f}"'
    return out


def _adf1_equality_xml(design: dict[str, Any], prefix: str) -> str:
    """MJCF <equality> children for design.equality, names prefixed per machine (Z-up frames)."""
    lines: list[str] = []
    for i, eq in enumerate(design.get("equality") or []):
        if not isinstance(eq, dict):
            continue
        etype = eq.get("type")
        name = f"{prefix}eq_{i}_{etype}"
        sol = ""
        sr = _finite_vec(eq.get("solref"), 2)
        if sr is not None:
            sol += f' solref="{_gvec(sr)}"'
        si = eq.get("solimp")
        if isinstance(si, (list, tuple)) and 3 <= len(si) <= 5 and _finite_vec(si, len(si)) is not None:
            sol += f' solimp="{_gvec(si)}"'
        if etype == "connect":
            anchor = _finite_vec(eq.get("anchor"), 3) or [0.0, 0.0, 0.0]
            lines.append(
                f'    <connect name="{name}" body1="{prefix}{eq["body1"]}" body2="{prefix}{eq["body2"]}" '
                f'anchor="{_gvec(adf_vec_to_zup(anchor))}"{sol}/>'
            )
        elif etype == "joint":
            poly = _finite_vec(eq.get("polycoef"), 5) or [0.0, 1.0, 0.0, 0.0, 0.0]
            lines.append(
                f'    <joint name="{name}" joint1="{prefix}{eq["joint1"]}" joint2="{prefix}{eq["joint2"]}" '
                f'polycoef="{_gvec(poly)}"{sol}/>'
            )
        elif etype == "weld":
            rel = ""
            rp = _finite_vec(eq.get("relpose"), 7)
            if rp is not None:
                qn = math.sqrt(sum(x * x for x in rp[3:7])) or 1.0
                q = adf_quat_to_zup([x / qn for x in rp[3:7]])
                rel = f' relpose="{_gvec(adf_vec_to_zup(rp[0:3]))} {_gvec(q)}"'
            lines.append(
                f'    <weld name="{name}" body1="{prefix}{eq["body1"]}" body2="{prefix}{eq["body2"]}"{rel}{sol}/>'
            )
    return "\n".join(lines)


_FRICTION_ATTR_RE = re.compile(r' friction="[^"]*"')
_MAX_CAD_DEPTH = 16


def _sketch_bbox_2d(sketch: dict[str, Any]) -> tuple[float, float, float, float]:
    """Return (cx, cy, width, height) in sketch 2D coordinates."""
    if not isinstance(sketch, dict):
        return (0.0, 0.0, 0.5, 0.5)
    kind = sketch.get("kind") or sketch.get("type") or ""
    center = sketch.get("center") or [0.0, 0.0]
    cx = float(center[0]) if len(center) >= 1 else 0.0
    cy = float(center[1]) if len(center) >= 2 else 0.0
    if kind in ("rect", "rounded_rect"):
        sz = sketch.get("size") or [0.5, 0.5]
        return (cx, cy, max(0.02, abs(float(sz[0]))), max(0.02, abs(float(sz[1]))))
    if kind == "circle":
        r = max(0.01, abs(float(sketch.get("radius", 0.25))))
        return (cx, cy, 2.0 * r, 2.0 * r)
    pts: list[tuple[float, float]] = []
    if kind == "polygon":
        for pt in sketch.get("points") or []:
            if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                pts.append((float(pt[0]), float(pt[1])))
    elif kind == "path":
        st = sketch.get("start")
        if isinstance(st, (list, tuple)) and len(st) >= 2:
            pts.append((float(st[0]), float(st[1])))
        for seg in sketch.get("segments") or []:
            if isinstance(seg, dict):
                for key in ("to", "end", "mid", "ctrl", "ctrl1", "ctrl2"):
                    pt = seg.get(key)
                    if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                        pts.append((float(pt[0]), float(pt[1])))
    if pts:
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        return (
            0.5 * (min(xs) + max(xs)),
            0.5 * (min(ys) + max(ys)),
            max(0.02, max(xs) - min(xs)),
            max(0.02, max(ys) - min(ys)),
        )
    return (0.0, 0.0, 0.5, 0.5)


def _extract_cad_primitives(
    cad: dict[str, Any] | None,
    pos_adf: tuple[float, float, float] = (0.0, 0.0, 0.0),
    quat_adf: tuple[float, float, float, float] = (1.0, 0.0, 0.0, 0.0),
    depth: int = 0,
) -> list[dict[str, Any]]:
    """Recursively unwrap adf/1 CAD modifiers into link-local ADF Y-up primitive specs."""
    if not isinstance(cad, dict) or depth > _MAX_CAD_DEPTH:
        return [{"type": "box", "size_adf": (0.9, 0.3, 0.7), "pos_adf": pos_adf, "quat_adf": quat_adf, "friction": "0.9 0.02 0.002"}]
    node_pos = cad.get("pos") or [0.0, 0.0, 0.0]
    node_rot = cad.get("rot") or [0.0, 0.0, 0.0]
    node_q = _euler_deg_to_quat_wxyz(node_rot)
    off = _quat_rotate_vec(quat_adf, (float(node_pos[0]), float(node_pos[1]), float(node_pos[2])))
    cur_pos = (pos_adf[0] + off[0], pos_adf[1] + off[1], pos_adf[2] + off[2])
    cur_q = _quat_mul(quat_adf, node_q)
    op = cad.get("op", "box")

    if op in ("shell", "fillet", "chamfer", "transform") and isinstance(cad.get("target"), dict):
        return _extract_cad_primitives(cad["target"], cur_pos, cur_q, depth + 1)
    if op == "boolean":
        mode = cad.get("mode", "union")
        out: list[dict[str, Any]] = []
        if isinstance(cad.get("a"), dict):
            out.extend(_extract_cad_primitives(cad["a"], cur_pos, cur_q, depth + 1))
        if mode == "union" and isinstance(cad.get("b"), dict):
            out.extend(_extract_cad_primitives(cad["b"], cur_pos, cur_q, depth + 1))
        if out:
            return out
    if op in ("box", "wedge"):
        sz = cad.get("size") or [0.5, 0.2, 0.5]
        return [{
            "type": "box",
            "size_adf": (max(0.02, abs(float(sz[0]))), max(0.02, abs(float(sz[1]))), max(0.02, abs(float(sz[2])))),
            "pos_adf": cur_pos,
            "quat_adf": cur_q,
            "friction": "1.0 0.02 0.002",
        }]
    if op == "cylinder":
        r = max(0.01, abs(float(cad.get("radius", 0.3))))
        r_top = cad.get("radius_top")
        if r_top is not None:
            try:
                rt = abs(float(r_top))
                if math.isfinite(rt) and rt > 0:
                    r = max(r, rt)
            except (TypeError, ValueError):
                pass
        h = max(0.02, abs(float(cad.get("height", 0.2))))
        return [{
            "type": "cylinder",
            "radius": r,
            "height": h,
            "pos_adf": cur_pos,
            "quat_adf": cur_q,
            "friction": "1.1 0.02 0.002",
        }]
    if op == "capsule":
        r = max(0.01, abs(float(cad.get("radius", 0.1))))
        h = max(0.02, abs(float(cad.get("height", 0.4))))
        return [{"type": "capsule", "radius": r, "height": h, "pos_adf": cur_pos, "quat_adf": cur_q}]
    if op in ("sphere", "hemisphere"):
        r = max(0.01, abs(float(cad.get("radius", 0.25))))
        return [{"type": "sphere", "radius": r, "pos_adf": cur_pos, "quat_adf": cur_q}]
    if op == "extrude":
        plane = str(cad.get("plane", "XY")).upper()
        depth_m = max(0.02, abs(float(cad.get("depth", 0.2))))
        sk = cad.get("sketch") or {}
        cx, cy, wx, wy = _sketch_bbox_2d(sk)
        if plane == "XZ":
            local_off = (cx, 0.5 * depth_m, cy)
            size_adf = (wx, depth_m, wy)
            cyl_rot = (0.0, 0.0, 0.0)
        elif plane == "YZ":
            local_off = (0.5 * depth_m, cy, cx)
            size_adf = (depth_m, wy, wx)
            cyl_rot = (0.0, 0.0, -90.0)
        else:  # XY
            local_off = (cx, cy, 0.5 * depth_m)
            size_adf = (wx, wy, depth_m)
            cyl_rot = (90.0, 0.0, 0.0)
        o = _quat_rotate_vec(cur_q, local_off)
        epos = (cur_pos[0] + o[0], cur_pos[1] + o[1], cur_pos[2] + o[2])
        if isinstance(sk, dict) and (sk.get("kind") or sk.get("type")) == "circle":
            r = max(0.01, abs(float(sk.get("radius", 0.25))))
            eq = _quat_mul(cur_q, _euler_deg_to_quat_wxyz(cyl_rot))
            return [{"type": "cylinder", "radius": r, "height": depth_m, "pos_adf": epos, "quat_adf": eq, "friction": "1.0 0.02 0.002"}]
        return [{"type": "box", "size_adf": size_adf, "pos_adf": epos, "quat_adf": cur_q, "friction": "1.0 0.02 0.002"}]
    if op == "revolve":
        sk = cad.get("sketch") or {}
        cx, cy, wx, wy = _sketch_bbox_2d(sk)
        r = max(0.02, abs(cx) + 0.5 * wx)
        h = max(0.02, wy)
        o = _quat_rotate_vec(cur_q, (0.0, cy, 0.0))
        rpos = (cur_pos[0] + o[0], cur_pos[1] + o[1], cur_pos[2] + o[2])
        return [{"type": "cylinder", "radius": r, "height": h, "pos_adf": rpos, "quat_adf": cur_q, "friction": "1.0 0.02 0.002"}]
    # Fallback bounding box only when CAD op cannot be approximated from its parameters
    return [{"type": "box", "size_adf": (0.9, 0.3, 0.7), "pos_adf": cur_pos, "quat_adf": cur_q, "friction": "0.9 0.02 0.002"}]


def _prim_to_geom_xml(
    name: str,
    prim: dict[str, Any],
    contact_attrs: str | None = None,
    bitmask_attrs: str = REGULAR_CONTACT_ATTRS,
) -> str:
    pos_z = adf_vec_to_zup(prim["pos_adf"])
    quat_z = adf_quat_to_zup(prim["quat_adf"])
    pos_attr = f'pos="{pos_z[0]:.6f} {pos_z[1]:.6f} {pos_z[2]:.6f}" quat="{quat_z[0]:.6f} {quat_z[1]:.6f} {quat_z[2]:.6f} {quat_z[3]:.6f}"'
    bm = f" {bitmask_attrs}" if bitmask_attrs else ""
    ptype = prim["type"]
    if ptype == "box":
        sx, sy, sz = prim["size_adf"]
        hx, hy, hz = max(0.01, sx * 0.5), max(0.01, sz * 0.5), max(0.01, sy * 0.5)
        fr = prim.get("friction", "1.0 0.02 0.002")
        xml = f'<geom name="{name}" type="box" size="{hx:.5f} {hy:.5f} {hz:.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}"{bm} friction="{fr}"/>'
    elif ptype == "cylinder":
        r = max(0.01, float(prim["radius"]))
        h = max(0.01, float(prim["height"]) * 0.5)
        fr = prim.get("friction", "1.1 0.02 0.002")
        xml = f'<geom name="{name}" type="cylinder" size="{r:.5f} {h:.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}"{bm} friction="{fr}"/>'
    elif ptype == "capsule":
        r = max(0.01, float(prim["radius"]))
        h = max(0.01, float(prim["height"]) * 0.5 - r)
        xml = f'<geom name="{name}" type="capsule" size="{r:.5f} {h:.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}"{bm}/>'
    else:
        r = max(0.01, float(prim.get("radius", 0.25)))
        xml = f'<geom name="{name}" type="sphere" size="{r:.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}"{bm}/>'
    if contact_attrs:
        xml = _FRICTION_ATTR_RE.sub("", xml)
        xml = xml[:-2] + f" {contact_attrs}/>"
    return xml


def _adf1_solid_geoms_xml(
    name: str,
    solid: dict[str, Any],
    contact_attrs: str | None = None,
    bitmask_attrs: str = REGULAR_CONTACT_ATTRS,
) -> list[str]:
    """Convert an adf/1 link solid (including shell/fillet/chamfer/transform/boolean) to MuJoCo geoms."""
    prims = _extract_cad_primitives(solid.get("cad") or {})
    if len(prims) == 1:
        return [_prim_to_geom_xml(name, prims[0], contact_attrs, bitmask_attrs)]
    return [_prim_to_geom_xml(f"{name}_{pi}", prim, contact_attrs, bitmask_attrs) for pi, prim in enumerate(prims)]


def _adf1_solid_geom_xml(
    name: str,
    solid: dict[str, Any],
    contact_attrs: str | None = None,
    bitmask_attrs: str = REGULAR_CONTACT_ATTRS,
) -> str:
    """Single-geom wrapper kept for backwards compatibility."""
    return "\n".join(_adf1_solid_geoms_xml(name, solid, contact_attrs, bitmask_attrs))


def _adf1_support_points(design: dict[str, Any]) -> list[tuple[float, float, float, float]]:
    """Compute (x_rel_adf, z_rel_adf, min_y_rel_adf, horiz_r) of every solid at q=0 relative to root."""
    links = design.get("links") or []
    if not links:
        return []
    joints = design.get("joints") or []
    link_map = {lk["id"]: lk for lk in links}
    root_link = next((lk for lk in links if lk.get("root")), links[0])
    children_by_parent: dict[str, list[dict[str, Any]]] = {lk["id"]: [] for lk in links}
    for j in joints:
        children_by_parent.setdefault(j["parent"], []).append(j)

    poses: dict[str, tuple[tuple[float, float, float], tuple[float, float, float, float]]] = {}

    def walk(link_id: str, p_pos: tuple[float, float, float], p_q: tuple[float, float, float, float]) -> None:
        poses[link_id] = (p_pos, p_q)
        for j in children_by_parent.get(link_id, []):
            cid = j["child"]
            if cid in poses or cid not in link_map:
                continue
            ppos = j.get("parent_pos") or [0.0, 0.0, 0.0]
            prot = j.get("parent_rot") or [0.0, 0.0, 0.0]
            cpos = j.get("child_pos") or [0.0, 0.0, 0.0]
            crot = j.get("child_rot") or [0.0, 0.0, 0.0]
            qp = _euler_deg_to_quat_wxyz(prot)
            qc = _euler_deg_to_quat_wxyz(crot)
            q_rel = _quat_mul(qp, _quat_conj(qc))
            off_c = _quat_rotate_vec(q_rel, (float(cpos[0]), float(cpos[1]), float(cpos[2])))
            rel_pos = (float(ppos[0]) - off_c[0], float(ppos[1]) - off_c[1], float(ppos[2]) - off_c[2])
            r_off = _quat_rotate_vec(p_q, rel_pos)
            c_pos = (p_pos[0] + r_off[0], p_pos[1] + r_off[1], p_pos[2] + r_off[2])
            c_q = _quat_mul(p_q, q_rel)
            walk(cid, c_pos, c_q)

    walk(root_link["id"], (0.0, 0.0, 0.0), (1.0, 0.0, 0.0, 0.0))

    points: list[tuple[float, float, float, float]] = []
    for lid, (lpos, lq) in poses.items():
        lk = link_map.get(lid)
        if not lk:
            continue
        for solid in lk.get("solids") or []:
            for prim in _extract_cad_primitives(solid.get("cad") or {}):
                po = _quat_rotate_vec(lq, prim["pos_adf"])
                p_root = (lpos[0] + po[0], lpos[1] + po[1], lpos[2] + po[2])
                q_root = _quat_mul(lq, prim["quat_adf"])
                ptype = prim["type"]
                if ptype == "box":
                    sx, sy, sz = prim["size_adf"]
                    ex = _quat_rotate_vec(q_root, (1.0, 0.0, 0.0))
                    ey = _quat_rotate_vec(q_root, (0.0, 1.0, 0.0))
                    ez = _quat_rotate_vec(q_root, (0.0, 0.0, 1.0))
                    hy = 0.5 * (abs(ex[1]) * sx + abs(ey[1]) * sy + abs(ez[1]) * sz)
                    hr = 0.5 * math.hypot(sx, sz)
                elif ptype == "cylinder":
                    r = float(prim["radius"])
                    hh = 0.5 * float(prim["height"])
                    uy = _quat_rotate_vec(q_root, (0.0, 1.0, 0.0))[1]
                    hy = hh * abs(uy) + r * math.sqrt(max(0.0, 1.0 - uy * uy))
                    hr = max(r, hh)
                elif ptype == "capsule":
                    r = float(prim["radius"])
                    hs = max(0.0, 0.5 * float(prim["height"]) - r)
                    uy = _quat_rotate_vec(q_root, (0.0, 1.0, 0.0))[1]
                    hy = hs * abs(uy) + r
                    hr = r + hs
                else:
                    r = float(prim.get("radius", 0.25))
                    hy = r
                    hr = r
                points.append((p_root[0], p_root[2], p_root[1] - hy, hr))
    return points


def _adf1_required_spawn_y(
    design: dict[str, Any],
    terrain: TerrainPatch,
    px_adf: float,
    pz_adf: float,
    heading_rad: float,
    clearance_m: float = 0.02,
) -> float:
    """Compute root ADF Y height so the lowest adf/1 solid clears terrain & rocks at spawn."""
    x_zup, y_zup = px_adf, -pz_adf
    ground_c = terrain.sample_surface_zup(x_zup, y_zup)
    pts = _adf1_support_points(design)
    if not pts:
        return ground_c + 0.62
    ch, sh = math.cos(heading_rad), math.sin(heading_rad)
    req = -1e9
    for rx, rz, min_y_rel, hr in pts:
        dx_z = rx * ch - (-rz) * sh
        dy_z = rx * sh + (-rz) * ch
        sx_z = x_zup + dx_z
        sy_z = y_zup + dy_z
        g = terrain.sample_surface_zup(sx_z, sy_z)
        wx_adf, wz_adf = sx_z, -sy_z
        for rock in terrain.rocks:
            rpos = rock["pos"]
            rrad = rock["radii"]
            if math.hypot(wx_adf - rpos[0], wz_adf - rpos[2]) < max(rrad[0], rrad[2]) + hr:
                g = max(g, float(rpos[1] + rrad[1]))
        req = max(req, g - min_y_rel + clearance_m)
    return req if req > -1e8 else ground_c + 0.62


def _quat_conj(q: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    return (q[0], -q[1], -q[2], -q[3])


def _quat_mul(
    a: tuple[float, float, float, float],
    b: tuple[float, float, float, float],
) -> tuple[float, float, float, float]:
    aw, ax, ay, az = a
    bw, bx, by, bz = b
    return (
        aw * bw - ax * bx - ay * by - az * bz,
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
    )


def _quat_rotate_vec(q: tuple[float, float, float, float], v: tuple[float, float, float]) -> tuple[float, float, float]:
    qv = (0.0, float(v[0]), float(v[1]), float(v[2]))
    res = _quat_mul(_quat_mul(q, qv), _quat_conj(q))
    return (res[1], res[2], res[3])


_R_ADF_TO_ZUP = np.array([[1.0, 0.0, 0.0], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]], dtype=np.float64)


def _inertial_xml_from_link_physics(lp: dict[str, Any] | None, pad: str) -> str | None:
    if not isinstance(lp, dict):
        return None
    mass = float(lp.get("mass_kg", 0.0))
    if not math.isfinite(mass) or mass <= 1e-9:
        return None
    com_adf = lp.get("com") or [0.0, 0.0, 0.0]
    com_z = adf_vec_to_zup(com_adf)
    i3 = lp.get("inertia_3x3")
    if isinstance(i3, (list, tuple)) and len(i3) == 3:
        I_adf = np.array(i3, dtype=np.float64)
        I_zup = _R_ADF_TO_ZUP @ I_adf @ _R_ADF_TO_ZUP.T
        ixx = max(1e-6, float(I_zup[0, 0]))
        iyy = max(1e-6, float(I_zup[1, 1]))
        izz = max(1e-6, float(I_zup[2, 2]))
        ixy = float(I_zup[0, 1])
        ixz = float(I_zup[0, 2])
        iyz = float(I_zup[1, 2])
        return (
            f'{pad}  <inertial pos="{com_z[0]:.6f} {com_z[1]:.6f} {com_z[2]:.6f}" '
            f'mass="{mass:.6f}" fullinertia="{ixx:.6f} {iyy:.6f} {izz:.6f} {ixy:.6f} {ixz:.6f} {iyz:.6f}"/>'
        )
    pi = lp.get("principal_inertia")
    if isinstance(pi, (list, tuple)) and len(pi) == 3:
        dx = max(1e-6, float(pi[0]))
        dy = max(1e-6, float(pi[2]))
        dz = max(1e-6, float(pi[1]))
        return (
            f'{pad}  <inertial pos="{com_z[0]:.6f} {com_z[1]:.6f} {com_z[2]:.6f}" '
            f'mass="{mass:.6f}" diaginertia="{dx:.6f} {dy:.6f} {dz:.6f}"/>'
        )
    return None


def _resolve_adf1_params(design: dict[str, Any]) -> dict[str, Any]:
    """Substitute '$name' scalar references from design['params'] before MJCF emission."""
    params = design.get("params")
    if not isinstance(params, dict) or not params:
        return design

    def walk(val: Any) -> Any:
        if isinstance(val, str) and len(val) > 1 and val.startswith("$"):
            key = val[1:]
            if key in params:
                return params[key]
            return val
        if isinstance(val, list):
            return [walk(x) for x in val]
        if isinstance(val, dict):
            return {k: (v if k == "params" else walk(v)) for k, v in val.items()}
        return val

    return walk(design)


def _adf1_design_xml(
    slot: int,
    machine_id: str,
    design: dict[str, Any],
    pos_zup: tuple[float, float, float],
    heading_rad: float = 0.0,
    links_physics: list[dict[str, Any]] | None = None,
) -> tuple[str, str, MachineModelSpec]:
    """Build MuJoCo Z-up body tree & actuators from an `adf/1` design JSON in exact actuatedJoints order."""
    design = _resolve_adf1_params(design)
    p = f"r{slot}_"
    links = design.get("links") or []
    joints = design.get("joints") or []
    components = design.get("components") or []
    physics_by_link = {
        lp["id"]: lp
        for lp in (links_physics or [])
        if isinstance(lp, dict) and isinstance(lp.get("id"), str)
    }

    link_map = {lk["id"]: lk for lk in links}
    root_link = next((lk for lk in links if lk.get("root")), links[0])
    children_by_parent: dict[str, list[dict[str, Any]]] = {lk["id"]: [] for lk in links}
    for j in joints:
        children_by_parent.setdefault(j["parent"], []).append(j)

    # Identify scoop/lidar/tool/drill specs and damper build plan from components
    lidar_link = next((c["link"] for c in components if c.get("type") == "lidar"), root_link["id"])
    wheel_joints = {c.get("joint") for c in components if c.get("type") == "wheel_drive"}
    scoop_spec = extract_scoop_spec(design, p, _extract_cad_primitives)
    drill_specs = extract_drill_specs(design, p)
    scoop_link = scoop_spec.link_id if scoop_spec is not None else None
    drill_joints = {d.joint_name[len(p):] for d in drill_specs}
    wheel_contact = _wheel_contact_attrs_by_link(components)
    damper_plan = extract_design_dampers(design, p)
    auto_damping_map = compute_sprung_auto_damping(
        design,
        physics_by_link,
        mode_a_joint_ids=damper_plan.mode_a_joint_ids,
        extract_prims_fn=_extract_cad_primitives,
    )
    tool_links = excavation_tool_link_ids(design, scoop=scoop_spec, drills=drill_specs)

    qw = math.cos(0.5 * heading_rad)
    qz = math.sin(0.5 * heading_rad)

    def emit_body(link_id: str, parent_joint: dict[str, Any] | None = None, indent: int = 4) -> str:
        lk = link_map[link_id]
        pad = " " * indent
        joint_pos_zup = (0.0, 0.0, 0.0)
        joint_axis_zup = (0.0, 0.0, 1.0)
        if parent_joint is None:
            bpos = pos_zup
            bquat = (qw, 0.0, 0.0, qz)
        else:
            # Mirror shared/export/mjcf.js: T_rel = T_parent_j * inv(T_child_j)
            ppos = parent_joint.get("parent_pos") or [0.0, 0.0, 0.0]
            prot = parent_joint.get("parent_rot") or [0.0, 0.0, 0.0]
            cpos = parent_joint.get("child_pos") or [0.0, 0.0, 0.0]
            crot = parent_joint.get("child_rot") or [0.0, 0.0, 0.0]
            qp = _euler_deg_to_quat_wxyz(prot)
            qc = _euler_deg_to_quat_wxyz(crot)
            q_rel_adf = _quat_mul(qp, _quat_conj(qc))
            offset_adf = _quat_rotate_vec(q_rel_adf, (float(cpos[0]), float(cpos[1]), float(cpos[2])))
            rel_pos_adf = (
                float(ppos[0]) - offset_adf[0],
                float(ppos[1]) - offset_adf[1],
                float(ppos[2]) - offset_adf[2],
            )
            bpos = adf_vec_to_zup(rel_pos_adf)
            bquat = adf_quat_to_zup(q_rel_adf)
            joint_pos_zup = adf_vec_to_zup(cpos)
            raw_axis = parent_joint.get("axis") or [0.0, 1.0, 0.0]
            axis_in_child_adf = _quat_rotate_vec(qc, (float(raw_axis[0]), float(raw_axis[1]), float(raw_axis[2])))
            joint_axis_zup = adf_vec_to_zup(axis_in_child_adf)
        lines = [
            f'{pad}<body name="{p}{link_id}" pos="{bpos[0]:.6f} {bpos[1]:.6f} {bpos[2]:.6f}" quat="{bquat[0]:.6f} {bquat[1]:.6f} {bquat[2]:.6f} {bquat[3]:.6f}">'
        ]
        inertial_line = _inertial_xml_from_link_physics(physics_by_link.get(link_id), pad)
        if inertial_line:
            lines.append(inertial_line)
        if parent_joint is None:
            lines.append(f'{pad}  <freejoint name="{p}root"/>')
            lines.append(f'{pad}  <site name="{p}imu_site" pos="0 0 0.1" size="0.03"/>')
        else:
            jtype = parent_joint["type"]
            if jtype != "fixed":
                jid = parent_joint["id"]
                mj_type = "slide" if jtype == "prismatic" else "hinge"
                lim_attr = ""
                if jtype in ("revolute", "prismatic") and parent_joint.get("limits"):
                    scale = 1.0 if jtype == "prismatic" else DEG_TO_RAD
                    lo, hi = parent_joint["limits"][0] * scale, parent_joint["limits"][1] * scale
                    lim_attr = f' limited="true" range="{lo:.6f} {hi:.6f}"'
                j_attrs = _passive_joint_attrs(
                    parent_joint,
                    auto_damping=auto_damping_map.get(jid),
                    damping_add=damper_plan.joint_damping_add.get(jid, 0.0),
                    stiffness_add=damper_plan.joint_stiffness_add.get(jid, 0.0),
                    has_mode_a_damper=(jid in damper_plan.mode_a_joint_ids),
                )
                lines.append(
                    f'{pad}  <joint name="{p}{jid}" type="{mj_type}" '
                    f'pos="{joint_pos_zup[0]:.6f} {joint_pos_zup[1]:.6f} {joint_pos_zup[2]:.6f}" '
                    f'axis="{joint_axis_zup[0]:.6f} {joint_axis_zup[1]:.6f} {joint_axis_zup[2]:.6f}" '
                    f'{j_attrs}{lim_attr}/>'
                )
        for site_xml in damper_plan.sites_by_link.get(link_id, ()):
            lines.append(f"{pad}  {site_xml}")
        bm_attrs = TOOL_CONTACT_ATTRS if link_id in tool_links else REGULAR_CONTACT_ATTRS
        for si, solid in enumerate(lk.get("solids") or []):
            sname = f"{p}{link_id}_s{si}"
            for gxml in _adf1_solid_geoms_xml(sname, solid, wheel_contact.get(link_id), bm_attrs):
                lines.append(f"{pad}  {gxml}")
        for child_j in children_by_parent.get(link_id, []):
            lines.append(emit_body(child_j["child"], child_j, indent + 2))
        lines.append(f"{pad}</body>")
        return "\n".join(lines)

    body_xml = emit_body(root_link["id"])

    # Emit actuators in exact actuatedJoints(design) order (M3)
    act_lines: list[str] = []
    actuators: list[ActuatorSpec] = []
    for slot_idx, j in enumerate([x for x in joints if x.get("actuator")]):
        a = j["actuator"]
        mode = a["mode"]
        power_w = float(a["power_w"])
        is_lin = j["type"] == "prismatic"
        default_eff = power_w * 2.0 if is_lin else power_w / 10.0
        max_effort = float(a.get("max_effort", default_eff))
        kv_raw = float(a.get("damping", 0.0))
        kv = kv_raw if (mode != "velocity" or kv_raw > 0.0) else 1.0
        kp = float(a.get("stiffness", 0.0))
        gear = float(a.get("gear_ratio", 1.0))
        jname = f"{p}{j['id']}"
        aname = f"{p}a_{j['id']}"
        if mode == "velocity":
            act_lines.append(
                f'    <velocity name="{aname}" joint="{jname}" kv="{kv:.6f}" gear="{gear:.6f}" '
                f'forcelimited="true" forcerange="{-max_effort:.6f} {max_effort:.6f}"/>'
            )
        elif mode == "position":
            act_lines.append(
                f'    <position name="{aname}" joint="{jname}" kp="{kp:.6f}" kv="{kv:.6f}" gear="{gear:.6f}" '
                f'forcelimited="true" forcerange="{-max_effort:.6f} {max_effort:.6f}"/>'
            )
        else:
            act_lines.append(
                f'    <motor name="{aname}" joint="{jname}" gear="{gear:.6f}" '
                f'forcelimited="true" forcerange="{-max_effort:.6f} {max_effort:.6f}"/>'
            )
        role = "generic"
        if j["id"] in drill_joints:
            role = "drill"
        elif j["id"] in wheel_joints or "wheel" in j["id"]:
            ppos = j.get("parent_pos") or [0, 0, 0]
            role = "wheel_l" if ppos[2] <= 0 else "wheel_r"
        elif "scoop" in j["id"]:
            role = "arm_scoop"
        elif "arm" in j["id"] or "boom" in j["id"]:
            role = "arm_boom"
        limits_si = None
        if j.get("limits"):
            sc = 1.0 if is_lin else DEG_TO_RAD
            limits_si = (j["limits"][0] * sc, j["limits"][1] * sc)
        actuators.append(
            ActuatorSpec(
                name=aname,
                index=-1,
                slot=slot_idx,
                mode=mode,
                joint_name=jname,
                joint_type=j["type"],
                power_w=power_w,
                max_effort=max_effort,
                kv=kv,
                kp=kp,
                gear=gear,
                role=role,
                limits_si=limits_si,
            )
        )

    link_ids = [lk["id"] for lk in links]
    spec = MachineModelSpec(
        machine_id=machine_id,
        slot=slot,
        prefix=p,
        root_body_name=f"{p}{root_link['id']}",
        root_joint_name=f"{p}root",
        link_ids=link_ids,
        link_body_names=[f"{p}{lid}" for lid in link_ids],
        actuators=actuators,
        scoop_body_name=f"{p}{scoop_link}" if scoop_link else None,
        lidar_body_name=f"{p}{lidar_link}" if lidar_link else f"{p}{root_link['id']}",
        equality_xml=_adf1_equality_xml(design, p),
        dampers=damper_plan.specs,
        tendon_xml=damper_plan.tendon_xml,
        scoop=scoop_spec,
        drills=drill_specs,
        hopper_capacity_kg=extract_hopper_capacity_kg(design),
    )
    return body_xml, "\n".join(act_lines), spec


def _voxel_boxes_xml(voxels: Sequence[dict[str, Any]]) -> str:
    """Emit static MuJoCo box colliders for site_voxels (in group=1)."""
    lines: list[str] = []
    for idx, v in enumerate(voxels):
        # Accept either {min:[x,y,z], max:[x,y,z]} in ADF Y-up or {pos:[x,y,z], size:[x,y,z]}
        if "min" in v and "max" in v:
            bmin, bmax = v["min"], v["max"]
            center_adf = [0.5 * (bmin[i] + bmax[i]) for i in range(3)]
            size_adf = [max(0.05, abs(bmax[i] - bmin[i])) for i in range(3)]
        else:
            center_adf = v.get("pos", [0.0, 0.5, 0.0])
            size_adf = v.get("size", [1.0, 1.0, 1.0])
        pos_z = adf_vec_to_zup(center_adf)
        hx, hy, hz = size_adf[0] * 0.5, size_adf[2] * 0.5, size_adf[1] * 0.5
        lines.append(
            f'    <geom name="voxel_{idx}" type="box" pos="{pos_z[0]:.6f} {pos_z[1]:.6f} {pos_z[2]:.6f}" '
            f'size="{hx:.5f} {hy:.5f} {hz:.5f}" group="{VOXEL_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="0.9 0.01 0.001"/>'
        )
    return "\n".join(lines)


def _rocks_xml(rocks: Sequence[dict[str, Any]]) -> str:
    """Static stone colliders (group 1): ellipsoids, or boxes for slabs (kind 2), as rocks.js draws them."""
    lines: list[str] = []
    for idx, r in enumerate(rocks):
        pos_z = adf_vec_to_zup(r["pos"])
        q = adf_quat_to_zup(_euler_xyz_rad_to_quat_wxyz(r["euler_xyz"]))
        rx, ry, rz = r["radii"]
        # Local ADF axes (x, y, z) are Z-up local (x, -z, y) under the same similarity transform.
        gtype = "box" if r["kind"] == 2 else "ellipsoid"
        fr = _friction_for(r["material"], ROCK_FRICTION)
        lines.append(
            f'    <geom name="rock_{idx}" type="{gtype}" pos="{pos_z[0]:.6f} {pos_z[1]:.6f} {pos_z[2]:.6f}" '
            f'quat="{q[0]:.6f} {q[1]:.6f} {q[2]:.6f} {q[3]:.6f}" size="{rx:.5f} {rz:.5f} {ry:.5f}" '
            f'group="{VOXEL_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="{fr}"/>'
        )
    return "\n".join(lines)


def _sdf_pieces_xml(pieces: Sequence[np.ndarray], friction: Sequence[str]) -> tuple[str, str]:
    """Mesh assets and static geoms (group 1) for the convex SDF pieces, vertices in world Z-up."""
    assets: list[str] = []
    geoms: list[str] = []
    for idx, (pts, fr) in enumerate(zip(pieces, friction)):
        vtx = " ".join(f"{v:.5f}" for v in pts.ravel().tolist())
        assets.append(f'    <mesh name="sdf_{idx}" vertex="{vtx}"/>')
        geoms.append(f'    <geom name="sdf_{idx}" type="mesh" mesh="sdf_{idx}" group="{VOXEL_GEOM_GROUP}" friction="{fr}"/>')
    return "\n".join(assets), "\n".join(geoms)


def normalize_parked(parked: Sequence[Any] | None) -> list[dict[str, Any]]:
    """Parked-vehicle proxies as the builder reads them; malformed ones are dropped, never thrown on.

    Each is `{ id, pos: [x, z] | [x, y, z] (ADF metres, the footprint centre), heading (deg about
    +Y), size: [length_x, height_y, width_z] (full metres) }`. Without a y the box stands on the
    ground under its footprint.
    """
    out: list[dict[str, Any]] = []
    for p in parked or ():
        if len(out) >= MAX_PARKED_PROXIES:
            break
        if not isinstance(p, dict):
            continue
        pos = p.get("pos")
        if not isinstance(pos, (list, tuple)) or len(pos) not in (2, 3):
            continue
        try:
            pos_f = [float(v) for v in pos]
            size = [float(v) for v in (p.get("size") or ())]
            heading = float(p.get("heading", 0.0) or 0.0)
        except (TypeError, ValueError):
            continue
        if len(size) != 3 or not all(math.isfinite(v) for v in (*pos_f, *size, heading)):
            continue
        half = [min(PARKED_MAX_HALF_M, max(PARKED_MIN_HALF_M, 0.5 * v)) for v in size]
        out.append({
            "id": str(p.get("id") or f"parked-{len(out)}"),
            "x": pos_f[0],
            "y": pos_f[1] if len(pos_f) == 3 else None,
            "z": pos_f[-1],
            "heading_rad": heading * DEG_TO_RAD,
            "half": half,
        })
    return out


def _parked_xml(parked: Sequence[dict[str, Any]], terrain: TerrainPatch) -> str:
    """Static boxes (one fixed body each) for parked vehicles, standing on the patch's ground."""
    lines: list[str] = []
    for idx, p in enumerate(parked):
        hx, hy_up, hz = p["half"]  # ADF half extents: length (x), height (y), width (z)
        x_zup, y_zup = p["x"], -p["z"]
        c, s_ = math.cos(p["heading_rad"]), math.sin(p["heading_rad"])
        if p["y"] is None:
            # The lowest and highest ground under the footprint (corners and centre).
            zs = [terrain.sample_surface_zup(x_zup, y_zup)]
            for sx in (-1.0, 1.0):
                for sz in (-1.0, 1.0):
                    lx, ly = sx * hx, sz * hz  # local Z-up (x forward, y left = -ADF z)
                    zs.append(terrain.sample_surface_zup(x_zup + c * lx - s_ * ly, y_zup + s_ * lx + c * ly))
            bottom = min(zs) - PARKED_SINK_M
            top = max(zs) + 2.0 * hy_up
        else:
            bottom = p["y"] - hy_up
            top = p["y"] + hy_up
        half_h = max(PARKED_MIN_HALF_M, 0.5 * (top - bottom))
        cz = bottom + half_h
        qw, qz = math.cos(0.5 * p["heading_rad"]), math.sin(0.5 * p["heading_rad"])
        lines.append(
            f'    <body name="parked_{idx}" pos="{x_zup:.6f} {y_zup:.6f} {cz:.6f}" quat="{qw:.6f} 0 0 {qz:.6f}">\n'
            f'      <geom name="parked_{idx}_box" type="box" size="{hx:.5f} {hz:.5f} {half_h:.5f}" '
            f'group="{PARKED_GEOM_GROUP}" {REGULAR_CONTACT_ATTRS} friction="0.8 0.01 0.001" rgba="0.6 0.6 0.6 1"/>\n'
            f'    </body>'
        )
    return "\n".join(lines)


def build_bubble_model(
    machines_cfg: Sequence[dict[str, Any]],
    terrain: TerrainPatch,
    *,
    dt_s: float = PHYSICS_DEFAULTS["dt_s"],
    integrator: str = PHYSICS_DEFAULTS["integrator"],
    parked: Sequence[Any] | None = None,
) -> BubbleModelBundle:
    """Compile a full MuJoCo 4.1 MjModel + MjData for a Mars physics bubble.

    Regular robot geoms and parked proxies use bitmask (3, 3) to collide with both ground and
    other vehicles; non-root, non-wheel excavation tool geoms use (2, 2) so scoops/drills breach
    terrain/SDF soil under resistive forces while preserving vehicle-to-vehicle collisions.
    """
    cx_zup, cy_zup = terrain.center_zup
    half = terrain.half_m
    base_z = 2.0  # thickness beneath z_min

    body_blocks: list[str] = []
    actuator_blocks: list[str] = []
    machine_specs: list[MachineModelSpec] = []

    for slot, cfg in enumerate(machines_cfg):
        mid = str(cfg.get("id") or f"machine-{slot}")
        pos_adf = cfg.get("pos") or [terrain.center_adf[0], None, terrain.center_adf[1]]
        if len(pos_adf) == 2:
            px_adf, pz_adf = float(pos_adf[0]), float(pos_adf[1])
            py_adf = None
        else:
            px_adf, py_adf, pz_adf = float(pos_adf[0]), pos_adf[1], float(pos_adf[2])
        x_zup, y_zup = px_adf, -pz_adf
        heading_deg = float(cfg.get("heading", 0.0))
        heading_rad = heading_deg * DEG_TO_RAD

        design = cfg.get("design")
        if isinstance(design, dict) and design.get("format") == "adf/1":
            resolved_design = _resolve_adf1_params(design)
            required_py = _adf1_required_spawn_y(resolved_design, terrain, px_adf, pz_adf, heading_rad)
            if py_adf is None:
                py_adf = required_py
            else:
                py_adf = max(float(py_adf), required_py - 0.015)
            z_zup = py_adf
            b_xml, a_xml, spec = _adf1_design_xml(
                slot, mid, resolved_design, (x_zup, y_zup, z_zup), heading_rad,
                links_physics=cfg.get("links_physics"),
            )
        else:
            # The top surface as sent: in an SDF-owned column the heightfield is pushed down under it.
            ground_z = terrain.sample_surface_zup(x_zup, y_zup)
            if py_adf is None:
                py_adf = ground_z + 0.62
            else:
                py_adf = max(float(py_adf), ground_z + 0.58)
            z_zup = py_adf
            b_xml, a_xml, spec = _default_rover_xml(slot, mid, (x_zup, y_zup, z_zup), heading_rad)

        spec.initial_battery_mj = float(cfg.get("battery_mJ", spec.initial_battery_mj))
        spec.initial_control_mode = str(cfg.get("control_mode", "stock_firmware"))
        spec.initial_pos_adf = (px_adf, py_adf, pz_adf)
        body_blocks.append(b_xml)
        actuator_blocks.append(a_xml)
        machine_specs.append(spec)

    voxels_xml = _voxel_boxes_xml(terrain.voxels)
    parked_list = normalize_parked(parked)
    if parked_list:
        # Only with proxies, so every other bubble keeps its XML and model_hash.
        body_blocks = [*body_blocks, _parked_xml(parked_list, terrain) + "\n"]
    # Last guard: a piece MuJoCo still refuses to hull is dropped rather than failing the
    # whole bubble (it is a sliver; _piece_ok should already have caught it).
    for _ in range(64):
        xml = _bubble_xml(
            terrain, body_blocks, actuator_blocks, voxels_xml, dt_s, integrator, cx_zup, cy_zup, half, base_z,
            equality_blocks=[s.equality_xml for s in machine_specs if s.equality_xml],
            tendon_blocks=[s.tendon_xml for s in machine_specs if s.tendon_xml],
        )
        try:
            model = mujoco.MjModel.from_xml_string(xml)
            break
        except ValueError as err:
            bad = re.search(r"mesh 'sdf_(\d+)'", str(err))
            if not bad or int(bad.group(1)) >= len(terrain.sdf_pieces):
                raise
            del terrain.sdf_pieces[int(bad.group(1))]
            del terrain.sdf_piece_friction[int(bad.group(1))]
    else:
        raise RuntimeError("too many SDF pieces rejected by MuJoCo")
    model.hfield_data[:] = terrain.normalized_hfield_data()
    data = mujoco.MjData(model)
    bundle = _finish_bundle(xml, model, data, terrain, machine_specs)
    bundle.parked_ids = [p["id"] for p in parked_list]
    return bundle


def _bubble_xml(
    terrain: TerrainPatch,
    body_blocks: Sequence[str],
    actuator_blocks: Sequence[str],
    voxels_xml: str,
    dt_s: float,
    integrator: str,
    cx_zup: float,
    cy_zup: float,
    half: float,
    base_z: float,
    equality_blocks: Sequence[str] = (),
    tendon_blocks: Sequence[str] = (),
) -> str:
    sdf_assets_xml, sdf_geoms_xml = _sdf_pieces_xml(terrain.sdf_pieces, terrain.sdf_piece_friction)
    # Joined so a patch without rocks or SDF pieces gives the same XML (and model_hash) as before.
    static_xml = "\n".join(x for x in (voxels_xml, _rocks_xml(terrain.rocks), sdf_geoms_xml) if x) if (terrain.rocks or sdf_geoms_xml) else voxels_xml
    hfield_asset = f'<hfield name="mars_terrain" nrow="{terrain.nrow}" ncol="{terrain.ncol}" size="{half:.6f} {half:.6f} {terrain.z_span:.6f} {base_z:.6f}"/>'
    if sdf_assets_xml:
        hfield_asset += "\n" + sdf_assets_xml

    xml = f"""<mujoco model="adf_mars_bubble">
  <compiler angle="radian" coordinate="local"/>
  <option integrator="{integrator}" timestep="{dt_s:.6f}" gravity="0 0 -{MARS_GRAVITY_MS2:.6f}" iterations="30" solver="Newton"/>
  <asset>
    {hfield_asset}
  </asset>
  <worldbody>
    <geom name="terrain_hf" type="hfield" hfield="mars_terrain" pos="{cx_zup:.6f} {cy_zup:.6f} {terrain.z_min:.6f}" group="{TERRAIN_GEOM_GROUP}" friction="1.0 0.02 0.002"/>
{static_xml}
{"".join(body_blocks)}
  </worldbody>
  <actuator>
{"".join(actuator_blocks)}
  </actuator>
</mujoco>
"""
    if tendon_blocks:
        td_xml = "  <tendon>\n" + "\n".join(tendon_blocks) + "\n  </tendon>\n"
        xml = xml.replace("</mujoco>\n", td_xml + "</mujoco>\n")
    if equality_blocks:
        # Only when a machine has couplings, so every other bubble keeps its XML and model_hash.
        eq_xml = "  <equality>\n" + "\n".join(equality_blocks) + "\n  </equality>\n"
        xml = xml.replace("</mujoco>\n", eq_xml + "</mujoco>\n")
    return xml


def _finish_bundle(
    xml: str,
    model: mujoco.MjModel,
    data: mujoco.MjData,
    terrain: TerrainPatch,
    machine_specs: list[MachineModelSpec],
) -> BubbleModelBundle:
    # Resolve actuator, damper, and excavation indices in compiled model
    for spec in machine_specs:
        for act in spec.actuators:
            aid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_ACTUATOR, act.name)
            if aid < 0:
                raise RuntimeError(f"Actuator {act.name} missing from compiled MuJoCo model")
            act.index = int(aid)
    resolve_damper_ids(model, machine_specs)
    resolve_excavation_ids(model, machine_specs)

    mujoco.mj_forward(model, data)

    terrain_hash = terrain.compute_hash()
    mh = hashlib.sha256()
    mh.update(xml.encode("utf-8"))
    mh.update(terrain_hash.encode("utf-8"))
    model_hash = f"sha256:{mh.hexdigest()}"

    return BubbleModelBundle(
        xml=xml,
        model=model,
        data=data,
        terrain=terrain,
        machines=machine_specs,
        model_hash=model_hash,
        terrain_patch_hash=terrain_hash,
    )
