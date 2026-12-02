// Planning budgets and fairness: what one owner can cost another, and what an honest owner is never charged.
import assert from 'node:assert/strict';
import test from 'node:test';
import { BUDGET } from '../world-sched.js';
import { EPOCH, flat, forever, harness, make } from './world-fixture.js';

const shuttle = (x, z, d = 15) => forever([{ kind: 'go_to', pos: [x + d, z] }, { kind: 'go_to', pos: [x, z] }]);
const planned = (h, owner) => h.store.stage.planning(owner.id, Math.floor(h.time / 60000));

test('a batch of handled refusals saves its branch and continues after giving up time', async (t) => {
  const h = await harness(t);
  const ann = h.player('Ann'), bob = h.player('Bob'), pup = h.design('starter-buggy.json');
  h.plot(ann, [0, 0]);
  h.plot(bob, [200, 0]);
  for (const [id, pos, fallback] of [
    ['with-waits', [0, 0], { kind: 'wait', seconds: 1 }],
    ['without-waits', [0, 20], { kind: 'go_to', pos: [0, 20] }],
  ]) {
    const refused = { kind: 'go_to', pos: [200, 0], on: { no_entry: [fallback] } };
    const program = [...Array(20).fill(refused), { kind: 'go_to', pos: [8, pos[1]] }];
    h.add(make(id, ann, pup, { pos, program }));
  }
  await h.at();
  assert.equal(h.world.get('with-waits').state.activity, 'wait');
  assert.equal(h.status('without-waits'), 'waiting/planning');
  assert.ok(h.world.get('without-waits').thing.waiting.until > h.time);
  assert.ok(planned(h, ann).work >= 32);
  await h.at(EPOCH + 120000);
  for (const [id, pos] of [['with-waits', [8, 0]], ['without-waits', [8, 20]]]) {
    assert.equal(h.status(id), 'stopped/done');
    assert.deepEqual(h.world.get(id).state.pos, pos);
  }
});

test('an unreachable target is refused from the map at once, and the rest of the fleet keeps its pace', async (t) => {
  // Nothing drives past x = 8.
  const h = await harness(t, { provider: { ...flat, materialAt: (x) => x < 8 ? 'regolith' : 'ice', version: 'confined' } });
  const ann = h.player('ann'), mule = h.design('hauler.json');
  h.plot(ann, [-500, -500]);
  h.add(make('lost', ann, mule, { pos: [0, 0], program: [{ kind: 'go_to', pos: [20, 0] }] }),
    Array.from({ length: 9 }, (_, i) => make('work' + i, ann, mule, { pos: [-100, 20 * i], program: shuttle(-160, 20 * i, 60) })));
  await h.at(EPOCH + 2000);
  assert.equal(h.status('lost'), 'stopped/no_path', 'within two seconds');
  assert.ok(planned(h, ann).work < 10 * 40, 'for a handful of work units: ' + planned(h, ann).work);
  let moved = 0, throttled = 0;
  const last = new Map();
  for (let at = 5000; at <= 1800000; at += 5000) {
    await h.at(EPOCH + at);
    for (let i = 0; i < 9; i++) {
      const g = h.world.get('work' + i), before = last.get(i) ?? g.state.pos;
      moved += Math.hypot(g.state.pos[0] - before[0], g.state.pos[1] - before[1]);
      last.set(i, g.state.pos);
      throttled += g.thing.reason === 'throttled';
    }
  }
  assert.equal(throttled, 0);
  assert.ok(moved > 0.9 * 9 * 1800 * 1.27, 'the fleet travelled ' + moved.toFixed(0) + ' m');
});

test('a search that fails the hard way costs its own machine, not the owner’s fleet', async (t) => {
  // A steep bank rings the target. The map cannot see slopes, so every attempt is a full search.
  const provider = { ...flat, version: 'ring', heightAt: (x, z) => {
    const r = Math.hypot(x - 100, z);
    return r < 10 ? 8 : r < 14 ? 8 * (14 - r) / 4 : 0;
  } };
  const h = await harness(t, { provider });
  const ann = h.player('ann'), mule = h.design('hauler.json');
  h.plot(ann, [-500, -500]);
  h.add(make('lost', ann, mule, { pos: [60, 0] }), make('work', ann, mule, { pos: [-100, 0], program: shuttle(-100, 0) }));
  let throttledLost = 0, throttledWork = 0, attempts = 0;
  const units = [];
  for (let round = 0; round < 6; round++) {
    const before = planned(h, ann).work;
    h.world.command(ann, 'lost', { kind: 'go_to', pos: [100, 0] });
    attempts++;
    for (let i = 0; i < 120 && h.world.get('lost').thing.status !== 'stopped'; i++) {
      await h.at(h.time + 1000);
      throttledLost += h.world.get('lost').thing.reason === 'throttled';
      throttledWork += h.world.get('work').thing.reason === 'throttled';
    }
    assert.equal(h.status('lost'), 'stopped/no_path', 'every search ends with an answer');
    units.push(planned(h, ann).work - before);
  }
  assert.ok(Math.max(...units) > 300, 'the search is a real one: ' + units);
  assert.ok(throttledLost > 0, 'the machine that keeps asking is made to wait');
  assert.equal(throttledWork, 0, 'its owner’s other machine is not');
  // In the long run one machine can spend at most its share of a one-ship pool.
  const rate = units.reduce((a, b) => a + b, 0) / ((h.time - EPOCH) / 1000);
  assert.ok(rate <= BUDGET.owner_rate * BUDGET.machine_share * 1.5 + BUDGET.machine_burst_s * BUDGET.owner_rate * BUDGET.machine_share / ((h.time - EPOCH) / 1000),
    attempts + ' searches at ' + rate.toFixed(1) + ' units/s');
});

test('fifty diggers of one player on their own ground are never throttled', { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), bank = h.design('battery-bank.json');
  h.plot(ann, [0, 0], 160);
  const things = [make('bank', ann, bank, { kind: 'placement', pos: [0, 74] })];
  for (let i = 0; i < 50; i++) {
    const x = -74 + 18 * (i % 8), z = -70 + 20 * Math.floor(i / 8);
    things.push(make('d' + i, ann, sprout, { pos: [x - 3, z], battery_Wh: sprout.stats.perf.battery_Wh * (0.4 + 0.012 * i), program: forever([
      { kind: 'if', condition: { kind: 'battery_below', fraction: 0.3 }, then: [{ kind: 'charge', source: 'bank', to_fraction: 0.9 }] },
      { kind: 'dig', from: [x, z - 2], to: [x + 5, z + 2], depth_m: 0.3, on_full: 'next' }, { kind: 'dump', pos: [x + 9, z + 6], radius_m: 3 }]) }));
  }
  h.add(things);
  const seen = new Map(), load = new Map();
  let dug = 0;
  for (let at = 5000; at <= 1800000; at += 5000) {
    await h.at(EPOCH + at);
    for (let i = 0; i < 50; i++) {
      const g = h.world.get('d' + i), key = g.thing.status === 'running' ? 'working' : g.thing.status + '/' + g.thing.reason;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      const before = load.get(i) ?? 0;
      if (g.state.load_m3 > before) dug += g.state.load_m3 - before;
      load.set(i, g.state.load_m3);
    }
  }
  t.diagnostic(`50 diggers of one player, 30 min: ${dug.toFixed(1)} m³; ${JSON.stringify(Object.fromEntries(seen))}; ${h.store.stage.planning(ann.id, Math.floor(h.time / 60000) - 1).work} units in the last minute of a pool of ${BUDGET.owner_rate * 60}`);
  assert.equal(seen.get('waiting/throttled') ?? 0, 0);
  assert.ok((seen.get('working') ?? 0) > 0.9 * 50 * 360, 'working nine tenths of the time');
  assert.ok(dug > 50 * 1.5, 'dug ' + dug);
});

test('an owner who overdraws the pool waits alone, and a second ship doubles the pool', { timeout: 120000 }, async (t) => {
  const nudge = (x, z) => forever([{ kind: 'go_to', pos: [x + 0.1, z] }, { kind: 'go_to', pos: [x, z] }]);
  const run = async (plots) => {
    const h = await harness(t);
    const hog = h.player('hog'), ann = h.player('ann'), mule = h.design('hauler.json');
    h.plot(ann, [0, -500]);
    for (let i = 0; i < plots; i++) h.plot(hog, [-500 - 200 * i, 0]);
    h.add(Array.from({ length: 120 }, (_, i) => make('n' + i, hog, mule, { pos: [10 * (i % 12), 100 + 10 * Math.floor(i / 12)], program: nudge(10 * (i % 12), 100 + 10 * Math.floor(i / 12)) })),
      Array.from({ length: 5 }, (_, i) => make('a' + i, ann, mule, { pos: [0, -20 * i], program: shuttle(0, -20 * i) })));
    let hogThrottled = 0, annThrottled = 0, hogUnits = 0;
    for (let at = 5000; at <= 600000; at += 5000) {
      await h.at(EPOCH + at);
      for (let i = 0; i < 120; i++) {
        const g = h.world.get('n' + i);
        hogThrottled += g.thing.reason === 'throttled' && g.thing.waiting?.until > h.time + 1000;
      }
      for (let i = 0; i < 5; i++) annThrottled += h.world.get('a' + i).thing.reason === 'throttled';
      if (at % 60000 === 55000) hogUnits += planned(h, hog).work;
    }
    return { hogThrottled, annThrottled, rate: hogUnits / 600 };
  };
  const one = await run(1), two = await run(2);
  t.diagnostic(`a fleet asking for more than its pool: ${one.rate.toFixed(0)} units/s with one ship, ${two.rate.toFixed(0)} with two (pool ${BUDGET.owner_rate} a ship)`);
  assert.ok(one.hogThrottled > 0, 'the heavy owner is throttled');
  assert.equal(one.annThrottled + two.annThrottled, 0, 'nobody else is');
  assert.ok(one.rate <= BUDGET.owner_rate * 1.25 + BUDGET.owner_rate * BUDGET.owner_burst_s / 600, 'held to the pool: ' + one.rate);
  assert.ok(two.rate > 1.5 * one.rate, 'two ships plan more: ' + two.rate + ' against ' + one.rate);
});
