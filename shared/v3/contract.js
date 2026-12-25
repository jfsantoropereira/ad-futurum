// Frozen V3 design & physics seam contract (`adf/1`).
// Backward-compatible with `adf/0` (`shared/design.js`). Shared across all V3
// workstreams (CAD/USD/STEP export, MuJoCo physics bubbles, structural & thermal
// physics, and methalox propulsion) so parallel PRs stay cleanly decoupled.
//
// Units & Frames (H1):
// - Authoring JSON (`adf/1`):
//   * All `*rot` fields: degrees, XYZ intrinsic Euler (matching `eulerToMatrix` in `shared/design.js`).
//   * `revolute` `limits` and `stowed_q`: degrees; `continuous` `stowed_q`: degrees.
//   * `prismatic` `limits` and `stowed_q`: metres.
//   * `actuator.stiffness` / `actuator.damping`: SI per radian (N·m/rad, N·m·s/rad) for rotary,
//     or SI per metre (N/m, N·s/m) for prismatic. `actuator.damping` is ALWAYS the actuator servo
//     velocity gain `kv`, never passive joint damping (`joint.joint_damping`).
//   * `actuator.max_effort`: N·m (rotary) or N (prismatic). `actuator.power_w`: W.
//   * `joint_stiffness`: N·m/rad (rotary) or N/m (prismatic); `springref`: degrees (rotary) or
//     metres (prismatic); `armature`, `joint_damping`: SI. `equality[].polycoef`: runtime SI.
//   * `wheel_drive.tire_stiffness` / `tire_damping`: emitted as MuJoCo direct solref `[-k, -b]`.
// - Runtime (MJCF `<compiler angle="radian">`, 88B ctrl frame, receipts, pose stream):
//   * Radians, rad/s, N·m (rotary) and m, m/s, N (prismatic).
//   * USD exporter emits joint limits in degrees and USD DriveAPI gains = SI * (PI / 180) for rotary.
// - Frames:
//   * All contract-visible positions/quaternions stay in ADF Y-up (+X east/forward, +Y up, +Z south/right),
//     quaternions `[w, x, y, z]`. Exporters and the MuJoCo worker convert internally via `ADF_TO_ZUP`.

import { MATERIALS, MOTOR, ISRU_APPARATUS } from '../materials.js';
import { LIMITS as ADF0_LIMITS, STRUCTURAL, FUNCTIONAL, eulerToMatrix } from '../design.js';

export const ADF1_FORMAT = 'adf/1';
export const SUPPORTED_FORMATS = Object.freeze(['adf/0', 'adf/1']);

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;

export const ADF1_LIMITS = Object.freeze({
  max_links: 64,
  max_actuators: 16,
  max_solids: ADF0_LIMITS.max_parts, // 600 total solids/ops across expanded links
  max_cad_depth: 16,
  max_sketch_segments: 128,
  max_loft_sections: 8,
  max_params: 64,
  cad_timeout_ms: 5000,
  max_hull_count: 12,
  max_hull_verts: 32,
  min_dim: ADF0_LIMITS.min_dim,
  max_dim: ADF0_LIMITS.max_dim,
  max_name: ADF0_LIMITS.max_name,
  max_power_w: 5e7,
  max_effort_nm: 5e5,
  max_effort_n: 5e6,
  max_gear_ratio: 1000,
  max_equalities: 32,
});

// Stage 2 suspension & linkage schema (V35_CONTRACT 2.1).
// `equality` entries close kinematic loops or couple joints; they map 1:1 onto MuJoCo `<equality>`.
// `polycoef` is passed through in runtime SI units (rad for rotary, m for prismatic), so a
// rocker-bogie differential `[0, -1, 0, 0, 0]` reads the same in authoring JSON and in MJCF.
export const EQUALITY_TYPES = Object.freeze(['connect', 'joint', 'weld']);
// Mars regolith tyre contact `[sliding, torsional, rolling]` (MuJoCo geom friction order).
export const DEFAULT_WHEEL_FRICTION = Object.freeze([0.85, 0.02, 0.015]);
// Tyre contact impedance used whenever `tire_stiffness` / `tire_damping` make a wheel compliant.
export const TIRE_SOLIMP = Object.freeze([0.9, 0.95, 0.001, 0.5, 2]);

/**
 * Expand a `wheel_drive.friction` value (number or `[s, t, r]`) to `[sliding, torsional, rolling]`.
 * A bare number replaces only the sliding coefficient.
 */
export function normalizeWheelFriction(friction) {
  if (typeof friction === 'number' && Number.isFinite(friction)) {
    return [friction, DEFAULT_WHEEL_FRICTION[1], DEFAULT_WHEEL_FRICTION[2]];
  }
  if (Array.isArray(friction) && friction.length === 3 && friction.every((v) => Number.isFinite(v))) {
    return [...friction];
  }
  return [...DEFAULT_WHEEL_FRICTION];
}

// MuJoCo reads a direct-form solref per unit of effective constraint mass (1/s^2, 1/s), and its
// reference acceleration is explicit in the step: at the 4 ms bubble timestep a tyre stiffer than
// ~2e4 or damped above ~1/dt diverges (measured on MuJoCo 4.1). These caps equal MuJoCo's own
// `refsafe` floor for the standard form (timeconst >= 2 dt, dmax 0.95, critical damping).
export const TIRE_SOLREF_LIMITS = Object.freeze({ max_stiffness: 17000, max_damping: 260 });

/**
 * MuJoCo direct-form contact `solref` `[-stiffness, -damping]` for a compliant tyre, or null when
 * neither field is set. MuJoCo takes the element-wise minimum of two direct solrefs and prefers a
 * direct solref over the terrain's default time-constant form, so the tyre value always applies.
 * A missing half of the pair defaults to critical damping (b = 2 sqrt(k), k = (b / 2)^2).
 * `clamp` (default) caps the pair at `TIRE_SOLREF_LIMITS` so a bubble can never blow up;
 * metadata exporters pass `clamp: false` to keep the authored values.
 */
export function tireSolref(tireStiffness, tireDamping, { clamp = true } = {}) {
  const hasK = typeof tireStiffness === 'number' && Number.isFinite(tireStiffness) && tireStiffness > 0;
  const hasB = typeof tireDamping === 'number' && Number.isFinite(tireDamping) && tireDamping > 0;
  if (!hasK && !hasB) return null;
  let k = hasK ? tireStiffness : (tireDamping / 2) ** 2;
  let b = hasB ? tireDamping : 2 * Math.sqrt(tireStiffness);
  if (clamp) {
    k = Math.min(k, TIRE_SOLREF_LIMITS.max_stiffness);
    b = Math.min(b, TIRE_SOLREF_LIMITS.max_damping);
  }
  return [-k, -b];
}

// Wave 2 frozen constants: suspension auto-damping, attachable/tunable dampers, ground-breaching
// digging, and cylindrical drill bores.
export const DEFAULT_SUSPENSION_DAMPING_RATIO = 0.65;

export const DAMPER_LIMITS = Object.freeze({
  max_damping: 5000,       // N·s/m (linear/tendon) or N·m·s/rad (rotary)
  max_stiffness: 50000,    // N/m (tendon) or N·m/rad (rotary)
  max_rest_length_m: 12,
  max_per_design: 32,
});

export const DRILL_LIMITS = Object.freeze({
  min_radius_m: 0.04,
  max_radius_m: 0.50,
  default_radius_m: 0.125,
  min_length_m: 0.25,
  max_length_m: 4.0,
  default_length_m: 0.80,
});

export const DIG_BREACH_DEFAULTS = Object.freeze({
  min_breach_m: 0.03,      // cutting edge must physically penetrate >= 3 cm below surface
  max_bite_depth_m: 0.22,
  min_sweep_speed_mps: 0.04,
  min_drill_rpm: 15,
  soil_resistance_n_per_m: 1400, // resistive force per metre of penetration/drag
});

// Proper right-handed rotation (+90° around +X) mapping ADF Y-up (+X east, +Y up, +Z south)
// to MuJoCo / OpenUSD Z-up (+X east, +Y north = -Z_adf, +Z up = +Y_adf).
export const ADF_TO_ZUP = Object.freeze({
  matrix3: Object.freeze([1, 0, 0, 0, 0, -1, 0, 1, 0]),
  quat_wxyz: Object.freeze([Math.SQRT1_2, Math.SQRT1_2, 0, 0]),
});

export const ZUP_TO_ADF = Object.freeze({
  matrix3: Object.freeze([1, 0, 0, 0, 0, 1, 0, -1, 0]),
  quat_wxyz: Object.freeze([Math.SQRT1_2, -Math.SQRT1_2, 0, 0]),
});

const noNegZero = (x) => (x === 0 ? 0 : x);

export function adfVecToZUp(v) {
  return [noNegZero(v[0]), noNegZero(-v[2]), noNegZero(v[1])];
}

export function zUpVecToAdf(v) {
  return [noNegZero(v[0]), noNegZero(v[2]), noNegZero(-v[1])];
}

// Similarity transform of body orientation quaternion `[w, x, y, z]` when both local
// and world axes rotate by `ADF_TO_ZUP` (identity stays identity; composition preserved).
export function adfQuatToZUp(q) {
  return [noNegZero(q[0]), noNegZero(q[1]), noNegZero(-q[3]), noNegZero(q[2])];
}

export function zUpQuatToAdf(q) {
  return [noNegZero(q[0]), noNegZero(q[1]), noNegZero(q[3]), noNegZero(-q[2])];
}

/** Convert XYZ intrinsic Euler degrees (matching `eulerToMatrix`) to unit quaternion `[w, x, y, z]`. */
export function eulerDegToQuatWxyz(rotDeg = [0, 0, 0]) {
  const m = eulerToMatrix(rotDeg);
  const trace = m[0] + m[4] + m[8];
  let w, x, y, z;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s;
    x = (m[7] - m[5]) * s;
    y = (m[2] - m[6]) * s;
    z = (m[3] - m[1]) * s;
  } else if (m[0] > m[4] && m[0] > m[8]) {
    const s = 2 * Math.sqrt(1 + m[0] - m[4] - m[8]);
    w = (m[7] - m[5]) / s;
    x = 0.25 * s;
    y = (m[1] + m[3]) / s;
    z = (m[2] + m[6]) / s;
  } else if (m[4] > m[8]) {
    const s = 2 * Math.sqrt(1 + m[4] - m[0] - m[8]);
    w = (m[2] - m[6]) / s;
    x = (m[1] + m[3]) / s;
    y = 0.25 * s;
    z = (m[5] + m[7]) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m[8] - m[0] - m[4]);
    w = (m[3] - m[1]) / s;
    x = (m[2] + m[6]) / s;
    y = (m[5] + m[7]) / s;
    z = 0.25 * s;
  }
  const n = Math.hypot(w, x, y, z) || 1;
  return [w / n, x / n, y / n, z / n];
}

export const CAD_PRIMITIVES = Object.freeze([...STRUCTURAL]);
export const CAD_SKETCH_KINDS = Object.freeze([
  'rect', 'rounded_rect', 'circle', 'polygon', 'path',
]);
export const CAD_PLANES = Object.freeze(['XY', 'XZ', 'YZ']);
export const CAD_OPS = Object.freeze([
  ...CAD_PRIMITIVES,
  'extrude', 'revolve', 'loft', 'boolean', 'shell', 'fillet', 'chamfer', 'transform',
]);
export const BOOLEAN_MODES = Object.freeze(['union', 'cut', 'intersect']);

export const JOINT_TYPES = Object.freeze([
  'fixed', 'revolute', 'continuous', 'prismatic',
]);
export const ACTUATOR_MODES = Object.freeze([
  'position', 'velocity', 'effort',
]);
export const COLLISION_MODES = Object.freeze([
  'auto', 'primitive', 'subsolids', 'coacd', 'convex_hull',
]);

// Legacy `adf/0` functional component types that remain legal inside `adf/1` links.
// `wheel`, `motor`, `scoop`, and `hopper` are intentionally excluded because `adf/1`
// replaces them with articulated `wheel_drive`, `joint.actuator`, `scoop_edge`, and `hopper_bay` (M7).
const SUPERSEDED_ADF0_TYPES = new Set(['wheel', 'motor', 'scoop', 'hopper']);
export const ADF1_LEGACY_COMPONENT_TYPES = Object.freeze(
  FUNCTIONAL.filter((t) => !SUPERSEDED_ADF0_TYPES.has(t)),
);

// New V3 component types available on `adf/1` links.
export const V3_COMPONENT_TYPES = Object.freeze([
  // Articulated robotics bindings (Orch 1 + Orch 2)
  'wheel_drive', 'hopper_bay', 'scoop_edge', 'hitch', 'lidar', 'imu',
  // Suspension & excavation hardware (Wave 2)
  'damper', 'drill',
  // Mars thermodynamics (Orch 3)
  'radiator', 'heater', 'heat_exchanger',
  // Methalox propulsion & inter-site flyers (Orch 4)
  'thruster', 'landing_leg', 'cargo_bay',
]);
export const ALL_COMPONENT_TYPES = Object.freeze([
  ...ADF1_LEGACY_COMPONENT_TYPES,
  ...V3_COMPONENT_TYPES,
]);

// `flyer` replaces `hopper` so the design kind never collides with the `adf/0` soil-bin part `hopper` (M7).
export const DESIGN_KINDS = Object.freeze(['vehicle', 'machine', 'structure', 'flyer']);

const SLUG_RE = /^[a-z][a-z0-9_]{0,47}$/;
const PARAM_REF_RE = /^\$([a-z][a-z0-9_]{0,47})$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const SET_CAD_OPS = new Set(CAD_OPS);
const SET_CAD_PRIMITIVES = new Set(CAD_PRIMITIVES);
const SET_SKETCH_KINDS = new Set(CAD_SKETCH_KINDS);
const SET_PLANES = new Set(CAD_PLANES);
const SET_BOOLEAN_MODES = new Set(BOOLEAN_MODES);
const SET_JOINT_TYPES = new Set(JOINT_TYPES);
const SET_ACTUATOR_MODES = new Set(ACTUATOR_MODES);
const SET_COLLISION_MODES = new Set(COLLISION_MODES);
const SET_COMPONENT_TYPES = new Set(ALL_COMPONENT_TYPES);
const SET_DESIGN_KINDS = new Set(DESIGN_KINDS);
const SET_ISRU = new Set(Object.keys(ISRU_APPARATUS));

// Strict key allowlists (M2) — explicitly excludes `mirror`, `array`, `stowed`, and unknown fields.
const ALLOWED_DESIGN_KEYS = new Set(['format', 'name', 'kind', 'params', 'links', 'joints', 'components', 'equality']);
const ALLOWED_LINK_KEYS = new Set(['id', 'root', 'pos', 'rot', 'collision', 'solids']);
const ALLOWED_COLLISION_KEYS = new Set(['mode', 'max_hulls', 'max_verts']);
const ALLOWED_SOLID_KEYS = new Set(['id', 'material', 'color', 'cad']);
const ALLOWED_JOINT_KEYS = new Set([
  'id', 'type', 'parent', 'child', 'parent_pos', 'parent_rot', 'child_pos', 'child_rot',
  'axis', 'limits', 'stowed_q', 'joint_damping', 'joint_stiffness', 'springref', 'armature', 'actuator',
]);
const ALLOWED_ACTUATOR_KEYS = new Set(['mode', 'power_w', 'max_effort', 'stiffness', 'damping', 'gear_ratio']);
const ALLOWED_COMPONENT_KEYS = new Set([
  'id', 'type', 'link', 'joint', 'pos', 'rot',
  'size', 'radius', 'height', 'width', 'depth', 'chord',
  'chem', 'tech', 'fluid', 'material', 'power_w',
  'thrust_n', 'isp_s', 'prop_mass_kg', 'capacity_kg',
  'area_m2', 'emissivity', 'absorptivity', 'max_temp_k', 'min_temp_k',
  'range_m', 'fov_deg', 'rays',
  'friction', 'tire_stiffness', 'tire_damping',
  // damper (Mode A joint damper or Mode B point-to-point spatial tendon)
  'link2', 'pos2', 'damping', 'min_damping', 'max_damping', 'stiffness', 'rest_length', 'range',
  // drill (bore component backed by an authored actuated joint)
  'length', 'axis',
]);
const ALLOWED_EQUALITY_KEYS = {
  connect: new Set(['type', 'body1', 'body2', 'anchor', 'solref', 'solimp']),
  joint: new Set(['type', 'joint1', 'joint2', 'polycoef', 'solref', 'solimp']),
  weld: new Set(['type', 'body1', 'body2', 'relpose', 'solref', 'solimp']),
};
const SET_EQUALITY_TYPES = new Set(EQUALITY_TYPES);
const WHEEL_ONLY_COMPONENT_KEYS = ['friction', 'tire_stiffness', 'tire_damping'];
const DAMPER_ONLY_COMPONENT_KEYS = ['link2', 'pos2', 'damping', 'min_damping', 'max_damping', 'stiffness', 'rest_length', 'range'];
const DRILL_ONLY_COMPONENT_KEYS = ['length', 'axis'];
const ALLOWED_CAD_KEYS = {
  box: new Set(['op', 'pos', 'rot', 'size']),
  wedge: new Set(['op', 'pos', 'rot', 'size']),
  cylinder: new Set(['op', 'pos', 'rot', 'radius', 'radius_top', 'height']),
  capsule: new Set(['op', 'pos', 'rot', 'radius', 'height']),
  sphere: new Set(['op', 'pos', 'rot', 'radius']),
  hemisphere: new Set(['op', 'pos', 'rot', 'radius']),
  extrude: new Set(['op', 'pos', 'rot', 'plane', 'depth', 'sketch']),
  revolve: new Set(['op', 'pos', 'rot', 'axis', 'angle', 'sketch']),
  loft: new Set(['op', 'pos', 'rot', 'plane', 'sections']),
  boolean: new Set(['op', 'pos', 'rot', 'mode', 'a', 'b']),
  shell: new Set(['op', 'pos', 'rot', 'thickness', 'target', 'open_faces']),
  fillet: new Set(['op', 'pos', 'rot', 'radius', 'target']),
  chamfer: new Set(['op', 'pos', 'rot', 'distance', 'target']),
  transform: new Set(['op', 'pos', 'rot', 'target']),
};
const ALLOWED_SKETCH_KEYS = {
  rect: new Set(['kind', 'size', 'center']),
  rounded_rect: new Set(['kind', 'size', 'radius', 'center']),
  circle: new Set(['kind', 'radius', 'center']),
  polygon: new Set(['kind', 'points']),
  path: new Set(['kind', 'segments', 'start', 'closed']),
};

export function isAdf1(design) {
  return Boolean(design && typeof design === 'object' && design.format === ADF1_FORMAT);
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every(isFiniteNum);
}

function isVec2(v) {
  return Array.isArray(v) && v.length === 2 && v.every(isFiniteNum);
}

function checkAllowedKeys(obj, allowed, path, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      errors.push(`${path}.${k}: unknown or disallowed field "${k}"`);
    }
  }
}

/**
 * Resolve `"$name"` scalar parameter references in an `adf/1` design before validation
 * and content hashing (M1). Pure substitution — no expressions or nested refs.
 */
export function resolveAdf1Params(design) {
  const errors = [];
  if (!design || typeof design !== 'object' || Array.isArray(design)) {
    return { ok: false, errors: ['design: object required'], resolved: null };
  }
  const params = {};
  if (design.params !== undefined) {
    if (!design.params || typeof design.params !== 'object' || Array.isArray(design.params)) {
      errors.push('params: must be an object mapping slug -> finite number');
    } else {
      const keys = Object.keys(design.params);
      if (keys.length > ADF1_LIMITS.max_params) errors.push(`params: exceeds max ${ADF1_LIMITS.max_params}`);
      for (const k of keys) {
        if (!SLUG_RE.test(k)) errors.push(`params.${k}: invalid identifier`);
        if (!isFiniteNum(design.params[k])) errors.push(`params.${k}: must be a finite number`);
        else params[k] = design.params[k];
      }
    }
  }

  const walk = (val, path) => {
    if (typeof val === 'string') {
      if (val.startsWith('$')) {
        const m = PARAM_REF_RE.exec(val);
        if (!m) {
          errors.push(`${path}: invalid parameter reference "${val}"`);
          return val;
        }
        if (!(m[1] in params)) {
          errors.push(`${path}: unknown parameter "${val}"`);
          return val;
        }
        return params[m[1]];
      }
      return val;
    }
    if (Array.isArray(val)) return val.map((item, i) => walk(item, `${path}[${i}]`));
    if (val && typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = (path === '' && k === 'params') ? { ...v } : walk(v, path ? `${path}.${k}` : k);
      }
      return out;
    }
    return val;
  };

  const resolved = walk(design, '');
  return { ok: errors.length === 0, errors, resolved };
}

/**
 * Derive physical actuator mass (kg) from `power_w` and `max_effort` (H2).
 * Prevents unbounded torque/force exploits on tiny low-wattage motors.
 */
export function defaultMaxEffort(power_w, jointType) {
  return jointType === 'prismatic' ? power_w * 2 : power_w / 10;
}

export function actuatorMassKg(actuator, jointType = 'revolute') {
  const power_w = Math.max(0, actuator.power_w);
  const max_effort = actuator.max_effort ?? defaultMaxEffort(power_w, jointType);
  const effortDensity = jointType === 'prismatic' ? MOTOR.n_per_kg : MOTOR.nm_per_kg;
  return power_w / MOTOR.w_per_kg + max_effort / effortDensity;
}

/**
 * Convert an authoring `adf/1` joint (degrees for rotary limits/stowed_q and Euler rots)
 * into SI runtime units (radians, N·m, rad/s) plus USD DriveAPI conversions (H1).
 */
export function jointToSI(joint) {
  const isLinear = joint.type === 'prismatic';
  const isFixed = joint.type === 'fixed';
  const angleScale = isLinear ? 1 : DEG_TO_RAD;
  const parent_rot_deg = joint.parent_rot ?? [0, 0, 0];
  const child_rot_deg = joint.child_rot ?? [0, 0, 0];
  const axis = joint.axis ? (() => {
    const len = Math.hypot(joint.axis[0], joint.axis[1], joint.axis[2]) || 1;
    return [joint.axis[0] / len, joint.axis[1] / len, joint.axis[2] / len];
  })() : null;

  const limits_si = Array.isArray(joint.limits)
    ? [joint.limits[0] * angleScale, joint.limits[1] * angleScale]
    : null;
  const stowed_q_si = isFixed ? 0 : (joint.stowed_q ?? 0) * angleScale;

  let actuator_si = null;
  let usd_drive = null;
  if (joint.actuator) {
    const a = joint.actuator;
    const max_effort = a.max_effort ?? defaultMaxEffort(a.power_w, joint.type);
    const stiffness = a.stiffness ?? 0;
    const damping = a.damping ?? 0; // actuator servo velocity gain kv
    const gear_ratio = a.gear_ratio ?? 1;
    actuator_si = {
      mode: a.mode,
      power_w: a.power_w,
      max_effort,
      stiffness,
      damping,
      gear_ratio,
      mass_kg: actuatorMassKg(a, joint.type),
    };
    usd_drive = {
      limits_deg: !isLinear && Array.isArray(joint.limits) ? [...joint.limits] : null,
      limits_m: isLinear && Array.isArray(joint.limits) ? [...joint.limits] : null,
      stiffness_usd: isLinear ? stiffness : stiffness * DEG_TO_RAD,
      damping_usd: isLinear ? damping : damping * DEG_TO_RAD,
      max_force: max_effort,
    };
  }

  return {
    id: joint.id,
    type: joint.type,
    parent: joint.parent,
    child: joint.child,
    parent_pos: joint.parent_pos ? [...joint.parent_pos] : [0, 0, 0],
    parent_rot_rad: parent_rot_deg.map((d) => d * DEG_TO_RAD),
    parent_quat_wxyz: eulerDegToQuatWxyz(parent_rot_deg),
    child_pos: joint.child_pos ? [...joint.child_pos] : [0, 0, 0],
    child_rot_rad: child_rot_deg.map((d) => d * DEG_TO_RAD),
    child_quat_wxyz: eulerDegToQuatWxyz(child_rot_deg),
    axis,
    limits_si,
    stowed_q_si,
    joint_damping: joint.joint_damping ?? 0,
    // Passive suspension spring (SI N·m/rad or N/m), its neutral position (rad or m) and
    // reflected rotor inertia. Exporters emit each only when the authoring joint sets it.
    joint_stiffness: joint.joint_stiffness ?? 0,
    springref_si: isFixed ? 0 : (joint.springref ?? 0) * angleScale,
    armature: joint.armature ?? 0,
    actuator_si,
    usd_drive,
  };
}

/** Canonical ordered list of actuated joints (M3: index in this array === ctrl[] slot & MJCF actuator order). */
export function actuatedJoints(design) {
  if (!Array.isArray(design?.joints)) return [];
  return design.joints.filter((j) => j && j.actuator != null);
}

/** A design full of such numbers gets the first few named, not all. */
const MAX_NOT_FINITE = 10;

/** Every number in a design must be finite, also in fields that have no check of their own. */
function checkAllFinite(val, path, errors) {
  if (errors.length >= MAX_NOT_FINITE) return;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) errors.push(`${path}: must be a finite number`);
  } else if (Array.isArray(val)) {
    val.forEach((item, i) => checkAllFinite(item, `${path}[${i}]`, errors));
  } else if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) checkAllFinite(v, path ? `${path}.${k}` : k, errors);
  }
}

function checkDim(v, path, errors, { allowZero = false } = {}) {
  if (!isFiniteNum(v)) {
    errors.push(`${path}: must be a finite number`);
    return;
  }
  if (allowZero && v === 0) return;
  if (v < ADF1_LIMITS.min_dim || v > ADF1_LIMITS.max_dim) {
    errors.push(`${path}: ${v} outside [${ADF1_LIMITS.min_dim}, ${ADF1_LIMITS.max_dim}] m`);
  }
}

function validateSketch(sketch, path, errors) {
  if (!sketch || typeof sketch !== 'object' || Array.isArray(sketch)) {
    errors.push(`${path}: sketch object required`);
    return;
  }
  if (!SET_SKETCH_KINDS.has(sketch.kind)) {
    errors.push(`${path}.kind: unknown sketch kind "${sketch.kind}"`);
    return;
  }
  checkAllowedKeys(sketch, ALLOWED_SKETCH_KEYS[sketch.kind], path, errors);
  if (sketch.center !== undefined && !isVec2(sketch.center)) {
    errors.push(`${path}.center: must be [x, y]`);
  }
  switch (sketch.kind) {
    case 'rect':
    case 'rounded_rect':
      if (!isVec2(sketch.size)) errors.push(`${path}.size: must be [w, h]`);
      else {
        checkDim(sketch.size[0], `${path}.size[0]`, errors);
        checkDim(sketch.size[1], `${path}.size[1]`, errors);
      }
      if (sketch.kind === 'rounded_rect') {
        checkDim(sketch.radius, `${path}.radius`, errors);
      }
      break;
    case 'circle':
      checkDim(sketch.radius, `${path}.radius`, errors);
      break;
    case 'polygon':
      if (!Array.isArray(sketch.points) || sketch.points.length < 3 || sketch.points.length > ADF1_LIMITS.max_sketch_segments) {
        errors.push(`${path}.points: need 3..${ADF1_LIMITS.max_sketch_segments} 2D points`);
      } else {
        sketch.points.forEach((pt, idx) => {
          if (!isVec2(pt)) errors.push(`${path}.points[${idx}]: must be [x, y]`);
        });
      }
      break;
    case 'path':
      if (sketch.start !== undefined && !isVec2(sketch.start)) errors.push(`${path}.start: must be [x, y]`);
      if (!Array.isArray(sketch.segments) || sketch.segments.length < 2 || sketch.segments.length > ADF1_LIMITS.max_sketch_segments) {
        errors.push(`${path}.segments: need 2..${ADF1_LIMITS.max_sketch_segments} segments`);
      } else {
        sketch.segments.forEach((seg, idx) => {
          if (!seg || typeof seg !== 'object' || !isVec2(seg.to)) {
            errors.push(`${path}.segments[${idx}].to: must be [x, y]`);
          }
          if (seg?.bulge !== undefined && !isFiniteNum(seg.bulge)) {
            errors.push(`${path}.segments[${idx}].bulge: must be a finite number`);
          }
          for (const key of ['via', 'cp1', 'cp2']) {
            if (seg?.[key] !== undefined && !isVec2(seg[key])) {
              errors.push(`${path}.segments[${idx}].${key}: must be [x, y] finite numbers`);
            }
          }
        });
      }
      break;
  }
}

function validateCadNode(node, path, depth, counter, errors) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    errors.push(`${path}: CAD node object required`);
    return;
  }
  if (depth > ADF1_LIMITS.max_cad_depth) {
    errors.push(`${path}: CAD tree depth exceeds ${ADF1_LIMITS.max_cad_depth}`);
    return;
  }
  counter.ops += 1;
  if (counter.ops > ADF1_LIMITS.max_solids) {
    errors.push(`${path}: total CAD operations exceed ${ADF1_LIMITS.max_solids}`);
    return;
  }
  const op = node.op;
  if (!SET_CAD_OPS.has(op)) {
    errors.push(`${path}.op: unknown CAD op "${op}"`);
    return;
  }
  checkAllowedKeys(node, ALLOWED_CAD_KEYS[op], path, errors);
  if (node.pos !== undefined && !isVec3(node.pos)) errors.push(`${path}.pos: must be [x, y, z]`);
  if (node.rot !== undefined && !isVec3(node.rot)) errors.push(`${path}.rot: must be [rx, ry, rz] (deg)`);

  if (SET_CAD_PRIMITIVES.has(op)) {
    if (op === 'box' || op === 'wedge') {
      if (!isVec3(node.size)) errors.push(`${path}.size: must be [x, y, z]`);
      else {
        checkDim(node.size[0], `${path}.size[0]`, errors);
        checkDim(node.size[1], `${path}.size[1]`, errors);
        checkDim(node.size[2], `${path}.size[2]`, errors);
      }
    } else if (op === 'cylinder' || op === 'capsule') {
      checkDim(node.radius, `${path}.radius`, errors);
      checkDim(node.height, `${path}.height`, errors);
      if (node.radius_top !== undefined) checkDim(node.radius_top, `${path}.radius_top`, errors, { allowZero: true });
    } else if (op === 'sphere' || op === 'hemisphere') {
      checkDim(node.radius, `${path}.radius`, errors);
    }
    return;
  }

  switch (op) {
    case 'extrude':
      if (node.plane !== undefined && !SET_PLANES.has(node.plane)) errors.push(`${path}.plane: must be XY, XZ, or YZ`);
      checkDim(node.depth, `${path}.depth`, errors);
      validateSketch(node.sketch, `${path}.sketch`, errors);
      break;
    case 'revolve':
      if (node.axis !== undefined && !['X', 'Y', 'Z'].includes(node.axis)) errors.push(`${path}.axis: must be X, Y, or Z`);
      if (node.angle !== undefined && (!isFiniteNum(node.angle) || node.angle <= 0 || node.angle > 360)) {
        errors.push(`${path}.angle: must be in (0, 360] deg`);
      }
      validateSketch(node.sketch, `${path}.sketch`, errors);
      break;
    case 'loft':
      if (node.plane !== undefined && !SET_PLANES.has(node.plane)) errors.push(`${path}.plane: must be XY, XZ, or YZ`);
      if (!Array.isArray(node.sections) || node.sections.length < 2 || node.sections.length > ADF1_LIMITS.max_loft_sections) {
        errors.push(`${path}.sections: need 2..${ADF1_LIMITS.max_loft_sections} loft sections`);
      } else {
        node.sections.forEach((sec, i) => {
          if (!sec || typeof sec !== 'object' || !isFiniteNum(sec.offset)) {
            errors.push(`${path}.sections[${i}].offset: finite offset required`);
          }
          validateSketch(sec?.sketch, `${path}.sections[${i}].sketch`, errors);
        });
      }
      break;
    case 'boolean':
      if (!SET_BOOLEAN_MODES.has(node.mode)) errors.push(`${path}.mode: must be union, cut, or intersect`);
      validateCadNode(node.a, `${path}.a`, depth + 1, counter, errors);
      if (Array.isArray(node.b)) {
        if (node.b.length === 0) errors.push(`${path}.b: non-empty operand list required`);
        node.b.forEach((child, i) => validateCadNode(child, `${path}.b[${i}]`, depth + 1, counter, errors));
      } else {
        validateCadNode(node.b, `${path}.b`, depth + 1, counter, errors);
      }
      break;
    case 'shell':
      checkDim(node.thickness, `${path}.thickness`, errors);
      validateCadNode(node.target, `${path}.target`, depth + 1, counter, errors);
      break;
    case 'fillet':
    case 'chamfer':
      checkDim(op === 'fillet' ? node.radius : node.distance, `${path}.${op === 'fillet' ? 'radius' : 'distance'}`, errors);
      validateCadNode(node.target, `${path}.target`, depth + 1, counter, errors);
      break;
    case 'transform':
      validateCadNode(node.target, `${path}.target`, depth + 1, counter, errors);
      break;
  }
}

function isSolimp(v) {
  return Array.isArray(v) && v.length >= 3 && v.length <= 5 && v.every(isFiniteNum);
}

function validateEqualities(equality, linkIds, jointTypeById, errors) {
  if (equality === undefined) return;
  if (!Array.isArray(equality)) {
    errors.push('equality: must be an array');
    return;
  }
  if (equality.length > ADF1_LIMITS.max_equalities) {
    errors.push(`equality: ${equality.length} entries exceed max ${ADF1_LIMITS.max_equalities}`);
  }
  const checkLink = (id, path) => {
    if (typeof id !== 'string' || !linkIds.has(id)) errors.push(`${path}: unknown link "${id}"`);
  };
  const checkJoint = (id, path) => {
    if (typeof id !== 'string' || !jointTypeById.has(id)) {
      errors.push(`${path}: unknown joint "${id}"`);
    } else if (jointTypeById.get(id) === 'fixed') {
      errors.push(`${path}: joint "${id}" is fixed and cannot be coupled`);
    }
  };
  equality.forEach((eq, i) => {
    const p = `equality[${i}]`;
    if (!eq || typeof eq !== 'object' || Array.isArray(eq)) {
      errors.push(`${p}: object required`);
      return;
    }
    if (!SET_EQUALITY_TYPES.has(eq.type)) {
      errors.push(`${p}.type: unknown equality type "${eq.type}" (expected ${EQUALITY_TYPES.join(', ')})`);
      return;
    }
    checkAllowedKeys(eq, ALLOWED_EQUALITY_KEYS[eq.type], p, errors);
    if (eq.solref !== undefined && !isVec2(eq.solref)) errors.push(`${p}.solref: must be [a, b] finite numbers`);
    if (eq.solimp !== undefined && !isSolimp(eq.solimp)) errors.push(`${p}.solimp: must be 3..5 finite numbers`);
    if (eq.type === 'joint') {
      checkJoint(eq.joint1, `${p}.joint1`);
      checkJoint(eq.joint2, `${p}.joint2`);
      if (eq.joint1 === eq.joint2) errors.push(`${p}: joint1 and joint2 must differ`);
      if (!Array.isArray(eq.polycoef) || eq.polycoef.length !== 5 || !eq.polycoef.every(isFiniteNum)) {
        errors.push(`${p}.polycoef: must be [c0, c1, c2, c3, c4] finite numbers`);
      }
      return;
    }
    checkLink(eq.body1, `${p}.body1`);
    checkLink(eq.body2, `${p}.body2`);
    if (eq.body1 === eq.body2) errors.push(`${p}: body1 and body2 must differ`);
    if (eq.type === 'connect') {
      if (!isVec3(eq.anchor)) errors.push(`${p}.anchor: required [x, y, z] in body1 frame`);
    } else if (eq.relpose !== undefined) {
      if (!Array.isArray(eq.relpose) || eq.relpose.length !== 7 || !eq.relpose.every(isFiniteNum)) {
        errors.push(`${p}.relpose: must be [px, py, pz, qw, qx, qy, qz] finite numbers`);
      } else if (Math.hypot(eq.relpose[3], eq.relpose[4], eq.relpose[5], eq.relpose[6]) < 1e-9) {
        errors.push(`${p}.relpose: quaternion must have non-zero norm`);
      }
    }
  });
}

function validateWheelContact(comp, p, errors, warnings) {
  const f = comp.friction;
  if (f !== undefined) {
    if (typeof f === 'number') {
      if (!isFiniteNum(f) || f <= 0) errors.push(`${p}.friction: must be > 0`);
    } else if (Array.isArray(f)) {
      if (f.length !== 3 || !f.every((v) => isFiniteNum(v) && v >= 0) || !(f[0] > 0)) {
        errors.push(`${p}.friction: must be [sliding > 0, torsional >= 0, rolling >= 0]`);
      }
    } else {
      errors.push(`${p}.friction: must be a number or [sliding, torsional, rolling]`);
    }
  }
  if (comp.tire_stiffness !== undefined && (!isFiniteNum(comp.tire_stiffness) || comp.tire_stiffness <= 0)) {
    errors.push(`${p}.tire_stiffness: must be a finite number > 0 (N/m)`);
  }
  if (comp.tire_damping !== undefined && (!isFiniteNum(comp.tire_damping) || comp.tire_damping <= 0)) {
    errors.push(`${p}.tire_damping: must be a finite number > 0 (N·s/m)`);
  }
  const raw = tireSolref(comp.tire_stiffness, comp.tire_damping, { clamp: false });
  const used = tireSolref(comp.tire_stiffness, comp.tire_damping);
  if (raw && used && (raw[0] !== used[0] || raw[1] !== used[1])) {
    warnings.push(`${p}: tyre solref [${raw[0]}, ${raw[1]}] capped to [${used[0]}, ${used[1]}] for MuJoCo stability`);
  }
}

/**
 * Pure structural & schema validator for `adf/1` designs (no B-Rep kernel required).
 * Resolves `"$param"` references first, enforces strict field allowlists, joint rules,
 * kinematic tree acyclicity, actuator count/effort bounds, and component bindings.
 */
export function validateAdf1Structure(rawDesign) {
  const warnings = [];
  const paramRes = resolveAdf1Params(rawDesign);
  const errors = [...paramRes.errors];
  const design = paramRes.resolved;
  if (!design) return { ok: false, errors, warnings, resolved: null };

  checkAllowedKeys(design, ALLOWED_DESIGN_KEYS, 'design', errors);

  if (design.format !== ADF1_FORMAT) {
    errors.push(`format: expected "${ADF1_FORMAT}", got "${design.format}"`);
  }
  if (typeof design.name !== 'string' || design.name.trim().length === 0 || design.name.length > ADF1_LIMITS.max_name) {
    errors.push(`name: non-empty string up to ${ADF1_LIMITS.max_name} chars required`);
  }
  if (design.kind !== undefined && !SET_DESIGN_KINDS.has(design.kind)) {
    errors.push(`kind: unknown design kind "${design.kind}" (expected ${DESIGN_KINDS.join(', ')})`);
  }

  // Links check
  if (!Array.isArray(design.links) || design.links.length === 0) {
    errors.push('links: non-empty array required');
    return { ok: false, errors, warnings, resolved: design };
  }
  if (design.links.length > ADF1_LIMITS.max_links) {
    errors.push(`links: ${design.links.length} exceeds max ${ADF1_LIMITS.max_links}`);
  }

  const linkIds = new Set();
  const rootIds = [];
  const opCounter = { ops: 0 };

  design.links.forEach((link, li) => {
    const p = `links[${li}]`;
    if (!link || typeof link !== 'object' || Array.isArray(link)) {
      errors.push(`${p}: object required`);
      return;
    }
    checkAllowedKeys(link, ALLOWED_LINK_KEYS, p, errors);
    if (typeof link.id !== 'string' || !SLUG_RE.test(link.id)) {
      errors.push(`${p}.id: invalid slug "${link.id}"`);
    } else if (linkIds.has(link.id)) {
      errors.push(`${p}.id: duplicate link id "${link.id}"`);
    } else {
      linkIds.add(link.id);
    }
    if (link.root !== undefined && typeof link.root !== 'boolean') {
      errors.push(`${p}.root: must be boolean`);
    }
    if (link.root === true) rootIds.push(link.id);
    if (link.pos !== undefined && !isVec3(link.pos)) errors.push(`${p}.pos: must be [x, y, z]`);
    if (link.rot !== undefined && !isVec3(link.rot)) errors.push(`${p}.rot: must be [rx, ry, rz] (deg)`);
    if (link.collision !== undefined) {
      if (!link.collision || typeof link.collision !== 'object' || Array.isArray(link.collision)) {
        errors.push(`${p}.collision: object required`);
      } else {
        checkAllowedKeys(link.collision, ALLOWED_COLLISION_KEYS, `${p}.collision`, errors);
        const mode = link.collision.mode;
        if (mode !== undefined && !SET_COLLISION_MODES.has(mode)) {
          errors.push(`${p}.collision.mode: unknown mode "${mode}"`);
        }
        if (link.collision.max_hulls !== undefined && (!Number.isInteger(link.collision.max_hulls) || link.collision.max_hulls < 1 || link.collision.max_hulls > ADF1_LIMITS.max_hull_count)) {
          errors.push(`${p}.collision.max_hulls: must be integer 1..${ADF1_LIMITS.max_hull_count}`);
        }
        if (link.collision.max_verts !== undefined && (!Number.isInteger(link.collision.max_verts) || link.collision.max_verts < 4 || link.collision.max_verts > ADF1_LIMITS.max_hull_verts)) {
          errors.push(`${p}.collision.max_verts: must be integer 4..${ADF1_LIMITS.max_hull_verts}`);
        }
      }
    }
    if (!Array.isArray(link.solids) || link.solids.length === 0) {
      errors.push(`${p}.solids: link must contain at least one solid`);
      return;
    }
    const solidIds = new Set();
    link.solids.forEach((solid, si) => {
      const sp = `${p}.solids[${si}]`;
      if (!solid || typeof solid !== 'object' || Array.isArray(solid)) {
        errors.push(`${sp}: object required`);
        return;
      }
      checkAllowedKeys(solid, ALLOWED_SOLID_KEYS, sp, errors);
      if (solid.id !== undefined) {
        if (typeof solid.id !== 'string' || !SLUG_RE.test(solid.id)) errors.push(`${sp}.id: invalid slug`);
        else if (solidIds.has(solid.id)) errors.push(`${sp}.id: duplicate solid id "${solid.id}" in link "${link.id}"`);
        else solidIds.add(solid.id);
      }
      if (!solid.material || !(solid.material in MATERIALS)) {
        errors.push(`${sp}.material: unknown material "${solid.material}"`);
      }
      if (solid.color !== undefined && (typeof solid.color !== 'string' || !COLOR_RE.test(solid.color))) {
        errors.push(`${sp}.color: expected #rrggbb`);
      }
      validateCadNode(solid.cad, `${sp}.cad`, 0, opCounter, errors);
    });
  });

  if (rootIds.length !== 1) {
    errors.push(`links: expected exactly 1 root link (root: true), found ${rootIds.length}`);
  }

  // Joints check + tree acyclicity + strict joint/actuator rules (M3, M4)
  if (design.joints !== undefined && !Array.isArray(design.joints)) {
    errors.push('joints: must be an array');
  }
  const joints = Array.isArray(design.joints) ? design.joints : [];
  const jointIds = new Set();
  const childParent = new Map();
  let actuatorCount = 0;

  joints.forEach((joint, ji) => {
    const p = `joints[${ji}]`;
    if (!joint || typeof joint !== 'object' || Array.isArray(joint)) {
      errors.push(`${p}: object required`);
      return;
    }
    checkAllowedKeys(joint, ALLOWED_JOINT_KEYS, p, errors);
    if (typeof joint.id !== 'string' || !SLUG_RE.test(joint.id)) {
      errors.push(`${p}.id: invalid slug "${joint.id}"`);
    } else if (jointIds.has(joint.id)) {
      errors.push(`${p}.id: duplicate joint id "${joint.id}"`);
    } else {
      jointIds.add(joint.id);
    }
    if (!SET_JOINT_TYPES.has(joint.type)) errors.push(`${p}.type: unknown joint type "${joint.type}"`);
    if (!linkIds.has(joint.parent)) errors.push(`${p}.parent: unknown link "${joint.parent}"`);
    if (!linkIds.has(joint.child)) errors.push(`${p}.child: unknown link "${joint.child}"`);
    if (joint.parent === joint.child) errors.push(`${p}: parent and child cannot be the same link`);
    if (joint.child === rootIds[0]) errors.push(`${p}.child: root link "${joint.child}" cannot be a joint child`);
    if (childParent.has(joint.child)) {
      errors.push(`${p}.child: link "${joint.child}" already has parent joint (kinematic tree required)`);
    } else if (linkIds.has(joint.child) && linkIds.has(joint.parent)) {
      childParent.set(joint.child, joint.parent);
    }
    if (joint.parent_pos !== undefined && !isVec3(joint.parent_pos)) errors.push(`${p}.parent_pos: must be [x, y, z]`);
    if (joint.parent_rot !== undefined && !isVec3(joint.parent_rot)) errors.push(`${p}.parent_rot: must be [rx, ry, rz] (deg)`);
    if (joint.child_pos !== undefined && !isVec3(joint.child_pos)) errors.push(`${p}.child_pos: must be [x, y, z]`);
    if (joint.child_rot !== undefined && !isVec3(joint.child_rot)) errors.push(`${p}.child_rot: must be [rx, ry, rz] (deg)`);
    if (joint.joint_damping !== undefined && (!isFiniteNum(joint.joint_damping) || joint.joint_damping < 0)) {
      errors.push(`${p}.joint_damping: must be >= 0`);
    }
    if (joint.joint_stiffness !== undefined) {
      if (!isFiniteNum(joint.joint_stiffness) || joint.joint_stiffness < 0) {
        errors.push(`${p}.joint_stiffness: must be a finite number >= 0 (N·m/rad rotary, N/m prismatic)`);
      } else if (joint.type === 'fixed') {
        errors.push(`${p}.joint_stiffness: forbidden on fixed joint`);
      }
    }
    if (joint.springref !== undefined && !isFiniteNum(joint.springref)) {
      errors.push(`${p}.springref: must be a finite number (deg rotary, m prismatic)`);
    }
    if (joint.armature !== undefined && (!isFiniteNum(joint.armature) || joint.armature < 0)) {
      errors.push(`${p}.armature: must be a finite number >= 0`);
    }

    if (joint.type === 'fixed') {
      if (joint.axis !== undefined && joint.axis !== null) errors.push(`${p}.axis: forbidden on fixed joint`);
      if (joint.limits !== undefined && joint.limits !== null) errors.push(`${p}.limits: forbidden on fixed joint`);
      if (joint.stowed_q !== undefined && joint.stowed_q !== null) errors.push(`${p}.stowed_q: forbidden on fixed joint`);
      if (joint.actuator !== undefined && joint.actuator !== null) errors.push(`${p}.actuator: forbidden on fixed joint`);
    } else {
      if (!isVec3(joint.axis)) {
        errors.push(`${p}.axis: unit axis [x, y, z] required for ${joint.type} joint`);
      } else {
        const len = Math.hypot(joint.axis[0], joint.axis[1], joint.axis[2]);
        if (Math.abs(len - 1) > 1e-3) errors.push(`${p}.axis: vector length ${len.toFixed(4)} must be ~1.0`);
      }
      if (joint.type === 'revolute' || joint.type === 'prismatic') {
        if (!isVec2(joint.limits) || joint.limits[0] > joint.limits[1]) {
          errors.push(`${p}.limits: required [min, max] with min <= max for ${joint.type} joint`);
        }
      } else if (joint.type === 'continuous') {
        if (joint.limits !== undefined && joint.limits !== null) {
          errors.push(`${p}.limits: forbidden on continuous joint`);
        }
      }
      if (joint.stowed_q !== undefined) {
        if (!isFiniteNum(joint.stowed_q)) {
          errors.push(`${p}.stowed_q: must be finite number`);
        } else if (isVec2(joint.limits) && (joint.stowed_q < joint.limits[0] || joint.stowed_q > joint.limits[1])) {
          errors.push(`${p}.stowed_q: ${joint.stowed_q} outside limits [${joint.limits[0]}, ${joint.limits[1]}]`);
        }
      }
    }

    if (joint.actuator !== undefined && joint.actuator !== null) {
      actuatorCount += 1;
      const act = joint.actuator;
      if (typeof act !== 'object' || Array.isArray(act)) {
        errors.push(`${p}.actuator: object required`);
      } else {
        checkAllowedKeys(act, ALLOWED_ACTUATOR_KEYS, `${p}.actuator`, errors);
        if (!SET_ACTUATOR_MODES.has(act.mode)) errors.push(`${p}.actuator.mode: invalid mode "${act.mode}"`);
        if (!isFiniteNum(act.power_w) || act.power_w <= 0 || act.power_w > ADF1_LIMITS.max_power_w) {
          errors.push(`${p}.actuator.power_w: must be in (0, ${ADF1_LIMITS.max_power_w}] W`);
        }
        const effortCap = joint.type === 'prismatic' ? ADF1_LIMITS.max_effort_n : ADF1_LIMITS.max_effort_nm;
        if (act.max_effort !== undefined && (!isFiniteNum(act.max_effort) || act.max_effort <= 0 || act.max_effort > effortCap)) {
          errors.push(`${p}.actuator.max_effort: must be in (0, ${effortCap}]`);
        }
        if (act.damping !== undefined && (!isFiniteNum(act.damping) || act.damping < 0)) {
          errors.push(`${p}.actuator.damping: must be >= 0 (servo velocity gain kv)`);
        }
        if (act.stiffness !== undefined && (!isFiniteNum(act.stiffness) || act.stiffness < 0)) {
          errors.push(`${p}.actuator.stiffness: must be >= 0`);
        }
        if (act.gear_ratio !== undefined && (!isFiniteNum(act.gear_ratio) || act.gear_ratio <= 0 || act.gear_ratio > ADF1_LIMITS.max_gear_ratio)) {
          errors.push(`${p}.actuator.gear_ratio: must be in (0, ${ADF1_LIMITS.max_gear_ratio}]`);
        }
      }
    }
  });

  if (actuatorCount > ADF1_LIMITS.max_actuators) {
    errors.push(`joints: ${actuatorCount} actuators exceed max_actuators (${ADF1_LIMITS.max_actuators})`);
  }

  const jointById = new Map();
  const jointTypeById = new Map();
  for (const j of joints) {
    if (j && typeof j === 'object' && typeof j.id === 'string') {
      jointById.set(j.id, j);
      jointTypeById.set(j.id, j.type);
    }
  }
  validateEqualities(design.equality, linkIds, jointTypeById, errors);

  // Connectivity & cycle check from root
  if (rootIds.length === 1) {
    const root = rootIds[0];
    for (const id of linkIds) {
      if (id === root) continue;
      let cur = id;
      const seen = new Set();
      while (cur !== root) {
        if (seen.has(cur)) {
          errors.push(`joints: cycle detected involving link "${cur}"`);
          break;
        }
        seen.add(cur);
        const parent = childParent.get(cur);
        if (!parent) {
          errors.push(`links: link "${id}" is disconnected from root "${root}"`);
          break;
        }
        cur = parent;
      }
    }
  }

  // Components check
  if (design.components !== undefined && !Array.isArray(design.components)) {
    errors.push('components: must be an array');
  }
  const components = Array.isArray(design.components) ? design.components : [];
  const damperIds = new Set();
  let damperCount = 0;
  components.forEach((comp, ci) => {
    const p = `components[${ci}]`;
    if (!comp || typeof comp !== 'object' || Array.isArray(comp)) {
      errors.push(`${p}: object required`);
      return;
    }
    checkAllowedKeys(comp, ALLOWED_COMPONENT_KEYS, p, errors);
    if (!SET_COMPONENT_TYPES.has(comp.type)) {
      errors.push(`${p}.type: unknown or disallowed component type "${comp.type}"`);
    }
    if (!linkIds.has(comp.link)) {
      errors.push(`${p}.link: unknown link "${comp.link}"`);
    }
    if (comp.joint !== undefined && comp.joint !== null && !jointIds.has(comp.joint)) {
      errors.push(`${p}.joint: unknown joint "${comp.joint}"`);
    }
    if (comp.pos !== undefined && !isVec3(comp.pos)) errors.push(`${p}.pos: must be [x, y, z]`);
    if (comp.rot !== undefined && !isVec3(comp.rot)) errors.push(`${p}.rot: must be [rx, ry, rz] (deg)`);
    if (SET_ISRU.has(comp.type) && comp.power_w !== undefined) {
      errors.push(`${p}.power_w: ISRU apparatus power is derived from size, not author-supplied`);
    }
    if (comp.type === 'wheel_drive') {
      validateWheelContact(comp, p, errors, warnings);
    } else {
      for (const k of WHEEL_ONLY_COMPONENT_KEYS) {
        if (comp[k] !== undefined) errors.push(`${p}.${k}: only allowed on wheel_drive components`);
      }
    }
    if (comp.type === 'damper') {
      damperCount += 1;
      if (typeof comp.id !== 'string' || !SLUG_RE.test(comp.id)) {
        errors.push(`${p}.id: required valid slug for damper components`);
      } else if (damperIds.has(comp.id)) {
        errors.push(`${p}.id: duplicate damper id "${comp.id}"`);
      } else {
        damperIds.add(comp.id);
      }
      const hasJoint = comp.joint !== undefined && comp.joint !== null;
      const hasLink2 = comp.link2 !== undefined && comp.link2 !== null;
      if (hasJoint === hasLink2) {
        errors.push(`${p}: damper must specify either joint (joint damper) or link2 (point-to-point tendon), not both or neither`);
      }
      if (hasJoint) {
        const j = jointById.get(comp.joint);
        if (j) {
          if (j.type === 'fixed') errors.push(`${p}.joint: cannot attach damper to fixed joint "${comp.joint}"`);
          if (j.actuator !== undefined && j.actuator !== null) {
            errors.push(`${p}.joint: cannot attach passive damper to actuated joint "${comp.joint}" (prevents zero-energy brake bypass)`);
          }
        }
        if (comp.pos2 !== undefined) errors.push(`${p}.pos2: only allowed on point-to-point dampers (with link2)`);
        if (comp.rest_length !== undefined) errors.push(`${p}.rest_length: only allowed on point-to-point dampers (with link2)`);
        if (comp.range !== undefined) errors.push(`${p}.range: only allowed on point-to-point dampers (with link2)`);
      }
      if (hasLink2) {
        if (typeof comp.link2 !== 'string' || !linkIds.has(comp.link2)) {
          errors.push(`${p}.link2: unknown link "${comp.link2}"`);
        } else if (comp.link2 === comp.link) {
          errors.push(`${p}.link2: must differ from link "${comp.link}"`);
        }
        if (comp.pos2 !== undefined && !isVec3(comp.pos2)) {
          errors.push(`${p}.pos2: must be [x, y, z]`);
        }
        if (comp.rest_length !== undefined && (!isFiniteNum(comp.rest_length) || comp.rest_length < 0 || comp.rest_length > DAMPER_LIMITS.max_rest_length_m)) {
          errors.push(`${p}.rest_length: must be in [0, ${DAMPER_LIMITS.max_rest_length_m}] m`);
        }
        if (comp.range !== undefined) {
          if (!isVec2(comp.range) || comp.range[0] < 0 || comp.range[1] <= comp.range[0] || comp.range[1] > DAMPER_LIMITS.max_rest_length_m) {
            errors.push(`${p}.range: must be [min_m >= 0, max_m > min_m] <= ${DAMPER_LIMITS.max_rest_length_m} m`);
          }
        }
      }
      if (!isFiniteNum(comp.damping) || comp.damping <= 0 || comp.damping > DAMPER_LIMITS.max_damping) {
        errors.push(`${p}.damping: required finite number in (0, ${DAMPER_LIMITS.max_damping}]`);
      }
      const minD = comp.min_damping;
      const maxD = comp.max_damping;
      if (minD !== undefined && (!isFiniteNum(minD) || minD < 0 || minD > DAMPER_LIMITS.max_damping)) {
        errors.push(`${p}.min_damping: must be in [0, ${DAMPER_LIMITS.max_damping}]`);
      }
      if (maxD !== undefined && (!isFiniteNum(maxD) || maxD <= 0 || maxD > DAMPER_LIMITS.max_damping)) {
        errors.push(`${p}.max_damping: must be in (0, ${DAMPER_LIMITS.max_damping}]`);
      }
      if (isFiniteNum(minD) && isFiniteNum(maxD) && minD > maxD) {
        errors.push(`${p}.min_damping: must be <= max_damping`);
      }
      if (isFiniteNum(comp.damping)) {
        if (isFiniteNum(minD) && comp.damping < minD) errors.push(`${p}.damping: must be >= min_damping`);
        if (isFiniteNum(maxD) && comp.damping > maxD) errors.push(`${p}.damping: must be <= max_damping`);
      }
      if (comp.stiffness !== undefined && (!isFiniteNum(comp.stiffness) || comp.stiffness < 0 || comp.stiffness > DAMPER_LIMITS.max_stiffness)) {
        errors.push(`${p}.stiffness: must be in [0, ${DAMPER_LIMITS.max_stiffness}]`);
      }
    } else {
      for (const k of DAMPER_ONLY_COMPONENT_KEYS) {
        if (comp[k] !== undefined) errors.push(`${p}.${k}: only allowed on damper components`);
      }
    }
    if (comp.type === 'drill') {
      let drillAxisValid = true;
      let drillAxisUnit = [0, -1, 0];
      if (comp.axis !== undefined) {
        if (!isVec3(comp.axis) || Math.hypot(comp.axis[0], comp.axis[1], comp.axis[2]) < 1e-6) {
          errors.push(`${p}.axis: must be a non-zero [x, y, z] unit vector`);
          drillAxisValid = false;
        } else {
          const n = Math.hypot(comp.axis[0], comp.axis[1], comp.axis[2]);
          drillAxisUnit = [comp.axis[0] / n, comp.axis[1] / n, comp.axis[2] / n];
        }
      }
      if (comp.joint === undefined || comp.joint === null) {
        errors.push(`${p}.joint: drill requires an authored actuated joint (continuous or revolute) so electrical energy accounts through H2`);
      } else {
        const j = jointById.get(comp.joint);
        if (j) {
          if (j.type !== 'continuous' && j.type !== 'revolute') {
            errors.push(`${p}.joint: drill joint "${comp.joint}" must be a rotary ("continuous" or "revolute") joint`);
          }
          if (!j.actuator) errors.push(`${p}.joint: drill joint "${comp.joint}" must have an actuator`);
          // Parity with physics-worker/excavation.py: joint must spin comp.link and align with drill axis
          if ((j.type === 'continuous' || j.type === 'revolute') && typeof comp.link === 'string' && linkIds.has(comp.link)) {
            const parentJointByChild = new Map();
            for (const jt of joints) {
              if (jt && typeof jt.child === 'string' && !parentJointByChild.has(jt.child)) parentJointByChild.set(jt.child, jt);
            }
            const chain = [];
            let cur = comp.link;
            const seenLinks = new Set();
            let reaches = false;
            while (true) {
              if (cur === j.child) { reaches = true; break; }
              if (seenLinks.has(cur)) break;
              seenLinks.add(cur);
              const pj = parentJointByChild.get(cur);
              if (!pj) break;
              chain.push(pj);
              cur = pj.parent;
            }
            if (!reaches) {
              errors.push(`${p}.joint: drill joint "${comp.joint}" does not drive drill link "${comp.link}"`);
            } else if (drillAxisValid) {
              const qMul = (a, b) => [
                a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
                a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
                a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
                a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
              ];
              const qConj = (q) => [q[0], -q[1], -q[2], -q[3]];
              const qRot = (q, v) => {
                const r = qMul(qMul(q, [0, v[0], v[1], v[2]]), qConj(q));
                return [r[1], r[2], r[3]];
              };
              const rotOrZero = (r) => (isVec3(r) ? r : [0, 0, 0]);
              const rawAxis = isVec3(j.axis) ? j.axis : [0, 1, 0];
              const rawN = Math.hypot(rawAxis[0], rawAxis[1], rawAxis[2]) || 1;
              let axis = qRot(eulerDegToQuatWxyz(rotOrZero(j.child_rot)), [rawAxis[0] / rawN, rawAxis[1] / rawN, rawAxis[2] / rawN]);
              for (let ci = chain.length - 1; ci >= 0; ci--) {
                const pj = chain[ci];
                const qp = eulerDegToQuatWxyz(rotOrZero(pj.parent_rot));
                const qc = eulerDegToQuatWxyz(rotOrZero(pj.child_rot));
                axis = qRot(qConj(qMul(qp, qConj(qc))), axis);
              }
              const an = Math.hypot(axis[0], axis[1], axis[2]) || 1;
              const dot = Math.abs((axis[0] / an) * drillAxisUnit[0] + (axis[1] / an) * drillAxisUnit[1] + (axis[2] / an) * drillAxisUnit[2]);
              if (dot < 0.85) {
                errors.push(`${p}.axis: drill axis must align with spin joint "${comp.joint}" axis (|dot| = ${dot.toFixed(2)} < 0.85)`);
              }
            }
          }
        }
      }
      if (comp.power_w !== undefined) {
        errors.push(`${p}.power_w: drill power comes from its actuated joint.actuator.power_w, not drill.power_w`);
      }
      if (comp.radius !== undefined && (!isFiniteNum(comp.radius) || comp.radius < DRILL_LIMITS.min_radius_m || comp.radius > DRILL_LIMITS.max_radius_m)) {
        errors.push(`${p}.radius: must be in [${DRILL_LIMITS.min_radius_m}, ${DRILL_LIMITS.max_radius_m}] m`);
      }
      if (comp.length !== undefined && (!isFiniteNum(comp.length) || comp.length < DRILL_LIMITS.min_length_m || comp.length > DRILL_LIMITS.max_length_m)) {
        errors.push(`${p}.length: must be in [${DRILL_LIMITS.min_length_m}, ${DRILL_LIMITS.max_length_m}] m`);
      }
    } else {
      for (const k of DRILL_ONLY_COMPONENT_KEYS) {
        if (comp[k] !== undefined) errors.push(`${p}.${k}: only allowed on drill components`);
      }
    }
  });
  if (damperCount > DAMPER_LIMITS.max_per_design) {
    errors.push(`components: ${damperCount} dampers exceed max ${DAMPER_LIMITS.max_per_design}`);
  }

  // Last, so that a field's own message comes first; a number already reported is not repeated.
  const notFinite = [];
  checkAllFinite(design, '', notFinite);
  for (const e of notFinite) if (!errors.includes(e)) errors.push(e);

  return { ok: errors.length === 0, errors, warnings, resolved: design };
}

/** Stage 2 name for the `adf/1` validator (same function). */
export const validateAdf1Design = validateAdf1Structure;

/**
 * Standard empty V3 extension slots attached onto `design.stats.v3` by Orch 1-4.
 * Preserves 100% of `adf/0` top-level stats fields without collisions.
 */
export function emptyV3StatsExtensions() {
  return {
    format: ADF1_FORMAT,
    links_physics: [], // Orch 1: [{ id, mass_kg, volume_m3, com, inertia_3x3, principal_inertia, principal_quat, bbox, collider_hulls }]
    structural: null,  // Orch 3: { ok, max_stress_ratio, min_safety_factor, failed_joints[], stowed_clear }
    thermal: null,     // Orch 3: { radiator_area_m2, rejection_W_at_max, night_heater_W, max_steady_K, insulated }
    propulsion: null,  // Orch 4: { thrust_N, isp_s, twr_mars, dry_mass_kg, prop_mass_kg, delta_v_mps, max_range_km }
    exports: null,     // Orch 1: { content_hash, step_bytes, usda_bytes, usdz_bytes, mjcf_bytes, urdf_bytes }
  };
}

export const MOTOR_DEFAULTS = Object.freeze({
  efficiency: MOTOR.efficiency,
  w_per_kg: MOTOR.w_per_kg,
  nm_per_kg: MOTOR.nm_per_kg,
  n_per_kg: MOTOR.n_per_kg,
});
