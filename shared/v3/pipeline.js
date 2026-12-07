// Staged `adf/1` evaluation pipeline (M5).
// Keeps `shared/design.js` (`adf/0`) synchronous and untouched while giving Orch 1-4
// clean, non-overlapping registration hooks to produce `adf/0`-compatible top-level
// stats (`mass_kg`, `cost_J`, `com`, `bbox`, `stowed_bbox`, `battery_Wh`, `drive_W`, ...)
// plus `stats.v3` (`links_physics`, `structural`, `thermal`, `propulsion`, `exports`).

import { MATERIALS, MOTOR, BATTERY_CHEM } from '../materials.js';
import {
  ADF1_FORMAT,
  actuatedJoints,
  actuatorMassKg,
  emptyV3StatsExtensions,
  isAdf1,
  validateAdf1Structure,
} from './contract.js';

const STAGE_ORDER = Object.freeze(['cad', 'structural', 'thermal', 'propulsion']);
const stages = new Map();

/**
 * Register a pipeline stage handler:
 * - `'cad'` (Orch 1): computes exact B-Rep `links_physics`, base `mass_kg`, `cost_J`, `com`, `bbox`, `stowed_bbox`, `exports`.
 * - `'structural'` (Orch 3): evaluates material yield / bending / joint loads / `stowed_q` bay clearance -> `stats.v3.structural`.
 * - `'thermal'` (Orch 3): evaluates radiators, night heating, steady-state temps -> `stats.v3.thermal`.
 * - `'propulsion'` (Orch 4): evaluates thrusters, TWR, delta-v, inter-site range -> `stats.v3.propulsion`.
 */
export function registerV3Stage(name, fn) {
  if (!STAGE_ORDER.includes(name)) {
    throw new RangeError(`Unknown V3 pipeline stage "${name}" (expected ${STAGE_ORDER.join(', ')})`);
  }
  if (typeof fn !== 'function') throw new TypeError(`Stage "${name}" handler must be a function`);
  stages.set(name, fn);
}

export function unregisterV3Stage(name) {
  stages.delete(name);
}

export function registeredV3Stages() {
  return STAGE_ORDER.filter((name) => stages.has(name));
}

function estimatePrimitiveVolume(cad) {
  if (!cad || typeof cad !== 'object') return 0.01;
  switch (cad.op) {
    case 'box':
      return cad.size[0] * cad.size[1] * cad.size[2];
    case 'wedge':
      return 0.5 * cad.size[0] * cad.size[1] * cad.size[2];
    case 'cylinder': {
      const r1 = cad.radius, r2 = cad.radius_top ?? r1;
      return (Math.PI * cad.height / 3) * (r1 * r1 + r1 * r2 + r2 * r2);
    }
    case 'capsule':
      return Math.PI * cad.radius * cad.radius * Math.max(0, cad.height - 2 * cad.radius)
        + (4 / 3) * Math.PI * cad.radius ** 3;
    case 'sphere':
      return (4 / 3) * Math.PI * cad.radius ** 3;
    case 'hemisphere':
      return (2 / 3) * Math.PI * cad.radius ** 3;
    case 'extrude': {
      const s = cad.sketch;
      let area = 0.05;
      if (s?.kind === 'rect' || s?.kind === 'rounded_rect') area = s.size[0] * s.size[1];
      else if (s?.kind === 'circle') area = Math.PI * s.radius * s.radius;
      return area * cad.depth;
    }
    case 'shell':
    case 'fillet':
    case 'chamfer':
    case 'transform':
      return estimatePrimitiveVolume(cad.target) * (cad.op === 'shell' ? 0.25 : 1);
    case 'boolean':
      return estimatePrimitiveVolume(cad.a);
    default:
      return 0.01;
  }
}

/**
 * Fallback base-stats estimator used when Orch 1's async B-Rep `'cad'` stage has not
 * been registered (e.g. unit tests or lightweight contract checks).
 */
export function estimateAdf1BaseStats(resolved) {
  let mass_kg = 0;
  let cost_J = 0;
  let battery_Wh = 0;
  let drive_W = 0;
  const links_physics = [];

  for (const link of resolved.links) {
    let linkMass = 0;
    let linkVol = 0;
    for (const solid of link.solids) {
      const mat = MATERIALS[solid.material] ?? MATERIALS.steel;
      const vol = Math.max(1e-6, estimatePrimitiveVolume(solid.cad));
      const m = vol * mat.density;
      linkVol += vol;
      linkMass += m;
      cost_J += m * mat.energy * 1e6;
    }
    mass_kg += linkMass;
    links_physics.push({
      id: link.id,
      mass_kg: linkMass,
      volume_m3: linkVol,
      com: link.pos ? [...link.pos] : [0, 0, 0],
      inertia_3x3: [
        [linkMass * 0.1, 0, 0],
        [0, linkMass * 0.1, 0],
        [0, 0, linkMass * 0.1],
      ],
      principal_inertia: [linkMass * 0.1, linkMass * 0.1, linkMass * 0.1],
      principal_quat: [1, 0, 0, 0],
      bbox: { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
      collider_hulls: [],
    });
  }

  for (const joint of actuatedJoints(resolved)) {
    const m = actuatorMassKg(joint.actuator, joint.type);
    mass_kg += m;
    cost_J += m * MOTOR.energy * 1e6;
    drive_W += joint.actuator.power_w;
  }

  for (const comp of resolved.components ?? []) {
    if (comp.type === 'battery' && Array.isArray(comp.size)) {
      const chem = BATTERY_CHEM[comp.chem] ?? BATTERY_CHEM.nmc;
      const vol = comp.size[0] * comp.size[1] * comp.size[2];
      const m = vol * chem.density;
      mass_kg += m;
      cost_J += m * chem.energy * 1e6;
      battery_Wh += m * chem.wh_per_kg;
    }
  }

  return {
    format: ADF1_FORMAT,
    mass_kg,
    cost_J,
    com: [0, 0, 0],
    bbox: { min: [-1, 0, -1], max: [1, 1, 1] },
    stowed_bbox: { min: [-1, 0, -1], max: [1, 1, 1] },
    battery_Wh,
    drive_W,
    v3: {
      ...emptyV3StatsExtensions(),
      links_physics,
    },
  };
}

/**
 * Evaluate an `adf/1` design through validation + all registered V3 stages in order.
 */
export async function evaluateAdf1(rawDesign, options = {}) {
  if (!isAdf1(rawDesign)) {
    return { ok: false, errors: [`format: expected "${ADF1_FORMAT}"`], warnings: [], resolved: null, stats: null };
  }
  const check = validateAdf1Structure(rawDesign);
  if (!check.ok) {
    return { ok: false, errors: check.errors, warnings: check.warnings, resolved: check.resolved, stats: null };
  }

  const resolved = check.resolved;
  const errors = [];
  const warnings = [...check.warnings];

  let stats;
  if (stages.has('cad')) {
    const cadRes = await stages.get('cad')(resolved, options);
    if (cadRes?.errors?.length) errors.push(...cadRes.errors);
    if (cadRes?.warnings?.length) warnings.push(...cadRes.warnings);
    stats = cadRes?.stats ?? estimateAdf1BaseStats(resolved);
  } else {
    stats = estimateAdf1BaseStats(resolved);
  }
  stats.v3 ??= emptyV3StatsExtensions();
  stats.base_mass_kg ??= stats.mass_kg;
  stats.base_cost_J ??= stats.cost_J;

  // M12: Run propulsion first so structural & thermal evaluate flyers with full engine/tank/leg mass.
  for (const name of ['propulsion', 'structural', 'thermal']) {
    if (!stages.has(name)) continue;
    const res = await stages.get(name)(resolved, stats, options);
    if (res?.errors?.length) errors.push(...res.errors);
    if (res?.warnings?.length) warnings.push(...res.warnings);
    if (res?.patch && typeof res.patch === 'object') {
      Object.assign(stats, res.patch);
    }
    if (res?.slot !== undefined) {
      stats.v3[name] = res.slot;
    }
  }

  return { ok: errors.length === 0, errors, warnings, resolved, stats };
}
