import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { BUDGET } from '../world-sched.js';
import { flat, forever, harness, make } from './world-fixture.js';

const go = (pos) => ({ kind: 'go_to', pos });
const code = (fn) => { try { fn(); } catch (error) { return error.message; } return null; };

test('planning rights are local, a plot allows 16 programs, and writes share the persistent pool', async (t) => {
  const h = await harness(t);
  const ann = h.player('Ann'), rover = h.design('starter-buggy.json');
  h.add(make('rover', ann, rover), make('other-site', ann, rover, { site: 'korolev' }));
  assert.equal(code(() => h.world.command(ann, 'rover', go([20, 0]))), 'no_plot');
  const plots = h.world.landShips({ time: h.time, landings: Array.from({ length: 2 }, (_, i) => ({
    ship_id: 'ship-' + i, site: 'jezero', owner: ann, rect: [500 + 160 * i, 0, 620 + 160 * i, 120], things: [],
  })) });
  assert.equal(plots.landed.length, 2);
  assert.equal(code(() => h.world.command(ann, 'other-site', go([20, 0]))), 'no_plot');
  // Take one plot away. The per-site cap now stops at sixteen.
  const bob = h.player('Bob');
  h.world.setParcelOwner('plot-ship-1', bob, h.time);
  h.add(Array.from({ length: 16 }, (_, i) => make('p' + i, ann, rover)));
  for (let i = 0; i < 16; i++) h.world.program(ann, 'p' + i, [{ kind: 'wait', seconds: 3600 }]);
  assert.equal(code(() => h.world.command(ann, 'rover', go([20, 0]))), 'program_limit');
  h.world.stop(ann, 'p0');
  h.world.command(ann, 'rover', go([20, 0]));
  for (let i = 18; i < BUDGET.owner_burst_s + 1; i++) h.world.program(ann, 'rover', [go([25, 0])]);
  assert.equal(code(() => h.world.program(ann, 'rover', [go([25, 0])])), 'throttled');
  h.close();
  await h.open();
  assert.equal(code(() => h.world.stop(ann, 'rover')), 'throttled');
  h.time += 2000;
  assert.equal(code(() => h.world.stop(ann, 'rover')), null);
});

test('200 owners at the program cap flood commands and ask for hopeless routes on the real clock', { timeout: 60000 }, async (t) => {
  const provider = { ...flat, version: 'walls', iceAt: (x) => {
    const m = ((x % 180) + 180) % 180;
    return m > 50 && m < 58;
  } };
  provider.materialAt = (x) => provider.iceAt(x) ? 'ice' : 'regolith';
  const turns = [];
  const h = await harness(t, { provider, auto: true, onTurn: (_wall, _n, cpu) => turns.push(cpu) });
  const rover = h.design('hauler.json'), owners = [], plots = [], fleet = [];
  for (let i = 0; i < 201; i++) {
    const p = h.player('owner-' + i), x = 180 * (i % 20), z = 180 * Math.floor(i / 20);
    owners.push(p);
    plots.push({ ship_id: 'ship-' + i, site: 'jezero', owner: p, rect: [x, z + 10000, x + 120, z + 10120], things: [] });
    for (let j = 0; j < 16; j++) fleet.push(make('m-' + i + '-' + j, p, rover, { pos: [x + 15, z + j * 5 + 5] }));
  }
  h.world.landShips({ time: h.world.time(), landings: plots });
  for (let i = 0; i < fleet.length; i += 256) h.world.add(fleet.slice(i, i + 256));
  const late = [];
  let noPath = 0;
  const event = h.store.stage.event.bind(h.store.stage);
  h.store.stage.event = (site, time, view, id) => {
    const row = view.things[0], first = row?.plan?.[0];
    if (id?.startsWith('m-200-') && first) late.push(first.reason === 'planning' ? first.t1 - first.t0 : 0);
    if (row?.reason === 'no_path') noPath++;
    return event(site, time, view, id);
  };
  let refused = 0, accepted = 0;
  for (let i = 0; i < 200; i++) {
    const x = 180 * (i % 20);
    for (let j = 0; j < 16; j++) {
      const id = 'm-' + i + '-' + j, z = 180 * Math.floor(i / 20) + j * 5 + 5;
      h.world.command(owners[i], id, go([x + 80, z]));
    }
    if (i % 25 === 0) {
      for (let j = 0; j < 200; j++) {
        const reason = code(() => h.world.command(owners[i], 'm-' + i + '-0', go([x + 80, 180 * Math.floor(i / 20) + 5])));
        if (reason === 'throttled') refused++;
        else { assert.equal(reason, null); accepted++; }
      }
    }
  }
  await delay(200);
  const honest = owners.at(-1);
  for (let j = 0; j < 5; j++) h.world.command(honest, 'm-200-' + j, go([40, 1805 + j * 5]));
  // Bounded by the scheduler's own turns: a busy host takes longer over the same number. (About 350 are enough.)
  const from = turns.length;
  while ((late.length < 5 || noPath < 100) && turns.length - from < 1500) await delay(50);
  const cpu = turns.toSorted((a, b) => a - b), p99 = cpu[Math.floor(0.99 * cpu.length)], max = cpu.at(-1);
  const median = (cpu[Math.floor((cpu.length - 1) / 2)] + cpu[Math.floor(cpu.length / 2)]) / 2;
  t.diagnostic(`200 × 16 machines, 1,600 flood attempts: ${refused} throttled, ${accepted} accepted, ${noPath} no-path results. ${cpu.length} turns, median ${median.toFixed(2)} ms CPU, p99 ${p99?.toFixed(2)} ms CPU, max ${max?.toFixed(2)} ms CPU. Honest max delay ${Math.max(...late)} ms.`);
  assert.ok(refused >= 1000);
  assert.ok(noPath >= 100, 'the scheduler really ran hopeless routes');
  assert.ok(late.length >= 5 && Math.max(...late) < 4000, 'honest delay ' + Math.max(...late));
  assert.ok(p99 < 20, '99% of turns stay inside 20 ms CPU, got ' + p99);
});

test('unrelated plot changes cannot keep a sliced forecast from finishing', async (t) => {
  const h = await harness(t, { budget: { ...BUDGET, turn_ms: 0 } });
  const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json');
  h.plot(ann, [0, 0]);
  const unrelated = h.plot(bob, [400, 0]);
  h.add(make('shuttle', ann, rover, { program: forever([go([1, 0]), go([0, 0])]) }));
  for (let turn = 0; turn < 256 && h.world.runTurn(); turn++) {
    h.world.land.open(bob, unrelated.id, turn % 2 === 0);
  }
  assert.ok(h.world.get('shuttle').thing.plan.length, 'the forecast committed while the distant plot kept changing');
});
