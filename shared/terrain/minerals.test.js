// The mineral map and the resource contract: mass is conserved, the map is
// pure, and the units lie where the orbital and rover data put them.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MINERAL_KEYS, MINERALS, emptyOre, isMineralKey, normalizeFractions, bulkDensityOf, oreMassKg, oreFractions, oreFromVolume,
  addOre, scaleOre, subtractOre, takeOreShare, sanitizeOre, defaultFractionsForMaterial, defaultOreForSoil, oreSummary,
} from '../resources.js';
import * as materials from '../materials.js';
import { createMineralMap, createSiteMineralMap } from './minerals.js';
import { strataAtDepth, makeColumn, COL_UNITS } from './strata.js';
import { loadTerrainModel } from './node.js';
import { terrainProvider, testTerrain } from '../sim/terrain.js';

const KEYS = ['regolith_basalt', 'clay_phyllosilicate', 'carbonate', 'hydrated_silica', 'water_ice', 'iron_oxide', 'trace_metals'];
const sum = (o) => KEYS.reduce((s, k) => s + o[k], 0);
const clean = (o, msg) => {
  assert.deepEqual(Object.keys(o).sort(), [...KEYS].sort(), msg);
  for (const k of KEYS) assert.ok(Number.isFinite(o[k]) && o[k] >= 0, `${msg}: ${k} = ${o[k]}`);
};
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);

const J = {
  delta: [-4200, -1200], carb: [-5800, -4800], seitah: [-1400, 600], maaz: [3500, 1500], origin: [0, 0], base: [-650, -1280],
  neretva: [-9800, 200], rim: [-13500, -3000],
};
const K = { dome: [-13496, -24073], dome2: [-5000, -10000], apron: [0, 0], floor: [1800, -400], base: [1610, -650], rim: [8000, 8000] };

const models = { jezero: await loadTerrainModel('jezero'), korolev: await loadTerrainModel('korolev') };
const sample = (site, p, d = 0, mat = null) => models[site].minerals.sampleAt(p[0], p[1], d, mat);

// ---------------------------------------------------------------------------
// The contract

test('resources: seven canonical minerals, one registry, re-exported from materials.js', () => {
  assert.deepEqual([...MINERAL_KEYS], KEYS);
  assert.ok(Object.isFrozen(MINERAL_KEYS) && Object.isFrozen(MINERALS));
  assert.deepEqual(Object.keys(MINERALS), KEYS);
  for (const k of KEYS) {
    const m = MINERALS[k];
    assert.equal(m.id, k);
    for (const f of ['name', 'formula', 'color']) assert.equal(typeof m[f], 'string');
    for (const f of ['bulk_density', 'grain_density', 'bound_h2o_frac']) assert.ok(Number.isFinite(m[f]) && m[f] >= 0);
    assert.ok(Object.isFrozen(m));
  }
  assert.equal(MINERALS.regolith_basalt.bulk_density, 1550);
  assert.equal(MINERALS.clay_phyllosilicate.bound_h2o_frac, 0.08);
  assert.equal(MINERALS.water_ice.grain_density, 917);
  assert.equal(MINERALS.iron_oxide.grain_density, 5150);
  assert.equal(MINERALS.trace_metals.bound_h2o_frac, 0);
  for (const name of ['MINERAL_KEYS', 'MINERALS', 'emptyOre', 'normalizeFractions', 'bulkDensityOf', 'oreMassKg', 'oreFractions', 'oreFromVolume',
    'addOre', 'scaleOre', 'subtractOre', 'takeOreShare', 'sanitizeOre', 'defaultFractionsForMaterial', 'defaultOreForSoil', 'oreSummary']) {
    assert.equal(materials[name], { MINERAL_KEYS, MINERALS, emptyOre, normalizeFractions, bulkDensityOf, oreMassKg, oreFractions, oreFromVolume,
      addOre, scaleOre, subtractOre, takeOreShare, sanitizeOre, defaultFractionsForMaterial, defaultOreForSoil, oreSummary }[name], name);
  }
  assert.ok(materials.MATERIALS.steel, 'the part materials are still there');
  assert.ok(isMineralKey('carbonate') && !isMineralKey('steel') && !isMineralKey('toString') && !isMineralKey(null));
  assert.deepEqual(emptyOre(), Object.fromEntries(KEYS.map((k) => [k, 0])));
});

test('resources: fractions normalise to exactly one and never go wrong', () => {
  const junk = [null, undefined, {}, { water_ice: NaN }, { carbonate: -3 }, { iron_oxide: Infinity }, 'x', 42];
  for (const j of junk) { const f = normalizeFractions(j); clean(f, String(j)); near(sum(f), 1, 1e-15, 'fallback sums to 1'); assert.ok(f.regolith_basalt > 0.5); }
  const f = normalizeFractions({ carbonate: 2, water_ice: 6, iron_oxide: -1, steel: 99 });
  assert.equal(f.carbonate, 0.25); assert.equal(f.water_ice, 0.75); assert.equal(f.iron_oxide, 0);
  let exact = 0;
  for (let i = 1; i <= 300; i++) {
    const raw = {};
    KEYS.forEach((k, j) => { raw[k] = ((i * 7919 + j * 104729) % 1000) / 37; });
    const g = normalizeFractions(raw);
    clean(g, 'random'); near(sum(g), 1, 4.5e-16, 'sum');
    if (sum(g) === 1) exact++;
  }
  assert.equal(exact, 300, 'the rounding residual is settled to the bit');
});

test('resources: bulk density is the harmonic mix', () => {
  assert.equal(bulkDensityOf({ water_ice: 1 }), 920);
  near(bulkDensityOf({ regolith_basalt: 0.5, water_ice: 0.5 }), 1 / (0.5 / 1550 + 0.5 / 920), 1e-9, 'half and half');
  for (const m of ['dust', 'loose', 'regolith', 'ice_cemented', 'ice', 'rock', 'graded', 'paved', 'nonsense']) {
    const f = defaultFractionsForMaterial(m);
    clean(f, m); near(sum(f), 1, 1e-15, m);
    const rho = bulkDensityOf(f);
    assert.ok(rho > 900 && rho < 2300, `${m}: ${rho}`);
  }
  assert.ok(defaultFractionsForMaterial('ice').water_ice > 0.85);
  assert.ok(defaultFractionsForMaterial('dust').iron_oxide > defaultFractionsForMaterial('rock').iron_oxide);
});

test('resources: mass is conserved through every operation', () => {
  for (const [v, mat] of [[0.37, 'regolith'], [2.5, 'ice'], [1e-6, 'dust'], [123.456, 'ice_cemented']]) {
    const f = defaultFractionsForMaterial(mat), ore = oreFromVolume(v, f), m = v * bulkDensityOf(f);
    clean(ore, mat);
    near(oreMassKg(ore), m, m * 1e-15, `oreFromVolume ${mat}`);
    for (const k of KEYS) near(ore[k], m * f[k], m * 1e-12, k);
    const fr = oreFractions(ore);
    for (const k of KEYS) near(fr[k], f[k], 1e-12, 'fractions back');
  }
  assert.equal(oreMassKg(oreFromVolume(-4, null)), 0);
  assert.equal(oreMassKg(oreFromVolume(NaN, null)), 0);
  assert.equal(oreFractions(emptyOre()), null);
  assert.equal(oreMassKg(null), 0);

  const a = oreFromVolume(1.3, defaultFractionsForMaterial('dust')), b = oreFromVolume(0.4, defaultFractionsForMaterial('ice'));
  const ab = addOre(a, b);
  near(oreMassKg(ab), oreMassKg(a) + oreMassKg(b), 1e-9, 'add');
  assert.deepEqual(addOre(null, undefined), emptyOre());
  assert.deepEqual(addOre(a, null), { ...a });
  const back = subtractOre(ab, b);
  for (const k of KEYS) near(back[k], a[k], 1e-9, 'subtract ' + k);
  const neg = subtractOre(b, ab);
  for (const k of KEYS) assert.equal(neg[k], 0, 'never below zero');
  near(oreMassKg(scaleOre(a, 2.5)), 2.5 * oreMassKg(a), 1e-9, 'scale');
  assert.deepEqual(scaleOre(a, -1), emptyOre());
  assert.deepEqual(scaleOre(null, 3), emptyOre());

  for (const share of [0, 1e-9, 0.1, 1 / 3, 0.5, 0.7071, 0.999999, 1, -2, 7, NaN]) {
    for (const ore of [a, b, ab, { water_ice: 1e-300, carbonate: 5e15 }]) {
      const { taken, remaining } = takeOreShare(ore, share);
      clean(taken, 'taken'); clean(remaining, 'remaining');
      for (const k of KEYS) assert.equal(taken[k] + remaining[k], ore[k] ?? 0, `share ${share} ${k}: exact`);
    }
  }
  assert.deepEqual(takeOreShare(a, 1).remaining, emptyOre());
  assert.deepEqual(takeOreShare(a, 0).taken, emptyOre());

  assert.equal(sanitizeOre(null), null);
  assert.equal(sanitizeOre({ carbonate: -1, water_ice: NaN }), null);
  assert.deepEqual(sanitizeOre({ carbonate: 4, water_ice: -1, extra: 9 }), { ...emptyOre(), carbonate: 4 });
});

test('resources: legacy [dust, regolith] loads keep their 1500 kg/m3 mass', () => {
  for (const soil of [[0, 0], [1, 0], [0, 1], [0.25, 0.75], [3.1, 0.07], [12, 40]]) {
    const ore = defaultOreForSoil(soil);
    clean(ore, JSON.stringify(soil));
    assert.equal(oreMassKg(ore), 1500 * (soil[0] + soil[1]), JSON.stringify(soil));
  }
  assert.ok(defaultOreForSoil([1, 0]).iron_oxide > defaultOreForSoil([0, 1]).iron_oxide, 'dust carries the ferric oxide');
  assert.deepEqual(defaultOreForSoil(null), emptyOre());
  assert.deepEqual(defaultOreForSoil([NaN, -2]), emptyOre());
});

test('resources: summary splits free and bound water', () => {
  const s = oreSummary({ ...emptyOre(), water_ice: 10, clay_phyllosilicate: 100, hydrated_silica: 50, regolith_basalt: 840 });
  assert.equal(s.total_kg, 1000);
  assert.equal(s.dominant, 'regolith_basalt');
  assert.equal(s.free_h2o_kg, 10);
  near(s.bound_h2o_kg, 100 * 0.08 + 50 * 0.06 + 840 * 0.005, 1e-9, 'bound');
  near(s.extractable_h2o_kg, s.free_h2o_kg + s.bound_h2o_kg, 1e-12, 'extractable');
  near(sum(s.fractions), 1, 1e-15, 'fractions');
  assert.deepEqual(oreSummary(null), { total_kg: 0, dominant: null, fractions: null, free_h2o_kg: 0, bound_h2o_kg: 0, extractable_h2o_kg: 0 });
});

// ---------------------------------------------------------------------------
// Strata

test('strata: depth bands, overburden and the column bed at depth', () => {
  const col = makeColumn(2021);
  const at = (d) => strataAtDepth(120, -340, d, col, 31, 12);
  assert.equal(at(0).depth_band, 'surface_dust');
  assert.equal(at(0.2).depth_band, 'shallow_regolith');
  assert.equal(at(0.6).depth_band, 'subsurface_strata');
  assert.equal(at(1.2).depth_band, 'deep_unit');
  assert.equal(at(0).overburden_weight, 1); assert.equal(at(0.05).overburden_weight, 1); assert.equal(at(0.55).overburden_weight, 0);
  assert.equal(at(0.08).subsurface_factor, 0); assert.equal(at(0.65).subsurface_factor, 1);
  let prevO = 2, prevS = -1;
  for (let d = 0; d <= 1; d += 0.01) {
    const s = at(d);
    assert.ok(s.overburden_weight <= prevO && s.subsurface_factor >= prevS, 'monotone with depth');
    prevO = s.overburden_weight; prevS = s.subsurface_factor;
    assert.ok(Number.isInteger(s.layer_index) && s.layer_index >= 0 && s.layer_index < COL_UNITS);
    assert.equal(s.hardness, col.hard[s.layer_index]); assert.equal(s.tone, col.tone[s.layer_index]);
  }
  for (const bad of [NaN, -3, Infinity]) assert.equal(at(bad).depth_m, 0);
  // A bed 2.5 m thick: going down 10 m crosses at least three.
  const seen = new Set();
  for (let d = 0; d < 10; d += 0.5) seen.add(at(d).layer_index);
  assert.ok(seen.size >= 3);
});

// ---------------------------------------------------------------------------
// The map

test('minerals: clean fractions everywhere, on both sites, at every depth', () => {
  const depths = [0, 0.03, 0.1, 0.25, 0.5, 0.8, 1.5, 3, -1, NaN];
  for (const site of ['jezero', 'korolev']) {
    for (const mm of [models[site].minerals, createSiteMineralMap(site)]) {
      let n = 0;
      for (let i = -6; i <= 6; i++) for (let j = -6; j <= 6; j++) {
        const x = i * 3700 + 13, z = j * 4100 - 7;
        for (const d of depths) {
          const s = mm.sampleAt(x, z, d);
          clean(s.fractions, `${site} ${x},${z},${d}`);
          assert.equal(sum(s.fractions), 1, 'sum');
          assert.ok(s.bulk_density_kg_m3 > 900 && s.bulk_density_kg_m3 < 2300, `density ${s.bulk_density_kg_m3}`);
          assert.ok(KEYS.includes(s.dominant) && s.fractions[s.dominant] === Math.max(...KEYS.map((k) => s.fractions[k])));
          assert.ok(mm.zones().some((zn) => zn.id === s.zone), s.zone);
          assert.ok(s.overburden_frac >= 0 && s.overburden_frac <= 1);
          assert.ok(['surface_dust', 'shallow_regolith', 'subsurface_strata', 'deep_unit'].includes(s.depth_band));
          n++;
        }
      }
      assert.ok(n > 1500);
    }
  }
  for (const mat of ['dust', 'loose', 'regolith', 'ice_cemented', 'rock', 'ice', 'graded', 'paved', 'bogus', null]) {
    clean(sample('jezero', J.base, 0, mat).fractions, String(mat));
  }
  const odd = models.jezero.minerals.sampleAt(NaN, Infinity, 0);
  clean(odd.fractions, 'non-finite point');
});

test('minerals: Korolev ice dome >> apron > floor >> anywhere at Jezero', () => {
  const ice = (site, p, d) => sample(site, p, d).fractions.water_ice;
  for (const d of [0, 0.5, 1.5]) {
    const dome = Math.min(ice('korolev', K.dome, d), ice('korolev', K.dome2, d));
    const apron = ice('korolev', K.apron, d), floor = ice('korolev', K.floor, d);
    assert.ok(dome > 1.4 * apron, `dome ${dome} vs apron ${apron} at ${d} m`);
    assert.ok(apron > floor * 1.3, `apron ${apron} vs floor ${floor} at ${d} m`);
    let jezMax = 0;
    for (let i = -10; i <= 10; i++) for (let j = -10; j <= 10; j++) jezMax = Math.max(jezMax, ice('jezero', [i * 1900 - 50, j * 1700 + 30], d));
    for (const p of Object.values(J)) jezMax = Math.max(jezMax, ice('jezero', p, d));
    assert.ok(jezMax < 0.03, `Jezero is dry: ${jezMax}`);
    assert.ok(dome > 10 * jezMax, `dome ${dome} vs Jezero ${jezMax}`);
    assert.ok(floor > 10 * jezMax || d === 0 && floor > 5 * jezMax, `floor ${floor} vs Jezero ${jezMax} at ${d} m`);
  }
  // The figures the units are set to.
  const s0 = ice('korolev', K.dome, 0), s4 = ice('korolev', K.dome, 0.4);
  assert.ok(s0 >= 0.74 && s0 <= 0.86, `dome surface ${s0}`);
  assert.ok(s4 >= 0.87 && s4 <= 0.95, `dome at 0.4 m ${s4}`);
  const a0 = ice('korolev', K.apron, 0), a4 = ice('korolev', K.apron, 0.4);
  assert.ok(a0 >= 0.12 && a0 <= 0.28 && a4 >= 0.42 && a4 <= 0.64, `apron ${a0} -> ${a4}`);
  const f0 = ice('korolev', K.floor, 0), f5 = ice('korolev', K.floor, 0.5);
  assert.ok(f0 >= 0.05 && f0 <= 0.13 && f5 >= 0.2 && f5 <= 0.33, `floor ${f0} -> ${f5}`);
  assert.equal(sample('korolev', K.dome).zone, 'korolev_ice_dome');
  assert.equal(sample('korolev', K.dome2).zone, 'korolev_ice_dome');
  assert.equal(sample('korolev', K.apron).zone, 'korolev_ice_apron');
  assert.equal(sample('korolev', K.floor).zone, 'korolev_floor_plains');
  assert.equal(sample('korolev', K.base).zone, 'korolev_floor_plains', 'the base flat is diggable floor');
  assert.equal(sample('korolev', K.rim).zone, 'korolev_crater_rim');
  assert.equal(sample('korolev', K.dome, 0.5).dominant, 'water_ice');
});

test('minerals: Jezero units where CRISM and Perseverance put them', () => {
  for (const d of [0, 0.5, 1.5]) {
    const delta = sample('jezero', J.delta, d).fractions, maaz = sample('jezero', J.maaz, d).fractions;
    const carb = sample('jezero', J.carb, d).fractions, seitah = sample('jezero', J.seitah, d).fractions;
    assert.ok(delta.clay_phyllosilicate > 3 * maaz.clay_phyllosilicate, `delta clay ${delta.clay_phyllosilicate} vs ${maaz.clay_phyllosilicate} at ${d}`);
    assert.ok(delta.hydrated_silica > 3 * maaz.hydrated_silica, `delta silica at ${d}`);
    assert.ok(carb.carbonate > 5 * maaz.carbonate, `margin carbonate ${carb.carbonate} vs ${maaz.carbonate} at ${d}`);
    assert.ok(seitah.trace_metals > 1.4 * maaz.trace_metals, `Seitah trace metals ${seitah.trace_metals} vs ${maaz.trace_metals} at ${d}`);
    assert.ok(seitah.regolith_basalt > 0.55 && seitah.regolith_basalt > delta.regolith_basalt + 0.15 && seitah.regolith_basalt > carb.regolith_basalt + 0.15);
    assert.ok(seitah.carbonate > 2 * maaz.carbonate, 'altered olivine carries carbonate');
    assert.ok(delta.water_ice < 0.015 && carb.water_ice < 0.01 && maaz.water_ice < 0.01);
  }
  const sub = (p) => sample('jezero', p, 0.5).fractions;
  assert.ok(sub(J.delta).clay_phyllosilicate >= 0.34 && sub(J.delta).clay_phyllosilicate <= 0.5);
  assert.ok(sub(J.delta).hydrated_silica >= 0.15 && sub(J.delta).hydrated_silica <= 0.27);
  assert.ok(sub(J.carb).carbonate >= 0.36 && sub(J.carb).carbonate <= 0.52);
  assert.ok(sub(J.seitah).trace_metals >= 0.06 && sub(J.seitah).trace_metals <= 0.11);
  assert.ok(sub(J.maaz).regolith_basalt >= 0.58 && sub(J.maaz).regolith_basalt <= 0.74);
  assert.equal(sample('jezero', J.delta, 0.5).dominant, 'clay_phyllosilicate');
  assert.equal(sample('jezero', J.carb, 0.5).dominant, 'carbonate');
  const zone = (p) => sample('jezero', p).zone;
  assert.equal(zone(J.delta), 'western_delta_fan');
  assert.equal(zone(J.carb), 'marginal_carbonate_unit');
  assert.equal(zone(J.seitah), 'seitah_olivine_cumulate');
  assert.equal(zone(J.maaz), 'maaz_basalt_floor');
  assert.equal(zone(J.origin), 'maaz_basalt_floor');
  assert.equal(zone(J.base), 'maaz_basalt_floor');
  assert.equal(zone(J.neretva), 'neretva_vallis_inlet');
  assert.equal(zone(J.rim), 'jezero_crater_rim');
  // Jezero's water is bound in its clays and silica, not free.
  const s = oreSummary(oreFromVolume(1, sub(J.delta)));
  assert.ok(s.bound_h2o_kg > 2 * s.free_h2o_kg, `bound ${s.bound_h2o_kg} free ${s.free_h2o_kg}`);
});

test('minerals: digging goes through the ferric dust into the unit', () => {
  const cases = [['jezero', J.delta, 'clay_phyllosilicate'], ['jezero', J.carb, 'carbonate'], ['jezero', J.maaz, 'regolith_basalt'],
    ['korolev', K.apron, 'water_ice'], ['korolev', K.floor, 'water_ice'], ['korolev', K.base, 'water_ice'], ['korolev', K.dome, 'water_ice']];
  for (const [site, p, native] of cases) {
    const [s0, s5, s15] = [0, 0.5, 1.5].map((d) => sample(site, p, d).fractions);
    assert.ok(s0.iron_oxide > s5.iron_oxide && s5.iron_oxide > s15.iron_oxide, `${site} ${p}: iron ${s0.iron_oxide} > ${s5.iron_oxide} > ${s15.iron_oxide}`);
    assert.ok(s0[native] < s5[native] && s5[native] < s15[native], `${site} ${p}: ${native} ${s0[native]} < ${s5[native]} < ${s15[native]}`);
  }
  // Drift shows more mantle than a slab; the mantle is gone by a quarter metre.
  const dustTop = sample('jezero', J.maaz, 0, 'dust').fractions.iron_oxide, pavedTop = sample('jezero', J.maaz, 0, 'paved').fractions.iron_oxide;
  assert.ok(dustTop > pavedTop + 0.02, `${dustTop} vs ${pavedTop}`);
  assert.equal(sample('jezero', J.maaz, 0.3, 'dust').fractions.iron_oxide, sample('jezero', J.maaz, 0.3, 'paved').fractions.iron_oxide);
  const prof = models.korolev.minerals.profileAt(K.apron[0], K.apron[1]);
  assert.deepEqual(prof.map((r) => r.depth_m), [0, 0.25, 0.75, 1.5]);
  assert.deepEqual(prof.map((r) => r.depth_band), ['surface_dust', 'shallow_regolith', 'subsurface_strata', 'deep_unit']);
  for (let i = 1; i < prof.length; i++) assert.ok(prof[i].fractions.water_ice > prof[i - 1].fractions.water_ice);
  for (const r of prof) assert.deepEqual(r.fractions, sample('korolev', K.apron, r.depth_m).fractions);
});

test('minerals: pure; same answers in any order, from any instance', async () => {
  const pts = [];
  for (let i = 0; i < 60; i++) pts.push([((i * 7907) % 30000) - 15000, ((i * 3571) % 26000) - 13000, (i % 7) * 0.31]);
  for (const site of ['jezero', 'korolev']) {
    const a = pts.map(([x, z, d]) => models[site].minerals.sampleAt(x, z, d));
    const b = pts.slice().reverse().map(([x, z, d]) => models[site].minerals.sampleAt(x, z, d)).reverse();
    assert.deepEqual(a, b);
    const other = createMineralMap(site, models[site].field, models[site].meta);
    assert.deepEqual(pts.map(([x, z, d]) => other.sampleAt(x, z, d)), a);
    const s1 = createSiteMineralMap(site), s2 = createSiteMineralMap(site);
    const sa = pts.map(([x, z, d]) => s1.sampleAt(x, z, d));
    s2.regionalGrid({ pos: [1000, 1000], radius_m: 3000 });
    assert.deepEqual(pts.slice().reverse().map(([x, z, d]) => s2.sampleAt(x, z, d)).reverse(), sa);
  }
  // Asking the mineral map leaves the ground as it was: the model's version is the one a fresh model gives.
  const v = models.jezero.version;
  for (let i = 0; i < 200; i++) models.jezero.minerals.sampleAt(i * 37, -i * 53, 0.5);
  assert.equal(models.jezero.version, v);
});

test('minerals: the site-only map knows Jezero from Korolev without a height model', () => {
  const j = createSiteMineralMap('jezero'), k = createSiteMineralMap('korolev');
  assert.equal(j.site, 'jezero'); assert.equal(k.site, 'korolev');
  assert.equal(k.sampleAt(...K.dome, 0.5).zone, 'korolev_ice_dome');
  assert.equal(k.sampleAt(...K.apron, 0).zone, 'korolev_ice_apron', 'the origin lies just off the mapped toe');
  assert.equal(k.sampleAt(...K.base, 0).zone, 'korolev_floor_plains');
  assert.ok(k.sampleAt(...K.dome, 0.5).fractions.water_ice > 0.88);
  assert.ok(k.sampleAt(...K.apron, 0.5).fractions.water_ice > 0.4);
  assert.ok(j.sampleAt(...J.delta, 0.5).fractions.clay_phyllosilicate > 0.34);
  assert.ok(j.sampleAt(...J.carb, 0.5).fractions.carbonate > 0.36);
  for (const p of Object.values(J)) assert.ok(j.sampleAt(...p, 1.5).fractions.water_ice < 0.03);
  // Close to the full model: the units are placed by the site frame, not the heights.
  for (const [site, P] of [['jezero', J], ['korolev', K]]) {
    const lite = createSiteMineralMap(site);
    for (const [name, p] of Object.entries(P)) {
      if (name === 'rim' || name === 'neretva') continue;   // the full model reads the rim from the heights as well
      const full = sample(site, p, 0.5), l = lite.sampleAt(p[0], p[1], 0.5);
      assert.equal(l.zone, full.zone, `${site} ${name}`);
      for (const key of KEYS) near(l.fractions[key], full.fractions[key], 0.05, `${site} ${name} ${key}`);
    }
  }
  const plain = createSiteMineralMap('elsewhere');
  clean(plain.sampleAt(10, 20, 0.5).fractions, 'unknown site');
  assert.equal(plain.zones().length, 1);
});

test('minerals: zones describe the units', () => {
  for (const site of ['jezero', 'korolev']) {
    const zs = models[site].minerals.zones();
    const ids = zs.map((z) => z.id);
    assert.deepEqual(ids.slice().sort(), (site === 'jezero'
      ? ['jezero_crater_rim', 'maaz_basalt_floor', 'marginal_carbonate_unit', 'neretva_vallis_inlet', 'seitah_olivine_cumulate', 'western_delta_fan']
      : ['korolev_crater_rim', 'korolev_floor_plains', 'korolev_ice_apron', 'korolev_ice_dome']).sort());
    for (const z of zs) {
      assert.equal(typeof z.name, 'string'); assert.equal(typeof z.description, 'string');
      assert.ok(Array.isArray(z.center) && z.center.length === 2 && z.radius_m > 0);
      assert.ok(z.nasa_sources.length > 0);
      for (const key of ['surface_0m', 'subsurface_0_5m', 'deep_1_5m']) { clean(z.expected_depth_strata[key], z.id + key); near(sum(z.expected_depth_strata[key]), 1, 1e-15, key); }
    }
    zs[0].center[0] = 1e9;
    assert.notEqual(models[site].minerals.zones()[0].center[0], 1e9, 'a copy');
  }
  const dome = models.korolev.minerals.zones().find((z) => z.id === 'korolev_ice_dome');
  assert.deepEqual(dome.center, [-13496, -24073]);
});

test('minerals: regional grid stays within 25 x 25 and finds the deposits', () => {
  const mm = models.jezero.minerals;
  const big = mm.regionalGrid({ bbox: [-9000, -6000, 4000, 3000], step_m: 10 });
  assert.ok(big.count_x <= 25 && big.count_z <= 25 && big.cells.length === big.count_x * big.count_z);
  assert.equal(big.count_x, 25);
  assert.ok(big.step_m >= 13000 / 24 - 1e-9);
  assert.deepEqual(big.origin, [-9000, -6000]);
  assert.equal(big.depth_m, 0.5); assert.equal(big.filter_mineral, null);
  assert.equal(big.hotspots.length, 5);
  for (const c of big.cells) { clean(c.fractions, 'cell'); assert.ok(c.x >= -9000 && c.x <= 4000 + 1e-6 && c.z >= -6000 && c.z <= 3000 + 1e-6); }

  const small = mm.regionalGrid({ pos: [-650, -1280], radius_m: 100, step_m: 50 });
  assert.equal(small.count_x, 5); assert.equal(small.count_z, 5); assert.equal(small.step_m, 50);
  const def = mm.regionalGrid();
  assert.ok(def.cells.length <= 625 && def.cells.length > 1);
  const point = mm.regionalGrid({ bbox: [10, 10, 10, 10] });
  assert.equal(point.cells.length, 1);
  const huge = mm.regionalGrid({ pos: { x: 0, z: 0 }, radius_m: 1e9, step_m: 1 });
  assert.ok(huge.cells.length <= 625);

  // Carbonate: the richest cells lie in the margin unit, richer than any floor cell.
  const carb = mm.regionalGrid({ bbox: [-9000, -6000, 4000, 3000], mineral: 'carbonate' });
  assert.equal(carb.filter_mineral, 'carbonate');
  const vals = carb.cells.map((c) => c.value).sort((a, b) => b - a);
  assert.deepEqual(carb.hotspots.map((h) => h.fraction), vals.slice(0, 5));
  for (const h of carb.hotspots) { assert.equal(h.mineral, 'carbonate'); assert.equal(h.zone, 'marginal_carbonate_unit'); }
  for (const c of carb.cells) assert.equal(c.value, c.fractions.carbonate);
  const clay = mm.regionalGrid({ bbox: [-9000, -6000, 4000, 3000], mineral: 'clay_phyllosilicate' });
  assert.ok(clay.hotspots.some((h) => h.zone === 'western_delta_fan' || h.zone === 'neretva_vallis_inlet'));
  const kor = models.korolev.minerals.regionalGrid({ bbox: [-20000, -30000, 6000, 4000], mineral: 'water_ice', depth_m: 0.5 });
  for (const h of kor.hotspots) { assert.equal(h.zone, 'korolev_ice_dome'); assert.ok(h.fraction > 0.88); }
  assert.equal(mm.regionalGrid({ mineral: 'unobtainium' }).filter_mineral, null);
  // The same grid twice is the same grid.
  assert.deepEqual(mm.regionalGrid({ bbox: [-9000, -6000, 4000, 3000], mineral: 'carbonate' }), carb);
});

test('minerals: on the model, on its provider, and kept by the engine', () => {
  for (const site of ['jezero', 'korolev']) {
    const m = models[site];
    assert.equal(m.minerals.site, site);
    const p = m.provider();
    assert.equal(p.minerals, m.minerals);
    const checked = terrainProvider(p);
    assert.equal(checked.minerals, m.minerals);
    assert.equal(typeof checked.minerals.sampleAt, 'function');
  }
  assert.equal('minerals' in terrainProvider(testTerrain()), false);
  assert.equal('minerals' in terrainProvider({ ...testTerrain(), minerals: { nope: 1 } }), false);
  const lite = createSiteMineralMap('korolev');
  assert.equal(terrainProvider({ ...testTerrain(), minerals: lite }).minerals, lite);
});
