import assert from 'node:assert/strict';
import test from 'node:test';
import { ADF1_FORMAT } from '../../shared/v3/contract.js';
import { JEZERO_KOROLEV_DISTANCE_KM } from '../../shared/sim/propulsion.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { startServer } from '../index.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { makeFlightManager } from '../world-flights.js';
import { v3McpWriteNames } from '../v3/mount.js';
import { MCP_WRITES, getFlightManager } from '../v3/orch4-flights.js';
import { makeTestReadBudget, PASSWORD, root } from './fixture.js';
import { addDesign, EPOCH, flat, harness, make, temp } from './world-fixture.js';

function makeFlyerDesign({
  thrust_n = 110_000,
  isp_s = 355,
  lox_radius = 1.0,
  lox_height = 3.2,
  ch4_radius = 0.94,
  ch4_height = 2.8,
  leg_count = 4,
  cargo_capacity_kg = 2000,
} = {}) {
  const components = [
    { id: 'eng_main', type: 'thruster', link: 'body', pos: [0, -1.6, 0], thrust_n, isp_s, radius: 0.45, height: 0.9 },
    { id: 'tank_lox', type: 'tank', link: 'body', pos: [0, 0.2, 0], fluid: 'oxygen', material: 'aluminum', radius: lox_radius, height: lox_height, emissivity: 0.05 },
    { id: 'tank_ch4', type: 'tank', link: 'body', pos: [0, -0.8, 0], fluid: 'methane', material: 'aluminum', radius: ch4_radius, height: ch4_height, emissivity: 0.05 },
    { id: 'cargo_1', type: 'cargo_bay', link: 'body', pos: [0, 1.4, 0], size: [1.8, 1.4, 1.8], capacity_kg: cargo_capacity_kg, material: 'aluminum' },
  ];
  for (let i = 0; i < leg_count; i++) {
    components.push({
      id: `leg_${i}`,
      type: 'landing_leg',
      link: 'body',
      material: 'titanium',
      radius: 0.08,
      height: 2.2,
    });
  }
  return {
    format: ADF1_FORMAT,
    name: 'Jezero-Korolev Methalox Flyer',
    kind: 'flyer',
    links: [
      {
        id: 'body',
        root: true,
        pos: [0, 2.0, 0],
        solids: [
          { id: 'frame', material: 'aluminum', cad: { op: 'box', size: [1.4, 0.25, 1.4] } },
          { id: 'mli', material: 'insulation', cad: { op: 'box', size: [0.4, 0.4, 0.04] } },
        ],
      },
    ],
    joints: [],
    components,
  };
}

async function setupWorld(t) {
  const h = await harness(t, { start: EPOCH });
  const dir = h.dir;
  const buggy = h.design('starter-buggy.json');
  const alice = h.player('ALICE');
  const bob = h.player('BOB');
  h.close();

  const clock = { now: EPOCH };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  const world = await makeWorld(store, providers, {
    mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(),
    meter: runtime.meter, owed: runtime.bankFloor, timers: runtime.timers, socket: runtime.socket,
    lessor: runtime.lessor, delivery: runtime.delivery, energyDelivery: runtime.energyDelivery,
    ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  const books = makeBooks(store.econ, world);
  t.after(() => { world.close(); store.close(); });

  return { clock, store, world, books, alice, bob, buggy };
}

test('local 5 km hop inside Jezero conserves propellant, cargo, bubble boundary callbacks, and clean books', async (t) => {
  const { clock, store, world, books, alice, buggy } = await setupWorld(t);

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  const refinery = make('refinery-jez', alice, buggy, { pos: [5, 5], time: clock.now, battery_Wh: 0 });
  refinery.state.stock = { oxygen: 12_000, methane: 4_000, water: 1_500 };
  refinery.state.ore = { iron_oxide: 800 };
  refinery.stock_mJ = { oxygen: 18_000_000_000, methane: 220_000_000_000, water: 15_000_000 };

  const flyer = make('flyer-local-1', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  world.add([refinery, flyer], clock.now);

  const events = [];
  const flights = makeFlightManager({
    stage: world,
    store,
    onBubbleDetach: (e) => events.push({ kind: 'detach', ...e }),
    onBubbleAttach: (e) => events.push({ kind: 'attach', ...e }),
  });
  flights.registerFlyer('flyer-local-1', makeFlyerDesign());

  // Refuel from owned Sabatier/electrolyzer refinery with exact mass & embodied energy conservation
  const refuel = flights.refuel({
    owner: alice,
    flyerId: 'flyer-local-1',
    sourceId: 'refinery-jez',
    lox_kg: 1750,
    ch4_kg: 500,
    nowMs: clock.now,
  });
  assert.equal(refuel.tanks.lox_kg, 1750);
  assert.equal(refuel.tanks.ch4_kg, 500);
  const refAfter = world.v3.getMachineSnapshot('refinery-jez', clock.now);
  assert.equal(refAfter.state.stock.oxygen, 10_250);
  assert.equal(refAfter.state.stock.methane, 3_500);

  // Load 400 kg water + 200 kg iron_oxide from refinery
  const loaded = flights.loadCargo({
    owner: alice,
    flyerId: 'flyer-local-1',
    sourceId: 'refinery-jez',
    cargo: { fluids: { water: 400 }, ore: { iron_oxide: 200 } },
    nowMs: clock.now,
  });
  assert.equal(loaded.cargo_mass_kg, 600);
  const refAfterCargo = world.v3.getMachineSnapshot('refinery-jez', clock.now);
  assert.equal(refAfterCargo.state.stock.water, 1_100);
  assert.equal(refAfterCargo.state.ore.iron_oxide, 600);

  // Launch 5 km local hop inside Jezero: [0, 0] -> [3000, 4000]
  const launch = flights.launch({
    owner: alice,
    flyerId: 'flyer-local-1',
    toSite: 'jezero',
    toPos: [3000, 4000],
    nowMs: clock.now,
  });
  assert.equal(launch.status, 'in_flight');
  assert.ok(Math.abs(launch.distance_km - 5.0) < 1e-9);
  assert.ok(Math.abs(launch.burn_lox_kg / launch.burn_ch4_kg - 3.5) < 1e-12);
  assert.ok(launch.takeoff_twr >= 1.25);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'detach');
  assert.equal(events[0].siteId, 'jezero');
  assert.equal(world.v3.getMachineSnapshot('flyer-local-1', clock.now).thing.inFlight, true);

  // Check active flight mid-way through coast
  const midMs = launch.launched_at + Math.round((launch.arrives_at - launch.launched_at) * 0.5);
  const active = flights.listActiveFlights('jezero', midMs);
  assert.equal(active.length, 1);
  assert.equal(active[0].phase, 'coast');
  assert.ok(active[0].altitude_m > 1000);
  assert.equal(active[0].plume_throttle, 0);

  // Arrive at destination via tickFlights -> world.v3.relocateMachine
  clock.now = launch.arrives_at + 100;
  const tick = flights.tickFlights(clock.now);
  assert.equal(tick.completed.length, 1);
  assert.equal(tick.active_count, 0);
  assert.equal(events.length, 2);
  assert.equal(events[1].kind, 'attach');
  assert.deepEqual(events[1].pos, [3000, 4000]);

  const landedSnap = world.v3.getMachineSnapshot('flyer-local-1', clock.now);
  assert.equal(landedSnap.siteId, 'jezero');
  assert.deepEqual(landedSnap.state.pos, [3000, 4000]);
  assert.equal(landedSnap.thing.inFlight, false);

  const summary = flights.getFlyerSummary('flyer-local-1', clock.now);
  assert.equal(summary.cargo_mass_kg, 600);
  assert.equal(summary.cargo.fluids.water, 400);
  assert.equal(summary.cargo.ore.iron_oxide, 200);
  assert.ok(Math.abs(summary.tanks.lox_kg - (1750 - launch.burn_lox_kg)) < 1e-9);
  assert.ok(Math.abs(summary.tanks.ch4_kg - (500 - launch.burn_ch4_kg)) < 1e-9);

  // Books remain 100% clean
  const check = books.check({ time: clock.now });
  assert.equal(check.ok, true);
  assert.deepEqual(check.violations, []);
  assert.equal(check.sites.jezero.verdict, 'clean');
});

test('full ~4,234 km Jezero -> Korolev suborbital flight conserves water/ore cargo and keeps books clean', async (t) => {
  const { clock, store, world, books, alice, buggy } = await setupWorld(t);

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  world.land.grant(alice, 'korolev', { pos: [120, -250], side_m: 100 });

  const jezRefinery = make('refinery-jez-sub', alice, buggy, { pos: [10, 0], time: clock.now, battery_Wh: 0 });
  jezRefinery.state.stock = { oxygen: 20_000, methane: 6_000, water: 1_000 };
  jezRefinery.state.ore = { water_ice: 500, iron_oxide: 500 };

  const korDepot = make('depot-kor-sub', alice, buggy, { pos: [125, -250], time: clock.now, battery_Wh: 0 });
  korDepot.site = 'korolev';
  korDepot.state.stock = {};
  korDepot.state.ore = {};

  const flyer = make('flyer-inter-1', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  world.add([jezRefinery, korDepot, flyer], clock.now);

  const flights = makeFlightManager({ stage: world, store });
  flights.registerFlyer('flyer-inter-1', makeFlyerDesign());

  // Refuel for Jezero -> Korolev (~8,750 kg LOX + 2,500 kg CH4 at O/F = 3.5)
  flights.refuel({
    owner: alice,
    flyerId: 'flyer-inter-1',
    sourceId: 'refinery-jez-sub',
    lox_kg: 8750,
    ch4_kg: 2500,
    nowMs: clock.now,
  });

  // Load 750 kg water + 450 kg iron_oxide = 1,200 kg cargo
  flights.loadCargo({
    owner: alice,
    flyerId: 'flyer-inter-1',
    sourceId: 'refinery-jez-sub',
    cargo: { fluids: { water: 750 }, ore: { iron_oxide: 450 } },
    nowMs: clock.now,
  });

  // Dry-run flight plan
  const plan = flights.planFlight({
    flyerId: 'flyer-inter-1',
    toSite: 'korolev',
    toPos: [120, -250],
    nowMs: clock.now,
  });
  assert.equal(plan.ok, true, `expected feasible Jezero->Korolev flight, got ${plan.reason}`);
  assert.ok(Math.abs(plan.distance_km - JEZERO_KOROLEV_DISTANCE_KM) < 2.0);
  assert.ok(plan.delta_v_mps >= 3000 && plan.delta_v_mps <= 3600,
    `expected delta-v in [3000, 3600] m/s, got ${plan.delta_v_mps}`);
  assert.ok(Math.abs(plan.burn_lox_kg / plan.burn_ch4_kg - 3.5) < 1e-12);

  // Launch Jezero -> Korolev
  const launch = flights.launch({
    owner: alice,
    flyerId: 'flyer-inter-1',
    toSite: 'korolev',
    toPos: [120, -250],
    nowMs: clock.now,
  });
  assert.equal(launch.from_site, 'jezero');
  assert.equal(launch.to_site, 'korolev');
  assert.ok(launch.apex_altitude_km > 600);
  assert.equal(flights.listActiveFlights('korolev', clock.now + 10_000).length, 1);

  // Complete suborbital flight at arrival time
  clock.now = launch.arrives_at + 1000;
  const tick = flights.tickFlights(clock.now);
  assert.equal(tick.completed.length, 1);

  // Flyer left Jezero and arrived at Korolev via world.v3.relocateMachine
  assert.equal(world.v3.siteThings('jezero', clock.now).some((x) => x.thing.id === 'flyer-inter-1'), false);
  assert.equal(world.v3.siteThings('korolev', clock.now).some((x) => x.thing.id === 'flyer-inter-1'), true);
  const korSnap = world.v3.getMachineSnapshot('flyer-inter-1', clock.now);
  assert.equal(korSnap.siteId, 'korolev');
  assert.deepEqual(korSnap.state.pos, [120, -250]);
  assert.equal(korSnap.thing.inFlight, false);

  // Unload cargo into Korolev depot and verify 100% mass conservation across planets/sites
  const unloaded = flights.unloadCargo({
    owner: alice,
    flyerId: 'flyer-inter-1',
    targetId: 'depot-kor-sub',
    nowMs: clock.now,
  });
  assert.equal(unloaded.unloaded_mass_kg, 1200);
  assert.equal(unloaded.cargo_mass_kg, 0);

  const korDepotAfter = world.v3.getMachineSnapshot('depot-kor-sub', clock.now);
  const jezRefAfter = world.v3.getMachineSnapshot('refinery-jez-sub', clock.now);
  // Total water: 250 left in Jezero + 750 delivered to Korolev === 1000 original!
  assert.equal(jezRefAfter.state.stock.water + korDepotAfter.state.stock.water, 1000);
  // Total iron_oxide: 50 left in Jezero + 450 delivered to Korolev === 500 original!
  assert.equal(jezRefAfter.state.ore.iron_oxide + korDepotAfter.state.ore.iron_oxide, 500);
  // Propellant mass conserved: burned + remaining_on_flyer + remaining_in_refinery === initial!
  const flyerAfter = flights.getFlyerSummary('flyer-inter-1', clock.now);
  assert.ok(Math.abs(jezRefAfter.state.stock.oxygen + flyerAfter.tanks.lox_kg + launch.burn_lox_kg - 20_000) < 1e-6);
  assert.ok(Math.abs(jezRefAfter.state.stock.methane + flyerAfter.tanks.ch4_kg + launch.burn_ch4_kg - 6_000) < 1e-6);

  // Books clean at both Jezero and Korolev
  const check = books.check({ time: clock.now });
  assert.equal(check.ok, true);
  assert.deepEqual(check.violations, []);
  assert.equal(check.sites.jezero.verdict, 'clean');
  assert.equal(check.sites.korolev.verdict, 'clean');
});

test('refuses free propellant, overweight cargo, insufficient fuel, low TWR, missing legs, out-of-bounds, and non-owner launch', async (t) => {
  const { clock, store, world, alice, bob, buggy } = await setupWorld(t);

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  const refinery = make('ref-guard', alice, buggy, { pos: [5, 0], time: clock.now, battery_Wh: 0 });
  refinery.state.stock = { oxygen: 500, methane: 200, water: 5000 };

  const flyer = make('flyer-guard', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  const lowTwrFlyer = make('flyer-weak', alice, buggy, { pos: [15, 0], time: clock.now, battery_Wh: 0 });
  const noLegFlyer = make('flyer-noleg', alice, buggy, { pos: [25, 0], time: clock.now, battery_Wh: 0 });
  world.add([refinery, flyer, lowTwrFlyer, noLegFlyer], clock.now);

  const flights = makeFlightManager({ stage: world, store });
  flights.registerFlyer('flyer-guard', makeFlyerDesign({ cargo_capacity_kg: 1000 }));
  flights.registerFlyer('flyer-weak', makeFlyerDesign({ thrust_n: 8000 })); // TWR < 1.25
  flights.registerFlyer('flyer-noleg', makeFlyerDesign({ leg_count: 0 }));

  // 1. Refuel with no source refused (no free propellant)
  assert.throws(
    () => flights.refuel({ owner: alice, flyerId: 'flyer-guard', lox_kg: 100, ch4_kg: 30, nowMs: clock.now }),
    (err) => err.message === 'missing_fuel_source',
  );

  // 2. Refuel exceeding refinery stock refused
  assert.throws(
    () => flights.refuel({ owner: alice, flyerId: 'flyer-guard', sourceId: 'ref-guard', lox_kg: 900, ch4_kg: 100, nowMs: clock.now }),
    (err) => err.message === 'insufficient_propellant',
  );

  // 3. Overweight cargo > cargo_capacity_kg refused before loading
  assert.throws(
    () => flights.loadCargo({ owner: alice, flyerId: 'flyer-guard', sourceId: 'ref-guard', cargo: { fluids: { water: 1500 } }, nowMs: clock.now }),
    (err) => err.message === 'cargo_capacity_exceeded',
  );

  // 4. Legitimate small refuel, then launch to Korolev refused for insufficient propellant (zero fuel lost!)
  flights.refuel({ owner: alice, flyerId: 'flyer-guard', sourceId: 'ref-guard', lox_kg: 350, ch4_kg: 100, nowMs: clock.now });
  assert.throws(
    () => flights.launch({ owner: alice, flyerId: 'flyer-guard', toSite: 'korolev', toPos: [0, 0], nowMs: clock.now }),
    (err) => err.message === 'insufficient_propellant',
  );
  // Propellant untouched after refused launch
  assert.equal(flights.getFlyerSummary('flyer-guard', clock.now).tanks.lox_kg, 350);
  assert.equal(flights.getFlyerSummary('flyer-guard', clock.now).tanks.ch4_kg, 100);

  // 5. Low TWR (< 1.25) refused
  const depotStock = { oxygen: 5000, methane: 2000 };
  flights.refuel({ owner: alice, flyerId: 'flyer-weak', fuelStock: depotStock, lox_kg: 700, ch4_kg: 200, nowMs: clock.now });
  assert.throws(
    () => flights.launch({ owner: alice, flyerId: 'flyer-weak', toSite: 'jezero', toPos: [500, 0], nowMs: clock.now }),
    (err) => err.message === 'insufficient_twr',
  );

  // 6. Missing landing legs refused
  flights.refuel({ owner: alice, flyerId: 'flyer-noleg', fuelStock: depotStock, lox_kg: 700, ch4_kg: 200, nowMs: clock.now });
  assert.throws(
    () => flights.launch({ owner: alice, flyerId: 'flyer-noleg', toSite: 'jezero', toPos: [500, 0], nowMs: clock.now }),
    (err) => err.message === 'no_landing_legs',
  );

  // 7. Out-of-bounds destination refused
  assert.throws(
    () => flights.launch({ owner: alice, flyerId: 'flyer-guard', toSite: 'jezero', toPos: [999_999, 0], nowMs: clock.now }),
    (err) => err.message === 'destination_out_of_bounds',
  );

  // 8. Non-owner launch refused
  assert.throws(
    () => flights.launch({ owner: bob, flyerId: 'flyer-guard', toSite: 'jezero', toPos: [100, 0], nowMs: clock.now }),
    (err) => err.message === 'not_owner',
  );
});

test('Orch 4 HTTP routes and MCP tools mount cleanly on ephemeral server', async (t) => {
  assert.deepEqual(MCP_WRITES, ['flight_launch', 'flyer_refuel']);
  assert.ok(v3McpWriteNames().includes('flight_launch'));
  assert.ok(v3McpWriteNames().includes('flyer_refuel'));

  const prevWorld = process.env.ADF_WORLD;
  process.env.ADF_WORLD = 'open';
  t.after(() => {
    if (prevWorld === undefined) delete process.env.ADF_WORLD;
    else process.env.ADF_WORLD = prevWorld;
  });

  const dir = await temp(t, 'adf-orch4-http-');
  const srv = await startServer({
    root,
    port: 0,
    dev: false,
    dataDir: dir,
    worldProviders: new Map([['jezero', flat], ['korolev', flat]]),
    readBudget: makeTestReadBudget(),
    preview: { disabled: true },
  });
  t.after(() => srv.close());
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  // Sign up player
  const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'PILOT', password: PASSWORD }),
  });
  assert.equal(signupRes.status, 201);
  const { token, player } = await signupRes.json();

  // Seed refinery + 2 flyers into live world & register flyer adf/1 designs on Orch 4 manager
  const nowMs = srv.world.time();
  const buggyDesign = addDesign(srv.store, player, 'starter-buggy.json');
  const refThing = make('http-ref-1', player, buggyDesign, { pos: [5, 0], time: nowMs, battery_Wh: 0 });
  refThing.state.stock = { oxygen: 10_000, methane: 4_000 };
  const flyerThing = make('http-flyer-1', player, buggyDesign, { pos: [0, 0], time: nowMs, battery_Wh: 0 });
  const mcpFlyerThing = make('mcp-flyer-1', player, buggyDesign, { pos: [-5, 0], time: nowMs, battery_Wh: 0 });
  srv.world.add([refThing, flyerThing, mcpFlyerThing], nowMs);
  const mgr = getFlightManager(srv.world, srv.store);
  mgr.registerFlyer('http-flyer-1', makeFlyerDesign());
  mgr.registerFlyer('mcp-flyer-1', makeFlyerDesign());

  // 1. GET /api/v3/flights
  const listRes = await fetch(`${baseUrl}/api/v3/flights`);
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.active_count, 0);

  // 2. POST /api/v3/flights/refuel
  const refuelRes = await fetch(`${baseUrl}/api/v3/flights/refuel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ flyer_id: 'http-flyer-1', source_id: 'http-ref-1', lox_kg: 1750, ch4_kg: 500 }),
  });
  assert.equal(refuelRes.status, 200);
  const refuelBody = await refuelRes.json();
  assert.equal(refuelBody.tanks.lox_kg, 1750);
  assert.equal(refuelBody.tanks.ch4_kg, 500);

  // 3. POST /api/v3/flights/plan
  const planRes = await fetch(`${baseUrl}/api/v3/flights/plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ flyer_id: 'http-flyer-1', to_site: 'jezero', to_pos: [3000, 4000] }),
  });
  assert.equal(planRes.status, 200);
  const planBody = await planRes.json();
  assert.equal(planBody.ok, true);
  assert.ok(Math.abs(planBody.distance_km - 5) < 1e-6);

  // 4. POST /api/v3/flights/launch
  const launchRes = await fetch(`${baseUrl}/api/v3/flights/launch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ flyer_id: 'http-flyer-1', to_site: 'jezero', to_pos: [3000, 4000] }),
  });
  assert.equal(launchRes.status, 201);
  const launchBody = await launchRes.json();
  assert.equal(launchBody.status, 'in_flight');

  // 5. GET /api/v3/flyers/:id
  const flyerRes = await fetch(`${baseUrl}/api/v3/flyers/http-flyer-1`);
  assert.equal(flyerRes.status, 200);
  const flyerBody = await flyerRes.json();
  assert.equal(flyerBody.in_flight, true);
  assert.ok(flyerBody.active_flight);

  // 6. MCP tools/list & tools/call (all 4 tools)
  const mcpCall = async (method, params = {}) => {
    const r = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  const toolsList = await mcpCall('tools/list');
  const names = new Set((toolsList.result?.tools ?? []).map((tool) => tool.name));
  for (const name of ['flight_plan', 'flight_launch', 'flyer_refuel', 'flights_list']) {
    assert.ok(names.has(name), `missing MCP tool "${name}"`);
  }

  const flightsListCall = await mcpCall('tools/call', { name: 'flights_list', arguments: { site: 'jezero' } });
  const parsed = JSON.parse(flightsListCall.result.content[0].text);
  assert.equal(parsed.active_count, 1);
  assert.equal(parsed.flights[0].flyer_id, 'http-flyer-1');

  const flightPlanCall = await mcpCall('tools/call', {
    name: 'flight_plan',
    arguments: {
      from_site: 'jezero',
      from_pos: [0, 0],
      to_site: 'korolev',
      to_pos: [0, 0],
      dry_mass_kg: 3000,
      cargo_kg: 500,
      lox_kg: 8000,
      ch4_kg: 2300,
      thrust_n: 120_000,
      isp_s: 355,
    },
  });
  const planOut = JSON.parse(flightPlanCall.result.content[0].text);
  assert.equal(planOut.ok, true);
  assert.ok(planOut.distance_km > 4200);

  // MCP flyer_refuel + flight_launch writes
  const mcpRefuel = await mcpCall('tools/call', {
    name: 'flyer_refuel',
    arguments: { flyer_id: 'mcp-flyer-1', source_id: 'http-ref-1', lox_kg: 1750, ch4_kg: 500 },
  });
  const mcpRefuelOut = JSON.parse(mcpRefuel.result.content[0].text);
  assert.equal(mcpRefuelOut.tanks.lox_kg, 1750);
  assert.equal(mcpRefuelOut.tanks.ch4_kg, 500);

  const mcpLaunch = await mcpCall('tools/call', {
    name: 'flight_launch',
    arguments: { flyer_id: 'mcp-flyer-1', to_site: 'jezero', to_pos: [0, 2000] },
  });
  const mcpLaunchOut = JSON.parse(mcpLaunch.result.content[0].text);
  assert.equal(mcpLaunchOut.status, 'in_flight');
  assert.equal(mcpLaunchOut.flyer_id, 'mcp-flyer-1');
});
