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
  const buggy = h.design('starter-buggy.json');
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
  const buggy = h.design('starter-buggy.json');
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
