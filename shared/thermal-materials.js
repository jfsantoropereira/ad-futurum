// Mars thermal properties for every material in `shared/materials.js`.
// Owned by Orchestrator 3 (Structural & Mars Thermodynamics).
// Kept separate from `shared/materials.js` so thermal tuning never touches mass/cost/yield tables.
//
// Fields:
// - k_W_mK: thermal conductivity (W/(m·K))
// - cp_J_kgK: specific heat capacity (J/(kg·K))
// - alpha_solar: solar absorptivity (0..1)
// - epsilon_ir: thermal IR emissivity (0..1)
// - t_min_K: minimum safe operating temperature (K)
// - t_max_K: maximum continuous operating temperature (K)

import { MATERIALS } from './materials.js';

export const THERMAL_MATERIALS = Object.freeze({
  steel:         { k_W_mK: 50,    cp_J_kgK: 490,  alpha_solar: 0.65, epsilon_ir: 0.25, t_min_K: 120, t_max_K: 750 },
  stainless:     { k_W_mK: 16,    cp_J_kgK: 500,  alpha_solar: 0.45, epsilon_ir: 0.20, t_min_K: 90,  t_max_K: 900 },
  aluminum:      { k_W_mK: 167,   cp_J_kgK: 896,  alpha_solar: 0.25, epsilon_ir: 0.12, t_min_K: 90,  t_max_K: 450 },
  titanium:      { k_W_mK: 7.2,   cp_J_kgK: 526,  alpha_solar: 0.55, epsilon_ir: 0.30, t_min_K: 90,  t_max_K: 800 },
  copper:        { k_W_mK: 390,   cp_J_kgK: 385,  alpha_solar: 0.35, epsilon_ir: 0.10, t_min_K: 90,  t_max_K: 550 },
  cfrp:          { k_W_mK: 12,    cp_J_kgK: 1000, alpha_solar: 0.88, epsilon_ir: 0.82, t_min_K: 120, t_max_K: 430 },
  gfrp:          { k_W_mK: 0.4,   cp_J_kgK: 1100, alpha_solar: 0.50, epsilon_ir: 0.85, t_min_K: 120, t_max_K: 420 },
  hdpe:          { k_W_mK: 0.45,  cp_J_kgK: 1900, alpha_solar: 0.40, epsilon_ir: 0.90, t_min_K: 170, t_max_K: 355 },
  polycarbonate: { k_W_mK: 0.20,  cp_J_kgK: 1200, alpha_solar: 0.30, epsilon_ir: 0.88, t_min_K: 170, t_max_K: 395 },
  rubber:        { k_W_mK: 0.16,  cp_J_kgK: 1800, alpha_solar: 0.92, epsilon_ir: 0.94, t_min_K: 190, t_max_K: 375 },
  glass:         { k_W_mK: 1.0,   cp_J_kgK: 840,  alpha_solar: 0.15, epsilon_ir: 0.90, t_min_K: 120, t_max_K: 600 },
  concrete:      { k_W_mK: 1.4,   cp_J_kgK: 880,  alpha_solar: 0.65, epsilon_ir: 0.90, t_min_K: 120, t_max_K: 650 },
  insulation:    { k_W_mK: 0.015, cp_J_kgK: 1000, alpha_solar: 0.14, epsilon_ir: 0.04, t_min_K: 70,  t_max_K: 450 },
  fabric:        { k_W_mK: 0.08,  cp_J_kgK: 1300, alpha_solar: 0.32, epsilon_ir: 0.82, t_min_K: 140, t_max_K: 400 },
  electronics:   { k_W_mK: 20,    cp_J_kgK: 750,  alpha_solar: 0.70, epsilon_ir: 0.80, t_min_K: 233, t_max_K: 358 },
  regolith:      { k_W_mK: 0.6,   cp_J_kgK: 800,  alpha_solar: 0.78, epsilon_ir: 0.94, t_min_K: 100, t_max_K: 1100 },
  basalt_fiber:  { k_W_mK: 0.9,   cp_J_kgK: 840,  alpha_solar: 0.75, epsilon_ir: 0.88, t_min_K: 100, t_max_K: 900 },
});

export function thermalPropsFor(materialKey) {
  if (!(materialKey in MATERIALS)) return null;
  return THERMAL_MATERIALS[materialKey] ?? THERMAL_MATERIALS.steel;
}
