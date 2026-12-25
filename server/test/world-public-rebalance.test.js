// Slice D: Rebalanced Free Public Reactors (Requirement 5).
// Verifies PUBLIC reactors act as a capped survival/bootstrapping trickle
// (6 kW reactor cap, 2 kW per-owner cap, 50% SoC cap, 250 W floor, excluded
// from TRIAL_RATE_SCALE) with zero accounting conservation drift.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ECON, GRID_GUARDRAILS, PUBLIC } from '../../shared/constants.js';
import { marsTime, solStart } from '../../shared/marstime.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { TRIAL_RATE_SCALE } from '../world-rates.js';
import { EPOCH, harness, make } from './world-fixture.js';

const sum = (rows, kind) => rows.reduce((total, row) => total + (row.kind === kind ? row.mJ : 0), 0);
const battery = (h, id) => h.world.get(id).state.battery_Wh;
const leg = (h, id) => h.world.get(id).thing.current;
const taking = (h, id) => {
  const s = leg(h, id);
  return s?.kind === 'charge' ? (s.power.generation_Wh + s.power.storage_Wh) * 3600000 / (s.t1 - s.t0) : 0;
};
const near = (actual, expected, by, label) =>
  assert.ok(Math.abs(actual - expected) <= by, `${label}: ${actual} vs ${expected}`);
const ring = (i, r = 200) => [r * Math.cos(i), r * Math.sin(i)];

test('1. Stranded Day-1 starter rover (5% SoC) and small trickle drone recover to 50% SoC at a PUBLIC reactor and drive away cleanly', async (t) => {
  let h;
  h = await harness(t, { meter: (...args) => h.store.econ.meter(...args) });
  const pub = h.store.ensurePublic();
  const ann = h.player('Ann');
  const bob = h.player('Bob');
  h.plot(ann, [1000, 0]);
  h.plot(bob, [1000, 300]);

  const reactor = h.design('reactor-unit.json');
  const buggy = h.design('starter-buggy.json');
  const full = buggy.stats.perf.battery_Wh;

  // A small low-rate rover between the new 250 W floor and the old 1000 W floor,
  // with a small computer so net charge rate is positive.
  const trickle = h.design('starter-buggy.json', (d) => {
    d.name = 'Trickle Rover';
    for (const part of d.parts) {
      if (part.type === 'battery') part.size = [0.08, 0.08, 0.08];
      if (part.type === 'computer') part.size = [0.1, 0.08, 0.1];
      if (part.type === 'link') part.size = [0.1, 0.1, 0.1];
    }
  });
  assert.ok(trickle.stats.perf.battery_max_W >= PUBLIC.floor_W && trickle.stats.perf.battery_max_W < 1000,
    `trickle charge_W=${trickle.stats.perf.battery_max_W}`);

  const things = [
    make('pub-reactor', pub, reactor, { kind: 'placement' }),
    // Explicit 50% target: charges from 5% -> 50%, advances cleanly, drives away.
    make('rover-explicit', ann, buggy, {
      pos: ring(0),
      battery_Wh: full * 0.05,
      program: [
        { kind: 'charge', source: 'pub-reactor', to_fraction: PUBLIC.max_charge_fraction },
        { kind: 'go_to', pos: [240, 20] },
      ],
    }),
    // Legacy default (100%) target in a multi-step loop: charges 5% -> 50% and advances
    // cleanly to the next step so existing dig/charge loops do not stall on deploy.
    make('rover-legacy', bob, buggy, {
      pos: ring(0.4),
      battery_Wh: full * 0.05,
      program: [
        { kind: 'charge', source: 'pub-reactor' },
        { kind: 'go_to', pos: [220, 120] },
      ],
    }),
    // Small rover (< 1 kW, >= 250 W floor) recovers to 50% SoC and finishes cleanly.
    make('trickle-1', bob, trickle, {
      pos: ring(0.8),
      battery_Wh: trickle.stats.perf.battery_Wh * 0.05,
      program: [{ kind: 'charge', source: 'pub-reactor' }],
    }),
  ];
  h.add(things);

  const levels = (site) => new Map(site === 'jezero' ? things.map(({ id }) => [id, battery(h, id) * 3600]) : []);
  const mark = markEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels });

  // Allow enough time for 5% -> 50% trickle recovery at 2 kW per owner (~6-8 hours) + drive.
  await h.until(
    () => ['rover-explicit', 'rover-legacy', 'trickle-1'].every((id) => h.world.get(id).thing.status === 'stopped'),
    12 * 3600000,
    30000,
  );

  assert.equal(h.status('rover-explicit'), 'stopped/done');
  near(h.world.get('rover-explicit').state.pos[0], 240, 0.05, 'rover-explicit drove away');
  assert.ok(battery(h, 'rover-explicit') > full * 0.45 && battery(h, 'rover-explicit') <= full * 0.50);

  assert.equal(h.status('rover-legacy'), 'stopped/done');
  near(h.world.get('rover-legacy').state.pos[0], 220, 0.05, 'rover-legacy advanced and drove away');
  assert.ok(battery(h, 'rover-legacy') > full * 0.45 && battery(h, 'rover-legacy') <= full * 0.50);

  assert.equal(h.status('trickle-1'), 'stopped/done');
  assert.ok(battery(h, 'trickle-1') <= trickle.stats.perf.battery_Wh * PUBLIC.max_charge_fraction + 1e-6);
  near(battery(h, 'trickle-1'), trickle.stats.perf.battery_Wh * PUBLIC.max_charge_fraction, 2, 'trickle rover reached ~50% SoC');

  const violations = auditEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels, since: mark });
  assert.deepEqual([...violations], []);
  assert.deepEqual(violations.skipped, []);
});

test('2. Machine at >= 50% SoC cannot charge further on a PUBLIC reactor, but CAN charge to 100% on private power or a paid socket', async (t) => {
  let runtime;
  const h = await harness(t, {
    socket: (...args) => runtime?.socket(...args) ?? null,
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime?.meter(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);

  const pub = h.store.ensurePublic();
  const ann = h.player('Ann');
  const bob = h.player('Bob');
  h.plot(ann, [600, 0]);
  h.plot(bob, [900, 0]);

  const reactor = h.design('reactor-unit.json');
  const bank = h.design('battery-bank.json');
  const buggy = h.shipped('starter-buggy.json');
  const full = buggy.stats.perf.battery_Wh;

  const things = [
    make('pub-reactor', pub, reactor, { kind: 'placement', pos: [0, 0] }),
    make('ann-bank', ann, bank, { kind: 'placement', pos: [600, 0], battery_Wh: 200000 }),
    make('bob-bank', bob, bank, { kind: 'placement', pos: [900, 0], battery_Wh: 200000 }),
    make('at-50', ann, buggy, { pos: ring(0), battery_Wh: full * 0.50 }),
    make('at-65', ann, buggy, { pos: ring(0.2), battery_Wh: full * 0.65 }),
    make('for-socket', ann, buggy, { pos: [907, 0], battery_Wh: full * 0.65 }),
  ];
  h.add(things);

  const market = makeMarket({ econ: h.store.econ, world: h.world, stage: h.world });
  market.write.socket(bob, { bank: 'bob-bank', price: 1450 });

  const levels = (site) => new Map(site === 'jezero' ? things.map(({ id }) => [id, battery(h, id) * 3600]) : []);
  const mark = markEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels });

  // Attempt to charge machines already at 50% and 65% SoC at the PUBLIC reactor.
  h.world.command(ann, 'at-50', { kind: 'charge', source: 'pub-reactor' });
  h.world.command(ann, 'at-65', { kind: 'charge', source: 'pub-reactor', to_fraction: 0.9 });
  await h.at(EPOCH + 30000);

  for (const id of ['at-50', 'at-65']) {
    assert.equal(h.status(id), 'stopped/public_charge_cap', id);
    const detail = h.world.get(id).thing.detail;
    assert.equal(detail.source, 'pub-reactor');
    assert.equal(detail.max_charge_fraction, PUBLIC.max_charge_fraction);
  }
  // Zero charge drawn from the PUBLIC reactor.
  const pubDirect = sum(h.world.energyNow('jezero', h.time).filter((r) => r.thing_id === 'pub-reactor'), 'direct')
    + sum([...h.store.econ.meterRows()].filter((r) => r.thing_id === 'pub-reactor'), 'direct');
  assert.equal(pubDirect, 0, 'no energy drawn from PUBLIC reactor when at >= 50% SoC');
  assert.ok(battery(h, 'at-50') <= full * 0.50);
  assert.ok(battery(h, 'at-65') <= full * 0.65);

  // The same >= 50% machines CAN charge all the way to 100% at a private bank or a paid socket.
  h.world.command(ann, 'at-65', { kind: 'charge', source: 'ann-bank', to_fraction: 1 });
  h.world.command(ann, 'for-socket', { kind: 'charge', source: 'bob-bank', to_fraction: 1 });
  await h.until(() => h.status('at-65') === 'stopped/done' && h.status('for-socket') === 'stopped/done', 3600000, 10000);

  near(battery(h, 'at-65'), full, 2, 'private bank charged to 100%');
  near(battery(h, 'for-socket'), full, 2, 'paid socket charged to 100%');

  const socketEntries = [...h.store.econ.ledger()].filter((e) => e.kind === 'socket');
  assert.ok(socketEntries.length > 0 && socketEntries.every((e) => e.from_id === ann.id && e.to_id === bob.id));

  const violations = auditEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels, since: mark });
  assert.deepEqual([...violations], []);
  assert.deepEqual(violations.skipped, []);
});

test('3. Single player with 5 machines is capped at 2 kW, total PUBLIC output across 5 players is capped at 6 kW even at TRIAL_RATE_SCALE=12, while FOUNDER reactor still scales 12x', async (t) => {
  let h;
  h = await harness(t, { rateScale: TRIAL_RATE_SCALE, meter: (...args) => h.store.econ.meter(...args) });
  const pub = h.store.ensurePublic();
  const players = ['Ann', 'Bob', 'Cy', 'Dee', 'Eve'].map((name, i) => {
    const p = h.player(name);
    h.plot(p, [1000, i * 250]);
    return p;
  });
  const [ann, bob, cy, dee, eve] = players;

  const reactor = h.design('reactor-unit.json');
  const smallPubReactor = makeDesign({
    name: 'Small Public Reactor 3kW',
    kind: 'structure',
    parts: [{ type: 'reactor', power_w: 3000, pos: [0, 1, 0] }],
  });
  h.store.transaction(() => h.store.putDesign(pub.id, smallPubReactor, true));

  const buggy = h.shipped('starter-buggy.json');
  const bank = h.design('battery-bank.json');
  const charge = [{ kind: 'charge', source: 'pub-reactor', to_fraction: PUBLIC.max_charge_fraction }];

  // Step 1: Ann parks 5 machines at the PUBLIC reactor (40 kW design -> 6 kW capped, unscaled).
  // Also include a FOUNDER reactor of the exact same reactor-unit.json design + bank, and a 3 kW PUBLIC reactor.
  h.add(
    make('pub-reactor', pub, reactor, { kind: 'placement', pos: [0, 0] }),
    make('small-pub', pub, smallPubReactor, { kind: 'placement', pos: [-600, 0] }),
    make('founder-reactor', h.founder, reactor, { kind: 'placement', pos: [0, -600] }),
    make('founder-bank', h.founder, bank, { kind: 'placement', pos: [30, -600], battery_Wh: 0 }),
    ...Array.from({ length: 5 }, (_, i) =>
      make(`ann-${i}`, ann, buggy, { pos: ring(i * 0.15), battery_Wh: 100, program: charge })),
  );

  await h.at(EPOCH + 30000);

  // Ann's 5 machines split PUBLIC.per_owner_cap_W (2,000 W) -> ~400 W each, total 2,000 W!
  const annWatts = Array.from({ length: 5 }, (_, i) => taking(h, `ann-${i}`));
  for (const w of annWatts) near(w, PUBLIC.per_owner_cap_W / 5, 1, 'each of Ann\'s 5 machines');
  near(annWatts.reduce((a, b) => a + b, 0), PUBLIC.per_owner_cap_W, 2, 'Ann total capped at 2 kW');

  // Step 2: 4 more players arrive (total 5 players at the PUBLIC reactor).
  h.add(
    make('bob-1', bob, buggy, { pos: ring(1.0), battery_Wh: 100, program: charge }),
    make('cy-1', cy, buggy, { pos: ring(1.5), battery_Wh: 100, program: charge }),
    make('dee-1', dee, buggy, { pos: ring(2.0), battery_Wh: 100, program: charge }),
    make('eve-1', eve, buggy, { pos: ring(2.5), battery_Wh: 100, program: charge }),
  );
  await h.until(() => taking(h, 'eve-1') > 0, 400000, 10000);

  const annTotal = Array.from({ length: 5 }, (_, i) => taking(h, `ann-${i}`)).reduce((a, b) => a + b, 0);
  const others = ['bob-1', 'cy-1', 'dee-1', 'eve-1'].map((id) => taking(h, id));
  // 5 owners share PUBLIC.max_output_W (6,000 W) equally -> 1,200 W per owner!
  near(annTotal, PUBLIC.max_output_W / 5, 2, 'Ann share among 5 owners');
  for (const w of others) near(w, PUBLIC.max_output_W / 5, 1, 'each other owner share');
  near(annTotal + others.reduce((a, b) => a + b, 0), PUBLIC.max_output_W, 3, 'total PUBLIC reactor output capped at 6 kW');

  // Verify meter generation under TRIAL_RATE_SCALE=12:
  // - pub-reactor: 6,000 W (capped & NOT scaled 12x)
  // - small-pub (3 kW design): 3,000 W (NOT scaled 12x and clamped to 6 kW!)
  // - founder-reactor (same 40 kW design): 480,000 W (40 kW * 12x!)
  const elapsed = h.time - EPOCH;
  const allRows = [...h.store.econ.meterRows(), ...h.world.energyNow('jezero', h.time)];
  const genOf = (id) => sum(allRows.filter((r) => r.thing_id === id), 'generated');
  near(genOf('pub-reactor'), PUBLIC.max_output_W * elapsed, 2, 'pub-reactor generated at 6 kW (1x)');
  near(genOf('small-pub'), 3000 * elapsed, 2, 'small-pub generated at raw 3 kW (unscaled)');
  near(genOf('founder-reactor'), 40000 * TRIAL_RATE_SCALE * elapsed, 2, 'founder-reactor scaled 12x to 480 kW');

  const violations = [...auditEconomy({ econ: h.store.econ, world: h.world, time: h.time })];
  assert.deepEqual(violations, []);
});

test('4. Multi-machine sharing across a sol boundary at a rebalanced PUBLIC reactor passes auditEconomy with zero drift at 1x and 12x', async (t) => {
  const sol = marsTime(EPOCH).sol + 1;
  const boundary = solStart(sol);

  for (const rateScale of [1, TRIAL_RATE_SCALE]) {
    await t.test(`rateScale=${rateScale}`, async (t) => {
      let h;
      h = await harness(t, { start: boundary - 300000, rateScale, meter: (...args) => h.store.econ.meter(...args) });
      const pub = h.store.ensurePublic();
      const [ann, bob, cy, dee] = ['Ann', 'Bob', 'Cy', 'Dee'].map((name, i) => {
        const p = h.player(name);
        h.plot(p, [1000, i * 250]);
        return p;
      });
      const reactor = h.design('reactor-unit.json');
      const buggy = h.design('starter-buggy.json');
      const small = h.design('starter-buggy.json', (d) => {
        d.name = 'Small Rover';
        d.parts.find((p) => p.type === 'battery').size = [0.1, 0.1, 0.1];
      });
      const full = buggy.stats.perf.battery_Wh;
      const smallFull = small.stats.perf.battery_Wh;

      const things = [
        make('pub-reactor', pub, reactor, { kind: 'placement', time: h.time }),
        make('ann-1', ann, buggy, { pos: ring(0), time: h.time, battery_Wh: full * 0.47, program: [{ kind: 'charge', source: 'pub-reactor' }] }),
        make('ann-2', ann, buggy, { pos: ring(0.2), time: h.time, battery_Wh: full * 0.2, program: [{ kind: 'charge', source: 'pub-reactor', to_fraction: 0.5 }] }),
        make('bob-1', bob, buggy, { pos: ring(0.4), time: h.time, battery_Wh: full * 0.45, program: [{ kind: 'charge', source: 'pub-reactor', to_fraction: 0.5 }] }),
        make('cy-1', cy, small, { pos: ring(0.6), time: h.time, battery_Wh: smallFull * 0.1, program: [{ kind: 'charge', source: 'pub-reactor' }] }),
        make('dee-1', dee, buggy, { pos: ring(0.8), time: h.time, battery_Wh: full * 0.3, program: [{ kind: 'charge', source: 'pub-reactor', to_fraction: 0.45 }] }),
      ];
      h.add(things);

      const levels = (site) => new Map(site === 'jezero' ? things.map(({ id }) => [id, battery(h, id) * 3600]) : []);
      const mark = markEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels });

      // Step across the sol boundary while multiple machines share, hit caps, and leave.
      await h.at(boundary - 60000);
      await h.at(boundary + 60000);
      await h.at(boundary + 3600000);

      assert.equal(h.status('cy-1'), 'stopped/done');
      assert.equal(h.status('bob-1'), 'stopped/done');
      assert.equal(h.status('ann-1'), 'stopped/done');
      assert.ok(battery(h, 'ann-1') <= full * PUBLIC.max_charge_fraction + 1e-6);
      assert.ok(battery(h, 'cy-1') <= smallFull * PUBLIC.max_charge_fraction + 1e-6);

      // Stop remaining charging machines cleanly before final conservation check.
      for (const id of ['ann-2', 'dee-1']) h.world.stop(h.world.get(id).thing.owner, id);

      const violations = auditEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels, since: mark });
      assert.deepEqual([...violations], []);
      assert.deepEqual(violations.skipped, []);

      // Verify exact meter conservation for PUBLIC across both sols.
      const rows = [...h.store.econ.meterRows(), ...h.world.energyNow('jezero', h.time)];
      const pubRows = rows.filter((r) => r.owner_id === pub.id);
      const elapsed = h.time - (boundary - 300000);
      near(sum(pubRows, 'generated'), PUBLIC.max_output_W * elapsed, 2, 'exact 6 kW total generated');
      assert.equal(sum(pubRows, 'generated'), sum(pubRows, 'direct') + sum(pubRows, 'curtailed'));
      assert.equal(sum(pubRows, 'direct'), sum(rows, 'charge_in') + sum(rows, 'charge_loss'));
      near(sum(rows, 'charge_in'), sum(pubRows, 'direct') * ECON.transfer_efficiency, 16, 'exact 90% transfer efficiency');
      assert.ok(rows.every((r) => r.mJ >= 0 && r.ms >= 0));
    });
  }
});

test('5. PUBLIC admission control prevents launch-load jam (16 owners) and enforces 2 kW site-wide across multiple PUBLIC reactors', async (t) => {
  let h;
  h = await harness(t, { meter: (...args) => h.store.econ.meter(...args) });
  const pub = h.store.ensurePublic();
  const reactor = h.design('reactor-unit.json');
  const buggy = h.design('starter-buggy.json');
  const full = buggy.stats.perf.battery_Wh;

  // Part A: 16 concurrent owners on a single 6 kW PUBLIC reactor.
  // Without admission control, 6000 / 16 * 0.9 = 337.5 W < ~395 W starter buggy idle draw -> universal stall.
  // With FIFO admission control, admitted owners each receive >= idle/0.9 + floor_W and excess wait in charger_queue.
  const owners = Array.from({ length: 16 }, (_, i) => {
    const p = h.player(`Player-${i}`);
    h.plot(p, [1500 + Math.floor(i / 4) * 300, (i % 4) * 300]);
    return p;
  });
  h.add([
    make('pub-1', pub, reactor, { kind: 'placement', pos: [0, 0] }),
    ...owners.map((p, i) => make(`rover-${i}`, p, buggy, {
      pos: ring((i / 16) * Math.PI * 2, 180),
      battery_Wh: full * 0.45,
      program: [{ kind: 'charge', source: 'pub-1', to_fraction: 0.5 }],
    })),
  ]);

  await h.at(h.time + 60000);
  const charging = owners.map((_, i) => `rover-${i}`).filter((id) => leg(h, id)?.kind === 'charge');
  const queued = owners.map((_, i) => `rover-${i}`).filter((id) => h.status(id) === 'waiting/charger_queue');
  assert.ok(charging.length >= 6 && charging.length <= 10, `expected bounded admission, got ${charging.length}`);
  assert.ok(queued.length >= 6, `expected excess owners queued as charger_queue, got ${queued.length}`);
  for (const id of charging) {
    assert.ok(taking(h, id) > 600, `admitted ${id} gets net-positive charge rate (${taking(h, id)} W)`);
  }
  const totalDraw = charging.reduce((acc, id) => acc + taking(h, id), 0);
  near(totalDraw, PUBLIC.max_output_W, 5, 'admitted owners saturate 6 kW reactor without jamming');

  // Verify admitted rovers make real progress and finish at 50% SoC, letting queued owners in.
  await h.until(() => charging.every((id) => h.status(id) === 'stopped/done'), 4 * 3600000, 60000);
  for (const id of charging) assert.equal(h.status(id), 'stopped/done');
  assert.ok(queued.some((id) => leg(h, id)?.kind === 'charge' || h.status(id) === 'stopped/done'),
    'queued owners enter once earlier owners finish');

  // Part B: Site-wide 2 kW cap across TWO separate PUBLIC reactors at the same site.
  const multi = h.player('Multi');
  h.plot(multi, [-1500, 0]);
  h.add([
    make('pub-2', pub, reactor, { kind: 'placement', pos: [-800, 0] }),
    make('pub-3', pub, reactor, { kind: 'placement', pos: [-800, 800] }),
    make('multi-a', multi, buggy, { pos: [-780, 0], battery_Wh: full * 0.1, program: [{ kind: 'charge', source: 'pub-2', to_fraction: 0.5 }] }),
    make('multi-b', multi, buggy, { pos: [-780, 800], battery_Wh: full * 0.1, program: [{ kind: 'charge', source: 'pub-3', to_fraction: 0.5 }] }),
  ]);
  await h.at(h.time + 60000);
  const drawA = taking(h, 'multi-a');
  const drawB = taking(h, 'multi-b');
  assert.ok(drawA + drawB <= PUBLIC.per_owner_cap_W + 2,
    `site-wide PUBLIC draw across two reactors (${drawA} + ${drawB} W) must not exceed ${PUBLIC.per_owner_cap_W} W`);
  assert.ok(drawA + drawB >= PUBLIC.per_owner_cap_W - 2,
    `owner still receives full site-wide cap (${drawA} + ${drawB} W)`);

  const violations = [...auditEconomy({ econ: h.store.econ, world: h.world, time: h.time })];
  assert.deepEqual(violations, []);
});

