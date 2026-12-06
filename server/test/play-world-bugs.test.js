// Playtest fixes in the world engine: C3a, C3b, C4, D4, N1 (see PLAYTEST.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import { stockVolume_m3 } from '../../shared/resources.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { deliveryOffer, EPOCH, harness, make, readDeliveries, stockThing } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const site = 'jezero', MJ = 1_000_000;

// A live clock that moves on by a millisecond every time it is read, as a
// wall clock does while the scheduler plans. Plans are then written a few
// milliseconds after the time they were worked out for.
async function liveColony(t, { auto = true } = {}) {
  let runtime, clock = EPOCH;
  const h = await harness(t, {
    auto, ...(auto && { now: () => clock++ }),
    socket: (...args) => runtime?.socket(...args) ?? null,
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime?.meter(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const seller = h.player('Seller'), buyer = h.player('Buyer');
  const plot = h.plot(seller, [0, 0]);
  h.world.land.open(seller, plot.id, false);
  h.plot(buyer, [200, 0]);
  const buggy = h.design('starter-buggy.json'), storage = h.design('battery-bank.json');
  h.add(make('socket-bank', seller, storage, { kind: 'placement', pos: [0, 0], battery_Wh: 20 * MJ / 3600, time: EPOCH }));
  h.add(make('buyer-bank', buyer, storage, { kind: 'placement', pos: [200, 0], battery_Wh: 20 * MJ / 3600, time: EPOCH }));
  const addRover = (id, owner, pos) => h.add(make(id, owner, buggy, {
    pos, battery_Wh: buggy.stats.perf.battery_Wh / 4, time: auto ? clock : h.time,
  }));
  makeMarket({ econ: h.store.econ, world: h.world, stage: h.world }).write.socket(seller, { bank: 'socket-bank', price: 375 });
  const payments = () => [...h.store.econ.ledger()].filter(({ kind }) => kind === 'socket');
  // Step the live clock by `step` and let the scheduler run, until done or `limit` ms.
  async function run(done, limit, step = 1000) {
    const from = clock;
    while (clock - from < limit && !done()) {
      clock += step;
      for (let i = 0; i < 64 && h.world.runTurn(); i++) await new Promise(setImmediate);
    }
  }
  return { h, seller, buyer, addRover, payments, run, get clock() { return clock; } };
}

test('C3a: a paid socket charge starts when the clock moves on while the machine is planned', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, addRover, payments, run } = await liveColony(t);
  addRover('visitor', buyer, [80, 0]);
  h.world.command(buyer, 'visitor', { kind: 'charge', source: 'socket-bank', to_fraction: 0.8 });
  await run(() => payments().length > 0, 600000);
  const { thing } = h.world.get('visitor');
  assert.ok(payments().length > 0, JSON.stringify({ status: thing.status, reason: thing.reason, wait: thing.wait }));
});

test('C3a: an owner charging from its own bank is served on the live clock', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, addRover, run } = await liveColony(t);
  addRover('own', buyer, [190, 10]);
  h.world.command(buyer, 'own', { kind: 'charge', source: 'buyer-bank', to_fraction: 0.4 });
  await run(() => h.world.get('own').thing.status === 'stopped', 900000);
  const { thing } = h.world.get('own');
  assert.equal(thing.status + '/' + thing.reason, 'stopped/done', JSON.stringify(thing.wait));
});

test('C3a: a fabricator beside a full bank builds on the live clock', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, run, clock } = await liveColony(t);
  const part = { type: 'box', material: 'concrete', size: [0.1, 0.1, 0.1] };
  const design = makeDesign({ name: 'Product', kind: 'structure', parts: [part] });
  h.store.transaction(() => h.store.putDesign(buyer.id, design, true));
  const fab = stockThing(make('fab', buyer, h.design('fabricator.json'), { kind: 'placement', pos: [215, 15], time: clock, battery_Wh: 0 }), design, { multiplier: 2, mJ: 500000 });
  h.add(fab);
  h.world.command(buyer, 'fab', { kind: 'build', design_id: design.id });
  const built = () => h.world.near(site, [200, 0], 64).things.some(({ thing }) => thing.design_id === design.id);
  await run(built, 300000);
  const { thing } = h.world.get('fab');
  assert.ok(built(), thing.status + '/' + thing.reason);
});

test('C3b: the owner stops a machine on someone else\'s plot, charging or driving, and drives it out', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, addRover, payments } = await liveColony(t, { auto: false });
  const status = (id) => { const { thing } = h.world.get(id); return thing.status + '/' + thing.reason; };
  const inside = (id) => Math.abs(h.world.get(id).state.pos[0]) < 60;
  addRover('charging', buyer, [80, 0]);
  h.world.command(buyer, 'charging', { kind: 'charge', source: 'socket-bank', to_fraction: 0.8 });
  await h.until(() => h.world.powerLegs(site).some((leg) => leg.t0 < h.time - 1000), 120000, 1000);
  assert.ok(inside('charging'));
  h.world.stop(buyer, 'charging');
  assert.equal(status('charging'), 'stopped/cancelled');
  await h.at(h.time + 1000);
  assert.equal(payments().length, 1, 'the part already charged is paid');

  // Crossing another owner's land without stopping on it stays the rule: say so.
  addRover('driving', buyer, [80, 20]);
  h.world.command(buyer, 'driving', { kind: 'charge', source: 'socket-bank', to_fraction: 0.8 });
  await h.until(() => inside('driving'), 120000, 500);
  const drive = h.world.get('driving').thing.plan.find((s) => s.t0 <= h.time && s.t1 > h.time);
  assert.equal(drive?.kind, 'drive');
  assert.throws(() => h.world.stop(buyer, 'driving'), (error) => error.message === 'no_entry' && /may not stop/.test(error.reason) &&
    error.detail.thing === 'driving' && error.detail.drive_ends_ms === drive.t1);
  await h.at(drive.t1 + 1);
  h.world.stop(buyer, 'driving');
  assert.equal(status('driving'), 'stopped/cancelled');
  const parked = h.world.get('driving').state.pos;
  assert.ok(inside('driving'));
  await h.at(h.time + 5000);
  assert.deepEqual(h.world.get('driving').state.pos, parked);

  for (const id of ['charging', 'driving']) h.world.command(buyer, id, { kind: 'go_to', pos: [90, id === 'charging' ? 0 : 20] });
  await h.until(() => status('charging') === 'stopped/done' && status('driving') === 'stopped/done', 120000, 1000);
  assert.ok(!inside('charging') && !inside('driving'));
});

// An owned fabricator (a bin that also builds), its bank and a loaded hauler 40 m away.
function soilYard(h, { fabSoil = 1 } = {}) {
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  const design = makeDesign({ name: 'Block', kind: 'structure', parts: [{ type: 'box', material: 'concrete', size: [0.15, 0.15, 0.15] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, design, true));
  const fab = stockThing(make('fab', owner, h.design('fabricator.json'), { kind: 'placement', time: h.time, battery_Wh: 0 }), design, { multiplier: 1, mJ: 500000 });
  const stockVol = stockVolume_m3(fab.state.stock, { phase: 'solid' });
  fab.state.soil = [0, Math.max(0, fabSoil - stockVol)];
  fab.soil_mJ = 500000;
  const hauler = make('hauler', owner, h.design('hauler.json'), { pos: [40, 0], time: h.time });
  hauler.state.soil = [0, 1];
  h.add(fab, hauler, make('bank', owner, h.design('battery-bank.json'), { kind: 'placement', pos: [-30, 0], time: h.time, battery_Wh: 5000 }));
  const near = () => Math.hypot(...h.world.get('hauler').state.pos) < 15;
  return { owner, design, near, build: () => h.world.command(owner, 'fab', { kind: 'build', design_id: design.id }),
    give: () => h.world.command(owner, 'hauler', { kind: 'transfer', to: 'fab', seconds: 3600 }) };
}

test('C4: a hauler drives to a busy fabricator, says receiver_busy, and unloads as soon as the build ends', async (t) => {
  const h = await harness(t);
  const { build, give, near } = soilYard(h);
  build();
  await h.at(h.time + 12000);
  assert.ok(h.world.get('fab').thing.build.used_mJ > 0);
  give();
  await h.until(() => near() && h.world.get('hauler').thing.status === 'waiting', 120000, 1000);
  assert.ok(near(), 'it drove to the receiver while the receiver was busy');
  const { thing } = h.world.get('hauler');
  assert.equal(thing.reason, 'receiver_busy');
  assert.ok(thing.waiting.room_m3 > 20, JSON.stringify(thing.waiting));
  await h.until(() => h.world.get('fab').thing.status === 'stopped', 600000, 1000);
  const done = h.time;
  assert.equal(h.status('fab'), 'stopped/done');
  await h.until(() => h.world.get('hauler').thing.status === 'stopped', 120000, 1000);
  assert.equal(h.status('hauler'), 'stopped/done');
  assert.ok(h.time - done < 30000, 'woken when the build ended, not at the deadline');
  assert.equal(h.world.get('hauler').state.load_m3, 0);
});

test('C4: a hauler at a full fabricator says bin_full with the room, and unloads once a build frees room', async (t) => {
  const h = await harness(t);
  const full = h.design('fabricator.json').stats.perf.hopper_m3;
  const { build, give, near } = soilYard(h, { fabSoil: full });
  give();
  await h.until(() => near() && h.world.get('hauler').thing.status === 'waiting', 120000, 1000);
  const { thing } = h.world.get('hauler');
  assert.equal(thing.reason, 'bin_full');
  assert.equal(thing.waiting.room_m3, 0);
  build();
  await h.until(() => h.world.get('hauler').thing.status === 'stopped', 600000, 1000);
  assert.equal(h.status('hauler'), 'stopped/done');
  assert.ok(h.world.get('hauler').state.load_m3 < 1, 'it unloaded what the build freed');
});

test('C4: a paid delivery waits on the buyer\'s plot beside a busy fabricator and unloads when it is free', async (t) => {
  const h = await harness(t, { withMeter: true, delivery: (_seller, bin) => bin.id === 'fab' ? deliveryOffer : null });
  const { owner, build, near } = soilYard(h);
  const seller = h.player('Seller');
  h.plot(seller, [130, 0]);
  const hauler = make('seller-hauler', seller, h.design('hauler.json'), { pos: [75, 0], time: h.time });
  hauler.state.soil = [0, 1];
  h.add(hauler);
  h.world.command(owner, 'hauler', { kind: 'go_to', pos: [40, 40] });
  build();
  await h.at(h.time + 12000);
  h.world.command(seller, 'seller-hauler', { kind: 'transfer', to: 'fab', seconds: 3600 });
  const at = () => Math.hypot(...h.world.get('seller-hauler').state.pos) < 15;
  await h.until(() => at() && h.world.get('seller-hauler').thing.status === 'waiting', 120000, 1000);
  assert.equal(h.status('seller-hauler'), 'waiting/receiver_busy');
  assert.ok(!near());
  await h.until(() => h.world.get('seller-hauler').thing.status === 'stopped', 900000, 1000);
  assert.equal(h.status('seller-hauler'), 'stopped/done');
  assert.equal(h.status('fab'), 'stopped/done');
  assert.equal(readDeliveries(h.dir).length, 1);
  h.world.command(seller, 'seller-hauler', { kind: 'go_to', pos: [75, 0] });
  await h.until(() => h.world.get('seller-hauler').thing.status === 'stopped', 120000, 1000);
  assert.equal(h.status('seller-hauler'), 'stopped/done');
});

test('D4: a delivery that gives nothing ends done with an outcome saying so and why', async (t) => {
  const h = await harness(t);
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  const buggy = h.design('starter-buggy.json'), full = buggy.stats.perf.battery_Wh;
  h.add(make('bank', owner, h.design('battery-bank.json'), { kind: 'placement', pos: [0, 0], battery_Wh: 0 }),
    make('low', owner, buggy, { pos: [10, 0], battery_Wh: full * 0.3 }),
    make('high', owner, buggy, { pos: [0, 10], battery_Wh: full * 0.6 }));
  for (const id of ['low', 'high']) h.world.command(owner, id, { kind: 'discharge', to: 'bank', to_fraction: 0.3 });
  await h.until(() => ['low', 'high'].every((id) => h.world.get(id).thing.status === 'stopped'), 600000, 1000);
  assert.equal(h.status('low'), 'stopped/done');
  assert.deepEqual(h.world.get('low').thing.outcome,
    { step: 'discharge', moved_J: 0, why: 'at_or_below_to_fraction', battery_fraction: 0.3, to_fraction: 0.3 });
  assert.equal(h.status('high'), 'stopped/done');
  assert.equal(h.world.get('high').thing.outcome, undefined);
  assert.ok(h.world.get('bank').state.battery_Wh > 0);
  h.world.command(owner, 'low', { kind: 'go_to', pos: [12, 0] });
  assert.equal(h.world.get('low').thing.outcome, undefined, 'a new order clears it');
});
