import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import { ISRU_APPARATUS } from '../../shared/materials.js';
import { computeRefiningBatch, MOLAR_MASS, REFINING_RECIPES, recipesProducing } from '../../shared/refining.js';
import { FEEDSTOCKS, MATERIAL_FABRICATION, RAW_ORES, REFINED_FLUIDS, oreFromSoil, stockMass_kg, stockVolume_m3 } from '../../shared/resources.js';
import { machineModel } from '../../shared/sim/model.js';
import { millijoules, publicState } from '../../shared/sim/state.js';
import { mountApi, sendError } from '../api.js';
import { makeKey } from '../auth.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarketRuntime } from '../econ/market.js';
import { makeWallet } from '../econ/wallet.js';
import { makeEconWrites } from '../econ/writes.js';
import { makeDesign } from '../input.js';
import { root } from './fixture.js';
import { harness, make, stockThing } from './world-fixture.js';

const sum = (rows) => rows.reduce((total, row) => total + row.mJ, 0);
const sumMap = (map) => Object.values(map ?? {}).reduce((a, b) => a + b, 0);
const rows = (h, kind) => [...h.store.econ.meterRows()].filter((row) => row.kind === kind);

function addPower(h, owner, { pos = [-40, 0], battery_Wh = 200000 } = {}) {
  const bank = h.design('battery-bank.json');
  h.add(make('bank', owner, bank, { kind: 'placement', pos, time: h.time, battery_Wh }));
  return bank;
}

function addReactor(h, owner, id, power_w, pos) {
  const spec = makeDesign({ name: id, kind: 'structure', parts: [{ type: 'reactor', power_w }] });
  h.store.transaction(() => h.store.putDesign(owner.id, spec, true));
  h.add(make(id, owner, spec, { kind: 'placement', pos, time: h.time }));
}

function steelPlate(h, owner, { size = [0.05, 0.05, 0.05], name = 'ISRU Steel Plate' } = {}) {
  const design = makeDesign({
    name, kind: 'structure',
    parts: [{ type: 'box', material: 'steel', size }],
  });
  h.store.transaction(() => h.store.putDesign(owner.id, design, true));
  return design;
}

test('strict fabricator enforcement: refuses raw dirt and Earth-only designs with actionable details', async (t) => {
  const h = await harness(t, { withMeter: true });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner);
  const fab = make('fab', owner, h.design('fabricator.json'), { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: 0 });
  fab.state.soil = [0, 1];
  fab.soil_mJ = 500000;
  h.add(fab);

  // 1. Raw soil in hopper without refined feedstocks: command() refuses immediately with 409 missing_feedstock,
  //    and program() stops at runtime with stopped/missing_feedstock + deficits + recipes.
  const plate = steelPlate(h, owner);
  assert.throws(
    () => h.world.command(owner, 'fab', { kind: 'build', design_id: plate.id }),
    (err) => err.status === 409 && err.message === 'missing_feedstock' &&
      err.detail.missing.length === 1 && err.detail.missing[0].resource === 'iron_steel' &&
      err.detail.missing[0].available_kg === 0 && err.detail.missing[0].recipes.length > 0,
  );
  h.world.program(owner, 'fab', [{ kind: 'build', design_id: plate.id }]);
  await h.until(() => h.world.get('fab').thing.status === 'stopped', 60000, 500);
  const stopped = h.world.get('fab').thing;
  assert.equal(stopped.reason, 'missing_feedstock');
  assert.equal(stopped.detail.design_id, plate.id);
  assert.equal(stopped.detail.missing.length, 1);
  assert.equal(stopped.detail.missing[0].resource, 'iron_steel');
  assert.ok(stopped.detail.missing[0].required_kg > 0);
  assert.equal(stopped.detail.missing[0].available_kg, 0);
  assert.ok(Math.abs(stopped.detail.missing[0].deficit_kg - stopped.detail.missing[0].required_kg) < 1e-9);
  assert.deepEqual(stopped.detail.missing[0].recipes, recipesProducing('iron_steel'));
  assert.equal(stopped.soil_mJ, 500000, 'raw soil is untouched');
  assert.deepEqual(rows(h, 'build'), []);

  // 2. Partial feedstock deficit reports only the missing feedstock (concrete needs sintered_regolith + water).
  const concrete = makeDesign({ name: 'Concrete block', kind: 'structure',
    parts: [{ type: 'box', material: 'concrete', size: [0.1, 0.1, 0.1] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, concrete, true));
  const fab2 = make('fab2', owner, h.design('fabricator.json'), { kind: 'placement', pos: [20, 0], time: h.time, battery_Wh: 0 });
  fab2.state.stock = { sintered_regolith: 50 };
  h.add(fab2);
  h.world.program(owner, 'fab2', [{ kind: 'build', design_id: concrete.id }]);
  await h.until(() => h.world.get('fab2').thing.status === 'stopped', 60000, 500);
  const partial = h.world.get('fab2').thing;
  assert.equal(partial.reason, 'missing_feedstock');
  assert.equal(partial.detail.missing.length, 1);
  assert.equal(partial.detail.missing[0].resource, 'water');
  assert.deepEqual(partial.detail.missing[0].recipes, recipesProducing('water'));

  // 3. Earth-only designs are refused on both command() and program() with earth_only_parts & earth_only_kg.
  const buggy = h.design('starter-buggy.json');
  const bank = h.design('battery-bank.json');
  const titanium = makeDesign({ name: 'Ti strut', kind: 'structure',
    parts: [{ type: 'box', material: 'titanium', size: [0.2, 0.2, 0.2] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, titanium, true));

  for (const earthDesign of [buggy, bank, titanium]) {
    assert.throws(
      () => h.world.command(owner, 'fab', { kind: 'build', design_id: earthDesign.id }),
      (err) => err.status === 409 && err.message === 'earth_only_component' &&
        err.detail.earth_only_kg > 0 && err.detail.earth_only_parts.length > 0,
    );
    assert.throws(
      () => h.world.program(owner, 'fab', [{ kind: 'build', design_id: earthDesign.id }]),
      (err) => err.status === 409 && err.message === 'earth_only_component',
    );
  }

  // 4. Program with explicit on.earth_only_component fallback takes the fallback branch cleanly.
  h.world.program(owner, 'fab', [
    { kind: 'build', design_id: titanium.id, on: { earth_only_component: [{ kind: 'wait', seconds: 2 }] } },
  ]);
  await h.until(() => h.world.get('fab').thing.status === 'stopped', 60000, 500);
  assert.equal(h.status('fab'), 'stopped/done');
  assert.deepEqual(rows(h, 'build'), []);
});

test('refinery validation: not_refinery, wrong_apparatus, missing_input, and storage_full', async (t) => {
  const h = await harness(t, { withMeter: true });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner);
  const fab = make('fab', owner, h.design('fabricator.json'), { kind: 'placement', pos: [-15, 0], time: h.time });
  const rover = make('rover', owner, h.design('starter-buggy.json'), { pos: [0, 20], time: h.time });
  const co2Plant = make('co2', owner, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [0, 0], time: h.time });
  const elec = make('elec', owner, h.design('isru-electrolyzer.json'), { kind: 'placement', pos: [15, 0], time: h.time });
  const smelter = make('smelter', owner, h.design('isru-smelter.json'), { kind: 'placement', pos: [30, 0], time: h.time });
  // A smelter with hopper ONLY (no tank) cannot run smelt_iron_ore (which outputs oxygen fluid).
  const drySmelterDesign = makeDesign({
    name: 'Dry smelter', kind: 'structure',
    parts: [
      { type: 'box', size: [4, 0.24, 2.4], pos: [0, 0.12, 0], material: 'steel', shell: 0.006 },
      { type: 'smelter', size: [1.2, 1.2, 1.2], pos: [0, 0.84, 0] },
      { type: 'hopper', size: [1.4, 1.0, 1.4], pos: [-1.4, 0.74, 0], material: 'steel', shell: 0.006 },
      { type: 'computer', size: [0.4, 0.3, 0.28], pos: [1.4, 0.39, 0], power_w: 40 },
      { type: 'starlink', pos: [0, 1.47, 0] },
    ],
  });
  h.store.transaction(() => h.store.putDesign(owner.id, drySmelterDesign, true));
  const drySmelter = make('dry-smelter', owner, drySmelterDesign, { kind: 'placement', pos: [0, -20], time: h.time });
  h.add(fab, rover, co2Plant, elec, smelter, drySmelter);

  // not_refinery
  assert.throws(() => h.world.command(owner, 'fab', { kind: 'refine', recipe: 'co2_capture', batches: 1 }),
    (err) => err.status === 409 && err.message === 'not_refinery');
  assert.throws(() => h.world.command(owner, 'rover', { kind: 'refine', recipe: 'co2_capture', batches: 1 }),
    (err) => err.status === 409 && err.message === 'not_refinery');

  // wrong_apparatus (on both command and program)
  assert.throws(() => h.world.command(owner, 'smelter', { kind: 'refine', recipe: 'co2_capture', batches: 1 }),
    (err) => err.status === 409 && err.message === 'wrong_apparatus' &&
      err.detail.required_apparatus === 'co2_capture' && err.detail.installed_apparatus.includes('smelter'));
  assert.throws(() => h.world.program(owner, 'co2', [{ kind: 'refine', recipe: 'smelt_iron_ore', batches: 1 }]),
    (err) => err.status === 409 && err.message === 'wrong_apparatus');

  // storage_full pre-flight: dry smelter has no tank for fluid oxygen output of smelt_iron_ore
  assert.throws(() => h.world.command(owner, 'dry-smelter', { kind: 'refine', recipe: 'smelt_iron_ore', batches: 1 }),
    (err) => err.status === 409 && err.message === 'storage_full');
  // dry smelter CAN run refine_basalt_fiber (solid-only outputs: basalt_fiber + tailings), refused only for missing_input
  assert.throws(() => h.world.command(owner, 'dry-smelter', { kind: 'refine', recipe: 'refine_basalt_fiber', batches: 1 }),
    (err) => err.status === 409 && err.message === 'missing_input');
  h.world.program(owner, 'dry-smelter', [{ kind: 'refine', recipe: 'refine_basalt_fiber', batches: 1 }]);
  await h.until(() => h.world.get('dry-smelter').thing.status === 'stopped', 60000, 500);
  assert.equal(h.status('dry-smelter'), 'stopped/missing_input');

  // missing_input on command() AND at runtime in program() with recipesProducing hint
  assert.throws(() => h.world.command(owner, 'elec', { kind: 'refine', recipe: 'electrolyze_water', batches: 1 }),
    (err) => err.status === 409 && err.message === 'missing_input' && err.detail.missing[0].resource === 'water');
  h.world.program(owner, 'elec', [{ kind: 'refine', recipe: 'electrolyze_water', batches: 1 }]);
  await h.until(() => h.world.get('elec').thing.status === 'stopped', 60000, 500);
  const miss = h.world.get('elec').thing;
  assert.equal(miss.reason, 'missing_input');
  assert.equal(miss.detail.missing[0].resource, 'water');
  assert.deepEqual(miss.detail.missing[0].recipes, recipesProducing('water'));

  // storage_full on command() AND at runtime: asking co2 plant for more CO2 than its tank holds
  assert.throws(() => h.world.command(owner, 'co2', { kind: 'refine', recipe: 'co2_capture', target_kg: 100000 }),
    (err) => err.status === 409 && err.message === 'storage_full');
  h.world.program(owner, 'co2', [{ kind: 'refine', recipe: 'co2_capture', target_kg: 100000 }]);
  await h.until(() => h.world.get('co2').thing.status === 'stopped', 60000, 500);
  assert.equal(h.status('co2'), 'stopped/storage_full');

  // Bad refine shapes are rejected with 400
  assert.throws(() => h.world.command(owner, 'co2', { kind: 'refine', recipe: 'no_such_recipe', batches: 1 }),
    (err) => err.status === 400);
  assert.throws(() => h.world.command(owner, 'co2', { kind: 'refine', recipe: 'co2_capture', batches: 1, target_kg: 1 }),
    (err) => err.status === 400);
});

test('co2_capture, mre_basalt_al_si, and rateScale execution conserve mass and exact integer millijoules', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args) });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner, { battery_Wh: 500000 });
  const co2 = make('co2', owner, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [0, 0], time: h.time });
  const smelter = make('smelter', owner, h.design('isru-smelter.json'), { kind: 'placement', pos: [20, 0], time: h.time });
  smelter.state.ore = { regolith_basalt: 20 };
  smelter.stock_mJ = { regolith_basalt: 123456 };
  const founderCo2 = make('founder-co2', h.founder, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [200, 200], time: h.time });
  h.add(co2, smelter, founderCo2);

  // Refineries appear in world.list(owner).machines and (for FOUNDER) admin.machines().
  assert.ok(h.world.list(owner).machines.some(({ thing }) => thing.id === 'co2'));
  assert.ok(h.world.list(owner).machines.some(({ thing }) => thing.id === 'smelter'));
  assert.ok(h.world.admin.machines('jezero').machines.some(({ thing }) => thing.id === 'founder-co2'));

  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);

  // Run co2_capture using target_kg (0.5 kg CO2 -> 1.4 MJ -> 1,400,000,000 mJ).
  h.world.command(owner, 'co2', { kind: 'refine', recipe: 'co2_capture', target_kg: 0.5 });
  // Run mre_basalt_al_si (1 batch of 1 kg basalt -> 0.05 Al, 0.10 Si, 0.16 O2, 0.69 tailings).
  h.world.command(owner, 'smelter', { kind: 'refine', recipe: 'mre_basalt_al_si', batches: 1 });

  await h.until(() =>
    h.world.get('co2').thing.status === 'stopped' &&
    h.world.get('smelter').thing.status === 'stopped', 3600000, 5000);

  assert.equal(h.status('co2'), 'stopped/done');
  assert.equal(h.status('smelter'), 'stopped/done');

  const co2After = h.world.get('co2');
  const expectedCo2 = computeRefiningBatch('co2_capture', 0.5);
  assert.ok(Math.abs(co2After.state.stock.co2 - 0.5) < 1e-9);
  assert.ok(co2After.state.fluid_m3 > 0);
  assert.equal(co2After.state.load_m3, 0, 'fluid CO2 does not consume solid hopper volume');
  assert.ok(Math.abs(co2After.state.load_kg - 0.5) < 1e-9);
  assert.equal(co2After.thing.stock_mJ.co2, expectedCo2.energy_mJ);

  const smelterAfter = h.world.get('smelter');
  const input_mJ = Math.floor(123456 * (1 / 20));
  const expectedMre = computeRefiningBatch('mre_basalt_al_si', 1, { regolith_basalt: input_mJ });
  assert.ok(Math.abs(smelterAfter.state.ore.regolith_basalt - 19) < 1e-9);
  assert.ok(Math.abs(smelterAfter.state.stock.aluminum - 0.05) < 1e-9);
  assert.ok(Math.abs(smelterAfter.state.stock.silicon - 0.10) < 1e-9);
  assert.ok(Math.abs(smelterAfter.state.stock.oxygen - 0.16) < 1e-9);
  assert.ok(Math.abs(smelterAfter.state.stock.tailings - 0.69) < 1e-9);
  assert.ok(smelterAfter.state.fluid_m3 > 0 && smelterAfter.state.load_m3 > 0);
  assert.equal(sumMap(smelterAfter.thing.stock_mJ), 123456 + expectedMre.energy_mJ);

  const refineRows = rows(h, 'refine');
  assert.equal(sum(refineRows), expectedCo2.energy_mJ + expectedMre.energy_mJ);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);

  // Verify rateScale scales refinery power throughput without changing total energy or outputs.
  const hFast = await harness(t, { withMeter: true, rateScale: 12 });
  const bob = hFast.player('Bob');
  hFast.plot(bob, [0, 0]);
  addPower(hFast, bob, { battery_Wh: 500000 });
  const co2Design = hFast.design('isru-co2-capture.json');
  const baseModel = machineModel(co2Design.stats, JSON.parse(co2Design.json));
  hFast.add(make('co2-fast', bob, co2Design, { kind: 'placement', pos: [0, 0], time: hFast.time }));
  const t0 = hFast.time;
  hFast.world.command(bob, 'co2-fast', { kind: 'refine', recipe: 'co2_capture', target_kg: 0.5 });
  await hFast.until(() => hFast.world.get('co2-fast').thing.status === 'stopped', 600000, 1000);
  const elapsedFast = hFast.time - t0;
  const expectedBaseMs = Math.ceil((expectedCo2.energy_J / baseModel.apparatus.co2_capture_W) * 1000);
  assert.equal(hFast.status('co2-fast'), 'stopped/done');
  assert.ok(elapsedFast < expectedBaseMs / 4, `expected 12x speedup: ${elapsedFast}ms vs base ${expectedBaseMs}ms`);
  assert.equal(hFast.world.get('co2-fast').thing.stock_mJ.co2, expectedCo2.energy_mJ);
});

test('legacy soil hopper fallback converts soil to raw ores with exact mass and millijoule conservation', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args), rateScale: 12 });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner, { battery_Wh: 500000 });
  const smelter = make('smelter', owner, h.design('isru-smelter.json'), { kind: 'placement', pos: [0, 0], time: h.time });
  smelter.state.soil = [0, 1];
  smelter.soil_mJ = 500000;
  h.add(smelter);

  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);
  const converted = oreFromSoil([0, 1]);
  assert.ok(converted.iron_oxide > 10, '1 m3 regolith yields plenty of iron_oxide');

  // Test with a preceding wait step to also verify clean plan boundary before soil->ore conversion.
  h.world.program(owner, 'smelter', [
    { kind: 'wait', seconds: 2 },
    { kind: 'refine', recipe: 'smelt_iron_ore', batches: 1 },
  ]);
  await h.until(() => h.world.get('smelter').thing.status === 'stopped', 1800000, 5000);
  assert.equal(h.status('smelter'), 'stopped/done');

  const after = h.world.get('smelter');
  const expectedSolidVol = stockVolume_m3(after.state.ore, { phase: 'solid' }) +
    stockVolume_m3(after.state.stock, { phase: 'solid' });
  assert.ok(Math.abs(after.state.load_m3 - expectedSolidVol) < 1e-6, 'legacy soil hopper emptied into ore');
  assert.equal(after.thing.soil_mJ, 0, 'soil_mJ transferred into stock_mJ');
  assert.ok(Math.abs(after.state.ore.iron_oxide - (converted.iron_oxide - 1)) < 1e-6);
  assert.ok(Math.abs(after.state.stock.iron_steel - 0.56) < 1e-9);
  assert.ok(Math.abs(after.state.stock.oxygen - 0.24) < 1e-9);
  assert.ok(Math.abs(after.state.stock.tailings - 0.20) < 1e-9);

  const refineDraw = sum(rows(h, 'refine'));
  assert.equal(refineDraw, Math.round(REFINING_RECIPES.smelt_iron_ore.energy_MJ_per_batch * 1e9));
  assert.equal(sumMap(after.thing.stock_mJ), 500000 + refineDraw, 'exact integer mJ conservation');
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
});

test('piped same-plot transfers (solids & fluids, resource & kg filter) and mobile transfers conserve stock_mJ and survive driving', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args), rateScale: 12 });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  h.plot(owner, [200, 0]);
  addPower(h, owner, { battery_Wh: 500000 });

  // Two placements 80m apart on the SAME plot (battery_Wh = 0): direct piped transfer works!
  const waterPlant = make('water-plant', owner, h.design('isru-water-extractor.json'), { kind: 'placement', pos: [-40, 40], time: h.time, battery_Wh: 0 });
  waterPlant.state.stock = { water: 10, tailings: 25 };
  waterPlant.stock_mJ = { water: 400000, tailings: 0 };

  const elec = make('elec', owner, h.design('isru-electrolyzer.json'), { kind: 'placement', pos: [40, 40], time: h.time, battery_Wh: 0 });
  const sabatier = make('sabatier', owner, h.design('isru-sabatier.json'), { kind: 'placement', pos: [40, -40], time: h.time, battery_Wh: 0 });
  const co2Plant = make('co2-plant', owner, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [-40, -40], time: h.time, battery_Wh: 0 });
  co2Plant.state.stock = { co2: 5 };
  co2Plant.stock_mJ = { co2: 200000 };

  // Placement on a DIFFERENT plot (200, 0) cannot receive piped transfer.
  const farElec = make('far-elec', owner, h.design('isru-electrolyzer.json'), { kind: 'placement', pos: [200, 0], time: h.time, battery_Wh: 0 });

  // Mobile hauler carrying refined stock + raw ore drives 40m and delivers partial kg to a fabricator.
  const fab = make('fab', owner, h.design('fabricator.json'), { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: 0 });
  const hauler = make('hauler', owner, h.design('hauler.json'), { pos: [0, -35], time: h.time });
  hauler.state.stock = { iron_steel: 20, aluminum: 5 };
  hauler.state.ore = { iron_oxide: 10 };
  hauler.stock_mJ = { iron_steel: 600000, aluminum: 150000, iron_oxide: 50000 };

  h.add(waterPlant, elec, sabatier, co2Plant, farElec, fab, hauler);

  const mark = markEconomy({ econ: h.store.econ, world: h.world });

  // 1. Cross-plot stationary-to-stationary piped transfer is stopped with no_receiver.
  h.world.command(owner, 'water-plant', { kind: 'transfer', to: 'far-elec', seconds: 60, resource: 'water', kg: 2 });
  await h.until(() => h.world.get('water-plant').thing.status === 'stopped', 60000, 500);
  assert.equal(h.status('water-plant'), 'stopped/no_receiver');

  // 2. Same-plot piped fluid transfer with resource + kg cap (4 kg out of 10 kg water).
  h.world.command(owner, 'water-plant', { kind: 'transfer', to: 'elec', seconds: 60, resource: 'water', kg: 4 });
  await h.until(() => h.world.get('water-plant').thing.status === 'stopped', 60000, 500);
  assert.equal(h.status('water-plant'), 'stopped/done');
  assert.ok(Math.abs(h.world.get('water-plant').state.stock.water - 6) < 1e-9);
  assert.ok(Math.abs(h.world.get('elec').state.stock.water - 4) < 1e-9);
  assert.equal(h.world.get('water-plant').thing.stock_mJ.water + h.world.get('elec').thing.stock_mJ.water, 400000);
  assert.equal(h.world.get('water-plant').state.stock.tailings, 25, 'other stock unaffected by resource filter');

  // 3. Electrolyze water on elec -> pipe hydrogen to sabatier + pipe co2 from co2-plant to sabatier -> run sabatier!
  h.world.program(owner, 'elec', [
    { kind: 'refine', recipe: 'electrolyze_water', batches: 1 },
    { kind: 'transfer', to: 'sabatier', seconds: 300, resource: 'hydrogen' },
  ]);
  await h.until(() => h.world.get('elec').thing.status === 'stopped', 3600000, 5000);
  assert.equal(h.status('elec'), 'stopped/done');
  assert.ok(h.world.get('sabatier').state.stock.hydrogen > 0.1);
  assert.ok(h.world.get('elec').state.stock.oxygen > 0.8);

  h.world.command(owner, 'co2-plant', { kind: 'transfer', to: 'sabatier', seconds: 60, resource: 'co2', kg: 0.5 });
  await h.until(() => h.world.get('co2-plant').thing.status === 'stopped', 60000, 500);
  assert.equal(h.status('co2-plant'), 'stopped/done');
  assert.ok(Math.abs(h.world.get('sabatier').state.stock.co2 - 0.5) < 1e-9);

  h.world.command(owner, 'sabatier', { kind: 'refine', recipe: 'sabatier', batches: 0.5 });
  await h.until(() => h.world.get('sabatier').thing.status === 'stopped', 3600000, 5000);
  assert.equal(h.status('sabatier'), 'stopped/done');
  assert.ok(h.world.get('sabatier').state.stock.methane > 0.18);
  assert.ok(h.world.get('sabatier').state.stock.water > 0.40);

  // 4. Mobile hauler drives with stock + ore (verifying drive/packPlan/unpackPlan/restore preserve stock & ore)
  //    and transfers 10 kg of iron_steel to fab; pending_mJ from driving rolls into fab.stock_mJ.iron_steel.
  const batteryBefore = millijoules(h.world.get('hauler').state.battery_Wh);
  h.world.command(owner, 'hauler', { kind: 'transfer', to: 'fab', seconds: 600, resource: 'iron_steel', kg: 10 });
  await h.at(h.time + 3000);
  // Mid-drive snapshot & restart must preserve stock and ore.
  const mid = h.world.get('hauler');
  assert.equal(mid.state.stock.iron_steel, 20);
  assert.equal(mid.state.ore.iron_oxide, 10);
  h.close();
  await h.open(h.time);
  assert.equal(h.world.get('hauler').state.stock.iron_steel, 20);
  assert.equal(h.world.get('hauler').state.ore.iron_oxide, 10);

  await h.until(() => h.world.get('hauler').thing.status === 'stopped', 600000, 1000);
  assert.equal(h.status('hauler'), 'stopped/done');
  const batteryAfter = millijoules(h.world.get('hauler').state.battery_Wh);
  const driveAndUnload_mJ = batteryBefore - batteryAfter;
  assert.ok(driveAndUnload_mJ > 0);
  assert.ok(Math.abs(h.world.get('hauler').state.stock.iron_steel - 10) < 1e-9);
  assert.ok(Math.abs(h.world.get('fab').state.stock.iron_steel - 10) < 1e-9);
  assert.equal(h.world.get('hauler').state.stock.aluminum, 5);
  assert.equal(h.world.get('hauler').state.ore.iron_oxide, 10);
  assert.equal(
    h.world.get('hauler').thing.stock_mJ.iron_steel + h.world.get('fab').thing.stock_mJ.iron_steel,
    600000 + driveAndUnload_mJ,
    'drive + unload pending_mJ conserved into receiver stock_mJ',
  );

  // Full economy audit across piped transfers, electrolysis, Sabatier, restart, and mobile haulage.
  assert.deepEqual([...auditEconomy({ econ: h.store.econ, world: h.world, since: mark, time: h.time })], []);
});

test('end-to-end ISRU chain: dig soil -> smelt iron_steel -> piped transfer -> fabricate steel plate with clean auditEconomy', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args), rateScale: 12 });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addReactor(h, owner, 'reactor', 20000, [300, 0]);
  addPower(h, owner, { pos: [-45, 0], battery_Wh: 500000 });

  const smelter = make('smelter', owner, h.design('isru-smelter.json'), { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: 0 });
  const fab = make('fab', owner, h.design('fabricator.json'), { kind: 'placement', pos: [25, 0], time: h.time, battery_Wh: 0 });
  const digger = make('digger', owner, h.design('starter-digger.json'), { pos: [-15, 10], time: h.time });
  const plate = steelPlate(h, owner, { size: [0.05, 0.05, 0.05] }); // ~0.98 kg steel -> needs ~1.75 kg iron_oxide
  h.add(smelter, fab, digger);

  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);

  // Step 1: Dig real Jezero soil and transfer it to the smelter.
  h.world.program(owner, 'digger', [
    { kind: 'dig', from: [-20, 26], to: [-18, 28], depth_m: 0.15, on: { full: [{ kind: 'wait', seconds: 1 }] } },
    { kind: 'transfer', to: 'smelter', seconds: 600 },
  ]);
  await h.until(() => h.world.get('digger').thing.status === 'stopped', 1800000, 2000);
  assert.equal(h.status('digger'), 'stopped/done', JSON.stringify(h.world.get('digger').thing));
  assert.ok(h.world.get('smelter').state.load_m3 > 0.1, 'digger delivered real Jezero soil');
  assert.ok(h.world.get('smelter').thing.soil_mJ > 0, 'digging + hauling energy carried in soil_mJ');

  // Step 2: Smelt iron_steel from the delivered soil, then pipe iron_steel straight to the fabricator.
  const neededSteelKg = plate.stats.manufacturability.feedstocks_kg.iron_steel;
  h.world.program(owner, 'smelter', [
    { kind: 'refine', recipe: 'smelt_iron_ore', target_kg: neededSteelKg + 0.05 },
    { kind: 'transfer', to: 'fab', seconds: 120, resource: 'iron_steel' },
  ]);
  await h.until(() => h.world.get('smelter').thing.status === 'stopped', 3600000, 5000);
  assert.equal(h.status('smelter'), 'stopped/done');
  const transferredSteelKg = h.world.get('fab').state.stock.iron_steel;
  const transferredSteel_mJ = h.world.get('fab').thing.stock_mJ.iron_steel;
  assert.ok(transferredSteelKg >= neededSteelKg);
  assert.ok(transferredSteel_mJ > 0);

  // Step 3: Fabricate the ISRU steel plate using the refined iron_steel.
  h.world.command(owner, 'fab', { kind: 'build', design_id: plate.id });
  const product = () => h.world.near('jezero', [25, 0], 64).things.find(({ thing }) => thing.design_id === plate.id)?.thing;
  await h.until(product, 1800000, 2000);
  const built = product();
  assert.ok(built, 'ISRU steel plate built');
  assert.equal(h.status('fab'), 'stopped/done');

  const buildDraw = sum(rows(h, 'build'));
  const remainingSteel_mJ = h.world.get('fab').thing.stock_mJ?.iron_steel ?? 0;
  const usedSteel_mJ = transferredSteel_mJ - remainingSteel_mJ;
  assert.equal(buildDraw, Math.round(plate.stats.cost_J * 1000));
  assert.equal(built.embodied_mJ, buildDraw + usedSteel_mJ, 'product embodied_mJ equals build energy plus consumed refined feedstock embodied energy');

  // Step 4: Verify full economy audit balances to the exact millijoule across the entire ISRU chain!
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
});

test('mid-refine owner change settles partial draw and cancels cleanly with clean auditEconomy', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args) });
  const ann = h.player('Ann'), bob = h.player('Bob');
  h.plot(ann, [0, 0]);
  addPower(h, ann, { battery_Wh: 500000 });
  const co2 = make('co2', ann, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [0, 0], time: h.time });
  h.add(co2);

  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);

  h.world.command(ann, 'co2', { kind: 'refine', recipe: 'co2_capture', batches: 5 });
  await h.until(() => (h.world.get('co2').thing.refining?.used_mJ ?? 0) > 0, 120000, 1000);
  const before = h.world.get('co2');
  assert.ok(before.thing.refining.used_mJ > 0 && before.thing.refining.used_mJ < before.thing.refining.total_mJ);
  assert.ok(before.state.stock.co2 > 0, 'partial CO2 produced before owner change');

  h.world.setOwner('co2', bob, h.time);
  const after = h.world.get('co2');
  assert.equal(after.thing.refining, undefined);
  assert.equal(after.thing.owner.id, bob.id);
  assert.equal(after.thing.stock_mJ.co2, before.thing.refining.used_mJ);
  assert.equal(sum(rows(h, 'refine')), before.thing.refining.used_mJ);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
});

// ---------- end-to-end chains on the live world ----------

const M = MOLAR_MASS;
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
/** Integer millijoules held as stock and soil across `ids`: refines and pipes only move them. */
const heldMJ = (h, ids) => ids.reduce((total, id) => {
  const { thing } = h.world.get(id);
  return total + sumMap(thing.stock_mJ) + (thing.soil_mJ ?? 0);
}, 0);
/** Kilograms held as ore and stock across `ids`. */
const heldKg = (h, ids) => ids.reduce((total, id) => {
  const { state } = h.world.get(id);
  return total + stockMass_kg(state.ore) + stockMass_kg(state.stock);
}, 0);

async function runTo(h, id, limit = 3600000, step = 5000) {
  await h.until(() => h.world.get(id).thing.status === 'stopped', limit, step);
  assert.equal(h.status(id), 'stopped/done', JSON.stringify(h.world.get(id).thing.detail ?? null));
}

/**
 * CO2 from the air, water from an ore, electrolysis, Sabatier, then the Sabatier water piped back
 * to the electrolyzer. Every hop between plants is a same-plot pipe. Returns what was measured.
 */
async function propellantChain(t, { ore, ore_kg, ore_mJ, extract }) {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args), rateScale: 12 });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner, { battery_Wh: 500000 });
  const co2 = make('co2', owner, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [-40, -40], time: h.time, battery_Wh: 0 });
  const water = make('water', owner, h.design('isru-water-extractor.json'), { kind: 'placement', pos: [-40, 40], time: h.time, battery_Wh: 0 });
  water.state.ore = { [ore]: ore_kg };
  water.stock_mJ = { [ore]: ore_mJ };
  const elec = make('elec', owner, h.design('isru-electrolyzer.json'), { kind: 'placement', pos: [40, 40], time: h.time, battery_Wh: 0 });
  const sab = make('sab', owner, h.design('isru-sabatier.json'), { kind: 'placement', pos: [40, -40], time: h.time, battery_Wh: 0 });
  h.add(co2, water, elec, sab);
  const plants = ['co2', 'water', 'elec', 'sab'];
  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);
  const mJ0 = heldMJ(h, plants), kg0 = heldKg(h, plants);

  // 1. CO2 capture and water extraction, then pipe CO2 to the Sabatier reactor and water to the electrolyzer.
  h.world.command(owner, 'co2', { kind: 'refine', recipe: 'co2_capture', target_kg: 0.5 });
  h.world.program(owner, 'water', [
    { kind: 'refine', recipe: extract, target_kg: 1.2 },
    { kind: 'transfer', to: 'elec', seconds: 60, resource: 'water', kg: 1.2 },
  ]);
  await runTo(h, 'co2');
  await runTo(h, 'water');
  const extraction = computeRefiningBatch(extract, 1.2 / REFINING_RECIPES[extract].outputs.water);
  const tailings_kg = h.world.get('water').state.stock.tailings;
  assert.ok(near(tailings_kg, extraction.outputs_kg.tailings), 'tailings stay at the extractor');
  assert.ok(near(h.world.get('water').state.ore?.[ore] ?? 0, ore_kg - extraction.inputs_kg[ore]));
  assert.ok(near(h.world.get('elec').state.stock.water, 1.2));
  h.world.command(owner, 'co2', { kind: 'transfer', to: 'sab', seconds: 60, resource: 'co2', kg: 0.5 });
  await runTo(h, 'co2', 60000, 500);
  assert.ok(near(h.world.get('sab').state.stock.co2, 0.5));

  // 2. Electrolyse 1 kg of water: 2 H2O -> 2 H2 + O2. Pipe all the hydrogen to the Sabatier reactor.
  h.world.program(owner, 'elec', [
    { kind: 'refine', recipe: 'electrolyze_water', batches: 1 },
    { kind: 'transfer', to: 'sab', seconds: 60, resource: 'hydrogen' },
  ]);
  await runTo(h, 'elec');
  const h2_kg = (2 * M.h2) / (2 * M.h2o), o2_kg = M.o2 / (2 * M.h2o);
  assert.ok(near(h.world.get('elec').state.stock.oxygen, o2_kg));
  assert.ok(near(h.world.get('elec').state.stock.water, 0.2), 'the unelectrolysed water stays');
  assert.equal(h.world.get('elec').state.stock.hydrogen ?? 0, 0);
  assert.ok(near(h.world.get('sab').state.stock.hydrogen, h2_kg));

  // 3. Sabatier, half a batch: 0.5 kg CO2 + 4 H2 -> CH4 + 2 H2O. Pipe its water back to the electrolyzer.
  h.world.program(owner, 'sab', [
    { kind: 'refine', recipe: 'sabatier', batches: 0.5 },
    { kind: 'transfer', to: 'elec', seconds: 60, resource: 'water' },
  ]);
  await runTo(h, 'sab');
  const methane_kg = 0.5 * M.ch4 / M.co2, made_water_kg = 0.5 * (2 * M.h2o) / M.co2, used_h2_kg = 0.5 * (4 * M.h2) / M.co2;
  const sab_after = h.world.get('sab');
  assert.ok(near(sab_after.state.stock.methane, methane_kg));
  assert.ok(near(sab_after.state.stock.hydrogen, h2_kg - used_h2_kg), 'the spare hydrogen stays');
  assert.equal(sab_after.state.stock.co2 ?? 0, 0);
  assert.equal(sab_after.state.stock.water ?? 0, 0);
  assert.ok(near(h.world.get('elec').state.stock.water, 0.2 + made_water_kg), 'Sabatier water is recycled to the electrolyzer');
  // Stoichiometry: CH4 per CO2 and H2 per CO2 by molar mass.
  assert.ok(near(methane_kg / 0.5, M.ch4 / M.co2) && near(used_h2_kg / 0.5, 4 * M.h2 / M.co2));

  // Mass: everything held is the ore plus the atmosphere captured (nothing vents in this chain).
  assert.ok(near(heldKg(h, plants), kg0 + 0.5, 1e-9), `mass ${heldKg(h, plants)} vs ${kg0 + 0.5}`);
  // Energy: every metered refine millijoule is held in stock, exactly.
  const refine_mJ = sum(rows(h, 'refine'));
  const expected_mJ = [
    computeRefiningBatch('co2_capture', 0.5 / REFINING_RECIPES.co2_capture.outputs.co2).energy_mJ,
    extraction.energy_mJ,
    computeRefiningBatch('electrolyze_water', 1).energy_mJ,
    computeRefiningBatch('sabatier', 0.5).energy_mJ,
  ].reduce((a, b) => a + b, 0);
  assert.equal(refine_mJ, expected_mJ);
  assert.equal(heldMJ(h, plants), mJ0 + refine_mJ, 'exact integer stock_mJ conservation');
  assert.equal(h.world.get('water').thing.stock_mJ?.tailings ?? 0, 0, 'tailings carry no energy');
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
  return { methane_kg, refine_mJ, tailings_kg, methane_mJ: sab_after.thing.stock_mJ.methane };
}

test('full propellant chain from water_ice: CO2 capture, ice melt, electrolysis, Sabatier, water recycled', async (t) => {
  const ice = await propellantChain(t, { ore: 'water_ice', ore_kg: 5, ore_mJ: 250000, extract: 'extract_water_ice' });
  assert.ok(ice.methane_mJ > 0);
  // About 126 MJ of electricity per kg CH4 from ice, most of it electrolysis.
  const MJ_per_kg = ice.refine_mJ / 1e9 / ice.methane_kg;
  assert.ok(MJ_per_kg > 110 && MJ_per_kg < 140, `${MJ_per_kg} MJ/kg CH4`);
});

test('full propellant chain from clay_phyllosilicate costs far more per kg CH4 than ice and leaves tailings', async (t) => {
  const clay = await propellantChain(t, { ore: 'clay_phyllosilicate', ore_kg: 20, ore_mJ: 900000, extract: 'extract_water_clay' });
  const ice = await propellantChain(t, { ore: 'water_ice', ore_kg: 5, ore_mJ: 250000, extract: 'extract_water_ice' });
  assert.ok(near(clay.methane_kg, ice.methane_kg));
  const clayMJ = clay.refine_mJ / 1e9 / clay.methane_kg, iceMJ = ice.refine_mJ / 1e9 / ice.methane_kg;
  assert.ok(clayMJ > 1.5 * iceMJ, `clay ${clayMJ} vs ice ${iceMJ} MJ per kg CH4`);
  // 1.2 kg of water from clay leaves 13.8 kg of tailings; from ice, under 0.08 kg.
  assert.ok(near(clay.tailings_kg, 1.2 / 0.08 * 0.92) && clay.tailings_kg > 100 * ice.tailings_kg);
});

test('MOXIE oxygen, polyethylene synthesis and an HDPE part fabricated on Mars with exact embodied energy', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args), rateScale: 12 });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner, { battery_Wh: 500000 });
  const co2 = make('co2', owner, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [-40, -40], time: h.time, battery_Wh: 0 });
  const elec = make('elec', owner, h.design('isru-electrolyzer.json'), { kind: 'placement', pos: [40, 40], time: h.time, battery_Wh: 0 });
  const sab = make('sab', owner, h.design('isru-sabatier.json'), { kind: 'placement', pos: [40, -40], time: h.time, battery_Wh: 0 });
  // Methane and hydrogen from an earlier Sabatier run and electrolysis, with their embodied energy.
  sab.state.stock = { methane: 1, hydrogen: 0.2 };
  sab.stock_mJ = { methane: 120000000, hydrogen: 35000000 };
  const fab = make('fab', owner, h.design('fabricator.json'), { kind: 'placement', pos: [0, 30], time: h.time, battery_Wh: 0 });
  const panel = makeDesign({ name: 'HDPE panel', kind: 'structure', parts: [{ type: 'box', material: 'hdpe', size: [0.1, 0.1, 0.1] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, panel, true));
  assert.equal(panel.stats.manufacturability.isru_fabricable, true);
  assert.deepEqual(Object.keys(panel.stats.manufacturability.feedstocks_kg), ['polymer_hdpe']);
  h.add(co2, elec, sab, fab);
  const plants = ['co2', 'elec', 'sab', 'fab'];
  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);

  // 1. Capture CO2; pipe 1 kg to the electrolyzer and 2 kg to the Sabatier reactor.
  h.world.program(owner, 'co2', [
    { kind: 'refine', recipe: 'co2_capture', target_kg: 3.2 },
    { kind: 'transfer', to: 'elec', seconds: 60, resource: 'co2', kg: 1 },
    { kind: 'transfer', to: 'sab', seconds: 60, resource: 'co2', kg: 2 },
  ]);
  await runTo(h, 'co2');
  const mJ0 = heldMJ(h, plants), kg0 = heldKg(h, plants);
  const refine0 = sum(rows(h, 'refine'));

  // 2. MOXIE: 2 CO2 -> 2 CO + O2. Oxygen goes to the tank; CO is vented and carries no energy.
  h.world.command(owner, 'elec', { kind: 'refine', recipe: 'moxie_o2', batches: 1 });
  await runTo(h, 'elec');
  const moxie = computeRefiningBatch('moxie_o2', 1);
  const elecAfter = h.world.get('elec');
  assert.ok(near(elecAfter.state.stock.oxygen, M.o2 / (2 * M.co2)));
  assert.equal(elecAfter.state.stock.co2 ?? 0, 0);
  assert.equal(elecAfter.state.stock.co, undefined, 'CO is vented, not stored');
  assert.ok(near(moxie.vented_kg.co, 1 - M.o2 / (2 * M.co2)));
  assert.ok(near(heldKg(h, plants), kg0 - moxie.vented_kg.co), 'mass held drops by exactly the vented CO');

  // 3. CH4 + CO2 + 2 H2 -> C2H4 + 2 H2O, then pipe the polyethylene to the fabricator.
  const need_kg = panel.stats.manufacturability.feedstocks_kg.polymer_hdpe;
  h.world.program(owner, 'sab', [
    { kind: 'refine', recipe: 'synthesize_polymer', target_kg: need_kg + 0.01 },
    { kind: 'transfer', to: 'fab', seconds: 60, resource: 'polymer_hdpe' },
  ]);
  await runTo(h, 'sab');
  const poly = computeRefiningBatch('synthesize_polymer', (need_kg + 0.01) / REFINING_RECIPES.synthesize_polymer.outputs.polymer_hdpe);
  assert.ok(near(h.world.get('fab').state.stock.polymer_hdpe, poly.outputs_kg.polymer_hdpe));
  assert.ok(near(h.world.get('sab').state.stock.water, poly.outputs_kg.water));
  assert.ok(near(h.world.get('sab').state.stock.methane, 1 - poly.inputs_kg.methane));
  assert.ok(near(h.world.get('sab').state.stock.co2, 2 - poly.inputs_kg.co2));
  assert.equal(sum(rows(h, 'refine')) - refine0, moxie.energy_mJ + poly.energy_mJ);
  assert.equal(heldMJ(h, plants), mJ0 + moxie.energy_mJ + poly.energy_mJ, 'stock_mJ conserved through MOXIE, synthesis and the pipe');

  // 4. Fabricate the HDPE panel from the piped polyethylene.
  const hdpe_mJ = h.world.get('fab').thing.stock_mJ.polymer_hdpe;
  h.world.command(owner, 'fab', { kind: 'build', design_id: panel.id });
  const product = () => h.world.near('jezero', [0, 30], 64).things.find(({ thing }) => thing.design_id === panel.id)?.thing;
  await h.until(product, 1800000, 2000);
  assert.ok(product(), 'HDPE panel built');
  const buildDraw = sum(rows(h, 'build'));
  assert.equal(buildDraw, Math.round(panel.stats.cost_J * 1000));
  const used_mJ = hdpe_mJ - (h.world.get('fab').thing.stock_mJ?.polymer_hdpe ?? 0);
  assert.ok(used_mJ > 0);
  assert.equal(product().embodied_mJ, buildDraw + used_mJ, 'embodied_mJ = build draw + embodied energy of the polyethylene used');
  assert.ok(near(h.world.get('fab').state.stock?.polymer_hdpe ?? 0, poly.outputs_kg.polymer_hdpe - need_kg));
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
});

test('a legacy saved thing with no stock, ore or stock_mJ loads cleanly and feeds a refinery through the soil fallback', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args), rateScale: 12 });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner, { battery_Wh: 500000 });
  const hauler = make('hauler', owner, h.design('hauler.json'), { pos: [0, -30], time: h.time });
  hauler.state.soil = [0, 0.5];
  hauler.soil_mJ = 700000;
  const smelter = make('smelter', owner, h.design('isru-smelter.json'), { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: 0 });
  h.add(hauler, smelter);

  // Rewrite the stored rows as an older server wrote them: no stock, ore or stock_mJ anywhere.
  h.close();
  const db = new DatabaseSync(path.join(h.dir, 'adf.db'));
  for (const id of ['hauler', 'smelter']) {
    const row = db.prepare('SELECT json FROM things WHERE id = ?').get(id);
    const thing = JSON.parse(row.json);
    delete thing.stock_mJ;
    delete thing.state.stock;
    delete thing.state.ore;
    db.prepare('UPDATE things SET json = ? WHERE id = ?').run(JSON.stringify(thing), id);
  }
  db.close();
  await h.open(h.time);

  const legacy = h.world.get('hauler');
  assert.equal(legacy.thing.stock_mJ, undefined);
  assert.equal(legacy.state.stock, undefined);
  assert.equal(legacy.state.ore, undefined);
  assert.equal(legacy.thing.soil_mJ, 700000);
  const shown = publicState(legacy.thing.state);
  assert.ok(shown.load_kg > 0 && near(shown.load_m3, 0.5, 1e-9));
  assert.equal(shown.stock, undefined);
  assert.equal(shown.ore, undefined);
  assert.equal(shown.fluid_m3, undefined);
  assert.deepEqual(legacy.state, { ...legacy.state, load_kg: shown.load_kg, load_m3: shown.load_m3 }, 'the row shows the standard public state');
  assert.equal(legacy.state.stock, undefined);
  assert.deepEqual(h.world.get('smelter').thing.state.soil, [0, 0]);
  assert.equal(h.world.get('smelter').state.load_kg, 0);

  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);
  // The hauler's default transfer moves its legacy soil, then the smelter splits it into ores and smelts iron.
  h.world.command(owner, 'hauler', { kind: 'transfer', to: 'smelter', seconds: 600 });
  await runTo(h, 'hauler', 600000, 1000);
  const delivered = h.world.get('smelter');
  assert.ok(near(delivered.thing.state.soil[1], 0.5, 1e-9));
  const soil_mJ = delivered.thing.soil_mJ;
  assert.ok(soil_mJ >= 700000, 'the delivered soil carries its energy and the haul');

  h.world.command(owner, 'smelter', { kind: 'refine', recipe: 'smelt_iron_ore', batches: 1 });
  await runTo(h, 'smelter');
  const after = h.world.get('smelter');
  const converted = oreFromSoil([0, 0.5]);
  assert.ok(near(after.state.ore.iron_oxide, converted.iron_oxide - 1, 1e-6));
  assert.ok(near(after.state.ore.regolith_basalt, converted.regolith_basalt, 1e-6));
  assert.ok(near(after.state.stock.iron_steel, 0.56) && near(after.state.stock.oxygen, 0.24) && near(after.state.stock.tailings, 0.2));
  assert.equal(after.thing.soil_mJ, 0);
  assert.deepEqual(after.thing.state.soil, [0, 0]);
  const refine_mJ = sum(rows(h, 'refine'));
  assert.equal(refine_mJ, computeRefiningBatch('smelt_iron_ore', 1).energy_mJ);
  assert.equal(sumMap(after.thing.stock_mJ), soil_mJ + refine_mJ, 'soil_mJ moves into stock_mJ exactly');
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
});

// ---------- the surface an agent uses: HTTP, MCP tools and the guide ----------

/** An open-mode server on a test world with a signed-in MCP client, as play-mcp-surface.test.js builds it. */
async function mcpServer(t) {
  let market;
  const h = await harness(t, { owed: (...args) => market?.bankFloor(...args) ?? 0,
    timers: { next: (skip) => market?.timers.next(skip) ?? null, fire: (...args) => market.timers.fire(...args) } });
  market = makeMarketRuntime(h.store.econ);
  market.attach(h.world);
  const readBudget = { admit() {}, spend() {}, run: async (_req, fn) => fn() };
  const app = express();
  let url;
  await mountApi(app, { root, store: h.store, stage: h.world, previews: {}, readBudget, publicUrl: () => url });
  app.use(sendError);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;
  const key = makeKey();
  const ada = h.store.createPlayer('Ada', key.keyHash);
  const client = new Client({ name: 'refine-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + key.token } } }));
  t.after(() => client.close());
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  return { h, ada, url, call, json: async (route) => (await fetch(url + route)).json(), data: (reply) => JSON.parse(reply.content[0].text) };
}

test('GET /api/catalog, GET /api/recipes and MCP catalog carry the ISRU apparatus, resources, fabrication rules and 17 balanced recipes', async (t) => {
  const { json, call, data } = await mcpServer(t);
  const viaHttp = await json('/api/catalog'), recipes = await json('/api/recipes');
  const viaMcp = data(await call('catalog'));
  const plain = (value) => JSON.parse(JSON.stringify(value));
  for (const catalog of [viaHttp, viaMcp]) {
    assert.deepEqual(Object.keys(catalog.isru_apparatus), ['co2_capture', 'water_extractor', 'electrolyzer', 'sabatier_reactor', 'smelter']);
    assert.deepEqual(catalog.isru_apparatus, plain(ISRU_APPARATUS));
    assert.equal(Object.keys(catalog.raw_ores).length, 7);
    assert.equal(Object.keys(catalog.feedstocks).length, 8);
    assert.equal(Object.keys(catalog.refined_fluids).length, 5);
    assert.deepEqual(catalog.raw_ores, plain(RAW_ORES));
    assert.deepEqual(catalog.feedstocks, plain(FEEDSTOCKS));
    assert.deepEqual(catalog.refined_fluids, plain(REFINED_FLUIDS));
    assert.deepEqual(catalog.material_fabrication, plain(MATERIAL_FABRICATION));
    assert.equal(catalog.material_fabrication.steel.isru_fabricable, true);
    assert.equal(catalog.material_fabrication.electronics.earth_only, true);
    assert.equal(catalog.part_fabrication.battery.earth_only, true);
    assert.equal(catalog.apparatus_fabrication.smelter.isru_fabricable, true);
    assert.deepEqual(Object.keys(catalog.recipes).sort(), Object.keys(REFINING_RECIPES).sort());
    assert.equal(Object.keys(catalog.recipes).length, 17);
    for (const [id, recipe] of Object.entries(catalog.recipes)) {
      assert.equal(recipe.mass_balanced, true, id);
      assert.equal(recipe.id, id);
      assert.ok(recipe.energy_MJ_per_batch > 0 && recipe.MJ_per_kg_primary > 0 && recipe.apparatus in ISRU_APPARATUS, id);
    }
    assert.equal(catalog.materials.aluminum.density, 2700, 'what was there stays');
  }
  assert.deepEqual(Object.keys(recipes).sort(), ['feedstocks', 'isru_apparatus', 'raw_ores', 'recipes', 'refined_fluids']);
  assert.deepEqual(recipes.recipes, viaHttp.recipes);
  assert.deepEqual(recipes.isru_apparatus, viaHttp.isru_apparatus);
  assert.equal(recipes.recipes.sabatier.apparatus, 'sabatier_reactor');
});

test('MCP design_validate reports manufacturability: feedstocks for an ISRU design, earth_only_parts for electronics or a battery', async (t) => {
  const { call, data } = await mcpServer(t);
  const steel = data(await call('design_validate', { design: { name: 'Steel beam', kind: 'structure',
    parts: [{ type: 'box', material: 'steel', size: [2, 0.2, 0.2], pos: [0, 0.1, 0] }] } }));
  assert.equal(steel.ok, true, JSON.stringify(steel.errors));
  assert.equal(steel.manufacturability.isru_fabricable, true);
  assert.ok(near(steel.manufacturability.feedstocks_kg.iron_steel, steel.mass_kg, 1e-6));
  assert.equal(steel.manufacturability.earth_only_kg, 0);
  assert.deepEqual(steel.manufacturability.earth_only_parts, []);

  for (const part of [
    { type: 'box', material: 'electronics', size: [0.2, 0.2, 0.2], pos: [0, 0.3, 0] },
    { type: 'battery', chem: 'lfp', size: [0.2, 0.2, 0.2], pos: [0, 0.3, 0] },
  ]) {
    const earth = data(await call('design_validate', { design: { name: 'Mixed', kind: 'structure',
      parts: [{ type: 'box', material: 'steel', size: [1, 0.2, 1], pos: [0, 0.1, 0] }, part] } }));
    assert.equal(earth.ok, true, JSON.stringify(earth.errors));
    assert.equal(earth.manufacturability.isru_fabricable, false, part.type);
    assert.ok(earth.manufacturability.earth_only_kg > 0);
    assert.equal(earth.manufacturability.earth_only_parts.length, 1);
    assert.equal(earth.manufacturability.earth_only_parts[0].type, part.type);
    assert.ok(earth.manufacturability.earth_only_parts[0].reason.length > 0);
    assert.ok(near(earth.manufacturability.total_feedstock_kg + earth.manufacturability.earth_only_kg, earth.mass_kg, 1e-6));
  }
});

test('MCP machine_command runs refine and transfer (resource, kg) and refuses with codes, hints and details', async (t) => {
  const { h, ada, call, data } = await mcpServer(t);
  h.plot(ada, [0, 300]);
  h.add(make('bank', ada, h.design('battery-bank.json'), { kind: 'placement', pos: [-40, 300], time: h.time, battery_Wh: 200000 }));
  h.add(make('co2', ada, h.design('isru-co2-capture.json'), { kind: 'placement', pos: [0, 340], time: h.time, battery_Wh: 0 }));
  h.add(make('sab', ada, h.design('isru-sabatier.json'), { kind: 'placement', pos: [40, 340], time: h.time, battery_Wh: 0 }));
  h.add(make('elec', ada, h.design('isru-electrolyzer.json'), { kind: 'placement', pos: [40, 260], time: h.time, battery_Wh: 0 }));
  h.add(make('fab', ada, h.design('fabricator.json'), { kind: 'placement', pos: [0, 260], time: h.time, battery_Wh: 0 }));
  const plate = steelPlate(h, ada);
  const bank = h.design('battery-bank.json');

  // A refine, then a piped transfer of part of its output.
  const ran = await call('machine_command', { id: 'co2', action: { kind: 'refine', recipe: 'co2_capture', target_kg: 0.2 } });
  assert.ok(!ran.isError, ran.content[0].text);
  await runTo(h, 'co2');
  assert.ok(near(h.world.get('co2').state.stock.co2, 0.2));
  const piped = await call('machine_command', { id: 'co2', action: { kind: 'transfer', to: 'sab', seconds: 60, resource: 'co2', kg: 0.05 } });
  assert.ok(!piped.isError, piped.content[0].text);
  await runTo(h, 'co2', 60000, 500);
  assert.ok(near(h.world.get('sab').state.stock.co2, 0.05));
  assert.ok(near(h.world.get('co2').state.stock.co2, 0.15));

  const refused = async (id, action, code, hint) => {
    const reply = await call('machine_command', { id, action });
    assert.equal(reply.isError, true, code);
    assert.equal(reply.structuredContent.error, code, reply.content[0].text);
    assert.match(reply.content[0].text, hint, code);
    return reply.structuredContent;
  };
  const feed = await refused('fab', { kind: 'build', design_id: plate.id }, 'missing_feedstock', /Stock the fabricator with the missing refined feedstocks from catalog\.recipes/);
  assert.equal(feed.detail.missing[0].resource, 'iron_steel');
  assert.ok(feed.detail.missing[0].deficit_kg > 0);
  assert.deepEqual(feed.detail.missing[0].recipes, recipesProducing('iron_steel'));
  const earth = await refused('fab', { kind: 'build', design_id: bank.id }, 'earth_only_component', /Only ISRU-fabricable parts can be built on Mars/);
  assert.ok(earth.detail.earth_only_kg > 0 && earth.detail.earth_only_parts.some((part) => part.type === 'battery'));
  const input = await refused('elec', { kind: 'refine', recipe: 'electrolyze_water', batches: 1 }, 'missing_input', /Transfer the required raw ores/);
  assert.equal(input.detail.missing[0].resource, 'water');
  await refused('bank', { kind: 'refine', recipe: 'co2_capture', batches: 1 }, 'not_refinery', /Deploy a structure with an ISRU apparatus part/);
  const wrong = await refused('co2', { kind: 'refine', recipe: 'sabatier', batches: 1 }, 'wrong_apparatus', /matching apparatus type/);
  assert.equal(wrong.detail.required_apparatus, 'sabatier_reactor');
  // storage_full from a machine is about the refinery's room, not the site's room for designs.
  await refused('co2', { kind: 'refine', recipe: 'co2_capture', target_kg: 1e7 }, 'storage_full', /The refinery has no tank/);
  // The schema's bounds hold: no recipe outside catalog.recipes, never batches and target_kg together.
  assert.equal((await call('machine_command', { id: 'co2', action: { kind: 'refine', recipe: 'nope', batches: 1 } })).structuredContent.error, 'bad_input');
  assert.equal((await call('machine_command', { id: 'co2', action: { kind: 'refine', recipe: 'co2_capture', batches: 1, target_kg: 1 } })).structuredContent.error, 'bad_input');
});

test('MCP guide topics tell of the ISRU parts, refine, and the missing_feedstock and earth_only_component stops', async (t) => {
  const { call } = await mcpServer(t);
  const read = async (topic) => (await call('guide', { topic })).content[0].text;
  const design = await read('design');
  for (const word of ['co2_capture', 'water_extractor', 'electrolyzer', 'sabatier_reactor', 'smelter', 'manufacturability', 'earth_only_parts', 'refinery_W', '| co2 |']) {
    assert.ok(design.includes(word.replace('| co2 |', 'co2 | empty')), 'design names ' + word);
  }
  const machines = await read('machines');
  for (const word of ['`refine`', '`resource`', '`kg`', 'missing_feedstock', 'earth_only_component', 'missing_input', 'not_refinery', 'wrong_apparatus', 'storage_full']) {
    assert.ok(machines.includes(word), 'machines names ' + word);
  }
  const energy = await read('energy');
  for (const word of ['missing_feedstock', 'earth_only_component', 'catalog.recipes', 'extract_water_ice', 'sabatier', 'embodied_mJ', 'Raw soil or ore is never built into anything']) {
    assert.ok(energy.includes(word), 'energy names ' + word);
  }
});

test('open refine leg reserves its storage draw in powerLegs and wallet.spendable_J so pay cannot breach bank_floor', async (t) => {
  let h, runtime;
  h = await harness(t, {
    timers: {
      next: (skip) => runtime ? runtime.timers.next(skip) : h?.store?.econ.market.next(skip) ?? null,
      fire: (...args) => runtime.timers.fire(...args),
    },
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime ? runtime.meter(...args) : h.store.econ.meter(...args),
  });
  const ann = h.player('Ann'), bob = h.player('Bob');
  h.plot(ann, [0, 0]);
  h.plot(bob, [200, 0]);
  // 20 kWh = 72 MJ in bank; a stock smelter refining iron draws ~40 MJ in a single round leg.
  addPower(h, ann, { battery_Wh: 20000 });
  const smelter = make('smelter', ann, h.design('isru-smelter.json'), { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: 0 });
  smelter.state.ore = { iron_oxide: 20 };
  smelter.stock_mJ = { iron_oxide: 0 };
  h.add(smelter);

  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const wallet = makeWallet(h.store.econ, () => h.world);
  const gifts = makeEconWrites({ econ: h.store.econ, stage: h.world });
  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);

  h.world.command(ann, 'smelter', { kind: 'refine', recipe: 'smelt_iron_ore', batches: 4 });
  await h.until(() => h.world.get('smelter').state.activity === 'refine', 120000, 100);
  await h.at(h.time + 300);

  const legs = h.world.powerLegs('jezero', h.time, ann.id);
  assert.ok(legs.some((leg) => leg.kind === 'refine'), 'open refine leg must appear in powerLegs');

  const funds = wallet.funds('jezero', ann.id, h.time, { checkGrants: true });
  assert.ok(funds.spendable_J < funds.bank_J, `spendable_J (${funds.spendable_J}) must reserve open refine leg below bank_J (${funds.bank_J})`);

  // Overspending into the reserved refine leg must be refused.
  assert.throws(
    () => gifts.pay(ann, { site: 'jezero', to: bob.id, J: Math.floor(funds.bank_J - 1000) }),
    { status: 409, message: 'insufficient_balance' },
  );

  // Paying up to the safe spendable balance succeeds without breaching bank_floor when the leg finishes.
  const safePay = Math.floor(funds.spendable_J);
  assert.ok(safePay > 0);
  gifts.pay(ann, { site: 'jezero', to: bob.id, J: safePay });

  await h.at(h.time + 400000);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
});

test('tiny sub-EPS refine batch with zero input stock is refused with missing_input rather than minting output', async (t) => {
  const h = await harness(t, { withMeter: true });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  addPower(h, owner);
  const smelter = make('smelter', owner, h.design('isru-smelter.json'), { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: 0 });
  h.add(smelter);

  assert.throws(
    () => h.world.command(owner, 'smelter', { kind: 'refine', recipe: 'smelt_iron_ore', batches: 1e-12 }),
    (err) => err.status === 409 && err.message === 'missing_input' && err.detail?.missing?.[0]?.resource === 'iron_oxide',
  );
  assert.equal(h.world.get('smelter').state.stock?.iron_steel ?? 0, 0);
});

