// Canonical resource registry: raw ores dug on Mars (re-exported from
// minerals-core.js), solid feedstocks refined from them, and the fluids the
// plants make. Also the bill of materials that says which feedstocks a design
// is made of and which parts must come from Earth.
//
// Imports only constants.js, minerals-core.js and materials.js (none of which
// import resources.js or design.js), keeping the module graph strictly acyclic.

import { MARS } from './constants.js';
import { MATERIALS, FLUIDS, MOTOR } from './materials.js';

export {
  MINERAL_KEYS, MINERALS, emptyOre, isMineralKey, normalizeFractions, bulkDensityOf, oreMassKg, oreFractions, oreFromVolume,
  addOre, scaleOre, subtractOre, takeOreShare, sanitizeOre, defaultFractionsForMaterial, defaultOreForSoil, oreSummary,
} from './minerals-core.js';

// Ore classes the survey reports. Bulk densities of broken material, kg/m³.
export const RAW_ORES = {
  regolith_basalt:     { name: 'Basaltic regolith',  density: 1500 },
  clay_phyllosilicate: { name: 'Clay (phyllosilicate)', density: 1600 },
  carbonate:           { name: 'Carbonate',          density: 1800 },
  hydrated_silica:     { name: 'Hydrated silica',    density: 1500 },
  water_ice:           { name: 'Water ice',          density: 920 },
  iron_oxide:          { name: 'Iron oxide',         density: 2600 },
  trace_metals:        { name: 'Trace metals',       density: 3200 },
};

// Refined solids. baseline_MJ_per_kg is the electrical energy of the usual
// recipe per kg of product, for reference only: recipes in refining.js are the truth.
export const FEEDSTOCKS = {
  iron_steel:        { name: 'Iron and steel',     density: 7850, baseline_MJ_per_kg: 30 },
  aluminum:          { name: 'Aluminum',           density: 2700, baseline_MJ_per_kg: 65 },
  silicon:           { name: 'Silicon',            density: 2330, baseline_MJ_per_kg: 65 },
  glass:             { name: 'Glass',              density: 2500, baseline_MJ_per_kg: 10 },
  basalt_fiber:      { name: 'Basalt fiber',       density: 2700, baseline_MJ_per_kg: 12 },
  sintered_regolith: { name: 'Sintered regolith',  density: 1900, baseline_MJ_per_kg: 3 },
  polymer_hdpe:      { name: 'Polyethylene',       density: 950,  baseline_MJ_per_kg: 45 },
  tailings:          { name: 'Tailings',           density: 1650, baseline_MJ_per_kg: 0, inert: true },
};

export const REFINED_FLUIDS = Object.fromEntries(Object.entries(FLUIDS)
  .filter(([key]) => key !== 'empty').map(([key, fluid]) => [key, { ...fluid }]));

const entry = (key, row, category, phase, isru_producible) => [key, {
  key, name: row.name, category, phase, density_kg_m3: row.density, isru_producible,
  ...(row.inert && { inert: true }),
}];

// Raw ores are dug, not made, so no recipe produces them.
export const RESOURCES = Object.fromEntries([
  ...Object.entries(RAW_ORES).map(([k, r]) => entry(k, r, 'raw_ore', 'solid', false)),
  ...Object.entries(FEEDSTOCKS).map(([k, r]) => entry(k, r, 'feedstock', 'solid', true)),
  ...Object.entries(REFINED_FLUIDS).map(([k, r]) => entry(k, r, 'fluid', 'fluid', true)),
]);

const has = (table, key) => typeof key === 'string' && Object.hasOwn(table, key);
export const isRawOre = (k) => has(RAW_ORES, k);
export const isFeedstock = (k) => has(FEEDSTOCKS, k);
export const isFluid = (k) => has(REFINED_FLUIDS, k);
export const isSolidResource = (k) => isRawOre(k) || isFeedstock(k);
export const resourceDensity = (k) => has(RESOURCES, k) ? RESOURCES[k].density_kg_m3 : undefined;

function stockRows(stock, phase) {
  if (!stock || typeof stock !== 'object') return [];
  return Object.entries(stock).filter(([k, kg]) => has(RESOURCES, k) && Number.isFinite(kg) && kg > 0 &&
    (phase === undefined || RESOURCES[k].phase === phase));
}

/** Bulk volume of a { resource: kg } stock, optionally only 'solid' or 'fluid'. Unknown keys are ignored. */
export function stockVolume_m3(stock, { phase } = {}) {
  return stockRows(stock, phase).reduce((sum, [k, kg]) => sum + kg / RESOURCES[k].density_kg_m3, 0);
}

export function stockMass_kg(stock, { phase } = {}) {
  return stockRows(stock, phase).reduce((sum, [, kg]) => sum + kg, 0);
}

// Bulk ore classes of Jezero floor regolith dug without a survey: mostly basaltic
// sand, with the iron oxides that colour it and a little delta clay, silica and
// carbonate. No ice at the surface at this latitude.
export const JEZERO_BULK_ORE_FRACTIONS = {
  regolith_basalt: 0.72, iron_oxide: 0.14, clay_phyllosilicate: 0.06,
  hydrated_silica: 0.04, carbonate: 0.03, trace_metals: 0.01, water_ice: 0,
};

/**
 * Split `total` across `fractions` so the parts add back to `total` exactly, in
 * any order. Every share is rounded to a whole number of ulps of `total`: sums of
 * such multiples below `total` are exact in floating point. The largest share
 * takes the remainder.
 */
export function apportion(total, fractions) {
  const rows = Object.entries(fractions).filter(([, f]) => f > 0);
  if (!rows.length || !(total > 0) || !Number.isFinite(total)) return {};
  const [last] = rows.reduce((best, row) => row[1] > best[1] ? row : best);
  const ulp = ulpOf(total);
  const out = {};
  let sum = 0;
  for (const [k, f] of rows) if (k !== last) { out[k] = Math.round(total * f / ulp) * ulp; sum += out[k]; }
  out[last] = total - sum;
  return out;
}

const float = new Float64Array(1), bits = new BigInt64Array(float.buffer);
function ulpOf(x) {
  float[0] = x;
  bits[0] += 1n;
  return float[0] - x;
}

/**
 * Ore carried as a { ore: kg } map, or, for loads dug before ore was tracked,
 * the same mass of legacy soil [dust_m3, regolith_m3] split by the Jezero bulk fractions.
 */
export function oreFromSoil(soil, ore) {
  if (ore && typeof ore === 'object') {
    const rows = Object.entries(ore).filter(([k, kg]) => isRawOre(k) && Number.isFinite(kg) && kg > 0);
    if (rows.length) return Object.fromEntries(rows);
  }
  const mass = Array.isArray(soil) && soil.length === 2 && soil.every(Number.isFinite)
    ? soil[0] * MARS.regolith_density + soil[1] * MARS.regolith_density : 0;
  return mass > 0 ? apportion(mass, JEZERO_BULK_ORE_FRACTIONS) : {};
}

// ---------- bill of materials ----------

const earth = (reason) => ({ isru_fabricable: false, earth_only: true, reason });
const made = (feedstocks) => ({ isru_fabricable: true, feedstocks });

// What each part material is made from. Fractions are by mass and sum to 1.
export const MATERIAL_FABRICATION = {
  regolith:      made({ sintered_regolith: 1.0 }),
  concrete:      made({ sintered_regolith: 0.90, water: 0.10 }),
  steel:         made({ iron_steel: 1.0 }),
  stainless:     made({ iron_steel: 0.92, silicon: 0.08 }),
  aluminum:      made({ aluminum: 1.0 }),
  glass:         made({ glass: 1.0 }),
  basalt_fiber:  made({ basalt_fiber: 1.0 }),
  gfrp:          made({ glass: 0.65, polymer_hdpe: 0.35 }),
  hdpe:          made({ polymer_hdpe: 1.0 }),
  electronics:   earth('semiconductor fabs, ultrapure silicon wafers and lithography: no Mars process makes chips'),
  titanium:      earth('ilmenite is scarce at the sites and the Kroll process needs chlorine and magnesium supply'),
  copper:        earth('no copper ore class at the sites: copper is a trace metal Mars refining cannot concentrate'),
  cfrp:          earth('carbon fiber needs a PAN precursor and graphitising lines that are not built on Mars'),
  polycarbonate: earth('needs bisphenol A and phosgene chemistry beyond the methane-to-ethylene line'),
  rubber:        earth('elastomers need sulfur vulcanisation and fillers the Mars chemical line does not make'),
  insulation:    earth('multilayer foil is vacuum-metallised polyimide film from Earth'),
  fabric:        earth('pressure fabric is aramid and Vectran weave from Earth looms'),
};

// Electric motors: laminations and housing are steel, windings are taken as aluminum.
const MOTOR_FEEDSTOCKS = { iron_steel: 0.70, aluminum: 0.30 };

// Plant equipment: pressure vessels and frames, with seals, windows and refractory linings.
export const APPARATUS_FABRICATION = {
  co2_capture:      made({ iron_steel: 0.55, aluminum: 0.30, polymer_hdpe: 0.15 }),
  water_extractor:  made({ iron_steel: 0.60, aluminum: 0.20, glass: 0.10, sintered_regolith: 0.10 }),
  electrolyzer:     made({ iron_steel: 0.55, aluminum: 0.25, polymer_hdpe: 0.20 }),
  sabatier_reactor: made({ iron_steel: 0.70, aluminum: 0.20, glass: 0.10 }),
  smelter:          made({ iron_steel: 0.45, sintered_regolith: 0.40, aluminum: 0.10, glass: 0.05 }),
};

export const PART_FABRICATION = {
  motor: made(MOTOR_FEEDSTOCKS),
  antenna: made({ aluminum: 1.0 }),
  fabricator: made({ iron_steel: 0.75, aluminum: 0.15, glass: 0.10 }),
  solar_silicon: made({ silicon: 0.50, glass: 0.35, aluminum: 0.15 }),
  solar_triple_junction: earth('III-V GaAs/InGaP cells need epitaxy on germanium wafers'),
  computer: earth('precision semiconductors and electronics'),
  starlink: earth('phased-array RF ASICs and electronics'),
  battery: earth('precision lithium-ion cells (NMC or LFP): no lithium or cathode chemistry on Mars'),
  reactor: earth('enriched fission core and precision Stirling/Brayton power conversion'),
  light: earth('LED semiconductors'),
  rotor: earth('CFRP composite blades'),
  ...APPARATUS_FABRICATION,
};

const STRUCTURAL = new Set(['box', 'wedge', 'cylinder', 'sphere', 'hemisphere', 'capsule']);

const materialRule = (key) => MATERIAL_FABRICATION[key] ??
  earth(`unknown material ${String(key).slice(0, 32)}`);

// The pieces of one computed part as [rule, kg] pairs that add up to its mass.
function partPieces(p, c) {
  const motor = (watts) => Math.max(0, Number.isFinite(watts) ? watts : 0) / MOTOR.w_per_kg;
  const withMotor = (material, watts) => {
    const m = motor(watts);
    return m > 0 ? [[materialRule(material), c.mass_kg - m], [PART_FABRICATION.motor, m]] : [[materialRule(material), c.mass_kg]];
  };
  if (STRUCTURAL.has(p.type)) return [[materialRule(p.material), c.mass_kg]];
  switch (p.type) {
    case 'hopper': return [[materialRule(p.material || 'aluminum'), c.mass_kg]];
    case 'tank': {
      const pieces = [[materialRule(p.material || 'aluminum'), c.dry_mass_kg]];
      if (c.contents_kg > 0 && p.contents !== 'empty') pieces.push([made({ [p.contents]: 1 }), c.contents_kg]);
      return pieces;
    }
    case 'wheel': return withMotor(MATERIALS[p.material] ? p.material : 'aluminum', p.motor_w);
    case 'scoop': return withMotor(MATERIALS[p.material] ? p.material : 'steel', p.motor_w);
    case 'solar_panel': return [[p.tech === 'triple_junction' ? PART_FABRICATION.solar_triple_junction : PART_FABRICATION.solar_silicon, c.mass_kg]];
    default: return [[PART_FABRICATION[p.type] ?? earth(`unknown part type ${String(p.type).slice(0, 32)}`), c.mass_kg]];
  }
}

const reasonOf = (p, rule) => STRUCTURAL.has(p.type) || ['hopper', 'tank', 'wheel', 'scoop'].includes(p.type)
  ? `${p.material ?? p.type}: ${rule.reason}` : rule.reason;

/**
 * Feedstocks a design is made of. `parts` are expanded parts (expandParts) and
 * `computed` their computePart results, in the same order. Mass that only Earth
 * can supply is counted in earth_only_kg and listed by source part.
 * feedstocks_kg plus earth_only_kg equals the design's mass.
 */
export function designBillOfMaterials(parts, computed) {
  if (!Array.isArray(parts) || !Array.isArray(computed) || parts.length !== computed.length) {
    throw new TypeError('designBillOfMaterials needs expanded parts and their computePart results');
  }
  const feedstocks_kg = {}, earthBySource = new Map();
  let earth_only_kg = 0;
  parts.forEach((p, i) => {
    for (const [rule, kg] of partPieces(p, computed[i])) {
      if (!(kg > 0)) continue;
      if (rule.isru_fabricable) {
        const share = apportion(kg, rule.feedstocks);
        for (const [k, v] of Object.entries(share)) feedstocks_kg[k] = (feedstocks_kg[k] ?? 0) + v;
        continue;
      }
      earth_only_kg += kg;
      const reason = reasonOf(p, rule), key = `${p.index ?? i}\u0000${reason}`;
      const row = earthBySource.get(key) ?? { index: p.index ?? i, type: p.type, count: 0, mass_kg: 0, reason };
      if (p.material && (STRUCTURAL.has(p.type) || ['hopper', 'tank', 'wheel', 'scoop'].includes(p.type))) row.material = p.material;
      row.count++; row.mass_kg += kg;
      earthBySource.set(key, row);
    }
  });
  const total_feedstock_kg = Object.values(feedstocks_kg).reduce((a, b) => a + b, 0);
  return {
    isru_fabricable: earth_only_kg === 0,
    feedstocks_kg, total_feedstock_kg, earth_only_kg,
    earth_only_parts: [...earthBySource.values()],
  };
}
