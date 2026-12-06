import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { marsTime, solStart } from '../../shared/marstime.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { GRID_BATCH } from '../econ/grid.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconWrites } from '../econ/writes.js';
import { GRID } from '../grid-config.js';
import { ApiError } from '../input.js';
import { LAND } from '../world-land.js';
import { deadlineRows, digest, EPOCH, forever, harness, make, readMeter, sameDigest } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const drive = (x, z = 0) => ({ kind: 'go_to', pos: [x, z] });
const mine = (h) => h.world.scan('jezero', [0, 0], 17, 0.5).cells.map(([height]) => height);
const draw = (h, id) => readMeter(h.dir).filter((row) => row.thing_id === id);

test('a Jezero grid continuation fences Jezero payments only', async (t) => {
  legacyMarketRules(t);
  const batchSize = GRID_BATCH.links;
  GRID_BATCH.links = 1;
  t.after(() => { GRID_BATCH.links = batchSize; });
  let time = EPOCH, runtime;
  const h = await harness(t, {
    auto: true, now: () => time,
    timers: {
      next: (...args) => runtime?.timers.next(...args),
      fire: (...args) => runtime.timers.fire(...args),
      afterGrid: (...args) => runtime.timers.afterGrid(...args),
    },
    meter: (...args) => runtime?.meter(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const seller = h.player('Seller'), buyer = h.player('Buyer');
  for (const site of ['jezero', 'korolev']) {
    h.world.land.grant(seller, site, { pos: [0, 0], side_m: 120 });
    h.world.land.grant(buyer, site, { pos: [200, 0], side_m: 120 });
  }
  const bank = h.design('battery-bank.json');
  const addBank = (id, owner, site, pos, J) => h.add(make(id, owner, bank, {
    kind: 'placement', site, pos, battery_Wh: J / 3600,
  }));
  addBank('source', seller, 'jezero', [0, 0], 20000000);
  addBank('target', buyer, 'jezero', [200, 0], 0);
  addBank('other-source', seller, 'korolev', [0, 0], 20000000);
  const econ = h.store.econ, stage = h.world, site = 'jezero';
  const market = makeMarket({ econ, stage }).write, { pay } = makeEconWrites({ econ, stage });
  const order = market.post(seller, { kind: 'energy_sell', source: 'source', J: 10000000, price_mJ_per_J: 900,
    expires: EPOCH + 2 * GRID.round_ms });
  market.take(buyer, { id: order.id, into: 'target', J: 1000000 });
  const due = EPOCH + GRID.round_ms;
  while (time < due + 1) {
    time = Math.min(due + 1, time + 100);
    stage.time();
  }
  const otherPayment = { site: 'korolev', to: buyer.id, J: 1000000 };
  assert.throws(() => pay(seller, otherPayment), { message: 'overloaded', status: 503 });
  for (let n = 0; n < 20 && !econ.market.gridRound(site); n++) stage.runTurn();
  const round = econ.market.gridRound(site);
  assert.ok(round && runtime.timers.next()?.continuation);
  assert.throws(() => pay(seller, { site, to: buyer.id, J: 1000000 }), { message: 'overloaded', status: 503 });
  assert.throws(() => stage.checkMarketWrite(site, stage.time()), { message: 'overloaded', status: 503 });
  stage.atomic(() => stage.checkMarketWrite('korolev', stage.time()));
  pay(seller, otherPayment);
  assert.equal(econ.title('korolev', buyer.id), 1000000);
  assert.deepEqual(econ.market.gridRound(site), round);
  while (stage.runTurn()) {}
  assert.equal(econ.market.gridRound(site), undefined);
  pay(seller, { site, to: buyer.id, J: 1000000 });
});

test('charging keeps its round request off the public waiting fields', async (t) => {
  const h = await harness(t), owner = h.player('Ann');
  const bank = h.design('battery-bank.json'), rover = h.design('starter-buggy.json');
  h.plot(owner, [0, 0]);
  h.add(make('bank', owner, bank, { kind: 'placement' }),
    make('rover', owner, rover, { pos: [8, 0], battery_Wh: 2000, program: [{ kind: 'charge', source: 'bank' }] }));
  await h.at();
  assert.equal(h.world.get('rover').thing.waiting.reason, 'charger_queue');
  await h.at(EPOCH + 10001);
  for (let i = 0; i < 2; i++) {
    const { thing } = h.world.get('rover');
    assert.equal(thing.status, 'running');
    assert.equal(thing.current.kind, 'charge');
    assert.equal(thing.waiting, undefined);
    const snapshot = JSON.parse(h.world.snapshot('jezero', true));
    assert.equal(snapshot.things.find(({ id }) => id === 'rover').waiting, undefined);
    await h.at(thing.current.t1 + 1);
  }
});

test('invalid designs keep their state and settle old power legs while the rest of the fleet runs', async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  let h;
  h = await harness(t, { start: boundary - 30000, withMeter: true, meter: (...args) => h.store.econ.meter(...args) });
  const ann = h.player('Ann'), bob = h.player('Bob');
  h.plot(ann, [0, 0]);
  h.plot(bob, [300, 0]);
  const rover = h.design('starter-buggy.json'), faulty = h.design('starter-buggy.json', (d) => { d.name = 'Soon invalid'; });
  const bank = h.design('battery-bank.json');
  const charge = { kind: 'charge', source: 'bank' };
  const failed = make('faulty', ann, faulty, { time: h.time, pos: [8, 0], battery_Wh: 4000, program: [charge, drive(16)] });
  failed.state.soil = [0.01, 0.02];
  failed.soil_mJ = 197;
  h.add(failed, make('good', ann, rover, { time: h.time, pos: [20, 0] }),
    make('bank', ann, bank, { kind: 'placement', time: h.time, battery_Wh: 20000 }),
    make('sale', ann, faulty, { pos: [25, 10], time: h.time }),
    make('buyer-bank', bob, bank, { kind: 'placement', pos: [300, 0], time: h.time, battery_Wh: 20000 }));
  await h.at(boundary - 15000);
  const before = h.world.get('faulty', ann), bankBefore = h.world.get('bank').state.battery_Wh;
  assert.equal(before.state.activity, 'charge');
  const levels = (site) => site === 'jezero' ? new Map(['faulty', 'good'].map((id) => [id, h.world.get(id).state.battery_Wh * 3600])) : new Map();
  const options = () => ({ world: h.world, econ: h.store.econ, levels });
  const mark = markEconomy(options());
  const setStats = (id, stats) => h.connection.prepare('UPDATE design_stats SET stats_json = ? WHERE design_id = ?').run(JSON.stringify(stats), id);
  for (const { id } of [faulty, bank]) setStats(id, { ok: false, errors: ['fixture'] });
  h.close();
  await h.open();

  const held = h.world.get('faulty', ann);
  assert.equal(held.thing.status, 'stopped');
  assert.equal(held.thing.reason, 'invalid_design');
  assert.deepEqual(held.program, before.program);
  assert.deepEqual(held.state, { ...before.state, activity: 'idle' });
  assert.equal(held.thing.soil_mJ, 197);
  assert.deepEqual(h.world.powerLegs('jezero'), []);
  assert.equal(h.world.get('bank').thing.reason, 'invalid_design');
  assert.equal(h.world.get('bank').state.battery_Wh, bankBefore);
  assert.throws(() => h.world.command(ann, 'faulty', drive(12)), /invalid_design/);
  assert.throws(() => h.world.program(ann, 'faulty', [drive(12)]), /invalid_design/);
  assert.ok(JSON.parse(h.world.snapshot('jezero', true)).things.some((thing) => thing.id === 'faulty' && thing.reason === 'invalid_design'));

  // A machine still changes hands through the real market.
  const market = makeMarket({ stage: h.world, econ: h.store.econ });
  const sale = market.write.post(ann, { kind: 'sell', thing: 'sale', price_J: 0, expires: h.time + 60000 });
  market.write.take(bob, { id: sale.id });
  assert.equal(h.world.get('sale', bob).thing.reason, 'invalid_design');
  assert.equal(h.world.get('sale').thing.owner.id, bob.id);
  const gifts = makeEconWrites({ stage: h.world, econ: h.store.econ });
  const gift = gifts.give(bob, { to: ann.id, thing: 'buyer-bank' });
  gifts.accept(ann, { id: gift.id });
  assert.equal(h.world.get('buyer-bank').thing.owner.id, ann.id);
  assert.equal(h.world.get('buyer-bank').thing.frozen_bank, true);
  h.world.command(ann, 'good', charge);
  await h.at(h.time + 1000);
  assert.equal(h.world.get('good').thing.reason, 'no_charge');
  h.world.command(ann, 'good', drive(30));
  await h.at(boundary + 60000);
  assert.deepEqual(h.world.get('good').state.pos, [30, 0]);
  assert.deepEqual(h.world.get('faulty', ann).state, held.state);
  assert.equal(h.world.get('bank').state.battery_Wh, bankBefore);
  assert.deepEqual([...auditEconomy({ ...options(), since: mark })], []);

  h.close();
  await h.open();
  assert.deepEqual(h.world.get('faulty', ann).state, held.state);
  setStats(faulty.id, faulty.stats);
  setStats(bank.id, bank.stats);
  h.close();
  await h.open();
  await h.at();
  assert.equal(h.world.get('bank').state.battery_Wh, bankBefore);
  assert.deepEqual(h.world.get('faulty', ann).program, before.program);
  assert.notEqual(h.world.get('faulty').thing.reason, 'invalid_design');
  await h.at(h.time + 20000);
  assert.ok(h.world.powerLegs('jezero').some((leg) => leg.power.source === 'bank'));
  assert.deepEqual([...auditEconomy({ ...options(), since: mark })], []);
});

test('owner change cuts a drive, moves the owner index and never leaves a second job', async (t) => {
  const h = await harness(t, { withMeter: true });
  const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json');
  h.plot(ann, [-200, 0]);
  h.plot(bob, [300, 0]);
  h.add(make('rover', ann, rover, { program: forever([drive(200), drive(0)]) }));
  await h.at(EPOCH + 5000);
  const before = h.world.get('rover'), oldEnd = before.thing.current.t1;
  assert.equal(before.state.activity, 'drive');
  assert.deepEqual(h.world.setOwner('rover', bob, h.time).state.pos, before.state.pos);
  assert.equal(h.world.get('rover', bob).program, null);
  assert.equal(h.world.list(ann).machines.length, 0);
  assert.deepEqual(h.world.list(bob).machines.map(({ thing }) => thing.id), ['rover']);
  assert.ok(draw(h, 'rover').length);
  assert.ok(draw(h, 'rover').every((row) => row.owner_id === ann.id));
  assert.throws(() => h.world.command(ann, 'rover', drive(25)), /not_owner/);
  h.world.command(bob, 'rover', drive(30));
  const snapshot = h.world.get('rover', bob);
  h.close();
  await h.open();
  assert.deepEqual(h.world.get('rover', bob), snapshot);
  await h.at(oldEnd + 60000);
  assert.deepEqual(h.world.get('rover').state.pos, [30, 0]);
  assert.equal(h.status('rover'), 'stopped/done');
  assert.deepEqual(new Set(draw(h, 'rover').map(({ owner_id }) => owner_id)), new Set([ann.id, bob.id]));
});

test('owner change during charging settles both ledgers at the cut and moves bank energy', async (t) => {
  const h = await harness(t, { withMeter: true });
  const ann = h.player('Ann'), bob = h.player('Bob');
  const rover = h.design('starter-digger.json'), bank = h.design('battery-bank.json');
  h.plot(ann, [-200, 0]);
  h.plot(bob, [200, 0]);
  const cap = rover.stats.perf.battery_Wh;
  h.add(make('bank', ann, bank, { kind: 'placement' }),
    make('a-receiver', ann, rover, { pos: [18, 0], battery_Wh: cap / 4, program: [{ kind: 'charge', source: 'bank' }] }),
    make('b-receiver', ann, rover, { pos: [0, 18], battery_Wh: cap / 4, program: [{ kind: 'charge', source: 'bank' }] }));
  await h.until(() => h.world.get('b-receiver').state.activity === 'charge', 120000, 100);
  const now = h.world.get('b-receiver').thing.current.t0 + 100;
  await h.at(now);
  assert.equal(h.world.get('a-receiver').state.activity, 'charge');
  const reading = h.world.get('a-receiver').state.battery_Wh;
  const granted = h.world.powerLegs('jezero', h.time, ann.id);
  assert.ok(granted.length >= 2 && granted.every(({ cutoff, t1 }) => cutoff === t1));
  assert.deepEqual(h.world.powerLegs('jezero', h.time, bob.id), []);
  const historical = h.world.marketThing('a-receiver', now - 50);
  assert.equal(historical.time, now - 50);
  assert.ok(historical.state.battery_Wh < reading);
  assert.equal(h.world.setOwner('a-receiver', bob, h.time).state.battery_Wh, reading);
  const joules = h.world.bankEnergy('jezero').get(ann.id);
  h.world.setOwner('bank', bob, h.time);
  assert.deepEqual(h.world.bankEnergy('jezero'), new Map([[bob.id, joules]]));
  assert.equal(h.world.get('b-receiver').thing.current, null);
  assert.deepEqual(h.world.powerLegs('jezero', h.time), []);
  for (const id of ['bank', 'a-receiver', 'b-receiver']) {
    assert.ok(draw(h, id).length, id);
    assert.ok(draw(h, id).every((row) => row.owner_id === ann.id), id);
  }
  h.close();
  await h.open();
  assert.deepEqual(h.world.bankEnergy('jezero'), new Map([[bob.id, joules]]));
  await h.at(now + 60000);
  assert.equal(h.status('b-receiver'), 'stopped/no_charge');
  assert.equal(h.world.get('a-receiver', bob).program, null);
});

test('changing a plot closes its old owner’s lease and moves plot weight, including on restart', async (t) => {
  const h = await harness(t, { withMeter: true });
  const ann = h.player('Ann'), bob = h.player('Bob'), digger = h.design('starter-digger.json');
  const plot = h.plot(ann, [0, 0], 40);
  const dig = { kind: 'dig', from: [0, -1], to: [2, 1], depth_m: 0.1 };
  h.add(make('digger', ann, digger, { pos: [-24, 0], program: forever([dig]) }),
    make('bob', bob, digger, { pos: [200, 0] }));
  await h.until(() => Boolean(h.world.get('digger').thing.reservation), 120000, 100);
  assert.ok(h.world.get('digger').thing.reservation);
  const before = mine(h);
  assert.equal(h.world.setParcelOwner(plot.id, bob, h.time).parcel.owner.id, bob.id);
  assert.equal(h.world.get('digger').thing.reservation, null);
  assert.equal(h.world.get('digger', ann).program, null);
  assert.throws(() => h.world.command(ann, 'digger', drive(200)), /no_plot/);
  h.close();
  await h.open();
  assert.deepEqual(h.world.land.mine(ann).parcels, []);
  assert.deepEqual(h.world.land.mine(bob).parcels.map(({ id }) => id), [plot.id]);
  h.world.command(bob, 'bob', drive(210));
  await h.at(h.time + 60000);
  assert.deepEqual(mine(h), before);
  assert.equal(h.status('bob'), 'stopped/done');
});

test('changing either side mid-transfer cancels the linked work and preserves its soil', async (t) => {
  for (const changed of ['giver', 'receiver']) {
    const h = await harness(t);
    const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-digger.json');
    h.plot(ann, [-200, 0]);
    h.plot(bob, [200, 0]);
    const giver = make('giver', ann, rover, { pos: [4, 0] });
    giver.state.soil = [0, 0.1];
    h.add(giver, make('receiver', ann, rover, { program: [{ kind: 'load', seconds: 60 }] }));
    await h.at(EPOCH + 1);
    h.world.program(ann, 'giver', [{ kind: 'transfer', to: 'receiver', seconds: 60 }]);
    await h.at(EPOCH + 2);
    assert.equal(h.world.get('giver').thing.current?.give?.to, 'receiver');
    assert.equal(h.world.get('receiver').thing.current?.take?.from, 'giver');
    h.world.setOwner(changed, bob, h.time);
    h.close();
    await h.open();
    await h.at(EPOCH + 120000);
    assert.equal(h.world.get('giver').state.load_m3, 0.1);
    assert.equal(h.world.get('receiver').state.load_m3, 0);
    assert.equal(h.world.get(changed, bob).program, null);
  }
});

test('reserved owners and a rolled-back economy transaction cannot change title', async (t) => {
  const h = await harness(t);
  const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json');
  const pub = h.store.ensurePublic?.() ?? h.player('PUBLIC');
  const plot = h.plot(ann, [0, 0]);
  h.add(make('founder', h.founder, rover, { pos: [-200, 0] }), make('public', pub, rover, { pos: [200, 0] }), make('rover', ann, rover));
  for (const id of ['founder', 'public']) assert.throws(() => h.world.setOwner(id, ann, h.time), /reserved_owner/);
  for (const next of [h.founder, pub]) {
    assert.throws(() => h.world.setOwner('rover', next, h.time), /reserved_owner/);
    assert.throws(() => h.world.setParcelOwner(plot.id, next, h.time), /reserved_owner/);
  }
  h.add(make('rover-outside', ann, rover, { pos: [210, 0] }));
  const empty = h.plot(ann, [400, 0]);
  const seq = h.store.stage.peekSeq();
  assert.throws(() => h.world.atomic(() => {
    h.world.chargePlanning(ann.id, 'jezero', h.time);
    h.world.setOwner('rover-outside', bob, h.time);
    h.world.setParcelOwner(empty.id, bob, h.time);
    throw new Error('ledger failed');
  }), /ledger failed/);
  assert.equal(h.world.get('rover-outside').thing.owner.id, ann.id);
  assert.deepEqual(h.world.land.mine(ann).parcels.map(({ id }) => id).sort(), [empty.id, plot.id].sort());
  assert.equal(h.store.stage.peekSeq(), seq);
  assert.equal(h.store.stage.planning(ann.id, Math.floor(h.time / 60000)).work, 0);
});

test('a lamp post and a full-size bank fill at the same fraction without early curtailment', async (t) => {
  const h = await harness(t, { withMeter: true });
  const owner = h.founder;
  const small = h.design('lamp-post.json'), large = h.design('battery-bank.json'), reactor = h.design('reactor-unit.json');
  const a = small.stats.perf.battery_Wh, b = large.stats.perf.battery_Wh;
  assert.ok(b > 100 * a);
  h.add(make('small', owner, small, { kind: 'placement', pos: [-20, 0], battery_Wh: 0 }),
    make('large', owner, large, { kind: 'placement', pos: [20, 0], battery_Wh: 0 }),
    make('reactor', owner, reactor, { kind: 'placement', pos: [0, 50] }));
  const duration = Math.ceil((a + b) * 3600000 / (0.9 * reactor.stats.perf.reactor_W));
  const kinds = () => {
    const totals = { generated: 0, stored: 0, store_loss: 0, curtailed: 0 };
    for (const { kind, mJ } of [...readMeter(h.dir), ...h.world.energyNow('jezero')]) {
      if (kind in totals) totals[kind] += mJ;
    }
    return totals;
  };
  const fraction = (id, capacity) => h.world.get(id).state.battery_Wh / capacity;
  await h.at(EPOCH + Math.floor(duration / 2));
  assert.ok(Math.abs(fraction('small', a) - 0.5) < 1e-6);
  assert.ok(Math.abs(fraction('large', b) - 0.5) < 1e-6);
  assert.equal(kinds().curtailed, 0);
  h.close();
  await h.open();
  await h.at(EPOCH + duration - 1000);
  assert.ok(fraction('small', a) < 1 && fraction('large', b) < 1);
  assert.equal(kinds().curtailed, 0);
  await h.at(EPOCH + duration + 1000);
  assert.ok(Math.abs(fraction('small', a) - 1) < 1e-6);
  assert.ok(Math.abs(fraction('large', b) - 1) < 1e-6);
  const { generated, stored, store_loss, curtailed } = kinds();
  assert.ok(curtailed > 0);
  assert.equal(generated, stored + store_loss + curtailed);
});

test('giving a machine with a future cut releases its lease before the bite lands', async (t) => {
  const h = await harness(t, { withMeter: true });
  const ann = h.player('Ann'), bob = h.player('Bob'), digger = h.design('starter-digger.json');
  h.plot(ann, [0, 0], 40);
  h.plot(bob, [200, 0]);
  h.add(make('digger', ann, digger, { pos: [-24, 0], program: [
    { kind: 'dig', from: [0, -1], to: [2, 1], depth_m: 0.1 },
  ] }));
  await h.until(() => Boolean(h.world.get('digger').thing.reservation), 120000, 100);
  const before = h.world.get('digger');
  assert.ok(before.thing.reservation && before.state.pos[0] < -20);
  assert.equal(h.world.setOwner('digger', bob, h.time).thing.reservation, null);
  h.close();
  await h.open();
  await h.at(h.time + 120000);
  assert.deepEqual(mine(h), Array(17 ** 2).fill(0));
  assert.equal(h.world.get('digger', bob).program, null);
});

test('bank grants leave what others own at the specified site', async (t) => {
  let owner;
  const calls = [];
  const h = await harness(t, { owed: (id, site) => {
    calls.push([id, site]);
    return id === owner?.id && site === 'jezero' ? 700 * 3600 : 0;
  } });
  owner = h.player('Ann');
  const bank = h.design('battery-bank.json'), rover = h.design('starter-digger.json');
  h.plot(owner, [0, 0]);
  const program = [{ kind: 'charge', source: 'bank' }];
  h.add(make('bank', owner, bank, { kind: 'placement', battery_Wh: 750 }),
    make('a', owner, rover, { pos: [8, 0], battery_Wh: 0, program }),
    make('b', owner, rover, { pos: [-8, 0], battery_Wh: 0, program }));
  await h.at(EPOCH + 600000);
  const remaining = h.world.bankEnergy('jezero').get(owner.id);
  assert.ok(remaining >= 700 * 3600 && remaining <= 700 * 3600 + 0.001, remaining);
  assert.deepEqual([...new Set(calls.map(JSON.stringify))], [JSON.stringify([owner.id, 'jezero'])]);
});

test('a bought machine can drive out of its former owner’s closed plot', async (t) => {
  const h = await harness(t);
  const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json');
  h.plot(ann, [0, 0]);
  h.plot(bob, [300, 0]);
  h.add(make('bought', ann, rover));
  assert.deepEqual(h.world.setOwner('bought', bob, h.time).state.pos, [0, 0]);
  assert.throws(() => h.world.program(bob, 'bought', [{ kind: 'wait', seconds: 20 }]), /no_entry/);
  h.world.command(bob, 'bought', drive(-80));
  h.close();
  await h.open();
  await h.at(EPOCH + 180000);
  assert.deepEqual(h.world.get('bought').state.pos, [-80, 0]);
  assert.equal(h.status('bought'), 'stopped/done');
  h.world.command(bob, 'bought', drive(0));
  await h.at(h.time + 1000);
  assert.equal(h.status('bought'), 'stopped/no_entry');
});

test('a plot can change hands with both owners on it and only lawful feet are protected', async (t) => {
  const h = await harness(t);
  const ann = h.player('Ann'), bob = h.player('Bob');
  const rover = h.design('starter-buggy.json'), digger = h.design('starter-digger.json');
  const plot = h.plot(ann, [0, 0]);
  h.add(make('guest', bob, rover, { pos: [15, 0] }),
    make('seller', ann, rover, { pos: [-15, 0], program: forever([{ kind: 'wait', seconds: 20 }]) }),
    make('excavator', bob, digger, { pos: [-20, 0] }));
  await h.at(EPOCH + 100);
  h.world.setParcelOwner(plot.id, bob, h.time);
  assert.equal(h.world.get('seller', ann).program, null);
  assert.throws(() => h.world.program(ann, 'seller', [{ kind: 'wait', seconds: 10 }]), /no_plot/);
  const cut = (x) => ({ kind: 'dig', from: [x - 1, -1], to: [x + 1, 1], depth_m: 0.1 });
  h.world.command(bob, 'excavator', cut(-15));
  await h.until(() => h.status('excavator').startsWith('stopped'), 120000, 1000);
  assert.ok(h.world.scan('jezero', [-15, 0], 7, 0.25).cells.some(([height]) => height < -0.02));
  h.world.command(bob, 'excavator', cut(15));
  await h.until(() => h.status('excavator').startsWith('stopped'), 120000, 1000);
  assert.equal(h.world.scan('jezero', [15, 0], 1).cells[0][0], 0);
  assert.throws(() => h.world.program(ann, 'seller', [
    { ...drive(-600), on: { no_path: [{ kind: 'wait', seconds: 10 }] } },
  ]), /no_plot/);
  h.world.command(ann, 'seller', drive(-600));
  h.close();
  await h.open();
  await h.until(() => h.status('seller').startsWith('stopped'), 1200000, 5000);
  assert.equal(h.status('seller'), 'stopped/done');
  assert.deepEqual(h.world.get('seller').state.pos, [-600, 0]);
  h.world.command(bob, 'guest', drive(25));
  await h.at(h.time + 30000);
  assert.deepEqual(h.world.get('guest').state.pos, [25, 0]);
  assert.throws(() => h.world.command(ann, 'seller', drive(-605)), /no_plot/);
});

test('economy deadlines follow machine jobs, the sol boundary and lapses, and precede a landing at the same time', async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1), start = boundary - 3000, landingAt = boundary + 1000;
  async function run(fine, restart) {
    let h, seen = [];
    const rows = () => h && deadlineRows(h.connection);
    const timers = {
      next: (skip) => rows()?.next(skip),
      fire(id, time) {
        assert.ok(h.connection.isTransaction);
        const data = rows().fire(id, time);
        seen.push([id, time, h.store.stage.site('jezero', '', '').meter_time]);
        if (data.thing) h.world.setOwner(data.thing, h.store.player(data.owner), time);
        if (data.plot) h.world.setParcelOwner(data.plot, h.store.player(data.owner), time);
      },
    };
    h = await harness(t, { start, landingAt, timers, withMeter: true, land: { ...LAND, claims_per_ship: 2, claim_lapse_ms: 3500 } });
    const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json');
    const plot = h.plot(ann, [0, 0]);
    h.world.land.claim(ann, 'jezero', { from: [300, 0], to: [320, 20] });
    h.add(make('ticker', h.founder, rover, { time: start + 1000, program: [{ kind: 'wait', seconds: 1 }] }),
      make('rented', ann, rover, { pos: [100, 0] }));
    rows().add('before', boundary - 1000, { thing: 'rented', owner: bob.id });
    rows().add('sol', boundary, {});
    rows().add('at-landing', landingAt, { plot: plot.id, owner: bob.id });
    if (fine) await h.at(start + 1999);
    if (restart) { h.close(); await h.open(); }
    if (fine) await h.at(boundary + 520);
    h.time = landingAt + 3000;
    h.world.landShips({ time: landingAt, landings: [{
      ship_id: 'landed', site: 'jezero', owner: ann, rect: [500, 0, 620, 120], things: [],
    }] });
    await h.at();
    assert.deepEqual(seen, [['before', boundary - 1000, start], ['sol', boundary, boundary], ['at-landing', landingAt, boundary]]);
    assert.ok(rows().all().every(({ time, fired }) => time === fired));
    const events = h.world.changes('jezero', 0).events;
    const lapse = events.findIndex((e) => e.note === 'lapsed');
    const move = events.findIndex((e) => e.note === 'owner_changed');
    const landing = events.findIndex((e) => e.note === 'landed');
    assert.ok(lapse > 0 && lapse < move && move < landing);
    h.close();
    return digest(h.dir);
  }
  const one = await run(false, false);
  for (const restart of [false, true]) sameDigest(one, await run(true, restart), 'timed jobs', ['events', 'things', 'parcels']);
});

test('a throwing deadline rolls back and retries without rolling back earlier owners’ jobs', async (t) => {
  t.mock.method(console, 'error', () => {});
  let h, tries = 0;
  const time = EPOCH + 1000, rows = () => h && deadlineRows(h.connection);
  const timers = {
    next: (skip) => rows()?.next(skip),
    fire(id, when) {
      const { owner } = rows().fire(id, when);
      h.world.setOwner('lease', h.store.player(owner), when);
      if (++tries === 1) throw new Error('retry the expiry');
    },
  };
  h = await harness(t, { withMeter: true, timers });
  const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json');
  h.plot(ann, [300, 0]);
  h.add(make('lease', ann, rover), make('other', ann, rover, { time, program: [drive(10)] }));
  rows().add('expiry', time, { owner: bob.id });
  h.time = time + 100;
  await h.at();
  assert.ok(h.world.get('other').thing.plan.length, 'a machine at the same time committed first');
  assert.equal(h.world.get('lease').thing.owner.id, ann.id);
  assert.equal(rows().all()[0].fired, null);
  const [failure] = h.world.deadlineFailures();
  assert.equal(tries, 1);
  assert.deepEqual([failure.id, failure.due, failure.error], ['expiry', time, 'retry the expiry']);
  await h.at(failure.retry_at);
  assert.equal(tries, 2);
  assert.equal(h.world.get('lease').thing.owner.id, bob.id);
  assert.equal(rows().all()[0].fired, failure.retry_at);
  assert.deepEqual(h.world.deadlineFailures(), []);
});

test('a permanently failing deadline backs off through restart and a kill without delaying another owner', { timeout: 20000 }, async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let h;
  const at = EPOCH + 1000, later = at + 100, muchLater = at + 170000, attempts = [];
  const rows = () => h && deadlineRows(h.connection);
  const timers = {
    next: (skip) => rows()?.next(skip),
    fire(id, time, due) {
      const { thing, owner } = rows().fire(id, time);
      h.world.setOwner(thing, h.store.player(owner), time);
      if (id === 'bad') {
        assert.equal(due, at);
        attempts.push(time);
        throw new Error('poisoned expiry');
      }
    },
  };
  h = await harness(t, { withMeter: true, timers });
  const ann = h.player('Ann'), bob = h.player('Bob'), cy = h.player('Cy'), rover = h.design('starter-buggy.json');
  const old = h.design('starter-buggy.json', (d) => { d.name = 'Held rover'; });
  h.add(make('bad', ann, rover), make('good', bob, old, { pos: [180, 0] }), make('also-good', bob, rover, { pos: [200, 0] }));
  h.store.transaction(() => h.connection.prepare('UPDATE design_stats SET stats_json = ? WHERE design_id = ?')
    .run('{"ok":false,"errors":["fixture"]}', old.id));
  h.close();
  await h.open();
  assert.equal(h.status('good'), 'stopped/invalid_design');
  rows().add('bad', at, { thing: 'bad', owner: cy.id });
  rows().add('good', later, { thing: 'good', owner: cy.id });
  rows().add('also-good', muchLater, { thing: 'also-good', owner: cy.id });
  await h.at(at);
  const [failure] = h.world.deadlineFailures();
  assert.deepEqual(failure, { id: 'bad', due: at, retry_at: at + 250, attempts: 1, error: 'poisoned expiry' });
  h.close();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
    h.dir, String(at), String(later + 41), '--mid-deadline'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  try { assert.match(String((await Promise.race([once(child.stdout, 'data'), exit]))[0]), /in deadline transaction/); }
  finally { child.kill('SIGKILL'); await exit; }
  await h.open(later + 41);
  assert.deepEqual(h.world.deadlineFailures(), [failure]);
  assert.equal(h.world.get('good').thing.owner.id, bob.id);
  await h.at();
  assert.deepEqual(rows().all().map(({ fired }) => fired), [null, later, null]);
  assert.equal(h.world.get('good').thing.owner.id, cy.id);
  assert.equal(h.status('good'), 'stopped/invalid_design');
  await h.at(at + 360000);
  assert.deepEqual(rows().all().map(({ fired }) => fired), [null, later, muchLater]);
  assert.equal(h.world.get('bad').thing.owner.id, ann.id);
  const [last] = h.world.deadlineFailures();
  assert.equal(last.attempts, attempts.length);
  assert.equal(last.retry_at - attempts.at(-1), 60000);
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual([...auditEconomy({ econ: h.store.econ, world: h.world })], [{ check: 'deadline_deferred', ...last }]);
});

test('wake schedules a newly registered deadline on the real clock', async (t) => {
  t.mock.method(console, 'error', () => {});
  let h, fired, attempts = 0;
  const timers = {
    next: (skip) => h && deadlineRows(h.connection).next(skip),
    fire(id, time, due) {
      deadlineRows(h.connection).fire(id, time);
      if (++attempts === 1) throw new ApiError(503, 'overloaded');
      fired = { id, time, due };
    },
  };
  h = await harness(t, { auto: true, withMeter: true, timers });
  const time = h.world.time() + 30;
  h.world.atomic(() => {
    deadlineRows(h.connection).add('expiry', time, {});
    h.world.wake();
  });
  for (let i = 0; i < 100 && !fired; i++) await delay(20);
  assert.equal(attempts, 2);
  assert.deepEqual(fired, { id: 'expiry', due: time, time: time + 250 });
});

test('SIGKILL during a rental return replays its writes and the returned machine can drive out', { timeout: 60000 }, async (t) => {
  async function run(kill) {
    let h;
    const time = EPOCH + 1000, rows = () => h && deadlineRows(h.connection);
    const timers = {
      next: (skip) => rows()?.next(skip),
      fire(id, when) {
        const data = rows().fire(id, when);
        h.world.setOwner(data.thing, h.store.player(data.owner), when);
      },
    };
    h = await harness(t, { timers, withMeter: true });
    const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json');
    h.plot(ann, [0, 0]);
    h.add(make('rented', ann, rover));
    rows().add('return', time, { thing: 'rented', owner: bob.id });
    if (kill) {
      h.close();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
        h.dir, String(EPOCH), String(time + 41), '--mid-deadline'], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exit = once(child, 'exit');
      try {
        const status = await Promise.race([once(child.stdout, 'data'), exit]);
        assert.match(String(status[0]), /in deadline transaction/);
      } finally {
        child.kill('SIGKILL');
        await exit;
      }
      await h.open(time + 41);
      assert.equal(rows().all()[0].fired, null);
      assert.equal(h.world.get('rented').thing.owner.id, ann.id);
    }
    await h.at(time + 100);
    assert.equal(rows().all()[0].fired, time);
    assert.equal(h.world.get('rented').thing.owner.id, bob.id);
    assert.deepEqual(h.world.get('rented').state.pos, [0, 0]);
    h.world.command(bob, 'rented', drive(-80));
    await h.at(time + 180000);
    assert.deepEqual(h.world.get('rented').state.pos, [-80, 0]);
    assert.equal(h.status('rented'), 'stopped/done');
    h.close();
    return digest(h.dir);
  }
  sameDigest(await run(false), await run(true), 'deadline crash', ['events', 'things', 'meter']);
});
