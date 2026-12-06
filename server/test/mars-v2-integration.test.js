// End-to-end integration test exercising all four Mars v2 workstreams together:
// 1. NASA Mars mineral maps & site-specific resource-aware mining
// 2. Physics-based ISRU refineries (CO2 capture, water extraction from real clay,
//    electrolysis, Sabatier methanation, iron smelting) & strict feedstock fabrication
// 3. Voxelized 3D diggable terrain carved automatically by real machine digs
// 4. Zero-skip live economy audit, net_worth_J conservation (including stock_mJ
//    and fabrication.feedstock_mJ), paid soil delivery with paired ore, and leaderboard
import assert from 'node:assert/strict';
import test from 'node:test';
import { MINERAL_KEYS, oreMassKg } from '../../shared/resources.js';
import { makeBooks } from '../econ/books.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { makeDesign } from '../input.js';
import { harness, make } from './world-fixture.js';

const site = 'jezero';

function assertNetWorthIdentity(row, label) {
  const b = row.assets_breakdown;
  const breakdownSum =
    b.machines_embodied_J +
    b.structures_embodied_J +
    b.machine_batteries_J +
    b.cargo_inventory_J +
    b.active_builds_J +
    b.groundwork_J;
  assert.equal(row.assets_embodied_J, breakdownSum, `${label}: assets_embodied_J === sum(breakdown)`);
  if (row.bank_J !== undefined) {
    assert.equal(row.liquid_bank_J + row.escrow_J, row.bank_J, `${label}: liquid + escrow === bank`);
  }
  assert.equal(
    row.net_worth_J,
    row.liquid_bank_J + row.escrow_J + row.title_J + row.assets_embodied_J,
    `${label}: net_worth_J identity`,
  );
  assert.equal(
    row.net_worth_mJ,
    row.liquid_bank_mJ + row.escrow_mJ + row.title_mJ + row.assets_embodied_mJ,
    `${label}: exact mJ identity`,
  );
}

test('Mars v2 end-to-end: NASA mineral survey -> dig + 3D voxel carve -> ISRU propellant & steel chain -> fabrication -> paid ore-soil delivery -> zero-skip live audit & net_worth_J', { timeout: 120000 }, async (t) => {
  let runtime;
  const h = await harness(t, {
    timers: {
      next: (skip) => runtime?.timers.next(skip) ?? null,
      fire: (...args) => runtime.timers.fire(...args),
    },
    meter: (...args) => runtime?.meter(...args),
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    socket: (...args) => runtime?.socket(...args) ?? null,
    delivery: (...args) => runtime?.delivery(...args) ?? null,
    lessor: (id) => runtime?.lessor(id) ?? null,
    energyDelivery: (...args) => runtime?.energyDelivery(...args),
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const market = makeMarket({ econ: h.store.econ, stage: h.world });
  const reads = makeEconReads({ econ: h.store.econ, stage: h.world, market });
  const books = makeBooks(h.store.econ, h.world);

  // 1. Workstream 1: Verify NASA mineral map exposes distinct Jezero vs Korolev geology.
  const jezeroMap = h.world.minerals('jezero', { pos: [0, 0], radius_m: 1000, mineral: 'water_ice' });
  const korolevMap = h.world.minerals('korolev', { pos: [0, 0], radius_m: 1000, mineral: 'water_ice' });
  assert.ok(jezeroMap.zones.length > 0 && korolevMap.zones.length > 0, 'both sites expose mineral zones');
  assert.ok(jezeroMap.grid && korolevMap.grid, 'regional mineral grids returned');
  const maxOf = (g) => Math.max(...g.cells.map((c) => Number(c.value) || 0));
  assert.ok(
    maxOf(korolevMap.grid) > maxOf(jezeroMap.grid) * 5,
    `Korolev water_ice (${maxOf(korolevMap.grid)}) vastly exceeds Jezero (${maxOf(jezeroMap.grid)})`,
  );

  // Set up two players: Pioneer (miners + full ISRU refinery complex + fabricator) and Buyer (paid soil delivery bin).
  const pioneer = h.player('Pioneer');
  const buyer = h.player('Buyer');
  h.plot(pioneer, [0, 0]);
  h.plot(buyer, [200, 0]);

  const diggerDesign = h.design('excavator.json');
  const bankDesign = h.design('battery-bank.json');
  const binDesign = h.design('feed-bin.json');
  const fabDesign = h.design('fabricator.json');
  const smelterDesign = h.design('isru-smelter.json');
  const co2Design = h.design('isru-co2-capture.json');
  const waterDesign = h.design('isru-water-extractor.json');
  const elecDesign = h.design('isru-electrolyzer.json');
  const sabatierDesign = h.design('isru-sabatier.json');

  // ISRU-fabricable steel structure (requires iron_steel from smelted Mars iron_oxide).
  const steelPlate = makeDesign({
    name: 'ISRU Steel Plate',
    kind: 'structure',
    parts: [{ type: 'box', material: 'steel', size: [0.15, 0.05, 0.15] }],
  });
  h.store.transaction(() => h.store.putDesign(pioneer.id, steelPlate, true));

  h.add(
    make('p-bank', pioneer, bankDesign, { kind: 'placement', pos: [24, 0], time: h.time, battery_Wh: 200_000 }),
    make('p-digger', pioneer, diggerDesign, { pos: [-10, -10], time: h.time }),
    make('p-smelter', pioneer, smelterDesign, { kind: 'placement', pos: [12, 0], time: h.time, battery_Wh: 0 }),
    make('p-water', pioneer, waterDesign, { kind: 'placement', pos: [12, 14], time: h.time, battery_Wh: 0 }),
    make('p-co2', pioneer, co2Design, { kind: 'placement', pos: [12, -14], time: h.time, battery_Wh: 0 }),
    make('p-elec', pioneer, elecDesign, { kind: 'placement', pos: [0, 14], time: h.time, battery_Wh: 0 }),
    make('p-sabatier', pioneer, sabatierDesign, { kind: 'placement', pos: [-12, 14], time: h.time, battery_Wh: 0 }),
    make('p-fab', pioneer, fabDesign, { kind: 'placement', pos: [0, -14], time: h.time, battery_Wh: 0 }),
    make('b-bank', buyer, bankDesign, { kind: 'placement', pos: [200, 0], time: h.time, battery_Wh: 50_000 }),
    make('b-bin', buyer, binDesign, { kind: 'placement', pos: [185, 0], time: h.time, battery_Wh: 0 }),
  );

  // Establish clean initial live audit mark (skipped: []).
  const initialCheck = books.check({ site });
  assert.equal(initialCheck.ok, true, 'initial books check clean');
  assert.deepEqual(initialCheck.skipped, [], 'initial books check has zero skipped identities');

  // 2. Workstreams 1 + 3: Real excavator dig extracts NASA site ore AND carves 3D voxels!
  const beforeVoxels = JSON.parse(h.world.voxelsText(site, [-1, -1], 16));
  assert.equal(beforeVoxels.chunks.length, 0, 'virgin dig zone starts with zero modified voxel chunks');

  h.world.program(pioneer, 'p-digger', [
    { kind: 'dig', from: [-4, -4], to: [0, 0], depth_m: 0.7, on_full: 'next' },
  ]);
  await h.until(() => h.world.get('p-digger').thing.status === 'stopped', 1800_000, 5000);

  const dugState = h.world.get('p-digger').state;
  assert.ok(dugState.load_m3 > 0.15, `digger excavated ${dugState.load_m3} m3`);
  assert.ok(dugState.ore && oreMassKg(dugState.ore) > 200, 'digger carries real NASA ore');
  assert.ok(Math.abs(dugState.load_kg - oreMassKg(dugState.ore)) < 1e-6, 'no double-counting of soil + ore mass');
  assert.ok(dugState.ore.iron_oxide > 20, `Jezero ore has iron_oxide=${dugState.ore.iron_oxide} kg`);
  assert.ok(dugState.ore.clay_phyllosilicate > 5, `Jezero ore has clay_phyllosilicate=${dugState.ore.clay_phyllosilicate} kg`);

  const afterVoxels = JSON.parse(h.world.voxelsText(site, [-1, -1], 16));
  assert.ok(afterVoxels.chunks.length > 0, 'real excavator dig automatically carved persistent 3D voxel chunks');

  // 3. Workstream 2: Transfer dug ore to smelter, smelt real iron_oxide -> iron_steel,
  //    piped-transfer iron_steel -> fabricator, and build ISRU steel plate!
  const dugSnapshot = { ...dugState.ore };
  h.world.program(pioneer, 'p-digger', [{ kind: 'transfer', to: 'p-smelter', seconds: 600 }]);
  await h.until(() => h.world.get('p-digger').thing.status === 'stopped', 600_000, 2000);

  // Confirm raw mined dirt cannot be fabricated directly at p-fab.
  assert.throws(() => h.world.command(pioneer, 'p-fab', { kind: 'build', design_id: steelPlate.id }), /missing_feedstock/);

  // Smelt iron_oxide from the real dug NASA ore!
  const smeltBatches = Math.ceil(steelPlate.stats.mass_kg / 0.56) + 1;
  h.world.command(pioneer, 'p-smelter', { kind: 'refine', recipe: 'smelt_iron_ore', batches: smeltBatches });
  await h.until(() => h.world.get('p-smelter').thing.status === 'stopped', 14_400_000, 10_000);
  assert.equal(h.world.get('p-smelter').thing.status, 'stopped', 'smelter finished iron smelting');

  const smelterAfter = h.world.get('p-smelter').state;
  assert.ok(
    Math.abs((smelterAfter.ore?.iron_oxide ?? 0) - (dugSnapshot.iron_oxide - smeltBatches)) < 1e-4,
    `smelt_iron_ore consumed exact real dug iron_oxide (got ${smelterAfter.ore?.iron_oxide}, expected ${dugSnapshot.iron_oxide - smeltBatches})`,
  );
  // Untouched real NASA minerals (like clay_phyllosilicate) must survive intact!
  assert.ok(
    Math.abs((smelterAfter.ore?.clay_phyllosilicate ?? 0) - dugSnapshot.clay_phyllosilicate) < 1e-4,
    'real dug clay_phyllosilicate preserved untouched during iron smelting',
  );
  assert.ok((smelterAfter.stock?.iron_steel ?? 0) >= steelPlate.stats.mass_kg, 'smelter produced iron_steel');

  // Verify net_worth_J includes refined stock_mJ in cargo_inventory_J!
  const balAfterSmelt = reads.balance(pioneer.id, pioneer).balances.find((b) => b.site === site);
  assertNetWorthIdentity(balAfterSmelt, 'pioneer-after-smelt');
  assert.ok(balAfterSmelt.assets_breakdown.cargo_inventory_J > 0, 'cargo_inventory_J counts refined stock_mJ');

  // Piped transfer refined iron_steel -> p-fab and fabricate the steel plate!
  h.world.program(pioneer, 'p-smelter', [{ kind: 'transfer', to: 'p-fab', resource: 'iron_steel', seconds: 600 }]);
  await h.until(() => h.world.get('p-smelter').thing.status === 'stopped', 600_000, 2000);
  h.world.command(pioneer, 'p-fab', { kind: 'build', design_id: steelPlate.id });
  await h.until(() => h.world.get('p-fab').thing.status === 'stopped', 14_400_000, 10_000);
  const built = h.world.near(site, [0, -14], 64).things.filter(({ thing }) => thing.id.startsWith('built-'));
  assert.equal(built.length, 1, 'fabricated ISRU steel plate from smelted NASA Mars iron_oxide');

  // 4. Full Propellant Chain from REAL dug Jezero clay + Mars atmospheric CO2:
  //    p-smelter (clay_phyllosilicate) -> p-water (extract_water_clay) -> p-elec (electrolyze_water)
  //    + p-co2 (co2_capture) -> p-sabatier (sabatier -> CH4 + H2O)!
  h.world.program(pioneer, 'p-smelter', [{ kind: 'transfer', to: 'p-water', resource: 'clay_phyllosilicate', seconds: 600 }]);
  await h.until(() => h.world.get('p-smelter').thing.status === 'stopped', 600_000, 2000);

  const clayKg = h.world.get('p-water').state.ore?.clay_phyllosilicate ?? 0;
  assert.ok(clayKg >= 10, `water extractor received ${clayKg} kg of real dug Jezero clay`);
  h.world.command(pioneer, 'p-water', { kind: 'refine', recipe: 'extract_water_clay', batches: 10 });
  h.world.command(pioneer, 'p-co2', { kind: 'refine', recipe: 'co2_capture', batches: 1 });
  await h.until(
    () => h.world.get('p-water').thing.status === 'stopped' && h.world.get('p-co2').thing.status === 'stopped',
    14_400_000,
    10_000,
  );
  assert.ok((h.world.get('p-water').state.stock?.water ?? 0) >= 0.79, 'extracted real water (8% yield) from Jezero clay');
  assert.ok((h.world.get('p-co2').state.stock?.co2 ?? 0) >= 0.99, 'captured real CO2 from Martian atmosphere');

  h.world.program(pioneer, 'p-water', [{ kind: 'transfer', to: 'p-elec', resource: 'water', seconds: 600 }]);
  await h.until(() => h.world.get('p-water').thing.status === 'stopped', 600_000, 2000);
  h.world.command(pioneer, 'p-elec', { kind: 'refine', recipe: 'electrolyze_water', batches: 0.5 });
  await h.until(() => h.world.get('p-elec').thing.status === 'stopped', 14_400_000, 10_000);

  // Transfer H2 from electrolyzer and CO2 from CO2 capture to Sabatier reactor!
  h.world.program(pioneer, 'p-elec', [{ kind: 'transfer', to: 'p-sabatier', resource: 'hydrogen', seconds: 600 }]);
  h.world.program(pioneer, 'p-co2', [{ kind: 'transfer', to: 'p-sabatier', resource: 'co2', seconds: 600 }]);
  await h.until(
    () => h.world.get('p-elec').thing.status === 'stopped' && h.world.get('p-co2').thing.status === 'stopped',
    600_000,
    2000,
  );
  h.world.command(pioneer, 'p-sabatier', { kind: 'refine', recipe: 'sabatier', batches: 0.1 });
  await h.until(() => h.world.get('p-sabatier').thing.status === 'stopped', 14_400_000, 10_000);
  const sabState = h.world.get('p-sabatier').state;
  assert.ok((sabState.stock?.methane ?? 0) > 0.035, `Sabatier synthesized CH4=${sabState.stock?.methane} kg`);
  assert.ok((sabState.stock?.water ?? 0) > 0.08, `Sabatier recycled H2O=${sabState.stock?.water} kg`);

  // 5. Cross-branch seam proof: Paid foreign soil delivery order carrying real dug NASA soil + ore!
  const deliveryOrder = market.write.post(buyer, {
    kind: 'delivery', site, bin: 'b-bin', soil: 'regolith', m3: 5, price_J_per_m3: 500_000, expires: h.time + 14_400_000,
  });
  h.world.program(pioneer, 'p-digger', [
    { kind: 'dig', from: [-4, 2], to: [2, 6], depth_m: 0.35, on_full: 'next' },
    { kind: 'transfer', to: 'b-bin', order: deliveryOrder.id, seconds: 1800 },
  ]);
  await h.until(() => h.world.get('p-digger').thing.status === 'stopped', 7_200_000, 10_000);
  const buyerBin = h.world.get('b-bin').state;
  const diggerNow = h.world.get('p-digger');
  assert.ok(buyerBin.load_m3 > 0.1, `foreign buyer bin received real dug soil: digger=${JSON.stringify({ pos: diggerNow.state.pos, load: diggerNow.state.load_m3, battery: diggerNow.state.battery_Wh, reason: diggerNow.thing.reason })} bin=${JSON.stringify(buyerBin)}`);
  assert.ok(buyerBin.ore && MINERAL_KEYS.every((k) => Number.isFinite(buyerBin.ore[k])), 'foreign buyer bin also received paired NASA ore');

  // 6. Workstream 4: Zero-skip live economy audit & leaderboard verification!
  const finalCheck = books.check({ site });
  assert.deepEqual(finalCheck.skipped, [], 'final live audit skipped NOTHING');
  assert.deepEqual(finalCheck.violations, [], `expected zero audit violations, got ${JSON.stringify(finalCheck.violations)}`);
  assert.equal(finalCheck.ok, true, 'final live books check passed cleanly');
  const siteReport = finalCheck.report.sites[site];
  assert.ok(siteReport.consumption_by_kind.refine > 0, 'audit metered refining energy');
  assert.ok(siteReport.consumption_by_kind.build > 0, 'audit metered fabrication energy');
  assert.ok(siteReport.consumption_by_kind.dig > 0, 'audit metered digging energy');
  assert.ok(Math.abs(siteReport.residual_mJ) <= siteReport.residual_allowed_mJ, `energy residual within tolerance: ${siteReport.residual_mJ}`);
  assert.ok(siteReport.drift_mJ <= siteReport.spans_checked * 4, `span drift within rounding tolerance: ${siteReport.drift_mJ}`);

  const lb = reads.leaderboard(site);
  assert.equal(lb.leaderboard.length, 2, 'leaderboard has both players');
  assert.equal(lb.leaderboard[0].player, pioneer.id, 'Pioneer leads by net_worth_J');
  for (const row of lb.leaderboard) assertNetWorthIdentity(row, `lb-${row.name}`);
});

test('Cargo invariant: disaggregated ore blocks bulk dig (no stranded stock_mJ) and legacy soil uses unified ore table', { timeout: 60000 }, async (t) => {
  let h;
  h = await harness(t, { withMeter: true, meter: (...args) => h.store.econ.meter(...args), rateScale: 12 });
  const pioneer = h.player('Pioneer');
  h.plot(pioneer, [0, 0]);
  const digger = make('rover', pioneer, h.design('excavator.json'), { pos: [0, 0], time: h.time });
  digger.state.soil = [0, 0];
  digger.state.ore = { iron_oxide: 50 };
  digger.stock_mJ = { iron_oxide: 123_456 };
  h.add(digger);

  // Attempting to dig bulk soil while holding disaggregated ore stops 'full' without mutating stock_mJ or mixing soil.
  h.world.program(pioneer, 'rover', [{ kind: 'dig', from: [-4, -4], to: [4, 4], depth_m: 0.5 }]);
  await h.until(() => h.world.get('rover').thing.status === 'stopped', 600_000, 5000);
  const after = h.world.get('rover');
  assert.equal(after.thing.reason, 'full', 'rover holding disaggregated ore refuses bulk soil dig');
  assert.deepEqual(after.thing.state.soil, [0, 0], 'no bulk soil mixed onto disaggregated ore');
  assert.ok(after.state.load_m3 > 0 && after.state.load_kg === 50, 'disaggregated ore volume and mass preserved');
  assert.equal(after.state.ore.iron_oxide, 50, 'disaggregated ore preserved intact');
  assert.equal(after.thing.stock_mJ.iron_oxide, 123_456, 'stock_mJ preserved without stranding');
});
