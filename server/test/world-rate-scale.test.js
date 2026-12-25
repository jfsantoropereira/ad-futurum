import assert from 'node:assert/strict';
import test from 'node:test';
import { marsTime, SOL_MS, solStart, sunAtSite } from '../../shared/marstime.js';
import { computeDesign } from '../../shared/design.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { TRIAL_RATE_SCALE } from '../world-rates.js';
import { EPOCH, flat, harness, make, stockThing } from './world-fixture.js';

const sum = (rows, kind) => rows.reduce((total, row) => total + (row.kind === kind ? row.mJ : 0), 0);
const bankWh = (world, id) => world.get(id).state.battery_Wh;

function middayAt(epoch) {
  // Find a timestamp in the same sol with high sun elevation at Jezero.
  const sol = marsTime(epoch).sol;
  const start = solStart(sol);
  for (let h = 0; h < 24; h++) {
    const t = start + Math.round(h * 3600000);
    if (sunAtSite(18.44, 77.45, t).elevation_deg > 45) return t;
  }
  return start + 12 * 3600000;
}

function makeSolar(store, owner, side = 10) {
  const design = makeDesign({
    name: `Solar ${side}m`,
    kind: 'structure',
    parts: [{ type: 'solar_panel', size: [side, side], tech: 'silicon', pos: [0, 0.5, 0] }],
  });
  store.transaction(() => store.putDesign(owner.id, design, true));
  return design;
}

function makeReactor(store, owner, power_w = 40000) {
  const design = makeDesign({
    name: `Reactor ${power_w}W`,
    kind: 'structure',
    parts: [{ type: 'reactor', power_w, pos: [0, 1, 0] }],
  });
  store.transaction(() => store.putDesign(owner.id, design, true));
  return design;
}

function makeProduct(store, owner, size = 0.25) {
  const design = makeDesign({
    name: 'Test Product',
    kind: 'structure',
    parts: [
      { type: 'box', material: 'aluminum', size: [size, size, size] },
    ],
  });
  store.transaction(() => store.putDesign(owner.id, design, true));
  return design;
}

test('TRIAL_RATE_SCALE=12 scales solar, private reactors, and fabricators without altering SOL_MS, public reactors, rover driving, or design stats', async (t) => {
  assert.equal(TRIAL_RATE_SCALE, 12);
  assert.ok(Math.abs(SOL_MS - 88775244.14688) < 0.01);

  const start = middayAt(EPOCH);
  const runCase = async (rateScale) => {
    let h;
    h = await harness(t, { start, rateScale, meter: (...args) => h.store.econ.meter(...args) });
    const ann = h.player('Ann'), pub = h.store.ensurePublic();
    h.plot(ann, [0, 0], 200);
    const solar = makeSolar(h.store, ann, 10);
    const bank = h.design('battery-bank.json');
    const privReactor = makeReactor(h.store, ann, 10000);
    const pubReactor = makeReactor(h.store, pub, 40000);
    const fab = h.design('fabricator.json');
    const buggy = h.design('starter-buggy.json');
    const product = makeProduct(h.store, ann, 0.25);
    const buggySpec = JSON.parse(buggy.json);
    const shuttle = makeDesign({
      ...buggySpec,
      name: 'High Cap Shuttle',
      parts: buggySpec.parts.map((p) => p.type === 'battery' ? { ...p, size: [1.4, 0.6, 0.8], pos: [-0.15, 0.95, 0] } : p),
    });
    h.store.transaction(() => h.store.putDesign(ann.id, shuttle, true));

    // Design stats themselves are unaffected by rateScale.
    assert.equal(computeDesign(JSON.parse(solar.json)).perf.solar_W, solar.stats.perf.solar_W);
    assert.equal(computeDesign(JSON.parse(fab.json)).perf.fabricator_W, fab.stats.perf.fabricator_W);

    const maker = stockThing(make('fab', ann, fab, { kind: 'placement', pos: [0, 0], time: start, battery_Wh: 0 }), product, { multiplier: 2, mJ: 100000 });

    h.add(
      make('solar', ann, solar, { kind: 'placement', pos: [-40, 0], time: start }),
      make('reactor', ann, privReactor, { kind: 'placement', pos: [-60, -60], time: start }),
      make('bank', ann, bank, { kind: 'placement', pos: [30, 0], time: start, battery_Wh: 200000 }),
      make('pub-reactor', pub, pubReactor, { kind: 'placement', pos: [500, 0], time: start }),
      maker,
      make('driver', ann, buggy, { pos: [0, 40], time: start }),
      make('pub-charger', ann, shuttle, { pos: [500, 210], time: start, battery_Wh: shuttle.stats.perf.battery_Wh * 0.1 }),
    );

    const fabBefore = h.world.get('fab').thing.fabricator_W;
    const driveStartWh = bankWh(h.world, 'driver');
    const pubStartWh = bankWh(h.world, 'pub-charger');
    h.world.command(ann, 'driver', { kind: 'go_to', pos: [50, 40] });
    h.world.command(ann, 'pub-charger', { kind: 'charge', source: 'pub-reactor', to_fraction: 0.9 });
    h.world.command(ann, 'fab', { kind: 'build', design_id: product.id });

    await h.at(start + 120000);

    const driver = h.world.get('driver');
    const pubCharger = h.world.get('pub-charger');
    const fabNow = h.world.get('fab');
    const energy = [...h.store.econ.meterRows(), ...h.world.energyNow('jezero', start + 120000)];
    const solarGen = sum(energy.filter((r) => r.thing_id === 'solar'), 'generated');
    const privGen = sum(energy.filter((r) => r.thing_id === 'reactor'), 'generated');
    const pubGen = sum(energy.filter((r) => r.thing_id === 'pub-reactor'), 'generated');
    const violations = [...auditEconomy({ econ: h.store.econ, world: h.world, time: start + 120000 })];
    assert.deepEqual(violations, []);

    return {
      fabBefore,
      solarGen,
      privGen,
      pubGen,
      pubGainedWh: pubCharger.state.battery_Wh - pubStartWh,
      fabUsed: fabNow.thing.build?.used_mJ ?? null,
      fabDone: !fabNow.thing.build,
      driverPos: driver.state.pos,
      driverUsedWh: driveStartWh - driver.state.battery_Wh,
    };
  };

  const r1 = await runCase(1);
  const r12 = await runCase(12);

  assert.equal(r12.fabBefore, r1.fabBefore * 12);
  assert.ok(Math.abs(r12.solarGen / r1.solarGen - 12) < 1e-4, `solar ratio ${r12.solarGen / r1.solarGen}`);
  assert.ok(Math.abs(r12.privGen / r1.privGen - 12) < 1e-4, `private reactor ratio ${r12.privGen / r1.privGen}`);
  // PUBLIC reactors remain capped at PUBLIC.max_output_W and do not scale with TRIAL_RATE_SCALE.
  assert.equal(r1.pubGen, 6000 * 120000);
  assert.equal(r12.pubGen, r1.pubGen, `public reactor stayed capped and unscaled (${r12.pubGen} vs ${r1.pubGen})`);
  assert.ok(Math.abs(r12.pubGainedWh - r1.pubGainedWh) < 1e-6, `public reactor charge stayed 1x (${r12.pubGainedWh} vs ${r1.pubGainedWh})`);
  assert.ok(r12.fabDone || r12.fabUsed > r1.fabUsed * 10, 'fabricator builds ~12x faster');

  // Rover driving position and energy consumption stay identical (1x).
  assert.deepEqual(r12.driverPos, r1.driverPos);
  assert.ok(Math.abs(r12.driverUsedWh - r1.driverUsedWh) < 1e-9);
});

test('mid-sol upgrade 1x -> 12x with mismatched powerTimes and active build keeps auditEconomy clean across sol boundary', async (t) => {
  const start = middayAt(EPOCH);
  const sol = marsTime(start).sol;
  const boundary = solStart(sol + 1);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);

  const h = await harness(t, { start, rateScale: 1 });
  const dir = h.dir;
  const ann = h.player('Ann'), bob = h.player('Bob'), pub = h.store.ensurePublic();
  const solar = makeSolar(h.store, ann, 12);
  const bank = h.design('battery-bank.json');
  const fab = h.design('fabricator.json');
  const buggy = h.shipped('starter-buggy.json');
  const pubReactor = makeReactor(h.store, pub, 40000);
  const product = makeProduct(h.store, ann, 0.4);
  h.close();

  const openAt = async (clockRef, rateScale) => {
    const store = openStore(dir, 7);
    const runtime = makeMarketRuntime(store.econ);
    const world = await makeWorld(store, providers, {
      mode: 'open',
      auto: false,
      now: () => clockRef.now,
      devPlacement: true,
      areas: new Map(),
      rateScale,
      meter: runtime.meter,
      owed: runtime.bankFloor,
      timers: runtime.timers,
      socket: runtime.socket,
      lessor: runtime.lessor,
      delivery: runtime.delivery,
      energyDelivery: runtime.energyDelivery,
      ownerChanged: runtime.ownerChanged,
    });
    runtime.attach(world);
    const market = makeMarket({ econ: store.econ, stage: world });
    return { store, world, market, close: () => { world.close(); store.close(); } };
  };

  const clock = { now: start };
  let env = await openAt(clock, 1);
  const closeCurrent = () => { env?.close(); env = null; };
  t.after(closeCurrent);

  const stepTo = async (to) => {
    clock.now = to;
    while (env.world.runTurn()) {}
  };

  env.world.land.grant(ann, 'jezero', { pos: [0, 0], side_m: 200 });
  env.world.land.grant(bob, 'jezero', { pos: [300, 0], side_m: 200 });
  const maker = stockThing(make('fab', ann, fab, { kind: 'placement', pos: [0, 0], time: start, battery_Wh: 0 }), product, { multiplier: 2, mJ: 250000 });
  env.world.add([
    make('solar', ann, solar, { kind: 'placement', pos: [-40, 0], time: start }),
    make('bank-a', ann, bank, { kind: 'placement', pos: [30, 0], time: start, battery_Wh: 50000 }),
    make('bank-b', ann, bank, { kind: 'placement', pos: [60, 0], time: start, battery_Wh: 50000 }),
    make('bob-bank', bob, bank, { kind: 'placement', pos: [300, 0], time: start, battery_Wh: 50000 }),
    make('pub-reactor', pub, pubReactor, { kind: 'placement', pos: [700, 0], time: start }),
    maker,
    make('rover-a', ann, buggy, { pos: [30, 12], time: start, battery_Wh: buggy.stats.perf.battery_Wh * 0.2 }),
    make('rover-pub', bob, buggy, { pos: [700, 210], time: start, battery_Wh: buggy.stats.perf.battery_Wh * 0.2 }),
  ], start);

  // Create mismatched powerTimes: rover-a charges from bank-a (settling bank-a while solar stays at start),
  // rover-pub charges from pub-reactor, and fab starts a build.
  env.world.command(ann, 'rover-a', { kind: 'charge', source: 'bank-a', to_fraction: 0.9 });
  env.world.command(bob, 'rover-pub', { kind: 'charge', source: 'pub-reactor', to_fraction: 0.9 });
  env.world.command(ann, 'fab', { kind: 'build', design_id: product.id });
  await stepTo(start + 180000);

  // Post a surplus sell order and link Bob's bank so grid_clock is active across the upgrade.
  const sellOffer = env.market.write.post(ann, {
    kind: 'energy_sell', site: 'jezero', source: 'surplus', price_mJ_per_J: 500, J: 50_000_000_000, expires: boundary + 86400000,
  });
  env.market.write.take(bob, { id: sellOffer.id, into: 'bob-bank', J: 50_000_000_000 });
  await stepTo(start + 240000);

  const beforeAudit = [...auditEconomy({ econ: env.store.econ, world: env.world, time: clock.now })];
  assert.deepEqual(beforeAudit, []);
  const fabW1x = env.world.get('fab').thing.fabricator_W;
  const mark1x = markEconomy({ econ: env.store.econ, world: env.world, time: clock.now });

  // Clean stop and restart 15 seconds later at 12x!
  closeCurrent();
  clock.now += 15000;
  env = await openAt(clock, 12);

  // Fabricator rate refreshed immediately and audit is clean right after boot.
  assert.equal(env.world.rateScale, 12);
  assert.equal(env.world.get('fab').thing.fabricator_W, fabW1x * 12);
  assert.deepEqual([...auditEconomy({ econ: env.store.econ, world: env.world, time: clock.now, since: mark1x })], []);

  // Run several grid rounds and verify generation & fabrication run at 12x with 0 violations.
  const tAfterBoot = clock.now;
  await stepTo(tAfterBoot + 180000);
  assert.deepEqual([...auditEconomy({ econ: env.store.econ, world: env.world, time: clock.now, since: mark1x })], []);

  // Cross the sol boundary and run into the next sol.
  for (let tStep = clock.now + 3600000; tStep < boundary; tStep += 3600000) await stepTo(tStep);
  await stepTo(boundary + 120000);
  assert.deepEqual([...auditEconomy({ econ: env.store.econ, world: env.world, time: clock.now, since: mark1x })], []);

  // Also test scaling back down 12x -> 1x mid-sol while a public-reactor charge leg may be open.
  closeCurrent();
  clock.now += 5000;
  env = await openAt(clock, 1);
  assert.equal(env.world.rateScale, 1);
  assert.equal(env.world.get('fab').thing.fabricator_W, fabW1x);
  await stepTo(clock.now + 120000);
  assert.deepEqual([...auditEconomy({ econ: env.store.econ, world: env.world, time: clock.now, since: mark1x })], []);
});
