// Design format adf/0: validation, expansion and physics.
// A design is a list of parts. Frame: +X forward, +Y up, +Z right. Meters,
// degrees. The same code runs on the server (pricing) and in the browser.
//
// Nothing here trusts numbers supplied by the author except geometry.
// Mass, energy cost and performance are always derived.

import { MATERIALS, FLUIDS, BATTERY_CHEM, SOLAR_TECH, MOTOR, FABRICATOR, ISRU_APPARATUS, WHEEL_RIM_M } from './materials.js';
import { designBillOfMaterials } from './resources.js';
import { MARS, ECON, FORMAT } from './constants.js';
import { driveRates, digPerformance, GROUND, machineModel, MIN_SPEED,
  scoopGroundGeometry, wheelGroundGeometry, wheelGroundLoadLimit, wheelRimLoadLimit } from './sim/model.js';

// Bump when computeDesign output or the geometry used for stored hull probes changes.
export const DESIGN_STATS_VERSION = 6;

export const LIMITS = { max_parts: 600, min_dim: 0.002, max_dim: 400, max_name: 48 };

export const STRUCTURAL = ['box', 'cylinder', 'sphere', 'hemisphere', 'capsule', 'wedge'];
// ISRU plant equipment: boxes whose volume sets power and mass (ISRU_APPARATUS).
export const APPARATUS = Object.keys(ISRU_APPARATUS);
export const FUNCTIONAL = ['battery', 'motor', 'wheel', 'rotor', 'scoop', 'hopper', 'solar_panel', 'tank', 'computer', 'light', 'antenna', 'starlink', 'reactor', 'fabricator', ...APPARATUS];
export const PART_TYPES = [...STRUCTURAL, ...FUNCTIONAL];

const PI = Math.PI;
const D2R = PI / 180;

// ---------- math ----------

export function eulerToMatrix(rot) {
  // XYZ intrinsic order, matching THREE.Euler default. Degrees in.
  const [x, y, z] = rot.map((d) => d * D2R);
  const a = Math.cos(x), b = Math.sin(x), c = Math.cos(y), d = Math.sin(y), e = Math.cos(z), f = Math.sin(z);
  return [
    c * e, -c * f, d,
    a * f + b * e * d, a * e - b * f * d, -b * c,
    b * f - a * e * d, b * e + a * f * d, a * c,
  ];
}

function num(v, fallback) { return typeof v === 'number' && Number.isFinite(v) ? v : fallback; }
function vec3(v, fallback = [0, 0, 0]) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n)) ? v.slice() : fallback.slice();
}

// ---------- expansion (array + mirror) ----------

const MIRROR_ROT = { x: [1, -1, -1], y: [-1, 1, -1], z: [-1, -1, 1] };
const AXIS = { x: 0, y: 1, z: 2 };

/** Flat list of parts with pos/rot filled in and array/mirror applied. */
export function expandParts(design, state = 'deployed') {
  if (state !== 'deployed' && state !== 'stowed') throw new RangeError('Unknown design state');
  const out = [];
  const parts = Array.isArray(design?.parts) ? design.parts : [];
  const cap = LIMITS.max_parts * 4;
  for (let index = 0; index < parts.length && out.length < cap; index++) {
    const src = parts[index];
    if (!src || typeof src !== 'object') continue;
    const remaining = cap - out.length;
    const stowed = state === 'stowed' ? src.stowed : undefined;
    const deployedPos = vec3(src.pos);
    const shape = stowed?.size ? { type: 'box', size: stowed.size } : {};
    const base = {
      ...src, ...shape, pos: vec3(stowed?.pos, deployedPos), rot: vec3(stowed?.rot, vec3(src.rot)), index,
    };
    delete base.array; delete base.mirror;
    delete base.stowed;
    let copies = [base];
    // Use the deployed layout to decide which mirrored copies exist in both states.
    const mirrorPositions = stowed ? [deployedPos] : null;
    if (src.array && Array.isArray(src.array.count) && Array.isArray(src.array.step)) {
      const [nx, ny, nz] = src.array.count.map((n) => Math.max(1, Math.min(LIMITS.max_parts, Math.floor(num(n, 1)))));
      const [dx, dy, dz] = vec3(src.array.step);
      copies = [];
      for (let i = 0; i < nx && copies.length < remaining; i++) for (let j = 0; j < ny && copies.length < remaining; j++) for (let k = 0; k < nz && copies.length < remaining; k++) {
        copies.push({ ...base, pos: [base.pos[0] + i * dx, base.pos[1] + j * dy, base.pos[2] + k * dz] });
        if (mirrorPositions) mirrorPositions[copies.length - 1] = [deployedPos[0] + i * dx, deployedPos[1] + j * dy, deployedPos[2] + k * dz];
      }
    }
    const mirrors = typeof src.mirror === 'string' ? src.mirror.slice(0, 3).split('').filter((m) => m in AXIS) : [];
    for (const m of mirrors) {
      const a = AXIS[m];
      const count = copies.length;
      for (let i = 0; i < count && copies.length < remaining; i++) {
        const p = copies[i];
        const reference = mirrorPositions?.[i] ?? p.pos;
        if (Math.abs(reference[a]) <= 1e-9) continue;
        const pos = p.pos.slice(); pos[a] = -pos[a];
        const rot = p.rot.map((r, i) => r * MIRROR_ROT[m][i]);
        copies.push({ ...p, pos, rot, mirrored: (p.mirrored || '') + m });
        if (mirrorPositions) {
          const mirrored = reference.slice(); mirrored[a] = -mirrored[a];
          mirrorPositions.push(mirrored);
        }
      }
    }
    out.push(...copies);
  }
  return out;
}

// ---------- per-part physics ----------

function shellVolume(outer, inner, t) { return t > 0 ? Math.max(0, outer - Math.max(0, inner)) : outer; }

function frustum(r1, r2, h) { return (PI * h / 3) * (r1 * r1 + r1 * r2 + r2 * r2); }

/** Local half extents [hx,hy,hz] of the part before rotation. */
export function partHalfExtents(p) {
  switch (p.type) {
    case 'box': case 'wedge': case 'battery': case 'hopper': case 'computer': case 'fabricator':
    case 'co2_capture': case 'water_extractor': case 'electrolyzer': case 'sabatier_reactor': case 'smelter': {
      if (p.type === 'battery' && p.radius) return [p.radius, num(p.height, 0.1) / 2, p.radius];
      const s = vec3(p.size, [1, 1, 1]); return [s[0] / 2, s[1] / 2, s[2] / 2];
    }
    case 'cylinder': { const r = Math.max(num(p.radius, 0.5), num(p.radius_top, 0)); return [r, num(p.height, 1) / 2, r]; }
    case 'capsule': case 'tank': { const r = num(p.radius, 0.5); return [r, Math.max(num(p.height, 2 * r), 2 * r) / 2, r]; }
    case 'sphere': { const r = num(p.radius, 0.5); return [r, r, r]; }
    case 'hemisphere': { const r = num(p.radius, 0.5); return [r, r / 2, r]; }
    case 'motor': { const g = motorGeometry(p); return [g.radius, g.length / 2, g.radius]; }
    case 'reactor': return reactorGeometry(p).size.map((n) => n / 2);
    case 'wheel': { const r = num(p.radius, 0.3); return [r, r, num(p.width, 0.2) / 2]; }
    case 'rotor': { const r = num(p.radius, 0.5); return [r, 0.05 + r * 0.04, r]; }
    case 'scoop': { const w = num(p.width, 1), d = num(p.depth, 0.15); return [d * 1.5, d * 1.5, w / 2]; }
    case 'solar_panel': { const s = Array.isArray(p.size) ? p.size : [1, 1]; return [num(s[0], 1) / 2, 0.02, num(s[1], 1) / 2]; }
    case 'light': { const r = num(p.radius, 0.08); return [r, r, r]; }
    case 'antenna': { const r = num(p.radius, 0.5); return [r, r * 0.25, r]; }
    case 'starlink': { const s = Array.isArray(p.size) ? p.size : [0.59, 0.38]; return [num(s[0], 0.59) / 2, 0.03, num(s[1], 0.38) / 2]; }
    default: return [0.5, 0.5, 0.5];
  }
}

/** Offset from a part's pos to the center of its bounding box (local frame).
 *  Only hemispheres are not centered: their pos is the center of the flat base. */
export function partCenterOffset(p) {
  return p.type === 'hemisphere' ? [0, num(p.radius, 0.5) / 2, 0] : [0, 0, 0];
}

export function motorGeometry(p) {
  const mass = Math.max(0, num(p.power_w, 0)) / MOTOR.w_per_kg;
  const vol = mass / MOTOR.density;
  let radius = num(p.radius, 0);
  if (!(radius > 0)) radius = Math.cbrt(vol / (PI * 1.6)); // length = 1.6 r by default
  radius = Math.max(radius, 0.01);
  const length = Math.max(vol / (PI * radius * radius), 0.01);
  return { mass, radius, length };
}

const REACTOR_MIN_W = 1000;
const REACTOR_MAX_W = 40000;
const REACTOR_ENERGY_MJ_PER_KG = 80; // Game manufacturing cost.

export function reactorGeometry(p) {
  const power_W = num(p.power_w, REACTOR_MIN_W);
  // NASA Kilopower estimates: ~400 kg at 0.8 kWe (NTRS 20140011723),
  // 1,304 kg at 8 kWe and 25% conversion (20190029259). NASA Fission Surface
  // Power targets a 40 kWe system under 6 t. Use 5,900 kg as the game anchor.
  const mass_kg = power_W <= 8000
    ? 400 + (power_W - 800) * (1304 - 400) / (8000 - 800)
    : 1304 + (power_W - 8000) * (5900 - 1304) / (REACTOR_MAX_W - 8000);
  // Extend 25% conversion across the range. Game radiator values: 450 K
  // against 210 K, emissivity 0.9, with two emitting faces per square metre.
  const waste_heat_W = power_W * (1 / 0.25 - 1);
  const radiator_area_m2 = waste_heat_W / (2 * 0.9 * 5.670374419e-8 * (450 ** 4 - 210 ** 4));
  // A game siting allowance, scaled at constant irradiance by the inverse-square law.
  const keep_out_radius_m = 100 * Math.sqrt(power_W / 10000);
  // Game proportions for the body and panel thickness.
  const scale = Math.cbrt(mass_kg / 1304);
  const body_diameter_m = 0.9 * scale, body_height_m = 1.4 * scale;
  const radiator_side_m = Math.sqrt(radiator_area_m2), radiator_thickness_m = 0.08;
  const width = Math.max(body_diameter_m, radiator_side_m);
  return {
    power_W, mass_kg, waste_heat_W, radiator_area_m2, keep_out_radius_m,
    body_diameter_m, body_height_m, radiator_side_m, radiator_thickness_m,
    size: [width, body_height_m + radiator_thickness_m, width],
  };
}

function motorOf(power_w) {
  const p = Math.max(0, num(power_w, 0));
  const mass = p / MOTOR.w_per_kg;
  return { power_w: p, mass, energy_J: mass * MOTOR.energy * 1e6 };
}

function rotorThrustAtPower(watts, area, figureOfMerit) {
  // Ideal actuator disk power T * sqrt(T / (2 * rho * area)).
  return Math.cbrt((watts * MOTOR.efficiency * figureOfMerit) ** 2 * 2 * MARS.air_density * area);
}

/** Compute one expanded part. Returns { mass_kg, energy_J, ...derived }. */
export function computePart(p) {
  const mat = MATERIALS[p.material];
  const t = Math.max(0, num(p.shell, 0));
  const structural = (vol, material = mat) => {
    const mass = vol * material.density;
    return { volume_m3: vol, mass_kg: mass, energy_J: mass * material.energy * 1e6 * (1 + ECON.structure_manufacturing_factor) };
  };
  switch (p.type) {
    case 'box': {
      const [x, y, z] = vec3(p.size, [1, 1, 1]);
      const inner = [x, y, z].reduce((vol, dim) => vol * Math.max(0, dim - 2 * t), 1);
      return structural(shellVolume(x * y * z, inner, t));
    }
    case 'wedge': {
      const [x, y, z] = vec3(p.size, [1, 1, 1]);
      const solid = x * y * z / 2;
      const area = x * z + y * z + Math.hypot(x, y) * z + x * y;
      return structural(t > 0 ? Math.min(solid, area * t) : solid);
    }
    case 'cylinder': {
      const r1 = num(p.radius, 0.5), r2 = num(p.radius_top, r1), h = num(p.height, 1);
      const inner = p.open ? frustum(Math.max(0, r1 - t), Math.max(0, r2 - t), h) : frustum(Math.max(0, r1 - t), Math.max(0, r2 - t), Math.max(0, h - 2 * t));
      return structural(shellVolume(frustum(r1, r2, h), inner, t));
    }
    case 'sphere': {
      const r = num(p.radius, 0.5);
      return structural(shellVolume(4 / 3 * PI * r ** 3, 4 / 3 * PI * Math.max(0, r - t) ** 3, t));
    }
    case 'hemisphere': {
      const r = num(p.radius, 0.5);
      const solid = 2 / 3 * PI * r ** 3;
      return structural(t > 0 ? Math.min(solid, 2 / 3 * PI * (r ** 3 - Math.max(0, r - t) ** 3) + PI * r * r * t) : solid);
    }
    case 'capsule': {
      const r = num(p.radius, 0.5), h = Math.max(num(p.height, 2 * r), 2 * r), ri = Math.max(0, r - t);
      const v = (rr) => PI * rr * rr * (h - 2 * r) + 4 / 3 * PI * rr ** 3;
      return structural(shellVolume(v(r), v(ri), t));
    }
    case 'battery': {
      const chem = BATTERY_CHEM[p.chem] || BATTERY_CHEM.nmc;
      const vol = p.radius ? PI * p.radius ** 2 * num(p.height, 0.1) : vec3(p.size, [0.3, 0.1, 0.2]).reduce((a, b) => a * b, 1);
      const mass = vol * chem.density;
      const wh = mass * chem.wh_per_kg;
      return { volume_m3: vol, mass_kg: mass, energy_J: mass * chem.energy * 1e6, capacity_Wh: wh, max_power_W: wh * chem.c_rate };
    }
    case 'motor': {
      const m = motorOf(p.power_w);
      return { volume_m3: m.mass / MOTOR.density, mass_kg: m.mass, energy_J: m.energy_J, power_W: m.power_w, ...motorGeometry(p) };
    }
    case 'wheel': {
      const r = num(p.radius, 0.3), w = num(p.width, 0.2);
      const tire = MATERIALS[p.material] || MATERIALS.aluminum;
      const rimVolume = (2 * PI * r * w + 2 * PI * r * r * 0.35) * WHEEL_RIM_M;
      const rimMass = rimVolume * tire.density;
      const m = motorOf(p.motor_w);
      return { volume_m3: rimVolume + m.mass / MOTOR.density, mass_kg: rimMass + m.mass, energy_J: rimMass * tire.energy * 1e6 * 1.2 + m.energy_J, power_W: m.power_w, radius: r, width: w };
    }
    case 'rotor': {
      const r = num(p.radius, 0.5), blades = Math.max(2, Math.min(8, Math.floor(num(p.blades, 2))));
      const chord = num(p.chord, 0.12 * r);
      const bladeMass = blades * chord * r * (0.08 * chord) * MATERIALS.cfrp.density * 0.35 + 0.02 * r * 10;
      const m = motorOf(p.motor_w);
      const A = PI * r * r, rho = MARS.air_density;
      const vtip = 0.7 * MARS.speed_of_sound;
      const solidity = blades * chord / (PI * r);
      // Integrate blade lift from root to tip at constant chord. The local
      // dynamic pressure grows with the square of radius, so the mean is 1/3
      // of the tip pressure. Use a mean lift coefficient of 0.72.
      const tBlade = 0.72 * solidity * rho * A * vtip ** 2 / 6;
      const FM = 0.55;
      const tPower = rotorThrustAtPower(m.power_w, A, FM);
      return {
        volume_m3: bladeMass / MATERIALS.cfrp.density + m.mass / MOTOR.density,
        mass_kg: bladeMass + m.mass, energy_J: bladeMass * MATERIALS.cfrp.energy * 1e6 * 1.2 + m.energy_J,
        power_W: m.power_w, disk_area_m2: A, thrust_N: Math.min(tBlade, tPower), thrust_blade_limit_N: tBlade, thrust_power_limit_N: tPower, figure_of_merit: FM,
      };
    }
    case 'scoop': {
      const w = num(p.width, 1), d = num(p.depth, 0.15);
      const material = mat || MATERIALS.steel;
      const volume = w * d * 3.2 * 0.008;
      const mass = volume * material.density;
      const m = motorOf(p.motor_w);
      return { volume_m3: volume + m.mass / MOTOR.density, mass_kg: mass + m.mass, energy_J: mass * material.energy * 1e6 * 1.2 + m.energy_J, power_W: m.power_w, width: w, depth: d };
    }
    case 'hopper': {
      const [x, y, z] = vec3(p.size, [1, 0.5, 1]);
      const tt = t || 0.004, material = mat || MATERIALS.aluminum;
      const vol = (x * z + 2 * x * y + 2 * y * z) * tt;
      return { ...structural(vol, material), capacity_m3: Math.max(0, x - 2 * tt) * Math.max(0, y - tt) * Math.max(0, z - 2 * tt) };
    }
    case 'solar_panel': {
      const tech = SOLAR_TECH[p.tech] || SOLAR_TECH.silicon;
      const s = Array.isArray(p.size) ? p.size : [1, 1];
      const area = num(s[0], 1) * num(s[1], 1);
      return { volume_m3: area * 0.04, mass_kg: area * tech.kg_per_m2, energy_J: area * tech.mj_per_m2 * 1e6, area_m2: area, power_W: area * tech.efficiency * MARS.surface_irradiance };
    }
    case 'reactor': {
      const geometry = reactorGeometry(p);
      const volume_m3 = PI * (geometry.body_diameter_m / 2) ** 2 * geometry.body_height_m +
        geometry.radiator_area_m2 * geometry.radiator_thickness_m;
      return { ...geometry, volume_m3, energy_J: geometry.mass_kg * REACTOR_ENERGY_MJ_PER_KG * 1e6 };
    }
    case 'fabricator': {
      const volume_m3 = p.size[0] * p.size[1] * p.size[2], mass_kg = volume_m3 * FABRICATOR.density;
      return { volume_m3, mass_kg, energy_J: mass_kg * FABRICATOR.energy * 1e6, power_W: volume_m3 * FABRICATOR.w_per_m3 };
    }
    case 'co2_capture': case 'water_extractor': case 'electrolyzer': case 'sabatier_reactor': case 'smelter': {
      const spec = ISRU_APPARATUS[p.type];
      const volume_m3 = p.size[0] * p.size[1] * p.size[2], mass_kg = volume_m3 * spec.density;
      return { volume_m3, mass_kg, energy_J: mass_kg * spec.energy * 1e6, power_W: volume_m3 * spec.w_per_m3 };
    }
    case 'tank': {
      const r = num(p.radius, 0.5), h = Math.max(num(p.height, 2 * r), 2 * r);
      const tt = t || 0.004, material = mat || MATERIALS.aluminum, ri = Math.max(0, r - tt);
      const v = (rr) => PI * rr * rr * (h - 2 * r) + 4 / 3 * PI * rr ** 3;
      const wall = v(r) - v(ri);
      const fluid = FLUIDS[p.contents] || FLUIDS.empty;
      const fill = Math.max(0, Math.min(1, num(p.fill, fluid === FLUIDS.empty ? 0 : 1)));
      const contents = v(ri) * fill * fluid.density;
      const s = structural(wall, material);
      return { volume_m3: wall + (contents > 0 ? v(ri) * fill : 0), mass_kg: s.mass_kg + contents, energy_J: s.energy_J + contents * fluid.energy * 1e6, capacity_m3: v(ri), contents_kg: contents, dry_mass_kg: s.mass_kg };
    }
    case 'computer': {
      const vol = vec3(p.size, [0.6, 2, 1]).reduce((a, b) => a * b, 1);
      const mass = vol * 400;
      const power = Math.min(Math.max(0, num(p.power_w, vol * 8000)), vol * 20000);
      return { volume_m3: vol, mass_kg: mass, energy_J: (mass * 0.25 * MATERIALS.electronics.energy + mass * 0.75 * MATERIALS.steel.energy) * 1e6, power_W: power };
    }
    case 'light': {
      const r = num(p.radius, 0.08);
      const volume_m3 = 4 / 3 * PI * r ** 3;
      const mass = volume_m3 * 600;
      return { volume_m3, mass_kg: mass, energy_J: mass * 400e6, power_W: Math.max(0, num(p.power_w, 20)) };
    }
    case 'starlink': {
      // Flat phased-array dish. Scaled from the standard terminal: 0.59 x 0.38 m, 2.9 kg, 75 W.
      const s = Array.isArray(p.size) ? p.size : [0.59, 0.38];
      const area = num(s[0], 0.59) * num(s[1], 0.38);
      const mass = area * 12.9;
      return { volume_m3: area * 0.06, mass_kg: mass, energy_J: mass * 1000e6, area_m2: area, power_W: area * 335 };
    }
    case 'antenna': {
      const r = num(p.radius, 0.5);
      const mass = PI * r * r * 1.1 * 0.002 * MATERIALS.aluminum.density + 2;
      return { volume_m3: mass / MATERIALS.aluminum.density, mass_kg: mass, energy_J: mass * 400e6 };
    }
    default: return { mass_kg: 0, energy_J: 0 };
  }
}

// ---------- validation ----------

const SHELL_MIN_M = {
  cfrp: 0.0008, gfrp: 0.0008, basalt_fiber: 0.0008,
  glass: 0.002, concrete: 0.002, regolith: 0.002, insulation: 0.002,
};
const DEFAULT_SHELL_MIN_M = 0.001;

function hollowLimit(p) {
  switch (p.type) {
    case 'box': return Math.min(...p.size) / 2;
    case 'wedge': {
      const [x, y, z] = p.size;
      return Math.min(z / 2, x * y / (x + y + Math.hypot(x, y)));
    }
    case 'hopper': return Math.min(p.size[0] / 2, p.size[1], p.size[2] / 2);
    case 'cylinder': return Math.min(Math.max(p.radius, p.radius_top ?? p.radius), p.open ? Infinity : p.height / 2);
    case 'hemisphere': return p.radius / 2;
    case 'capsule': case 'sphere': case 'tank': return p.radius;
    default: return Infinity;
  }
}

const FABRIC_FOLD_ALLOWANCE = 2;

export function validateDesign(design) {
  const errors = [];
  const warnings = [];
  const err = (m) => { if (errors.length < 40) errors.push(m); };
  if (!design || typeof design !== 'object') return { ok: false, errors: ['design must be an object'], warnings };
  if (design.format !== undefined && design.format !== FORMAT) err(`format must be "${FORMAT}"`);
  if (typeof design.name !== 'string' || !design.name.trim()) err('name is required');
  else if (design.name.length > LIMITS.max_name) err(`name longer than ${LIMITS.max_name} characters`);
  if (design.kind !== undefined && !['vehicle', 'structure', 'machine'].includes(design.kind)) err('kind must be vehicle, structure or machine');
  if (!Array.isArray(design.parts) || design.parts.length === 0) { err('parts must be a non-empty array'); return { ok: false, errors, warnings }; }
  if (design.parts.length > LIMITS.max_parts) {
    err(`more than ${LIMITS.max_parts} parts after array/mirror expansion`);
    return { ok: false, errors, warnings };
  }

  const hasKey = (table, key) => typeof key === 'string' && Object.hasOwn(table, key);
  const vector = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  const inRange = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;
  const checkDim = (i, key, v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return err(`parts[${i}].${key} must be a number`);
    if (v < LIMITS.min_dim || v > LIMITS.max_dim) err(`parts[${i}].${key}=${v} out of range ${LIMITS.min_dim}..${LIMITS.max_dim} m`);
  };
  design.parts.forEach((p, i) => {
    if (!p || typeof p !== 'object') return err(`parts[${i}] must be an object`);
    if (!PART_TYPES.includes(p.type)) return err(`parts[${i}].type unknown. Use one of: ${PART_TYPES.join(', ')}`);
    for (const k of ['pos', 'rot']) if (p[k] !== undefined && !vector(p[k])) err(`parts[${i}].${k} must be [x,y,z]`);
    if (STRUCTURAL.includes(p.type)) {
      if (!hasKey(MATERIALS, p.material)) err(`parts[${i}].material unknown. Use one of: ${Object.keys(MATERIALS).join(', ')}`);
    } else if (p.material !== undefined && !hasKey(MATERIALS, p.material)) err(`parts[${i}].material unknown`);
    if (p.shell !== undefined) {
      const min = hasKey(SHELL_MIN_M, p.material) ? SHELL_MIN_M[p.material] : DEFAULT_SHELL_MIN_M;
      if (p.shell !== 0 && !inRange(p.shell, min, 5)) err(`parts[${i}].shell must be 0 or ${min}..5 m`);
    }
    // Every length an author can set is range-checked, whether or not the part
    // needs it: a negative size anywhere would make mass and cost negative.
    for (const k of ['height', 'width', 'depth', 'chord']) if (p[k] !== undefined) checkDim(i, k, p[k]);
    if (p.radius_top !== undefined && !(p.radius_top >= 0 && p.radius_top <= LIMITS.max_dim)) err(`parts[${i}].radius_top must be 0..${LIMITS.max_dim} m`);
    if (p.type === 'starlink' && p.size !== undefined) {
      if (!Array.isArray(p.size) || p.size.length !== 2) err(`parts[${i}].size must have 2 numbers`);
      else p.size.forEach((v, k) => checkDim(i, `size[${k}]`, v));
    }
    const sizeKeys = { box: 3, wedge: 3, hopper: 3, computer: 3, fabricator: 3, solar_panel: 2,
      ...Object.fromEntries(APPARATUS.map((type) => [type, 3])) };
    if (p.type in sizeKeys || (p.type === 'battery' && p.radius === undefined)) {
      const n = sizeKeys[p.type] || 3;
      if (!Array.isArray(p.size) || p.size.length !== n) err(`parts[${i}].size must have ${n} numbers`);
      else p.size.forEach((v, k) => checkDim(i, `size[${k}]`, v));
    }
    if (p.radius !== undefined || ['cylinder', 'sphere', 'hemisphere', 'capsule', 'tank', 'wheel', 'rotor', 'antenna'].includes(p.type)) checkDim(i, 'radius', p.radius);
    if (p.height !== undefined || p.type === 'cylinder' || (p.type === 'battery' && p.radius !== undefined)) checkDim(i, 'height', p.height);
    if (p.radius_top !== undefined && p.radius_top !== 0) checkDim(i, 'radius_top', p.radius_top);
    if (p.type === 'wheel') checkDim(i, 'width', p.width);
    if (p.type === 'scoop') { checkDim(i, 'width', p.width); checkDim(i, 'depth', p.depth); }
    if (p.chord !== undefined) checkDim(i, 'chord', p.chord);
    if (p.blades !== undefined && (!Number.isInteger(p.blades) || !inRange(p.blades, 2, 8))) err(`parts[${i}].blades must be an integer from 2 to 8`);
    if (p.fill !== undefined && !inRange(p.fill, 0, 1)) err(`parts[${i}].fill must be 0..1`);
    for (const k of ['open', 'steer']) if (p[k] !== undefined && typeof p[k] !== 'boolean') err(`parts[${i}].${k} must be a boolean`);
    if (p.type === 'motor' && !(Number.isFinite(p.power_w) && p.power_w > 0)) err(`parts[${i}].power_w must be > 0`);
    if (p.type === 'fabricator' && p.power_w !== undefined) err(`parts[${i}].power_w is derived from fabricator volume`);
    if (APPARATUS.includes(p.type) && p.power_w !== undefined) err(`parts[${i}].power_w is derived from ${p.type} volume`);
    if (p.type === 'reactor' && !inRange(p.power_w, REACTOR_MIN_W, REACTOR_MAX_W)) {
      err(`parts[${i}].power_w must be ${REACTOR_MIN_W}..${REACTOR_MAX_W} W`);
    }
    for (const k of ['power_w', 'motor_w']) if (p[k] !== undefined && !inRange(p[k], 0, 5e7)) err(`parts[${i}].${k} must be 0..5e7 W`);
    if (p.type === 'battery' && p.chem !== undefined && !hasKey(BATTERY_CHEM, p.chem)) err(`parts[${i}].chem unknown. Use: ${Object.keys(BATTERY_CHEM).join(', ')}`);
    if (p.type === 'solar_panel' && p.tech !== undefined && !hasKey(SOLAR_TECH, p.tech)) err(`parts[${i}].tech unknown. Use: ${Object.keys(SOLAR_TECH).join(', ')}`);
    if (p.type === 'tank' && p.contents !== undefined && !hasKey(FLUIDS, p.contents)) err(`parts[${i}].contents unknown. Use: ${Object.keys(FLUIDS).join(', ')}`);
    if (p.color !== undefined && (typeof p.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(p.color))) err(`parts[${i}].color must be "#rrggbb"`);
    if (p.mirror !== undefined && (typeof p.mirror !== 'string' || !/^[xyz]{1,3}$/.test(p.mirror) || new Set(p.mirror).size !== p.mirror.length)) err(`parts[${i}].mirror must name distinct axes`);
    if (p.array !== undefined && !(vector(p.array?.step) && vector(p.array?.count) && p.array.count.every((n) => Number.isInteger(n) && inRange(n, 1, LIMITS.max_parts)))) {
      err(`parts[${i}].array needs three positive integer counts and three finite steps`);
    }
    const stowed = p.stowed;
    if (stowed !== undefined) {
      if (!stowed || typeof stowed !== 'object' || Array.isArray(stowed) ||
          Object.keys(stowed).some((key) => !['pos', 'rot', 'size'].includes(key))) {
        return err(`parts[${i}].stowed must contain only pos, rot or size`);
      }
      for (const k of ['pos', 'rot']) if (stowed[k] !== undefined && !vector(stowed[k])) err(`parts[${i}].stowed.${k} must be [x,y,z]`);
      if (stowed.size !== undefined) {
        if (p.material !== 'fabric' || !(p.shell > 0) || !STRUCTURAL.includes(p.type)) {
          err(`parts[${i}].stowed.size requires a fabric shell`);
        }
        if (!Array.isArray(stowed.size) || stowed.size.length !== 3) err(`parts[${i}].stowed.size must have 3 numbers`);
        else stowed.size.forEach((n, k) => checkDim(i, `stowed.size[${k}]`, n));
      }
    }
  });
  if (!errors.length && expandParts(design).length > LIMITS.max_parts) err(`more than ${LIMITS.max_parts} parts after array/mirror expansion`);
  if (!errors.length) design.parts.forEach((p, i) => {
    const shellLimit = hollowLimit(p);
    if (p.shell > 0 && (p.shell >= shellLimit ||
        (STRUCTURAL.includes(p.type) && computePart(p).volume_m3 >= computePart({ ...p, shell: 0 }).volume_m3))) {
      err(`parts[${i}].shell fills the cavity. Use a thinner shell or shell: 0 for a solid part`);
    }
    if (p.type === 'rotor' && (p.blades ?? 2) * (p.chord ?? 0.12 * p.radius) >= PI * p.radius) {
      err(`parts[${i}].chord leaves no free rotor disk. Reduce chord or blades, or increase radius`);
    }
    if (p.stowed?.size &&
        p.stowed.size.reduce((volume, n) => volume * n, 1) < FABRIC_FOLD_ALLOWANCE * computePart(p).volume_m3) {
      err(`parts[${i}].stowed.size needs at least twice the fabric volume`);
    }
  });
  return { ok: errors.length === 0, errors, warnings };
}

// ---------- whole-design physics ----------

// A projected circular cap is an ellipse. Bound its distance using both the
// enclosing circle and the rectangle along the ellipse's axes.
function projectedDiskRadius(u, v, radius, along) {
  return Math.min(Math.hypot(u, v) + radius,
    Math.hypot(Math.abs(u) + radius * along, Math.abs(v) + radius));
}

function hullRadii(geometry, center, onlyAxis, limit = Infinity) {
  const radii = [0, 0, 0];
  for (const { p, h, m } of geometry) {
    const [x, y, z] = p.pos.map((value, i) => value - center[i]);
    const sphere = p.type === 'sphere';
    const capsule = p.type === 'capsule' || p.type === 'tank';
    const hemisphere = p.type === 'hemisphere';
    const wheel = p.type === 'wheel';
    const cylinder = p.type === 'cylinder';
    if (sphere || capsule || hemisphere || wheel || cylinder) {
      const d = [x, y, z];
      const shaft = wheel ? 2 : 1;
      for (let axis = 0; axis < 3; axis++) {
        if (onlyAxis !== undefined && axis !== onlyAxis) continue;
        const i = (axis + 1) % 3, j = (axis + 2) % 3;
        const a = m[3 * i + shaft], b = m[3 * j + shaft];
        const r = h[0];
        let reach;
        if (sphere) {
          reach = Math.hypot(d[i], d[j]) + r;
        } else if (capsule) {
          const s = h[1] - r;
          reach = Math.max(Math.hypot(d[i] - s * a, d[j] - s * b),
            Math.hypot(d[i] + s * a, d[j] + s * b)) + r;
        } else {
          const across = Math.hypot(a, b);
          const along = Math.min(1, Math.abs(m[3 * axis + shaft]));
          const u = across ? d[i] * (a / across) + d[j] * (b / across) : 0;
          const v = across ? d[j] * (a / across) - d[i] * (b / across) : Math.hypot(d[i], d[j]);
          if (hemisphere) {
            reach = Math.hypot(d[i], d[j]) + r;
            // Facing away, the half disk ends at its diameter. An oblique
            // projection can extend that half disk by at most r * along.
            if (u < 0) reach = Math.min(reach, Math.hypot(u, Math.abs(v) + r) + r * along);
          } else {
            const s = h[shaft] * across;
            const r0 = wheel ? r : p.radius;
            const r1 = wheel ? r : num(p.radius_top, r0);
            reach = Math.max(projectedDiskRadius(u - s, v, r0, along),
              projectedDiskRadius(u + s, v, r1, along));
          }
        }
        radii[axis] = Math.max(radii[axis], reach);
        if (radii[axis] > limit) return radii[axis];
      }
    } else {
      for (const a of [-h[0], h[0]]) for (const b of [-h[1], h[1]]) for (const c of [-h[2], h[2]]) {
        const px = x + (m[0] * a + m[1] * b + m[2] * c);
        const py = y + (m[3] * a + m[4] * b + m[5] * c);
        const pz = z + (m[6] * a + m[7] * b + m[8] * c);
        if (onlyAxis === undefined || onlyAxis === 0) radii[0] = Math.max(radii[0], Math.hypot(py, pz));
        if (onlyAxis === undefined || onlyAxis === 1) radii[1] = Math.max(radii[1], Math.hypot(px, pz));
        if (onlyAxis === undefined || onlyAxis === 2) radii[2] = Math.max(radii[2], Math.hypot(px, py));
        if (onlyAxis !== undefined && radii[onlyAxis] > limit) return radii[onlyAxis];
      }
    }
  }
  if (onlyAxis !== undefined) return radii[onlyAxis];
  return { x: radii[0], y: radii[1], z: radii[2] };
}

let adf1Bridge = null;
/** Register `adf/1` evaluation, hull, and BOM handlers without circular imports. */
export function registerAdf1Bridge(bridge) {
  adf1Bridge = bridge;
}

/** Measure the same hull about axes through a different centre. */
export function measureDesignHull(design, state) {
  if (design?.format === 'adf/1' && adf1Bridge?.measureAdf1Hull) {
    return adf1Bridge.measureAdf1Hull(design, state);
  }
  const geometry = expandParts(design, state).map(partGeometry);
  return (center, axis, limit) => hullRadii(geometry, center, axis, limit);
}

function partGeometry(p) {
  const m = eulerToMatrix(p.rot);
  const [x, y, z] = partCenterOffset(p);
  const center = p.pos.map((n, i) => n + m[3 * i] * x + m[3 * i + 1] * y + m[3 * i + 2] * z);
  return { p, h: partHalfExtents(p), m, center };
}

const OVERLAP_TOLERANCE_M = 1e-6;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function solidEnvelope({ p, h, m, center }) {
  const extent = [], axes = [];
  for (let i = 0; i < 3; i++) {
    const row = m.slice(3 * i, 3 * i + 3);
    extent.push(dot(row.map(Math.abs), h));
    axes.push([m[i], m[i + 3], m[i + 6]]);
  }
  const aligned = p.rot.every((angle) => angle === 0);
  return { center, extent, axes, h, rot: p.rot, aligned, inscribed: Math.min(...h) };
}

function boundsDepth(a, b) {
  return Math.min(
    a.extent[0] + b.extent[0] - Math.abs(b.center[0] - a.center[0]),
    a.extent[1] + b.extent[1] - Math.abs(b.center[1] - a.center[1]),
    a.extent[2] + b.extent[2] - Math.abs(b.center[2] - a.center[2]),
  );
}

// Test the six face normals and nine edge cross products in A's local frame.
// Cross products need normalization so every depth is measured in metres.
function boxDepth(a, b, minimum, scratch, bounds = boundsDepth(a, b)) {
  if (bounds <= 0 || bounds < minimum || (a.aligned && b.aligned)) return bounds;
  const dx = b.center[0] - a.center[0], dy = b.center[1] - a.center[1], dz = b.center[2] - a.center[2];
  const { rotation, abs, translation } = scratch;
  const { h: ah } = a, { h: bh } = b;
  let depth = Infinity;
  for (let i = 0; i < 3; i++) {
    const axis = a.axes[i];
    const offset = i * 3;
    translation[i] = dx * axis[0] + dy * axis[1] + dz * axis[2];
    for (let j = 0; j < 3; j++) abs[offset + j] = Math.abs(rotation[offset + j] = dot(axis, b.axes[j]));
    const overlap = ah[i] + bh[0] * abs[offset] + bh[1] * abs[offset + 1] + bh[2] * abs[offset + 2] - Math.abs(translation[i]);
    if (overlap <= 0 || overlap < minimum) return overlap;
    depth = Math.min(depth, overlap);
  }
  if (a.rot[0] === b.rot[0] && a.rot[1] === b.rot[1] && a.rot[2] === b.rot[2]) return depth;

  for (let j = 0; j < 3; j++) {
    const separation = Math.abs(translation[0] * rotation[j] + translation[1] * rotation[3 + j] + translation[2] * rotation[6 + j]);
    const overlap = bh[j] + ah[0] * abs[j] + ah[1] * abs[3 + j] + ah[2] * abs[6 + j] - separation;
    if (overlap <= 0 || overlap < minimum) return overlap;
    depth = Math.min(depth, overlap);
  }
  for (let i = 0; i < 3; i++) {
    const u = (i + 1) % 3, v = (i + 2) % 3;
    for (let j = 0; j < 3; j++) {
      const ru = rotation[3 * u + j], rv = rotation[3 * v + j];
      const lengthSquared = ru * ru + rv * rv;
      if (lengthSquared <= 1e-20) continue;
      const k = (j + 1) % 3, l = (j + 2) % 3;
      const overlap = ah[u] * abs[3 * v + j] + ah[v] * abs[3 * u + j] +
        bh[k] * abs[3 * i + l] + bh[l] * abs[3 * i + k] -
        Math.abs(translation[v] * ru - translation[u] * rv);
      if (overlap <= 0) return overlap;
      if (overlap * overlap < depth * depth * lengthSquared) {
        depth = overlap / Math.sqrt(lengthSquared);
        if (depth < minimum) return depth;
      }
    }
  }
  return depth;
}

function sharesRigidMotion(deployed, stowed, index) {
  const from = deployed[index], to = stowed[index];
  // Recover the world-space rotation from one part, then bound how far any
  // point on any other envelope strays from that same rigid motion.
  const rotation = Array.from({ length: 9 }, (_, i) => {
    const row = i - i % 3, col = 3 * (i % 3);
    return to.m[row] * from.m[col] + to.m[row + 1] * from.m[col + 1] + to.m[row + 2] * from.m[col + 2];
  });
  return deployed.every((a, i) => {
    const b = stowed[i];
    let error = 0;
    for (let row = 0; row < 9; row += 3) {
      const axis = row / 3;
      const [x, y, z] = rotation.slice(row, row + 3);
      const delta = (k) => a.center[k] - from.center[k];
      error += Math.abs((b.center[axis] - to.center[axis]) - (x * delta(0) + y * delta(1) + z * delta(2)));
      for (let col = 0; col < 3; col++) {
        error += a.h[col] * Math.abs(b.m[row + col] - (x * a.m[col] + y * a.m[3 + col] + z * a.m[6 + col]));
      }
    }
    // Two envelopes may each shift their supporting planes by this much.
    return error <= OVERLAP_TOLERANCE_M * 0.49;
  });
}

function inscribedDepthAtLeast(a, b, required) {
  const margin = a.inscribed + b.inscribed - required;
  if (margin < 0) return false;
  const dx = b.center[0] - a.center[0], dy = b.center[1] - a.center[1], dz = b.center[2] - a.center[2];
  return dx * dx + dy * dy + dz * dz <= margin * margin;
}

function partLabel(p) {
  return `parts[${p.index}] (${p.type} at [${p.pos.map((n) => Number(n.toPrecision(5))).join(', ')}])`;
}

const same = (a, b) => Math.abs(a - b) <= OVERLAP_TOLERANCE_M;

function collisionShape(p) {
  if (p.type === 'battery') return p.radius ? 'cylinder' : 'box';
  if (['computer', 'fabricator', 'solar_panel', 'starlink', ...APPARATUS].includes(p.type)) return 'box';
  if (p.type === 'light') return 'sphere';
  return p.type;
}

function coincident(a, b, boxA, boxB) {
  const { shape } = boxA;
  if (shape !== boxB.shape || !a.center.every((n, i) => same(n, b.center[i]))) return false;
  if (shape === 'box' || shape === 'hopper') {
    // An orthogonal turn can give a box the same outer faces, including after an axis swap.
    return boxA.axes.every((axis, i) => boxB.axes.some((other, j) =>
      same(a.h[i], b.h[j]) && Math.abs(dot(axis, other)) >= 1 - 1e-12));
  }
  if (!a.h.every((n, i) => same(n, b.h[i]))) return false;
  if (shape === 'sphere') return true;
  if (['cylinder', 'capsule', 'tank', 'hemisphere', 'wheel', 'rotor', 'antenna', 'motor'].includes(shape)) {
    const shaft = shape === 'wheel' ? 2 : 1;
    const direction = dot(boxA.axes[shaft], boxB.axes[shaft]);
    if (shape === 'cylinder') {
      const endA = [a.p.radius, a.p.radius_top ?? a.p.radius];
      const endB = [b.p.radius, b.p.radius_top ?? b.p.radius];
      return Math.abs(direction) >= 1 - 1e-12 && endA.every((n, i) => same(n, endB[direction > 0 ? i : 1 - i]));
    }
    return (shape === 'hemisphere' || shape === 'antenna' ? direction : Math.abs(direction)) >= 1 - 1e-12;
  }
  return boxA.axes.every((axis, i) => dot(axis, boxB.axes[i]) >= 1 - 1e-12);
}

function geometryChecks(geometry, warnings, stowed = false) {
  const boxes = geometry.map((g) => ({ ...solidEnvelope(g), shape: collisionShape(g.p) }));
  const scratch = { rotation: new Float64Array(9), abs: new Float64Array(9), translation: new Float64Array(3) };
  const connectionBoxes = stowed ? null : geometry.map((g) => {
    const { p } = g;
    let h = g.h;
    // Rotors attach at the hub. Wheels include a short axle for mounting.
    if (p.type === 'rotor') h = [0.08 * p.radius, 0.05 * p.radius + 0.015, 0.08 * p.radius];
    if (p.type === 'wheel') h = [h[0], h[1], h[2] + Math.min(p.width, 0.15)];
    return solidEnvelope({ ...g, h: h.map((n) => n + 0.025) });
  });
  const parent = geometry.map((_, i) => i);
  const root = (i) => {
    while (i !== parent[i]) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  let overlaps = 0, error;
  for (let i = 0; i < geometry.length; i++) {
    const a = geometry[i], boxA = boxes[i];
    for (let j = 0; j < i; j++) {
      const b = geometry[j], boxB = boxes[j];
      if (coincident(a, b, boxA, boxB)) {
        return { error: `${stowed ? 'stowed' : 'deployed'} parts coincide: ${partLabel(a.p)} and ${partLabel(b.p)}. Move or remove one copy` };
      }
      if (stowed) continue;
      if (a.p.type === 'rotor' && b.p.type === 'rotor' &&
          Math.abs(dot(boxA.axes[1], boxB.axes[1])) >= 1 - 1e-12) {
        const delta = a.center.map((n, k) => n - b.center[k]);
        if (Math.abs(dot(delta, boxA.axes[1])) <= OVERLAP_TOLERANCE_M &&
            Math.hypot(...delta) < a.p.radius + b.p.radius - OVERLAP_TOLERANCE_M) {
          error ??= `${partLabel(a.p)} and ${partLabel(b.p)} share the same swept rotor plane. Separate the disks`;
        }
      }
      const ra = root(i), rb = root(j);
      if (ra !== rb && boxDepth(connectionBoxes[i], connectionBoxes[j], 0, scratch) >= -OVERLAP_TOLERANCE_M) parent[ra] = rb;

      // A solid structural box through both faces of a concentric shell would
      // need the same material space twice. Equipment can fit inside a cavity.
      if (a.p.type === 'box' && b.p.type === 'box' && Boolean(a.p.shell) !== Boolean(b.p.shell) &&
          a.center.every((n, k) => same(n, b.center[k]))) {
        const housing = a.p.shell ? boxA : boxB, block = a.p.shell ? boxB : boxA;
        const wall = a.p.shell || b.p.shell;
        if (housing.axes.some((axis, k) => {
          const reach = block.axes.reduce((sum, other, l) => sum + Math.abs(dot(axis, other)) * block.h[l], 0);
          return reach >= housing.h[k] - wall + OVERLAP_TOLERANCE_M;
        })) error ??= `${partLabel(a.p)} and ${partLabel(b.p)} overlap through opposing shell walls. Move or resize the solid block`;
      }

      // Warn about substantial intersections of rectangular solids while
      // allowing common touches and mounting joints.
      if (boxA.shape !== 'box' || boxB.shape !== 'box' || a.p.shell || b.p.shell) continue;
      const threshold = Math.max(0.05, 0.25 * Math.min(...a.h, ...b.h));
      if (boxDepth(boxA, boxB, threshold, scratch) < threshold) continue;
      if (overlaps++ < 3) warnings.push(`${partLabel(a.p)} and ${partLabel(b.p)} overlap substantially. Move them apart or leave room in a hollow shell`);
    }
  }
  if (overlaps > 3) warnings.push(`${overlaps - 3} more substantial box overlaps. Check part positions`);
  return { components: parent.map((_, i) => root(i)), error };
}

function newStowedOverlap(design, deployed, stowed) {
  const moved = [];
  let keepsShape = true;
  const shippingBoxes = stowed.map((geometry, i) => {
    const { p } = geometry;
    const { stowed: override } = design.parts[p.index];
    const original = deployed[i].p;
    if (override?.size) keepsShape = false;
    if (override?.size || p.rot.some((n, axis) => n !== original.rot[axis]) ||
        p.pos.some((n, axis) => n !== original.pos[axis])) moved.push(i);
    return solidEnvelope(geometry);
  });
  if (keepsShape && moved.length > 1 && sharesRigidMotion(deployed, stowed, moved[0])) return;
  const moving = new Set(moved);
  const deployedBoxes = [];
  const scratch = { rotation: new Float64Array(9), abs: new Float64Array(9), translation: new Float64Array(3) };
  for (const i of moved) {
    const a = shippingBoxes[i];
    for (let j = 0; j < shippingBoxes.length; j++) {
      if (i === j || (j < i && moving.has(j))) continue;
      const b = shippingBoxes[j];
      const broadDepth = boundsDepth(a, b);
      if (broadDepth <= OVERLAP_TOLERANCE_M) continue;
      const stowedDepth = boxDepth(a, b, OVERLAP_TOLERANCE_M, scratch, broadDepth);
      const required = stowedDepth - OVERLAP_TOLERANCE_M;
      if (required <= 0) continue;
      const originalA = deployedBoxes[i] ??= solidEnvelope(deployed[i]);
      const originalB = deployedBoxes[j] ??= solidEnvelope(deployed[j]);
      if (inscribedDepthAtLeast(originalA, originalB, required)) continue;
      const deployedDepth = boxDepth(originalA, originalB, 0, scratch);
      if (deployedDepth >= required) continue;
      return `stowed envelopes overlap more deeply for ${partLabel(stowed[i].p)} and ${partLabel(stowed[j].p)} than when deployed (increase ${(stowedDepth - Math.max(0, deployedDepth)).toPrecision(3)} m). Move the stowed parts apart`;
    }
  }
}

function designBounds(geometry) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const { h, m, center } of geometry) {
    for (let k = 0; k < 3; k++) {
      const e = Math.abs(m[k * 3]) * h[0] + Math.abs(m[k * 3 + 1]) * h[1] + Math.abs(m[k * 3 + 2]) * h[2];
      const c = center[k];
      min[k] = Math.min(min[k], c - e); max[k] = Math.max(max[k], c + e);
    }
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  if (![...min, ...max, ...size].every(Number.isFinite) || !size.every((n) => n > 0)) return null;
  return { bbox: { min, max, size }, hull: hullRadii(geometry, min.map((n, i) => n + size[i] / 2)) };
}

function partMassCenter({ p, m }, volume) {
  const t = p.shell || 0;
  let x = 0, y = 0;
  if (p.type === 'wedge') {
    const [a, b, c] = p.size;
    x = a / 6;
    y = -b / 6;
    if (t > 0) {
      // The shell mass model uses the areas of the three side walls and two ends.
      x = t * (b * c * a / 2 + a * b * x) / volume;
      y = t * (-a * c * b / 2 + a * b * y) / volume;
    }
  } else if (p.type === 'hemisphere') {
    const r = p.radius, inner = Math.max(0, r - t);
    y = (PI / 4 * (r ** 4 - (t ? inner ** 4 : 0)) + PI * r ** 2 * t * t / 2) / volume;
  } else if (p.type === 'cylinder') {
    const b = p.radius, a = p.radius_top ?? b, h = p.height;
    // First moment about the midplane of a frustum. A shell subtracts its inner frustum.
    const moment = (bot, top, height) => PI * height ** 2 * (top ** 2 - bot ** 2) / 12;
    y = (moment(b, a, h) - (t ? moment(Math.max(0, b - t), Math.max(0, a - t), p.open ? h : h - 2 * t) : 0)) / volume;
  } else if (p.type === 'hopper') {
    const [a, b, c] = p.size, wall = t || 0.004;
    y = a * c * wall * (-b / 2 + wall / 2) / volume;
  }
  return p.pos.map((n, i) => n + m[3 * i] * x + m[3 * i + 1] * y);
}

function checkSolidVolume({ bbox }, volume, state) {
  const enclosed = bbox.size.reduce((product, n) => product * n, 1);
  if (volume > enclosed * (1 + 1e-9)) {
    return `${state} box encloses ${enclosed.toPrecision(4)} m³ but the parts occupy ${volume.toPrecision(4)} m³. Space them apart or enlarge the packed layout`;
  }
}

function groundedAssemblies(groups, main) {
  // Cabinets and panel stands can sit on the same pad without a physical tie.
  // Join nearby supported groups in plan view, but flag widely separated cargo.
  const supported = new Map([...groups].filter(([, { min, max }]) => min[1] <= 0.05 && max[1] >= 0));
  const joined = new Set([main]);
  if (!supported.has(main)) return joined;
  const width = ({ min, max }) => Math.min(max[0] - min[0], max[2] - min[2]);
  for (const id of joined) {
    const a = supported.get(id);
    for (const [other, b] of supported) {
      if (joined.has(other)) continue;
      const gap = (k) => Math.max(0, a.min[k] - b.max[k], b.min[k] - a.max[k]);
      if (Math.hypot(gap(0), gap(2)) <= Math.max(width(a), width(b))) joined.add(other);
    }
  }
  return joined;
}

function checkMounts(geometry, computed, components, warnings) {
  const groups = new Map();
  let floor = Infinity, ceiling = -Infinity;
  for (const [i, g] of geometry.entries()) {
    const id = components[i];
    if (!groups.has(id)) groups.set(id, { mass: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
    const group = groups.get(id), { center, extent } = solidEnvelope(g);
    group.mass += computed[i].mass_kg;
    for (let k = 0; k < 3; k++) {
      group.min[k] = Math.min(group.min[k], center[k] - extent[k]);
      group.max[k] = Math.max(group.max[k], center[k] + extent[k]);
    }
    if (g.p.type !== 'scoop') {
      floor = Math.min(floor, center[1] - extent[1]);
      ceiling = Math.max(ceiling, center[1] + extent[1]);
    }
  }
  const main = [...groups].reduce((best, row) => row[1].mass > best[1].mass ? row : best)[0];
  const mobile = geometry.some(({ p }) => p.type === 'wheel' || p.type === 'rotor');
  const mounted = mobile ? new Set([main]) : groundedAssemblies(groups, main);
  let detached = 0;
  for (const [i, { p }] of geometry.entries()) {
    if (!mounted.has(components[i]) && detached++ < 3) {
      warnings.push(`${partLabel(p)} is disconnected from the main assembly. Move it or add a mount`);
    }
  }
  if (detached > 3) warnings.push(`${detached - 3} more parts are disconnected from the main assembly. Check their mounts`);
  if (Number.isFinite(floor) && floor > 0.05) warnings.push(`Lowest part is ${floor.toFixed(2)} m above y=0. Lower the assembly or add ground supports`);
  if (floor < (mobile || ceiling < 0 ? -0.05 : -0.10)) warnings.push(`Parts extend ${(-floor).toFixed(2)} m below y=0. Raise them or check ground clearance`);
  return main;
}

function checkWheelLoads(wheels, weight, payload, warnings) {
  const errors = [];
  const empty = weight / wheels.length, full = (weight + payload * MARS.g) / wheels.length;
  for (const wheel of wheels) {
    const limit = wheelRimLoadLimit(wheel), ground = wheelGroundLoadLimit(wheel, GROUND.loose);
    const label = partLabel(wheel);
    if (empty > limit) errors.push(`${label} carries ${empty.toFixed(0)} N empty, above the rim yield estimate of ${limit.toFixed(0)} N. Fit wider or stronger wheels, add wheels or reduce mass`);
    else if (full > limit / 2) warnings.push(`${label} would carry ${full.toFixed(0)} N ${payload ? 'with a full hopper' : 'empty'}, above half its estimated rim yield of ${limit.toFixed(0)} N. Fit stronger or wider wheels or reduce mass`);
    if (full >= ground) {
      warnings.push(`${label} sinks to its axle on loose soil ${empty >= ground ? 'even empty' : 'with a full hopper'} (${empty >= ground ? empty.toFixed(0) : full.toFixed(0)} N, ground limit ${ground.toFixed(0)} N). Fit wider or larger wheels, add wheels or reduce mass`);
    }
  }
  return errors.slice(0, 6);
}

function addFlightStats(perf, rotors, weight, budget, mounted, warnings) {
  const rated = rotors.reduce((sum, rotor) => sum + rotor.thrust_N, 0);
  // The range splits load equally and redistributes it if any rotor saturates.
  // With a tight power budget the fallback splits by swept disk area.
  const byCap = rotors.toSorted((a, b) => a.thrust_N - b.thrust_N);
  const byLoading = rotors.toSorted((a, b) => a.thrust_N / a.disk_area_m2 - b.thrust_N / b.disk_area_m2);
  const totalArea = rotors.reduce((sum, rotor) => sum + rotor.disk_area_m2, 0);
  const hoverAt = (thrust, byArea) => {
    let areaLeft = byArea ? totalArea : rotors.length, power = 0;
    const area = (rotor) => byArea ? rotor.disk_area_m2 : 1;
    const order = byArea ? byLoading : byCap;
    for (const rotor of order) {
      const share = area(rotor), load = Math.min(rotor.thrust_N, Math.max(0, thrust * share / areaLeft));
      power += load ** 1.5 / (rotor.figure_of_merit * MOTOR.efficiency * Math.sqrt(2 * MARS.air_density * rotor.disk_area_m2));
      thrust -= load;
      areaLeft -= share;
    }
    return power;
  };
  let available = rated;
  if (hoverAt(rated, true) > budget) {
    available = 0;
    let hi = rated;
    for (let i = 0; i < 36; i++) {
      const mid = (available + hi) / 2;
      if (hoverAt(mid, true) <= budget) available = mid;
      else hi = mid;
    }
  }
  let hover = weight <= rated ? hoverAt(weight, false) : null;
  if (hover > budget) hover = hoverAt(weight, true);
  perf.rotor_rated_thrust_N = rated;
  perf.rotor_thrust_N = available;
  perf.hover_power_W = hover === null ? null : hover + perf.aux_W;
  perf.can_fly = mounted && rated >= 1.15 * weight && available >= 1.1 * weight;
  perf.hover_minutes = perf.can_fly ? (perf.battery_Wh / perf.hover_power_W) * 60 : 0;
  if (!mounted) warnings.push('cannot fly on Mars: mount each upright rotor hub to the battery assembly');
  else if (!perf.can_fly) warnings.push(`cannot fly on Mars: available thrust ${available.toFixed(0)} N, weight ${weight.toFixed(0)} N. Increase usable rotor or battery power, or reduce mass`);
}

export function computeDesign(design) {
  if (design?.format === 'adf/1' && adf1Bridge?.computeAdf1Design) {
    return adf1Bridge.computeAdf1Design(design);
  }
  const v = validateDesign(design);
  if (!v.ok) return v;
  const { warnings } = v;
  const fail = (...errors) => ({ ok: false, errors, warnings });
  const deployedGeometry = expandParts(design).map(partGeometry);
  const deployed = designBounds(deployedGeometry);
  if (!deployed) return fail('Design coordinates are out of range');
  const geometry = geometryChecks(deployedGeometry, warnings);
  if (!geometry.components) return fail(geometry.error);

  let mass = 0, energy = 0, volume = 0;
  const com = [0, 0, 0], count = {}, perParts = [], computed = [];
  const sum = { battery_Wh: 0, battery_W: 0, drive_W: 0, solar_W: 0, compute_W: 0, radio_W: 0, hopper_m3: 0 };
  const wheels = [], scoops = [], rotors = [], tanks = {};
  let roverDrive = 0, ratedScoop = 0, rotorsMounted = true;
  let reactor_W = 0, reactor_radiator_m2 = 0, reactor_keep_out_radius_m = 0, fabricator_W = 0, tank_m3 = 0;
  const apparatus = {};

  for (const g of deployedGeometry) {
    const { p } = g, c = computePart(p);
    // Last line of defence for pricing: no part may be free, weightless or negative.
    if (![c.mass_kg, c.energy_J, c.volume_m3].every((n) => n > 0 && Number.isFinite(n))) {
      return fail(`parts[${p.index}] (${p.type}) has no valid mass, cost or volume. Check its dimensions`);
    }
    mass += c.mass_kg; energy += c.energy_J; volume += c.volume_m3;
    const center = partMassCenter(g, c.volume_m3);
    for (let k = 0; k < 3; k++) com[k] += center[k] * c.mass_kg;
    count[p.type] = (count[p.type] || 0) + 1;
    if (p.type === 'battery') { sum.battery_Wh += c.capacity_Wh; sum.battery_W += c.max_power_W; }
    if (p.type === 'wheel') {
      const { bottom, contact } = wheelGroundGeometry(p);
      sum.drive_W += c.power_W;
      if (contact) {
        wheels.push(p);
        roverDrive += c.power_W;
      } else {
        const height = Math.abs(bottom) > 0.05 ? ` Its rim sits ${Math.abs(bottom).toFixed(2)} m ${bottom > 0 ? 'above' : 'below'} the ground plane.` : '';
        warnings.push(`${partLabel(p)} has no usable ground contact.${height} Set its axle near horizontal and its rim near y=0`);
      }
    }
    if (p.type === 'solar_panel') sum.solar_W += c.power_W;
    if (p.type === 'fabricator') fabricator_W += c.power_W;
    if (Object.hasOwn(ISRU_APPARATUS, p.type)) apparatus[`${p.type}_W`] = (apparatus[`${p.type}_W`] ?? 0) + c.power_W;
    if (p.type === 'tank') tank_m3 += c.capacity_m3;
    if (p.type === 'reactor') {
      reactor_W += c.power_W;
      reactor_radiator_m2 += c.radiator_area_m2;
      reactor_keep_out_radius_m = Math.max(reactor_keep_out_radius_m, c.keep_out_radius_m);
    }
    if (p.type === 'computer') sum.compute_W += c.power_W;
    if (p.type === 'starlink') sum.radio_W += c.power_W;
    if (p.type === 'hopper') sum.hopper_m3 += c.capacity_m3;
    if (p.type === 'rotor') rotors.push(c);
    if (p.type === 'scoop') {
      ratedScoop += c.power_W;
      const { lip, depth } = scoopGroundGeometry(p);
      if (!(depth > 0)) warnings.push(`${partLabel(p)} cannot reach forward ground (lip y=${lip.toFixed(2)} m). Mount it lower and face it forward`);
      else {
        scoops.push({ ...c, reachable: depth });
        if (lip < -0.05) warnings.push(`${partLabel(p)} has a parked blade lip ${(-lip).toFixed(2)} m below y=0. Raise its mount`);
        if (depth < c.depth - 1e-6) warnings.push(`${partLabel(p)} reaches only ${depth.toFixed(2)} m below ground. Lower its mount for a full cut`);
      }
    }
    if (p.type === 'tank' && c.contents_kg > 0) tanks[p.contents] = (tanks[p.contents] || 0) + c.contents_kg;
    computed.push(c);
    perParts.push({ index: p.index, type: p.type, mass_kg: c.mass_kg, energy_J: c.energy_J });
  }
  for (let k = 0; k < 3; k++) com[k] /= mass;
  if (!com.every(Number.isFinite)) return fail('Design coordinates are out of range');
  const main = checkMounts(deployedGeometry, computed, geometry.components, warnings);
  if (rotors.length) {
    // Flight requires a battery on the same assembly as every rotor hub.
    const batteryMounted = deployedGeometry.some(({ p }, i) => p.type === 'battery' && geometry.components[i] === main);
    rotorsMounted = batteryMounted && deployedGeometry.every(({ p, m }, i) =>
      p.type !== 'rotor' || (m[4] >= 0.95 && geometry.components[i] === main));
  }
  const volumeError = checkSolidVolume(deployed, volume, 'Deployed');
  if (geometry.error || volumeError) return fail(geometry.error ?? volumeError);
  let states;
  if (design.parts.some((p) => p.stowed !== undefined)) {
    const stowedGeometry = expandParts(design, 'stowed').map(partGeometry);
    const stowed = designBounds(stowedGeometry);
    if (!stowed) return fail('Stowed coordinates are out of range');
    const overlap = newStowedOverlap(design, deployedGeometry, stowedGeometry);
    if (overlap) return fail(overlap);
    const issue = geometryChecks(stowedGeometry, warnings, true).error ?? checkSolidVolume(stowed, volume, 'Stowed');
    if (issue) return fail(issue);
    states = { stowed, deployed };
  }

  const weight = mass * MARS.g, aux_W = sum.compute_W + sum.radio_W;
  const budget = Math.max(0, sum.battery_W - aux_W);
  const perf = {
    weight_mars_N: weight,
    battery_Wh: sum.battery_Wh, battery_max_W: sum.battery_W,
    solar_W: sum.solar_W, compute_W: sum.compute_W, aux_W,
    wheels: count.wheel || 0, linked: Boolean(count.starlink),
  };
  if (count.reactor) Object.assign(perf, { reactor_W, reactor_radiator_m2, reactor_keep_out_radius_m });
  if (count.fabricator) perf.fabricator_W = fabricator_W;
  if (sum.hopper_m3) { perf.hopper_m3 = sum.hopper_m3; perf.hopper_kg = sum.hopper_m3 * MARS.regolith_density; }
  if (Object.keys(tanks).length) perf.tank_contents_kg = tanks;
  if (count.tank) perf.tank_m3 = tank_m3;
  const apparatusRows = Object.entries(apparatus).filter(([, watts]) => watts > 0);
  if (apparatusRows.length) {
    perf.refinery_W = apparatusRows.reduce((watts, [, w]) => watts + w, 0);
    perf.apparatus = Object.fromEntries(apparatusRows);
  }

  if (count.wheel) {
    perf.drive_rated_W = sum.drive_W;
    perf.ground_wheels = wheels.length;
    perf.drive_W = Math.min(roverDrive, budget);
    perf.drive_surface = 'loose';
    if (!sum.drive_W) warnings.push('wheels have no motors (motor_w). Add powered wheels to drive');
    else if (!roverDrive) warnings.push('no powered wheels touch the ground. Lower their mounts or power the wheels that touch');
    else if (roverDrive > budget) warnings.push(`wheel motors request ${roverDrive.toFixed(0)} W but the battery can deliver ${budget.toFixed(0)} W after compute and link. Increase battery output or reduce motor ratings`);
    const errors = checkWheelLoads(wheels, weight, perf.hopper_kg ?? 0, warnings);
    if (errors.length) return fail(...errors);
  }
  const powered = sum.drive_W || ratedScoop || rotors.some((rotor) => rotor.power_W) || count.motor;
  if (powered && !count.computer) warnings.push('no computer: nothing commands the motors. Add a "computer" part');
  if (powered && !perf.linked) warnings.push('no link: add a "starlink" dish so it can be operated remotely');
  if (rotors.length) addFlightStats(perf, rotors, weight, budget, rotorsMounted, warnings);
  if (count.scoop) {
    perf.scoop_rated_W = ratedScoop;
    perf.scoop_W = scoops.reduce((watts, scoop) => watts + scoop.power_W, 0);
    perf.dig = {
      surface: 'loose', width_m: scoops.reduce((width, scoop) => width + scoop.width, 0),
      max_depth_m: scoops.length ? Math.min(...scoops.map((scoop) => scoop.reachable)) : 0,
      usable_depth_m: 0, force_N: 0, traction_N: 0, rate_m3_h: 0,
    };
  }

  const stats = {
    ok: true, errors: [], warnings,
    name: design.name, kind: design.kind || 'machine',
    parts_count: deployedGeometry.length, counts: count,
    mass_kg: mass, solid_volume_m3: volume,
    cost_J: energy,
    ...deployed,
    com,
    perf,
    parts: perParts,
    ...(states && { states }),
    manufacturability: designBillOfMaterials(deployedGeometry.map(({ p }) => p), computed),
  };
  if (count.wheel) {
    const model = machineModel(stats, design);
    const flat = driveRates(model, 0, 'loose')(0);
    perf.top_speed_mps = flat.speed_mps;
    perf.range_km = flat.Wh_per_m ? perf.battery_Wh / flat.Wh_per_m / 1000 : 0;
    if (perf.drive_W && flat.speed_mps < MIN_SPEED) warnings.push('cannot drive on flat loose soil. Check wheel load and available drive power');
    if (perf.dig?.max_depth_m > 0 && model.hopper_m3 > 0) {
      const { max_depth_m, width_m } = perf.dig;
      const cut = digPerformance(model, 0, max_depth_m, width_m, 0, 'loose');
      if (cut) {
        Object.assign(perf.dig, { usable_depth_m: cut.depth, force_N: cut.force_N, traction_N: cut.pull_N,
          rate_m3_h: cut.m3PerSecond * 3600, speed_mps: cut.speed_mps, Wh_per_m3: cut.Wh_per_m3, limit: cut.limit });
      } else {
        warnings.push('cannot dig on flat loose soil. Check hopper capacity, available drive power and scoop motor power');
      }
    }
  } else if (count.scoop) warnings.push('the scoop needs a wheeled drive to cut on Mars');
  return stats;
}

/** Feedstocks and Earth-only mass of a design (see designBillOfMaterials in resources.js). */
export function billOfMaterials(design) {
  if (design?.format === 'adf/1' && adf1Bridge?.adf1BillOfMaterials) {
    return adf1Bridge.adf1BillOfMaterials(design);
  }
  const parts = expandParts(design);
  return designBillOfMaterials(parts, parts.map(computePart));
}

// ---------- formatting ----------

const SI = [[1e18, 'E'], [1e15, 'P'], [1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k']];
export function formatSI(value, unit, digits = 3) {
  if (!Number.isFinite(value)) return '-';
  const a = Math.abs(value);
  for (const [f, s] of SI) if (a >= f) return `${(value / f).toPrecision(digits)} ${s}${unit}`;
  return `${value.toPrecision(digits)} ${unit}`;
}
export const formatJ = (j) => formatSI(j, 'J');
export function formatMass(kg) {
  if (!Number.isFinite(kg)) return '-';
  if (kg >= 1000) return `${(kg / 1000).toPrecision(3)} t`;
  if (kg >= 1) return `${kg.toPrecision(3)} kg`;
  return `${(kg * 1000).toPrecision(3)} g`;
}

/**
 * What a design can do, as a list shows it to pick by: battery, solar, reactor
 * power, hopper, drive and dig rate, from its computed stats. Zero where it has none.
 */
export function designCapabilities(stats) {
  const perf = stats?.perf ?? {}, whole = (v) => Math.round(v ?? 0);
  return { battery_Wh: whole(perf.battery_Wh), solar_W: whole(perf.solar_W), reactor_W: whole(perf.reactor_W),
    hopper_m3: Math.round((perf.hopper_m3 ?? 0) * 100) / 100 || 0, drive_W: whole(perf.drive_W),
    dig_m3_h: Math.round((perf.dig?.rate_m3_h ?? 0) * 10) / 10 };
}
