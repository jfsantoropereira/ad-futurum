// Mars thermal properties for every material in `shared/materials.js`, plus
// component-level thermal specifications for batteries, electronics, motors,
// ISRU/industrial equipment, radiators, heaters, heat exchangers, and MLI insulation.
// Owned by Orchestrator 3 (Structural & Mars Thermodynamics).
// Kept separate from `shared/materials.js` so thermal tuning never touches mass/cost/yield tables.
//
// Material fields:
// - k_W_mK: thermal conductivity (W/(m·K))
// - cp_J_kgK: specific heat capacity (J/(kg·K))
// - alpha_solar: solar absorptivity (0..1)
// - epsilon_ir: thermal IR emissivity (0..1)
// - t_min_K: minimum safe continuous operating temperature (K)
// - t_max_K: maximum continuous operating temperature (K)

import { MATERIALS, ISRU_APPARATUS } from './materials.js';

export const STEFAN_BOLTZMANN = 5.670374419e-8; // W/(m^2·K^4)

export const THERMAL_MATERIALS = Object.freeze({
  steel:         Object.freeze({ k_W_mK: 50,    cp_J_kgK: 490,  alpha_solar: 0.65, epsilon_ir: 0.25, t_min_K: 120, t_max_K: 750 }),
  stainless:     Object.freeze({ k_W_mK: 16,    cp_J_kgK: 500,  alpha_solar: 0.45, epsilon_ir: 0.20, t_min_K: 90,  t_max_K: 900 }),
  aluminum:      Object.freeze({ k_W_mK: 167,   cp_J_kgK: 896,  alpha_solar: 0.25, epsilon_ir: 0.12, t_min_K: 90,  t_max_K: 450 }),
  titanium:      Object.freeze({ k_W_mK: 7.2,   cp_J_kgK: 526,  alpha_solar: 0.55, epsilon_ir: 0.30, t_min_K: 90,  t_max_K: 800 }),
  copper:        Object.freeze({ k_W_mK: 390,   cp_J_kgK: 385,  alpha_solar: 0.35, epsilon_ir: 0.10, t_min_K: 90,  t_max_K: 550 }),
  cfrp:          Object.freeze({ k_W_mK: 12,    cp_J_kgK: 1000, alpha_solar: 0.88, epsilon_ir: 0.82, t_min_K: 120, t_max_K: 430 }),
  gfrp:          Object.freeze({ k_W_mK: 0.4,   cp_J_kgK: 1100, alpha_solar: 0.50, epsilon_ir: 0.85, t_min_K: 120, t_max_K: 420 }),
  hdpe:          Object.freeze({ k_W_mK: 0.45,  cp_J_kgK: 1900, alpha_solar: 0.40, epsilon_ir: 0.90, t_min_K: 170, t_max_K: 355 }),
  polycarbonate: Object.freeze({ k_W_mK: 0.20,  cp_J_kgK: 1200, alpha_solar: 0.30, epsilon_ir: 0.88, t_min_K: 170, t_max_K: 395 }),
  rubber:        Object.freeze({ k_W_mK: 0.16,  cp_J_kgK: 1800, alpha_solar: 0.92, epsilon_ir: 0.94, t_min_K: 190, t_max_K: 375 }),
  glass:         Object.freeze({ k_W_mK: 1.0,   cp_J_kgK: 840,  alpha_solar: 0.15, epsilon_ir: 0.90, t_min_K: 120, t_max_K: 600 }),
  concrete:      Object.freeze({ k_W_mK: 1.4,   cp_J_kgK: 880,  alpha_solar: 0.65, epsilon_ir: 0.90, t_min_K: 120, t_max_K: 650 }),
  insulation:    Object.freeze({ k_W_mK: 0.015, cp_J_kgK: 1000, alpha_solar: 0.14, epsilon_ir: 0.04, t_min_K: 70,  t_max_K: 450 }),
  fabric:        Object.freeze({ k_W_mK: 0.08,  cp_J_kgK: 1300, alpha_solar: 0.32, epsilon_ir: 0.82, t_min_K: 140, t_max_K: 400 }),
  electronics:   Object.freeze({ k_W_mK: 20,    cp_J_kgK: 750,  alpha_solar: 0.70, epsilon_ir: 0.80, t_min_K: 233, t_max_K: 358 }),
  regolith:      Object.freeze({ k_W_mK: 0.6,   cp_J_kgK: 800,  alpha_solar: 0.78, epsilon_ir: 0.94, t_min_K: 100, t_max_K: 1100 }),
  basalt_fiber:  Object.freeze({ k_W_mK: 0.9,   cp_J_kgK: 840,  alpha_solar: 0.75, epsilon_ir: 0.88, t_min_K: 100, t_max_K: 900 }),
});

// Li-ion pack thermal specifications: below 253 K (-20 C) active survival heating is
// required or cells suffer rapid internal-resistance efficiency / capacity derating.
export const BATTERY_THERMAL = Object.freeze({
  t_min_K: 253,
  t_optimal_min_K: 273,
  t_optimal_max_K: 313,
  t_throttle_K: 323,
  t_max_K: 338,
  heater_on_K: 253,
  heater_setpoint_K: 258,
  heater_off_K: 263,
  cp_J_kgK: 950,
  k_W_mK: 2.5,
  cold_derate_per_K: 0.015,
  min_cold_efficiency: 0.25,
  nmc: Object.freeze({
    cp_J_kgK: 950,
    k_W_mK: 2.5,
    alpha_solar: 0.55,
    epsilon_ir: 0.85,
    t_min_K: 253,
    t_optimal_min_K: 273,
    t_optimal_max_K: 313,
    t_throttle_K: 323,
    t_max_K: 338,
    heater_on_K: 253,
    heater_setpoint_K: 258,
    heater_off_K: 263,
    cold_derate_per_K: 0.015,
    min_cold_efficiency: 0.25,
  }),
  lfp: Object.freeze({
    cp_J_kgK: 1000,
    k_W_mK: 2.8,
    alpha_solar: 0.55,
    epsilon_ir: 0.85,
    t_min_K: 253,
    t_optimal_min_K: 268,
    t_optimal_max_K: 318,
    t_throttle_K: 328,
    t_max_K: 343,
    heater_on_K: 253,
    heater_setpoint_K: 258,
    heater_off_K: 263,
    cold_derate_per_K: 0.012,
    min_cold_efficiency: 0.30,
  }),
});

// Flight-grade avionics & compute thermal envelope: [233 K (-40 C), 358 K (+85 C)].
export const ELECTRONICS_THERMAL = Object.freeze({
  cp_J_kgK: 750,
  k_W_mK: 20,
  alpha_solar: 0.70,
  epsilon_ir: 0.80,
  t_min_K: 233,
  t_throttle_K: 343,
  t_max_K: 358,
  heater_on_K: 238,
  heater_setpoint_K: 243,
  idle_waste_fraction: 1.0,
});

// Electric actuator / traction motor windings & permanent magnets.
export const MOTOR_THERMAL = Object.freeze({
  cp_J_kgK: 480,
  k_W_mK: 45,
  alpha_solar: 0.65,
  epsilon_ir: 0.50,
  t_min_K: 190,
  t_throttle_K: 373,
  t_max_K: 413,
});

// Industrial ISRU, fabricator, and fission reactor thermal specs.
// `waste_fraction` is thermal waste heat generated per Watt of rated electrical input
// (for `reactor`, 25% conversion -> 3.0 W thermal rejected per 1.0 W electrical output).
export const ISRU_THERMAL = Object.freeze({
  co2_capture: Object.freeze({
    cp_J_kgK: 650, waste_fraction: 0.35, t_min_K: 200, t_throttle_K: 370, t_max_K: 420, operating_K: 320,
  }),
  water_extractor: Object.freeze({
    cp_J_kgK: 700, waste_fraction: 0.45, t_min_K: 200, t_throttle_K: 390, t_max_K: 440, operating_K: 350,
  }),
  electrolyzer: Object.freeze({
    cp_J_kgK: 720, waste_fraction: 0.35, t_min_K: 220, t_throttle_K: 380, t_max_K: 430, operating_K: 345,
  }),
  sabatier_reactor: Object.freeze({
    cp_J_kgK: 600, waste_fraction: 0.55, t_min_K: 200, t_throttle_K: 440, t_max_K: 520, operating_K: 410,
  }),
  smelter: Object.freeze({
    cp_J_kgK: 620, waste_fraction: 0.65, t_min_K: 180, t_throttle_K: 480, t_max_K: 560, operating_K: 450,
  }),
  fabricator: Object.freeze({
    cp_J_kgK: 600, waste_fraction: 0.55, t_min_K: 190, t_throttle_K: 430, t_max_K: 500, operating_K: 390,
  }),
  reactor: Object.freeze({
    cp_J_kgK: 550, waste_fraction: 3.0, t_min_K: 150, t_throttle_K: 520, t_max_K: 620, operating_K: 450,
  }),
});

// Two-sided white-coated space/Mars heat-rejection radiator defaults.
export const RADIATOR_DEFAULTS = Object.freeze({
  emissivity: 0.90,
  absorptivity: 0.18,
  double_sided: true,
  view_factor_sky: 0.85,
  fin_efficiency: 0.85,
  min_area_m2: 0.01,
  max_temp_K: 550,
  areal_mass_kg_per_m2: 6.0,
  cp_J_kgK: 896,
  louver_closed_K: 285,
  louver_open_K: 310,
  louver_min_frac: 0.05,
});

// Resistive survival heater defaults.
export const HEATER_DEFAULTS = Object.freeze({
  efficiency: 0.98,
  default_power_w: 150,
  min_power_w: 5,
  max_power_w: 50000,
  battery_on_K: 253,
  battery_setpoint_K: 258,
  electronics_on_K: 238,
  electronics_setpoint_K: 243,
  proportional_band_K: 8,
});

// Proximity waste-heat coupling (active heat-exchanger fluid loop / radiative view factor).
export const HEAT_EXCHANGER_DEFAULTS = Object.freeze({
  effectiveness: 0.65,
  max_range_m: 12.0,
  passive_range_m: 10.0,
  char_decay_m: 5.0,
  max_source_capture_frac: 0.80,
  min_source_waste_W: 50,
  min_delta_T_K: 10,
});

// Multi-layer insulation (MLI) blanket / aerogel thermal wrap defaults.
export const INSULATION_DEFAULTS = Object.freeze({
  mli_effective_emissivity: 0.04,
  mli_k_W_mK: 0.015,
  default_thickness_m: 0.02,
  min_coverage_threshold: 0.10,
});

export function thermalPropsFor(materialKey) {
  if (!(materialKey in MATERIALS)) return null;
  return THERMAL_MATERIALS[materialKey] ?? THERMAL_MATERIALS.steel;
}

export function batteryThermalFor(chem = 'nmc') {
  return BATTERY_THERMAL[chem] ?? BATTERY_THERMAL.nmc;
}

export function isruThermalFor(type) {
  return ISRU_THERMAL[type] ?? null;
}

/** Validate that every material in `MATERIALS` and every ISRU apparatus has complete, physical thermal specs. */
export function validateThermalMaterials() {
  const errors = [];
  for (const mat of Object.keys(MATERIALS)) {
    const t = THERMAL_MATERIALS[mat];
    if (!t) {
      errors.push(`missing THERMAL_MATERIALS entry for "${mat}"`);
      continue;
    }
    if (!(Number.isFinite(t.k_W_mK) && t.k_W_mK > 0)) errors.push(`${mat}.k_W_mK must be > 0`);
    if (!(Number.isFinite(t.cp_J_kgK) && t.cp_J_kgK > 0)) errors.push(`${mat}.cp_J_kgK must be > 0`);
    if (!(Number.isFinite(t.alpha_solar) && t.alpha_solar > 0 && t.alpha_solar <= 1)) errors.push(`${mat}.alpha_solar must be in (0, 1]`);
    if (!(Number.isFinite(t.epsilon_ir) && t.epsilon_ir > 0 && t.epsilon_ir <= 1)) errors.push(`${mat}.epsilon_ir must be in (0, 1]`);
    if (!(Number.isFinite(t.t_min_K) && t.t_min_K > 0)) errors.push(`${mat}.t_min_K must be > 0`);
    if (!(Number.isFinite(t.t_max_K) && t.t_max_K > t.t_min_K)) errors.push(`${mat}.t_max_K must exceed t_min_K`);
  }
  for (const app of Object.keys(ISRU_APPARATUS)) {
    const t = ISRU_THERMAL[app];
    if (!t) errors.push(`missing ISRU_THERMAL entry for "${app}"`);
    else if (!(t.t_max_K > t.t_throttle_K && t.t_throttle_K > t.t_min_K)) {
      errors.push(`ISRU_THERMAL.${app}: invalid temp ordering`);
    }
  }
  return { ok: errors.length === 0, errors };
}

