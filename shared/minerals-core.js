// What the ground is made of, as minerals, and the arithmetic of carrying it.
//
// An "ore" is a plain object of the seven MINERAL_KEYS, each a mass in kg.
// "Fractions" are the same seven keys as mass shares summing to 1. Every
// helper here is pure, never returns NaN or a negative mass, and conserves
// mass to the bit where the doc says so: what is split off plus what is left
// is exactly what there was.
//
// Zero module imports so materials.js, resources.js, sim/soil.js and
// terrain/minerals.js can all share these primitives without any cycle.
//
// Densities: bulk is loose, as dug (pore space included); grain is the solid.
// Bound water is the share of a mineral's mass that heating releases as H2O.
// Sources, rounded:
// - basaltic regolith: olivine/pyroxene/plagioclase soil; MER/Curiosity soil
//   bulk 1.3 to 1.6 t/m3, basalt grain ~2.95 t/m3; a few tenths of a percent
//   of adsorbed water (Leshin et al. 2013, ~1.5-3 wt% total in fines).
// - Fe/Mg smectites: CRISM and Curiosity CheMin; 6 to 10 wt% structural and
//   interlayer H2O after Mars-surface dehydration.
// - carbonates: Ca/Mg/Fe; Jezero margin unit (Horgan et al. 2020).
// - opaline silica: Opal-A/CT, 3 to 10 wt% H2O (Rice et al. 2013).
// - water ice: 917 kg/m3 crystal; bulk is ice with a little pore space.
// - iron oxides: hematite 5.26, magnetite 5.17 t/m3; dust bulk is loose.
// - trace metals: the minor ore share (Ti, Cr, Ni, Cu, Li phases) lumped.

export const MINERAL_KEYS = Object.freeze(['regolith_basalt', 'clay_phyllosilicate', 'carbonate', 'hydrated_silica', 'water_ice', 'iron_oxide', 'trace_metals']);

const mineral = (id, name, formula, bulk_density, grain_density, bound_h2o_frac, color) =>
  Object.freeze({ id, name, formula, bulk_density, grain_density, bound_h2o_frac, color });

export const MINERALS = Object.freeze({
  regolith_basalt: mineral('regolith_basalt', 'Basaltic regolith', '(Mg,Fe)2SiO4 + (Ca,Mg,Fe)SiO3 + (Na,Ca)AlSi3O8', 1550, 2950, 0.005, '#7a5a48'),
  clay_phyllosilicate: mineral('clay_phyllosilicate', 'Fe/Mg smectite clay', '(Ca,Na)0.3(Fe,Mg)3(Si,Al)4O10(OH)2·nH2O', 1450, 2450, 0.08, '#8f8a6a'),
  carbonate: mineral('carbonate', 'Carbonate', '(Ca,Mg,Fe)CO3', 1650, 2900, 0.01, '#c9bba0'),
  hydrated_silica: mineral('hydrated_silica', 'Opaline silica', 'SiO2·nH2O', 1350, 2150, 0.06, '#d8d4c8'),
  water_ice: mineral('water_ice', 'Water ice', 'H2O', 920, 917, 1.0, '#e8f0f4'),
  iron_oxide: mineral('iron_oxide', 'Iron oxide', 'Fe2O3 / Fe3O4', 1600, 5150, 0.01, '#b5562f'),
  trace_metals: mineral('trace_metals', 'Trace metal ore', 'Ti, Cr, Ni, Cu, Li phases', 2200, 4500, 0.0, '#5d6670'),
});

const K = MINERAL_KEYS.length;
const fin = (v) => (typeof v === 'number' && v === v && v !== Infinity && v > 0 ? v : 0);

/** The seven keys at zero kg. */
export function emptyOre() {
  return { regolith_basalt: 0, clay_phyllosilicate: 0, carbonate: 0, hydrated_silica: 0, water_ice: 0, iron_oxide: 0, trace_metals: 0 };
}

export const isMineralKey = (key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(MINERALS, key);

// Mean Mars soil where nothing better is known: basalt with its ferric dust.
const BASALTIC_MIX = Object.freeze({ regolith_basalt: 0.62, clay_phyllosilicate: 0.06, carbonate: 0.03, hydrated_silica: 0.04, water_ice: 0.03, iron_oxide: 0.16, trace_metals: 0.06 });

/** Index of the largest value of the seven, first wins a tie. */
function largest(o) {
  let best = 0, bv = -1;
  for (let i = 0; i < K; i++) { const v = o[MINERAL_KEYS[i]]; if (v > bv) { bv = v; best = i; } }
  return MINERAL_KEYS[best];
}
function sumOf(o) {
  let s = 0;
  for (let i = 0; i < K; i++) s += o[MINERAL_KEYS[i]];
  return s;
}
// The next double up or down from v >= 0: exact bit arithmetic, for the last ulp of a residual.
const F1 = new Float64Array(1), B1 = new BigInt64Array(F1.buffer);
function nudge(v, up) {
  if (v === 0) return up ? Number.MIN_VALUE : 0;
  F1[0] = v; B1[0] += up ? 1n : -1n;
  return F1[0];
}
/** Push the rounding residual into the largest component so the sum is `target` (to the bit, as a rule). */
function settle(o, target) {
  const big = largest(o);
  for (let pass = 0; pass < 2; pass++) {
    const r = target - sumOf(o);
    if (r === 0) return o;
    o[big] = Math.max(0, o[big] + r);
  }
  const order = MINERAL_KEYS.filter((k) => o[k] > 0).sort((a, b) => o[b] - o[a]);
  for (const k of order) {
    let best = o[k], bestR = Math.abs(target - sumOf(o));
    for (let i = 0, turns = 0, last = 0; i < 64 && turns < 3; i++) {
      const r = target - sumOf(o);
      if (r === 0) return o;
      if (Math.abs(r) < bestR) { bestR = Math.abs(r); best = o[k]; }
      const dir = r > 0 ? 1 : -1;
      if (last && dir !== last) turns++;
      last = dir;
      o[k] = nudge(o[k], dir > 0);
    }
    o[k] = best;
  }
  return o;
}

/** Shares of the seven minerals summing to 1. Junk reads as 0; nothing at all reads as the basaltic mix. */
export function normalizeFractions(raw) {
  const out = emptyOre();
  let s = 0;
  if (raw && typeof raw === 'object') for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i], v = fin(raw[k]); out[k] = v; s += v; }
  if (!(s > 0) || s === Infinity) return { ...BASALTIC_MIX };
  for (let i = 0; i < K; i++) out[MINERAL_KEYS[i]] /= s;
  return settle(out, 1);
}

/** Bulk density of a mix, kg/m3: each mineral takes its own volume (harmonic mean by mass). */
export function bulkDensityOf(fractions) {
  const f = normalizeFractions(fractions);
  let v = 0;
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; v += f[k] / MINERALS[k].bulk_density; }
  return 1 / v;
}

/** Total kg of the seven minerals; 0 for nothing. */
export function oreMassKg(ore) {
  if (!ore || typeof ore !== 'object') return 0;
  let s = 0;
  for (let i = 0; i < K; i++) s += fin(ore[MINERAL_KEYS[i]]);
  return s;
}

/** Mass shares of an ore, or null if it holds nothing. */
export function oreFractions(ore) {
  const m = oreMassKg(ore);
  return m > 0 ? normalizeFractions(ore) : null;
}

/** kg of each mineral in `volume_m3` of loose ground of this mix. The seven sum to volume x bulk density. */
export function oreFromVolume(volume_m3, fractions) {
  const f = normalizeFractions(fractions);
  const mass = fin(volume_m3) * bulkDensityOf(f);
  const out = emptyOre();
  if (!(mass > 0)) return out;
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; out[k] = mass * f[k]; }
  return settle(out, mass);
}

export function addOre(a, b) {
  const out = emptyOre();
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; out[k] = fin(a?.[k]) + fin(b?.[k]); }
  return out;
}

export function scaleOre(ore, factor) {
  const f = fin(factor), out = emptyOre();
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; out[k] = fin(ore?.[k]) * f; }
  return out;
}

/** a less b, mineral by mineral, never below zero. */
export function subtractOre(a, b) {
  const out = emptyOre();
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; out[k] = Math.max(0, fin(a?.[k]) - fin(b?.[k])); }
  return out;
}

/**
 * Split off a share of an ore. taken[k] + remaining[k] === ore[k] exactly:
 * the remainder is worked out first and the take is what it leaves, and one of
 * the two subtractions is always exact (Sterbenz), so the pair adds back.
 */
export function takeOreShare(ore, fraction) {
  const f = fraction > 1 ? 1 : fraction > 0 ? fraction : 0;
  const taken = emptyOre(), remaining = emptyOre();
  for (let i = 0; i < K; i++) {
    const k = MINERAL_KEYS[i], v = fin(ore?.[k]);
    const r = f === 1 ? 0 : v - v * f;
    remaining[k] = r;
    taken[k] = v - r;
  }
  return { taken, remaining };
}

/** The seven keys, finite and not negative, or null if there is (next to) nothing. */
export function sanitizeOre(ore) {
  if (!ore || typeof ore !== 'object') return null;
  const out = emptyOre();
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; out[k] = fin(ore[k]); }
  return sumOf(out) > 1e-12 ? out : null;
}

// Typical mixes for each terrain material, where no mineral map says better.
const MATERIAL_MIX = Object.freeze({
  dust: { regolith_basalt: 0.58, clay_phyllosilicate: 0.05, carbonate: 0.03, hydrated_silica: 0.03, water_ice: 0.01, iron_oxide: 0.26, trace_metals: 0.04 },
  loose: { regolith_basalt: 0.68, clay_phyllosilicate: 0.05, carbonate: 0.03, hydrated_silica: 0.03, water_ice: 0.02, iron_oxide: 0.12, trace_metals: 0.07 },
  regolith: BASALTIC_MIX,
  ice_cemented: { regolith_basalt: 0.42, clay_phyllosilicate: 0.04, carbonate: 0.02, hydrated_silica: 0.02, water_ice: 0.40, iron_oxide: 0.08, trace_metals: 0.02 },
  ice: { regolith_basalt: 0.06, clay_phyllosilicate: 0.01, carbonate: 0.0025, hydrated_silica: 0.005, water_ice: 0.90, iron_oxide: 0.02, trace_metals: 0.0025 },
  rock: { regolith_basalt: 0.74, clay_phyllosilicate: 0.03, carbonate: 0.03, hydrated_silica: 0.02, water_ice: 0.01, iron_oxide: 0.08, trace_metals: 0.09 },
  graded: { regolith_basalt: 0.64, clay_phyllosilicate: 0.06, carbonate: 0.03, hydrated_silica: 0.04, water_ice: 0.02, iron_oxide: 0.15, trace_metals: 0.06 },
  paved: { regolith_basalt: 0.70, clay_phyllosilicate: 0.04, carbonate: 0.03, hydrated_silica: 0.03, water_ice: 0, iron_oxide: 0.16, trace_metals: 0.04 },
});

export function defaultFractionsForMaterial(material) {
  return normalizeFractions(MATERIAL_MIX[material] || BASALTIC_MIX);
}

// The engine's hoppers held [dust m3, regolith m3] at one density (soil.js, MARS.regolith_density).
const LEGACY_SOIL_DENSITY = 1500;

/** A legacy [dust_m3, regolith_m3] load as ore, at the same total mass the engine gave it: 1500 kg/m3. */
export function defaultOreForSoil(soil) {
  const dust = fin(Array.isArray(soil) ? soil[0] : 0), reg = fin(Array.isArray(soil) ? soil[1] : 0);
  const dKg = dust * LEGACY_SOIL_DENSITY, rKg = reg * LEGACY_SOIL_DENSITY, total = dKg + rKg;
  const out = emptyOre();
  if (!(total > 0)) return out;
  const fd = MATERIAL_MIX.dust, fr = BASALTIC_MIX;
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; out[k] = dKg * fd[k] + rKg * fr[k]; }
  return settle(out, total);
}

/**
 * What an ore is, at a glance. Free water is the ice; bound water is what the
 * hydrated minerals give up on heating; extractable is the two together.
 */
export function oreSummary(ore) {
  const clean = sanitizeOre(ore);
  if (!clean) return { total_kg: 0, dominant: null, fractions: null, free_h2o_kg: 0, bound_h2o_kg: 0, extractable_h2o_kg: 0 };
  const total = sumOf(clean);
  let bound = 0;
  for (let i = 0; i < K; i++) { const k = MINERAL_KEYS[i]; if (k !== 'water_ice') bound += clean[k] * MINERALS[k].bound_h2o_frac; }
  const free = clean.water_ice;
  return { total_kg: total, dominant: largest(clean), fractions: normalizeFractions(clean), free_h2o_kg: free, bound_h2o_kg: bound, extractable_h2o_kg: free + bound };
}
