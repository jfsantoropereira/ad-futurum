// Full `adf/1` <-> V2/world compatibility bridge.
// Produces `adf/0`-compatible `stats` (with full `stats.v3`), `machineModel` geometry,
// Starship packer hull probes, and ISRU bill-of-materials for `adf/1` designs so players
// can design, validate, save, pack onto Starships, land, drive in MuJoCo 4.1, heat/cool
// in Korolev thermal, fabricate, and fly methalox flyers end-to-end using `adf/1`.

import { ECON, MARS } from '../constants.js';
import {
  BATTERY_CHEM,
  FABRICATOR,
  FLUIDS,
  ISRU_APPARATUS,
  MATERIALS,
  MOTOR,
  SOLAR_TECH,
} from '../materials.js';
import { designBillOfMaterials } from '../resources.js';
import {
  reactorGeometry,
  registerAdf1Bridge,
} from '../design.js';
import {
  digPerformance,
  driveRates,
  machineModel,
  MIN_SPEED,
  registerAdf1ModelBridge,
  wheelRimLoadLimit,
} from '../sim/model.js';
import {
  ADF1_FORMAT,
  actuatedJoints,
  actuatorMassKg,
  emptyV3StatsExtensions,
  isAdf1,
  resolveAdf1Params,
  validateAdf1Structure,
} from './contract.js';
import {
  computeForwardKinematics,
  expandWorldBBox,
  finalizeBBox,
  mat3Vec,
} from '../cad/kinematics.js';
import {
  estimateCadNodeGeometry,
  estimateComponentMassAndBbox,
  structuralPipelineStage,
} from '../sim/structural.js';
import { thermalPipelineStage } from '../sim/thermal.js';
import { propulsionStageHandler } from '../sim/propulsion.js';

function normalizeBBox(raw) {
  if (!raw || !Array.isArray(raw.min) || !Array.isArray(raw.max)) {
    return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] };
  }
  const min = [Number(raw.min[0]) || 0, Number(raw.min[1]) || 0, Number(raw.min[2]) || 0];
  const max = [Number(raw.max[0]) || 0, Number(raw.max[1]) || 0, Number(raw.max[2]) || 0];
  return {
    min,
    max,
    size: [
      Math.max(0, max[0] - min[0]),
      Math.max(0, max[1] - min[1]),
      Math.max(0, max[2] - min[2]),
    ],
  };
}

function linkLocalBoxes(resolved, link, linkPhysicsById) {
  const boxes = [];
  const phys = linkPhysicsById?.get(link.id);
  if (phys?.bbox?.min && phys?.bbox?.max) {
    boxes.push({ min: phys.bbox.min, max: phys.bbox.max });
    return boxes;
  }
  for (const solid of link.solids ?? []) {
    const geom = estimateCadNodeGeometry(solid.cad);
    if (geom?.bbox) boxes.push(geom.bbox);
  }
  for (const comp of resolved.components ?? []) {
    if (comp.link !== link.id) continue;
    const est = estimateComponentMassAndBbox(comp);
    if (est?.bbox) boxes.push(est.bbox);
  }
  if (!boxes.length) boxes.push({ min: [-0.05, -0.05, -0.05], max: [0.05, 0.05, 0.05] });
  return boxes;
}

function hullFromPoses(resolved, poses, center, axis, linkPhysicsById = null) {
  let maxR = 0;
  const a1 = (axis + 1) % 3;
  const a2 = (axis + 2) % 3;
  for (const link of resolved.links ?? []) {
    const pose = poses.get(link.id);
    if (!pose) continue;
    for (const box of linkLocalBoxes(resolved, link, linkPhysicsById)) {
      const xs = [box.min[0], box.max[0]];
      const ys = [box.min[1], box.max[1]];
      const zs = [box.min[2], box.max[2]];
      for (const x of xs) {
        for (const y of ys) {
          for (const z of zs) {
            const w = mat3Vec(pose.rotMat, [x, y, z]);
            const pt = [w[0] + pose.pos[0], w[1] + pose.pos[1], w[2] + pose.pos[2]];
            const r = Math.hypot(pt[a1] - center[a1], pt[a2] - center[a2]);
            if (r > maxR) maxR = r;
          }
        }
      }
    }
  }
  return maxR;
}

function hullForState(resolved, bbox, state, linkPhysicsById = null) {
  const poses = computeForwardKinematics(resolved, state);
  const center = bbox.min.map((m, i) => m + bbox.size[i] / 2);
  const hx = hullFromPoses(resolved, poses, center, 0, linkPhysicsById);
  const hy = hullFromPoses(resolved, poses, center, 1, linkPhysicsById);
  const hz = hullFromPoses(resolved, poses, center, 2, linkPhysicsById);
  const fallbackX = Math.hypot(bbox.size[1] / 2, bbox.size[2] / 2);
  const fallbackY = Math.hypot(bbox.size[0] / 2, bbox.size[2] / 2);
  const fallbackZ = Math.hypot(bbox.size[0] / 2, bbox.size[1] / 2);
  return {
    x: hx > 0 ? hx : fallbackX,
    y: hy > 0 ? hy : fallbackY,
    z: hz > 0 ? hz : fallbackZ,
  };
}

/** Hull probe callback compatible with `shared/packer.js` (`measureDesignHull`). */
export function measureAdf1Hull(rawDesign, state = 'deployed') {
  const res = resolveAdf1Params(rawDesign);
  const resolved = res?.resolved ?? rawDesign;
  const poses = computeForwardKinematics(resolved, state === 'stowed' ? 'stowed' : 'deployed');
  return (center, axis) => hullFromPoses(resolved, poses, center, axis, null);
}

/** Compute wheel radius/width/material for a `wheel_drive` component and its link. */
function inferWheelMetrics(comp, link, linkPhysicsById) {
  let radius = Number.isFinite(comp.radius) && comp.radius > 0 ? comp.radius : null;
  let width = Number.isFinite(comp.width) && comp.width > 0 ? comp.width : null;
  let material = comp.material || null;

  if (link) {
    for (const solid of link.solids ?? []) {
      if (!material && solid.material) material = solid.material;
      const cad = solid.cad;
      if (cad?.op === 'cylinder') {
        if (radius == null && Number.isFinite(cad.radius)) radius = cad.radius;
        if (width == null && Number.isFinite(cad.height)) width = cad.height;
      } else if (cad?.op === 'transform' && cad.target?.op === 'cylinder') {
        if (radius == null && Number.isFinite(cad.target.radius)) radius = cad.target.radius;
        if (width == null && Number.isFinite(cad.target.height)) width = cad.target.height;
      }
    }
    const phys = linkPhysicsById?.get(link.id);
    if (phys?.bbox?.min && phys?.bbox?.max) {
      const dx = phys.bbox.max[0] - phys.bbox.min[0];
      const dy = phys.bbox.max[1] - phys.bbox.min[1];
      const dz = phys.bbox.max[2] - phys.bbox.min[2];
      const dims = [dx, dy, dz].sort((a, b) => a - b);
      if (width == null && dims[0] > 0) width = dims[0];
      if (radius == null && dims[2] > 0) radius = dims[2] / 2;
    } else if (radius == null || width == null) {
      const boxes = linkLocalBoxes({ components: [] }, link, null);
      if (boxes.length) {
        const dx = boxes[0].max[0] - boxes[0].min[0];
        const dy = boxes[0].max[1] - boxes[0].min[1];
        const dz = boxes[0].max[2] - boxes[0].min[2];
        const dims = [dx, dy, dz].sort((a, b) => a - b);
        if (width == null && dims[0] > 0) width = dims[0];
        if (radius == null && dims[2] > 0) radius = dims[2] / 2;
      }
    }
  }

  return {
    radius: Math.max(0.05, radius ?? 0.35),
    width: Math.max(0.04, width ?? 0.2),
    material: material && MATERIALS[material] ? material : 'aluminum',
  };
}

/**
 * Extract wheel, hopper, scoop, radio, and ground-clearance geometry for an `adf/1`
 * design so `machineModel(stats, design)` works identically for `adf/0` and `adf/1`.
 */
export function extractAdf1MachineGeometry(rawDesign, stats) {
  const res = resolveAdf1Params(rawDesign);
  const resolved = res?.resolved ?? rawDesign;
  const poses = computeForwardKinematics(resolved, 'deployed');
  const linkById = new Map((resolved.links ?? []).map((l) => [l.id, l]));
  const linkPhysicsById = new Map((stats?.v3?.links_physics ?? []).map((lp) => [lp.id, lp]));

  let scoopReach = 0;
  let minWheel = Infinity;
  let maxWheel = -Infinity;
  let track = 0;
  let contactRadius = 0;
  let wheelRadius = Infinity;
  let wheelBottom = Infinity;
  let radioW = 0;
  let hopperVolume = 0;
  const hopper = [0, 0];
  const wheels = [];
  const wheelLinkIds = new Set();

  const worldPosOf = (linkId, localPos) => {
    const pose = poses.get(linkId);
    if (!pose) return localPos ? [...localPos] : [0, 0, 0];
    if (!localPos) return [...pose.pos];
    const rot = mat3Vec(pose.rotMat, localPos);
    return [pose.pos[0] + rot[0], pose.pos[1] + rot[1], pose.pos[2] + rot[2]];
  };

  for (const comp of resolved.components ?? []) {
    if (comp.type === 'starlink') {
      const w = comp.size?.[0] ?? 0.59;
      const h = comp.size?.[1] ?? 0.38;
      radioW += 335 * w * h;
    } else if (comp.type === 'wheel_drive') {
      const link = linkById.get(comp.link);
      const wPos = worldPosOf(comp.link, comp.pos);
      const { radius, width, material } = inferWheelMetrics(comp, link, linkPhysicsById);
      wheels.push({ radius, width, load_limit_N: wheelRimLoadLimit({ radius, width, material }) });
      if (comp.link) wheelLinkIds.add(comp.link);
      wheelRadius = Math.min(wheelRadius, radius);
      wheelBottom = Math.min(wheelBottom, wPos[1] - radius);
      contactRadius = Math.max(contactRadius, Math.hypot(wPos[0], wPos[2]) + Math.max(radius, width / 2));
      minWheel = Math.min(minWheel, wPos[0]);
      maxWheel = Math.max(maxWheel, wPos[0]);
      track = Math.max(track, 2 * Math.abs(wPos[2]));
    } else if (comp.type === 'hopper_bay') {
      const [sx, sy, sz] = comp.size ?? [1, 0.5, 1];
      const vol = sx * sy * sz;
      const wPos = worldPosOf(comp.link, comp.pos);
      hopper[0] += wPos[0] * vol;
      hopper[1] += (wPos[1] + sy / 2) * vol;
      hopperVolume += vol;
    } else if (comp.type === 'scoop_edge') {
      const wPos = worldPosOf(comp.link, comp.pos);
      const reach = Math.max(0.25, wPos[0] + (comp.depth ?? 0.3));
      scoopReach = Math.max(scoopReach, reach);
    }
  }

  // Ground clearance between axles: lowest non-wheel link bbox over the wheelbase.
  const wheeled = Number.isFinite(wheelRadius);
  let clearance = wheeled ? wheelRadius : 0;
  let under = Infinity;
  if (wheeled && maxWheel > minWheel) {
    for (const link of resolved.links ?? []) {
      if (wheelLinkIds.has(link.id)) continue;
      const pose = poses.get(link.id);
      if (!pose) continue;
      const acc = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      for (const box of linkLocalBoxes(resolved, link, linkPhysicsById)) {
        expandWorldBBox(acc, box, pose);
      }
      if (!Number.isFinite(acc.min[0])) continue;
      if (acc.max[0] <= minWheel + 1e-6 || acc.min[0] >= maxWheel - 1e-6) continue;
      under = Math.min(under, acc.min[1]);
    }
    if (Number.isFinite(under)) clearance = Math.max(0.02, under - wheelBottom);
  }

  return {
    wheels,
    wheelRadius,
    wheelBottom: Number.isFinite(wheelBottom) ? wheelBottom : 0,
    contactRadius,
    minWheel,
    maxWheel,
    track,
    clearance,
    scoopReach,
    radioW,
    hopper,
    hopperVolume,
  };
}

/**
 * Synchronous analytical base-stats estimator for `adf/1` designs (used when the async
 * OCCT B-Rep CAD worker output was not precomputed, e.g. sync `computeDesign()` calls).
 */
function estimateAdf1AnalyticalBase(resolved) {
  const posesDeployed = computeForwardKinematics(resolved, 'deployed');
  const posesStowed = computeForwardKinematics(resolved, 'stowed');
  const deployedAcc = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const stowedAcc = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };

  const compsByLink = new Map();
  for (const comp of resolved.components ?? []) {
    if (!compsByLink.has(comp.link)) compsByLink.set(comp.link, []);
    compsByLink.get(comp.link).push(comp);
  }
  const actuatorsByParent = new Map();
  for (const j of actuatedJoints(resolved)) {
    if (!actuatorsByParent.has(j.parent)) actuatorsByParent.set(j.parent, []);
    actuatorsByParent.get(j.parent).push(j);
  }

  let totalMass = 0;
  let totalCostJ = 0;
  let totalVolume = 0;
  let totalBatteryWh = 0;
  let totalDriveW = 0;
  let wx = 0, wy = 0, wz = 0;
  const links_physics = [];

  for (const link of resolved.links ?? []) {
    let linkMass = 0;
    let linkVol = 0;
    let lcx = 0, lcy = 0, lcz = 0;
    const linkBBoxAcc = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    const idPose = { pos: [0, 0, 0], rotMat: [1, 0, 0, 0, 1, 0, 0, 0, 1] };

    for (const solid of link.solids ?? []) {
      const mat = MATERIALS[solid.material] ?? MATERIALS.steel;
      const geom = estimateCadNodeGeometry(solid.cad);
      const vol = Math.max(1e-6, geom.volume_m3);
      const m = vol * mat.density;
      linkVol += vol;
      linkMass += m;
      totalVolume += vol;
      totalCostJ += m * mat.energy * 1e6 * (1 + ECON.structure_manufacturing_factor);
      lcx += geom.com[0] * m;
      lcy += geom.com[1] * m;
      lcz += geom.com[2] * m;
      expandWorldBBox(linkBBoxAcc, geom.bbox, idPose);
    }

    for (const comp of compsByLink.get(link.id) ?? []) {
      const est = estimateComponentMassAndBbox(comp);
      const m = Math.max(0, est.mass_kg ?? 0);
      linkMass += m;
      totalCostJ += componentCostJ(comp, m);
      if (comp.type === 'battery') {
        const chem = BATTERY_CHEM[comp.chem] ?? BATTERY_CHEM.nmc;
        totalBatteryWh += m * chem.wh_per_kg;
      }
      const p = comp.pos ?? [0, 0, 0];
      lcx += p[0] * m;
      lcy += p[1] * m;
      lcz += p[2] * m;
      if (est.bbox) expandWorldBBox(linkBBoxAcc, est.bbox, idPose);
    }

    for (const joint of actuatorsByParent.get(link.id) ?? []) {
      const m = actuatorMassKg(joint.actuator, joint.type);
      linkMass += m;
      totalCostJ += m * MOTOR.energy * 1e6;
      totalDriveW += joint.actuator.power_w;
      const p = joint.parent_pos ?? [0, 0, 0];
      lcx += p[0] * m;
      lcy += p[1] * m;
      lcz += p[2] * m;
    }

    const linkCom = linkMass > 0 ? [lcx / linkMass, lcy / linkMass, lcz / linkMass] : [0, 0, 0];
    const linkBBox = finalizeBBox(linkBBoxAcc);
    const sx = Math.max(0.05, linkBBox.size[0]);
    const sy = Math.max(0.05, linkBBox.size[1]);
    const sz = Math.max(0.05, linkBBox.size[2]);
    const ix = Math.max(1e-4, (linkMass / 12) * (sy * sy + sz * sz));
    const iy = Math.max(1e-4, (linkMass / 12) * (sx * sx + sz * sz));
    const iz = Math.max(1e-4, (linkMass / 12) * (sx * sx + sy * sy));

    const depPose = posesDeployed.get(link.id);
    const stwPose = posesStowed.get(link.id);
    if (depPose) {
      expandWorldBBox(deployedAcc, linkBBox, depPose);
      const off = mat3Vec(depPose.rotMat, linkCom);
      wx += linkMass * (depPose.pos[0] + off[0]);
      wy += linkMass * (depPose.pos[1] + off[1]);
      wz += linkMass * (depPose.pos[2] + off[2]);
    }
    if (stwPose) {
      expandWorldBBox(stowedAcc, linkBBox, stwPose);
    }

    totalMass += linkMass;
    links_physics.push({
      id: link.id,
      mass_kg: linkMass,
      volume_m3: linkVol,
      com: linkCom,
      inertia_3x3: [[ix, 0, 0], [0, iy, 0], [0, 0, iz]],
      principal_inertia: [ix, iy, iz],
      principal_quat: [1, 0, 0, 0],
      bbox: { min: linkBBox.min, max: linkBBox.max },
      collider_hulls: [],
    });
  }

  return {
    format: ADF1_FORMAT,
    name: resolved.name,
    kind: resolved.kind || 'machine',
    mass_kg: Math.max(0.01, totalMass),
    solid_volume_m3: Math.max(1e-5, totalVolume),
    cost_J: Math.max(1000, totalCostJ),
    com: totalMass > 0 ? [wx / totalMass, wy / totalMass, wz / totalMass] : [0, 0, 0],
    bbox: finalizeBBox(deployedAcc),
    stowed_bbox: finalizeBBox(stowedAcc),
    battery_Wh: totalBatteryWh,
    drive_W: totalDriveW,
    v3: {
      ...emptyV3StatsExtensions(),
      links_physics,
    },
  };
}

function componentCostJ(comp, massKg) {
  switch (comp.type) {
    case 'battery': {
      const chem = BATTERY_CHEM[comp.chem] ?? BATTERY_CHEM.nmc;
      return massKg * chem.energy * 1e6;
    }
    case 'solar_panel': {
      const tech = SOLAR_TECH[comp.tech] ?? SOLAR_TECH.silicon;
      const w = comp.size?.[0] ?? 1.0;
      const d = comp.size?.[1] ?? comp.size?.[2] ?? 0.5;
      const area = comp.area_m2 ?? (w * d);
      return area * tech.mj_per_m2 * 1e6;
    }
    case 'reactor':
      return massKg * 80e6;
    case 'fabricator':
      return massKg * FABRICATOR.energy * 1e6;
    case 'co2_capture':
    case 'water_extractor':
    case 'electrolyzer':
    case 'sabatier_reactor':
    case 'smelter':
      return massKg * (ISRU_APPARATUS[comp.type]?.energy ?? 120) * 1e6;
    case 'tank': {
      const mat = MATERIALS[comp.material] ?? MATERIALS.aluminum;
      return massKg * mat.energy * 1e6;
    }
    case 'computer':
    case 'starlink':
    case 'light':
    case 'lidar':
    case 'imu':
      return massKg * MATERIALS.electronics.energy * 1e6;
    case 'heater':
      return massKg * MATERIALS.copper.energy * 1e6;
    case 'thruster':
      return massKg * MATERIALS.titanium.energy * 1e6;
    default:
      return massKg * MATERIALS.aluminum.energy * 1e6;
  }
}

/** Build an ISRU bill of materials compatible with `world-fab.js`. */
export function adf1BillOfMaterials(rawDesign, stats = null) {
  const res = resolveAdf1Params(rawDesign);
  const resolved = res?.resolved ?? rawDesign;
  const parts = [];
  const computed = [];
  let idx = 0;

  for (const link of resolved.links ?? []) {
    for (const solid of link.solids ?? []) {
      const mat = MATERIALS[solid.material] ?? MATERIALS.aluminum;
      const geom = estimateCadNodeGeometry(solid.cad);
      const mass_kg = Math.max(0.01, geom.volume_m3 * mat.density);
      parts.push({ index: idx++, type: 'box', material: solid.material || 'aluminum' });
      computed.push({ mass_kg, volume_m3: geom.volume_m3, energy_J: mass_kg * mat.energy * 1e6 });
    }
  }

  for (const joint of actuatedJoints(resolved)) {
    const mass_kg = actuatorMassKg(joint.actuator, joint.type);
    parts.push({ index: idx++, type: 'motor', power_w: joint.actuator.power_w });
    computed.push({ mass_kg, motor_mass_kg: mass_kg, energy_J: mass_kg * MOTOR.energy * 1e6 });
  }

  for (const comp of resolved.components ?? []) {
    const est = estimateComponentMassAndBbox(comp);
    const mass_kg = Math.max(0, est.mass_kg ?? 0);
    if (!(mass_kg > 0)) continue;
    let mappedType = comp.type;
    if (comp.type === 'radiator' || comp.type === 'heat_exchanger') mappedType = 'box';
    else if (comp.type === 'heater') mappedType = 'motor';
    else if (comp.type === 'lidar' || comp.type === 'imu') mappedType = 'computer';
    else if (comp.type === 'thruster') mappedType = 'reactor'; // Earth-only high-precision turbomachinery
    else if (comp.type === 'landing_leg' || comp.type === 'cargo_bay' || comp.type === 'hopper_bay' || comp.type === 'scoop_edge' || comp.type === 'wheel_drive' || comp.type === 'hitch') mappedType = 'box';
    const mat = comp.material || (comp.type === 'heater' ? 'copper' : 'aluminum');
    parts.push({ index: idx++, type: mappedType, material: mat });
    computed.push({ mass_kg, shell_mass_kg: mass_kg, energy_J: componentCostJ(comp, mass_kg) });
  }

  if (!parts.length) {
    return { isru_fabricable: true, feedstocks_kg: {}, total_feedstock_kg: 0, earth_only_kg: 0, earth_only_parts: [] };
  }
  return designBillOfMaterials(parts, computed);
}

/**
 * Produce full `adf/0`-compatible `stats` (including `stats.v3`) for an `adf/1` design.
 * If `precomputedV3` is supplied (from async `evaluateAdf1WithCad`), its exact OCCT B-Rep
 * masses, inertias, bboxes, and staged V3 slots are preserved verbatim.
 */
export function computeAdf1Design(rawDesign, precomputedV3 = null) {
  if (!isAdf1(rawDesign)) {
    return { ok: false, errors: [`format: expected "${ADF1_FORMAT}"`], warnings: [] };
  }
  const check = validateAdf1Structure(rawDesign);
  if (!check.ok) {
    return { ok: false, errors: check.errors, warnings: check.warnings };
  }
  const resolved = check.resolved;
  const errors = [];
  const warnings = [...check.warnings];

  let v3Stats;
  if (precomputedV3) {
    if (!precomputedV3.ok) {
      return { ok: false, errors: precomputedV3.errors ?? ['adf/1 evaluation failed'], warnings: precomputedV3.warnings ?? warnings };
    }
    v3Stats = structuredClone(precomputedV3.stats);
    if (Array.isArray(precomputedV3.warnings)) {
      for (const w of precomputedV3.warnings) if (!warnings.includes(w)) warnings.push(w);
    }
  } else {
    v3Stats = estimateAdf1AnalyticalBase(resolved);
    v3Stats.base_mass_kg = v3Stats.mass_kg;
    v3Stats.base_cost_J = v3Stats.cost_J;

    for (const [name, fn] of [
      ['propulsion', propulsionStageHandler],
      ['structural', structuralPipelineStage],
      ['thermal', thermalPipelineStage],
    ]) {
      const res = fn(resolved, v3Stats, {});
      if (res?.errors?.length) errors.push(...res.errors);
      if (res?.warnings?.length) {
        for (const w of res.warnings) if (!warnings.includes(w)) warnings.push(w);
      }
      if (res?.patch && typeof res.patch === 'object') Object.assign(v3Stats, res.patch);
      if (res?.slot !== undefined) v3Stats.v3[name] = res.slot;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const jointById = new Map((resolved.joints ?? []).map((j) => [j.id, j]));
  const linkPhysicsById = new Map((v3Stats.v3?.links_physics ?? []).map((lp) => [lp.id, lp]));

  // Aggregate functional components into `counts` and `perf`
  const counts = {};
  let battery_Wh = 0;
  let battery_max_W = 0;
  let solar_W = 0;
  let compute_W = 0;
  let radio_W = 0;
  let reactor_W = 0;
  let reactor_radiator_m2 = 0;
  let reactor_keep_out_radius_m = 0;
  let fabricator_W = 0;
  let hopper_m3 = 0;
  let tank_m3 = 0;
  const tanks = {};
  const apparatus = {};
  let drive_rated_W = 0;
  let scoop_rated_W = 0;
  let scoopWidth = 0;
  let scoopMaxDepth = 0;

  for (const comp of resolved.components ?? []) {
    counts[comp.type] = (counts[comp.type] || 0) + 1;

    switch (comp.type) {
      case 'battery': {
        const chem = BATTERY_CHEM[comp.chem] ?? BATTERY_CHEM.nmc;
        const vol = comp.radius
          ? Math.PI * comp.radius * comp.radius * (comp.height ?? 0.1)
          : (comp.size ? comp.size[0] * comp.size[1] * comp.size[2] : 0.006);
        const mass = vol * chem.density;
        const wh = mass * chem.wh_per_kg;
        battery_Wh += wh;
        battery_max_W += wh * chem.c_rate;
        break;
      }
      case 'solar_panel': {
        const tech = SOLAR_TECH[comp.tech] ?? SOLAR_TECH.silicon;
        const w = comp.size?.[0] ?? 1.0;
        const d = comp.size?.[1] ?? comp.size?.[2] ?? 0.5;
        const area = comp.area_m2 ?? (w * d);
        solar_W += area * MARS.solar_peak * tech.efficiency;
        break;
      }
      case 'reactor': {
        const rg = reactorGeometry(comp);
        reactor_W += rg.power_W;
        reactor_radiator_m2 += rg.radiator_area_m2;
        reactor_keep_out_radius_m = Math.max(reactor_keep_out_radius_m, rg.keep_out_radius_m);
        break;
      }
      case 'fabricator': {
        const [sx, sy, sz] = comp.size ?? [1, 1, 1];
        const vol = sx * sy * sz;
        fabricator_W += vol * FABRICATOR.w_per_m3;
        break;
      }
      case 'co2_capture':
      case 'water_extractor':
      case 'electrolyzer':
      case 'sabatier_reactor':
      case 'smelter': {
        const spec = ISRU_APPARATUS[comp.type];
        const [sx, sy, sz] = comp.size ?? [1, 1, 1];
        const watts = sx * sy * sz * spec.w_per_m3;
        apparatus[`${comp.type}_W`] = (apparatus[`${comp.type}_W`] ?? 0) + watts;
        break;
      }
      case 'computer': {
        compute_W += Number.isFinite(comp.power_w) && comp.power_w > 0 ? comp.power_w : 25;
        break;
      }
      case 'starlink': {
        const w = comp.size?.[0] ?? 0.59;
        const h = comp.size?.[1] ?? 0.38;
        radio_W += 335 * w * h;
        break;
      }
      case 'tank': {
        const r = comp.radius ?? 0.3;
        const h = Math.max(comp.height ?? 2 * r, 2 * r);
        const cylH = Math.max(0, h - 2 * r);
        const vol = Math.PI * r * r * cylH + (4 / 3) * Math.PI * r ** 3;
        tank_m3 += vol;
        const fluidKey = comp.fluid;
        const fluid = FLUIDS[fluidKey];
        if (fluidKey && fluid && fluid.density > 0) {
          const kg = Number.isFinite(comp.prop_mass_kg) ? comp.prop_mass_kg : vol * fluid.density;
          if (kg > 0) tanks[fluidKey] = (tanks[fluidKey] || 0) + kg;
        }
        break;
      }
      case 'hopper_bay': {
        const [sx, sy, sz] = comp.size ?? [1, 0.5, 1];
        hopper_m3 += sx * sy * sz;
        counts.hopper = (counts.hopper || 0) + 1;
        break;
      }
      case 'wheel_drive': {
        counts.wheel = (counts.wheel || 0) + 1;
        const j = comp.joint ? jointById.get(comp.joint) : null;
        drive_rated_W += j?.actuator?.power_w ?? comp.power_w ?? 0;
        break;
      }
      case 'scoop_edge': {
        counts.scoop = (counts.scoop || 0) + 1;
        const j = comp.joint ? jointById.get(comp.joint) : null;
        scoop_rated_W += j?.actuator?.power_w ?? comp.power_w ?? 200;
        scoopWidth += comp.width ?? comp.size?.[2] ?? 0.4;
        scoopMaxDepth = Math.max(scoopMaxDepth, comp.depth ?? 0.15);
        break;
      }
      default:
        break;
    }
  }

  // Fallback to CAD battery_Wh if present
  if (!(battery_Wh > 0) && v3Stats.battery_Wh > 0) {
    battery_Wh = v3Stats.battery_Wh;
    battery_max_W = Math.max(battery_max_W, battery_Wh * BATTERY_CHEM.nmc.c_rate);
  }

  const mass_kg = Math.max(0.01, Number(v3Stats.mass_kg) || 0.01);
  const cost_J = Math.max(1000, Number(v3Stats.cost_J) || 1000);
  const solid_volume_m3 = v3Stats.v3?.links_physics?.reduce((s, lp) => s + (lp.volume_m3 || 0), 0)
    || v3Stats.solid_volume_m3
    || 0.01;

  const bbox = normalizeBBox(v3Stats.bbox);
  const stowedBbox = normalizeBBox(v3Stats.stowed_bbox ?? v3Stats.bbox);
  const deployedHull = hullForState(resolved, bbox, 'deployed', linkPhysicsById);
  const stowedHull = hullForState(resolved, stowedBbox, 'stowed', linkPhysicsById);

  const aux_W = compute_W + radio_W;
  const budget = Math.max(0, battery_max_W - aux_W);
  const weight = mass_kg * MARS.g;

  const perf = {
    weight_mars_N: weight,
    battery_Wh,
    battery_max_W,
    solar_W,
    compute_W,
    aux_W,
    wheels: counts.wheel || 0,
    linked: Boolean(counts.starlink),
  };
  if (counts.reactor) Object.assign(perf, { reactor_W, reactor_radiator_m2, reactor_keep_out_radius_m });
  if (counts.fabricator) perf.fabricator_W = fabricator_W;
  if (hopper_m3 > 0) {
    perf.hopper_m3 = hopper_m3;
    perf.hopper_kg = hopper_m3 * MARS.regolith_density;
  }
  if (Object.keys(tanks).length) perf.tank_contents_kg = tanks;
  if (counts.tank) perf.tank_m3 = tank_m3;
  const apparatusRows = Object.entries(apparatus).filter(([, w]) => w > 0);
  if (apparatusRows.length) {
    perf.refinery_W = apparatusRows.reduce((s, [, w]) => s + w, 0);
    perf.apparatus = Object.fromEntries(apparatusRows);
  }
  if (counts.wheel) {
    perf.drive_rated_W = drive_rated_W;
    perf.ground_wheels = counts.wheel;
    perf.drive_W = Math.min(drive_rated_W, budget);
    perf.drive_surface = 'loose';
  }
  if (counts.scoop) {
    perf.scoop_rated_W = scoop_rated_W;
    perf.scoop_W = scoop_rated_W;
    perf.dig = {
      surface: 'loose',
      width_m: scoopWidth,
      max_depth_m: scoopMaxDepth,
      usable_depth_m: 0,
      force_N: 0,
      traction_N: 0,
      rate_m3_h: 0,
    };
  }
  if (v3Stats.v3?.propulsion?.has_propulsion) {
    const p = v3Stats.v3.propulsion;
    perf.thruster_N = p.thrust_n;
    perf.isp_s = p.isp_s;
    perf.twr_mars = p.takeoff_twr ?? p.twr_mars;
    perf.delta_v_mps = p.delta_v_mps;
    perf.can_liftoff = p.can_liftoff;
    perf.max_range_km = p.max_range_km;
  }

  const powered = drive_rated_W > 0 || scoop_rated_W > 0 || actuatedJoints(resolved).length > 0;
  if (powered && !counts.computer) warnings.push('no computer: nothing commands the motors. Add a "computer" component');
  if (powered && !perf.linked) warnings.push('no link: add a "starlink" component so it can be operated remotely');

  const solidCount = (resolved.links ?? []).reduce((s, l) => s + (l.solids?.length ?? 0), 0);
  const parts_count = Math.max(1, solidCount + (resolved.components?.length ?? 0) + actuatedJoints(resolved).length);

  const stats = {
    ok: true,
    errors: [],
    warnings,
    format: ADF1_FORMAT,
    name: resolved.name,
    kind: resolved.kind || 'machine',
    ...(v3Stats.content_hash ? { content_hash: v3Stats.content_hash } : {}),
    parts_count,
    counts,
    mass_kg,
    solid_volume_m3,
    cost_J,
    bbox,
    hull: deployedHull,
    stowed_bbox: stowedBbox,
    com: Array.isArray(v3Stats.com) && v3Stats.com.length === 3 ? v3Stats.com : [0, bbox.min[1] + bbox.size[1] / 2, 0],
    battery_Wh,
    drive_W: perf.drive_W ?? v3Stats.drive_W ?? 0,
    perf,
    states: {
      stowed: { bbox: stowedBbox, hull: stowedHull },
      deployed: { bbox, hull: deployedHull },
    },
    manufacturability: adf1BillOfMaterials(resolved, v3Stats),
    v3: v3Stats.v3,
  };

  if (counts.wheel) {
    const model = machineModel(stats, resolved);
    const flat = driveRates(model, 0, 'loose')(0);
    perf.top_speed_mps = flat.speed_mps;
    perf.range_km = flat.Wh_per_m ? perf.battery_Wh / flat.Wh_per_m / 1000 : 0;
    if (perf.drive_W && flat.speed_mps < MIN_SPEED) {
      warnings.push('cannot drive on flat loose soil. Check wheel load and available drive power');
    }
    if (perf.dig?.max_depth_m > 0 && model.hopper_m3 > 0) {
      const cut = digPerformance(model, 0, perf.dig.max_depth_m, perf.dig.width_m, 0, 'loose');
      if (cut) {
        Object.assign(perf.dig, {
          usable_depth_m: cut.depth,
          force_N: cut.force_N,
          traction_N: cut.pull_N,
          rate_m3_h: cut.m3PerSecond * 3600,
          speed_mps: cut.speed_mps,
          Wh_per_m3: cut.Wh_per_m3,
          limit: cut.limit,
        });
      }
    }
  }

  return stats;
}

// Register `adf/1` hooks into `shared/design.js` and `shared/sim/model.js` without circular TDZ.
registerAdf1Bridge({
  computeAdf1Design,
  measureAdf1Hull,
  adf1BillOfMaterials,
});
registerAdf1ModelBridge(extractAdf1MachineGeometry);
