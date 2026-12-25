// The properties the engine has to keep whatever else changes: the same result
// however time is stepped and however the process dies, and soil and energy
// that only ever move.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import test from 'node:test';
import { ECON } from '../../shared/constants.js';
import { openStore } from '../storage.js';
import { chargeReading, millijoules } from '../../shared/sim/state.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { quotePrice } from '../econ/money.js';
import { makeEconWrites } from '../econ/writes.js';
import { deliveryOffer, digest, EPOCH, forever, harness, make, readDeliveries, readMeter, sameDigest, soilBalance, temp } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

// Two owners and FOUNDER: diggers sharing a quarry and a pile, charging from
// their owner's bank, a digger loading a hauler, a shuttle, and idle machines.
function scenario(h, { reverse = false } = {}) {
  const names = ['ann', 'bob'];
  if (reverse) names.reverse();
  const players = Object.fromEntries(names.map((name) => [name, h.player(name)]));
  const { ann, bob } = players;
  const sprout = h.design('starter-digger.json'), mule = h.design('hauler.json'), bank = h.design('battery-bank.json');
  const cap = sprout.stats.perf.battery_Wh;
  for (const [owner, pos] of reverse ? [[bob, [400, 0]], [ann, [0, 0]]] : [[ann, [0, 0]], [bob, [400, 0]]]) h.plot(owner, pos);
  const quarry = (source, pile) => forever([
    { kind: 'if', condition: { kind: 'battery_below', fraction: 0.35 }, then: [{ kind: 'charge', source, to_fraction: 0.6 }] },
    { kind: 'dig', from: [2, -4], to: [10, 4], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: pile, radius_m: 8 }]);
  const list = [
    make('a-bank', ann, bank, { kind: 'placement', pos: [-40, 0], battery_Wh: 40000 }),
    make('dg0', ann, sprout, { pos: [-4, -6], battery_Wh: cap * 0.36, program: quarry('a-bank', [-20, 30]) }),
    make('dg1', ann, sprout, { pos: [-4, 0], battery_Wh: cap * 0.5, program: quarry('a-bank', [-20, 30]) }),
    make('dg2', ann, sprout, { pos: [-4, 6], battery_Wh: cap * 0.37, program: quarry('a-bank', [-20, 30]) }),
    // A digger that loads a hauler, and tips for itself when the hauler is away.
    make('loader', ann, sprout, { pos: [26, -30], program: forever([
      { kind: 'dig', from: [30, -34], to: [36, -28], depth_m: 0.3, on_full: 'next' },
      { kind: 'go_to', pos: [26, -24] },
      { kind: 'transfer', to: 'hauler', seconds: 40, on: { no_receiver: [{ kind: 'dump', pos: [10, -45], radius_m: 5 }] } }]) }),
    make('hauler', ann, mule, { pos: [22, -20], program: forever([
      { kind: 'go_to', pos: [22, -22] }, { kind: 'load', seconds: 240 }, { kind: 'dump', pos: [-30, -40], radius_m: 8 }]) }),
    make('idle-a', ann, mule, { pos: [6, 0] }),
    make('b-bank', bob, bank, { kind: 'placement', pos: [360, 0], battery_Wh: 30000 }),
    make('bd0', bob, sprout, { pos: [396, -6], battery_Wh: cap * 0.36, program: forever([
      { kind: 'if', condition: { kind: 'battery_below', fraction: 0.35 }, then: [{ kind: 'charge', source: 'b-bank', to_fraction: 0.5 }] },
      { kind: 'dig', from: [402, -4], to: [408, 4], depth_m: 0.4, on_full: 'next' }, { kind: 'dump', pos: [380, 30], radius_m: 8 }]) }),
    make('mv', bob, mule, { pos: [200, -60], program: [{ kind: 'repeat', times: 40, steps: [{ kind: 'go_to', pos: [200, 60] }, { kind: 'go_to', pos: [200, -60] }] }] }),
    // A trip that has to be searched for: the straight line crosses the other owner's closed plot.
    make('around', ann, mule, { pos: [330, -100], program: [{ kind: 'repeat', times: 20, steps: [{ kind: 'go_to', pos: [470, 100] }, { kind: 'go_to', pos: [330, -100] }] }] }),
    make('f-dig', h.founder, sprout, { pos: [196, 300], program: forever([
      { kind: 'dig', from: [200, 296], to: [206, 304], depth_m: 0.3, on_full: 'next' }, { kind: 'dump', pos: [220, 320] }]) }),
  ];
  if (reverse) list.reverse();
  h.world.add(list, EPOCH);
  return { players, ids: list.map((thing) => thing.id).sort() };
}

const END = EPOCH + 1500000;
function random(seed) {
  return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
}
async function run(t, stepper, options, kinds) {
  const h = await harness(t, { withMeter: true });
  if (kinds) {
    const event = h.store.stage.event.bind(h.store.stage);
    h.store.stage.event = (site, time, view, id) => {
      for (const row of view.things) for (const s of row.plan ?? []) kinds.add(s.kind);
      return event(site, time, view, id);
    };
  }
  const made = scenario(h, options);
  await stepper(h, made);
  h.close();
  return h;
}

test('one step, small steps, random steps, restarts and reads give the same events, things, ground and meter totals', { timeout: 120000 }, async (t) => {
  const kinds = new Set();
  const reference = await run(t, (h) => h.at(END), undefined, kinds);
  const expected = digest(reference.dir);
  for (const kind of ['drive', 'dig', 'dump', 'charge', 'transfer', 'load', 'cycle', 'waiting']) assert.ok(kinds.has(kind), 'the scenario exercises ' + kind);
  const rnd = random(12345);
  const variants = {
    '1 s steps': async (h) => { for (let at = EPOCH; at < END; at += 1000) await h.at(at); await h.at(END); },
    'random steps': async (h) => { let at = EPOCH; while (at < END) await h.at(at = Math.min(END, at + 1 + Math.floor(rnd() * 9000))); },
    'random steps with restarts': async (h) => {
      let at = EPOCH;
      while (at < END) {
        await h.at(at = Math.min(END, at + 1 + Math.floor(rnd() * 50000)));
        h.close();
        await h.open();
      }
    },
    'reads after every step': async (h, { ids }) => {
      for (let at = EPOCH; at < END; at += 2000) {
        await h.at(at);
        for (const id of ids) h.world.get(id);
        h.world.snapshot('jezero', true);
        h.world.scan('jezero', [6, 0], 9, 1);
        h.world.tiles('jezero', [6, 0], 3);
      }
      await h.at(END);
    },
    'a 59 s outage': async (h) => { await h.at(EPOCH + 400000); h.close(); await h.open(EPOCH + 459000); await h.at(END); },
  };
  for (const [name, stepper] of Object.entries(variants)) sameDigest(expected, digest((await run(t, stepper)).dir), name);
  // Accounts and things made in the opposite order: the same world, numbered differently.
  sameDigest(digest(reference.dir, { loose: true }), digest((await run(t, (h) => h.at(END), { reverse: true })).dir, { loose: true }), 'reversed order');
});

test('the live scheduler dates new plans when it runs and replays a committed plan after SIGKILL', { timeout: 20000 }, async (t) => {
  const later = EPOCH + 30000, end = EPOCH + 180000;
  async function order({ auto = true, late = false, kill = false } = {}) {
    let clock = EPOCH;
    const h = await harness(t, { auto, now: () => clock, withMeter: true });
    const owner = h.player('Driver'), buggy = h.design('starter-buggy.json');
    h.plot(owner, [0, 0]);
    h.add(make('rover', owner, buggy));
    const target = [100, 0], drain = () => { while (h.world.runTurn()) { /* drain at one time */ } };
    const tick = (time) => {
      // Keep consecutive clock samples small so the live clock has no jump debt.
      for (; clock < time;) {
        clock = Math.min(time, clock + 5000);
        assert.equal(h.world.time(), clock);
      }
    };
    assert.equal(h.world.command(owner, 'rover', { kind: 'go_to', pos: target }).time, EPOCH);
    if (!late) drain();
    if (kill) {
      h.close();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
        h.dir, String(later), String(later), '--live-plan'], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = once(child, 'exit');
      let committed;
      try {
        const [line] = await Promise.race([once(child.stdout, 'data'), exited]);
        committed = JSON.parse(line);
        assert.equal(committed.start, later);
      } finally {
        child.kill('SIGKILL');
        assert.equal((await exited)[1], 'SIGKILL');
      }
      clock = later;
      await h.open(later);
      assert.notEqual(h.world.epoch, committed.epoch);
    } else tick(later);

    drain();
    const seen = h.world.get('rover'), drive = seen.thing.plan.find(({ kind }) => kind === 'drive');
    assert.equal(drive.t0, auto && late ? later : EPOCH);
    if (auto && late) assert.deepEqual(seen.state.pos, [0, 0]);
    else assert.ok(seen.state.pos[0] > 0, 'the early or logical plan has already moved');
    tick(end);
    drain();
    assert.deepEqual(h.world.get('rover').state.pos, target);
    h.close();
    return digest(h.dir);
  }

  await order();
  await order({ auto: false, late: true });
  const continuous = await order({ late: true });
  sameDigest(continuous, await order({ late: true, kill: true }), 'committed live plan after SIGKILL');
});

test('an outage over a minute pauses every machine the same way however the server comes back', { timeout: 120000 }, async (t) => {
  const down = EPOCH + 400000, up = down + 61000;
  const runs = {
    'one step after': async (h) => { await h.at(down); h.close(); await h.open(up); await h.at(END); },
    '1 s steps after': async (h) => { await h.at(down); h.close(); await h.open(up); for (let at = up; at < END; at += 1000) await h.at(at); await h.at(END); },
    'stepped before as well': async (h) => { for (let at = EPOCH; at <= down; at += 1000) await h.at(at); h.close(); await h.open(up); await h.at(END); },
    'restarted again while resuming': async (h) => { await h.at(down); h.close(); await h.open(up); await h.at(up + 5000); h.close(); await h.open(); await h.at(END); },
  };
  let expected;
  for (const [name, stepper] of Object.entries(runs)) {
    const result = digest((await run(t, stepper)).dir);
    if (!expected) {
      expected = result;
      assert.ok(result.events.some((row) => row.includes('link_down')), 'machines were paused');
    } else sameDigest(expected, result, name);
  }
});

test('SIGKILL at random moments leaves the same events, things, ground and meter totals as an unbroken run', { timeout: 120000 }, async (t) => {
  const end = EPOCH + 600000;
  const reference = await run(t, (h) => h.at(end));
  const expected = digest(reference.dir);
  const seed = Number(process.env.ADF_KILL_SEED ?? Date.now() % 100000);
  t.diagnostic('SIGKILL seed ' + seed);
  const rnd = random(seed);
  const child = fileURLToPath(new URL('./world-child.mjs', import.meta.url));
  for (let trial = 0; trial < 3; trial++) {
    const h = await harness(t, { withMeter: true });
    scenario(h);
    h.close();
    let last = EPOCH;
    const clocks = [];
    for (let k = 0; k < 6 && last < end - 60000; k++) {
      const proc = spawn(process.execPath, [child, h.dir, String(last + 500), String(end - 61000), '--announce'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const exited = once(proc, 'exit');
      // From its first step on, so that every kill meets a world that is writing.
      assert.match(String((await Promise.race([once(proc.stdout, 'data'), exited]))[0]), /stepping/);
      await new Promise((resolve) => setTimeout(resolve, rnd() * 250));
      proc.kill('SIGKILL');
      await exited;
      const db = new DatabaseSync(path.join(h.dir, 'adf.db'), { readOnly: true });
      last = Math.min(end, db.prepare('SELECT time FROM world_runtime').get()?.time ?? last);
      db.close();
      clocks.push(last - EPOCH);
    }
    // Come back within a minute of the last durable moment, so nothing is paused.
    await h.open(Math.min(end, last + 1000));
    await h.at(end);
    h.close();
    sameDigest(expected, digest(h.dir), 'seed ' + seed + ', trial ' + (trial + 1) + ', durable clocks ' + clocks.join(', ') + ' ms');
  }
});

test('SIGKILL after the receiver settles a transfer never meters the giver twice', { timeout: 60000 }, async (t) => {
  async function run({ kill = false, staleReference = false } = {}) {
    const h = await harness(t, { withMeter: true });
    const owner = h.player('Owner'), sprout = h.design('starter-digger.json'), mule = h.design('hauler.json');
    h.plot(owner, [0, 0]);
    const giver = make('loader', owner, sprout, { pos: [4, 0] });
    giver.state.soil = [0, 0.372527744];
    h.add(giver, make('hauler', owner, mule, { program: [{ kind: 'load', seconds: 30 }] }));
    await h.at();
    h.world.program(owner, giver.id, [{ kind: 'transfer', to: 'hauler', seconds: 30 }, { kind: 'wait', seconds: 10 }]);
    await h.at();
    const { current: leg, plan_seq: seq } = h.world.get(giver.id).thing;
    assert.equal(leg.kind, 'transfer');
    let storedSeq;
    if (kill) {
      h.close();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
        h.dir, String(leg.t1 - 1), String(leg.t1 + 41), '--after-transfer'], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exit = once(child, 'exit');
      try {
        const [marker] = await Promise.race([once(child.stdout, 'data', { signal: t.signal }), exit]);
        assert.match(String(marker), /transfer committed/);
      }
      finally { child.kill('SIGKILL'); await exit; }
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(readMeter(h.dir).find(({ kind }) => kind === 'transfer').ms, leg.t1 - leg.t0);
      const db = new DatabaseSync(path.join(h.dir, 'adf.db'), { readOnly: !staleReference });
      storedSeq = JSON.parse(db.prepare('SELECT json FROM things WHERE id = ?').get(giver.id).json).plan_seq;
      // Old writers saved the new checkpoint with a reference to the plan it closed.
      if (staleReference) db.prepare("UPDATE things SET json = json_set(json, '$.plan_seq', ?) WHERE id = ?").run(seq, giver.id);
      db.close();
      await h.open(leg.t1);
    }
    await h.at(leg.t1 + 40000);
    const [meter] = readMeter(h.dir).filter((row) => row.thing_id === giver.id && row.kind === 'transfer');
    assert.equal(meter.ms, leg.t1 - leg.t0);
    if (kill) assert.equal(storedSeq, null);
    assert.equal(h.world.get(giver.id).state.load_m3, 0);
    assert.equal(h.world.get('hauler').state.load_m3, giver.state.soil[1]);
    h.close();
    return digest(h.dir);
  }
  const expected = await run();
  sameDigest(expected, await run({ kill: true }), 'transfer after commit');
  sameDigest(expected, await run({ kill: true, staleReference: true }), 'transfer saved by an old writer');
});

test('soil only moves: ground and hoppers always sum to nothing, through transfers, restarts and a kill', { timeout: 60000 }, async (t) => {
  const h = await harness(t);
  scenario(h);
  for (const at of [300000, 700000, 1500000]) {
    await h.at(EPOCH + at);
    const { ground, hoppers, sum } = soilBalance(h);
    assert.ok(hoppers > 0 || ground < 0, 'soil was dug');
    assert.ok(Math.abs(sum) < 1e-9, `at ${at / 1000} s: ground ${ground} + hoppers ${hoppers} = ${sum}`);
    await h.open();
  }
  const loads = h.world.get('hauler').state.load_m3 + h.world.scan('jezero', [-30, -40], 17, 1).cells.reduce((sum, [y]) => sum + Math.max(0, y), 0);
  assert.ok(loads > 0.2, 'the hauler carried soil the loader gave it');
});

const moverDraw = (h, id) => readMeter(h.dir).filter((r) => r.thing_id === id && ['drive', 'dig', 'idle', 'transfer'].includes(r.kind))
  .reduce((sum, r) => sum + r.mJ, 0);

test('soil cost splits, merges, and follows a partial load across an owner change and a feed', async (t) => {
  const h = await harness(t, { withMeter: true, feeds: new Map([['jezero', new Map([['feed', 3000]])]]) });
  const ann = h.player('Ann'), bob = h.player('Bob'), digger = h.design('starter-digger.json'), plant = h.design('regolith-plant.json');
  h.plot(ann, [0, 0]);
  h.plot(bob, [200, 0]);
  const dug = make('dug', ann, digger, { pos: [18, 15], program: [{ kind: 'dig', from: [24, 15], to: [26, 17], depth_m: 0.1 }] });
  h.add(dug);
  await h.until(() => h.status('dug').startsWith('stopped'), 180000, 500);
  const dig = h.world.get('dug');
  assert.ok(dig.state.load_m3 > 0);
  assert.equal(dig.thing.soil_mJ, 0);
  assert.ok(dig.thing.pending_mJ > 0);
  assert.equal(dig.thing.pending_mJ, moverDraw(h, 'dug'));

  const giver = make('giver', ann, digger, { pos: [-104, 0], time: h.time });
  Object.assign(giver, { soil_mJ: 1003 });
  giver.state.soil = [0, 0.5];
  const bin = make('bin', ann, plant, { kind: 'placement', pos: [-100, 0], time: h.time });
  bin.state.soil = [0, plant.stats.perf.hopper_m3 - 0.125];
  bin.soil_mJ = 17;
  h.add(giver, bin, make('feed', bob, plant, { kind: 'placement', pos: [-108, 0], time: h.time }));
  const transfer = (to) => ({ kind: 'transfer', to, seconds: 60 });
  h.world.command(ann, 'giver', transfer('bin'));
  await h.at();
  await h.at(h.world.get('giver').thing.current.t1);
  const firstSpend = moverDraw(h, 'giver');
  assert.ok(firstSpend > 0);
  assert.equal(h.world.get('bin').thing.soil_mJ, 17 + 250 + firstSpend);
  assert.equal(h.world.get('giver').thing.soil_mJ, 753);
  assert.equal(h.world.get('giver').state.load_m3, 0.375);
  assert.equal(h.world.get('giver').thing.pending_mJ, 0);
  h.world.setOwner('giver', bob, h.time);
  h.close();
  await h.open();
  assert.equal(h.world.get('giver').thing.soil_mJ, 753);
  await h.at(h.time + 5000);
  h.world.command(bob, 'giver', transfer('feed'));
  await h.at();
  await h.at(h.world.get('giver').thing.current.t1);
  const cost = 753 + moverDraw(h, 'giver') - firstSpend;
  assert.equal(h.world.get('feed').thing.soil_mJ, cost);
  assert.equal(h.world.get('giver').thing.soil_mJ, 0);
  await h.at(h.time + 337500);
  const settled = h.world.setOwner('feed', ann, h.time);
  assert.equal(settled.thing.soil_mJ, cost - Math.floor(cost / 2));
  assert.ok(Math.abs(settled.state.load_m3 - 0.1875) < 1e-12);
  h.close();
  const feed = JSON.parse(JSON.parse(digest(h.dir).things.find((row) => JSON.parse(row).id === 'feed')).json);
  assert.equal(feed.soil_mJ + feed.fed_mJ, cost);
});

test('delivery approaches and unloads only a full matching load that still fits the order', async (t) => {
  let grant, expires = Infinity;
  const h = await harness(t, { withMeter: true, delivery: (_seller, bin, time) => bin.id === 'bin' && time < expires ? grant : null });
  const buyer = h.player('Buyer'), seller = h.player('Seller'), digger = h.design('starter-digger.json'), plant = h.design('regolith-plant.json');
  h.plot(buyer, [0, 0]);
  h.plot(seller, [-200, 0]);
  const loaded = (id, pos) => {
    const made = make(id, seller, digger, { pos, time: h.time });
    made.state.soil = [0, 0.5];
    return made;
  };
  const bin = make('bin', buyer, plant, { kind: 'placement' });
  bin.state.soil = [0, plant.stats.perf.hopper_m3 - 0.75];
  h.add(bin);
  const step = { kind: 'transfer', to: 'bin', seconds: 60 };
  for (const [i, quote] of [null, { ...deliveryOffer, m3: 0.1 }, { ...deliveryOffer, tag: { ...deliveryOffer.tag, soil: 'dust' } }].entries()) {
    grant = quote;
    const id = 'refused-' + i, pos = [-80, i * 4];
    h.add(loaded(id, pos));
    h.world.command(seller, id, step);
    await h.at(h.time + 1000);
    assert.equal(h.status(id), 'stopped/no_receiver');
    assert.deepEqual(h.world.get(id).state.pos, pos);
    assert.equal(h.world.get(id).state.load_m3, 0.5);
  }
  grant = deliveryOffer;
  h.add(loaded('late', [-80, -5]));
  h.world.command(seller, 'late', step);
  await h.until(() => h.world.get('late').state.activity === 'transfer', 180000, 100);
  assert.equal(h.world.get('late').state.activity, 'transfer');
  expires = h.world.get('late').thing.current.t1;
  await h.at(expires);
  assert.equal(h.status('late'), 'stopped/no_receiver');
  assert.equal(h.world.get('late').state.load_m3, 0.5);
  assert.equal(h.world.get('late').thing.pending_mJ, moverDraw(h, 'late'));
  assert.deepEqual(readDeliveries(h.dir), []);
  assert.throws(() => h.world.program(seller, 'late', [{ kind: 'wait', seconds: 30 }]), /no_entry/);
  h.world.command(seller, 'late', { kind: 'go_to', pos: [-80, -5] });
  await h.at(h.time + 180000);
  assert.deepEqual(h.world.get('late').state.pos, [-80, -5]);

  expires = Infinity;
  h.add(loaded('replaced', [-80, 5]), loaded('sold', [-80, 0]), loaded('too-full', [-80, -10]));
  h.world.program(seller, 'replaced', [{ ...step, on: { no_receiver: [{ kind: 'go_to', pos: [-80, 5] }] } }]);
  await h.until(() => h.world.get('replaced').state.activity === 'transfer', 180000, 100);
  const replacement = h.world.get('replaced').thing.current.t1;
  grant = { ...deliveryOffer, tag: { ...deliveryOffer.tag, id: 2 } };
  h.close();
  await h.open();
  await h.at(replacement + 180000);
  assert.equal(h.status('replaced'), 'stopped/done');
  assert.equal(h.world.get('replaced').state.load_m3, 0.5);
  assert.deepEqual(h.world.get('replaced').state.pos, [-80, 5]);
  assert.deepEqual(readDeliveries(h.dir), []);

  grant = deliveryOffer;
  h.world.command(seller, 'sold', step);
  await h.until(() => h.world.get('sold').state.activity === 'transfer', 180000, 100);
  grant = { m3: 0.75, tag: { ...deliveryOffer.tag, m3: 0.75 } };
  await h.at(h.world.get('sold').thing.current.t1);
  h.world.command(seller, 'too-full', step);
  await h.at(h.time + 180000);
  const [row, extra] = readDeliveries(h.dir);
  assert.equal(extra, undefined);
  assert.deepEqual(row, { site: 'jezero', time: row.time, giver_id: 'sold', giver_owner: seller.id,
    bin_id: 'bin', bin_owner: buyer.id, soil: [0, 0.5], cost_mJ: h.world.get('bin').thing.soil_mJ, tag: deliveryOffer.tag });
  assert.ok(row.cost_mJ > 0);
  assert.equal(h.world.get('sold').state.load_m3, 0);
  assert.equal(h.world.get('too-full').state.load_m3, 0.5);
  grant = null;
  h.world.command(seller, 'sold', { kind: 'go_to', pos: [-200, 0] });
  await h.until(() => h.status('sold').startsWith('stopped'), 600000, 1000);
  assert.equal(h.status('sold'), 'stopped/done');
  assert.deepEqual(h.world.get('sold').state.pos, [-200, 0]);
});

test('SIGKILL after the delivery invoice was written replays the load, costs and invoice exactly once', { timeout: 60000 }, async (t) => {
  async function run(kill) {
    const h = await harness(t, { withMeter: true, delivery: () => deliveryOffer });
    const buyer = h.player('Buyer'), seller = h.player('Seller'), digger = h.design('starter-digger.json'), plant = h.design('regolith-plant.json');
    h.plot(buyer, [0, 0]);
    h.plot(seller, [200, 0]);
    const giver = make('giver', seller, digger, { pos: [-80, 0] });
    giver.state.soil = [0, 0.375];
    giver.soil_mJ = 1009;
    h.add(giver, make('bin', buyer, plant, { kind: 'placement' }));
    h.world.command(seller, 'giver', { kind: 'transfer', to: 'bin', seconds: 60 });
    await h.until(() => h.world.get('giver').state.activity === 'transfer', 180000, 100);
    const at = h.world.get('giver').thing.current.t1;
    if (kill) {
      h.close();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
        h.dir, String(h.time), String(at + 41), '--mid-delivery'], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exit = once(child, 'exit');
      try { assert.match(String((await Promise.race([once(child.stdout, 'data'), exit]))[0]), /in delivery transaction/); }
      finally { child.kill('SIGKILL'); await exit; }
      await h.open(at);
      assert.deepEqual(readDeliveries(h.dir), []);
      assert.equal(h.world.get('giver').thing.soil_mJ, 1009);
      assert.equal(h.world.get('bin').state.load_m3, 0);
    }
    await h.at(at + 5000);
    const receipts = readDeliveries(h.dir);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].cost_mJ, 1009 + moverDraw(h, 'giver'));
    assert.equal(h.world.get('bin').thing.soil_mJ, receipts[0].cost_mJ);
    assert.equal(h.world.get('giver').state.load_m3, 0);
    h.close();
    return digest(h.dir);
  }
  sameDigest(await run(false), await run(true), 'delivery crash', ['events', 'things', 'meter', 'deliveries']);
});

test('a refused charge holds just its two participants, survives a kill, and retries once per boot', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  let poison = true, attempts = 0;
  const h = await harness(t, { withMeter: true, onMeter: (_rows, charges) => {
    if (!charges.some(({ thing_id }) => thing_id === 'poisoned')) return;
    attempts++;
    if (poison) throw new Error('refused charge record');
  } });
  const alice = h.player('Alice'), bob = h.player('Bob');
  h.plot(alice, [0, 0]);
  h.plot(bob, [400, 0]);
  const rover = h.design('starter-buggy.json'), bank = h.design('battery-bank.json');
  const charging = (id, owner, pos, source) => make(id, owner, rover, {
    pos, battery_Wh: 20, program: [{ kind: 'charge', source, to_fraction: 0.1 }],
  });
  h.add(make('poisoned-bank', alice, bank, { kind: 'placement', battery_Wh: 1000 }),
    make('healthy-bank', bob, bank, { kind: 'placement', battery_Wh: 1000, pos: [400, 0] }),
    charging('poisoned', alice, [7, 0], 'poisoned-bank'),
    make('walker', bob, rover, { pos: [407, 0], program: [{ kind: 'wait', seconds: 1 }] }));
  await h.until(() => h.world.get('poisoned').state.activity === 'charge', 30000, 100);
  const leg = h.world.get('poisoned').thing.current;
  assert.equal(leg.kind, 'charge');
  const seconds = Math.ceil((leg.t1 - h.time) / 1000) + 1;
  h.world.program(bob, 'walker', [{ kind: 'wait', seconds }, { kind: 'go_to', pos: [425, 0] }]);
  await h.at();
  const due = leg.t1;
  for (let i = 0; i < 3; i++) await assert.rejects(h.at(due), (err) => {
    assert.equal(err.code, 'WORLD_METER_WRITE');
    assert.equal(err.cause.message, 'refused charge record');
    return true;
  });
  await h.at(due + 60000);
  assert.equal(attempts, 4);
  assert.equal(logs.mock.callCount(), 1);
  assert.equal(h.status('poisoned'), 'stopped/books_error');
  assert.equal(h.status('poisoned-bank'), 'stopped/books_error');
  assert.equal(h.status('walker'), 'stopped/done');
  assert.deepEqual(h.world.get('walker').state.pos, [425, 0]);
  assert.equal(h.world.get('poisoned').state.battery_Wh, 20);
  assert.equal(h.world.get('poisoned-bank').state.battery_Wh, 1000);
  assert.equal(h.world.bankEnergy('jezero').get(alice.id), 3600000);
  const healthyRows = readMeter(h.dir);
  assert.ok(healthyRows.length && healthyRows.every(({ thing_id }) => thing_id === 'walker'));
  assert.equal(healthyRows.reduce((sum, row) => sum + row.mJ, 0),
    Math.round(rover.stats.perf.battery_Wh * 3600000) - Math.round(h.world.get('walker').state.battery_Wh * 3600000));
  const audit = () => auditEconomy({ econ: h.store.econ, world: h.world }).filter(({ check }) => check === 'books_error');
  assert.deepEqual(audit().map(({ thing_id }) => thing_id).sort(), ['poisoned', 'poisoned-bank']);
  assert.throws(() => h.world.command(alice, 'poisoned', { kind: 'go_to', pos: [12, 0] }), /books_error/);
  h.close();
  await h.open();
  await h.at();
  assert.equal(attempts, 5);
  assert.equal(audit().length, 2);
  assert.deepEqual(readMeter(h.dir), healthyRows);
  h.close();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
    h.dir, String(h.time), String(h.time + 41), '--mid-meter'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  try { assert.match(String((await Promise.race([once(child.stdout, 'data'), exit]))[0]), /in meter transaction/); }
  finally { child.kill('SIGKILL'); await exit; }
  poison = false;
  await h.open(h.time + 41);
  assert.equal(audit().length, 2);
  assert.deepEqual(readMeter(h.dir), healthyRows);
  await h.at();
  assert.equal(attempts, 6);
  assert.equal(audit().length, 0);
  assert.equal(h.world.get('poisoned').state.battery_Wh, leg.end.battery_Wh);
  const receipts = h.connection.prepare('SELECT count(*) n FROM engine_test_charges WHERE thing_id = ?').get('poisoned');
  assert.equal(receipts.n, 1);
  assert.deepEqual(readMeter(h.dir).filter(({ thing_id }) => thing_id === 'walker'), healthyRows);
});

test('a refused soil invoice keeps its original order and both hoppers across a gift', async (t) => {
  t.mock.method(console, 'error', () => {});
  let poison = true, runtime;
  const h = await harness(t, {
    withMeter: true,
    timers: { next: (skip) => runtime?.timers.next(skip), fire: (...args) => runtime.timers.fire(...args) },
    delivery: (...args) => runtime.delivery(...args),
    ownerChanged: (...args) => runtime.ownerChanged(...args),
    onMeter(rows, charges, deliveries) {
      runtime?.meter(rows, charges, deliveries);
      if (poison && deliveries.length) throw new Error('refused load');
    },
  });
  const attach = () => {
    runtime = makeMarketRuntime(h.store.econ);
    runtime.attach(h.world);
    return makeMarket({ econ: h.store.econ, stage: h.world });
  };
  const market = attach(), site = 'jezero';
  const buyer = h.player('Buyer'), seller = h.player('Seller'), recipient = h.player('Recipient');
  h.plot(buyer, [0, 0]);
  h.plot(seller, [200, 0]);
  h.plot(recipient, [400, 0]);
  const digger = h.design('starter-digger.json');
  const giver = make('giver', seller, digger, { pos: [8, 0] });
  giver.state.soil = [0, 0.375];
  giver.soil_mJ = 1009;
  h.add(giver, make('bin', buyer, h.design('regolith-plant.json'), { kind: 'placement' }),
    make('bank', buyer, h.design('battery-bank.json'), { kind: 'placement', pos: [30, 30] }));
  const expires = h.time + 360000;
  const order = market.write.post(buyer, { kind: 'delivery', bin: 'bin', soil: 'regolith', m3: 0.375, price_J_per_m3: 8, expires });
  const other = market.write.post(buyer, { kind: 'buy', site, design_id: digger.id, price_J: 10, expires: expires + 1000 });
  market.write.take(seller, { id: order.id, thing: giver.id });
  await h.until(() => h.world.get('giver').state.activity === 'transfer', 180000, 100);
  const at = h.world.get('giver').thing.current.t1;
  for (let i = 0; i < 3; i++) await assert.rejects(h.at(at), { code: 'WORLD_METER_WRITE' });
  await h.at(at);
  assert.equal(h.status('giver'), 'stopped/books_error');
  assert.equal(h.status('bin'), 'stopped/books_error');
  assert.equal(h.world.get('giver').state.load_m3, 0.375);
  assert.equal(h.world.get('giver').thing.soil_mJ, 1009);
  assert.equal(h.world.get('bin').state.load_m3, 0);
  assert.deepEqual(readDeliveries(h.dir), []);
  const gifts = makeEconWrites({ econ: h.store.econ, stage: h.world });
  const gift = gifts.give(buyer, { to: recipient.id, thing: 'bin' });
  gifts.accept(recipient, { id: gift.id });
  await h.at(expires + 2000);
  assert.ok(h.store.econ.market.get(order.id));
  assert.equal(h.store.econ.market.get(other.id), undefined);
  assert.equal(h.store.econ.market.held(site, buyer.id), 3);
  const since = h.store.stage.peekSeq() - 1;
  h.close();
  poison = false;
  runtime = undefined;
  await h.open();
  attach();
  await h.at();
  assert.equal(h.world.get('giver').state.load_m3, 0);
  assert.equal(h.world.get('bin').state.load_m3, 0.375);
  assert.equal(h.world.get('bin').thing.owner.id, recipient.id);
  const updates = h.world.changes(site, since).events.flatMap(({ things }) => things).filter(({ id }) => id === 'bin');
  assert.ok(updates.length && updates.every(({ owner }) => owner.id === recipient.id));
  const [receipt, extra] = readDeliveries(h.dir);
  assert.equal(extra, undefined);
  assert.equal(receipt.tag.id, order.id);
  assert.equal(receipt.bin_owner, buyer.id);
  assert.equal(h.store.econ.market.held(site, buyer.id), 0);
  assert.equal([...h.store.econ.ledger()].filter(({ kind }) => kind === 'delivery').length, 1);
  assert.equal(h.world.get('bin').thing.soil_mJ, receipt.cost_mJ);
});

for (const rental of [false, true]) {
  test(`a held bank recovers its charge under the old owners after a ${rental ? 'rental return' : 'gift'}`, async (t) => {
    legacyMarketRules(t);
    t.mock.method(console, 'error', () => {});
    let runtime, poison = true, attempts = 0;
    const h = await harness(t, {
      withMeter: true,
      timers: { next: (...args) => runtime?.timers.next(...args), fire: (...args) => runtime.timers.fire(...args) },
      lessor: (...args) => runtime?.lessor(...args),
      owed: (...args) => runtime?.bankFloor(...args) ?? 0,
      socket: (...args) => runtime?.socket(...args),
      ownerChanged: (...args) => runtime?.ownerChanged(...args),
      onMeter(rows, charges, deliveries, bankMoves) {
        const recorded = runtime?.meter(rows, charges, deliveries, bankMoves);
        if (charges.some(({ thing_id }) => thing_id === 'rover')) {
          attempts++;
          if (poison) throw new Error('refused charge');
        }
        return recorded;
      },
    });
    const options = () => ({ econ: h.store.econ, stage: h.world });
    const attach = () => {
      runtime = makeMarketRuntime(h.store.econ);
      runtime.attach(h.world);
    };
    const reopen = async () => {
      h.close();
      runtime = undefined;
      await h.open();
      attach();
      await h.at();
    };
    attach();
    const site = 'jezero', alice = h.player('Alice'), bob = h.player('Bob'), carol = h.player('Carol');
    h.plot(alice, [0, 0]);
    h.plot(bob, [200, 0]);
    h.plot(carol, [400, 0]);
    const bank = h.design('battery-bank.json'), rover = h.design('starter-buggy.json');
    const origin = 1000;
    h.add(make('source', alice, bank, { kind: 'placement', battery_Wh: origin }),
      make('funds', bob, bank, { kind: 'placement', battery_Wh: 10000, pos: [200, 0] }),
      make('rover', bob, rover, { pos: [8, 0], battery_Wh: 20 }),
      make('walker', carol, rover, { pos: [400, 0] }));
    const auditOpts = () => ({ econ: h.store.econ, world: h.world, time: h.time });
    const since = markEconomy(auditOpts()), audit = () => auditEconomy({ ...auditOpts(), since });
    const market = makeMarket(options()).write;
    let contract;
    if (rental) {
      const offer = market.post(alice, { kind: 'rent', thing: 'source', max_sols: 1, price_J_per_sol: 0, deposit_J: 0 });
      contract = market.take(bob, { id: offer.id, sols: 1 });
    } else market.socket(alice, { bank: 'source', price: 375 });
    h.world.command(bob, 'rover', { kind: 'charge', source: 'source', to_fraction: 0.1 });
    await h.until(() => h.world.get('rover').state.activity === 'charge', 30000, 100);
    const leg = h.world.get('rover').thing.current;
    assert.equal(leg.kind, 'charge');
    const reading = chargeReading(leg, leg.t1);
    for (let i = 0; i < 3; i++) await assert.rejects(h.at(leg.t1), { code: 'WORLD_METER_WRITE' });
    await h.at(leg.t1 + 2000);
    assert.equal(attempts, 4);
    const frozen = () => {
      assert.equal(h.status('source'), 'stopped/books_error');
      assert.equal(h.status('rover'), 'stopped/books_error');
      assert.equal(h.world.get('source').state.battery_Wh, origin);
      assert.equal(h.world.get('rover').state.battery_Wh, 20);
      assert.deepEqual([...h.store.econ.allCharges()], []);
    };
    frozen();
    const prior = rental ? bob : alice, owner = rental ? alice : carol;
    if (rental) market.close(bob, { id: contract.id, action: 'return' });
    else {
      const gifts = makeEconWrites(options());
      const gift = gifts.give(alice, { to: carol.id, thing: 'source' });
      gifts.accept(carol, { id: gift.id });
    }
    assert.equal(h.world.get('source').thing.owner.id, owner.id);
    const ledger = () => [...h.store.econ.ledger()];
    const before = ledger();
    await reopen();
    assert.equal(attempts, 5);
    frozen();
    assert.deepEqual(ledger(), before);
    assert.equal(h.world.get('source').thing.owner.id, owner.id);
    h.world.command(carol, 'walker', { kind: 'go_to', pos: [410, 0] });
    await h.at(h.time + 20000);
    assert.equal(h.status('walker'), 'stopped/done');
    const other = readMeter(h.dir).filter(({ thing_id }) => thing_id === 'walker');

    poison = false;
    await reopen();
    assert.equal(attempts, 6);
    assert.deepEqual(h.world.booksErrors(site), []);
    assert.equal(h.world.get('source').thing.owner.id, owner.id);
    assert.equal(h.world.get('source').thing.reason, null);
    assert.equal(h.world.get('rover').thing.owner.id, bob.id);
    assert.equal(millijoules(h.world.get('source').state.battery_Wh), millijoules(origin) - reading.discharged);
    assert.equal(h.world.get('rover').state.battery_Wh, leg.end.battery_Wh);
    const debits = readMeter(h.dir).filter(({ thing_id, kind }) => thing_id === 'source' && kind === 'discharged');
    assert.deepEqual(debits.map(({ owner_id, mJ }) => [owner_id, mJ]), [[prior.id, reading.discharged]]);
    assert.deepEqual([...h.store.econ.allCharges()].map(({ owner_id, t1, discharged_mJ }) => [owner_id, t1, discharged_mJ]),
      [[bob.id, leg.t1, reading.discharged]]);
    assert.deepEqual(readMeter(h.dir).filter(({ thing_id }) => thing_id === 'walker'), other);
    assert.equal(h.store.econ.title_mJ(site, alice.id), rental ? reading.discharged : Math.round(quotePrice(reading.discharged, 375) * 1000));
    assert.deepEqual(audit(), []);
  });
}

test('charging pays for transfer loss and the charging machines’ idle draw', async (t) => {
  const h = await harness(t, { withMeter: true });
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), bank = h.design('battery-bank.json');
  const cap = sprout.stats.perf.battery_Wh;
  h.plot(ann, [0, 0]);
  h.add(make('bank', ann, bank, { kind: 'placement', pos: [0, 0], battery_Wh: 50000 }),
    make('a', ann, sprout, { pos: [8, 0], battery_Wh: cap * 0.2, program: [{ kind: 'charge', source: 'bank', to_fraction: 0.9 }] }),
    make('b', ann, sprout, { pos: [-8, 0], battery_Wh: cap * 0.5, program: [{ kind: 'charge', source: 'bank', to_fraction: 0.9 }] }));
  const total = () => ['bank', 'a', 'b'].reduce((sum, id) => sum + h.world.get(id).state.battery_Wh, 0);
  const before = total();
  const check = (label) => {
    const rows = [...readMeter(h.dir), ...h.world.energyNow('jezero', h.time)];
    const sum = (kind) => rows.filter((row) => row.kind === kind).reduce((n, row) => n + row.mJ, 0);
    assert.ok(Math.abs((before - total()) * 3600000 - sum('charge_loss') - sum('idle')) <= 2, label);
    assert.equal(sum('charge_in') + sum('charge_loss'), sum('discharged'), label);
    assert.ok(Math.abs(sum('charge_in') / sum('discharged') - ECON.transfer_efficiency) < 1e-6, label);
  };
  await h.at(EPOCH + 25000);
  check('mid-charge');
  h.world.stop(ann, 'a');
  check('after an interruption');
  await h.until(() => h.world.get('b').thing.status === 'stopped', 3600000, 10000);
  assert.equal(h.status('b'), 'stopped/done');
  assert.ok(h.world.get('b').state.battery_Wh <= cap * 0.9);
  assert.ok(cap * 0.9 - h.world.get('b').state.battery_Wh < 2);
  check('at the end');
});

test('SQLite never checkpoints on a commit: a worker does it once the log has grown, and lets go when the store closes', { timeout: 60000 }, async (t) => {
  const { startCheckpointer } = await import('../world-wal.js');
  const { statSync } = await import('node:fs');
  const dir = await temp(t, 'adf-wal-');
  // The store's own connection: no autocheckpoint, and a log cut back each time it is started afresh.
  const store = openStore(dir, 7);
  const file = dir + '/adf.db';
  const probe = new DatabaseSync(file, { readOnly: true });
  assert.equal(probe.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  probe.close();
  store.close();
  // A connection set up the same way, with a checkpointer that acts at 64 KB so the test is quick.
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0; PRAGMA journal_size_limit = 0; CREATE TABLE IF NOT EXISTS filler (id INTEGER PRIMARY KEY, body TEXT)');
  assert.equal(db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint, 0);
  const checkpointer = startCheckpointer(file, { threshold: 64 * 1024, check_ms: 50 });
  const insert = db.prepare('INSERT INTO filler (body) VALUES (?)'), body = 'x'.repeat(2000);
  let grew = 0;
  for (let round = 0; round < 200 && checkpointer.status().runs < 3; round++) {
    db.exec('BEGIN');
    for (let i = 0; i < 20; i++) insert.run(body);
    db.exec('COMMIT');
    grew = Math.max(grew, statSync(file + '-wal').size);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const status = checkpointer.status();
  assert.ok(grew > 64 * 1024, 'the log grew past the threshold with no commit checkpointing it: ' + grew);
  assert.ok(status.runs >= 3 && !status.last.error, 'the worker checkpointed: ' + JSON.stringify(status));
  assert.ok(status.last.checkpointed > 0 && status.last.checkpointed <= status.last.log);
  // The log is started afresh after a full checkpoint instead of growing for ever.
  assert.ok(statSync(file + '-wal').size < grew + 64 * 1024 * 40, 'log size ' + statSync(file + '-wal').size);
  assert.equal(db.prepare('SELECT count(*) AS n FROM filler').get().n % 20, 0);
  // Closing waits for the worker's connection: afterwards the file opens anywhere, at once.
  checkpointer.close();
  db.close();
  const after = new DatabaseSync(file, { readOnly: true, timeout: 0 });
  assert.ok(after.prepare('SELECT count(*) AS n FROM filler').get().n >= 60);
  after.close();
});

test('a Mule transfers once to a nearly full feed bin and tips the rest', async (t) => {
  const h = await harness(t, { feeds: new Map([['jezero', new Map([['bin', 3000]])]]) });
  const owner = h.player('Owner'), mule = h.design('hauler.json'), plant = h.design('regolith-plant.json');
  h.plot(owner, [0, 0]);
  const bin = make('bin', owner, plant, { kind: 'placement' });
  bin.state.soil = [0, plant.stats.perf.hopper_m3 - 0.125];
  const giver = make('giver', owner, mule, { pos: [4, 0] });
  giver.state.soil = [0, 0.75];
  const transfer = { kind: 'transfer', to: bin.id, seconds: 60 };
  h.add(bin, giver, make('empty', owner, mule, { pos: [4, 15], program: forever([transfer]) }));
  const deliveries = [];
  const event = h.store.stage.event.bind(h.store.stage);
  h.store.stage.event = (site, time, view, id) => {
    if (id === giver.id) deliveries.push(...view.things[0].plan.filter((leg) => leg.kind === 'transfer'));
    return event(site, time, view, id);
  };
  h.world.program(owner, giver.id, [transfer, { kind: 'dump', pos: [24, 0], radius_m: 5 }]);
  await h.at(h.time + 1);
  const first = h.world.get(giver.id).thing.current;
  assert.equal(first.kind, 'transfer');
  assert.ok(first.t1 > first.t0);
  assert.ok(first.give.soil[1] > 0 && first.give.soil[1] < 0.75);
  await h.at(first.t1);
  assert.equal(h.world.get(giver.id).state.load_m3, 0.75 - first.give.soil[1]);
  await h.at(h.time + 600000);
  assert.equal(h.status(giver.id), 'stopped/done');
  assert.equal(h.world.get(giver.id).state.load_m3, 0);
  assert.equal(deliveries.length, 1);
  assert.equal(h.status('empty'), 'stopped/idle_loop');
  assert.deepEqual(h.world.get('empty').thing.plan, []);
});

test('an owned feed bin waits for a batch instead of transferring a trickle', async (t) => {
  const h = await harness(t, { withMeter: true, feeds: new Map([['jezero', new Map([['bin', 3000]])]]) });
  const owner = h.player('Owner'), mule = h.design('hauler.json'), plant = h.design('regolith-plant.json');
  h.plot(owner, [0, 0]);
  const bin = make('bin', owner, plant, { kind: 'placement' });
  bin.state.soil = [0, plant.stats.perf.hopper_m3 - 0.001];
  bin.fedTime = h.time;
  const giver = make('giver', owner, mule, { pos: [4, 0] });
  giver.state.soil = [0, 0.75];
  h.add(bin, giver);
  const order = { kind: 'transfer', to: bin.id, seconds: 1 };
  h.world.command(owner, giver.id, order);
  await h.at();
  assert.equal(h.world.get(giver.id).thing.waiting.until, EPOCH + 1000);
  await h.at(EPOCH + 1000);
  assert.equal(h.status(giver.id), 'stopped/no_receiver');
  assert.equal(h.world.get(giver.id).state.load_m3, 0.75);

  h.world.command(owner, giver.id, { ...order, seconds: 60 });
  await h.at();
  const wait = h.world.get(giver.id).thing.waiting;
  assert.equal(wait.reason, 'bin_full');
  assert.equal(wait.room_m3, 0.001);
  assert.ok(Math.abs(wait.until - EPOCH - 20700) <= 1, 'wake when the feed has used 11.5 litres');
  await h.at(wait.until - 1);
  assert.ok(!readMeter(h.dir).some((row) => row.kind === 'transfer'));
  await h.at(wait.until);
  const leg = h.world.get(giver.id).thing.current;
  assert.equal(leg.kind, 'transfer');
  assert.ok(leg.give.soil[1] >= 0.0125 - 1e-9);
  await h.at(leg.t1 + 1000);
  assert.equal(h.status(giver.id), 'stopped/done');
  assert.equal(h.world.get(giver.id).state.load_m3, 0.75 - leg.give.soil[1]);
  assert.equal(readMeter(h.dir).filter((row) => row.kind === 'transfer')[0].ms, leg.t1 - leg.t0);
});

test('a delivery that partially fills an order only pays for the soil that landed', async (t) => {
  let runtime;
  const h = await harness(t, {
    delivery: (...args) => runtime.delivery(...args),
    meter: (...args) => runtime.meter(...args),
  });
  const { econ } = h.store;
  runtime = makeMarketRuntime(econ);
  runtime.attach(h.world);
  const market = makeMarket({ econ, stage: h.world });
  const buyer = h.player('Buyer'), seller = h.player('Seller');
  const sprout = h.design('starter-digger.json'), plant = h.design('regolith-plant.json'), bank = h.design('battery-bank.json');
  h.plot(buyer, [0, 0]);
  h.plot(seller, [-200, 0]);
  const giver = make('giver', seller, sprout, { pos: [-80, 0] });
  giver.state.soil = [0, 0.5];
  h.add(giver, make('bin', buyer, plant, { kind: 'placement' }),
    make('bank', buyer, bank, { kind: 'placement', pos: [30, 30] }));
  const offer = market.write.post(buyer, {
    kind: 'delivery', bin: 'bin', soil: 'regolith', m3: 1.25, price_J_per_m3: 8, expires: h.time + 360000,
  });
  assert.equal(econ.market.held('jezero', buyer.id), 10);
  market.write.take(seller, { id: offer.id, thing: giver.id });
  await h.at(h.time + 150000);
  assert.equal(h.status(giver.id), 'stopped/done');
  assert.equal(h.world.get('bin').state.load_m3, 0.5);
  assert.equal(econ.market.held('jezero', buyer.id), 6);
  const payments = [...econ.ledger()].filter(({ kind }) => kind === 'delivery');
  assert.deepEqual(payments.map(({ J, from_id, to_id }) => [J, from_id, to_id]), [[4, buyer.id, seller.id]]);
  const tape = econ.market.deliveries('jezero', Number.MAX_SAFE_INTEGER, 10);
  assert.deepEqual(tape.map(({ m3, price_J }) => [m3, price_J]), [[0.5, 4]]);
});
