"""Fast 20 Hz 32-ray lidar for MuJoCo 4.1 Mars physics bubbles.

Combines:
1. Direct numpy-vectorized heightmap marching for terrain hits (avoiding slow
   MuJoCo heightfield `mj_ray`).
2. MuJoCo `mj_ray` with `geomgroup` excluding the terrain heightfield group (group 2)
   for non-terrain bodies (robots, site_voxels boxes, obstacles).
"""

from __future__ import annotations

import math

import mujoco
import numpy as np

from mjcf_builder import TERRAIN_GEOM_GROUP, TerrainPatch

# Include groups 0 (robots/obstacles) and 1 (voxel boxes); exclude group 2 (terrain hfield).
NON_TERRAIN_GEOMGROUP = np.array(
    [1 if g != TERRAIN_GEOM_GROUP and g < 2 else 0 for g in range(6)],
    dtype=np.uint8,
)


class FastLidar:
    """32-ray 20 Hz lidar using direct heightmap ray marching + non-terrain mj_ray."""

    def __init__(
        self,
        num_rays: int = 32,
        max_range_m: float = 30.0,
        min_range_m: float = 0.35,
        pitch_rad: float = -0.08,
        march_step_m: float = 0.40,
        refine_iters: int = 6,
    ) -> None:
        self.num_rays = int(num_rays)
        self.max_range_m = float(max_range_m)
        self.min_range_m = float(min_range_m)
        self.pitch_rad = float(pitch_rad)
        self.march_step_m = float(march_step_m)
        self.refine_iters = int(refine_iters)

        angles = np.linspace(0.0, 2.0 * math.pi, self.num_rays, endpoint=False, dtype=np.float64)
        cp = math.cos(self.pitch_rad)
        sp = math.sin(self.pitch_rad)
        # Local unit ray directions in MuJoCo Z-up body frame (+X forward, +Y left, +Z up)
        self.local_dirs = np.stack([cp * np.cos(angles), cp * np.sin(angles), np.full_like(angles, sp)], axis=1)
        self._steps = np.arange(self.min_range_m, self.max_range_m + 1e-9, self.march_step_m, dtype=np.float64)

    def _march_terrain(
        self,
        origin_zup: np.ndarray,
        world_dirs: np.ndarray,
        terrain: TerrainPatch,
    ) -> np.ndarray:
        """Vectorized coarse march + binary refinement against the terrain heightmap."""
        n = world_dirs.shape[0]
        t_vals = self._steps  # (S,)
        # Ray sample coordinates: (N, S)
        px = origin_zup[0] + world_dirs[:, 0:1] * t_vals[None, :]
        py = origin_zup[1] + world_dirs[:, 1:2] * t_vals[None, :]
        pz = origin_zup[2] + world_dirs[:, 2:3] * t_vals[None, :]

        # Keep samples inside terrain patch bounds
        cx, cy = terrain.center_zup
        half = terrain.half_m
        in_patch = (
            (px >= cx - half) & (px <= cx + half) & (py >= cy - half) & (py <= cy + half)
        )
        hz = terrain.sample_heights_zup_vec(px, py)
        hit_mask = in_patch & (pz <= hz)

        has_hit = np.any(hit_mask, axis=1)
        out = np.full(n, self.max_range_m, dtype=np.float64)
        if not np.any(has_hit):
            return out

        first_idx = np.argmax(hit_mask[has_hit], axis=1)
        hit_indices = np.nonzero(has_hit)[0]
        hi = t_vals[first_idx].copy()
        lo = np.where(first_idx > 0, t_vals[np.maximum(0, first_idx - 1)], self.min_range_m)

        dirs_h = world_dirs[hit_indices]
        for _ in range(self.refine_iters):
            mid = 0.5 * (lo + hi)
            mx = origin_zup[0] + dirs_h[:, 0] * mid
            my = origin_zup[1] + dirs_h[:, 1] * mid
            mz = origin_zup[2] + dirs_h[:, 2] * mid
            mhz = terrain.sample_heights_zup_vec(mx, my)
            below = mz <= mhz
            hi = np.where(below, mid, hi)
            lo = np.where(below, lo, mid)

        out[hit_indices] = hi
        return out

    def scan(
        self,
        model: mujoco.MjModel,
        data: mujoco.MjData,
        terrain: TerrainPatch,
        origin_zup: np.ndarray,
        rot_mat_3x3: np.ndarray,
        exclude_body_id: int = -1,
    ) -> np.ndarray:
        """Compute 32 ray distances combining heightmap march + non-terrain mj_ray."""
        world_dirs = self.local_dirs @ rot_mat_3x3.T
        norms = np.linalg.norm(world_dirs, axis=1, keepdims=True)
        world_dirs = world_dirs / np.maximum(norms, 1e-12)

        # 1. Fast vectorized terrain heightmap march (zero heightfield mj_ray calls!)
        ranges = self._march_terrain(origin_zup, world_dirs, terrain)

        # 2. Fast MuJoCo raycast against non-terrain bodies only (group 0 & 1; excludes group 2)
        pnt = np.ascontiguousarray(origin_zup, dtype=np.float64)
        geomid = np.zeros(1, dtype=np.int32)
        for i in range(self.num_rays):
            vec = np.ascontiguousarray(world_dirs[i], dtype=np.float64)
            dist = mujoco.mj_ray(
                model,
                data,
                pnt,
                vec,
                NON_TERRAIN_GEOMGROUP,
                1,  # flg_static=1 (includes static voxel boxes in group 1)
                exclude_body_id,
                geomid,
            )
            if 0.0 <= dist < ranges[i]:
                ranges[i] = dist

        return np.clip(ranges, self.min_range_m, self.max_range_m).astype(np.float32)
