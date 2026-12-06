// ISRU and refining recipes. One batch is defined per kg of the first input
// (or of captured atmosphere). Every recipe conserves mass: inputs plus
// atmosphere equal outputs plus what is vented. Energy is electrical, MJ per
// batch, and always above the thermodynamic floor in min_MJ_per_batch (reaction
// enthalpy, or sensible plus latent heat, with no losses).
//
// Embodied energy is tracked in integer millijoules so that a chain of
// batches adds up exactly: the energy of the inputs plus the electricity used
// goes into the useful (non-inert) outputs by mass. Vented gas and tailings carry none.

import { ISRU_APPARATUS } from './materials.js';
import { RESOURCES } from './resources.js';

// IUPAC standard atomic weights, g/mol: C 12.0107, H 1.00794, O 15.9994.
export const MOLAR_MASS = {
  co2: 44.0095, co: 28.0101, o2: 31.9988, h2: 2.01588, h2o: 18.01528, ch4: 16.04246, c2h4: 28.05316,
};
const M = MOLAR_MASS;

export const APPARATUS_TYPES = Object.keys(ISRU_APPARATUS);

const recipe = (r) => Object.freeze({ inputs: {}, atmosphere_kg: 0, vented: {}, ...r });

export const REFINING_RECIPES = Object.freeze({
  co2_capture: recipe({
    name: 'Capture CO2 from the atmosphere', apparatus: 'co2_capture',
    atmosphere_kg: 1.0, outputs: { co2: 1.0 }, primary: 'co2',
    // Compress 1 kg from 0.6 kPa to the triple point (518 kPa) at 210 K: RT ln(p2/p1).
    energy_MJ_per_batch: 2.8, min_MJ_per_batch: 0.27,
  }),
  moxie_o2: recipe({
    name: 'Solid-oxide CO2 electrolysis (2 CO2 -> 2 CO + O2)', apparatus: 'electrolyzer',
    inputs: { co2: 1.0 }, outputs: { oxygen: M.o2 / (2 * M.co2) }, vented: { co: (2 * M.co) / (2 * M.co2) }, primary: 'oxygen',
    // 30 MJ per kg O2. Floor: dH = 283.0 kJ per mol CO2.
    energy_MJ_per_batch: 30.0 * (M.o2 / (2 * M.co2)), min_MJ_per_batch: 283.0 / M.co2,
  }),
  extract_water_ice: recipe({
    name: 'Melt water from ice', apparatus: 'water_extractor',
    inputs: { water_ice: 1.0 }, outputs: { water: 0.94, tailings: 0.06 }, primary: 'water',
    // Warm ice from 210 K to 273 K (2.0 kJ/kg K) and melt it (334 kJ/kg).
    energy_MJ_per_batch: 0.94, min_MJ_per_batch: 0.46,
  }),
  extract_water_clay: recipe({
    name: 'Bake water out of clay', apparatus: 'water_extractor',
    inputs: { clay_phyllosilicate: 1.0 }, outputs: { water: 0.08, tailings: 0.92 }, primary: 'water',
    // Heat 1 kg to 700 K (0.8 kJ/kg K) and boil off 0.08 kg of water (2.26 MJ/kg).
    energy_MJ_per_batch: 1.6, min_MJ_per_batch: 0.57,
  }),
  extract_water_silica: recipe({
    name: 'Bake water out of hydrated silica', apparatus: 'water_extractor',
    inputs: { hydrated_silica: 1.0 }, outputs: { water: 0.06, tailings: 0.94 }, primary: 'water',
    energy_MJ_per_batch: 1.32, min_MJ_per_batch: 0.45,
  }),
  calcine_carbonate: recipe({
    name: 'Calcine carbonate (CaCO3 -> CaO + CO2)', apparatus: 'smelter',
    inputs: { carbonate: 1.0 }, outputs: { co2: 0.44, tailings: 0.56 }, primary: 'co2',
    // dH = 178.3 kJ per mol CO2 released.
    energy_MJ_per_batch: 2.2, min_MJ_per_batch: 0.44 / M.co2 * 178.3,
  }),
  electrolyze_water: recipe({
    name: 'Electrolyse water (2 H2O -> 2 H2 + O2)', apparatus: 'electrolyzer',
    inputs: { water: 1.0 }, outputs: { hydrogen: (2 * M.h2) / (2 * M.h2o), oxygen: M.o2 / (2 * M.h2o) }, primary: 'hydrogen',
    // 20 MJ per kg H2O, about 179 MJ per kg H2. Floor: dH = 285.83 kJ per mol H2O.
    energy_MJ_per_batch: 20.0, min_MJ_per_batch: 285.83 / M.h2o,
  }),
  sabatier: recipe({
    name: 'Sabatier (CO2 + 4 H2 -> CH4 + 2 H2O)', apparatus: 'sabatier_reactor',
    inputs: { co2: 1.0, hydrogen: (4 * M.h2) / M.co2 }, outputs: { methane: M.ch4 / M.co2, water: (2 * M.h2o) / M.co2 }, primary: 'methane',
    // Exothermic (dH = -165 kJ/mol): the 3.5 MJ per kg CH4 runs compressors and heaters.
    energy_MJ_per_batch: 3.5 * (M.ch4 / M.co2), min_MJ_per_batch: 0,
  }),
  smelt_iron_ore: recipe({
    name: 'Reduce iron oxide ore', apparatus: 'smelter',
    inputs: { iron_oxide: 1.0 }, outputs: { iron_steel: 0.56, oxygen: 0.24, tailings: 0.20 }, primary: 'iron_steel',
    // 30 MJ per kg Fe. Floor: Fe2O3 -> 2 Fe + 1.5 O2, dH = 824.2 kJ per mol Fe2O3.
    energy_MJ_per_batch: 16.8, min_MJ_per_batch: 0.56 / 0.055845 / 2 * 0.8242,
  }),
  smelt_basalt_iron: recipe({
    name: 'Reduce iron from basalt', apparatus: 'smelter',
    inputs: { regolith_basalt: 1.0 }, outputs: { iron_steel: 0.14, oxygen: 0.04, tailings: 0.82 }, primary: 'iron_steel',
    // 40 MJ per kg Fe. Floor: FeO -> Fe + 0.5 O2, dH = 272 kJ per mol.
    energy_MJ_per_batch: 5.6, min_MJ_per_batch: 0.14 / 0.055845 * 0.272,
  }),
  mre_aluminum_silicon: recipe({
    name: 'Molten regolith electrolysis of clay', apparatus: 'smelter',
    inputs: { clay_phyllosilicate: 1.0 }, outputs: { aluminum: 0.08, silicon: 0.14, oxygen: 0.23, tailings: 0.55 }, primary: 'silicon',
    // 65 MJ per kg Al+Si. Floor: Al2O3 1675.7 kJ per 2 mol Al, SiO2 910.7 kJ per mol Si.
    energy_MJ_per_batch: 14.3, min_MJ_per_batch: 0.08 / 0.0269815 / 2 * 1.6757 + 0.14 / 0.0280855 * 0.9107,
  }),
  mre_basalt_al_si: recipe({
    name: 'Molten regolith electrolysis of basalt', apparatus: 'smelter',
    inputs: { regolith_basalt: 1.0 }, outputs: { aluminum: 0.05, silicon: 0.10, oxygen: 0.16, tailings: 0.69 }, primary: 'silicon',
    // 70 MJ per kg Al+Si.
    energy_MJ_per_batch: 10.5, min_MJ_per_batch: 0.05 / 0.0269815 / 2 * 1.6757 + 0.10 / 0.0280855 * 0.9107,
  }),
  refine_glass_silica: recipe({
    name: 'Melt glass from silica', apparatus: 'smelter',
    inputs: { hydrated_silica: 1.0 }, outputs: { glass: 0.85, water: 0.05, tailings: 0.10 }, primary: 'glass',
    // 10 MJ per kg glass. Floor: heat 1 kg to 1700 K (1.0 kJ/kg K) and boil the water.
    energy_MJ_per_batch: 8.5, min_MJ_per_batch: 1.6,
  }),
  refine_basalt_fiber: recipe({
    name: 'Melt and draw basalt fiber', apparatus: 'smelter',
    inputs: { regolith_basalt: 1.0 }, outputs: { basalt_fiber: 0.80, tailings: 0.20 }, primary: 'basalt_fiber',
    // 12 MJ per kg fiber. Floor: heat 1 kg to 1720 K (0.9 kJ/kg K) and melt it (0.4 MJ/kg).
    energy_MJ_per_batch: 9.6, min_MJ_per_batch: 1.76,
  }),
  sinter_regolith: recipe({
    name: 'Sinter regolith', apparatus: 'smelter',
    inputs: { regolith_basalt: 1.0 }, outputs: { sintered_regolith: 0.95, tailings: 0.05 }, primary: 'sintered_regolith',
    // 3 MJ per kg. Floor: heat 1 kg to 1400 K (0.9 kJ/kg K).
    energy_MJ_per_batch: 2.85, min_MJ_per_batch: 1.07,
  }),
  sinter_tailings: recipe({
    name: 'Sinter tailings', apparatus: 'smelter',
    inputs: { tailings: 1.0 }, outputs: { sintered_regolith: 0.95 }, vented: { dust: 0.05 }, primary: 'sintered_regolith',
    // 3.2 MJ per kg; fines blow off the kiln.
    energy_MJ_per_batch: 3.04, min_MJ_per_batch: 1.07,
  }),
  synthesize_polymer: recipe({
    name: 'Make polyethylene (CH4 + CO2 + 2 H2 -> C2H4 + 2 H2O)', apparatus: 'sabatier_reactor',
    inputs: { methane: 1.0, co2: M.co2 / M.ch4, hydrogen: (2 * M.h2) / M.ch4 },
    outputs: { polymer_hdpe: M.c2h4 / M.ch4, water: (2 * M.h2o) / M.ch4 }, primary: 'polymer_hdpe',
    // 45 MJ per kg HDPE. Floor: dH = +37.2 kJ per mol with water as vapour.
    energy_MJ_per_batch: 45.0 * (M.c2h4 / M.ch4), min_MJ_per_batch: 37.2 / M.ch4,
  }),
});

const sum = (map) => Object.values(map ?? {}).reduce((a, b) => a + b, 0);
const scale = (map, n) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v * n]));

export function recipesProducing(resourceKey) {
  return Object.keys(REFINING_RECIPES).filter((id) => (REFINING_RECIPES[id].outputs[resourceKey] ?? 0) > 0);
}

export function apparatusRecipes(apparatusType) {
  return Object.keys(REFINING_RECIPES).filter((id) => REFINING_RECIPES[id].apparatus === apparatusType);
}

/** Mass in (inputs and atmosphere) against mass out (outputs and vented), per batch. */
export function validateMassConservation(r) {
  const in_kg = sum(r.inputs) + (r.atmosphere_kg ?? 0), out_kg = sum(r.outputs) + sum(r.vented);
  const error_kg = in_kg - out_kg;
  return { ok: Math.abs(error_kg) < 1e-12, in_kg, out_kg, error_kg };
}

export function recipeSummary(recipeId) {
  const r = REFINING_RECIPES[recipeId];
  if (!r) return null;
  const primary_kg = r.outputs[r.primary];
  return {
    id: recipeId, name: r.name, apparatus: r.apparatus,
    inputs: { ...r.inputs }, atmosphere_kg: r.atmosphere_kg, outputs: { ...r.outputs }, vented: { ...r.vented },
    primary: r.primary, energy_MJ_per_batch: r.energy_MJ_per_batch,
    MJ_per_kg_primary: r.energy_MJ_per_batch / primary_kg,
    mass_balanced: validateMassConservation(r).ok,
  };
}

const isInert = (key) => RESOURCES[key]?.inert === true;

/**
 * Run `batches` of a recipe. `inputEmbodied_mJ` gives the embodied energy (integer
 * mJ) of the inputs consumed, by input key. The total plus the electricity is
 * spread over the useful outputs by mass, the integer remainder to the primary
 * output, so sum(output_embodied_mJ) === sum(inputEmbodied_mJ) + energy_mJ.
 */
export function computeRefiningBatch(recipeId, batches, inputEmbodied_mJ = {}) {
  const r = REFINING_RECIPES[recipeId];
  if (!r) throw new RangeError(`unknown recipe ${String(recipeId).slice(0, 40)}. Use one of: ${Object.keys(REFINING_RECIPES).join(', ')}`);
  if (!(Number.isFinite(batches) && batches > 0)) throw new RangeError('batches must be a positive number');
  let embodied_in = 0;
  for (const [k, mJ] of Object.entries(inputEmbodied_mJ ?? {})) {
    if (!Object.hasOwn(r.inputs, k)) throw new RangeError(`${k} is not an input of ${recipeId}`);
    if (!Number.isSafeInteger(mJ) || mJ < 0) throw new RangeError(`inputEmbodied_mJ.${k} must be a non-negative integer`);
    embodied_in += mJ;
  }
  const energy_J = r.energy_MJ_per_batch * 1e6 * batches;
  const energy_mJ = Math.round(energy_J * 1000);
  const total = embodied_in + energy_mJ;
  if (!Number.isSafeInteger(total)) throw new RangeError('batch energy exceeds the exact millijoule range: run fewer batches at a time');

  const outputs_kg = scale(r.outputs, batches);
  const useful = Object.keys(outputs_kg).filter((k) => !isInert(k) && outputs_kg[k] > 0);
  const usefulMass = useful.reduce((a, k) => a + outputs_kg[k], 0);
  const output_embodied_mJ = {};
  let given = 0;
  for (const k of Object.keys(outputs_kg)) {
    const share = useful.includes(k) && k !== r.primary ? Math.floor(total * (outputs_kg[k] / usefulMass)) : 0;
    output_embodied_mJ[k] = share;
    given += share;
  }
  output_embodied_mJ[r.primary] = total - given;
  return {
    recipe: recipeId, apparatus: r.apparatus, batches,
    inputs_kg: scale(r.inputs, batches), atmosphere_kg: r.atmosphere_kg * batches,
    outputs_kg, vented_kg: scale(r.vented, batches),
    energy_J, energy_mJ, output_embodied_mJ,
  };
}
