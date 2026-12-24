import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { billOfMaterials, computeDesign, computePart, expandParts, validateDesign } from './design.js';
import './v3/compat.js';   // computeDesign reads adf/1 designs through this
import { FLUIDS, ISRU_APPARATUS, MATERIALS } from './materials.js';
import { packCargo } from './packer.js';
import {
  APPARATUS_TYPES, MOLAR_MASS as M, REFINING_RECIPES, apparatusRecipes, computeRefiningBatch,
  recipeSummary, recipesProducing, validateMassConservation,
} from './refining.js';
import {
  FEEDSTOCKS, JEZERO_BULK_ORE_FRACTIONS, MATERIAL_FABRICATION, RAW_ORES, REFINED_FLUIDS, RESOURCES,
  designBillOfMaterials, isFeedstock, isFluid, isRawOre, isSolidResource, oreFromSoil, resourceDensity,
  stockMass_kg, stockVolume_m3,
} from './resources.js';
import { machineModel } from './sim/model.js';
import { massOf } from './sim/soil.js';

const total = (map) => Object.values(map).reduce((a, b) => a + b, 0);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} != ${b} (tol ${tol})`);

// ---------- recipes ----------

test('every recipe conserves mass to 1e-12 per batch and at scale', () => {
  for (const [id, r] of Object.entries(REFINING_RECIPES)) {
    const inKg = total(r.inputs) + r.atmosphere_kg, outKg = total(r.outputs) + total(r.vented);
    assert.ok(Math.abs(inKg - outKg) < 1e-12, `${id}: ${inKg} in, ${outKg} out`);
    assert.ok(validateMassConservation(r).ok, id);
    const run = computeRefiningBatch(id, 37.5);
    near(total(run.inputs_kg) + run.atmosphere_kg, total(run.outputs_kg) + total(run.vented_kg), 1e-10, id);
  }
});

test('recipes use known resources, run on known apparatus and have a useful primary output', () => {
  for (const [id, r] of Object.entries(REFINING_RECIPES)) {
    assert.ok(APPARATUS_TYPES.includes(r.apparatus), id);
    for (const k of [...Object.keys(r.inputs), ...Object.keys(r.outputs)]) assert.ok(RESOURCES[k], `${id}: ${k}`);
    assert.ok(r.outputs[r.primary] > 0 && !RESOURCES[r.primary].inert, id);
    assert.ok(Object.values({ ...r.inputs, ...r.outputs, ...r.vented }).every((kg) => kg > 0), id);
    assert.ok(apparatusRecipes(r.apparatus).includes(id));
    assert.ok(recipesProducing(r.primary).includes(id));
    assert.equal(recipeSummary(id).mass_balanced, true);
  }
  assert.deepEqual(APPARATUS_TYPES, Object.keys(ISRU_APPARATUS));
  for (const type of APPARATUS_TYPES) assert.ok(apparatusRecipes(type).length > 0, type);
  assert.equal(recipeSummary('nope'), null);
});

test('every resource a plant can make has a recipe and no recipe makes raw ore', () => {
  for (const [key, row] of Object.entries(RESOURCES)) {
    assert.equal(recipesProducing(key).length > 0, row.isru_producible, key);
  }
  assert.deepEqual(recipesProducing('methane'), ['sabatier']);
  assert.deepEqual(recipesProducing('polymer_hdpe'), ['synthesize_polymer']);
  assert.deepEqual(recipesProducing('water').slice(0, 3), ['extract_water_ice', 'extract_water_clay', 'extract_water_silica']);
});

test('the published specific energies hold', () => {
  const perPrimary = {
    co2_capture: 2.8, moxie_o2: 30, extract_water_ice: 1, extract_water_clay: 20, extract_water_silica: 22,
    calcine_carbonate: 5, sabatier: 3.5, smelt_iron_ore: 30, smelt_basalt_iron: 40, refine_glass_silica: 10,
    refine_basalt_fiber: 12, sinter_regolith: 3, sinter_tailings: 3.2, synthesize_polymer: 45,
  };
  for (const [id, mj] of Object.entries(perPrimary)) near(recipeSummary(id).MJ_per_kg_primary, mj, 1e-9, id);
  const r = REFINING_RECIPES;
  near(r.electrolyze_water.energy_MJ_per_batch / r.electrolyze_water.inputs.water, 20, 1e-12);
  near(r.electrolyze_water.energy_MJ_per_batch / r.electrolyze_water.outputs.hydrogen, 178.73, 0.01);
  near(r.mre_aluminum_silicon.energy_MJ_per_batch / (0.08 + 0.14), 65, 1e-9);
  near(r.mre_basalt_al_si.energy_MJ_per_batch / (0.05 + 0.10), 70, 1e-9);
});

test('no free energy: every recipe costs more than its thermodynamic floor', () => {
  for (const [id, r] of Object.entries(REFINING_RECIPES)) {
    assert.ok(r.energy_MJ_per_batch > 0, id);
    assert.ok(r.min_MJ_per_batch >= 0 && r.energy_MJ_per_batch > r.min_MJ_per_batch, id);
  }
  // Water electrolysis cannot beat its enthalpy (285.83 kJ/mol), nor MOXIE 283.0 kJ/mol CO2.
  assert.ok(REFINING_RECIPES.electrolyze_water.energy_MJ_per_batch > 285.83 / M.h2o);
  assert.ok(REFINING_RECIPES.moxie_o2.energy_MJ_per_batch > 283.0 / M.co2);
});

test('electrolysis, MOXIE, Sabatier and polymer recipes follow IUPAC stoichiometry exactly', () => {
  assert.deepEqual(M, { co2: 44.0095, co: 28.0101, o2: 31.9988, h2: 2.01588, h2o: 18.01528, ch4: 16.04246, c2h4: 28.05316 });
  const r = REFINING_RECIPES;
  assert.equal(r.electrolyze_water.outputs.hydrogen, 4.03176 / 36.03056);
  assert.equal(r.electrolyze_water.outputs.oxygen, 31.9988 / 36.03056);
  assert.equal(r.moxie_o2.outputs.oxygen, 31.9988 / 88.0190);
  assert.equal(r.moxie_o2.vented.co, 56.0202 / 88.0190);
  near(r.moxie_o2.energy_MJ_per_batch, 10.906, 1e-3);
  assert.equal(r.sabatier.inputs.hydrogen, (4 * 2.01588) / 44.0095);
  assert.equal(r.sabatier.outputs.methane, 16.04246 / 44.0095);
  assert.equal(r.sabatier.outputs.water, (2 * 18.01528) / 44.0095);
  assert.equal(r.synthesize_polymer.inputs.co2, 44.0095 / 16.04246);
  assert.equal(r.synthesize_polymer.inputs.hydrogen, (2 * 2.01588) / 16.04246);
  assert.equal(r.synthesize_polymer.outputs.polymer_hdpe, 28.05316 / 16.04246);
  // Molar masses are consistent with the atoms: C 12.0107, H 1.00794, O 15.9994.
  near(M.co2, 12.0107 + 2 * 15.9994, 1e-12); near(M.ch4, 12.0107 + 4 * 1.00794, 1e-12);
  near(M.h2o, 2 * 1.00794 + 15.9994, 1e-12); near(M.c2h4, 2 * 12.0107 + 4 * 1.00794, 1e-12);
  near(M.co, 12.0107 + 15.9994, 1e-12); near(M.o2, 2 * 15.9994, 1e-12); near(M.h2, 2 * 1.00794, 1e-12);
  // Mole ratios: 2 H2 : 1 O2, CH4 : 2 H2O.
  near((r.electrolyze_water.outputs.hydrogen / M.h2) / (r.electrolyze_water.outputs.oxygen / M.o2), 2, 1e-12);
  near((r.sabatier.outputs.water / M.h2o) / (r.sabatier.outputs.methane / M.ch4), 2, 1e-12);
  near((r.sabatier.inputs.hydrogen / M.h2) / (r.sabatier.inputs.co2 / M.co2), 4, 1e-12);
});

test('batch embodied energy is conserved to the millijoule', () => {
  const embodied = { co2: 123456789, hydrogen: 987654321 };
  for (const batches of [1, 0.37, 12.5, 1000]) {
    const run = computeRefiningBatch('sabatier', batches, embodied);
    assert.ok(Number.isSafeInteger(run.energy_mJ));
    assert.equal(run.energy_mJ, Math.round(REFINING_RECIPES.sabatier.energy_MJ_per_batch * 1e9 * batches));
    assert.equal(total(run.output_embodied_mJ), total(embodied) + run.energy_mJ);
    assert.ok(Object.values(run.output_embodied_mJ).every((mJ) => Number.isSafeInteger(mJ) && mJ >= 0));
  }
  for (const id of Object.keys(REFINING_RECIPES)) {
    const inputs = Object.fromEntries(Object.keys(REFINING_RECIPES[id].inputs).map((k, i) => [k, 1000003 * (i + 1)]));
    const run = computeRefiningBatch(id, 3.3, inputs);
    assert.equal(total(run.output_embodied_mJ), total(inputs) + run.energy_mJ, id);
    // Tailings are inert and take no energy.
    if ('tailings' in run.outputs_kg) assert.equal(run.output_embodied_mJ.tailings, 0, id);
  }
  assert.throws(() => computeRefiningBatch('sabatier', 1, { water: 5 }), /not an input/);
  assert.throws(() => computeRefiningBatch('sabatier', 1, { co2: 1.5 }), /integer/);
  assert.throws(() => computeRefiningBatch('sabatier', 0), /positive/);
  assert.throws(() => computeRefiningBatch('cold_fusion', 1), /unknown recipe/);
});

// A plant: stocks of { kg, mJ }. Taking part of a stock takes its share of the
// embodied energy (rounded down), so the energy left over stays in the stock.
function plant() {
  const stocks = {}, log = { electric_mJ: 0, atmosphere_kg: 0, vented_kg: 0, mined_kg: 0 };
  const add = (k, kg, mJ = 0) => { const s = stocks[k] ??= { kg: 0, mJ: 0 }; s.kg += kg; s.mJ += mJ; };
  const take = (k, kg) => {
    const s = stocks[k];
    assert.ok(s && s.kg >= kg - 1e-9, `short of ${k}: need ${kg}, have ${s?.kg}`);
    const all = kg >= s.kg - 1e-12;
    const mJ = all ? s.mJ : Math.floor(s.mJ * kg / s.kg);
    s.kg = all ? 0 : s.kg - kg; s.mJ -= mJ;
    return mJ;
  };
  const run = (id, batches) => {
    const r = REFINING_RECIPES[id];
    const embodied = Object.fromEntries(Object.entries(r.inputs).map(([k, kg]) => [k, take(k, kg * batches)]));
    const out = computeRefiningBatch(id, batches, embodied);
    log.electric_mJ += out.energy_mJ; log.atmosphere_kg += out.atmosphere_kg; log.vented_kg += total(out.vented_kg);
    for (const [k, kg] of Object.entries(out.outputs_kg)) add(k, kg, out.output_embodied_mJ[k]);
    return out;
  };
  const mine = (k, kg) => { add(k, kg); log.mined_kg += kg; };
  return { stocks, log, add, run, mine };
}

for (const [label, ore, extract, water_per_kg] of [
  ['water ice', 'water_ice', 'extract_water_ice', 0.94],
  ['clay', 'clay_phyllosilicate', 'extract_water_clay', 0.08],
]) {
  test(`propellant chain from ${label}: CO2 + 2 H2O -> CH4 + 2 O2 with water recycled`, () => {
    const r = REFINING_RECIPES, methane_kg = 1000;
    const sabatierBatches = methane_kg / r.sabatier.outputs.methane;            // kg CO2
    const h2_kg = sabatierBatches * r.sabatier.inputs.hydrogen;
    const electrolysis_kg = h2_kg / r.electrolyze_water.outputs.hydrogen;       // kg H2O split
    const recycled_kg = sabatierBatches * r.sabatier.outputs.water;
    const fresh_kg = electrolysis_kg - recycled_kg;
    const p = plant();
    // The Sabatier water from the last cycle stands in the buffer tank.
    p.add('water', recycled_kg);
    p.mine(ore, fresh_kg / water_per_kg);
    p.run(extract, fresh_kg / water_per_kg);
    p.run('co2_capture', sabatierBatches);
    p.run('electrolyze_water', electrolysis_kg);
    p.run('sabatier', sabatierBatches);
    const s = p.stocks;
    near(s.methane.kg, methane_kg, 1e-9);
    near(s.water.kg, recycled_kg, 1e-9, 'buffer refilled');
    near(s.co2.kg, 0, 1e-9); near(s.hydrogen.kg, 0, 1e-9);
    // Net: one CO2 and two waters make one methane and two oxygen.
    near(s.oxygen.kg / s.methane.kg, 2 * M.o2 / M.ch4, 1e-9, 'O2:CH4');
    assert.ok(s.oxygen.kg / s.methane.kg > 3.6, 'enough oxygen for a methalox engine');
    near(fresh_kg / methane_kg, 2 * M.h2o / M.ch4, 1e-9, 'fresh water per kg CH4');
    // Mass: ore + air + water borrowed from the buffer = everything in the stocks + vented.
    const held = Object.values(s).reduce((a, x) => a + x.kg, 0);
    near(p.log.mined_kg + p.log.atmosphere_kg + recycled_kg, held + p.log.vented_kg, 1e-9, 'mass');
    // Energy: every millijoule of electricity sits in some stock.
    assert.equal(Object.values(s).reduce((a, x) => a + x.mJ, 0), p.log.electric_mJ);
    assert.equal(s.tailings.mJ, 0);
    // Electrolysis dominates: about 90 of the 103 MJ per kg CH4 from ice. Baking
    // the same water out of clay costs 20 MJ per kg of it instead of 1.
    const per_kg = p.log.electric_mJ / 1e9 / methane_kg;
    const expected = (electrolysis_kg * 20 + sabatierBatches * (2.8 + r.sabatier.energy_MJ_per_batch) +
      fresh_kg / water_per_kg * r[extract].energy_MJ_per_batch) / methane_kg;
    near(per_kg, expected, 1e-6, 'MJ/kg CH4');
    assert.ok(ore === 'water_ice' ? per_kg > 100 && per_kg < 106 : per_kg > 140 && per_kg < 150, `${per_kg} MJ/kg CH4`);
    assert.ok(s.methane.mJ > 0 && s.oxygen.mJ > 0);
  });
}

// ---------- resources ----------

test('resource registry covers ores, feedstocks and fluids with consistent fields', () => {
  assert.deepEqual(Object.keys(RAW_ORES), ['regolith_basalt', 'clay_phyllosilicate', 'carbonate', 'hydrated_silica', 'water_ice', 'iron_oxide', 'trace_metals']);
  assert.deepEqual(Object.keys(FEEDSTOCKS), ['iron_steel', 'aluminum', 'silicon', 'glass', 'basalt_fiber', 'sintered_regolith', 'polymer_hdpe', 'tailings']);
  assert.deepEqual(Object.keys(REFINED_FLUIDS).sort(), ['co2', 'hydrogen', 'methane', 'oxygen', 'water']);
  assert.deepEqual(FLUIDS.co2, { name: 'Liquid CO2', density: 1101, energy: 2.5 });
  for (const [k, r] of Object.entries(RESOURCES)) {
    assert.equal(r.key, k);
    assert.ok(['raw_ore', 'feedstock', 'fluid'].includes(r.category));
    assert.equal(r.phase, r.category === 'fluid' ? 'fluid' : 'solid');
    assert.ok(r.density_kg_m3 > 0);
    assert.equal(resourceDensity(k), r.density_kg_m3);
    assert.equal(isSolidResource(k), r.phase === 'solid');
  }
  assert.equal(RESOURCES.tailings.inert, true);
  assert.ok(isRawOre('water_ice') && !isRawOre('water') && isFeedstock('glass') && isFluid('methane') && !isFluid('empty'));
  assert.equal(resourceDensity('unobtainium'), undefined);
  const stock = { iron_steel: 7850, water: 1000, regolith_basalt: 1500, bogus: 5, oxygen: -3 };
  near(stockVolume_m3(stock), 3, 1e-12);
  near(stockVolume_m3(stock, { phase: 'solid' }), 2, 1e-12);
  assert.equal(stockMass_kg(stock, { phase: 'fluid' }), 1000);
  assert.equal(stockMass_kg(stock), 10350);
});

test('legacy soil becomes Jezero bulk ore of exactly the same mass', () => {
  assert.equal(total(JEZERO_BULK_ORE_FRACTIONS), 1);
  for (const soil of [[0, 1], [0.2, 1.3], [1e-3, 0], [0.1234567, 7.654321], [12, 3.3333333]]) {
    const ore = oreFromSoil(soil);
    assert.equal(total(ore), massOf(soil), JSON.stringify(soil));
    assert.equal(ore.water_ice ?? 0, 0);
    for (const [k, f] of Object.entries(JEZERO_BULK_ORE_FRACTIONS)) near(ore[k] ?? 0, massOf(soil) * f, 1e-9, k);
  }
  // Exact in any summation order, for arbitrary loads.
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 500; i++) {
    const soil = [rand() * 3, rand() * 40], kg = Object.values(oreFromSoil(soil));
    assert.equal(kg.reduce((a, b) => a + b, 0), massOf(soil));
    assert.equal(kg.toReversed().reduce((a, b) => a + b, 0), massOf(soil));
  }
  assert.deepEqual(oreFromSoil([0.5, 0.5], { water_ice: 40, junk: 3, carbonate: 0 }), { water_ice: 40 });
  assert.deepEqual(oreFromSoil([0, 0]), {});
  assert.deepEqual(oreFromSoil(null, {}), {});
  assert.deepEqual(oreFromSoil([0, 2], { iron_oxide: 0 }), oreFromSoil([0, 2]));
});

// ---------- bill of materials ----------

test('every material is either fabricable from feedstocks or marked Earth-only', () => {
  assert.deepEqual(Object.keys(MATERIAL_FABRICATION).sort(), Object.keys(MATERIALS).sort());
  for (const [k, rule] of Object.entries(MATERIAL_FABRICATION)) {
    if (rule.isru_fabricable) {
      assert.equal(total(rule.feedstocks), 1, k);
      for (const f of Object.keys(rule.feedstocks)) assert.ok(RESOURCES[f]?.isru_producible, `${k}: ${f}`);
    } else {
      assert.equal(rule.earth_only, true, k);
      assert.ok(rule.reason.length > 10, k);
    }
  }
  const earthOnly = Object.keys(MATERIAL_FABRICATION).filter((k) => !MATERIAL_FABRICATION[k].isru_fabricable).sort();
  assert.deepEqual(earthOnly, ['cfrp', 'copper', 'electronics', 'fabric', 'insulation', 'polycarbonate', 'rubber', 'titanium']);
});

const mars = {
  name: 'Mars-made shed',
  parts: [
    { type: 'box', size: [4, 0.2, 3], pos: [0, 0.1, 0], material: 'regolith' },
    { type: 'box', size: [0.2, 2, 0.2], pos: [1.8, 1.2, 1.3], material: 'steel', mirror: 'xz' },
    { type: 'box', size: [4, 0.1, 3], pos: [0, 2.25, 0], material: 'aluminum', shell: 0.004 },
    { type: 'box', size: [1, 1, 0.02], pos: [0, 1.2, 1.4], material: 'glass' },
    { type: 'cylinder', radius: 0.1, height: 2, pos: [0, 1.2, -1.3], material: 'basalt_fiber' },
    { type: 'box', size: [1, 0.5, 1], pos: [-1, 0.45, 0], material: 'hdpe' },
    { type: 'box', size: [1, 0.5, 1], pos: [1, 0.45, 0], material: 'gfrp', shell: 0.01 },
    { type: 'box', size: [1, 0.5, 1], pos: [0, 0.45, -0.8], material: 'concrete' },
    { type: 'solar_panel', size: [2, 1], pos: [0, 2.32, 0] },
    { type: 'tank', radius: 0.3, height: 1, pos: [-1.5, 0.7, -1], contents: 'water' },
    { type: 'antenna', radius: 0.3, pos: [1.5, 2.4, -1] },
    { type: 'smelter', size: [0.6, 0.6, 0.6], pos: [0, 0.5, 0.6] },
  ],
};

test('a design built only from Mars feedstocks is fabricable and its feedstocks sum to its mass', () => {
  const stats = computeDesign(mars);
  assert.ok(stats.ok, stats.errors?.join(', '));
  const bom = stats.manufacturability;
  assert.equal(bom.isru_fabricable, true);
  assert.equal(bom.earth_only_kg, 0);
  assert.deepEqual(bom.earth_only_parts, []);
  near(total(bom.feedstocks_kg), stats.mass_kg, 1e-9);
  near(bom.total_feedstock_kg, stats.mass_kg, 1e-9);
  for (const k of ['sintered_regolith', 'iron_steel', 'aluminum', 'glass', 'basalt_fiber', 'polymer_hdpe', 'silicon', 'water']) {
    assert.ok(bom.feedstocks_kg[k] > 0, k);
  }
  // The water tank is full: its contents are feedstock too.
  const tank = computePart(expandParts(mars).find((p) => p.type === 'tank'));
  assert.ok(tank.contents_kg > 0);
  assert.deepEqual(billOfMaterials(mars), bom);
  // Silicon PV: half silicon by mass.
  const pv = { name: 'PV', parts: [{ type: 'solar_panel', size: [2, 1], pos: [0, 0.02, 0] }] };
  const pvBom = billOfMaterials(pv).feedstocks_kg;
  for (const [k, kg] of Object.entries({ glass: 2.1, aluminum: 0.9, silicon: 3 })) near(pvBom[k], kg, 1e-12, k);
  assert.equal(total(pvBom), 6);
  assert.equal(Object.keys(stats).filter((k) => k.endsWith('_J')).join(), 'cost_J');
});

test('Earth-only parts are listed and their mass kept out of the feedstocks', () => {
  const cases = [
    { type: 'box', size: [0.5, 0.5, 0.5], pos: [0, 0.25, 0], material: 'electronics' },
    { type: 'box', size: [0.5, 0.5, 0.5], pos: [0, 0.25, 0], material: 'cfrp' },
    { type: 'computer', size: [0.4, 0.3, 0.3], pos: [0, 0.15, 0] },
    { type: 'starlink', pos: [0, 0.03, 0] },
    { type: 'battery', chem: 'nmc', size: [0.5, 0.2, 0.5], pos: [0, 0.1, 0] },
    { type: 'battery', chem: 'lfp', size: [0.5, 0.2, 0.5], pos: [0, 0.1, 0] },
    { type: 'solar_panel', tech: 'triple_junction', size: [2, 1], pos: [0, 0.02, 0] },
    { type: 'reactor', power_w: 10000, pos: [0, 1, 0] },
    { type: 'light', radius: 0.1, pos: [0, 0.1, 0] },
    { type: 'rotor', radius: 1, motor_w: 2000, pos: [0, 0.2, 0] },
  ];
  for (const part of cases) {
    const parts = expandParts({ parts: [part] });
    const c = parts.map(computePart);
    const bom = designBillOfMaterials(parts, c);
    const label = `${part.type} ${part.material ?? part.chem ?? part.tech ?? ''}`;
    assert.equal(bom.isru_fabricable, false, label);
    assert.equal(bom.earth_only_kg, c[0].mass_kg, label);
    assert.equal(bom.total_feedstock_kg, 0, label);
    assert.equal(bom.earth_only_parts.length, 1, label);
    assert.equal(bom.earth_only_parts[0].type, part.type);
    assert.ok(bom.earth_only_parts[0].reason.length > 3, label);
  }
  // Mixed: the rover is mostly Mars-made, but its brain, radio and battery come from Earth.
  const rover = JSON.parse(readFileSync(new URL('../content/season0/starter-buggy.json', import.meta.url), 'utf8'));
  const stats = computeDesign(rover), bom = stats.manufacturability;
  assert.equal(bom.isru_fabricable, false);
  near(bom.total_feedstock_kg + bom.earth_only_kg, stats.mass_kg, 1e-9);
  near(bom.earth_only_parts.reduce((a, r) => a + r.mass_kg, 0), bom.earth_only_kg, 1e-9);
  for (const type of ['computer', 'starlink', 'battery']) assert.ok(bom.earth_only_parts.some((r) => r.type === type), type);
  // A wheel with a rubber tyre: the rim is Earth-only, its motor is not.
  const wheel = expandParts({ parts: [{ type: 'wheel', radius: 0.3, width: 0.2, motor_w: 300, material: 'rubber', pos: [0, 0.3, 0] }] });
  const wheelBom = designBillOfMaterials(wheel, wheel.map(computePart));
  near(wheelBom.feedstocks_kg.iron_steel, 0.7 * 300 / 1500, 1e-12);
  assert.equal(wheelBom.earth_only_parts[0].material, 'rubber');
  assert.throws(() => designBillOfMaterials([{}], []), TypeError);
});

// ---------- apparatus parts and blueprints ----------

test('the five ISRU apparatus parts validate and derive mass, power and cost from volume', () => {
  for (const type of APPARATUS_TYPES) {
    const spec = ISRU_APPARATUS[type];
    const part = { type, size: [1.5, 1, 2], pos: [0, 0.5, 0] };
    const stats = computeDesign({ name: type, parts: [part] });
    assert.ok(stats.ok, stats.errors?.join(', '));
    assert.deepEqual(stats.warnings, []);
    const c = computePart(expandParts({ parts: [part] })[0]);
    assert.equal(c.volume_m3, 3);
    assert.equal(c.mass_kg, 3 * spec.density);
    assert.equal(c.power_W, 3 * spec.w_per_m3);
    assert.equal(c.energy_J, 3 * spec.density * spec.energy * 1e6);
    assert.equal(stats.mass_kg, c.mass_kg);
    assert.equal(stats.perf.refinery_W, c.power_W);
    assert.deepEqual(stats.perf.apparatus, { [`${type}_W`]: c.power_W });
    assert.equal(stats.manufacturability.isru_fabricable, true);
    near(stats.manufacturability.total_feedstock_kg, c.mass_kg, 1e-9);
    const model = machineModel(stats, { parts: [part] });
    assert.equal(model.refinery_W, c.power_W);
    assert.deepEqual(model.apparatus, stats.perf.apparatus);
    assert.equal(model.tank_m3, 0);
    assert.match(validateDesign({ name: 'x', parts: [{ ...part, power_w: 5 }] }).errors[0], /derived/);
    assert.match(validateDesign({ name: 'x', parts: [{ type, size: [1, 1], pos: [0, 0.5, 0] }] }).errors[0], /size must have 3/);
  }
});

const BLUEPRINTS = {
  'isru-co2-capture.json': ['co2_capture', ['co2']],
  'isru-water-extractor.json': ['water_extractor', ['water']],
  'isru-electrolyzer.json': ['electrolyzer', ['water', 'oxygen', 'hydrogen']],
  'isru-sabatier.json': ['sabatier_reactor', ['co2', 'hydrogen', 'methane', 'water']],
  'isru-smelter.json': ['smelter', ['oxygen', 'water']],
};

test('ISRU blueprints validate without warnings and pack into a Starship', () => {
  for (const [file, [type, fluids]] of Object.entries(BLUEPRINTS)) {
    const design = JSON.parse(readFileSync(new URL(`../content/season0/${file}`, import.meta.url), 'utf8'));
    const stats = computeDesign(design);
    assert.ok(stats.ok, `${file}: ${stats.errors?.join(', ')}`);
    assert.deepEqual(stats.warnings, [], file);
    assert.equal(stats.counts[type], 1, file);
    assert.equal(stats.counts.computer, 1, file);
    assert.equal(stats.counts.starlink, 1, file);
    assert.ok(stats.perf.refinery_W > 0 && stats.perf.apparatus[`${type}_W`] === stats.perf.refinery_W, file);
    assert.ok(stats.perf.tank_m3 > 0, file);
    assert.equal(stats.perf.tank_contents_kg, undefined, `${file} ships with empty tanks`);
    const tanks = design.parts.filter((p) => p.type === 'tank').map((p) => p.contents);
    assert.deepEqual(tanks, fluids, file);
    // Only the computer and the dish come from Earth.
    assert.deepEqual(stats.manufacturability.earth_only_parts.map((r) => r.type).sort(), ['computer', 'starlink'], file);
    near(stats.manufacturability.total_feedstock_kg + stats.manufacturability.earth_only_kg, stats.mass_kg, 1e-9, file);
    const { bbox, hull, mass_kg, parts_count } = stats;
    const item = { design_id: file, design, qty: 1, mass_kg, parts_count, size: bbox.size, hull, state: 'deployed',
      center: bbox.min.map((min, i) => min + bbox.size[i] / 2) };
    const packed = packCargo([item]);
    assert.deepEqual(packed.unplaced, [], file);
    assert.equal(packed.placements.length, 1, file);
  }
  const hopper = (file) => JSON.parse(readFileSync(new URL(`../content/season0/${file}`, import.meta.url), 'utf8'))
    .parts.some((p) => p.type === 'hopper');
  for (const file of ['isru-water-extractor.json', 'isru-sabatier.json', 'isru-smelter.json']) assert.ok(hopper(file), file);
});
