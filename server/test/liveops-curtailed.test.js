// Korolev meter_negative: banks splitting reactor output with ISRU diversions, settled at
// random sub-intervals, once wrote negative `curtailed` rows (interval rounding). Seeded random
// runs that reproduced it on the old world-power.js must leave no negative stored row and clean
// books. (A read mid-sol may still show a span's -1 mJ that the rest of the sol nets out: the live
// audit sums those exactly, so they are not clamped.)
import assert from 'node:assert/strict';
import test from 'node:test';
import { marsTime, solStart } from '../../shared/marstime.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

for (const seed of [1, 3, 5]) {
test(`curtailed stays non-negative and books clean: seeded run ${seed}`, async (t) => {
  let s = seed * 9301 + 49297;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const start = EPOCH + Math.floor(rnd() * 80_000_000);
  const h = await harness(t, { start });
  const dir = h.dir;
  const bank = h.design('battery-bank.json');
  const co2 = h.design('isru-co2-capture.json');
  const reactor = makeDesign({ format: 'adf/0', name: 'R', kind: 'structure', parts: [{ type: 'reactor', power_w: 3481, pos: [0, 1, 0] }] });
  const alice = h.player('ALICE');
  h.store.transaction(() => h.store.putDesign(alice.id, reactor, true));
  h.close();
  const clock = { now: start };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
    mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(),
    meter: runtime.meter, owed: runtime.bankFloor, timers: runtime.timers, socket: runtime.socket, lessor: runtime.lessor,
    delivery: runtime.delivery, energyDelivery: runtime.energyDelivery, ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  const books = makeBooks(store.econ, world);
  t.after(() => { world.close(); store.close(); });
  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 300 });
  const cap = bank.stats.perf.battery_Wh;
  const nb = 2 + Math.floor(rnd() * 3), nr = 1 + Math.floor(rnd() * 2), nc = 1 + Math.floor(rnd() * 3);
  const things = [];
  for (let i = 0; i < nr; i++) things.push(make(`rx-${i}`, alice, reactor, { kind: 'placement', pos: [-90 + 30 * i, 60], time: clock.now, site: 'korolev', battery_Wh: 0 }));
  for (let i = 0; i < nb; i++) things.push(make(`bank-${i}`, alice, bank, { kind: 'placement', pos: [-60 + 25 * i, 0], time: clock.now, site: 'korolev', battery_Wh: cap * rnd() }));
  for (let i = 0; i < nc; i++) things.push(make(`co2-${i}`, alice, co2, { kind: 'placement', pos: [-60 + 30 * i, -50], time: clock.now, site: 'korolev', battery_Wh: 0 }));
  world.add(things, clock.now);
  for (let i = 0; i < nc; i++) world.program(alice, `co2-${i}`, Array.from({ length: 40 }, () => ({ kind: 'refine', recipe: 'co2_capture', target_kg: 0.5 + rnd() * 2 })));
  const run = async () => { while (world.runTurn()) await new Promise((r) => setImmediate(r)); };
  await run();
  for (let i = 0; i < 400; i++) {
    clock.now += 1 + Math.floor(rnd() * 20_000);
    await run();
    if (rnd() < 0.5) world.energyNow('korolev');
  }
  clock.now = solStart(marsTime(clock.now).sol + 1) + 1000;
  await run();
  const rows = [...store.econ.meterRows('korolev')].filter((r) => r.kind === 'curtailed' && r.mJ < 0);
  const check = books.check();
  assert.deepEqual(rows, [], 'no negative curtailed row is stored');
  assert.ok([...store.econ.meterRows('korolev')].some((r) => r.kind === 'curtailed' && r.mJ > 0), 'the run did curtail');
  assert.deepEqual(check.violations, []);
});
}
