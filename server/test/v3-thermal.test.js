import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createServer } from 'node:http';
import { sunAtSite } from '../../shared/marstime.js';
import { SITES } from '../../shared/constants.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { makeWorldThermal } from '../world-thermal.js';
import { computeProximityHeat } from '../../shared/sim/thermal.js';
import { mountRoutes, registerMcpTools, getWorldThermal, close as closeOrch3 } from '../v3/orch3-thermal.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

// Find a timestamp near local Mars midnight (ltst ~ 1.0 h) for a site starting from EPOCH
function findSiteNightMs(siteKey, startMs = EPOCH) {
  const site = SITES[siteKey];
  for (let h = 0; h < 30; h++) {
    const t = startMs + h * 3600_000;
    const sun = sunAtSite(site.lat, site.lon, t);
    if (sun.ltst >= 0.5 && sun.ltst <= 2.5) return t;
  }
  return startMs;
}

test('world-thermal settles survival heat via world.v3.settleMachineDraw with 0 books violations, ingests MuJoCo waste heat without metering it, and shares reactor proximity heat', async (t) => {
  const nightMs = findSiteNightMs('korolev', EPOCH);
  const h = await harness(t, { start: nightMs });
  const dir = h.dir;
  const buggy = h.shipped('starter-buggy.json');
  const reactor = h.design('reactor-unit.json');
  const alice = h.player('ALICE');
  h.close();

  const clock = { now: nightMs };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  const world = await makeWorld(store, providers, {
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
  t.after(() => { world.close(); store.close(); });

  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 300 });
  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });

  // Place two identical rovers at Korolev: one 4 m from a live reactor, one isolated 120 m away
  world.add([
    make('kor-reactor-1', alice, reactor, { pos: [0, 0], time: clock.now, site: 'korolev', battery_Wh: 0 }),
    make('kor-rover-near', alice, buggy, { pos: [4, 0], time: clock.now, site: 'korolev', battery_Wh: 2000 }),
    make('kor-rover-far', alice, buggy, { pos: [120, 0], time: clock.now, site: 'korolev', battery_Wh: 2000 }),
    make('jez-rover-1', alice, buggy, { pos: [10, 10], time: clock.now, site: 'jezero', battery_Wh: 1500 }),
  ], clock.now);

  const thermal = makeWorldThermal(world, { store, now: () => clock.now });

  // Initialize entries at t = nightMs
  thermal.tick(clock.now);

  // Advance 2 hours of Korolev night in 5-minute ticks
  for (let i = 0; i < 24; i++) {
    clock.now += 300_000;
    thermal.tick(clock.now);
  }

  const nearTele = thermal.machineThermal('kor-rover-near', clock.now);
  const farTele = thermal.machineThermal('kor-rover-far', clock.now);

  // Both rovers settled survival 'heat' draws, and the rover next to the reactor used far less!
  assert.ok(farTele.thermal.cum_settled_mJ > 0, `expected far rover to draw survival heat, got ${farTele.thermal.cum_settled_mJ}`);
  assert.ok(nearTele.thermal.prox_in_W > 50, `expected near rover to capture proximity waste heat from reactor, got ${nearTele.thermal.prox_in_W} W`);
  assert.equal(farTele.thermal.prox_in_W, 0);
  assert.ok(
    nearTele.thermal.cum_settled_mJ < farTele.thermal.cum_settled_mJ,
    `expected near rover heater draw (${nearTele.thermal.cum_settled_mJ} mJ) < far rover (${farTele.thermal.cum_settled_mJ} mJ)`,
  );

  // Verify MuJoCo waste_heat_mJ ingestion warms the machine WITHOUT touching econ_meter!
  // Hold rover above heater setpoint (280 K) so survival heater is off during waste heat injection.
  thermal.setThingTemp('jez-rover-1', 280);
  const meterBefore = [...store.econ.meterRows('jezero')].reduce((s, r) => s + r.mJ, 0);
  const jezBefore = thermal.machineThermal('jez-rover-1', clock.now);
  // Inject 180 MJ (500 kW for 360 s) of MuJoCo waste heat
  thermal.ingestWasteHeat('jez-rover-1', 180_000_000_000, 360);
  clock.now += 360_000;
  thermal.tickSite('jezero', clock.now);
  const jezAfter = thermal.machineThermal('jez-rover-1', clock.now);
  const meterAfter = [...store.econ.meterRows('jezero')].reduce((s, r) => s + r.mJ, 0);

  assert.ok(jezAfter.thermal.temp_K > jezBefore.thermal.temp_K + 15, `expected ingested waste heat to warm rover (${jezBefore.thermal.temp_K} -> ${jezAfter.thermal.temp_K})`);
  assert.equal(meterAfter, meterBefore, 'waste_heat_mJ must NEVER enter econ_meter');

  // Verify econ_meter rows match settled 'heat' mJ and books.check() has ZERO violations!
  const korHeatRows = [...store.econ.meterRows('korolev')].filter((r) => r.kind === 'heat');
  assert.ok(korHeatRows.length >= 1, 'expected heat meter rows at korolev');
  const totalMeteredKorHeat = korHeatRows.reduce((s, r) => s + r.mJ, 0);
  assert.equal(
    totalMeteredKorHeat,
    nearTele.thermal.cum_settled_mJ + farTele.thermal.cum_settled_mJ,
    'metered heat mJ must equal sum of settled machine heat mJ',
  );

  const audit = books.check();
  assert.deepEqual(audit.violations, [], `books.check() violations: ${JSON.stringify(audit.violations)}`);
  assert.equal(audit.sites.korolev.verdict, 'clean');
  assert.equal(audit.sites.jezero.verdict, 'clean');
});

test('orch3-thermal mounts HTTP routes (/api/v3/sites/:site/thermal, /api/v3/machines/:id/thermal) and MCP tools (site_thermal, machine_thermal)', async (t) => {
  const h = await harness(t, { start: EPOCH });
  const dir = h.dir;
  const buggy = h.shipped('starter-buggy.json');
  const alice = h.player('ALICE');
  h.close();

  const clock = { now: EPOCH };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  const world = await makeWorld(store, providers, {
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

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  world.add([make('api-rover-1', alice, buggy, { pos: [5, 5], time: clock.now, battery_Wh: 600 })], clock.now);

  const app = express();
  mountRoutes(app, { stage: world, store });
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));

  const srv = createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  t.after(async () => {
    await new Promise((resolve) => srv.close(resolve));
    await closeOrch3();
    world.close();
    store.close();
  });

  // Ensure thermal manager is accessible via getWorldThermal(world)
  assert.ok(getWorldThermal(world));

  // HTTP GET /api/v3/sites/jezero/thermal
  const rSite = await fetch(`http://127.0.0.1:${port}/api/v3/sites/jezero/thermal`);
  assert.equal(rSite.status, 200);
  const jSite = await rSite.json();
  assert.equal(jSite.site, 'jezero');
  assert.ok(Number.isFinite(jSite.ambient.temp_amb_K));
  assert.ok(Number.isFinite(jSite.ambient.temp_sky_K));
  assert.equal(jSite.machines.length, 1);
  assert.equal(jSite.machines[0].id, 'api-rover-1');

  // HTTP GET /api/v3/machines/api-rover-1/thermal
  const rMac = await fetch(`http://127.0.0.1:${port}/api/v3/machines/api-rover-1/thermal`);
  assert.equal(rMac.status, 200);
  const jMac = await rMac.json();
  assert.equal(jMac.id, 'api-rover-1');
  assert.equal(jMac.site, 'jezero');
  assert.ok(Number.isFinite(jMac.thermal.temp_K));
  assert.ok(Number.isFinite(jMac.thermal.throttle_factor));

  // Invalid site -> 400
  const rBad = await fetch(`http://127.0.0.1:${port}/api/v3/sites/olympus/thermal`);
  assert.equal(rBad.status, 400);

  // Unknown machine -> 404
  const rMissing = await fetch(`http://127.0.0.1:${port}/api/v3/machines/no-such-rover/thermal`);
  assert.equal(rMissing.status, 404);

  // MCP tools registration check
  const registered = new Map();
  registerMcpTools({
    stage: world,
    tool: (name, desc, schema, handler, readOnly) => registered.set(name, { desc, schema, handler, readOnly }),
    arg: (schema) => schema,
  });
  assert.equal(registered.has('site_thermal'), true);
  assert.equal(registered.has('machine_thermal'), true);
  assert.equal(registered.get('site_thermal').readOnly, true);
  assert.equal(registered.get('machine_thermal').readOnly, true);

  const mcpSite = JSON.parse(registered.get('site_thermal').handler({ site: 'jezero' }).content[0].text);
  assert.equal(mcpSite.site, 'jezero');
  assert.equal(mcpSite.machines.length, 1);

  const mcpMac = JSON.parse(registered.get('machine_thermal').handler({ id: 'api-rover-1' }).content[0].text);
  assert.equal(mcpMac.id, 'api-rover-1');
});

test('thermal ticks skip bank placements, keep the books clean through a cold night, and conserve shared waste heat', async (t) => {
  const nightMs = findSiteNightMs('korolev', EPOCH);
  const h = await harness(t, { start: nightMs });
  const dir = h.dir;
  const buggy = h.shipped('starter-buggy.json');
  const bank = h.design('battery-bank.json');
  const panels = h.design('solar-array.json');
  const reactor = h.design('reactor-unit.json');
  const alice = h.player('ALICE');
  h.close();

  const clock = { now: nightMs };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
    mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(),
    meter: runtime.meter, owed: runtime.bankFloor, timers: runtime.timers, socket: runtime.socket,
    lessor: runtime.lessor, delivery: runtime.delivery, energyDelivery: runtime.energyDelivery,
    ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  const books = makeBooks(store.econ, world);
  t.after(() => { world.close(); store.close(); });

  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 300 });
  world.add([
    make('cold-bank', alice, bank, { kind: 'placement', pos: [-40, 0], time: clock.now, site: 'korolev' }),
    make('cold-panels', alice, panels, { kind: 'placement', pos: [-40, 30], time: clock.now, site: 'korolev' }),
    make('cold-rover', alice, buggy, { pos: [60, 0], time: clock.now, site: 'korolev', battery_Wh: 1500 }),
    make('warm-reactor', alice, reactor, { pos: [100, 100], time: clock.now, site: 'korolev', battery_Wh: 0 }),
    make('warm-rover', alice, buggy, { pos: [104, 100], time: clock.now, site: 'korolev', battery_Wh: 1500 }),
  ], clock.now);
  const bankBefore = world.bankEnergy('korolev', clock.now).get(alice.id);
  assert.ok(bankBefore > 0);
  const first = books.check();
  assert.deepEqual(first.violations, []);

  const thermal = makeWorldThermal(world, { store, now: () => clock.now });
  thermal.tick(clock.now);
  for (let i = 0; i < 24; i++) {
    clock.now += 300_000;
    const out = thermal.tickSite('korolev', clock.now);
    for (const { thingId } of out.settled) assert.ok(!['cold-bank', 'cold-panels', 'warm-reactor'].includes(thingId), `${thingId} is not a machine`);
  }

  // Heat is paid by machines only, and the bank's energy stays the power roster's.
  const heat = [...store.econ.meterRows('korolev')].filter((row) => row.kind === 'heat');
  assert.ok(heat.length > 0, 'the rover paid for survival heat');
  assert.ok(heat.every((row) => row.thing_id === 'cold-rover' || row.thing_id === 'warm-rover'), JSON.stringify(heat));
  assert.equal(thermal.machineThermal('cold-bank', clock.now).thermal.cum_settled_mJ, 0);
  assert.equal(thermal.machineThermal('cold-bank', clock.now).thermal.heater_W, 0);

  // What the rover by the reactor captures is what the reactor gives away.
  const warm = thermal.machineThermal('warm-rover', clock.now).thermal;
  const source = thermal.machineThermal('warm-reactor', clock.now).thermal;
  assert.ok(warm.prox_in_W > 0, `warm rover captures reactor heat, got ${warm.prox_in_W}`);
  assert.ok(source.prox_out_W > 0, `reactor gives heat away, got ${source.prox_out_W}`);
  const shared = computeProximityHeat([
    { id: 'src', pos: [0, 0], temp_K: 400, waste_out_W: 5000, hull_area_m2: 6 },
    { id: 'a', pos: [3, 0], temp_K: 200, waste_out_W: 0, hull_area_m2: 4 },
    { id: 'b', pos: [0, 5], temp_K: 210, waste_out_W: 0, hull_area_m2: 4 },
  ]);
  const captured = [...shared.values()].reduce((sum, w) => sum + w, 0);
  const emitted = [...shared.emitted.values()].reduce((sum, w) => sum + w, 0);
  assert.ok(captured > 0);
  assert.ok(Math.abs(captured - emitted) < 1e-9, `captured ${captured} W vs emitted ${emitted} W`);

  const audit = books.check();
  assert.deepEqual(audit.violations, [], JSON.stringify(audit.violations));
  assert.equal(audit.sites.korolev.verdict, 'clean');
});

test('a throttled emitter shares only the waste heat it makes: kept + captured equals its post-throttle waste', async (t) => {
  const nightMs = findSiteNightMs('korolev', EPOCH);
  const h = await harness(t, { start: nightMs });
  const dir = h.dir;
  const buggy = h.shipped('starter-buggy.json');
  const reactor = h.design('reactor-unit.json');
  const alice = h.player('ALICE');
  h.close();

  const clock = { now: nightMs };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
    mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(),
    meter: runtime.meter, owed: runtime.bankFloor, timers: runtime.timers, socket: runtime.socket,
    lessor: runtime.lessor, delivery: runtime.delivery, energyDelivery: runtime.energyDelivery, ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  t.after(() => { world.close(); store.close(); });
  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 300 });
  world.add([
    make('hot-reactor', alice, reactor, { pos: [0, 0], time: clock.now, site: 'korolev', battery_Wh: 0 }),
    make('hot-rover', alice, buggy, { pos: [3, 0], time: clock.now, site: 'korolev', battery_Wh: 2000 }),
  ], clock.now);

  const thermal = makeWorldThermal(world, { store, now: () => clock.now });
  thermal.tick(clock.now);
  const model = thermal.getEntry('hot-reactor').model;
  assert.ok(model.has_industrial, 'the reactor throttles its waste heat when it overheats');

  // Unthrottled: the nominal waste heat it makes.
  thermal.setThingTemp('hot-reactor', model.t_throttle_K - 5);
  thermal.setThingTemp('hot-rover', 230);
  clock.now += 1000;
  thermal.tickSite('korolev', clock.now);
  const nominalW = thermal.getEntry('hot-reactor').waste_made_W;
  assert.ok(nominalW > 0);

  // Half way to its maximum it runs at ~50% and makes half the waste heat.
  const halfK = (model.t_throttle_K + model.t_max_K) / 2;
  thermal.setThingTemp('hot-reactor', halfK);
  thermal.setThingTemp('hot-rover', 230);
  clock.now += 1000;
  thermal.tickSite('korolev', clock.now);
  const src = thermal.getEntry('hot-reactor'), dst = thermal.getEntry('hot-rover');
  const madeW = src.waste_made_W;
  assert.ok(Math.abs(madeW - nominalW * 0.5) < 1e-6 * nominalW, `throttled waste ${madeW} W vs half of ${nominalW} W`);
  assert.ok(dst.prox_in_W > 0, 'the rover captures some of it');
  assert.ok(src.prox_out_W > 0, 'the reactor gives that away');
  // No overcredit: what the receiver captures is exactly what the source gives, and what the
  // source keeps plus what it gives is what it made after its throttle.
  assert.ok(Math.abs(dst.prox_in_W - src.prox_out_W) < 1e-9, `captured ${dst.prox_in_W} W vs given ${src.prox_out_W} W`);
  assert.ok(Math.abs(src.waste_in_W + dst.prox_in_W - madeW) < 1e-9,
    `kept ${src.waste_in_W} W + captured ${dst.prox_in_W} W vs made ${madeW} W`);
  assert.ok(src.waste_in_W + dst.prox_in_W < nominalW * 0.5 + 1e-6);
});
