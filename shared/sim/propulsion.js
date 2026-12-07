// First-principles methalox propulsion physics for Ad Futurum V3 (Orch 4).
//
// Models `thruster`, `landing_leg`, `cargo_bay`, and cryogenic methalox `tank`
// components on `adf/1` (and `adf/0`) flyer designs, exact Tsiolkovsky delta-v,
// Mars 0.38 g TWR, spherical-Mars Keplerian suborbital arcs (including Jezero <->
// Korolev geodesic transit), powered vertical landing reserves, and cryogenic
// tank boil-off. Registers the `'propulsion'` stage in `shared/v3/pipeline.js`.

import { EARTH, MARS, SITES } from '../constants.js';
import { FLUIDS, MATERIALS } from '../materials.js';
import { DEG_TO_RAD, RAD_TO_DEG, isAdf1 } from '../v3/contract.js';
import { estimateAdf1BaseStats, registerV3Stage } from '../v3/pipeline.js';

const PI = Math.PI;

export const G_MARS = MARS.g; // 3.721 m/s^2
export const R_MARS_M = MARS.radius_m; // 3,389,500 m
export const R_MARS_KM = R_MARS_M / 1000; // 3,389.5 km
export const G0 = EARTH.g; // 9.80665 m/s^2
export const MU_MARS = G_MARS * R_MARS_M * R_MARS_M; // m^3/s^2 (exact consistency with G_MARS)
export const V_CIRC_MARS = Math.sqrt(G_MARS * R_MARS_M); // ~3,551.4 m/s surface circular speed

export const METHALOX = Object.freeze({
  of_ratio: 3.5, // optimal mass ratio LOX : LCH4 = 3.5 : 1 (matches Sabatier/electrolyzer ISRU)
  lox_density_kg_m3: FLUIDS.oxygen.density, // 1141 kg/m^3
  ch4_density_kg_m3: FLUIDS.methane.density, // 422 kg/m^3
  lox_energy_MJ_per_kg: FLUIDS.oxygen.energy, // 1.5 MJ/kg
  ch4_energy_MJ_per_kg: FLUIDS.methane.energy, // 55 MJ/kg
  min_isp_s: 310,
  default_min_isp_s: 330,
  default_max_isp_s: 360,
  max_isp_s: 380, // hard physical upper bound for methalox; rejects author cheat Isp > 380 s
  min_takeoff_twr: 1.25, // required Mars liftoff TWR
  landing_reserve_dv_mps: 150, // powered vertical descent & touchdown reserve
  touchdown_v_mps: 3.0, // shock absorber design touchdown speed on 0.38 g
  engine_twr_earth: 65, // engine thrust / (engine_mass * g0)
  engine_base_mass_kg: 8, // gimbal, valves, igniter, feedlines floor
  engine_energy_MJ_per_kg: 250, // high-temp alloy turbomachinery embodied energy
  tank_wall_m: 0.004,
  tank_min_mass_fraction: 0.04, // cryogenic pressure vessel + plumbing structural floor
  cargo_default_density_kg_m3: 1200,
  cargo_max_density_kg_m3: 2500,
  // Cryogenic boiling points and baseline boil-off rates at Mars mean ambient 210 K.
  lox_boil_k: 90.2,
  ch4_boil_k: 111.7,
  ambient_ref_k: 210,
  uninsulated_lox_rate_per_sol: 0.025, // 2.5% / sol bare tank at 210 K
  uninsulated_ch4_rate_per_sol: 0.010, // 1.0% / sol bare tank at 210 K
  insulated_factor: 0.032, // MLI / cryo-shielding cuts heat leak ~31x
});

// Young's modulus estimates (GPa -> Pa) for Euler buckling on landing legs.
const MODULUS_PA = Object.freeze({
  steel: 200e9,
  stainless: 193e9,
  aluminum: 70e9,
  titanium: 116e9,
  cfrp: 150e9,
  gfrp: 35e9,
  basalt_fiber: 89e9,
  copper: 117e9,
  default: 70e9,
});

function finitePos(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

function finiteNonNeg(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// ---------- planetary geodesy ----------

/**
 * Convert a Mars site ID and optional local `[x, z]` offset (+X east, +Z south
 * in ADF Y-up metres) to Mars planetocentric latitude & longitude in degrees.
 */
export function sitePosToLatLon(siteId, pos = [0, 0]) {
  const site = SITES[siteId];
  if (!site || site.body !== 'mars') {
    throw new RangeError(`Unknown Mars site "${siteId}"`);
  }
  const x = Array.isArray(pos) && Number.isFinite(pos[0]) ? pos[0] : 0;
  const z = Array.isArray(pos) && Number.isFinite(pos[1]) ? pos[1] : 0;
  const latRad = site.lat * DEG_TO_RAD;
  const dLatDeg = (-z / R_MARS_M) * RAD_TO_DEG; // +Z is south
  const cosLat = Math.max(1e-6, Math.cos(latRad));
  const dLonDeg = (x / (R_MARS_M * cosLat)) * RAD_TO_DEG; // +X is east
  return {
    lat: clamp(site.lat + dLatDeg, -90, 90),
    lon: site.lon + dLonDeg,
  };
}

/**
 * Exact haversine great-circle geodesic distance in metres between two
 * `(lat, lon)` coordinates in degrees on spherical Mars (`R = 3,389.5 km`).
 */
export function marsGeodesicDistanceM(lat1Deg, lon1Deg, lat2Deg, lon2Deg) {
  const phi1 = lat1Deg * DEG_TO_RAD;
  const phi2 = lat2Deg * DEG_TO_RAD;
  const dPhi = (lat2Deg - lat1Deg) * DEG_TO_RAD;
  const dLam = (lon2Deg - lon1Deg) * DEG_TO_RAD;
  const sinDPhi = Math.sin(dPhi * 0.5);
  const sinDLam = Math.sin(dLam * 0.5);
  const a = clamp(sinDPhi * sinDPhi + Math.cos(phi1) * Math.cos(phi2) * sinDLam * sinDLam, 0, 1);
  const centralAngle = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return R_MARS_M * centralAngle;
}

/**
 * Distance in metres and heading in degrees (0 = +X east, +90 = -Z north, -90 = +Z south
 * in ADF XZ frame) between two Mars site positions. Uses exact local Euclidean distance
 * for same-site hops and exact spherical haversine geodesy across sites.
 */
export function siteDistanceAndHeading(fromSite, fromPos = [0, 0], toSite = fromSite, toPos = [0, 0]) {
  const fPos = [finiteNonNeg(Math.abs(fromPos?.[0])) ? fromPos[0] : 0, finiteNonNeg(Math.abs(fromPos?.[1])) ? fromPos[1] : 0];
  const tPos = [finiteNonNeg(Math.abs(toPos?.[0])) ? toPos[0] : 0, finiteNonNeg(Math.abs(toPos?.[1])) ? toPos[1] : 0];
  if (fromSite === toSite) {
    const dx = tPos[0] - fPos[0];
    const dz = tPos[1] - fPos[1];
    const distance_m = Math.hypot(dx, dz);
    // Match world-actions.js headingTo: 0 = +X east, +90 = -Z north, -90 = +Z south.
    const heading_deg = distance_m > 1e-9 ? -Math.atan2(dz, dx) * RAD_TO_DEG : 0;
    return { distance_m, distance_km: distance_m / 1000, heading_deg };
  }
  const p1 = sitePosToLatLon(fromSite, fPos);
  const p2 = sitePosToLatLon(toSite, tPos);
  const distance_m = marsGeodesicDistanceM(p1.lat, p1.lon, p2.lat, p2.lon);
  // Initial bearing converted to world heading (+X east = 0 deg, -Z north = +90 deg).
  const phi1 = p1.lat * DEG_TO_RAD;
  const phi2 = p2.lat * DEG_TO_RAD;
  const dLam = (p2.lon - p1.lon) * DEG_TO_RAD;
  const east = Math.sin(dLam) * Math.cos(phi2);
  const north = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  const heading_deg = Math.atan2(north, east) * RAD_TO_DEG;
  return { distance_m, distance_km: distance_m / 1000, heading_deg };
}

export const JEZERO_KOROLEV_DISTANCE_M = marsGeodesicDistanceM(
  SITES.jezero.lat,
  SITES.jezero.lon,
  SITES.korolev.lat,
  SITES.korolev.lon,
);
export const JEZERO_KOROLEV_DISTANCE_KM = JEZERO_KOROLEV_DISTANCE_M / 1000;

// ---------- Tsiolkovsky & propellant matching ----------

/** Exact Tsiolkovsky rocket equation: delta-v (m/s) = Isp * g0 * ln(m_wet / m_dry). */
export function tsiolkovskyDeltaV(wetMassKg, dryMassKg, ispS) {
  if (!(wetMassKg > 0) || !(dryMassKg > 0) || !(ispS > 0) || wetMassKg <= dryMassKg) return 0;
  return ispS * G0 * Math.log(wetMassKg / dryMassKg);
}

/**
 * Propellant mass burned (kg) to achieve `deltaVMps` starting from initial wet
 * mass `initialMassKg`: m_burn = m0 * (1 - exp(-dv / (Isp * g0))).
 */
export function propellantForDeltaV(initialMassKg, deltaVMps, ispS) {
  if (!(initialMassKg > 0) || !(deltaVMps > 0) || !(ispS > 0)) return 0;
  const ve = ispS * G0;
  return initialMassKg * (1 - Math.exp(-deltaVMps / ve));
}

/**
 * Split a total methalox propellant mass (kg) strictly by O/F = 3.5 so that
 * `lox_kg + ch4_kg === totalKg` and `lox_kg / ch4_kg === 3.5`.
 */
export function splitMethaloxMass(totalKg, ofRatio = METHALOX.of_ratio) {
  const total = Math.max(0, finiteNonNeg(totalKg));
  const ch4_kg = total / (1 + ofRatio);
  const lox_kg = total - ch4_kg;
  return { lox_kg, ch4_kg, total_kg: total };
}

/**
 * Compute usable matched methalox propellant given onboard `loxKg` and `ch4Kg`
 * at the mixture ratio O/F = 3.5. Any excess of one propellant remains dead mass.
 */
export function matchedMethalox(loxKg, ch4Kg, ofRatio = METHALOX.of_ratio) {
  const lox = finiteNonNeg(loxKg);
  const ch4 = finiteNonNeg(ch4Kg);
  const usable_ch4_kg = Math.min(ch4, lox / ofRatio);
  const usable_lox_kg = usable_ch4_kg * ofRatio;
  const usable_propellant_kg = usable_lox_kg + usable_ch4_kg;
  return {
    usable_lox_kg,
    usable_ch4_kg,
    usable_propellant_kg,
    unmatched_lox_kg: Math.max(0, lox - usable_lox_kg),
    unmatched_ch4_kg: Math.max(0, ch4 - usable_ch4_kg),
  };
}

// ---------- component physics ----------

function deriveThrusterSpec(comp, errors, warnings) {
  // Derive thrust from explicit `thrust_n` or nozzle throat/exit geometry if omitted.
  const radius = finitePos(comp.radius, 0);
  const height = finitePos(comp.height, 0);
  let thrust_n = finitePos(comp.thrust_n, 0);
  if (!(thrust_n > 0)) {
    if (radius > 0) {
      // Scale chamber thrust realistically from nozzle exit area (~150 kPa effective exit thrust pressure).
      thrust_n = PI * radius * radius * 150_000;
    } else {
      errors.push(`thruster${comp.id ? ` "${comp.id}"` : ''}: positive thrust_n or nozzle radius required`);
      thrust_n = 0;
    }
  }

  // Derive realistic Isp in [330, 360] s from engine scale/expansion; enforce <= 380 s hard cap.
  const scaleFactor = clamp(Math.log10(Math.max(1000, thrust_n) / 1000) / 3, 0, 1);
  const derivedIsp = METHALOX.default_min_isp_s + scaleFactor * (METHALOX.default_max_isp_s - METHALOX.default_min_isp_s);
  let isp_s = derivedIsp;
  if (comp.isp_s !== undefined) {
    if (typeof comp.isp_s !== 'number' || !Number.isFinite(comp.isp_s) || comp.isp_s <= 0) {
      errors.push(`thruster${comp.id ? ` "${comp.id}"` : ''}: isp_s must be a positive finite number`);
    } else if (comp.isp_s > METHALOX.max_isp_s) {
      errors.push(`thruster${comp.id ? ` "${comp.id}"` : ''}: isp_s ${comp.isp_s} s exceeds physical methalox ceiling (${METHALOX.max_isp_s} s)`);
      isp_s = METHALOX.max_isp_s;
    } else if (comp.isp_s < METHALOX.min_isp_s) {
      warnings.push(`thruster${comp.id ? ` "${comp.id}"` : ''}: low isp_s (${comp.isp_s} s)`);
      isp_s = comp.isp_s;
    } else {
      isp_s = comp.isp_s;
    }
  }

  // Engine dry mass ALWAYS derived from thrust-to-weight ratio (no free thrust!).
  const mass_kg = thrust_n > 0
    ? METHALOX.engine_base_mass_kg + thrust_n / (METHALOX.engine_twr_earth * G0)
    : 0;
  const cost_J = mass_kg * METHALOX.engine_energy_MJ_per_kg * 1e6;

  return {
    id: comp.id ?? null,
    thrust_n,
    isp_s,
    mass_kg,
    cost_J,
    nozzle_radius_m: radius || Math.sqrt(Math.max(0.01, thrust_n / 150_000) / PI),
    nozzle_height_m: height || 0.6,
  };
}

function deriveLandingLegSpec(comp, warnings) {
  const matName = comp.material && MATERIALS[comp.material] ? comp.material : 'aluminum';
  const mat = MATERIALS[matName];
  const youngsPa = MODULUS_PA[matName] ?? MODULUS_PA.default;

  let height = finitePos(comp.height, 0);
  let radius = finitePos(comp.radius, 0);
  if (Array.isArray(comp.size) && comp.size.length === 3) {
    height ||= finitePos(comp.size[1], 1.5);
    radius ||= Math.max(finitePos(comp.size[0], 0.08), finitePos(comp.size[2], 0.08)) * 0.5;
  }
  height ||= 1.5;
  radius ||= 0.06;

  // Hollow cylindrical telescoping strut with crush-core/pneumatic shock absorber.
  const wall = clamp(0.08 * radius, 0.004, radius * 0.45);
  const ri = Math.max(0, radius - wall);
  const area_m2 = PI * (radius * radius - ri * ri);
  const momentI_m4 = (PI / 4) * (radius ** 4 - ri ** 4);

  // Structural mass: strut tube + footpad + shock absorber hardware (1.4x tube mass, >= 5 kg).
  const mass_kg = Math.max(5, area_m2 * height * mat.density * 1.4);
  const cost_J = mass_kg * mat.energy * 1e6 * 1.25;

  // Axial load limit: minimum of material yield and pinned-pinned Euler buckling, with SF = 2.5.
  const safetyFactor = 2.5;
  const yieldLimit_N = (area_m2 * mat.yield * 1e6) / safetyFactor;
  const buckleLimit_N = (PI * PI * youngsPa * momentI_m4) / (height * height * safetyFactor);
  const axialLimit_N = Math.min(yieldLimit_N, buckleLimit_N);

  // Shock absorption stroke absorbs 3 m/s touchdown on Mars 0.38 g with 1.5x uneven-touchdown factor.
  const stroke_m = clamp(0.25 * height, 0.15, 1.2);
  const aDecel = (METHALOX.touchdown_v_mps ** 2) / (2 * stroke_m);
  const aPeak = aDecel + G_MARS;
  const unevenFactor = 1.5;
  let max_landing_mass_kg = axialLimit_N / (aPeak * unevenFactor);

  // If author supplied a smaller capacity_kg, respect the lower bound (never exceed physics).
  if (finitePos(comp.capacity_kg, 0) > 0) {
    if (comp.capacity_kg > max_landing_mass_kg) {
      warnings.push(`landing_leg${comp.id ? ` "${comp.id}"` : ''}: requested capacity_kg (${comp.capacity_kg}) exceeds structural shock limit (${Math.round(max_landing_mass_kg)} kg)`);
    }
    max_landing_mass_kg = Math.min(max_landing_mass_kg, comp.capacity_kg);
  }

  return {
    id: comp.id ?? null,
    material: matName,
    height_m: height,
    radius_m: radius,
    stroke_m,
    axial_limit_n: axialLimit_N,
    max_landing_mass_kg,
    mass_kg,
    cost_J,
  };
}

function deriveCargoBaySpec(comp, warnings) {
  const matName = comp.material && MATERIALS[comp.material] ? comp.material : 'aluminum';
  const mat = MATERIALS[matName];
  const wall = 0.004;

  let volume_m3 = 0;
  let shell_vol_m3 = 0;
  if (Array.isArray(comp.size) && comp.size.length === 3) {
    const [x, y, z] = comp.size.map((d) => finitePos(d, 1));
    volume_m3 = Math.max(0, x - 2 * wall) * Math.max(0, y - 2 * wall) * Math.max(0, z - 2 * wall);
    shell_vol_m3 = Math.max(0, x * y * z - volume_m3);
  } else if (finitePos(comp.radius, 0) > 0) {
    const r = finitePos(comp.radius, 0.8);
    const h = Math.max(finitePos(comp.height, 1.5), 2 * wall);
    const ri = Math.max(0, r - wall);
    volume_m3 = PI * ri * ri * Math.max(0, h - 2 * wall);
    shell_vol_m3 = Math.max(0, PI * r * r * h - volume_m3);
  } else if (finitePos(comp.capacity_kg, 0) > 0) {
    // Derive required bay volume from requested cargo mass so there is no free capacity.
    volume_m3 = comp.capacity_kg / METHALOX.cargo_default_density_kg_m3;
    const side = Math.cbrt(volume_m3);
    shell_vol_m3 = 6 * side * side * wall;
  } else {
    volume_m3 = 1.0;
    shell_vol_m3 = 6 * wall;
  }

  // Structural shell + tie-downs/rails (1.2x shell mass).
  const mass_kg = Math.max(4, shell_vol_m3 * mat.density * 1.2);
  const cost_J = mass_kg * mat.energy * 1e6 * 1.2;

  const maxPhysicalCapacity = volume_m3 * METHALOX.cargo_max_density_kg_m3;
  let capacity_kg = volume_m3 * METHALOX.cargo_default_density_kg_m3;
  if (finitePos(comp.capacity_kg, 0) > 0) {
    if (comp.capacity_kg > maxPhysicalCapacity) {
      warnings.push(`cargo_bay${comp.id ? ` "${comp.id}"` : ''}: requested capacity_kg (${comp.capacity_kg}) capped to physical bay limit (${Math.round(maxPhysicalCapacity)} kg)`);
    }
    capacity_kg = Math.min(comp.capacity_kg, maxPhysicalCapacity);
  }

  return {
    id: comp.id ?? null,
    material: matName,
    volume_m3,
    capacity_kg,
    mass_kg,
    cost_J,
  };
}

function capsuleVolume(r, h) {
  const hh = Math.max(h, 2 * r);
  return PI * r * r * (hh - 2 * r) + (4 / 3) * PI * r * r * r;
}

function derivePropellantTankSpec(comp, { isAdf0 = false } = {}) {
  const fluidKey = comp.fluid ?? comp.contents;
  if (fluidKey !== 'oxygen' && fluidKey !== 'methane') return null;
  const fluid = FLUIDS[fluidKey];
  const matName = comp.material && MATERIALS[comp.material] ? comp.material : 'aluminum';
  const mat = MATERIALS[matName];
  const wall = finitePos(comp.shell, METHALOX.tank_wall_m);

  let innerVol_m3 = 0;
  let wallVol_m3 = 0;

  if (finitePos(comp.radius, 0) > 0) {
    const r = comp.radius;
    const h = Math.max(finitePos(comp.height, 2 * r), 2 * r);
    const ri = Math.max(0, r - wall);
    const outerV = capsuleVolume(r, h);
    innerVol_m3 = ri > 0 ? capsuleVolume(ri, Math.max(h - 2 * wall, 2 * ri)) : 0;
    wallVol_m3 = Math.max(0, outerV - innerVol_m3);
  } else if (Array.isArray(comp.size) && comp.size.length === 3) {
    const [x, y, z] = comp.size.map((d) => finitePos(d, 0.5));
    const outerV = x * y * z;
    innerVol_m3 = Math.max(0, x - 2 * wall) * Math.max(0, y - 2 * wall) * Math.max(0, z - 2 * wall);
    wallVol_m3 = Math.max(0, outerV - innerVol_m3);
  } else if (finitePos(comp.prop_mass_kg ?? comp.capacity_kg, 0) > 0) {
    const targetKg = comp.prop_mass_kg ?? comp.capacity_kg;
    innerVol_m3 = targetKg / fluid.density;
    const r = Math.cbrt((3 * innerVol_m3) / (4 * PI));
    wallVol_m3 = 4 * PI * r * r * wall;
  } else {
    const r = 0.5, h = 1.0;
    const ri = Math.max(0, r - wall);
    innerVol_m3 = capsuleVolume(ri, Math.max(h - 2 * wall, 2 * ri));
    wallVol_m3 = Math.max(0, capsuleVolume(r, h) - innerVol_m3);
  }

  let capacity_kg = innerVol_m3 * fluid.density;
  const requestedCap = finitePos(comp.prop_mass_kg ?? comp.capacity_kg, 0);
  if (requestedCap > 0 && requestedCap < capacity_kg) {
    capacity_kg = requestedCap;
  }

  const wallMass = wallVol_m3 * mat.density;
  const minTankDry = capacity_kg * METHALOX.tank_min_mass_fraction;
  // For adf/0 designs, computeDesign already counted wall mass in stats.mass_kg.
  const dry_mass_kg = Math.max(wallMass, minTankDry);
  const added_dry_mass_kg = isAdf0 ? Math.max(0, dry_mass_kg - wallMass) : dry_mass_kg;
  const cost_J = added_dry_mass_kg * mat.energy * 1e6 * 1.2;

  const insulated = comp.material === 'insulation'
    || (typeof comp.emissivity === 'number' && Number.isFinite(comp.emissivity) && comp.emissivity <= 0.15);

  return {
    id: comp.id ?? null,
    fluid: fluidKey,
    material: matName,
    volume_m3: innerVol_m3,
    capacity_kg,
    dry_mass_kg,
    added_dry_mass_kg,
    cost_J,
    insulated,
  };
}

// ---------- ballistic & loss model ----------

/**
 * Minimum-energy Keplerian suborbital velocity, apogee altitude, and coast time
 * on spherical Mars for surface geodesic distance `distanceM` in `[0, PI * R_MARS_M]`.
 */
export function marsBallisticArc(distanceM) {
  const d = clamp(finiteNonNeg(distanceM), 0, PI * R_MARS_M);
  if (d <= 0) {
    return {
      distance_m: 0,
      central_angle_rad: 0,
      v_ballistic_mps: 0,
      apex_altitude_m: 0,
      coast_time_s: 0,
      semi_major_axis_m: R_MARS_M * 0.5,
      eccentricity: 1,
    };
  }
  const theta = d / R_MARS_M;
  const psi = theta * 0.5;
  const sinPsi = Math.sin(psi);
  const cosPsi = Math.cos(psi);

  const v_ballistic_mps = V_CIRC_MARS * Math.sqrt((2 * sinPsi) / (1 + sinPsi));
  const a = 0.5 * R_MARS_M * (1 + sinPsi);
  const e = cosPsi / (1 + sinPsi);
  const apex_altitude_m = Math.max(0, a * (1 + e) - R_MARS_M);

  // Eccentric anomaly measured from apogee: cos(delta) = (1 - sin(psi)) / cos(psi).
  const cosDelta = cosPsi > 1e-12 ? clamp((1 - sinPsi) / cosPsi, -1, 1) : 0;
  const delta = Math.acos(cosDelta);
  const coast_time_s = 2 * Math.sqrt((a ** 3) / MU_MARS) * (delta + e * Math.sin(delta));

  return {
    distance_m: d,
    central_angle_rad: theta,
    v_ballistic_mps,
    apex_altitude_m,
    coast_time_s,
    semi_major_axis_m: a,
    eccentricity: e,
  };
}

/**
 * Total mission delta-v (m/s) for a Mars ballistic flight of `distanceM` metres,
 * including minimum-energy ballistic injection, TWR-dependent gravity-turn loss,
 * thin Mars atmospheric drag loss, and powered vertical landing burn reserve (~150 m/s).
 */
export function requiredFlightDeltaV(distanceM, takeoffTwr = 1.8) {
  const arc = marsBallisticArc(distanceM);
  if (arc.distance_m <= 0) {
    return {
      v_ballistic_mps: 0,
      gravity_loss_mps: 0,
      drag_loss_mps: 0,
      landing_reserve_mps: 0,
      delta_v_mps: 0,
      arc,
    };
  }
  const twr = Math.max(1.05, finitePos(takeoffTwr, 1.8));
  // Average TWR grows over ascent as propellant burns; scales smoothly from ~1.0x (short hop) to ~1.5x (long suborbital).
  const burnFrac = clamp(arc.v_ballistic_mps / V_CIRC_MARS, 0, 1);
  const twrAvg = twr * (1 + 0.5 * burnFrac);
  const gravity_loss_mps = arc.v_ballistic_mps * (0.22 / twrAvg);
  // Thin Mars air (0.020 kg/m^3) adds ~1% drag loss on high-speed ascents.
  const drag_loss_mps = arc.v_ballistic_mps * 0.01 * burnFrac;
  const landing_reserve_mps = METHALOX.landing_reserve_dv_mps;
  const delta_v_mps = arc.v_ballistic_mps + gravity_loss_mps + drag_loss_mps + landing_reserve_mps;

  return {
    v_ballistic_mps: arc.v_ballistic_mps,
    gravity_loss_mps,
    drag_loss_mps,
    landing_reserve_mps,
    delta_v_mps,
    arc,
  };
}

/**
 * Maximum spherical-Mars ballistic range (km) achievable with total `deltaVMps`
 * and takeoff `takeoffTwr`, accounting for gravity losses, drag, and landing reserve.
 */
export function maxBallisticRangeKm(deltaVMps, takeoffTwr = 1.8) {
  if (!(deltaVMps > METHALOX.landing_reserve_dv_mps)) return 0;
  const maxDistM = PI * R_MARS_M;
  if (requiredFlightDeltaV(maxDistM, takeoffTwr).delta_v_mps <= deltaVMps) {
    return maxDistM / 1000;
  }
  // Monotonic binary search on [0, PI * R_MARS_M] to match requiredFlightDeltaV identically.
  let lo = 0;
  let hi = maxDistM;
  for (let i = 0; i < 48; i++) {
    const mid = 0.5 * (lo + hi);
    if (requiredFlightDeltaV(mid, takeoffTwr).delta_v_mps <= deltaVMps) lo = mid;
    else hi = mid;
  }
  return lo / 1000;
}

// ---------- design evaluation ----------

/**
 * Evaluate propulsion capability of an `adf/1` (or `adf/0`) design.
 * Derives thruster dry mass, landing leg shock limits, cargo bay capacity,
 * propellant capacities, Tsiolkovsky delta-v, Mars takeoff TWR, and ballistic range.
 */
export function evaluatePropulsion(design, stats = null) {
  const errors = [];
  const warnings = [];
  const adf1 = isAdf1(design);
  const rawComponents = adf1
    ? (Array.isArray(design?.components) ? design.components : [])
    : (Array.isArray(design?.parts) ? design.parts : []);

  const thrusters = [];
  const landingLegs = [];
  const cargoBays = [];
  const tanks = [];

  for (const comp of rawComponents) {
    if (!comp || typeof comp !== 'object') continue;
    if (comp.type === 'thruster') {
      thrusters.push(deriveThrusterSpec(comp, errors, warnings));
    } else if (comp.type === 'landing_leg') {
      landingLegs.push(deriveLandingLegSpec(comp, warnings));
    } else if (comp.type === 'cargo_bay') {
      cargoBays.push(deriveCargoBaySpec(comp, warnings));
    } else if (comp.type === 'tank') {
      const tank = derivePropellantTankSpec(comp, { isAdf0: !adf1 });
      if (tank) tanks.push(tank);
    }
  }

  // Detect insulation material on link solids (adf/1) or parts (adf/0).
  let hasInsulationSolid = tanks.some((t) => t.insulated);
  if (!hasInsulationSolid && adf1 && Array.isArray(design?.links)) {
    hasInsulationSolid = design.links.some((l) =>
      Array.isArray(l?.solids) && l.solids.some((s) => s?.material === 'insulation'));
  } else if (!hasInsulationSolid && !adf1 && Array.isArray(design?.parts)) {
    hasInsulationSolid = design.parts.some((p) => p?.material === 'insulation');
  }

  const has_propulsion = thrusters.length > 0 || landingLegs.length > 0 || cargoBays.length > 0 || tanks.length > 0 || design?.kind === 'flyer';

  const thrust_n = thrusters.reduce((s, t) => s + t.thrust_n, 0);
  // Thrust-weighted effective specific impulse across all thrusters.
  const isp_s = thrust_n > 0
    ? thrust_n / thrusters.reduce((s, t) => s + (t.isp_s > 0 ? t.thrust_n / t.isp_s : 0), 0)
    : 0;
  const exhaust_velocity_mps = isp_s * G0;

  const engine_mass_kg = thrusters.reduce((s, t) => s + t.mass_kg, 0);
  const landing_leg_mass_kg = landingLegs.reduce((s, l) => s + l.mass_kg, 0);
  const cargo_bay_mass_kg = cargoBays.reduce((s, b) => s + b.mass_kg, 0);
  const tank_dry_mass_kg = tanks.reduce((s, t) => s + t.dry_mass_kg, 0);
  const tank_added_mass_kg = tanks.reduce((s, t) => s + t.added_dry_mass_kg, 0);
  const propulsion_dry_mass_kg = engine_mass_kg + landing_leg_mass_kg + cargo_bay_mass_kg + tank_added_mass_kg;
  const propulsion_cost_J = thrusters.reduce((s, t) => s + t.cost_J, 0)
    + landingLegs.reduce((s, l) => s + l.cost_J, 0)
    + cargoBays.reduce((s, b) => s + b.cost_J, 0)
    + tanks.reduce((s, t) => s + t.cost_J, 0);

  const lox_capacity_kg = tanks.filter((t) => t.fluid === 'oxygen').reduce((s, t) => s + t.capacity_kg, 0);
  const ch4_capacity_kg = tanks.filter((t) => t.fluid === 'methane').reduce((s, t) => s + t.capacity_kg, 0);
  const matched = matchedMethalox(lox_capacity_kg, ch4_capacity_kg);

  const cargo_capacity_kg = cargoBays.reduce((s, b) => s + b.capacity_kg, 0);
  const cargo_volume_m3 = cargoBays.reduce((s, b) => s + b.volume_m3, 0);
  const landing_max_mass_kg = landingLegs.reduce((s, l) => s + l.max_landing_mass_kg, 0);

  let base_dry_mass_kg = finiteNonNeg(stats?.base_mass_kg ?? stats?.mass_kg, 0);
  if (stats === null && adf1) {
    base_dry_mass_kg = estimateAdf1BaseStats(design).mass_kg;
  }
  const dry_mass_kg = base_dry_mass_kg + propulsion_dry_mass_kg;
  const total_propellant_capacity_kg = lox_capacity_kg + ch4_capacity_kg;
  const wet_mass_kg = dry_mass_kg + total_propellant_capacity_kg;
  const wet_mass_full_cargo_kg = wet_mass_kg + cargo_capacity_kg;

  const takeoff_twr = wet_mass_kg > 0 ? thrust_n / (wet_mass_kg * G_MARS) : 0;
  const takeoff_twr_full_cargo = wet_mass_full_cargo_kg > 0 ? thrust_n / (wet_mass_full_cargo_kg * G_MARS) : 0;
  const can_liftoff = thrust_n > 0 && takeoff_twr >= METHALOX.min_takeoff_twr;

  const burnout_mass_kg = wet_mass_kg - matched.usable_propellant_kg;
  const burnout_mass_full_cargo_kg = wet_mass_full_cargo_kg - matched.usable_propellant_kg;
  const delta_v_mps = tsiolkovskyDeltaV(wet_mass_kg, burnout_mass_kg, isp_s);
  const delta_v_full_cargo_mps = tsiolkovskyDeltaV(wet_mass_full_cargo_kg, burnout_mass_full_cargo_kg, isp_s);

  const max_range_km = can_liftoff ? maxBallisticRangeKm(delta_v_mps, takeoff_twr) : 0;
  const max_range_full_cargo_km = takeoff_twr_full_cargo >= METHALOX.min_takeoff_twr
    ? maxBallisticRangeKm(delta_v_full_cargo_mps, takeoff_twr_full_cargo)
    : 0;

  const landing_ok = landingLegs.length > 0 && landing_max_mass_kg >= dry_mass_kg + cargo_capacity_kg;
  const can_reach_korolev = can_liftoff && landingLegs.length > 0 && max_range_km >= JEZERO_KOROLEV_DISTANCE_KM;

  if (design?.kind === 'flyer') {
    if (thrusters.length === 0) warnings.push('flyer has no thruster components');
    if (landingLegs.length === 0) warnings.push('flyer has no landing_leg components');
    else if (landingLegs.length < 3) warnings.push(`flyer has only ${landingLegs.length} landing_leg(s); >= 3 recommended for touchdown stability`);
    if (lox_capacity_kg <= 0 || ch4_capacity_kg <= 0) warnings.push('flyer needs both oxygen (LOX) and methane (LCH4) tanks');
    if (thrusters.length > 0 && !can_liftoff) {
      warnings.push(`Mars takeoff TWR ${takeoff_twr.toFixed(2)} is below minimum ${METHALOX.min_takeoff_twr}`);
    }
    if (landingLegs.length > 0 && !landing_ok) {
      warnings.push(`landing legs support ${Math.round(landing_max_mass_kg)} kg at ${METHALOX.touchdown_v_mps} m/s, below dry+cargo mass ${Math.round(dry_mass_kg + cargo_capacity_kg)} kg`);
    }
  }

  return {
    has_propulsion,
    propellant: 'methalox',
    of_ratio: METHALOX.of_ratio,
    thrust_n,
    isp_s,
    exhaust_velocity_mps,
    thruster_count: thrusters.length,
    thrusters,
    landing_leg_count: landingLegs.length,
    landing_legs: landingLegs,
    landing_max_mass_kg,
    landing_touchdown_v_mps: METHALOX.touchdown_v_mps,
    cargo_bay_count: cargoBays.length,
    cargo_capacity_kg,
    cargo_volume_m3,
    tank_count: tanks.length,
    tanks,
    lox_capacity_kg,
    ch4_capacity_kg,
    usable_lox_kg: matched.usable_lox_kg,
    usable_ch4_kg: matched.usable_ch4_kg,
    usable_propellant_kg: matched.usable_propellant_kg,
    unmatched_lox_kg: matched.unmatched_lox_kg,
    unmatched_ch4_kg: matched.unmatched_ch4_kg,
    insulated: hasInsulationSolid,
    engine_mass_kg,
    landing_leg_mass_kg,
    cargo_bay_mass_kg,
    tank_dry_mass_kg,
    propulsion_dry_mass_kg,
    propulsion_cost_J,
    base_dry_mass_kg,
    dry_mass_kg,
    wet_mass_kg,
    wet_mass_full_cargo_kg,
    takeoff_twr,
    takeoff_twr_full_cargo,
    min_takeoff_twr: METHALOX.min_takeoff_twr,
    can_liftoff,
    landing_ok,
    delta_v_mps,
    delta_v_full_cargo_mps,
    max_range_km,
    max_range_full_cargo_km,
    jezero_korolev_distance_km: JEZERO_KOROLEV_DISTANCE_KM,
    can_reach_korolev,
    errors,
    warnings,
  };
}

// ---------- trajectory planner & closed-form sampling ----------

/**
 * Plan a closed-form methalox hop or inter-site suborbital trajectory on Mars.
 * Computes exact distance, required delta-v, O/F=3.5 propellant burn, Mars TWR,
 * flight phases (ascent / coast / landing), apex altitude, and lightweight
 * trajectory samples for client rendering.
 */
export function planFlightTrajectory({
  fromSite,
  fromPos = [0, 0],
  toSite = fromSite,
  toPos = [0, 0],
  dryMassKg,
  cargoKg = 0,
  loxKg = 0,
  ch4Kg = 0,
  thrustN,
  ispS,
  landingMaxMassKg = Infinity,
  legCount = 4,
  sampleCount = 24,
} = {}) {
  const fail = (reason, extra = {}) => ({
    ok: false,
    reason,
    distance_m: 0,
    distance_km: 0,
    delta_v_mps: 0,
    burn_lox_kg: 0,
    burn_ch4_kg: 0,
    flight_time_s: 0,
    apex_altitude_km: 0,
    landing_twr: 0,
    trajectory_samples: [],
    ...extra,
  });

  if (!SITES[fromSite] || SITES[fromSite].body !== 'mars') return fail('invalid_from_site');
  if (!SITES[toSite] || SITES[toSite].body !== 'mars') return fail('invalid_to_site');
  if (!Array.isArray(fromPos) || fromPos.length < 2 || !Number.isFinite(fromPos[0]) || !Number.isFinite(fromPos[1])) {
    return fail('invalid_from_pos');
  }
  if (!Array.isArray(toPos) || toPos.length < 2 || !Number.isFinite(toPos[0]) || !Number.isFinite(toPos[1])) {
    return fail('invalid_to_pos');
  }
  const destRadius = Math.hypot(toPos[0], toPos[1]);
  if (destRadius > SITES[toSite].radius_m) {
    return fail('destination_out_of_bounds', {
      destination_radius_m: destRadius,
      site_radius_m: SITES[toSite].radius_m,
    });
  }
  if (!(dryMassKg > 0) || !Number.isFinite(dryMassKg)) return fail('invalid_dry_mass');
  if (!Number.isFinite(cargoKg) || cargoKg < 0) return fail('invalid_cargo_mass');
  if (!Number.isFinite(loxKg) || loxKg < 0 || !Number.isFinite(ch4Kg) || ch4Kg < 0) {
    return fail('invalid_propellant');
  }
  if (!(thrustN > 0) || !Number.isFinite(thrustN)) return fail('no_thrust');
  if (!(ispS > 0) || !Number.isFinite(ispS) || ispS > METHALOX.max_isp_s) return fail('invalid_isp');
  if (!(legCount > 0)) return fail('no_landing_legs');

  const { distance_m, distance_km, heading_deg } = siteDistanceAndHeading(fromSite, fromPos, toSite, toPos);
  if (distance_m < 1) return fail('same_position', { distance_m, distance_km });

  const takeoff_mass_kg = dryMassKg + cargoKg + loxKg + ch4Kg;
  const takeoff_twr = thrustN / (takeoff_mass_kg * G_MARS);

  const dvBreakdown = requiredFlightDeltaV(distance_m, Math.max(takeoff_twr, METHALOX.min_takeoff_twr));
  const delta_v_mps = dvBreakdown.delta_v_mps;
  const burn_total_kg = propellantForDeltaV(takeoff_mass_kg, delta_v_mps, ispS);
  const { lox_kg: burn_lox_kg, ch4_kg: burn_ch4_kg } = splitMethaloxMass(burn_total_kg);
  const landing_mass_kg = Math.max(dryMassKg + cargoKg, takeoff_mass_kg - burn_total_kg);
  const landing_twr = thrustN / (landing_mass_kg * G_MARS);

  // Ascent and landing burn durations from mass flow rate mdot = F / (Isp * g0).
  const mdotMax = thrustN / (ispS * G0);
  const ascentDvFrac = delta_v_mps > 0 ? (delta_v_mps - dvBreakdown.landing_reserve_mps) / delta_v_mps : 0.8;
  const ascentPropKg = burn_total_kg * ascentDvFrac;
  const landingPropKg = burn_total_kg - ascentPropKg;
  const t_ascent_s = Math.max(4, ascentPropKg / (mdotMax * 0.92));
  const t_coast_s = dvBreakdown.arc.coast_time_s;
  const t_landing_s = Math.max(6, landingPropKg / (mdotMax * 0.55));
  const flight_time_s = t_ascent_s + t_coast_s + t_landing_s;
  const apex_altitude_m = Math.max(25, dvBreakdown.arc.apex_altitude_m);
  const apex_altitude_km = apex_altitude_m / 1000;

  const baseMetrics = {
    from_site: fromSite,
    from_pos: [fromPos[0], fromPos[1]],
    to_site: toSite,
    to_pos: [toPos[0], toPos[1]],
    heading_deg,
    distance_m,
    distance_km,
    delta_v_mps,
    v_ballistic_mps: dvBreakdown.v_ballistic_mps,
    gravity_loss_mps: dvBreakdown.gravity_loss_mps,
    drag_loss_mps: dvBreakdown.drag_loss_mps,
    landing_reserve_mps: dvBreakdown.landing_reserve_mps,
    burn_lox_kg,
    burn_ch4_kg,
    burn_total_kg,
    takeoff_mass_kg,
    landing_mass_kg,
    takeoff_twr,
    landing_twr,
    flight_time_s,
    apex_altitude_m,
    apex_altitude_km,
    phases: {
      ascent_s: t_ascent_s,
      coast_s: t_coast_s,
      landing_s: t_landing_s,
    },
  };

  if (takeoff_twr < METHALOX.min_takeoff_twr) {
    return fail('insufficient_twr', { ...baseMetrics, min_takeoff_twr: METHALOX.min_takeoff_twr });
  }
  if (landing_mass_kg > landingMaxMassKg) {
    return fail('landing_load_exceeded', { ...baseMetrics, landing_max_mass_kg: landingMaxMassKg });
  }
  if (burn_lox_kg > loxKg + 1e-9 || burn_ch4_kg > ch4Kg + 1e-9) {
    return fail('insufficient_propellant', {
      ...baseMetrics,
      available_lox_kg: loxKg,
      available_ch4_kg: ch4Kg,
      shortfall_lox_kg: Math.max(0, burn_lox_kg - loxKg),
      shortfall_ch4_kg: Math.max(0, burn_ch4_kg - ch4Kg),
    });
  }

  const trajSpec = {
    ...baseMetrics,
    ascent_prop_kg: ascentPropKg,
    landing_prop_kg: landingPropKg,
  };
  const n = Math.max(6, Math.min(64, Math.floor(sampleCount)));
  const trajectory_samples = [];
  for (let i = 0; i <= n; i++) {
    const t_s = (i / n) * flight_time_s;
    trajectory_samples.push(sampleFlightAt(trajSpec, t_s));
  }

  return {
    ok: true,
    reason: null,
    ...baseMetrics,
    trajectory_samples,
  };
}

/**
 * Closed-form kinematic evaluation of an active flight at `elapsedS` seconds
 * after launch. Returns lightweight pose, velocity, altitude, phase, and plume
 * throttle for server state and simple client rendering.
 */
export function sampleFlightAt(flight, elapsedS) {
  const totalT = Math.max(1e-6, flight.flight_time_s);
  const t = clamp(finiteNonNeg(elapsedS), 0, totalT);
  const frac = t / totalT;

  const tAsc = flight.phases?.ascent_s ?? totalT * 0.15;
  const tCoast = flight.phases?.coast_s ?? totalT * 0.70;
  const tLand = Math.max(1e-6, flight.phases?.landing_s ?? totalT - tAsc - tCoast);

  const sameSite = flight.from_site === flight.to_site;
  const fPos = flight.from_pos ?? [0, 0];
  const tPos = flight.to_pos ?? [0, 0];
  const headingRad = (flight.heading_deg ?? 0) * DEG_TO_RAD;
  const dirX = Math.cos(headingRad);
  const dirZ = -Math.sin(headingRad);

  const apexM = flight.apex_altitude_m ?? (flight.apex_altitude_km ?? 0) * 1000;
  // Smooth ballistic altitude profile: 0 at launch/landing, apexM at midpoint, smooth derivative.
  const altitude_m = 4 * apexM * frac * (1 - frac);
  const vy = (4 * apexM * (1 - 2 * frac)) / totalT;

  // Horizontal progress along track (smooth S-curve across ascent/coast/landing).
  const horizSpeed = (flight.distance_m ?? (flight.distance_km ?? 0) * 1000) / totalT;
  const s = frac;
  let pos;
  if (sameSite) {
    pos = [
      fPos[0] + (tPos[0] - fPos[0]) * s,
      fPos[1] + (tPos[1] - fPos[1]) * s,
    ];
  } else if (frac < 0.5) {
    const localDisp = Math.min(SITES[flight.from_site]?.radius_m ?? 25000, (flight.distance_m ?? 0) * frac);
    pos = [fPos[0] + dirX * localDisp, fPos[1] + dirZ * localDisp];
  } else {
    const remDisp = Math.min(SITES[flight.to_site]?.radius_m ?? 25000, (flight.distance_m ?? 0) * (1 - frac));
    pos = [tPos[0] - dirX * remDisp, tPos[1] - dirZ * remDisp];
  }

  let phase;
  let plume_throttle;
  let mass_kg = flight.takeoff_mass_kg ?? 0;
  const ascentProp = flight.ascent_prop_kg ?? (flight.burn_total_kg ?? 0) * 0.85;
  const landingProp = flight.landing_prop_kg ?? (flight.burn_total_kg ?? 0) * 0.15;

  if (t <= tAsc && t < totalT) {
    phase = 'ascent';
    const p = tAsc > 0 ? t / tAsc : 1;
    plume_throttle = 0.85 + 0.15 * Math.sin(p * PI);
    mass_kg = (flight.takeoff_mass_kg ?? 0) - ascentProp * p;
  } else if (t < tAsc + tCoast) {
    phase = 'coast';
    plume_throttle = 0;
    mass_kg = (flight.takeoff_mass_kg ?? 0) - ascentProp;
  } else {
    phase = 'landing';
    const p = clamp((t - (tAsc + tCoast)) / tLand, 0, 1);
    plume_throttle = t >= totalT ? 0 : 0.45 + 0.4 * (1 - p);
    mass_kg = (flight.takeoff_mass_kg ?? 0) - ascentProp - landingProp * p;
  }

  const vx = t >= totalT ? 0 : dirX * horizSpeed;
  const vz = t >= totalT ? 0 : dirZ * horizSpeed;

  return {
    t_s: t,
    frac,
    phase,
    pos,
    altitude_m: t <= 0 || t >= totalT ? 0 : altitude_m,
    vel: [vx, t <= 0 || t >= totalT ? 0 : vy, vz],
    plume_throttle,
    mass_kg,
  };
}

// ---------- cryogenic boil-off ----------

/**
 * Mars cryogenic propellant boil-off model.
 * Uninsulated tanks slowly lose LOX (90.2 K) and LCH4 (111.7 K) when ambient
 * Mars temperature exceeds their boiling points; MLI insulation cuts loss ~31x.
 * Strictly conserves mass: `lost + remaining === initial`.
 */
export function computeBoiloff({
  loxKg = 0,
  ch4Kg = 0,
  dtS = 0,
  ambientTempK = METHALOX.ambient_ref_k,
  insulated = false,
} = {}) {
  const lox0 = finiteNonNeg(loxKg);
  const ch40 = finiteNonNeg(ch4Kg);
  const dt = finiteNonNeg(dtS);
  const tempK = Number.isFinite(ambientTempK) ? ambientTempK : METHALOX.ambient_ref_k;
  const mult = insulated ? METHALOX.insulated_factor : 1.0;

  const loxDrive = Math.max(0, tempK - METHALOX.lox_boil_k) / (METHALOX.ambient_ref_k - METHALOX.lox_boil_k);
  const ch4Drive = Math.max(0, tempK - METHALOX.ch4_boil_k) / (METHALOX.ambient_ref_k - METHALOX.ch4_boil_k);

  const lox_rate_per_sol = METHALOX.uninsulated_lox_rate_per_sol * mult * loxDrive;
  const ch4_rate_per_sol = METHALOX.uninsulated_ch4_rate_per_sol * mult * ch4Drive;

  const sols = dt / MARS.sol_s;
  const remaining_lox_kg = lox0 * Math.exp(-lox_rate_per_sol * sols);
  const remaining_ch4_kg = ch40 * Math.exp(-ch4_rate_per_sol * sols);
  const lox_lost_kg = lox0 - remaining_lox_kg;
  const ch4_lost_kg = ch40 - remaining_ch4_kg;

  return {
    lox_lost_kg,
    ch4_lost_kg,
    remaining_lox_kg,
    remaining_ch4_kg,
    lox_rate_per_sol,
    ch4_rate_per_sol,
  };
}

// ---------- V3 pipeline stage registration ----------

export function propulsionStageHandler(design, stats) {
  const prop = evaluatePropulsion(design, stats);
  if (!prop.has_propulsion) {
    return { errors: [], warnings: [], slot: null };
  }
  const patch = {};
  const baseMass = stats?.base_mass_kg ?? stats?.mass_kg ?? 0;
  const baseCost = stats?.base_cost_J ?? stats?.cost_J ?? 0;
  if (prop.propulsion_dry_mass_kg > 0) {
    patch.mass_kg = baseMass + prop.propulsion_dry_mass_kg;
  }
  if (prop.propulsion_cost_J > 0) {
    patch.cost_J = baseCost + prop.propulsion_cost_J;
  }
  return {
    errors: prop.errors,
    warnings: prop.warnings,
    patch,
    slot: prop,
  };
}

registerV3Stage('propulsion', propulsionStageHandler);
