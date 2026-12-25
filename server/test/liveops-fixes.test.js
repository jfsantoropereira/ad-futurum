import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeDesign } from '../../shared/design.js';
import { marsTime, solStart } from '../../shared/marstime.js';
import { reactorThermalWarning, siteAmbientAt } from '../../shared/sim/thermal.js';
import { validateIncomingDesign, validateIncomingDesignAsync } from '../design-input.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { makeWorldThermal } from '../world-thermal.js';
import { makeWorld } from '../world.js';
import { buildAdf1 } from './fixture.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function findSiteNightMs(siteId, startMs) {
  for (let h = 0; h < 25; h++) {
    const t = startMs + h * 3600_000;
    const amb = siteAmbientAt(siteId, t);
    if (amb.solar_irradiance_W_m2 === 0 && amb.temp_amb_K < 175) return t;
  }
  return startMs;
}

function makeReactorDesign(name, power_w, extraParts = []) {
  return {
    format: 'adf/0',
    name,
    kind: 'structure',
    parts: [
      { type: 'reactor', power_w, pos: [0, 1, 0] },
      ...extraParts,
    ],
  };
}

function makeAdf1ReactorDesign(name, material = 'aluminum') {
  return {
    format: 'adf/1',
    name,
    kind: 'structure',
    links: [
      {
        id: 'base',
        root: true,
        solids: [
          {
            material,
            cad: {
              op: 'box',
              size: [0.6, 0.2, 0.6],
              pos: [0, 0.1, 0],
            },
          },
        ],
      },
    ],
    joints: [],
    components: [
      { type: 'reactor', link: 'base', power_w: 3481, pos: [0, 0.8, 0] },
    ],
  };
}

async function advanceWorld(world) {
  while (world.runTurn()) await new Promise((resolve) => setImmediate(resolve));
}

test('Task 1: Korolev multi-bank reactor diversions keep curtailed non-negative and books clean', async (t) => {
  const nightMs = findSiteNightMs('korolev', EPOCH);
  const h = await harness(t, { start: nightMs });
  const dir = h.dir;
  const bankDesign = h.design('battery-bank.json');
  const co2Design = h.design('isru-co2-capture.json');
  const reactorDesign = makeDesign(makeReactorDesign('Korolev 3481W', 3481));
  const alice = h.player('ALICE');
  h.store.transaction(() => h.store.putDesign(alice.id, reactorDesign, true));
  h.close();

  const clock = { now: nightMs };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
    mode: 'open',
    auto: false,
    now: () => clock.now,
    devPlacement: true,
    areas: new Map(),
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
  const books = makeBooks(store.econ, world);
  t.after(() => {
    world.close();
    store.close();
  });

  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 300 });
  const capWh = bankDesign.stats.perf.battery_Wh;
  world.add([
    make('rx-1', alice, reactorDesign, { kind: 'placement', pos: [-90, 0], time: clock.now, site: 'korolev', battery_Wh: 0 }),
    make('rx-2', alice, reactorDesign, { kind: 'placement', pos: [90, 0], time: clock.now, site: 'korolev', battery_Wh: 0 }),
    // Three unequal banks: buildGeneration taps full/curtailed bank-b before charging bank-a/bank-c
    // while bankShare splits in owner.bankIds order.
    make('bank-a', alice, bankDesign, { kind: 'placement', pos: [0, -20], time: clock.now, site: 'korolev', battery_Wh: capWh * 0.4 }),
    make('bank-b', alice, bankDesign, { kind: 'placement', pos: [0, 0], time: clock.now, site: 'korolev', battery_Wh: capWh }),
    make('bank-c', alice, bankDesign, { kind: 'placement', pos: [0, 20], time: clock.now, site: 'korolev', battery_Wh: capWh * 0.2 }),
    make('co2-1', alice, co2Design, { kind: 'placement', pos: [0, 45], time: clock.now, site: 'korolev', battery_Wh: 0 }),
    make('co2-2', alice, co2Design, { kind: 'placement', pos: [0, -45], time: clock.now, site: 'korolev', battery_Wh: 0 }),
  ], clock.now);

  // Run repeated short refine batches so direct diversions across the 3 banks settle across many sub-intervals.
  world.program(alice, 'co2-1', Array.from({ length: 25 }, () => ({ kind: 'refine', recipe: 'co2_capture', target_kg: 1.5 })));
  world.program(alice, 'co2-2', Array.from({ length: 25 }, () => ({ kind: 'refine', recipe: 'co2_capture', target_kg: 1.5 })));

  await advanceWorld(world);
  for (let i = 0; i < 120; i++) {
    clock.now += 10_000;
    await advanceWorld(world);
    world.energyNow('korolev');
  }
  // Cross the next sol boundary so all generators and banks flush their full sol rows.
  const nextSol = solStart(marsTime(clock.now).sol + 1);
  clock.now = nextSol + 1_000;
  await advanceWorld(world);

  const rows = [...store.econ.meterRows('korolev')];
  const curtailedRows = rows.filter((row) => row.kind === 'curtailed');
  for (const row of curtailedRows) {
    assert.ok(row.mJ >= 0, `curtailed meter row went negative: ${JSON.stringify(row)}`);
  }

  // Exact generation conservation on the completed sol: generated === stored + store_loss + curtailed + direct.
  const settledSol = marsTime(nightMs).sol;
  const solRows = rows.filter((r) => r.sol === settledSol);
  const sumKind = (kind) => solRows.reduce((s, r) => s + (r.kind === kind ? r.mJ : 0), 0);
  const generated = sumKind('generated');
  const direct = sumKind('direct');
  const accounted = sumKind('stored') + sumKind('store_loss') + sumKind('curtailed') + direct;
  assert.ok(generated > 0, 'reactors generated power');
  assert.ok(direct > 0, 'refiners diverted live reactor generation across the banks');
  assert.ok(Math.abs(generated - accounted) <= 1, `generation conservation drift: generated=${generated}, accounted=${accounted}`);

  const audit = books.check();
  assert.deepEqual(audit.violations, [], JSON.stringify(audit.violations));
  assert.equal(audit.sites.korolev.verdict, 'clean');
});

test('Task 2: cold Korolev night excludes roster bank placements safely while machines heat cleanly', async (t) => {
  const nightMs = findSiteNightMs('korolev', EPOCH);
  const h = await harness(t, { start: nightMs });
  const dir = h.dir;
  const buggyDesign = h.shipped('starter-buggy.json');
  const bankDesign = h.design('battery-bank.json');
  const alice = h.player('ALICE');
  h.close();

  const clock = { now: nightMs };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
    mode: 'open',
    auto: false,
    now: () => clock.now,
    devPlacement: true,
    areas: new Map(),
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
  const books = makeBooks(store.econ, world);
  t.after(() => {
    world.close();
    store.close();
  });

  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 300 });
  world.add([
    make('roster-bank', alice, bankDesign, { kind: 'placement', pos: [-30, 0], time: clock.now, site: 'korolev' }),
    make('cold-machine', alice, buggyDesign, { pos: [30, 0], time: clock.now, site: 'korolev', battery_Wh: 1500 }),
  ], clock.now);

  const bankBefore = world.bankEnergy('korolev', clock.now).get(alice.id);
  const thermal = makeWorldThermal(world, { store, now: () => clock.now });
  thermal.tick(clock.now);
  for (let i = 0; i < 12; i++) {
    clock.now += 300_000;
    thermal.tickSite('korolev', clock.now);
  }

  // Roster bank placement is excluded from heater settlement so bank floor / escrow books stay clean.
  const bankThermal = thermal.machineThermal('roster-bank', clock.now).thermal;
  assert.equal(bankThermal.heater_W, 0);
  assert.equal(bankThermal.cum_settled_mJ, 0);
  assert.equal(world.bankEnergy('korolev', clock.now).get(alice.id), bankBefore);

  // Machine draws and settles survival heater energy cleanly.
  const machineThermal = thermal.machineThermal('cold-machine', clock.now).thermal;
  assert.ok(machineThermal.cum_settled_mJ > 0, 'cold machine drew and settled survival heat');

  const audit = books.check();
  assert.deepEqual(audit.violations, [], JSON.stringify(audit.violations));
  assert.equal(audit.sites.korolev.verdict, 'clean');
});

test('Task 3a: design_validate emits non-blocking earth_only_parts warning only when Earth-only parts are present', async () => {
  const cleanMarsDesign = {
    format: 'adf/0',
    name: 'Mars Steel Truss',
    kind: 'structure',
    parts: [{ type: 'box', material: 'steel', size: [2, 0.2, 0.2], pos: [0, 0.1, 0] }],
  };
  const cleanRes = validateIncomingDesign(cleanMarsDesign);
  assert.equal(cleanRes.stats.ok, true);
  assert.deepEqual(cleanRes.stats.warnings, []);

  const earthAdf0 = {
    format: 'adf/0',
    name: 'Earth Electronics Box',
    kind: 'structure',
    parts: [
      { type: 'box', material: 'steel', size: [1, 0.2, 1], pos: [0, 0.1, 0] },
      { type: 'battery', chem: 'lfp', size: [0.3, 0.2, 0.3], pos: [0, 0.3, 0] },
      { type: 'box', material: 'electronics', size: [0.2, 0.2, 0.2], pos: [0.3, 0.3, 0] },
    ],
  };
  const earthRes = validateIncomingDesign(earthAdf0);
  assert.equal(earthRes.stats.ok, true);
  assert.ok(
    earthRes.stats.warnings.some((w) => w.includes('earth_only_parts') && w.includes('battery') && w.includes('electronics')),
    `expected earth_only_parts warning, got: ${JSON.stringify(earthRes.stats.warnings)}`,
  );

  // Async path (adf/1) also includes the warning without blocking validation.
  const adf1Earth = makeAdf1ReactorDesign('ADF1 Earth Reactor', 'steel');
  await buildAdf1(adf1Earth);
  const adf1Res = await validateIncomingDesignAsync(adf1Earth);
  assert.equal(adf1Res.stats.ok, true, JSON.stringify(adf1Res.stats.errors));
  assert.ok(
    adf1Res.stats.warnings.some((w) => w.includes('earth_only_parts') && w.includes('reactor')),
    `expected adf/1 earth_only_parts warning, got: ${JSON.stringify(adf1Res.stats.warnings)}`,
  );

  // Direct computeDesign() contract on Season 0 stock designs remains untouched.
  const bankJson = JSON.parse(fs.readFileSync(path.join(root, 'content/season0/battery-bank.json'), 'utf8'));
  assert.deepEqual(computeDesign(bankJson).warnings, []);
});

test('Task 3b: design_validate emits non-blocking reactor thermal throttling warning when radiator rejection at throttle threshold < rated waste heat', async () => {
  // Pure 3481 W reactor: t_throttle_K = 520 K, net rejection ~16.5 kW > 10.44 kW rated waste heat -> no throttle warning.
  const cleanReactor = makeReactorDesign('Clean 3481W Reactor', 3481);
  const cleanRes = validateIncomingDesign(cleanReactor);
  assert.equal(cleanRes.stats.ok, true);
  assert.equal(reactorThermalWarning(cleanReactor, cleanRes.stats), null);
  assert.ok(
    !cleanRes.stats.warnings.some((w) => w.includes('thermal throttling')),
    `clean reactor should not warn about thermal throttling: ${JSON.stringify(cleanRes.stats.warnings)}`,
  );

  // Season 0 40 kW reactor unit: also adequately cooled at t_throttle_K.
  const season0Reactor = JSON.parse(fs.readFileSync(path.join(root, 'content/season0/reactor-unit.json'), 'utf8'));
  const s0Res = validateIncomingDesign(season0Reactor);
  assert.equal(s0Res.stats.ok, true);
  assert.equal(reactorThermalWarning(season0Reactor, s0Res.stats), null);

  // 3481 W reactor mounted on a compact aluminum base: hull lowers t_throttle_K to 430 K,
  // dropping net radiator rejection (~8.4 kW) below the 10.44 kW rated waste-heat load -> warns, non-blocking.
  const hotReactor = makeReactorDesign('Under-Cooled 3481W Reactor', 3481, [
    { type: 'box', material: 'aluminum', size: [0.6, 0.2, 0.6], pos: [0, 0.1, 0] },
  ]);
  const hotRes = validateIncomingDesign(hotReactor);
  assert.equal(hotRes.stats.ok, true);
  assert.ok(
    hotRes.stats.warnings.some((w) => w.includes('reactor radiator rejection at throttle threshold') && w.includes('thermal throttling')),
    `expected reactor throttling warning, got: ${JSON.stringify(hotRes.stats.warnings)}`,
  );

  // adf/1 reactor on compact aluminum chassis also emits the reactor throttling warning.
  const hotAdf1 = makeAdf1ReactorDesign('Under-Cooled ADF1 Reactor', 'aluminum');
  await buildAdf1(hotAdf1);
  const hotAdf1Res = await validateIncomingDesignAsync(hotAdf1);
  assert.equal(hotAdf1Res.stats.ok, true, JSON.stringify(hotAdf1Res.stats.errors));
  assert.ok(
    hotAdf1Res.stats.warnings.some((w) => w.includes('reactor radiator rejection at throttle threshold') && w.includes('thermal throttling')),
    `expected adf/1 reactor throttling warning, got: ${JSON.stringify(hotAdf1Res.stats.warnings)}`,
  );
});
