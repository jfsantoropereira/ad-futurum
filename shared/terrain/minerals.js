// What a site's ground is made of, mineral by mineral, at any point and depth.
//
//   const minerals = createMineralMap(siteId, field, meta)   field, meta from createTerrainModel (or null)
//   minerals.sampleAt(x, z, depth_m = 0, surfaceMaterial = null)
//       -> { zone, depth_band, bulk_density_kg_m3, fractions, dominant, overburden_frac }
//   minerals.profileAt(x, z, depths?, surfaceMaterial?)   the same at several depths
//   minerals.zones()                                      the named geological units of the site
//   minerals.regionalGrid({ pos, radius_m, bbox, step_m, depth_m, mineral })   at most 25 x 25 samples
//
// The map is a blend of named units, each with a mix at the surface, at half a
// metre and at a metre and a half, placed where the orbital and rover data put
// them in the site frame of client/public/mars/<site>.json (x east, z south,
// metres from the site origin). Over every unit lies a mantle of ferric dust
// and basaltic silt, thickest where the ground is painted as drift, that a dig
// gets through in its first quarter metre. Noise adds the lobes and pockets a
// unit has; the column of beds (strata.js) shifts the mix a little bed by bed.
//
// Sources the units are drawn from:
//   Jezero: MRO CRISM (Goudge et al. 2015; Horgan et al. 2020: Fe/Mg smectite
//   in the western fan, the marginal carbonates, opaline silica on the delta
//   margins); Perseverance PIXL, SHERLOC, SuperCam (Farley et al. 2022, Liu et
//   al. 2022: Seitah olivine cumulate with carbonate alteration, Maaz basaltic
//   floor); Mars Odyssey GRS/NS (dry low latitudes: little free ice).
//   Korolev: MRO SHARAD (Brothers & Holt 2016: up to 1.8 km of nearly pure ice
//   in the dome), Mars Express HRSC/MARSIS, Mars Odyssey GRS/NS (high-latitude
//   ground ice within decimetres of the surface), Phoenix (ice-cemented
//   regolith under a few cm of dry soil at 68 N).
//
// Pure, and the same bits in every engine: whole arithmetic, the functions of
// math.js, the noise of noise.js. Nothing here reads or changes the height
// model's state, so asking it never moves the ground or its version.
import { hypot, atan2 } from './math.js';
import { mulberry32, createNoise2D } from './noise.js';
import { smooth, clamp } from './field.js';
import { makeColumn, strataAtDepth } from './strata.js';
import { SITE_CFG } from './sites.js';
import { MINERAL_KEYS, normalizeFractions, bulkDensityOf } from '../resources.js';

const NK = MINERAL_KEYS.length;
const BASALT = 0, CLAY = 1, CARB = 2, SILICA = 3, ICE = 4, IRON = 5, TRACE = 6;
const GRID_MAX = 25;

// The windblown mantle: ferric dust over basaltic silt.
const MANTLE = [0.62, 0.03, 0.02, 0.02, 0, 0.30, 0.01];

// Jezero's frame: the crater's centre and the site datum (Perseverance's landing ellipse).
const JEZ_CRATER = [7267, 3832];
// Korolev's ice dome, as client/public/mars/korolev.json maps its toe: radius per 5 deg clockwise from north.
const KOR_ICE_CENTRE = [-13496, -24073];
const KOR_ICE_RADII = [32150, 32300, 32375, 32475, 32675, 32875, 32950, 32875, 32600, 31950, 31000, 30300, 30125, 30050, 29850, 29800, 29825, 29475,
  28675, 28025, 27825, 27850, 27725, 27275, 26975, 26900, 26850, 26825, 26850, 27150, 27475, 27400, 27175, 27150, 27225, 27250, 27600, 28600, 29725,
  30475, 30950, 31200, 31150, 30975, 30800, 30625, 30625, 30675, 30400, 29825, 29525, 29700, 29850, 29950, 30200, 30375, 30350, 30275, 30375, 30850,
  31875, 33150, 33625, 33225, 32825, 32425, 31825, 31425, 31375, 31425, 31600, 31900];

// Each unit: mixes in MINERAL_KEYS order at 0 m, 0.5 m, 1.5 m; how much dust
// mantle it carries; how strongly it holds its ground against its neighbours.
const JEZERO_UNITS = [
  {
    id: 'maaz_basalt_floor', name: 'Maaz basaltic floor', center: [3500, 1500], radius_m: 9000, prio: 1, mantle: 0.25,
    description: 'Pyroxene and plagioclase lava flows of the crater floor under a ferric dust cover; dry.',
    nasa_sources: ['Perseverance SuperCam/PIXL (Maaz formation)', 'MRO CRISM', 'Mars Odyssey GRS/NS'],
    surf: [0.67, 0.04, 0.03, 0.02, 0.004, 0.19, 0.046], sub: [0.72, 0.05, 0.04, 0.025, 0.006, 0.105, 0.054], deep: [0.72, 0.06, 0.045, 0.025, 0.008, 0.085, 0.057],
  },
  {
    id: 'western_delta_fan', name: 'Western delta fan', center: [-4200, -1200], radius_m: 3200, prio: 3, mantle: 0.18,
    description: 'Fluvio-deltaic mudstone and sandstone: Fe/Mg smectite clays with opaline silica on the lobe margins.',
    nasa_sources: ['MRO CRISM (Fe/Mg smectite, opaline silica)', 'Perseverance SHERLOC/PIXL (delta front)', 'MRO HiRISE/CTX'],
    surf: [0.36, 0.28, 0.07, 0.14, 0.006, 0.12, 0.024], sub: [0.22, 0.42, 0.08, 0.21, 0.01, 0.04, 0.02], deep: [0.20, 0.46, 0.08, 0.20, 0.012, 0.03, 0.018],
  },
  {
    id: 'marginal_carbonate_unit', name: 'Marginal carbonates', center: [-5800, -4800], radius_m: 3800, prio: 2.6, mantle: 0.18,
    description: 'Mg/Fe carbonate along the old shoreline inside the western rim, with basalt, clay and silica.',
    nasa_sources: ['MRO CRISM (Horgan et al. 2020)', 'Perseverance SuperCam (margin unit)'],
    surf: [0.36, 0.08, 0.30, 0.08, 0.004, 0.14, 0.036], sub: [0.25, 0.10, 0.44, 0.12, 0.006, 0.05, 0.034], deep: [0.24, 0.10, 0.47, 0.11, 0.008, 0.04, 0.032],
  },
  {
    id: 'seitah_olivine_cumulate', name: 'Seitah olivine cumulate', center: [-1400, 600], radius_m: 1800, prio: 3.5, mantle: 0.15,
    description: 'Olivine-rich igneous cumulate with chromite and Fe-Ti oxides, partly altered to carbonate.',
    nasa_sources: ['Perseverance PIXL/SHERLOC (Liu et al. 2022)', 'MRO CRISM (olivine-carbonate unit)'],
    surf: [0.58, 0.03, 0.10, 0.02, 0.003, 0.18, 0.087], sub: [0.64, 0.04, 0.14, 0.02, 0.004, 0.06, 0.096], deep: [0.65, 0.035, 0.15, 0.015, 0.005, 0.045, 0.10],
  },
  {
    id: 'neretva_vallis_inlet', name: 'Neretva Vallis inlet', center: [-9800, 200], radius_m: 2600, prio: 2.5, mantle: 0.15,
    description: 'The inlet channel: fluvial clay, silica and carbonate among megabreccia blocks of basalt.',
    nasa_sources: ['MRO CRISM', 'MRO HiRISE/CTX (inlet valley)'],
    surf: [0.42, 0.18, 0.10, 0.10, 0.005, 0.15, 0.045], sub: [0.33, 0.28, 0.15, 0.15, 0.008, 0.05, 0.032], deep: [0.36, 0.27, 0.14, 0.14, 0.01, 0.04, 0.04],
  },
  {
    id: 'jezero_crater_rim', name: 'Jezero crater rim', center: [-13500, -3000], radius_m: 6000, prio: 2, mantle: 0.12,
    description: 'Fractured Noachian basalt and megabreccia of the rim with altered clay blocks and metal-bearing oxides.',
    nasa_sources: ['MRO CRISM (rim megabreccia)', 'Perseverance SuperCam (crater rim)', 'MGS MOLA'],
    surf: [0.62, 0.08, 0.03, 0.03, 0.004, 0.17, 0.066], sub: [0.64, 0.14, 0.04, 0.04, 0.006, 0.06, 0.074], deep: [0.63, 0.16, 0.04, 0.04, 0.008, 0.05, 0.072],
  },
];
const KOROLEV_UNITS = [
  {
    id: 'korolev_floor_plains', name: 'Korolev floor plains', center: [1800, -400], radius_m: 3500, prio: 1.2, mantle: 0.25,
    description: 'Basaltic crater floor over buried permafrost; ice-rich below a dry dusty top.',
    nasa_sources: ['Mars Odyssey GRS/NS (high-latitude ground ice)', 'Phoenix (ice-cemented regolith)', 'MRO HiRISE'],
    surf: [0.60, 0.05, 0.02, 0.02, 0.09, 0.18, 0.04], sub: [0.58, 0.06, 0.02, 0.02, 0.26, 0.02, 0.04], deep: [0.56, 0.06, 0.02, 0.02, 0.29, 0.015, 0.035],
  },
  {
    id: 'korolev_ice_dome', name: 'Korolev ice dome', center: KOR_ICE_CENTRE, radius_m: 29000, prio: 1, mantle: 0.05,
    description: 'Water ice up to 1.8 km thick filling the crater, under a thin lag of dust.',
    nasa_sources: ['MRO SHARAD (Brothers & Holt 2016)', 'Mars Express HRSC/MARSIS', 'Mars Odyssey GRS/NS'],
    surf: [0.10, 0.01, 0.005, 0.005, 0.82, 0.05, 0.01], sub: [0.05, 0.005, 0.0025, 0.0025, 0.92, 0.012, 0.008], deep: [0.04, 0.005, 0.0025, 0.0025, 0.935, 0.008, 0.007],
  },
  {
    id: 'korolev_ice_apron', name: 'Korolev ice apron', center: [0, 0], radius_m: 2200, prio: 1, mantle: 0.2,
    description: 'Ice-cemented regolith at the toe of the dome: a dry lag over pore ice a few decimetres down.',
    nasa_sources: ['Mars Odyssey GRS/NS', 'Phoenix (ice-cemented regolith)', 'MRO SHARAD'],
    surf: [0.52, 0.04, 0.02, 0.02, 0.20, 0.17, 0.03], sub: [0.36, 0.04, 0.015, 0.015, 0.53, 0.02, 0.02], deep: [0.33, 0.035, 0.015, 0.015, 0.57, 0.015, 0.02],
  },
  {
    id: 'korolev_crater_rim', name: 'Korolev crater rim', center: [8000, 8000], radius_m: 6000, prio: 1, mantle: 0.15,
    description: 'Steep basaltic rim and its debris: drier, with metal-bearing oxides.',
    nasa_sources: ['MGS MOLA', 'Mars Odyssey GRS/NS', 'MRO CRISM'],
    surf: [0.66, 0.03, 0.01, 0.01, 0.05, 0.17, 0.07], sub: [0.72, 0.04, 0.01, 0.01, 0.08, 0.06, 0.08], deep: [0.72, 0.04, 0.01, 0.01, 0.09, 0.05, 0.08],
  },
];
const PLAIN_UNITS = [
  {
    id: 'basaltic_plains', name: 'Basaltic plains', center: [0, 0], radius_m: 20000, prio: 1, mantle: 0.25,
    description: 'Basaltic regolith under ferric dust.',
    nasa_sources: ['Mars Odyssey GRS', 'MRO CRISM'],
    surf: [0.64, 0.05, 0.03, 0.03, 0.02, 0.19, 0.04], sub: [0.70, 0.06, 0.04, 0.04, 0.03, 0.08, 0.05], deep: [0.70, 0.06, 0.04, 0.04, 0.035, 0.07, 0.055],
  },
];

// How much of the surface mantle a ground material shows: drift is all mantle, a slab none.
const DUST_BY_MATERIAL = { dust: 1, loose: 0.55, regolith: 0.4, ice_cemented: 0.3, rock: 0.15, ice: 0.1, graded: 0.1, paved: 0 };

/** 1 within 35% of r of the centre, 0 beyond r. */
const reach = (x, z, c, r) => smooth(r, 0.35 * r, hypot(x - c[0], z - c[1]));
const toObj = (a) => { const o = {}; for (let k = 0; k < NK; k++) o[MINERAL_KEYS[k]] = a[k]; return o; };
const finite = (v, d) => (typeof v === 'number' && v === v && v !== Infinity && v !== -Infinity ? v : d);

export function createMineralMap(siteId, field = null, meta = null) {
  const site = siteId === 'jezero' || siteId === 'korolev' ? siteId : String(siteId ?? '');
  const units = site === 'jezero' ? JEZERO_UNITS : site === 'korolev' ? KOROLEV_UNITS : PLAIN_UNITS;
  const NU = units.length;
  const cfg = SITE_CFG[site] || {};
  const column = field && field.column ? field.column : makeColumn(cfg.column ?? 2021);
  const phase = field ? finite(field.phase, 0) : finite(cfg.phase, 0);

  // Noise of its own (a seed apart from the height model's), so the minerals never share a pattern with the relief.
  const rnd = mulberry32((site === 'korolev' ? 0x6b6f72 : site === 'jezero' ? 0x6a657a : 0x706c61) ^ 0x4d494e);
  const nVar = createNoise2D(rnd), nVein = createNoise2D(rnd), nDust = createNoise2D(rnd);
  const fbm = (n, x, z) => 0.6 * n(x, z) + 0.28 * n(2.03 * x + 5.2, 2.03 * z - 3.1) + 0.12 * n(4.11 * x - 7.7, 4.11 * z + 1.9);

  // Korolev's ice edge: the height model's own where there is one, else the mapped toe without its roughness.
  const ice = meta && meta.ice && Array.isArray(meta.ice.radii) && meta.ice.radii.length ? meta.ice : null;
  const icx = ice ? ice.centre[0] : KOR_ICE_CENTRE[0], icz = ice ? ice.centre[1] : KOR_ICE_CENTRE[1];
  const radii = ice ? ice.radii : KOR_ICE_RADII, nr = radii.length;
  function iceDist(x, z) {
    if (field && typeof field.iceDist === 'function') return field.iceDist(x, z);
    const dx = x - icx, dz = z - icz, r = hypot(dx, dz);
    if (r < 15000) return 1e5;
    if (r > 40000) return -1e5;
    const k = ((atan2(dx, -dz) / (2 * Math.PI)) * nr + nr) % nr, i0 = Math.floor(k), t = k - i0;
    return radii[i0] * (1 - t) + radii[(i0 + 1) % nr] * t - r;
  }
  // Metres above the site datum, where the height model can say (its broad surface, no small relief).
  const elevAt = (x, z) => (field && typeof field.macro === 'function' ? finite(field.macro(x, z), 0) : 0);

  /** Raw unit weights at (x, z), in the order of `units`. */
  function weights(x, z, out) {
    if (site === 'jezero') {
      const e = field ? elevAt(x, z) : null;
      const dxC = x - JEZ_CRATER[0], rc = hypot(dxC, z - JEZ_CRATER[1]);
      const fanBox = smooth(-8500, -7900, x) * (1 - smooth(-2000, -1400, x)) * smooth(-4200, -3600, z) * (1 - smooth(1800, 2400, z));
      const delta = Math.max(reach(x, z, units[1].center, 3200), 0.6 * fanBox);
      const seitah = reach(x, z, units[3].center, 1800);
      const neretva = reach(x, z, units[4].center, 2600);
      // The old shoreline: a band inside the western rim at the lake's level, where the fan and the inlet do not cover it.
      let arc = smooth(10200, 11000, rc) * (1 - smooth(17500, 18300, rc)) * smooth(-2000, -6000, dxC);
      if (e !== null) arc *= 0.35 + 0.65 * smooth(20, 55, e) * (1 - smooth(320, 380, e));
      arc *= 1 - Math.max(delta, seitah, neretva);
      const carb = Math.max(reach(x, z, units[2].center, 3800), 0.8 * arc);
      // The inlet cuts down through the rim: there the valley fill, not the rim rock, holds the ground.
      const rim = Math.max(reach(x, z, units[5].center, 6000), smooth(17500, 19500, rc), e !== null ? smooth(320, 400, e) : 0) * (1 - 0.6 * neretva);
      const floor = Math.max(reach(x, z, units[0].center, 9000), 0.25 * (1 - smooth(17000, 19500, rc)));
      out[0] = floor; out[1] = delta; out[2] = carb; out[3] = seitah; out[4] = neretva; out[5] = rim;
      return;
    }
    if (site === 'korolev') {
      const idist = iceDist(x, z), t = -idist;
      const dome = smooth(-120, 120, idist), off = 1 - dome;
      const cement = field && typeof field.cementAt === 'function' ? finite(field.cementAt(x, z, idist), 0) : smooth(700, 150, t);
      const apronPt = reach(x, z, units[2].center, 2200), floorPt = reach(x, z, units[0].center, 3500) * (1 - apronPt);
      const apronBand = off * (1 - smooth(1400, 1800, t)), floorBand = off * smooth(1400, 1800, t) * (1 - smooth(4800, 5200, t));
      const rimBand = off * smooth(4800, 5200, t);
      out[0] = Math.max(floorBand, floorPt * off);
      out[1] = dome;
      // The building ground near the base is kept diggable: its own floor, not the apron, even this close to the ice.
      // Ice-cemented patches out on the plain are apron ground too, a little less sure of it than the toe of the dome.
      out[2] = Math.max(apronBand * (1 - 0.85 * floorPt), apronPt * off, smooth(0.35, 0.6, cement) * off * (1 - 0.25 * smooth(1400, 1800, t)));
      out[3] = Math.max(rimBand, reach(x, z, units[3].center, 6000) * off);
      return;
    }
    out[0] = 1;
  }

  const raw = new Float64Array(NU), w = new Float64Array(NU), mix = new Float64Array(NK);

  function sampleAt(x, z, depth_m = 0, surfaceMaterial = null) {
    x = finite(x, 0); z = finite(z, 0);
    const depth = depth_m > 0 && depth_m !== Infinity ? depth_m : 0;
    weights(x, z, raw);
    let sum = 0, best = 0, bestW = -1;
    for (let u = 0; u < NU; u++) {
      const v = units[u].prio * raw[u], ww = v * v;
      w[u] = ww; sum += ww;
      if (ww > bestW) { bestW = ww; best = u; }
    }
    if (!(sum > 0)) { for (let u = 0; u < NU; u++) w[u] = 0; w[0] = 1; sum = 1; best = 0; }
    for (let u = 0; u < NU; u++) w[u] /= sum;

    const st = strataAtDepth(x, z, depth, column, phase, field ? elevAt(x, z) : 0);
    const a = st.overburden_weight, b = smooth(0.8, 1.5, depth), sf = st.subsurface_factor;
    let mantleK = 0;
    for (let k = 0; k < NK; k++) mix[k] = 0;
    for (let u = 0; u < NU; u++) {
      const wu = w[u];
      if (wu === 0) continue;
      const U = units[u];
      mantleK += wu * U.mantle;
      for (let k = 0; k < NK; k++) mix[k] += wu * (a * U.surf[k] + (1 - a) * ((1 - b) * U.sub[k] + b * U.deep[k]));
    }

    // Lobes, pockets and lenses, the same at every depth so a dig keeps its trend.
    const v1 = fbm(nVar, x / 900, z / 900), v2 = fbm(nVar, x / 900 + 41.3, z / 900 - 17.9), v3 = fbm(nVar, x / 2200 - 9.1, z / 2200 + 23.7);
    const vein = fbm(nVein, x / 420 + 3.3, z / 420 - 8.6), vein2 = fbm(nVein, x / 260 - 61.2, z / 260 + 14.4);
    if (site === 'jezero') {
      mix[CLAY] *= 1 + 0.12 * v1;
      mix[CARB] *= 1 + 0.12 * v2;
      mix[SILICA] *= 1 + 0.12 * v3;
      mix[TRACE] *= 1 + 0.10 * v1 * v2;
      // Opaline silica on the delta's lobes and margins; metal-rich olivine pockets in Seitah and the rim.
      mix[SILICA] += w[1] * 0.07 * smooth(0.05, 0.6, vein);
      mix[TRACE] += (w[3] + 0.5 * w[5]) * 0.03 * smooth(0.1, 0.65, vein2);
      mix[CARB] += w[2] * 0.05 * smooth(0.1, 0.6, vein2);
    } else if (site === 'korolev') {
      const off = 1 - w[1];
      mix[BASALT] *= 1 + 0.06 * v1 * off;
      mix[CLAY] *= 1 + 0.15 * v2;
      mix[TRACE] *= 1 + 0.12 * v3;
      // Ice lenses under the floor and the apron, below the dry top.
      mix[ICE] *= 1 + 0.03 * v3;
      mix[ICE] += (w[0] + w[2]) * 0.035 * sf * smooth(0.1, 0.7, vein);
    } else {
      mix[CLAY] *= 1 + 0.12 * v1;
      mix[TRACE] *= 1 + 0.12 * v2;
    }

    // The beds: hard (cemented) ones carry a little more carbonate and silica, soft ones more clay; pale ones less basalt.
    const hd = (st.hardness - 0.5) * 0.12 * sf, tn = (st.tone - 0.5) * 0.08 * sf;
    mix[CARB] *= 1 + hd; mix[SILICA] *= 1 + hd + tn; mix[CLAY] *= 1 - hd; mix[BASALT] *= 1 - tn;

    // The dust mantle, gone by a quarter metre.
    let dust;
    if (surfaceMaterial && Object.prototype.hasOwnProperty.call(DUST_BY_MATERIAL, surfaceMaterial)) dust = DUST_BY_MATERIAL[surfaceMaterial];
    else if (field && typeof field.soilAt === 'function') dust = 0.15 + 0.85 * clamp((1.25 - finite(field.soilAt(x, z, 0, null), 1)) / 0.85, 0, 1);
    else dust = 0.35 + 0.25 * fbm(nDust, x / 300, z / 300);
    const mw = clamp(dust * mantleK * (1 - smooth(0, 0.25, depth)), 0, 0.6);
    for (let k = 0; k < NK; k++) mix[k] = (1 - mw) * (mix[k] > 0 ? mix[k] : 0) + mw * MANTLE[k];
    // Jezero is dry: its water is bound in clay and silica, never more than a trace of ice.
    if (site === 'jezero' && mix[ICE] > 0.025) mix[ICE] = 0.025;

    const fractions = normalizeFractions(toObj(mix));
    let dom = MINERAL_KEYS[0];
    for (let k = 1; k < NK; k++) if (fractions[MINERAL_KEYS[k]] > fractions[dom]) dom = MINERAL_KEYS[k];
    return { zone: units[best].id, depth_band: st.depth_band, bulk_density_kg_m3: bulkDensityOf(fractions), fractions, dominant: dom, overburden_frac: a };
  }

  function profileAt(x, z, depths = [0, 0.25, 0.75, 1.5], surfaceMaterial = null) {
    const list = Array.isArray(depths) && depths.length ? depths : [0, 0.25, 0.75, 1.5];
    return list.map((d) => {
      const depth_m = d > 0 && d !== Infinity ? d : 0, s = sampleAt(x, z, depth_m, surfaceMaterial);
      return { depth_m, ...s };
    });
  }

  function zones() {
    return units.map((U) => ({
      id: U.id, name: U.name, description: U.description, center: [U.center[0], U.center[1]], radius_m: U.radius_m,
      nasa_sources: U.nasa_sources.slice(),
      expected_depth_strata: { surface_0m: normalizeFractions(toObj(U.surf)), subsurface_0_5m: normalizeFractions(toObj(U.sub)), deep_1_5m: normalizeFractions(toObj(U.deep)) },
    }));
  }

  /**
   * Samples on a square grid of at most 25 x 25 over `bbox` [x0, z0, x1, z1],
   * or over a square of half side `radius_m` (default 500 m) round `pos`. The
   * step is widened as needed to keep within 25 a side. Hotspots: the five
   * richest cells in `mineral`, or without one the five that stand furthest
   * above the grid's own mean in any mineral but plain basalt.
   */
  function regionalGrid({ pos, radius_m, bbox, step_m, depth_m = 0.5, mineral = null } = {}) {
    let x0, z0, x1, z1;
    if (Array.isArray(bbox) && bbox.length === 4 && bbox.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      x0 = Math.min(bbox[0], bbox[2]); x1 = Math.max(bbox[0], bbox[2]); z0 = Math.min(bbox[1], bbox[3]); z1 = Math.max(bbox[1], bbox[3]);
    } else if (pos === undefined && !(radius_m > 0 && radius_m !== Infinity)) {
      [x0, z0, x1, z1] = site === 'jezero' ? [-10000, -7000, 6000, 5000]
        : site === 'korolev' ? [-16000, -26000, 8000, 8000]
          : [-6000, -6000, 6000, 6000];
    } else {
      const cx = finite(Array.isArray(pos) ? pos[0] : pos?.x, 0), cz = finite(Array.isArray(pos) ? pos[1] : pos?.z, 0);
      const r = radius_m > 0 && radius_m !== Infinity ? Math.min(radius_m, 50000) : 500;
      x0 = cx - r; x1 = cx + r; z0 = cz - r; z1 = cz + r;
    }
    const span = Math.max(x1 - x0, z1 - z0), minStep = span / (GRID_MAX - 1);
    let step = step_m > 0 && step_m !== Infinity ? Math.max(step_m, minStep) : minStep;
    if (!(step > 0)) step = 1;
    const count_x = Math.min(GRID_MAX, Math.floor((x1 - x0) / step + 1e-9) + 1), count_z = Math.min(GRID_MAX, Math.floor((z1 - z0) / step + 1e-9) + 1);
    const depth = depth_m > 0 && depth_m !== Infinity ? depth_m : 0;
    const filter = typeof mineral === 'string' && MINERAL_KEYS.includes(mineral) ? mineral : null;
    const round4 = (v) => Math.round(v * 10000) / 10000;
    const compactFractions = (f) => {
      const out = {};
      let rem = 10000, big = MINERAL_KEYS[0], bv = -1;
      for (const k of MINERAL_KEYS) {
        const n = Math.round((f[k] ?? 0) * 10000);
        out[k] = n;
        rem -= n;
        if (n > bv) { bv = n; big = k; }
      }
      out[big] = Math.max(0, out[big] + rem);
      for (const k of MINERAL_KEYS) out[k] /= 10000;
      return out;
    };
    const cells = [];
    for (let j = 0; j < count_z; j++) for (let i = 0; i < count_x; i++) {
      const x = x0 + i * step, z = z0 + j * step, s = sampleAt(x, z, depth);
      const fr = compactFractions(s.fractions);
      cells.push({ x, z, zone: s.zone, dominant: s.dominant, value: fr[filter || s.dominant],
        bulk_density_kg_m3: Math.round(s.bulk_density_kg_m3 * 10) / 10, fractions: fr });
    }
    let ranked;
    if (filter) {
      ranked = cells.map((c, i) => ({ i, score: c.fractions[filter], mineral: filter }));
    } else {
      const mean = new Float64Array(NK);
      for (const c of cells) for (let k = 0; k < NK; k++) mean[k] += c.fractions[MINERAL_KEYS[k]] / cells.length;
      ranked = cells.map((c, i) => {
        let score = -Infinity, m = MINERAL_KEYS[1];
        for (let k = 1; k < NK; k++) { const key = MINERAL_KEYS[k], d = c.fractions[key] - mean[k]; if (d > score) { score = d; m = key; } }
        return { i, score, mineral: m };
      });
    }
    ranked.sort((p, q) => q.score - p.score || p.i - q.i);
    const hotspots = ranked.slice(0, 5).map(({ i, score, mineral: m }) => {
      const c = cells[i];
      return { x: c.x, z: c.z, mineral: m, fraction: c.fractions[m], zone: c.zone, score: round4(score) };
    });
    return { origin: [x0, z0], count_x, count_z, step_m: step, depth_m: depth, filter_mineral: filter, cells, hotspots };
  }

  return { site, sampleAt, profileAt, zones, regionalGrid };
}

/** The mineral map from the site alone, without a height model: the units in place, the ice edge as mapped. */
export function createSiteMineralMap(siteId) {
  return createMineralMap(siteId, null, null);
}
