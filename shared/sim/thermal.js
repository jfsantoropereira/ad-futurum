// Mars diurnal lumped-node thermal solver & V3 `'thermal'` design pipeline stage
// (Orchestrator 3).
//
// Physics model:
// - Site diurnal ambient model using `sunAtSite()` from `shared/marstime.js`:
//   * Jezero Crater (18.44°N, 77.45°E): ~190 K night to ~285 K midday, sky sink
//     ~140–170 K, thin CO2 convection h_conv ~0.8–2.5 W/(m^2·K).
//   * Korolev Crater (72.77°N, 164.58°E): polar water-ice cold trap ~150 K night
//     to ~220 K midday, sky sink ~120–150 K, h_conv ~1.0–2.3 W/(m^2·K).
// - Lumped-node energy balance per machine/structure:
//     C dT/dt = Q_solar + Q_waste + Q_prox + Q_heater(T) - Q_rad(T) - Q_conv(T)
//   with thermal mass C = sum(m_i * cp_i), Stefan-Boltzmann radiation from hull +
//   louvered radiators, thin CO2 convection with MLI series conduction resistance,
//   and proximity waste-heat capture from nearby hot structures.
// - Unconditionally stable implicit/Crank-Nicolson Newton integrator (never oscillates
//   even at small thermal mass or long dt).
// - Battery night survival heating (< 253 K), electronics envelope ([233, 358] K),
//   and smooth overheating throttle_factor in [0, 1].

import { MARS, SITES } from '../constants.js';
import {
  MATERIALS,
  BATTERY_CHEM,
  FABRICATOR,
  ISRU_APPARATUS,
  MOTOR,
  SOLAR_TECH,
} from '../materials.js';
import { sunAtSite } from '../marstime.js';
import { expandParts, computePart, partHalfExtents, reactorGeometry } from '../design.js';
import {
  STEFAN_BOLTZMANN,
  THERMAL_MATERIALS,
  BATTERY_THERMAL,
  ELECTRONICS_THERMAL,
  MOTOR_THERMAL,
  ISRU_THERMAL,
  RADIATOR_DEFAULTS,
  HEATER_DEFAULTS,
  HEAT_EXCHANGER_DEFAULTS,
  INSULATION_DEFAULTS,
  thermalPropsFor,
  batteryThermalFor,
  isruThermalFor,
} from '../thermal-materials.js';
import {
  actuatedJoints,
  actuatorMassKg,
  isAdf1,
  resolveAdf1Params,
} from '../v3/contract.js';
import { registerV3Stage } from '../v3/pipeline.js';
import { estimateCadNodeGeometry } from './structural.js';

const DEG_TO_RAD = Math.PI / 180;
const EPS = 1e-12;
const MIN_TEMP_K = 50;
const MAX_TEMP_K = 3000;

// ---------- Mars diurnal ambient & sky sink model ----------

/**
 * Smooth asymmetric Mars diurnal thermal phase in [0, 1] from local true solar time
 * `ltst` (hours in [0, 24)). Reaches 0 just before dawn (ltst = 5.0 h) and 1 in early
 * afternoon (ltst = 13.5 h, accounting for regolith thermal inertia lag).
 */
export function marsDiurnalPhase(ltst) {
  const h = ((ltst % 24) + 24) % 24;
  if (h >= 5.0 && h <= 13.5) {
    const u = (h - 5.0) / 8.5;
    return 0.5 * (1 - Math.cos(Math.PI * u));
  }
  const elapsed = h > 13.5 ? (h - 13.5) : (h + 24 - 13.5);
  const u = elapsed / 15.5;
  return Math.pow(0.5 * (1 + Math.cos(Math.PI * u)), 1.35);
}

/**
 * Compute surface solar irradiance, ambient CO2 temperature, sky radiative sink
 * temperature, wind speed, and convective heat-transfer coefficient at a site & time.
 *
 * @param {string} siteId `'jezero' | 'korolev' | 'starbase'`
 * @param {number|Date} [timeMs=Date.now()] Epoch ms or Date
 */
export function siteAmbientAt(siteId, timeMs = Date.now()) {
  const key = typeof siteId === 'string' ? siteId.toLowerCase() : 'jezero';
  const site = SITES[key] ?? SITES.jezero;
  const ms = timeMs instanceof Date ? timeMs.getTime() : timeMs;

  if (site.body === 'earth') {
    return {
      site: key,
      body: 'earth',
      time_ms: ms,
      ltst: 12,
      sol: 0,
      Ls: 0,
      sun_elevation_deg: 45,
      solar_irradiance_W_m2: 700,
      dni_W_m2: 850,
      temp_amb_K: 295,
      temp_sky_K: 250,
      h_conv_W_m2K: 10.0,
      air_density_kg_m3: 1.225,
      wind_mps: 3.5,
    };
  }

  const sun = sunAtSite(site.lat, site.lon, ms);
  const phase = marsDiurnalPhase(sun.ltst);
  const seasonCos = Math.sin(sun.Ls * DEG_TO_RAD); // +1 N summer, -1 N winter

  // Solar irradiance at Mars surface (Kasten-Young airmass + Mars clear-sky dust tau)
  const iToa = MARS.solar_constant * (1.5236 / sun.sunDistanceAU) ** 2;
  let dni_W_m2 = 0;
  let solar_irradiance_W_m2 = 0;
  if (sun.elevation > 0) {
    const sinEl = Math.sin(sun.elevation * DEG_TO_RAD);
    const airmass = Math.min(15, 1 / (sinEl + 0.15 * Math.pow(sun.elevation + 3.885, -1.253)));
    const tau = key === 'korolev' ? 0.22 : 0.26;
    dni_W_m2 = iToa * Math.exp(-tau * airmass);
    const diffuse = 0.14 * iToa * sinEl * Math.exp(-0.12 * airmass);
    solar_irradiance_W_m2 = dni_W_m2 * sinEl + diffuse;
  }

  let temp_amb_K;
  let temp_sky_K;
  let wind_mps;
  let h_conv_W_m2K;

  if (key === 'korolev') {
    // Polar water-ice cold trap (72.77°N): ~150 K night to ~220 K midday
    const tNight = 150 + 5 * seasonCos;
    const tDay = 218 + 6 * seasonCos;
    temp_amb_K = tNight + (tDay - tNight) * phase;
    temp_sky_K = 122 + 24 * phase + 3 * seasonCos;
    wind_mps = 2.5 + 4.0 * phase;
    h_conv_W_m2K = 1.0 + 1.3 * Math.pow(phase, 0.75);
  } else {
    // Jezero Crater (18.44°N): ~190 K night to ~285 K midday, sky sink ~140-170 K
    const tNight = 190 + 4 * seasonCos;
    const tDay = 285 + 6 * seasonCos;
    temp_amb_K = tNight + (tDay - tNight) * phase;
    temp_sky_K = 140 + 30 * phase + 3 * seasonCos;
    wind_mps = 2.0 + 5.0 * phase;
    h_conv_W_m2K = 0.8 + 1.7 * Math.pow(phase, 0.75);
  }

  // Ideal gas density for Mars CO2 (R_CO2 = 188.92 J/(kg·K))
  const air_density_kg_m3 = MARS.pressure_pa / (188.92 * temp_amb_K);

  return {
    site: key,
    body: 'mars',
    time_ms: ms,
    ltst: sun.ltst,
    sol: sun.sol,
    Ls: sun.Ls,
    sun_elevation_deg: sun.elevation,
    solar_irradiance_W_m2,
    dni_W_m2,
    temp_amb_K,
    temp_sky_K,
    h_conv_W_m2K,
    air_density_kg_m3,
    wind_mps,
  };
}

/** Reference cold-night / hot-day design-point ambient states for static design-time analysis. */
export const DESIGN_AMBIENT = Object.freeze({
  jezero_night: Object.freeze({
    site: 'jezero',
    solar_irradiance_W_m2: 0,
    temp_amb_K: 190,
    temp_sky_K: 140,
    h_conv_W_m2K: 0.8,
  }),
  jezero_day: Object.freeze({
    site: 'jezero',
    solar_irradiance_W_m2: MARS.surface_irradiance,
    temp_amb_K: 285,
    temp_sky_K: 170,
    h_conv_W_m2K: 2.5,
  }),
  korolev_night: Object.freeze({
    site: 'korolev',
    solar_irradiance_W_m2: 0,
    temp_amb_K: 150,
    temp_sky_K: 122,
    h_conv_W_m2K: 1.0,
  }),
  korolev_day: Object.freeze({
    site: 'korolev',
    solar_irradiance_W_m2: 240,
    temp_amb_K: 220,
    temp_sky_K: 146,
    h_conv_W_m2K: 2.3,
  }),
});

// ---------- Thermal model extraction (adf/1, adf/0, and world specs) ----------

function bboxSurfaceArea(b) {
  if (!b?.min || !b?.max) return 0;
  const dx = Math.max(0, b.max[0] - b.min[0]);
  const dy = Math.max(0, b.max[1] - b.min[1]);
  const dz = Math.max(0, b.max[2] - b.min[2]);
  return 2 * (dx * dy + dx * dz + dy * dz);
}

function radiatorAreaOf(comp) {
  if (Number.isFinite(comp.area_m2) && comp.area_m2 > 0) return comp.area_m2;
  if (Array.isArray(comp.size)) {
    if (comp.size.length === 2) return Math.max(RADIATOR_DEFAULTS.min_area_m2, comp.size[0] * comp.size[1]);
    if (comp.size.length === 3) {
      const [sx, sy, sz] = comp.size;
      return Math.max(RADIATOR_DEFAULTS.min_area_m2, sx * sy, sx * sz, sy * sz);
    }
  }
  return 1.0;
}

function finalizeThermalModel(acc) {
  const hullArea = Math.max(0.15, acc.nonInsHullArea > 0.05 ? acc.nonInsHullArea : acc.totalHullArea);
  const insCoverage = Math.max(0, Math.min(1, acc.insulationArea / hullArea));
  const insulated = insCoverage >= INSULATION_DEFAULTS.min_coverage_threshold;
  const insThickness = acc.insulationThicknessCount > 0
    ? Math.max(0.01, acc.insulationThicknessSum / acc.insulationThicknessCount)
    : INSULATION_DEFAULTS.default_thickness_m;

  const bareAlpha = acc.opticalArea > EPS ? acc.alphaWeighted / acc.opticalArea : 0.45;
  const bareEpsilon = acc.opticalArea > EPS ? acc.epsilonWeighted / acc.opticalArea : 0.45;

  const alpha_eff = (1 - insCoverage) * bareAlpha + insCoverage * THERMAL_MATERIALS.insulation.alpha_solar;
  const epsilon_eff = (1 - insCoverage) * bareEpsilon + insCoverage * INSULATION_DEFAULTS.mli_effective_emissivity;

  // Determine temperature limits from active subsystems
  let t_min_K = acc.hullTMin;
  let t_throttle_K = acc.hullTMax - 30;
  let t_max_K = acc.hullTMax;
  let heater_setpoint_K = HEATER_DEFAULTS.electronics_setpoint_K;
  let heater_on_K = HEATER_DEFAULTS.electronics_on_K;
  let needs_survival_heating = false;

  if (acc.hasIndustrial) {
    // High-temperature industrial process node (ISRU kiln/smelter/fabricator/reactor)
    t_min_K = acc.hasBattery ? BATTERY_THERMAL.t_min_K : acc.indTMin;
    t_throttle_K = Math.min(acc.indTThrottle, acc.hullTMax - 20);
    t_max_K = Math.min(acc.indTMax, acc.hullTMax);
    if (acc.hasBattery) {
      needs_survival_heating = true;
      const bt = batteryThermalFor(acc.batteryChem);
      heater_setpoint_K = bt.heater_setpoint_K;
      heater_on_K = bt.heater_on_K;
    } else if (acc.hasElectronics) {
      needs_survival_heating = true;
      heater_setpoint_K = ELECTRONICS_THERMAL.heater_setpoint_K;
      heater_on_K = ELECTRONICS_THERMAL.heater_on_K;
    }
  } else {
    // Rover, vehicle, battery bank, or electronics-bearing structure
    if (acc.hasBattery) {
      const bt = batteryThermalFor(acc.batteryChem);
      t_min_K = Math.max(t_min_K, bt.t_min_K);
      t_throttle_K = Math.min(t_throttle_K, bt.t_throttle_K);
      t_max_K = Math.min(t_max_K, bt.t_max_K);
      heater_setpoint_K = bt.heater_setpoint_K;
      heater_on_K = bt.heater_on_K;
      needs_survival_heating = true;
    }
    if (acc.hasElectronics) {
      t_min_K = Math.max(t_min_K, ELECTRONICS_THERMAL.t_min_K);
      t_throttle_K = Math.min(t_throttle_K, ELECTRONICS_THERMAL.t_throttle_K);
      t_max_K = Math.min(t_max_K, ELECTRONICS_THERMAL.t_max_K);
      if (!acc.hasBattery) {
        heater_setpoint_K = ELECTRONICS_THERMAL.heater_setpoint_K;
        heater_on_K = ELECTRONICS_THERMAL.heater_on_K;
      }
      needs_survival_heating = true;
    }
    if (acc.hasMotors) {
      t_throttle_K = Math.min(t_throttle_K, MOTOR_THERMAL.t_throttle_K);
      t_max_K = Math.min(t_max_K, MOTOR_THERMAL.t_max_K);
    }
  }

  if (acc.explicitMinTempK !== null) {
    heater_on_K = acc.explicitMinTempK;
    heater_setpoint_K = acc.explicitMinTempK + 5;
  }
  if (acc.explicitMaxTempK !== null) {
    t_max_K = Math.min(t_max_K, acc.explicitMaxTempK);
    t_throttle_K = Math.min(t_throttle_K, t_max_K - 15);
  }
  if (t_throttle_K >= t_max_K - 5) t_throttle_K = t_max_K - 15;
  if (t_min_K >= t_throttle_K - 10) t_min_K = Math.min(253, t_throttle_K - 20);

  const radArea = Math.max(0, acc.radiatorArea);
  const radEps = radArea > EPS ? acc.radiatorEpsWeighted / radArea : RADIATOR_DEFAULTS.emissivity;
  const radAlpha = radArea > EPS ? acc.radiatorAlphaWeighted / radArea : RADIATOR_DEFAULTS.absorptivity;

  // Legacy adf/0 battery machines without V3 heater parts receive an implicit battery survival
  // heater sized to their hull/battery so live world ticks settle 'heat' draws authentically.
  let heaterMaxW = acc.explicitHeaterW;
  if (!acc.hasExplicitHeater && acc.allowImplicitHeater && needs_survival_heating && acc.hasBattery) {
    heaterMaxW = Math.max(HEATER_DEFAULTS.default_power_w, Math.min(2500, hullArea * 180));
  }

  return {
    thermal_mass_J_per_K: Math.max(500, acc.thermalMass),
    hull_area_m2: hullArea,
    solar_proj_area_m2: Math.max(0.05, hullArea * 0.28),
    alpha_solar: alpha_eff,
    epsilon_ir: epsilon_eff,
    bare_epsilon_ir: bareEpsilon,
    insulated,
    insulation_coverage: insCoverage,
    insulation_thickness_m: insThickness,
    radiator_area_m2: radArea,
    radiator_emissivity: radEps,
    radiator_absorptivity: radAlpha,
    radiator_double_sided: RADIATOR_DEFAULTS.double_sided,
    has_explicit_heater: acc.hasExplicitHeater,
    heater_max_W: heaterMaxW,
    heater_on_K,
    heater_setpoint_K,
    needs_survival_heating,
    has_battery: acc.hasBattery,
    battery_chem: acc.batteryChem,
    has_electronics: acc.hasElectronics,
    has_industrial: acc.hasIndustrial,
    has_heat_exchanger: acc.hasHeatExchanger,
    heat_exchanger_effectiveness: acc.heatExchangerEff,
    heat_exchanger_range_m: acc.heatExchangerRangeM,
    t_min_K,
    t_throttle_K,
    t_max_K,
    nominal_waste_W: acc.nominalWasteW,
    idle_waste_W: acc.idleWasteW,
  };
}

function makeAccumulator(allowImplicitHeater = false) {
  return {
    thermalMass: 0,
    totalHullArea: 0,
    nonInsHullArea: 0,
    insulationArea: 0,
    insulationThicknessSum: 0,
    insulationThicknessCount: 0,
    opticalArea: 0,
    alphaWeighted: 0,
    epsilonWeighted: 0,
    radiatorArea: 0,
    radiatorEpsWeighted: 0,
    radiatorAlphaWeighted: 0,
    explicitHeaterW: 0,
    hasExplicitHeater: false,
    allowImplicitHeater,
    hasBattery: false,
    batteryChem: 'nmc',
    hasElectronics: false,
    hasMotors: false,
    hasIndustrial: false,
    indTMin: 200,
    indTThrottle: Infinity,
    indTMax: Infinity,
    hullTMin: 90,
    hullTMax: 900,
    explicitMinTempK: null,
    explicitMaxTempK: null,
    hasHeatExchanger: false,
    heatExchangerEff: HEAT_EXCHANGER_DEFAULTS.effectiveness,
    heatExchangerRangeM: HEAT_EXCHANGER_DEFAULTS.max_range_m,
    nominalWasteW: 0,
    idleWasteW: 0,
  };
}

/**
 * Extract a lumped-node thermal model from an `adf/1` design, an `adf/0` design,
 * or a world machine `spec` object.
 */
export function extractThermalModel(designOrSpec, stats = null, options = {}) {
  if (!designOrSpec || typeof designOrSpec !== 'object') {
    throw new TypeError('extractThermalModel requires a design or machine spec object');
  }

  // Case 1: adf/1 design
  if (isAdf1(designOrSpec)) {
    const design = resolveAdf1Params(designOrSpec).resolved ?? designOrSpec;
    const acc = makeAccumulator(Boolean(options.allowImplicitHeater));
    const lpMap = new Map((stats?.v3?.links_physics ?? []).map((lp) => [lp.id, lp]));

    for (const link of design.links ?? []) {
      const lp = lpMap.get(link.id);
      let solidMassSum = 0;
      for (const solid of link.solids ?? []) {
        const matKey = solid.material in MATERIALS ? solid.material : 'steel';
        const mat = MATERIALS[matKey];
        const tp = thermalPropsFor(matKey);
        const geom = estimateCadNodeGeometry(solid.cad);
        const m = geom.volume_m3 * mat.density;
        const area = Math.max(0.01, bboxSurfaceArea(geom.bbox));

        solidMassSum += m;
        acc.thermalMass += m * tp.cp_J_kgK;
        acc.totalHullArea += area;

        if (matKey === 'insulation') {
          acc.insulationArea += area;
          const dx = geom.bbox.max[0] - geom.bbox.min[0];
          const dy = geom.bbox.max[1] - geom.bbox.min[1];
          const dz = geom.bbox.max[2] - geom.bbox.min[2];
          const t = geom.shell_thickness ?? Math.min(dx, dy, dz);
          acc.insulationThicknessSum += Math.max(0.01, Math.min(0.25, t));
          acc.insulationThicknessCount += 1;
        } else {
          acc.nonInsHullArea += area;
          acc.opticalArea += area;
          acc.alphaWeighted += area * tp.alpha_solar;
          acc.epsilonWeighted += area * tp.epsilon_ir;
          acc.hullTMax = Math.min(acc.hullTMax, tp.t_max_K);
        }
      }
      // If real B-Rep mass is higher than solid estimate, add delta thermal capacity
      if (lp && Number.isFinite(lp.mass_kg) && lp.mass_kg > solidMassSum * 1.05) {
        acc.thermalMass += (lp.mass_kg - solidMassSum) * 600;
      }
    }

    // Actuators on joints
    for (const j of actuatedJoints(design)) {
      acc.hasMotors = true;
      const mAct = actuatorMassKg(j.actuator, j.type);
      acc.thermalMass += mAct * MOTOR_THERMAL.cp_J_kgK;
      // Nominal continuous drive duty (~35% average power, motor inefficiency -> waste heat)
      acc.nominalWasteW += j.actuator.power_w * (1 - MOTOR.efficiency) * 0.5;
    }

    // Components
    for (const comp of design.components ?? []) {
      switch (comp.type) {
        case 'battery': {
          acc.hasBattery = true;
          acc.batteryChem = comp.chem ?? 'nmc';
          const chem = BATTERY_CHEM[acc.batteryChem] ?? BATTERY_CHEM.nmc;
          const bt = batteryThermalFor(acc.batteryChem);
          let vol = 0.006;
          if (Array.isArray(comp.size)) vol = comp.size[0] * comp.size[1] * comp.size[2];
          else if (comp.radius) vol = Math.PI * comp.radius * comp.radius * (comp.height ?? 0.2);
          const m = vol * chem.density;
          acc.thermalMass += m * bt.cp_J_kgK;
          break;
        }
        case 'computer':
        case 'starlink':
        case 'antenna':
        case 'lidar':
        case 'imu': {
          acc.hasElectronics = true;
          if (comp.type === 'computer') {
            const s = Array.isArray(comp.size) ? comp.size : [0.2, 0.15, 0.2];
            const vol = s[0] * s[1] * s[2];
            const m = vol * MATERIALS.electronics.density * 0.5;
            const pW = Math.max(15, vol * 15000);
            acc.thermalMass += m * ELECTRONICS_THERMAL.cp_J_kgK;
            acc.idleWasteW += pW;
            acc.nominalWasteW += pW;
          } else if (comp.type === 'starlink') {
            const sx = Array.isArray(comp.size) ? comp.size[0] : 0.59;
            const sz = Array.isArray(comp.size) ? (comp.size[1] ?? 0.38) : 0.38;
            const pW = 335 * sx * sz;
            acc.thermalMass += 4.2 * ELECTRONICS_THERMAL.cp_J_kgK;
            acc.idleWasteW += pW * 0.35;
            acc.nominalWasteW += pW;
          } else {
            acc.thermalMass += 1.0 * ELECTRONICS_THERMAL.cp_J_kgK;
            acc.idleWasteW += 5;
            acc.nominalWasteW += 10;
          }
          break;
        }
        case 'radiator': {
          const area = radiatorAreaOf(comp);
          const eps = Number.isFinite(comp.emissivity) ? Math.max(0.05, Math.min(1, comp.emissivity)) : RADIATOR_DEFAULTS.emissivity;
          const alp = Number.isFinite(comp.absorptivity) ? Math.max(0.02, Math.min(1, comp.absorptivity)) : RADIATOR_DEFAULTS.absorptivity;
          acc.radiatorArea += area;
          acc.radiatorEpsWeighted += area * eps;
          acc.radiatorAlphaWeighted += area * alp;
          acc.thermalMass += area * RADIATOR_DEFAULTS.areal_mass_kg_per_m2 * RADIATOR_DEFAULTS.cp_J_kgK;
          break;
        }
        case 'heater': {
          acc.hasExplicitHeater = true;
          const pw = Number.isFinite(comp.power_w) && comp.power_w > 0 ? comp.power_w : HEATER_DEFAULTS.default_power_w;
          acc.explicitHeaterW += Math.min(HEATER_DEFAULTS.max_power_w, pw);
          if (Number.isFinite(comp.min_temp_k)) acc.explicitMinTempK = comp.min_temp_k;
          if (Number.isFinite(comp.max_temp_k)) acc.explicitMaxTempK = comp.max_temp_k;
          break;
        }
        case 'heat_exchanger': {
          acc.hasHeatExchanger = true;
          const area = radiatorAreaOf(comp);
          acc.heatExchangerEff = Math.min(0.85, HEAT_EXCHANGER_DEFAULTS.effectiveness * Math.min(1.25, 0.7 + 0.3 * area));
          if (Number.isFinite(comp.range_m) && comp.range_m > 0) {
            acc.heatExchangerRangeM = Math.min(20, comp.range_m);
          }
          acc.thermalMass += Math.max(1.5, area * 8) * 600;
          break;
        }
        case 'fabricator': {
          acc.hasIndustrial = true;
          const s = Array.isArray(comp.size) ? comp.size : [1, 1, 1];
          const vol = s[0] * s[1] * s[2];
          const pW = vol * FABRICATOR.w_per_m3;
          const it = isruThermalFor('fabricator');
          acc.thermalMass += vol * FABRICATOR.density * it.cp_J_kgK;
          acc.nominalWasteW += pW * it.waste_fraction;
          acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
          acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
          acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
          break;
        }
        case 'co2_capture':
        case 'water_extractor':
        case 'electrolyzer':
        case 'sabatier_reactor':
        case 'smelter': {
          acc.hasIndustrial = true;
          const app = ISRU_APPARATUS[comp.type];
          const it = isruThermalFor(comp.type);
          const s = Array.isArray(comp.size) ? comp.size : [1, 1, 1];
          const vol = s[0] * s[1] * s[2];
          const pW = vol * app.w_per_m3;
          acc.thermalMass += vol * app.density * it.cp_J_kgK;
          acc.nominalWasteW += pW * it.waste_fraction;
          acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
          acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
          acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
          break;
        }
        case 'reactor': {
          acc.hasIndustrial = true;
          const rg = reactorGeometry(comp);
          const it = isruThermalFor('reactor');
          acc.thermalMass += rg.mass_kg * it.cp_J_kgK;
          acc.nominalWasteW += rg.waste_heat_W;
          acc.idleWasteW += rg.waste_heat_W;
          acc.radiatorArea += rg.radiator_area_m2;
          acc.radiatorEpsWeighted += rg.radiator_area_m2 * 0.90;
          acc.radiatorAlphaWeighted += rg.radiator_area_m2 * 0.18;
          acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
          acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
          acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
          break;
        }
        case 'solar_panel': {
          const tech = SOLAR_TECH[comp.tech] ?? SOLAR_TECH.silicon;
          const sx = Array.isArray(comp.size) ? comp.size[0] : 1;
          const sz = Array.isArray(comp.size) ? (comp.size[1] ?? 1) : 1;
          acc.thermalMass += sx * sz * tech.kg_per_m2 * 700;
          break;
        }
      }
      if (Number.isFinite(comp.max_temp_k)) acc.explicitMaxTempK = acc.explicitMaxTempK === null ? comp.max_temp_k : Math.min(acc.explicitMaxTempK, comp.max_temp_k);
    }

    return finalizeThermalModel(acc);
  }

  // Case 2: adf/0 design (parts[])
  if (Array.isArray(designOrSpec.parts)) {
    const acc = makeAccumulator(options.allowImplicitHeater ?? true);
    const parts = expandParts(designOrSpec);
    for (const part of parts) {
      const half = partHalfExtents(part);
      const area = 8 * (half[0] * half[1] + half[0] * half[2] + half[1] * half[2]);
      if (part.material && part.material in MATERIALS) {
        const computed = computePart(part);
        const tp = thermalPropsFor(part.material);
        acc.thermalMass += (computed.mass_kg ?? 0) * tp.cp_J_kgK;
        acc.totalHullArea += area;
        if (part.material === 'insulation') {
          acc.insulationArea += area;
          acc.insulationThicknessSum += Math.max(0.015, Math.min(0.2, Math.min(half[0], half[1], half[2]) * 2));
          acc.insulationThicknessCount += 1;
        } else {
          acc.nonInsHullArea += area;
          acc.opticalArea += area;
          acc.alphaWeighted += area * tp.alpha_solar;
          acc.epsilonWeighted += area * tp.epsilon_ir;
          acc.hullTMax = Math.min(acc.hullTMax, tp.t_max_K);
        }
      }
      if (part.type === 'battery') {
        acc.hasBattery = true;
        acc.batteryChem = part.chem ?? 'nmc';
        const c = computePart(part);
        acc.thermalMass += (c.mass_kg ?? 0) * batteryThermalFor(acc.batteryChem).cp_J_kgK;
      } else if (part.type === 'computer' || part.type === 'starlink' || part.type === 'antenna') {
        acc.hasElectronics = true;
        acc.thermalMass += 5 * ELECTRONICS_THERMAL.cp_J_kgK;
        acc.idleWasteW += part.type === 'starlink' ? 40 : 25;
        acc.nominalWasteW += part.type === 'starlink' ? 75 : 35;
      } else if (part.type === 'motor' || part.type === 'wheel') {
        acc.hasMotors = true;
        const pW = part.power_w ?? part.motor_w ?? 0;
        acc.thermalMass += (pW / MOTOR.w_per_kg) * MOTOR_THERMAL.cp_J_kgK;
        acc.nominalWasteW += pW * (1 - MOTOR.efficiency) * 0.5;
      } else if (part.type === 'reactor') {
        acc.hasIndustrial = true;
        const rg = reactorGeometry(part);
        const it = isruThermalFor('reactor');
        acc.thermalMass += rg.mass_kg * it.cp_J_kgK;
        acc.nominalWasteW += rg.waste_heat_W;
        acc.idleWasteW += rg.waste_heat_W;
        acc.radiatorArea += rg.radiator_area_m2;
        acc.radiatorEpsWeighted += rg.radiator_area_m2 * 0.90;
        acc.radiatorAlphaWeighted += rg.radiator_area_m2 * 0.18;
        acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
        acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
        acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
      } else if (part.type === 'fabricator' || part.type in ISRU_APPARATUS) {
        acc.hasIndustrial = true;
        const c = computePart(part);
        const it = isruThermalFor(part.type);
        const pW = c.power_W ?? 10000;
        acc.thermalMass += (c.mass_kg ?? 100) * it.cp_J_kgK;
        acc.nominalWasteW += pW * it.waste_fraction;
        acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
        acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
        acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
      }
    }
    return finalizeThermalModel(acc);
  }

  // Case 3: World machine `spec` summary (from `machineModel()` in `shared/sim/model.js`)
  const spec = designOrSpec;
  const acc = makeAccumulator(options.allowImplicitHeater ?? true);
  const massKg = Math.max(10, spec.mass_kg ?? 100);
  const radiusM = Math.max(0.3, spec.radius_m ?? spec.structure_radius_m ?? 1.0);
  const approxArea = Math.max(0.5, 4 * Math.PI * radiusM * radiusM * 0.45);
  acc.thermalMass = massKg * 750;
  acc.totalHullArea = approxArea;
  acc.nonInsHullArea = approxArea;
  acc.opticalArea = approxArea;
  acc.alphaWeighted = approxArea * 0.40;
  acc.epsilonWeighted = approxArea * 0.35;
  acc.hullTMax = 500;

  if ((spec.battery_Wh ?? 0) > 0) {
    acc.hasBattery = true;
    acc.thermalMass += (spec.battery_Wh / 160) * BATTERY_THERMAL.cp_J_kgK;
  }
  if (spec.computer || (spec.aux_W ?? 0) > 0) {
    acc.hasElectronics = true;
    acc.idleWasteW += (spec.aux_W ?? 20) * 0.5;
    acc.nominalWasteW += spec.aux_W ?? 20;
  }
  if ((spec.drive_W ?? 0) > 0) {
    acc.hasMotors = true;
    acc.nominalWasteW += spec.drive_W * (1 - MOTOR.efficiency) * 0.5;
  }
  if ((spec.reactor_W ?? 0) > 0) {
    acc.hasIndustrial = true;
    const rg = reactorGeometry({ power_w: spec.reactor_W });
    const it = isruThermalFor('reactor');
    acc.nominalWasteW += rg.waste_heat_W;
    acc.idleWasteW += rg.waste_heat_W;
    acc.radiatorArea += rg.radiator_area_m2;
    acc.radiatorEpsWeighted += rg.radiator_area_m2 * 0.90;
    acc.radiatorAlphaWeighted += rg.radiator_area_m2 * 0.18;
    acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
    acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
    acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
  }
  if ((spec.fabricator_W ?? 0) > 0) {
    acc.hasIndustrial = true;
    const it = isruThermalFor('fabricator');
    acc.nominalWasteW += spec.fabricator_W * it.waste_fraction;
    acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
    acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
    acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
  }
  if ((spec.refinery_W ?? 0) > 0) {
    acc.hasIndustrial = true;
    const it = isruThermalFor(spec.apparatus ?? 'smelter') ?? ISRU_THERMAL.smelter;
    acc.nominalWasteW += spec.refinery_W * it.waste_fraction;
    acc.indTMin = Math.min(acc.indTMin, it.t_min_K);
    acc.indTThrottle = Math.min(acc.indTThrottle, it.t_throttle_K);
    acc.indTMax = Math.min(acc.indTMax, it.t_max_K);
  }
  return finalizeThermalModel(acc);
}

// ---------- Heat-transfer primitives & component derating ----------

/** Smooth thermal louver opening fraction in [louver_min_frac, 1]. */
export function radiatorLouverFraction(temp_K) {
  const { louver_closed_K, louver_open_K, louver_min_frac } = RADIATOR_DEFAULTS;
  if (temp_K <= louver_closed_K) return louver_min_frac;
  if (temp_K >= louver_open_K) return 1.0;
  const u = (temp_K - louver_closed_K) / (louver_open_K - louver_closed_K);
  return louver_min_frac + (1 - louver_min_frac) * u;
}

/** Effective hull convective U-value W/(m^2·K) incorporating MLI series conduction resistance. */
export function effectiveHullConvectionU(model, h_conv_W_m2K) {
  const h = Math.max(0, h_conv_W_m2K);
  if (h <= EPS) return 0;
  const f = model.insulation_coverage ?? 0;
  if (f <= EPS) return h;
  const rSeries = 1 / h + (model.insulation_thickness_m ?? INSULATION_DEFAULTS.default_thickness_m) / INSULATION_DEFAULTS.mli_k_W_mK;
  const uIns = 1 / rSeries;
  return (1 - f) * h + f * uIns;
}

/** Smooth overheating throttle factor in [0, 1] (1 = full performance, 0 = thermal shutdown). */
export function computeThrottleFactor(temp_K, model) {
  if (temp_K <= model.t_throttle_K) return 1.0;
  if (temp_K >= model.t_max_K) return 0.0;
  return Math.max(0, Math.min(1, (model.t_max_K - temp_K) / Math.max(1, model.t_max_K - model.t_throttle_K)));
}

/**
 * The waste heat (W) a node actually rejects at `temp_K`: an overheating node that throttles
 * (`apply_throttle`, industrial nodes) makes only `throttle_factor` of its nominal waste. Proximity
 * sharing must start from this figure, so a receiver never captures heat the source did not make.
 */
export function throttledWasteW(waste_W, temp_K, model, apply_throttle = true) {
  const waste = Math.max(0, Number.isFinite(waste_W) ? waste_W : 0);
  return apply_throttle ? waste * computeThrottleFactor(temp_K, model) : waste;
}

/** Battery discharge efficiency / capacity retention factor in [min_cold_efficiency, 1] at temp_K. */
export function computeBatteryEfficiency(temp_K, model) {
  if (!model.has_battery) return 1.0;
  const bt = batteryThermalFor(model.battery_chem);
  if (temp_K >= bt.t_min_K) return 1.0;
  return Math.max(bt.min_cold_efficiency, 1.0 - bt.cold_derate_per_K * (bt.t_min_K - temp_K));
}

export function classifyThermalStatus({ temp_K, heater_W, throttle_factor, model }) {
  if (temp_K >= model.t_max_K || throttle_factor <= 0.01) return 'overtemp';
  if (throttle_factor < 0.999) return 'throttled';
  if (temp_K < model.t_min_K) return heater_W > 0.5 ? 'heating' : 'cold_warning';
  if (heater_W > 0.5) return 'heating';
  return 'nominal';
}

/**
 * Evaluate instantaneous heat flows (W) and derivative dQ_net/dT (W/K) at temperature `temp_K`.
 */
export function evaluateHeatBalance(temp_K, model, ambient, {
  waste_in_W = 0,
  prox_in_W = 0,
  heater_enabled = true,
  max_heater_W = Infinity,
  apply_throttle_to_waste = false,
} = {}) {
  const T = Math.max(MIN_TEMP_K, Math.min(MAX_TEMP_K, temp_K));
  const T_amb = ambient.temp_amb_K;
  const T_sky = ambient.temp_sky_K;
  const I_sol = Math.max(0, ambient.solar_irradiance_W_m2 ?? 0);
  const h_conv = Math.max(0, ambient.h_conv_W_m2K ?? 1.0);

  // 1. Solar absorption (hull + radiator sunlit face)
  const radSides = model.radiator_double_sided ? 2 : 1;
  const louver = radiatorLouverFraction(T);
  const aRadEff = model.radiator_area_m2 * radSides * RADIATOR_DEFAULTS.fin_efficiency * RADIATOR_DEFAULTS.view_factor_sky * louver;
  const qSolarHull = model.alpha_solar * model.solar_proj_area_m2 * I_sol;
  const qSolarRad = model.radiator_absorptivity * (model.radiator_area_m2 * 0.35 * louver) * I_sol;
  const solar_in_W = qSolarHull + qSolarRad;

  // 2. Radiative rejection (Stefan-Boltzmann against Mars sky sink)
  const epsA_hull = model.epsilon_ir * model.hull_area_m2;
  const epsA_rad = model.radiator_emissivity * aRadEff;
  const epsA_tot = epsA_hull + epsA_rad;
  const t4Diff = T ** 4 - T_sky ** 4;
  const qRad = STEFAN_BOLTZMANN * epsA_tot * t4Diff;
  const gRad = Math.max(0, 4 * STEFAN_BOLTZMANN * epsA_tot * (T ** 3));

  // 3. Convective exchange with thin Mars CO2 atmosphere
  const uHull = effectiveHullConvectionU(model, h_conv);
  const uA_tot = uHull * model.hull_area_m2 + h_conv * aRadEff;
  const qConv = uA_tot * (T - T_amb);
  const gConv = uA_tot;

  // 4. Internal waste heat (optionally throttled when overheating)
  const throttle = computeThrottleFactor(T, model);
  const effectiveWasteW = Math.max(0, waste_in_W) * (apply_throttle_to_waste ? throttle : 1.0);

  // 5. Proportional survival heater controller (with battery power ceiling)
  let heater_elec_W = 0;
  let gHeater = 0;
  const capW = heater_enabled && model.needs_survival_heating
    ? Math.min(model.heater_max_W, Math.max(0, max_heater_W))
    : 0;
  if (capW > EPS && T < model.heater_setpoint_K) {
    const band = HEATER_DEFAULTS.proportional_band_K;
    const deficit = model.heater_setpoint_K - T;
    if (deficit >= band) {
      heater_elec_W = capW;
    } else {
      heater_elec_W = capW * (deficit / band);
      gHeater = HEATER_DEFAULTS.efficiency * (capW / band);
    }
  }
  const heater_thermal_W = heater_elec_W * HEATER_DEFAULTS.efficiency;

  const proxW = Math.max(0, prox_in_W);
  const rejection_W = qRad + qConv;
  const qNet_W = solar_in_W + effectiveWasteW + proxW + heater_thermal_W - rejection_W;
  // Positive damping slope -d(qNet)/dT for implicit stabilization
  const damping_W_per_K = gRad + gConv + gHeater;

  return {
    qNet_W,
    damping_W_per_K,
    solar_in_W,
    waste_in_W: effectiveWasteW,
    prox_in_W: proxW,
    heater_elec_W,
    heater_thermal_W,
    rejection_W,
    qRad_W: qRad,
    qConv_W: qConv,
    throttle_factor: throttle,
  };
}

// ---------- Unconditionally stable implicit/Crank-Nicolson integrator ----------

/**
 * Advance a lumped-node thermal state over `dt_s` seconds using adaptive substepping
 * and Newton-solved implicit/Crank-Nicolson integration. Strictly stable & oscillation-free
 * for arbitrarily small thermal mass or arbitrarily large `dt_s`.
 */
export function stepThermalNode({
  temp_K,
  model,
  ambient,
  dt_s,
  waste_in_W = 0,
  prox_in_W = 0,
  available_elec_J = Infinity,
  heater_enabled = true,
  apply_throttle_to_waste = false,
}) {
  const C = Math.max(500, model.thermal_mass_J_per_K);
  let T = Math.max(MIN_TEMP_K, Math.min(MAX_TEMP_K, Number.isFinite(temp_K) ? temp_K : ambient.temp_amb_K));

  if (!(dt_s > 0)) {
    const b = evaluateHeatBalance(T, model, ambient, {
      waste_in_W, prox_in_W, heater_enabled, max_heater_W: available_elec_J > 0 ? Infinity : 0, apply_throttle_to_waste,
    });
    const battery_efficiency = computeBatteryEfficiency(T, model);
    return {
      temp_K: T,
      heater_W: b.heater_elec_W,
      heater_elec_J: 0,
      heater_thermal_W: b.heater_thermal_W,
      rejection_W: b.rejection_W,
      solar_in_W: b.solar_in_W,
      waste_in_W: b.waste_in_W,
      prox_in_W: b.prox_in_W,
      throttle_factor: b.throttle_factor,
      battery_efficiency,
      status: classifyThermalStatus({ temp_K: T, heater_W: b.heater_elec_W, throttle_factor: b.throttle_factor, model }),
    };
  }

  // Choose substep count so changes stay smooth even across multi-hour steps
  const nSub = Math.max(1, Math.min(2000, Math.ceil(dt_s / 30)));
  const h = dt_s / nSub;
  let totalHeaterElecJ = 0;
  let lastBal = null;

  for (let s = 0; s < nSub; s++) {
    const remElecJ = Number.isFinite(available_elec_J)
      ? Math.max(0, available_elec_J - totalHeaterElecJ)
      : Infinity;
    const maxHeaterW = Number.isFinite(remElecJ) ? remElecJ / h : Infinity;
    const evalOpts = {
      waste_in_W,
      prox_in_W,
      heater_enabled: heater_enabled && maxHeaterW > EPS,
      max_heater_W: maxHeaterW,
      apply_throttle_to_waste,
    };

    const b0 = evaluateHeatBalance(T, model, ambient, evalOpts);
    // Switch seamlessly from Crank-Nicolson (theta=0.5) to L-stable Backward Euler (theta=1.0)
    // when stiffness ratio h * G / C > 0.5 so stiff nodes never oscillate.
    const stiffness = (h * b0.damping_W_per_K) / C;
    const theta = stiffness > 0.5 ? 1.0 : 0.5;

    // Initial linearized predictor
    let Tnext = T + (h * b0.qNet_W) / (C + theta * h * b0.damping_W_per_K);
    Tnext = Math.max(MIN_TEMP_K, Math.min(MAX_TEMP_K, Tnext));

    // Damped Newton-Raphson refinement on nonlinear T^4 & louver/heater balance
    let b1 = b0;
    for (let it = 0; it < 5; it++) {
      b1 = evaluateHeatBalance(Tnext, model, ambient, evalOpts);
      const qBlend = theta * b1.qNet_W + (1 - theta) * b0.qNet_W;
      const residual = C * (Tnext - T) - h * qBlend;
      if (Math.abs(residual) < 1e-6 * C) break;
      const dRes = C + theta * h * b1.damping_W_per_K;
      const delta = Math.max(-50, Math.min(50, residual / dRes));
      Tnext = Math.max(MIN_TEMP_K, Math.min(MAX_TEMP_K, Tnext - delta));
      if (Math.abs(delta) < 1e-6) break;
    }

    b1 = evaluateHeatBalance(Tnext, model, ambient, evalOpts);
    const stepHeaterW = theta * b1.heater_elec_W + (1 - theta) * b0.heater_elec_W;
    const stepHeaterJ = Number.isFinite(remElecJ)
      ? Math.min(remElecJ, stepHeaterW * h)
      : stepHeaterW * h;
    totalHeaterElecJ += stepHeaterJ;
    T = Tnext;
    lastBal = b1;
  }

  const avgHeaterW = totalHeaterElecJ / dt_s;
  const throttle_factor = computeThrottleFactor(T, model);
  const battery_efficiency = computeBatteryEfficiency(T, model);
  const status = classifyThermalStatus({ temp_K: T, heater_W: avgHeaterW, throttle_factor, model });

  return {
    temp_K: T,
    heater_W: avgHeaterW,
    heater_elec_J: totalHeaterElecJ,
    heater_thermal_W: avgHeaterW * HEATER_DEFAULTS.efficiency,
    rejection_W: lastBal.rejection_W,
    solar_in_W: lastBal.solar_in_W,
    waste_in_W: lastBal.waste_in_W,
    prox_in_W: lastBal.prox_in_W,
    throttle_factor,
    battery_efficiency,
    status,
  };
}

// ---------- Proximity waste-heat sharing ----------

/**
 * Compute proximity waste-heat capture (W) transferred from hot structures (reactors,
 * smelters, fabricators, busy machines) to nearby targets at the same Mars site via
 * either an active `heat_exchanger` loop or passive radiative view factor.
 * Strictly conserves energy: total captured heat never exceeds 80% of any source's waste output.
 * `waste_out_W` must be what the source rejects after any thermal throttle (`throttledWasteW`):
 * sharing from the nominal figure would credit receivers with heat a throttled source never made.
 *
 * @param {Array<{
 *   id: string,
 *   pos: [number, number],
 *   temp_K: number,
 *   waste_out_W: number,
 *   hull_area_m2: number,
 *   has_heat_exchanger?: boolean,
 *   heat_exchanger_effectiveness?: number,
 *   heat_exchanger_range_m?: number,
 * }>} nodes
 * @returns {Map<string, number>} Map of `targetId -> captured_prox_W`. The map's non-enumerable
 *   `emitted` property is a Map of `sourceId -> W` given away: the heat a receiver captures leaves
 *   its source, so a caller that feeds `waste_out_W` from a source's own waste input must take
 *   `emitted` off that input (sum of captured === sum of emitted).
 */
export function computeProximityHeat(nodes) {
  const captured = new Map(), emitted = new Map();
  Object.defineProperty(captured, 'emitted', { value: emitted });
  if (!Array.isArray(nodes) || nodes.length < 2) return captured;
  for (const n of nodes) {
    captured.set(n.id, 0);
    emitted.set(n.id, 0);
  }

  for (let i = 0; i < nodes.length; i++) {
    const src = nodes[i];
    const srcWaste = src.waste_out_W ?? 0;
    if (!(srcWaste >= HEAT_EXCHANGER_DEFAULTS.min_source_waste_W) || !Array.isArray(src.pos)) continue;

    const requests = [];
    let reqSum = 0;

    for (let j = 0; j < nodes.length; j++) {
      if (i === j) continue;
      const dst = nodes[j];
      if (!Array.isArray(dst.pos)) continue;
      const dT = (src.temp_K ?? 300) - (dst.temp_K ?? 250);
      if (dT < HEAT_EXCHANGER_DEFAULTS.min_delta_T_K) continue;

      const dist = Math.hypot(src.pos[0] - dst.pos[0], src.pos[1] - dst.pos[1]);
      const hasHx = Boolean(src.has_heat_exchanger || dst.has_heat_exchanger);
      const maxRange = hasHx
        ? Math.max(
          src.heat_exchanger_range_m ?? HEAT_EXCHANGER_DEFAULTS.max_range_m,
          dst.heat_exchanger_range_m ?? HEAT_EXCHANGER_DEFAULTS.max_range_m,
        )
        : HEAT_EXCHANGER_DEFAULTS.passive_range_m;
      if (dist > maxRange) continue;

      const dEff = Math.max(0.5, dist);
      // Passive radiative view factor from hot source to target hull
      const targetArea = Math.max(0.5, dst.hull_area_m2 ?? 2.0);
      const passiveRangeTaper = Math.max(0, 1 - dist / (HEAT_EXCHANGER_DEFAULTS.passive_range_m + 2));
      const fPassive = Math.min(0.20, targetArea / (4 * Math.PI * dEff * dEff)) * passiveRangeTaper;

      // Active heat_exchanger fluid-loop / thermal-bus coupling
      let fHx = 0;
      if (hasHx) {
        const eff = Math.max(
          src.has_heat_exchanger ? (src.heat_exchanger_effectiveness ?? HEAT_EXCHANGER_DEFAULTS.effectiveness) : 0,
          dst.has_heat_exchanger ? (dst.heat_exchanger_effectiveness ?? HEAT_EXCHANGER_DEFAULTS.effectiveness) : 0,
        );
        const hxTaper = Math.max(0, 1 - dist / (maxRange + 1));
        fHx = eff * Math.exp(-dist / HEAT_EXCHANGER_DEFAULTS.char_decay_m) * hxTaper;
      }

      const fCapture = Math.max(fPassive, fHx);
      if (fCapture > 1e-5) {
        const q = srcWaste * fCapture;
        requests.push({ id: dst.id, q });
        reqSum += q;
      }
    }

    if (reqSum > EPS) {
      const cap = srcWaste * HEAT_EXCHANGER_DEFAULTS.max_source_capture_frac;
      const scale = reqSum > cap ? cap / reqSum : 1.0;
      let given = 0;
      for (const req of requests) {
        captured.set(req.id, (captured.get(req.id) ?? 0) + req.q * scale);
        given += req.q * scale;
      }
      emitted.set(src.id, (emitted.get(src.id) ?? 0) + given);
    }
  }

  return captured;
}

// ---------- Steady-state design-time analysis & V3 pipeline stage ----------

/** Solve steady-state equilibrium temperature (K) where Q_net(T) = 0 (without active heaters). */
export function solveSteadyStateTemp(model, ambient, waste_in_W = 0, prox_in_W = 0) {
  let lo = MIN_TEMP_K;
  let hi = MAX_TEMP_K;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi);
    const { qNet_W } = evaluateHeatBalance(mid, model, ambient, {
      waste_in_W,
      prox_in_W,
      heater_enabled: false,
      apply_throttle_to_waste: false,
    });
    if (qNet_W > 0) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Steady-state electrical survival heater power (W) required to hold `targetTempK` in `ambient`. */
export function requiredHeaterPowerW(model, ambient, targetTempK = model.t_min_K, idleWasteW = 0) {
  const { qNet_W } = evaluateHeatBalance(targetTempK, model, ambient, {
    waste_in_W: idleWasteW,
    heater_enabled: false,
  });
  if (qNet_W >= 0) return 0;
  return (-qNet_W) / HEATER_DEFAULTS.efficiency;
}

/**
 * Design-time thermal summary for `stats.v3.thermal`.
 */
export function analyzeThermal(design, stats = null, options = {}) {
  const model = extractThermalModel(design, stats, options);

  // Maximum heat rejection at t_max_K under Jezero midday ambient
  const atMax = evaluateHeatBalance(model.t_max_K, model, DESIGN_AMBIENT.jezero_day, {
    waste_in_W: 0,
    heater_enabled: false,
  });
  const rejection_W_at_max = Math.max(0, atMax.rejection_W - atMax.solar_in_W);

  // Night survival heating needed (without counting active drive/process heat, only quiescent standby)
  const targetSurvivalK = model.has_battery
    ? BATTERY_THERMAL.t_min_K
    : (model.has_electronics ? ELECTRONICS_THERMAL.t_min_K : model.t_min_K);
  const night_heater_W_jezero = model.needs_survival_heating
    ? requiredHeaterPowerW(model, DESIGN_AMBIENT.jezero_night, targetSurvivalK, 0)
    : 0;
  const night_heater_W_korolev = model.needs_survival_heating
    ? requiredHeaterPowerW(model, DESIGN_AMBIENT.korolev_night, targetSurvivalK, 0)
    : 0;

  // Peak steady-state temperature at nominal continuous internal waste heat under Jezero midday sun
  const max_steady_K = solveSteadyStateTemp(model, DESIGN_AMBIENT.jezero_day, model.nominal_waste_W, 0);
  const throttle_at_max_steady = computeThrottleFactor(max_steady_K, model);

  const warnings = [];
  if (max_steady_K >= model.t_max_K) {
    warnings.push(
      `overheating at nominal load (${max_steady_K.toFixed(1)} K >= ${model.t_max_K} K max); add or enlarge radiator components`,
    );
  } else if (max_steady_K > model.t_throttle_K) {
    warnings.push(
      `thermal throttling at nominal load (${max_steady_K.toFixed(1)} K > ${model.t_throttle_K} K throttle onset; ${(throttle_at_max_steady * 100).toFixed(0)}% output)`,
    );
  }
  if (model.needs_survival_heating) {
    if (!model.insulated && night_heater_W_korolev > 250) {
      warnings.push(
        `uninsulated cold-sensitive payload needs ${night_heater_W_korolev.toFixed(0)} W night heat in Korolev (${night_heater_W_jezero.toFixed(0)} W in Jezero); add insulation`,
      );
    }
    if (isAdf1(design) && model.heater_max_W < night_heater_W_jezero) {
      warnings.push(
        `installed survival heaters (${model.heater_max_W.toFixed(0)} W) below Jezero night requirement (${night_heater_W_jezero.toFixed(0)} W)`,
      );
    } else if (isAdf1(design) && model.heater_max_W < night_heater_W_korolev) {
      warnings.push(
        `installed survival heaters (${model.heater_max_W.toFixed(0)} W) below Korolev polar night requirement (${night_heater_W_korolev.toFixed(0)} W)`,
      );
    }
  }

  return {
    radiator_area_m2: model.radiator_area_m2,
    rejection_W_at_max,
    night_heater_W: night_heater_W_jezero,
    night_heater_W_jezero,
    night_heater_W_korolev,
    max_steady_K,
    insulated: model.insulated,
    insulation_coverage: model.insulation_coverage,
    thermal_mass_J_per_K: model.thermal_mass_J_per_K,
    hull_area_m2: model.hull_area_m2,
    heater_max_W: model.heater_max_W,
    has_heat_exchanger: model.has_heat_exchanger,
    t_min_K: model.t_min_K,
    t_throttle_K: model.t_throttle_K,
    t_max_K: model.t_max_K,
    nominal_waste_W: model.nominal_waste_W,
    throttle_at_max_steady,
    warnings,
  };
}

/**
 * Non-blocking advisory warning when a reactor design's net radiator/hull heat
 * rejection at its throttle threshold (`t_throttle_K`) under Jezero midday ambient
 * is below its rated reactor waste-heat load. Returns `null` when adequate or when
 * the design has no reactor.
 */
export function reactorThermalWarning(design, stats = null) {
  const reactorW = stats?.perf?.reactor_W ?? 0;
  if (!(reactorW > 0)) return null;
  const model = extractThermalModel(design, stats);
  const ratedWasteW = reactorGeometry({ power_w: reactorW }).waste_heat_W;
  const atThrottle = evaluateHeatBalance(model.t_throttle_K, model, DESIGN_AMBIENT.jezero_day, {
    waste_in_W: 0,
    heater_enabled: false,
  });
  const rejectionAtThrottleW = Math.max(0, atThrottle.rejection_W - atThrottle.solar_in_W);
  if (rejectionAtThrottleW >= ratedWasteW) return null;
  return (
    `reactor radiator rejection at throttle threshold (${Math.round(model.t_throttle_K)} K) ` +
    `is ${Math.round(rejectionAtThrottleW)} W, below rated waste-heat load (${Math.round(ratedWasteW)} W): ` +
    `expect thermal throttling at full output; raise the hull thermal limit or add radiators`
  );
}

/** V3 pipeline stage handler for `'thermal'`. */
export function thermalPipelineStage(resolved, stats, options = {}) {
  const slot = analyzeThermal(resolved, stats, options);
  return {
    slot,
    warnings: slot.warnings,
  };
}

export function registerThermalStage() {
  registerV3Stage('thermal', thermalPipelineStage);
}

// Auto-register when imported
registerThermalStage();
