"""Deterministic MuJoCo 4.1 MJCF scene builder for persistent Mars physics bubbles.

Generates:
- 64m x 64m terrain heightfield (`group="2"` so lidar can skip slow heightfield `mj_ray`)
- `site_voxels` collider boxes (`group="1"`)
- Articulated Mars robots in MuJoCo Z-up frame (`<compiler angle="radian">`,
  `<option integrator="implicitfast" timestep="0.004" gravity="0 0 -3.721"/>`)
- Deterministic SHA-256 `model_hash` and `terrain_patch_hash`
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass, field
from typing import Any, Sequence

import mujoco
import numpy as np

from protocol import (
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
    role: str = "generic"  # 'wheel_l' | 'wheel_r' | 'arm_boom' | 'arm_scoop' | 'generic'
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

    @property
    def half_m(self) -> float:
        return 0.5 * self.size_m

    @property
    def center_zup(self) -> tuple[float, float]:
        # ADF (x, z) -> Z-up (x, -z)
        return (self.center_adf[0], -self.center_adf[1])

    def sample_height_zup(self, x_zup: float, y_zup: float) -> float:
        """Bilinear height sample in MuJoCo Z-up world coordinates."""
        cx, cy = self.center_zup
        u = (x_zup - (cx - self.half_m)) / self.size_m * (self.ncol - 1)
        v = (y_zup - (cy - self.half_m)) / self.size_m * (self.nrow - 1)
        if u < 0.0:
            u = 0.0
        elif u > self.ncol - 1:
            u = float(self.ncol - 1)
        if v < 0.0:
            v = 0.0
        elif v > self.nrow - 1:
            v = float(self.nrow - 1)
        c0 = int(math.floor(u))
        r0 = int(math.floor(v))
        c1 = min(c0 + 1, self.ncol - 1)
        r1 = min(r0 + 1, self.nrow - 1)
        fu = u - c0
        fv = v - r0
        h00 = self.heights_m[r0, c0]
        h10 = self.heights_m[r0, c1]
        h01 = self.heights_m[r1, c0]
        h11 = self.heights_m[r1, c1]
        return float(
            (1.0 - fu) * (1.0 - fv) * h00
            + fu * (1.0 - fv) * h10
            + (1.0 - fu) * fv * h01
            + fu * fv * h11
        )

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

    def normalized_hfield_data(self) -> np.ndarray:
        """Return flattened float32 array in [0, 1] for MuJoCo model.hfield_data."""
        span = max(self.z_span, 1e-3)
        norm = np.clip((self.heights_m - self.z_min) / span, 0.0, 1.0)
        return norm.astype(np.float32).ravel()

    def carve_box_adf(self, bmin: Sequence[float], bmax: Sequence[float]) -> bool:
        """Lower heightmap cells inside an ADF Y-up box [min_x, min_y, min_z]..[max_x, max_y, max_z]."""
        cx, cy = self.center_zup
        x0, x1 = min(bmin[0], bmax[0]), max(bmin[0], bmax[0])
        # ADF Z -> Z-up Y = -Z
        y0, y1 = min(-bmax[2], -bmin[2]), max(-bmax[2], -bmin[2])
        target_h = float(min(bmin[1], bmax[1]))

        xs = np.linspace(cx - self.half_m, cx + self.half_m, self.ncol)
        ys = np.linspace(cy - self.half_m, cy + self.half_m, self.nrow)
        col_mask = (xs >= x0) & (xs <= x1)
        row_mask = (ys >= y0) & (ys <= y1)
        if not (np.any(col_mask) and np.any(row_mask)):
            return False
        sub = self.heights_m[np.ix_(row_mask, col_mask)]
        new_sub = np.minimum(sub, np.maximum(self.z_min, target_h))
        if np.array_equal(sub, new_sub):
            return False
        self.heights_m[np.ix_(row_mask, col_mask)] = new_sub
        return True

    def place_box_adf(self, bmin: Sequence[float], bmax: Sequence[float]) -> bool:
        """Raise heightmap cells inside an ADF Y-up box."""
        cx, cy = self.center_zup
        x0, x1 = min(bmin[0], bmax[0]), max(bmin[0], bmax[0])
        y0, y1 = min(-bmax[2], -bmin[2]), max(-bmax[2], -bmin[2])
        target_h = float(max(bmin[1], bmax[1]))

        xs = np.linspace(cx - self.half_m, cx + self.half_m, self.ncol)
        ys = np.linspace(cy - self.half_m, cy + self.half_m, self.nrow)
        col_mask = (xs >= x0) & (xs <= x1)
        row_mask = (ys >= y0) & (ys <= y1)
        if not (np.any(col_mask) and np.any(row_mask)):
            return False
        sub = self.heights_m[np.ix_(row_mask, col_mask)]
        new_sub = np.maximum(sub, np.minimum(self.z_min + self.z_span, target_h))
        if np.array_equal(sub, new_sub):
            return False
        self.heights_m[np.ix_(row_mask, col_mask)] = new_sub
        return True

    def compute_hash(self) -> str:
        h = hashlib.sha256()
        h.update(f"{self.center_adf[0]:.6f},{self.center_adf[1]:.6f},{self.size_m:.6f},{self.nrow},{self.ncol}".encode())
        h.update(np.ascontiguousarray(self.heights_m, dtype="<f8").tobytes())
        h.update(json.dumps(self.voxels, sort_keys=True, separators=(",", ":")).encode())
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


def build_terrain_patch(
    center_adf: Sequence[float] = (0.0, 0.0),
    *,
    size_m: float = DEFAULT_TERRAIN_SIZE_M,
    grid: int = DEFAULT_TERRAIN_GRID,
    heights: Sequence[Sequence[float]] | np.ndarray | None = None,
    terrain_kind: str = "flat",
    voxels: Sequence[dict[str, Any]] = (),
) -> TerrainPatch:
    """Create a deterministic 64m x 64m terrain heightmap + site_voxels patch."""
    cx, cz = float(center_adf[0]), float(center_adf[1])
    if heights is not None:
        arr = np.asarray(heights, dtype=np.float64)
        if arr.ndim != 2 or arr.shape[0] < 2 or arr.shape[1] < 2:
            raise ValueError("terrain heights must be a 2D array with shape >= (2, 2)")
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

    # Reserve generous headroom below/above for live excavation & berm placement
    z_min = float(np.min(arr)) - 4.0
    z_max = float(np.max(arr)) + 4.0
    z_span = max(8.0, z_max - z_min)
    return TerrainPatch(
        center_adf=(cx, cz),
        size_m=float(size_m),
        nrow=nrow,
        ncol=ncol,
        heights_m=arr.copy(),
        z_min=z_min,
        z_span=z_span,
        voxels=[dict(v) for v in voxels],
    )


def _euler_deg_to_quat_wxyz(rot_deg: Sequence[float]) -> tuple[float, float, float, float]:
    """Match shared/design.js XYZ intrinsic Euler degrees -> [w, x, y, z]."""
    rx, ry, rz = [float(a) * DEG_TO_RAD for a in rot_deg]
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
      <geom name="{p}chassis_box" type="box" size="0.95 0.52 0.20" group="{ROBOT_GEOM_GROUP}" friction="0.8 0.01 0.001" rgba="0.82 0.78 0.72 1"/>
      <site name="{p}imu_site" pos="0 0 0.15" size="0.03"/>
      <site name="{p}lidar_site" pos="0.75 0 0.35" size="0.04"/>

      <!-- 4 driven wheels (axis = +Y in Z-up, i.e., -Z in ADF; positive angular velocity rolls +X forward) -->
      <body name="{p}wheel_fl" pos="0.72 0.70 -0.22">
        <joint name="{p}j_wheel_fl" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_fl" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" friction="1.1 0.02 0.002"/>
      </body>
      <body name="{p}wheel_fr" pos="0.72 -0.70 -0.22">
        <joint name="{p}j_wheel_fr" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_fr" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" friction="1.1 0.02 0.002"/>
      </body>
      <body name="{p}wheel_rl" pos="-0.72 0.70 -0.22">
        <joint name="{p}j_wheel_rl" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_rl" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" friction="1.1 0.02 0.002"/>
      </body>
      <body name="{p}wheel_rr" pos="-0.72 -0.70 -0.22">
        <joint name="{p}j_wheel_rr" type="hinge" axis="0 1 0" damping="0.15" armature="0.25"/>
        <inertial pos="0 0 0" mass="14.0" diaginertia="0.60 1.05 0.60"/>
        <geom name="{p}g_wheel_rr" type="cylinder" size="0.35 0.13" zaxis="0 1 0" group="{ROBOT_GEOM_GROUP}" friction="1.1 0.02 0.002"/>
      </body>

      <!-- 2-DoF front excavator arm + scoop -->
      <body name="{p}arm_boom" pos="0.95 0 0.05">
        <joint name="{p}j_arm_boom" type="hinge" axis="0 1 0" limited="true" range="-0.85 1.15" damping="1.5" armature="0.3"/>
        <inertial pos="0.45 0 0" mass="16.0" diaginertia="0.4 1.6 1.6"/>
        <geom name="{p}g_arm_boom" type="box" pos="0.45 0 0" size="0.48 0.08 0.07" group="{ROBOT_GEOM_GROUP}"/>
        <body name="{p}scoop_bucket" pos="0.92 0 0">
          <joint name="{p}j_scoop" type="hinge" axis="0 1 0" limited="true" range="-1.20 1.20" damping="1.0" armature="0.15"/>
          <inertial pos="0.18 0 -0.05" mass="10.0" diaginertia="0.3 0.5 0.5"/>
          <geom name="{p}g_scoop" type="box" pos="0.18 0 -0.05" size="0.22 0.34 0.12" group="{ROBOT_GEOM_GROUP}" friction="0.9 0.01 0.001"/>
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
    )
    return body_xml, act_xml, spec


def _adf1_solid_geom_xml(name: str, solid: dict[str, Any]) -> str:
    """Convert an adf/1 link solid primitive/CAD node to a MuJoCo geom in Z-up."""
    cad = solid.get("cad") or {}
    op = cad.get("op", "box")
    pos_adf = cad.get("pos") or [0.0, 0.0, 0.0]
    rot_deg = cad.get("rot") or [0.0, 0.0, 0.0]
    pos_z = adf_vec_to_zup(pos_adf)
    quat_z = adf_quat_to_zup(_euler_deg_to_quat_wxyz(rot_deg))
    pos_attr = f'pos="{pos_z[0]:.6f} {pos_z[1]:.6f} {pos_z[2]:.6f}" quat="{quat_z[0]:.6f} {quat_z[1]:.6f} {quat_z[2]:.6f} {quat_z[3]:.6f}"'

    if op in ("box", "wedge"):
        sz = cad.get("size") or [0.5, 0.2, 0.5]
        # ADF [x, y, z] -> Z-up half-sizes [x/2, z/2, y/2]
        hx, hy, hz = max(0.01, abs(sz[0]) * 0.5), max(0.01, abs(sz[2]) * 0.5), max(0.01, abs(sz[1]) * 0.5)
        return f'<geom name="{name}" type="box" size="{hx:.5f} {hy:.5f} {hz:.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}" friction="1.0 0.02 0.002"/>'
    if op == "cylinder":
        r = max(0.01, float(cad.get("radius", 0.3)))
        h = max(0.01, float(cad.get("height", 0.2))) * 0.5
        return f'<geom name="{name}" type="cylinder" size="{r:.5f} {h:.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}" friction="1.1 0.02 0.002"/>'
    if op == "capsule":
        r = max(0.01, float(cad.get("radius", 0.1)))
        h = max(0.01, float(cad.get("height", 0.4)) * 0.5 - r)
        return f'<geom name="{name}" type="capsule" size="{r:.5f} {max(0.01, h):.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}"/>'
    if op in ("sphere", "hemisphere"):
        r = max(0.01, float(cad.get("radius", 0.25)))
        return f'<geom name="{name}" type="sphere" size="{r:.5f}" {pos_attr} group="{ROBOT_GEOM_GROUP}"/>'
    # Fallback bounding box for shell/extrude/boolean/loft when no precomputed hulls provided
    return f'<geom name="{name}" type="box" size="0.45 0.35 0.15" {pos_attr} group="{ROBOT_GEOM_GROUP}" friction="0.9 0.02 0.002"/>'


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


def _adf1_design_xml(
    slot: int,
    machine_id: str,
    design: dict[str, Any],
    pos_zup: tuple[float, float, float],
    heading_rad: float = 0.0,
    links_physics: list[dict[str, Any]] | None = None,
) -> tuple[str, str, MachineModelSpec]:
    """Build MuJoCo Z-up body tree & actuators from an `adf/1` design JSON in exact actuatedJoints order."""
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

    # Identify scoop/lidar links from components
    scoop_link = next((c["link"] for c in components if c.get("type") == "scoop_edge"), None)
    lidar_link = next((c["link"] for c in components if c.get("type") == "lidar"), root_link["id"])
    wheel_joints = {c.get("joint") for c in components if c.get("type") == "wheel_drive"}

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
                mj_type = "slide" if jtype == "prismatic" else "hinge"
                jdamp = float(parent_joint.get("joint_damping", 0.1))
                lim_attr = ""
                if jtype in ("revolute", "prismatic") and parent_joint.get("limits"):
                    scale = 1.0 if jtype == "prismatic" else DEG_TO_RAD
                    lo, hi = parent_joint["limits"][0] * scale, parent_joint["limits"][1] * scale
                    lim_attr = f' limited="true" range="{lo:.6f} {hi:.6f}"'
                lines.append(
                    f'{pad}  <joint name="{p}{parent_joint["id"]}" type="{mj_type}" '
                    f'pos="{joint_pos_zup[0]:.6f} {joint_pos_zup[1]:.6f} {joint_pos_zup[2]:.6f}" '
                    f'axis="{joint_axis_zup[0]:.6f} {joint_axis_zup[1]:.6f} {joint_axis_zup[2]:.6f}" '
                    f'damping="{jdamp:.5f}" armature="0.2"{lim_attr}/>'
                )
        for si, solid in enumerate(lk.get("solids") or []):
            sname = f"{p}{link_id}_s{si}"
            lines.append(f"{pad}  {_adf1_solid_geom_xml(sname, solid)}")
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
        if j["id"] in wheel_joints or "wheel" in j["id"]:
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
            f'size="{hx:.5f} {hy:.5f} {hz:.5f}" group="{VOXEL_GEOM_GROUP}" friction="0.9 0.01 0.001"/>'
        )
    return "\n".join(lines)


def build_bubble_model(
    machines_cfg: Sequence[dict[str, Any]],
    terrain: TerrainPatch,
    *,
    dt_s: float = PHYSICS_DEFAULTS["dt_s"],
    integrator: str = PHYSICS_DEFAULTS["integrator"],
) -> BubbleModelBundle:
    """Compile a full MuJoCo 4.1 MjModel + MjData for a Mars physics bubble."""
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
        ground_z = terrain.sample_height_zup(x_zup, y_zup)
        if py_adf is None:
            py_adf = ground_z + 0.62
        else:
            py_adf = max(float(py_adf), ground_z + 0.58)
        z_zup = py_adf
        heading_deg = float(cfg.get("heading", 0.0))
        heading_rad = heading_deg * DEG_TO_RAD

        design = cfg.get("design")
        if isinstance(design, dict) and design.get("format") == "adf/1":
            b_xml, a_xml, spec = _adf1_design_xml(
                slot, mid, design, (x_zup, y_zup, z_zup), heading_rad,
                links_physics=cfg.get("links_physics"),
            )
        else:
            b_xml, a_xml, spec = _default_rover_xml(slot, mid, (x_zup, y_zup, z_zup), heading_rad)

        spec.initial_battery_mj = float(cfg.get("battery_mJ", spec.initial_battery_mj))
        spec.initial_control_mode = str(cfg.get("control_mode", "stock_firmware"))
        spec.initial_pos_adf = (px_adf, py_adf, pz_adf)
        body_blocks.append(b_xml)
        actuator_blocks.append(a_xml)
        machine_specs.append(spec)

    voxels_xml = _voxel_boxes_xml(terrain.voxels)

    xml = f"""<mujoco model="adf_mars_bubble">
  <compiler angle="radian" coordinate="local"/>
  <option integrator="{integrator}" timestep="{dt_s:.6f}" gravity="0 0 -{MARS_GRAVITY_MS2:.6f}" iterations="30" solver="Newton"/>
  <asset>
    <hfield name="mars_terrain" nrow="{terrain.nrow}" ncol="{terrain.ncol}" size="{half:.6f} {half:.6f} {terrain.z_span:.6f} {base_z:.6f}"/>
  </asset>
  <worldbody>
    <geom name="terrain_hf" type="hfield" hfield="mars_terrain" pos="{cx_zup:.6f} {cy_zup:.6f} {terrain.z_min:.6f}" group="{TERRAIN_GEOM_GROUP}" friction="1.0 0.02 0.002"/>
{voxels_xml}
{"".join(body_blocks)}
  </worldbody>
  <actuator>
{"".join(actuator_blocks)}
  </actuator>
</mujoco>
"""

    model = mujoco.MjModel.from_xml_string(xml)
    model.hfield_data[:] = terrain.normalized_hfield_data()
    data = mujoco.MjData(model)

    # Resolve actuator indices in model
    for spec in machine_specs:
        for act in spec.actuators:
            aid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_ACTUATOR, act.name)
            if aid < 0:
                raise RuntimeError(f"Actuator {act.name} missing from compiled MuJoCo model")
            act.index = int(aid)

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
