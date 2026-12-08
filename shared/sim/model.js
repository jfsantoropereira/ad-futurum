import { MARS } from '../constants.js';
import { expandParts, eulerToMatrix, partCenterOffset, partHalfExtents } from '../design.js';
import { MATERIALS, MOTOR, WHEEL_RIM_M } from '../materials.js';
import { stockMass_kg, stockVolume_m3 } from '../resources.js';
import { cutAs, GROUND, massOf, soilDensity, SOILS, stateOre, volumeOf } from './soil.js';

// Every figure a machine drives or digs with comes from its design (mass,
// wheels, motors, scoop, hopper, centre of mass), Mars gravity and the ground
// it is on (soil.js). Nothing here is tuned per machine.
//
// A surface is one row of GROUND. Its firm-ground rolling coefficient is the
// floor; sinking in adds to it (Bekker, n = 1, with the row's pressure-sinkage
// moduli). What the wheels can push with is Mohr-Coulomb: the load on them
// times tan(friction angle), plus the soil's cohesion over the contact patches.
// `shear_m` is the shear deformation modulus that turns traction demand into
// slip (Janosi and Hanamoto). `froude` sets the ride limit, see rideSpeed().
export { GROUND, massOf, soilDensity, SOILS, stateOre, volumeOf };
export const surfaceOf = (surface) => surface === true ? GROUND.graded : surface === false || surface === undefined ? GROUND.loose
  : typeof surface === 'string' ? GROUND[surface] : surface;
// Wheels are driven up to this share of the grip limit. Past it slip runs away.
export const MAX_TRACTION_USE = 0.95;
// Share of scoop motor power that ends up as lifted soil in the hopper.
const LOADING_EFFICIENCY = 0.3;
// Static tip-over margins are halved for a moving machine.
const STABILITY_MARGIN = 0.5;
const MAX_SLIP = 0.6;
export const MIN_SPEED = 0.025;
export const EPS = 1e-9;

function radius(bbox) {
  return Math.hypot(Math.max(Math.abs(bbox.min[0]), Math.abs(bbox.max[0])),
    Math.max(Math.abs(bbox.min[2]), Math.abs(bbox.max[2])));
}

export function wheelGroundGeometry(part) {
  // Projection of a circular disc plus its half-width onto the up axis.
  const axleUp = eulerToMatrix(part.rot ?? [0, 0, 0])[5];
  const bottom = part.pos[1] - (part.radius * Math.sqrt(Math.max(0, 1 - axleUp ** 2)) +
    Math.abs(axleUp) * part.width / 2);
  return { bottom, contact: Math.abs(bottom) <= 0.05 + EPS && Math.abs(axleUp) <= 0.5 };
}

export function wheelRimLoadLimit(wheel) {
  const material = MATERIALS[wheel.material] ?? MATERIALS.aluminum;
  // Two sides of the rim carry the hub load. This direct stress estimate
  // omits fatigue, bending and shocks, so the design warns before yield.
  return 2 * wheel.width * Math.min(WHEEL_RIM_M, wheel.radius) * material.yield * 1e6;
}

export function wheelGroundLoadLimit(wheel, surface) {
  // Invert the pressure-sinkage equation at one radius of sinkage.
  return (2 / 3) * (surface.kc + wheel.width * surface.kphi) * Math.sqrt(2 * wheel.radius) * wheel.radius ** 1.5;
}

export function scoopGroundGeometry(part) {
  const m = eulerToMatrix(part.rot ?? [0, 0, 0]);
  const x = part.pos[0] + part.depth * (1.35 * m[0] - 0.75 * m[1]);
  const lip = part.pos[1] + part.depth * (1.35 * m[3] - 0.75 * m[4]);
  // The scoop slide moves vertically up to four cutting depths, as on the test range.
  const depth = m[0] >= 0.45 && x > 0 ? Math.max(0, Math.min(part.depth, 4 * part.depth - lip)) : 0;
  return { x, lip, depth };
}

let adf1ModelBridge = null;
/** Register `adf/1` geometry extractor for `machineModel` without circular imports. */
export function registerAdf1ModelBridge(fn) {
  adf1ModelBridge = fn;
}

export function machineModel(stats, design) {
  let scoopReach = 0, minWheel = Infinity, maxWheel = -Infinity, track = 0;
  let contactRadius = 0, wheelRadius = Infinity, radioW = 0, hopperVolume = 0;
  const wheels = [], hopper = [0, 0];
  let wheelBottom = Infinity;
  let adf1Clearance = null;
  const perf = stats.perf;
  const ratedDrive = perf.drive_rated_W;
  if (design?.format === 'adf/1' && adf1ModelBridge) {
    const g = adf1ModelBridge(design, stats);
    wheels.push(...g.wheels);
    wheelRadius = g.wheelRadius;
    wheelBottom = g.wheelBottom;
    contactRadius = g.contactRadius;
    minWheel = g.minWheel;
    maxWheel = g.maxWheel;
    track = g.track;
    adf1Clearance = g.clearance;
    scoopReach = g.scoopReach;
    radioW = g.radioW;
    hopper[0] = g.hopper[0];
    hopper[1] = g.hopper[1];
    hopperVolume = g.hopperVolume;
  } else {
    const parts = design ? expandParts(design) : [];
    for (const part of parts) {
      if (part.type === 'starlink') {
        const [width, height] = part.size ?? [0.59, 0.38];
        radioW += 335 * width * height;
      }
      if (part.type === 'wheel') {
        const { contact, bottom } = wheelGroundGeometry(part);
        if (ratedDrive !== undefined && !contact) continue;
        wheels.push({ radius: part.radius, width: part.width, load_limit_N: wheelRimLoadLimit(part) });
        wheelRadius = Math.min(wheelRadius, part.radius);
        wheelBottom = Math.min(wheelBottom, bottom);
        contactRadius = Math.max(contactRadius, Math.hypot(part.pos[0], part.pos[2]) + Math.max(part.radius, part.width / 2));
        minWheel = Math.min(minWheel, part.pos[0]);
        maxWheel = Math.max(maxWheel, part.pos[0]);
        track = Math.max(track, 2 * Math.abs(part.pos[2]));
      }
      if (part.type === 'hopper') {
        const [sx, sy, sz] = part.size ?? [1, 0.5, 1], volume = sx * sy * sz;
        hopper[0] += part.pos[0] * volume;
        hopper[1] += (part.pos[1] + sy / 2) * volume;
        hopperVolume += volume;
      }
      if (part.type !== 'scoop') continue;
      const scoop = scoopGroundGeometry(part);
      if (ratedDrive === undefined || scoop.depth > 0) scoopReach = Math.max(scoopReach, scoop.x);
    }
  }
  const auxW = (perf.compute_W ?? 0) + radioW;
  const physicalRadius = radius(stats.bbox);
  const structureRadius = Math.max(physicalRadius, perf.reactor_keep_out_radius_m ?? 0);
  const wheeled = Number.isFinite(wheelRadius);
  // Ground clearance between the axles: from the wheel bottoms up to the lowest
  // part over the ground between them, each part's box as it is mounted. With
  // nothing there the axles themselves, at the hubs, are the belly.
  let clearance = adf1Clearance ?? (wheeled ? wheelRadius : 0), under = Infinity;
  if (adf1Clearance === null && wheeled && maxWheel > minWheel) {
    const parts = design ? expandParts(design) : [];
    for (const part of parts) {
      if (part.type === 'wheel') continue;
      const h = partHalfExtents(part), o = partCenterOffset(part), m = eulerToMatrix(part.rot ?? [0, 0, 0]);
      const x = part.pos[0] + m[0] * o[0] + m[1] * o[1] + m[2] * o[2];
      const hx = Math.abs(m[0]) * h[0] + Math.abs(m[1]) * h[1] + Math.abs(m[2]) * h[2];
      if (x + hx <= minWheel + EPS || x - hx >= maxWheel - EPS) continue;
      const y = part.pos[1] + m[3] * o[0] + m[4] * o[1] + m[5] * o[2];
      under = Math.min(under, y - Math.abs(m[3]) * h[0] - Math.abs(m[4]) * h[1] - Math.abs(m[5]) * h[2]);
    }
    if (Number.isFinite(under)) clearance = Math.max(0, under - wheelBottom);
  }
  const machineRadius = wheeled ? Math.max(0.3, contactRadius) : physicalRadius;
  const floor = ratedDrive !== undefined && wheeled ? 0 : stats.bbox.min[1];
  const com = stats.com ?? [0, floor + 0.5, 0];
  return {
    mass_kg: stats.mass_kg,
    battery_Wh: perf.battery_Wh,
    charge_W: perf.battery_max_W,
    drive_W: Math.max(0, Math.min(perf.drive_W ?? 0, perf.battery_max_W - auxW)),
    aux_W: auxW,
    scoop_W: perf.scoop_W ?? 0,
    // This model applies the ride and power limits for each surface.
    max_speed_mps: ratedDrive !== undefined ? Infinity : Math.min(20, perf.top_speed_mps ?? 0),
    hopper_m3: perf.hopper_m3 ?? 0,
    hopper_kg: perf.hopper_kg ?? 0,
    fabricator_W: perf.fabricator_W ?? 0,
    refinery_W: perf.refinery_W ?? 0,
    apparatus: perf.apparatus ?? null,
    tank_m3: perf.tank_m3 ?? 0,
    cutter: perf.dig?.max_depth_m > 0 ? perf.dig : null,
    scoop_reach_m: scoopReach,
    wheelbase_m: Math.max(0, maxWheel - minWheel),
    track_m: track,
    axles: wheeled ? [minWheel, maxWheel] : [0, 0],
    wheels,
    wheel_radius_m: wheeled ? wheelRadius : 0,
    clearance_m: clearance,
    // Centre of mass in the design frame, measured up from the ground plane.
    com: [com[0], Math.max(0.05, com[1] - floor), com[2]],
    // Where the load sits: the hoppers' volume centroid, at their rims.
    hopper_at: hopperVolume ? [hopper[0] / hopperVolume, Math.max(0.3, hopper[1] / hopperVolume - floor)] : null,
    computer: (stats.counts?.computer ?? 0) > 0,
    linked: perf.linked,
    solar_W: perf.solar_W,
    reactor_W: perf.reactor_W ?? 0,
    radius_m: Math.min(3, machineRadius),
    // Width across the machine, which is the width of a head it carries.
    width_m: stats.bbox.max[2] - stats.bbox.min[2],
    structure_radius_m: structureRadius,
    physical_radius_m: physicalRadius,
    stowed_radius_m: radius(stats.states?.stowed.bbox ?? stats.bbox),
  };
}

// Rolling resistance and contact length of the wheel set on a surface, with
// the weight shared equally between wheels (the format has no suspension, so
// equal sharing is the assumption). Bekker pressure-sinkage with n = 1:
// sinkage z = (3 W / (2 (kc + b kphi) sqrt(D)))^(2/3) and compaction
// resistance (kc + b kphi) z^2 / 2 per wheel.
export function rollingResistance(model, normalN, surface) {
  const count = model.wheels.length;
  if (!count) return { coefficient: Infinity, contact_m: 0, sinkage_m: 0, grip: 0, overload: true };
  const share = normalN / count;
  let compaction = 0, contact = Infinity, sinkage = 0, area = 0, overload = false;
  for (const wheel of model.wheels) {
    const { radius: r, width, load_limit_N } = wheel;
    if (share >= wheelGroundLoadLimit(wheel, surface) || share > (load_limit_N ?? Infinity)) overload = true;
    const stiffness = surface.kc + width * surface.kphi, diameter = 2 * r;
    const z = Math.min(r, (3 * share / (2 * stiffness * Math.sqrt(diameter))) ** (2 / 3));
    const patch = Math.max(Math.sqrt(diameter * z), 0.05 * diameter);
    compaction += stiffness * z * z / 2;
    contact = Math.min(contact, patch);
    area += patch * width;
    sinkage = Math.max(sinkage, z);
  }
  // Thrust the ground can give per newton of load: friction, and cohesion over the patches.
  return { coefficient: surface.rolling + compaction / normalN, contact_m: contact, sinkage_m: sinkage,
    grip: surface.grip + surface.shear * area / normalN, overload };
}

// Share of wheel travel lost to slip when the wheels deliver `use` of the grip
// limit: thrust/limit = 1 - exp(-slip * contact / shear modulus).
export function slipAt(use, contact, surface) {
  if (!(use > 0)) return 0;
  return Math.min(MAX_SLIP, -surface.shear_m / contact * Math.log(1 - Math.min(use, 0.999)));
}

// Ride limit. A wheel walking over roughness of its own scale leaves the
// ground near a Froude number v^2 / (g r) of 1. With the suspension travel the
// browser range assumes (0.36 of the wheel radius) an autonomous machine keeps
// to 0.64 on unprepared ground. On a graded road the roughness is far smaller
// than the wheel, and the limit is 4. The smallest wheel sets it.
export function rideSpeed(model, on) {
  const surface = surfaceOf(on);
  return Math.min(model.max_speed_mps, Math.sqrt(surface.froude * MARS.g * model.wheel_radius_m));
}

// Pitch and roll a machine may take before it tips, as tangents, for a load in
// the hopper. Half the static margin.
export function stability(model, loadKg = 0) {
  let [x, y] = model.com;
  if (loadKg > 0 && model.hopper_at) {
    const total = model.mass_kg + loadKg;
    x = (x * model.mass_kg + model.hopper_at[0] * loadKg) / total;
    y = (y * model.mass_kg + model.hopper_at[1] * loadKg) / total;
  }
  const [rear, front] = model.axles;
  const lever = Math.max(0, Math.min(x - rear, front - x));
  const side = Math.max(0, model.track_m / 2 - Math.abs(model.com[2]));
  return { pitch: STABILITY_MARGIN * lever / y, roll: STABILITY_MARGIN * side / y };
}

// Speed and energy on a grade (rise over run, positive uphill). Speed is the
// lesser of the ride limit and what the drive motors can deliver through motor
// loss and slip against rolling resistance and the grade. A grade is refused
// when it needs more than MAX_TRACTION_USE of the grip, more thrust than the
// motors have at their launch speed, or more pitch than the machine can take.
export function driveRates(model, loadKg, on) {
  const surface = surfaceOf(on);
  const weight = (model.mass_kg + loadKg) * MARS.g;
  const ride = surface.drive === false ? 0 : rideSpeed(model, surface);
  const launch = Math.max(0.1, Math.min(0.6, 2 * model.wheel_radius_m));
  const thrust = model.drive_W * MOTOR.efficiency / launch;
  const pitch = stability(model, loadKg).pitch;
  const stopped = { speed_mps: 0, Wh_per_m: 0 };
  return (grade) => {
    const steep = Math.abs(grade);
    if (!model.drive_W || !(ride > 0) || steep > pitch) return stopped;
    const normal = weight / Math.sqrt(1 + grade * grade);
    const { coefficient, contact_m, grip, overload } = rollingResistance(model, normal, surface);
    // The same limit holds a machine on the way down.
    const use = (coefficient + steep) / grip;
    if (overload || !(use <= MAX_TRACTION_USE) || normal * (coefficient + steep) > thrust) return stopped;
    const force = normal * Math.max(0.03, coefficient + grade);
    const slip = slipAt((coefficient + Math.max(0, grade)) / grip, contact_m, surface);
    const efficiency = MOTOR.efficiency * (1 - slip);
    const speed = Math.min(ride, model.drive_W * efficiency / force);
    return { speed_mps: speed, Wh_per_m: (force / efficiency + model.aux_W / speed) / 3600, slip, rolling: coefficient, grip };
  };
}

export const driveOnSlope = (model, loadKg, grade) => driveRates(model, loadKg)(grade);

export function slopeLimit(model, loadKg, on) {
  const rate = driveRates(model, loadKg, on);
  if (rate(0).speed_mps < MIN_SPEED) return 0;
  let lo = 0, hi = 1;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (rate(mid).speed_mps >= MIN_SPEED) lo = mid;
    else hi = mid;
  }
  return lo;
}

// Force to push a blade of this width at this depth (the design's soil model),
// in a soil of the given cohesion.
export const cuttingForce = (width, depth, cohesion, density = MARS.regolith_density) =>
  width * (3 * density * MARS.g * depth * depth + 6 * cohesion * depth);

// A cutting pass. The machine stands on the material it cuts, and that
// material's row of GROUND gives both what the blade meets (cohesion) and
// what the wheels can push with. The blade takes the pull left after the
// wheels have moved the machine: with the wheels delivering a share u of the
// grip, pull = (u grip - rolling - grade) x normal load. Pushing harder leaves
// less wheel load in hand over rough ground, so the pass keeps to the ride
// speed times sqrt(1 - u); u is chosen for the most soil per second, which is
// u = (2 grip + rolling + grade) / (3 grip). Depth is what that pull cuts, up
// to the scoop's own depth. Speed is then the least of the ride margin, the
// drive power left after the scoop and the computer, and the rate at which
// the scoop motor can lift the cut into the hopper. `section` is the share of
// width x depth a pass removes: two thirds for a scoop's trough, all of it
// for a blade held to a level.
export function digPerformance(model, loadKg, maxDepth, width, grade, material, section = 2 / 3) {
  const cutter = model.cutter, soil = cutAs(material);
  if (!cutter || !model.drive_W || !SOILS.includes(soil) || !(maxDepth > 0)) return null;
  const surface = GROUND[soil];
  if (Math.abs(grade) > stability(model, loadKg).pitch) return null;
  const normal = (model.mass_kg + loadKg) * MARS.g / Math.hypot(1, grade);
  const { coefficient, contact_m, grip, overload } = rollingResistance(model, normal, surface);
  const moving = coefficient + grade;
  const best = Math.min(MAX_TRACTION_USE, (2 * grip + moving) / (3 * grip));
  const pull = (best * grip - moving) * normal;
  if (overload || !(pull > 0)) return null;
  const cohesion = surface.cohesion;
  const a = 3 * soilDensity(soil) * MARS.g * width, b = 6 * cohesion * width;
  const byPull = (-b + Math.sqrt(b * b + 4 * a * pull)) / (2 * a);
  const depth = Math.min(byPull, maxDepth, cutter.max_depth_m);
  const force = cuttingForce(width, depth, cohesion, soilDensity(soil));
  const use = Math.max(0, (force / normal + moving) / grip);
  const slip = slipAt(use, contact_m, surface);
  const efficiency = MOTOR.efficiency * (1 - slip);
  const driveW = Math.min(model.drive_W, model.charge_W - model.scoop_W - model.aux_W);
  if (!(driveW > 0)) return null;
  const resistance = force + normal * Math.max(0.03, moving);
  const area = section * width * depth;
  const lift = model.hopper_at?.[1] ?? 1;
  const limits = {
    traction: rideSpeed(model, surface) * Math.sqrt(Math.max(0, 1 - use)),
    power: driveW * efficiency / resistance,
    scoop: model.scoop_W * LOADING_EFFICIENCY / (soilDensity(soil) * MARS.g * lift * area),
  };
  let limit = 'traction';
  for (const key of ['power', 'scoop']) if (limits[key] < limits[limit]) limit = key;
  const speed = limits[limit];
  if (!(speed >= MIN_SPEED) || !(depth > 1e-6)) return null;
  const m3PerSecond = area * speed;
  // The scoop motor runs at its rating while cutting, as it does on the range.
  const watts = resistance * speed / efficiency + model.scoop_W + model.aux_W;
  return { depth, speed_mps: speed, m3PerSecond, Wh_per_m3: watts / (3600 * m3PerSecond), slip, grip, cohesion,
    limit: depth < byPull - 1e-9 && limit === 'traction' ? 'scoop_depth' : limit, pull_N: pull, force_N: force };
}

export function hopperSpace(model, state, material = 'regolith') {
  const solidKg = state.load_kg - stockMass_kg(state.stock, { phase: 'fluid' });
  return Math.max(0, Math.min(model.hopper_m3 - state.load_m3,
    (model.hopper_kg - solidKg) / soilDensity(material)));
}

export function tankSpace(model, state) {
  return Math.max(0, (model.tank_m3 ?? 0) - stockVolume_m3(state.stock, { phase: 'fluid' }));
}
