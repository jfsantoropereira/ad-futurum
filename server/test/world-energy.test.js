import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ECON } from '../../shared/constants.js';
import { marsTime, solStart, sunAtSite } from '../../shared/marstime.js';
import { machineModel } from '../../shared/sim/model.js';
import { stateAt } from '../../shared/sim/state.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeDesign } from '../input.js';
import { digest, EPOCH, flat, harness, make, readMeter, sameDigest } from './world-fixture.js';

const sol = marsTime(EPOCH).sol + 1;
const boundary = solStart(sol);
const bankBattery = (h, id) => h.world.get(id).state.battery_Wh;
const mJ = (Wh) => Math.round(Wh * 3600000);
const sum = (rows, kind) => rows.reduce((total, row) => total + (row.kind === kind ? row.mJ : 0), 0);
const withinRow = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= 1, label + ': ' + actual + ' vs ' + expected);
const work = ['idle', 'drive', 'dig', 'dump', 'grade', 'sinter', 'transfer'];

function reactor(h, power_w = 1000) {
  const design = makeDesign({ format: 'adf/0', name: 'Supply ' + power_w, kind: 'structure',
    parts: [{ type: 'reactor', power_w, pos: [0, 1, 0] }] });
  h.store.transaction(() => h.store.putDesign(h.founder.id, design, true));
  return design;
}

test('a discharge is planned at its own time and starts without a queue wait', async (t) => {
  const h = await harness(t, { withMeter: true });
  const owner = h.player('Ann'), pup = h.shipped('starter-buggy.json'), bank = h.design('battery-bank.json');
  h.plot(owner, [0, 0]);
  const give = { kind: 'discharge', to: 'bank', to_fraction: 0.2 };
  h.add(make('bank', owner, bank, { kind: 'placement', battery_Wh: 0 }),
    make('later', owner, pup, { pos: [7, 0], program: [{ kind: 'wait', seconds: 5 }, give] }),
    make('now', owner, pup, { pos: [0, 7] }));
  h.world.command(owner, 'now', give);
  await h.at();
  assert.equal(h.world.get('now').thing.current.kind, 'discharge');
  assert.equal(h.world.get('now').thing.current.t0, EPOCH);
  assert.deepEqual(h.world.get('later').thing.plan.map(({ kind }) => kind), ['wait']);
  await h.at(EPOCH + 5000);
  const leg = h.world.get('later').thing.current;
  assert.equal(leg.kind, 'discharge');
  assert.equal(leg.t0, EPOCH + 5000);
});

test('a public charge powers a drive of about one kilometre and a discharge into an owned bank', async (t) => {
  let h;
  h = await harness(t, { meter: (...args) => h.store.econ.meter(...args) });
  const owner = h.player('Ann'), neighbour = h.player('Bob'), pub = h.store.ensurePublic();
  const pup = h.design('starter-buggy.json'), bank = h.design('battery-bank.json'), source = h.design('reactor-unit.json');
  h.plot(owner, [1000, 0]);
  h.plot(neighbour, [500, 100]);
  const rover = make('rover', owner, pup, { pos: [0, 200], battery_Wh: pup.stats.perf.battery_Wh * 0.2 });
  h.add(rover, make('bank', owner, bank, { kind: 'placement', pos: [1000, 0], battery_Wh: 0 }),
    make('reactor', pub, source, { kind: 'placement' }));
  const levels = (site) => site === 'jezero' ? new Map([['rover', bankBattery(h, 'rover') * 3600], ['bank', bankBattery(h, 'bank') * 3600]]) : new Map();
  const audit = { econ: h.store.econ, world: h.world, levels }, mark = markEconomy(audit);
  h.world.program(owner, 'rover', [{ kind: 'charge', source: 'reactor', to_fraction: 0.5 },
    { kind: 'discharge', to: 'bank', to_fraction: 0.2 }]);
  await h.until(() => h.status('rover').startsWith('stopped/'), 21600000, 5000);
  assert.equal(h.status('rover'), 'stopped/done');
  const end = h.world.get('rover').state;
  assert.ok(Math.hypot(end.pos[0] - 1000, end.pos[1]) < 15);
  assert.ok(Math.hypot(end.pos[0], end.pos[1] - 200) > 1000);
  withinRow(mJ(end.battery_Wh), mJ(pup.stats.perf.battery_Wh * 0.2), 'battery after discharge');
  const rows = [...h.store.econ.meterRows()];
  assert.ok(sum(rows, 'charge_in') > 0 && sum(rows, 'drive') > 0 && sum(rows, 'discharge') > 0);
  assert.equal(sum(rows, 'discharge'), sum(rows, 'deposit') + sum(rows, 'deposit_loss'));
  assert.equal(mJ(bankBattery(h, 'bank')), sum(rows, 'deposit'));
  assert.deepEqual([...auditEconomy({ ...audit, since: mark })], []);
});

test('a partial sol settlement reopens at the next source without metering the first twice', async (t) => {
  const start = boundary - 10000;
  const h = await harness(t, { start, withMeter: true, onStep(kind) {
    if (kind !== 'sol_source') return;
    // Force a turn boundary after each source regardless of host speed.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8);
  } });
  const owner = h.founder, design = reactor(h);
  h.add(make('source-a', owner, design, { kind: 'placement', time: start }),
    make('source-b', owner, design, { kind: 'placement', pos: [24, 0], time: start }));
  h.time = boundary;
  assert.equal(h.world.runTurn(), true);
  assert.deepEqual([...new Set(readMeter(h.dir).map(({ thing_id }) => thing_id))], ['source-a']);
  assert.equal(sum(h.world.energyNow('jezero'), 'generated'), 10000000);
  h.close();
  await h.open();
  await h.at();
  const rows = readMeter(h.dir).filter(({ kind }) => kind === 'generated');
  assert.deepEqual(rows.map(({ thing_id, mJ }) => [thing_id, mJ]), [['source-a', 10000000], ['source-b', 10000000]]);
});

test('the meter balances generation, banks and machines over three sols with sun, night and charging', async (t) => {
  const emitted = [];
  const h = await harness(t, { start: boundary - 15000, withMeter: true, onMeter: (rows, charges) => { if (charges.length) emitted.push({ rows, charges }); } });
  const owner = h.founder, direct = h.player('direct'), isolated = h.player('isolated');
  const bank = h.design('battery-bank.json'), sun = h.design('solar-array.json');
  const pup = h.design('starter-buggy.json'), gen = reactor(h), directGen = reactor(h, 17341);
  const initial = [
    make('full', owner, bank, { kind: 'placement', pos: [0, 0] }),
    make('fill', owner, bank, { kind: 'placement', pos: [-50, 0], battery_Wh: 0 }),
    make('panels', owner, sun, { kind: 'placement', pos: [0, 50] }),
    make('reactor', owner, gen, { kind: 'placement', pos: [50, 0] }),
    make('stored-driver', owner, pup, { pos: [7, 0], battery_Wh: pup.stats.perf.battery_Wh * 0.5,
      program: [{ kind: 'charge', source: 'full', to_fraction: 0.6 }, { kind: 'go_to', pos: [7, -12] }] }),
    make('direct-source', direct, directGen, { kind: 'placement', pos: [200, 0] }),
    make('direct-driver', direct, pup, { pos: [207, 0], battery_Wh: pup.stats.perf.battery_Wh * 0.1,
      program: [{ kind: 'charge', source: 'direct-source', to_fraction: 0.2 }] }),
    make('empty', isolated, bank, { kind: 'placement', pos: [400, 0], battery_Wh: 1 }),
    make('empty-driver', isolated, pup, { pos: [407, 0], battery_Wh: 0,
      program: [{ kind: 'charge', source: 'empty', to_fraction: 0.2 }] }),
  ];
  // An owner plans only where it has a plot.
  h.plot(direct, [200, 0]);
  h.plot(isolated, [400, 0]);
  h.add(initial);
  // Check the split while the banks have different amounts of room.
  await h.at(boundary - 12500);
  withinRow(mJ(bankBattery(h, 'full')), mJ(bank.stats.perf.battery_Wh), 'initially full bank');
  withinRow(mJ(bankBattery(h, 'fill')), 2500 * 1000 / 2 * ECON.transfer_efficiency, 'half the offered generation');
  assert.ok(h.world.bankEnergy('jezero', h.time).get(owner.id) > bank.stats.perf.battery_Wh * 3600);
  await h.at(boundary);
  assert.equal(h.world.bankEnergy('korolev', h.time).size, 0);
  const afterNoon = boundary + 16 * 3600000;
  await h.at(afterNoon);
  assert.ok(bankBattery(h, 'empty') < 1 / 3600000);
  assert.ok(h.world.get('stored-driver').state.pos[1] < 0, 'the bank-powered machine drove');
  assert.equal(h.status('direct-driver'), 'stopped/done');
  const beforeRead = readMeter(h.dir);
  const pending = h.world.energyNow('jezero', h.time);
  assert.deepEqual(pending, h.world.energyNow('jezero', h.time));
  assert.ok(pending.length && pending.every((row) => row.sol === sol && Number.isInteger(row.mJ)));
  assert.deepEqual(readMeter(h.dir), beforeRead);
  assert.ok(sunAtSite(flat.lat, flat.lon, afterNoon).elevation < 0);
  assert.ok(sunAtSite(flat.lat, flat.lon, boundary + 8 * 3600000).elevation > 0);

  await h.at(solStart(sol + 3));
  const preClose = new Map(initial.map(({ id }) => [id, bankBattery(h, id)]));
  for (const thing of initial.filter(({ kind }) => kind === 'machine')) h.world.stop(thing.owner, thing.id);
  const rows = readMeter(h.dir);
  assert.ok(rows.every(({ ms, mJ }) => Number.isSafeInteger(mJ) && mJ >= 0 && Number.isSafeInteger(ms) && ms >= 0));
  for (const ownerId of [owner.id, direct.id, isolated.id]) {
    for (let day = sol - 1; day <= sol + 2; day++) {
      const part = rows.filter((row) => row.owner_id === ownerId && row.sol === day);
      assert.equal(sum(part, 'generated'), ['stored', 'store_loss', 'curtailed', 'direct'].reduce((total, kind) => total + sum(part, kind), 0));
    }
  }
  for (const thing of initial) {
    const part = rows.filter((row) => row.thing_id === thing.id);
    const delta = mJ(preClose.get(thing.id)) - mJ(thing.state.battery_Wh);
    if (thing.kind === 'machine') {
      assert.equal(delta, sum(part, 'charge_in') - work.reduce((total, kind) => total + sum(part, kind), 0), thing.id);
    } else if (['full', 'fill', 'empty'].includes(thing.id)) {
      assert.equal(delta, sum(part, 'stored') - sum(part, 'discharged'), thing.id);
    }
  }
  for (const ownerId of [owner.id, direct.id, isolated.id]) {
    const part = rows.filter((row) => row.owner_id === ownerId);
    assert.equal(sum(part, 'charge_in') + sum(part, 'charge_loss'), sum(part, 'direct') + sum(part, 'discharged'), ownerId);
  }
  assert.ok(emitted.some(({ rows }) => new Set(rows.map((row) => row.sol)).size > 1), 'a charge crossed the sol boundary');
  for (const { rows, charges } of emitted) {
    assert.equal(charges.length, 1);
    const [charge] = charges;
    assert.equal(sum(rows, 'charge_in'), charge.in_mJ);
    assert.equal(sum(rows, 'charge_loss'), charge.loss_mJ);
    const sent = charge.direct_mJ + charge.discharged_mJ;
    assert.equal(charge.in_mJ + charge.loss_mJ, sent);
    withinRow(charge.in_mJ, sent * ECON.transfer_efficiency, 'one charge');
  }
  assert.ok(sum(rows.filter((row) => row.thing_id === 'full'), 'curtailed') > 0);
  assert.ok(sum(rows.filter((row) => row.thing_id === 'fill'), 'stored') > 0);
  assert.ok(sum(rows, 'store_loss') > 0 && sum(rows, 'drive') > 0 && sum(rows, 'idle') > 0);
});

test('only programmed waiting draws down to the sleep floor, with no draw during an outage', async (t) => {
  const h = await harness(t, { withMeter: true });
  const pup = h.shipped('starter-buggy.json');
  const { battery_Wh, aux_W } = machineModel(pup.stats, JSON.parse(pup.json));
  const floor = battery_Wh * 0.05, initial = floor + aux_W / 3600 * 5;
  h.add(make('idle', h.founder, pup, { battery_Wh: initial }),
    make('waiting', h.founder, pup, { pos: [20, 0], battery_Wh: initial, program: [{ kind: 'wait', seconds: 60 }] }),
    make('below', h.founder, pup, { pos: [40, 0], battery_Wh: floor / 2 }),
    make('stowed', h.founder, pup, { pos: [60, 0], battery_Wh: initial, deployed: false }));
  await h.at(EPOCH + 2000);
  h.close();
  await h.open(EPOCH + 122000);
  assert.ok(h.world.get('waiting').thing.gap);
  await h.at(EPOCH + 123000);
  const waiting = h.world.get('waiting');
  withinRow(mJ(waiting.state.battery_Wh), mJ(initial - aux_W / 1200), 'three awake seconds');
  assert.equal(stateAt(waiting.thing, waiting.time).battery_Wh, waiting.state.battery_Wh);
  await h.at(EPOCH + 135000);
  const asleep = h.world.get('waiting');
  assert.equal(asleep.state.battery_Wh, floor);
  assert.equal(stateAt(asleep.thing, asleep.time).battery_Wh, floor);
  h.world.stop(h.founder, 'waiting');
  assert.equal(bankBattery(h, 'idle'), initial);
  assert.equal(bankBattery(h, 'below'), floor / 2);
  assert.equal(bankBattery(h, 'stowed'), initial);
  const rows = readMeter(h.dir).filter((row) => row.kind === 'idle');
  assert.ok(rows.every((row) => row.thing_id === 'waiting'));
  assert.equal(sum(rows, 'idle'), mJ(initial) - mJ(floor));
  assert.equal(rows.reduce((ms, row) => ms + row.ms, 0), 5000);
});

test('killing the writer after the meter inserts rolls back the entire turn and replays identically', { timeout: 120000 }, async (t) => {
  const setup = async () => {
    const h = await harness(t, { withMeter: true });
    const pup = h.shipped('starter-buggy.json'), gen = reactor(h, 17341);
    h.add(make('gen', h.founder, gen, { kind: 'placement' }),
      make('m', h.founder, pup, { pos: [7, 0], battery_Wh: 1, program: [{ kind: 'charge', source: 'gen', to_fraction: 0.1 }] }));
    return h;
  };
  const end = EPOCH + 55000, reference = await setup(), killed = await setup();
  await reference.at(EPOCH);
  await reference.at(end);
  reference.close();
  await killed.at(EPOCH);
  killed.close();
  const before = digest(killed.dir);
  const child = new URL('./world-child.mjs', import.meta.url);
  const pid = spawn(process.execPath, [child.pathname, killed.dir, String(EPOCH), String(end), '--mid-meter'],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { if (pid.exitCode === null && pid.signalCode === null) pid.kill('SIGKILL'); });
  const exited = once(pid, 'exit');
  const [line] = await Promise.race([once(pid.stdout, 'data'), exited]);
  assert.match(String(line), /in meter transaction/);
  pid.kill('SIGKILL');
  await exited;
  sameDigest(before, digest(killed.dir), 'the uncommitted turn');
  await killed.open(EPOCH + 10001);
  await killed.at(end);
  killed.close();
  sameDigest(digest(reference.dir), digest(killed.dir), 'replay after the kill');
});

test('a parked machine sleeps across sols, wakes for an order, and sleeps after it completes', async (t) => {
  const h = await harness(t, { start: boundary, withMeter: true });
  const mule = h.design('hauler.json'), state = make('parked', h.founder, mule);
  h.add(state);
  await h.at(solStart(sol + 2));
  const parked = h.world.get(state.id);
  assert.equal(parked.thing.idle, undefined);
  assert.equal(stateAt(parked.thing, h.time).battery_Wh, state.state.battery_Wh);
  assert.deepEqual(readMeter(h.dir), []);

  h.world.program(h.founder, state.id, [{ kind: 'wait', seconds: 60 }]);
  await h.at(h.time + 30000);
  const waiting = h.world.get(state.id);
  assert.equal(waiting.state.activity, 'wait');
  assert.ok(waiting.state.battery_Wh < parked.state.battery_Wh);
  assert.equal(stateAt(waiting.thing, h.time).battery_Wh, waiting.state.battery_Wh);
  await h.at(h.time + 120000);
  const done = h.world.get(state.id);
  assert.equal(done.thing.status, 'stopped');
  assert.equal(done.thing.idle, undefined);
  assert.equal(stateAt(done.thing, solStart(sol + 3)).battery_Wh, done.state.battery_Wh);
  await h.at(solStart(sol + 3));
  assert.equal(bankBattery(h, state.id), done.state.battery_Wh);
  const rows = readMeter(h.dir);
  assert.deepEqual(rows.map((row) => [row.sol, row.kind, row.ms]), [[sol + 2, 'idle', 60000]]);
  assert.equal(sum(rows, 'idle'), mJ(parked.state.battery_Wh) - mJ(done.state.battery_Wh));
  h.world.command(h.founder, state.id, { kind: 'go_to', pos: [20, 0] });
  assert.ok(h.world.get(state.id).thing.idle);
});

test('bank input is capped before the 90% transfer and the unaccepted generation is curtailed', async (t) => {
  const h = await harness(t, { start: boundary, withMeter: true });
  const bank = h.design('battery-bank.json', (design) => {
    design.parts = [{ type: 'battery', chem: 'lfp', size: [0.1, 0.1, 0.1], pos: [0, 1, 0] }];
  });
  const supply = reactor(h, 40000);
  h.add(make('tiny', h.founder, bank, { kind: 'placement', battery_Wh: 0 }),
    make('supply', h.founder, supply, { kind: 'placement', pos: [10, 0] }));
  const span = 10000, cap = bank.stats.perf.battery_max_W;
  await h.at(boundary + span);
  assert.ok(cap > 0 && cap < 40000);
  const rows = h.world.energyNow('jezero');
  withinRow(sum(rows, 'stored'), Math.round(cap * span * ECON.transfer_efficiency), 'what reached the bank');
  withinRow(sum(rows, 'store_loss'), Math.round(cap * span * (1 - ECON.transfer_efficiency)), 'loss on accepted power');
  withinRow(sum(rows, 'curtailed'), Math.round((40000 - cap) * span), 'unaccepted power');
  assert.equal(sum(rows, 'generated'), sum(rows, 'stored') + sum(rows, 'store_loss') + sum(rows, 'curtailed'));
});

test('the first bank closes any direct charging already under way', async (t) => {
  const h = await harness(t, { start: boundary, withMeter: true });
  const buggy = h.design('starter-buggy.json'), supply = reactor(h, 40000), bank = h.design('battery-bank.json');
  h.add(make('supply', h.founder, supply, { kind: 'placement' }),
    make('driver', h.founder, buggy, { pos: [7, 0], battery_Wh: 1000, program: [{ kind: 'charge', source: 'supply' }] }));
  await h.at(boundary + 14500);
  assert.equal(h.world.get('driver').state.activity, 'charge');
  h.add(make('bank', h.founder, bank, { kind: 'placement', pos: [50, 0], battery_Wh: 0 }));
  const frozen = h.world.get('driver').state.battery_Wh;
  await h.at(boundary + 22000);
  assert.ok(h.world.get('driver').state.battery_Wh < frozen);
  const rows = [...readMeter(h.dir), ...h.world.energyNow('jezero')];
  assert.equal(sum(rows, 'direct'), sum(rows, 'charge_in') + sum(rows, 'charge_loss'));
  assert.equal(sum(rows, 'generated'), sum(rows, 'stored') + sum(rows, 'store_loss') + sum(rows, 'curtailed') + sum(rows, 'direct'));
});

test('opening an old world carries its bank levels forward before the meter starts', async (t) => {
  const h = await harness(t, { start: boundary, withMeter: true });
  const bank = h.design('battery-bank.json'), supply = reactor(h);
  h.add(make('bank', h.founder, bank, { kind: 'placement', battery_Wh: 0 }),
    make('supply', h.founder, supply, { kind: 'placement', pos: [20, 0] }));
  await h.at(boundary + 3600000);
  h.close();
  const legacy = new DatabaseSync(path.join(h.dir, 'adf.db'));
  legacy.exec('UPDATE world_sites SET meter_start = NULL, meter_time = NULL');
  legacy.close();
  await h.open();
  assert.equal(bankBattery(h, 'bank'), 500);
  assert.deepEqual(h.world.energyNow('jezero'), []);
  await h.at(boundary + 2 * 3600000);
  assert.equal(bankBattery(h, 'bank'), 1400);
  assert.equal(sum(h.world.energyNow('jezero'), 'stored'), 900 * 3600000);
});

test('source settlements and a charge crossing a sol boundary replay in the same order after a restart', async (t) => {
  const options = { start: boundary - 15000, withMeter: true };
  const run = async (stepped) => {
    const h = await harness(t, options);
    const buggy = h.shipped('starter-buggy.json'), supply = reactor(h, 10000);
    h.add(make('supply', h.founder, supply, { kind: 'placement' }),
      make('driver', h.founder, buggy, { pos: [7, 0], battery_Wh: 1000, program: [{ kind: 'charge', source: 'supply' }] }));
    if (stepped) {
      for (const elapsed of [-10000, -1000, 0, 3000, 50000]) {
        await h.at(boundary + elapsed);
        h.close();
        await h.open();
      }
    }
    await h.at(solStart(sol + 2) + 10000);
    h.close();
    return digest(h.dir);
  };
  sameDigest(await run(false), await run(true), 'the sol-boundary settlement job');
});
