import assert from 'node:assert/strict';
import test from 'node:test';
import { ADF1_FORMAT } from '../../shared/v3/contract.js';
import { JEZERO_KOROLEV_DISTANCE_KM, computeBoiloff, planFlightTrajectory, sampleFlightAt } from '../../shared/sim/propulsion.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { startServer } from '../index.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { TRANSFER_REACH_M, makeFlightManager } from '../world-flights.js';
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

// Residual propellant after the flight's boil-off: landing settles boil-off since launch.
function afterFlightBoiloff(flights, flyerId, launch, landedAtMs) {
  return computeBoiloff({
    loxKg: launch.remaining_lox_kg,
    ch4Kg: launch.remaining_ch4_kg,
    dtS: (landedAtMs - launch.launched_at) / 1000,
    insulated: flights.getFlyerSpec(flyerId).insulated,
  });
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
  // Propellant: loaded = burned + boiled off in flight + left in the tanks.
  const boiled = afterFlightBoiloff(flights, 'flyer-local-1', launch, clock.now);
  assert.ok(boiled.lox_lost_kg > 0 && boiled.ch4_lost_kg > 0, 'expected some in-flight boil-off');
  assert.ok(Math.abs(summary.tanks.lox_kg + boiled.lox_lost_kg + launch.burn_lox_kg - 1750) < 1e-9);
  assert.ok(Math.abs(summary.tanks.ch4_kg + boiled.ch4_lost_kg + launch.burn_ch4_kg - 500) < 1e-9);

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

  // The depot has a real tank and hopper: a target with tank_m3/hopper_m3 of 0 refuses cargo.
  const depotDesign = addDesign(store, alice, 'starter-buggy.json', (raw) => {
    raw.name = 'Korolev Cargo Depot';
    raw.parts.push(
      { type: 'tank', radius: 0.6, height: 1.4, pos: [0, 1.2, 0], material: 'aluminum' },
      { type: 'hopper', size: [1.0, 0.6, 1.0], pos: [0.6, 1.0, 0], material: 'aluminum' },
    );
  });
  const korDepot = make('depot-kor-sub', alice, depotDesign, { pos: [125, -250], time: clock.now, battery_Wh: 0 });
  korDepot.site = 'korolev';
  korDepot.state.stock = {};
  korDepot.state.ore = {};

  // A plain buggy has no tank (tank_m3: 0) and no hopper: it must refuse unloaded cargo.
  const korBuggy = make('buggy-kor-sub', alice, buggy, { pos: [118, -250], time: clock.now, battery_Wh: 0 });
  korBuggy.site = 'korolev';

  const flyer = make('flyer-inter-1', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  world.add([jezRefinery, korDepot, korBuggy, flyer], clock.now);
  assert.ok(world.v3.getMachineSnapshot('depot-kor-sub', clock.now).spec.tank_m3 > 0.75);
  assert.ok(world.v3.getMachineSnapshot('depot-kor-sub', clock.now).spec.hopper_m3 > 0);
  assert.equal(world.v3.getMachineSnapshot('buggy-kor-sub', clock.now).spec.tank_m3, 0);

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

  // Regression: a tankless buggy (tank_m3: 0) and hopperless buggy (hopper_m3: 0) refuse cargo
  // instead of treating an explicit zero as unlimited.
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-inter-1', targetId: 'buggy-kor-sub', cargo: { fluids: { water: 10 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'capacity_exceeded',
  );
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-inter-1', targetId: 'buggy-kor-sub', cargo: { ore: { iron_oxide: 10 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'capacity_exceeded',
  );
  assert.equal(world.v3.getMachineSnapshot('buggy-kor-sub', clock.now).state.stock?.water ?? 0, 0);
  assert.equal(flights.getFlyerSummary('flyer-inter-1', clock.now).cargo_mass_kg, 1200);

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
  // Propellant mass conserved: burned + boiled off in flight + remaining_on_flyer + remaining_in_refinery === initial!
  const flyerAfter = flights.getFlyerSummary('flyer-inter-1', clock.now);
  const boiled = afterFlightBoiloff(flights, 'flyer-inter-1', launch, launch.arrives_at + 1000);
  assert.ok(Math.abs(jezRefAfter.state.stock.oxygen + flyerAfter.tanks.lox_kg + boiled.lox_lost_kg + launch.burn_lox_kg - 20_000) < 1e-6);
  assert.ok(Math.abs(jezRefAfter.state.stock.methane + flyerAfter.tanks.ch4_kg + boiled.ch4_lost_kg + launch.burn_ch4_kg - 6_000) < 1e-6);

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

test('sampleFlightAt north (+90 deg) velocity and inter-site displacement point along -Z', () => {
  const localNorth = planFlightTrajectory({
    fromSite: 'jezero',
    fromPos: [0, 0],
    toSite: 'jezero',
    toPos: [0, -2000],
    dryMassKg: 2500,
    cargoKg: 200,
    loxKg: 1750,
    ch4Kg: 500,
    thrustN: 110_000,
    ispS: 355,
  });
  assert.equal(localNorth.ok, true);
  assert.ok(Math.abs(localNorth.heading_deg - 90) < 1e-9);
  const midLocal = sampleFlightAt(localNorth, localNorth.flight_time_s * 0.5);
  assert.ok(Math.abs(midLocal.vel[0]) < 1e-6);
  assert.ok(midLocal.vel[2] < 0, `expected negative vz for north (-Z) heading, got ${midLocal.vel[2]}`);

  const inter = planFlightTrajectory({
    fromSite: 'jezero',
    fromPos: [0, 0],
    toSite: 'korolev',
    toPos: [0, 0],
    dryMassKg: 2500,
    cargoKg: 200,
    loxKg: 8750,
    ch4Kg: 2500,
    thrustN: 110_000,
    ispS: 355,
  });
  assert.equal(inter.ok, true);
  assert.ok(inter.heading_deg > 0 && inter.heading_deg < 90);
  const early = sampleFlightAt(inter, inter.flight_time_s * 0.1);
  assert.ok(early.pos[1] < 0, `expected northeast Jezero->Korolev departure to move north (-Z), got z=${early.pos[1]}`);
  assert.ok(early.vel[2] < 0, `expected negative vz for northeast heading, got ${early.vel[2]}`);
});

test('refuses self-transfers, out-of-reach peers, inFlight/busy/held peers, and target capacity overflow', async (t) => {
  const { clock, store, world, alice, buggy } = await setupWorld(t);

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 300 });
  const nearRef = make('ref-near', alice, buggy, { pos: [5, 0], time: clock.now, battery_Wh: 0 });
  nearRef.state.stock = { oxygen: 5000, methane: 2000, water: 1000 };
  nearRef.state.ore = { iron_oxide: 500 };

  const farRef = make('ref-far', alice, buggy, { pos: [TRANSFER_REACH_M + 40, 0], time: clock.now, battery_Wh: 0 });
  farRef.state.stock = { oxygen: 5000, methane: 2000, water: 1000 };
  farRef.state.ore = { iron_oxide: 500 };

  const busyPeer = make('peer-busy', alice, buggy, { pos: [6, 0], time: clock.now, battery_Wh: 0 });
  busyPeer.state.stock = { oxygen: 5000, methane: 2000, water: 1000 };

  const flyer = make('flyer-hardened', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  const flyerPeer = make('flyer-peer', alice, buggy, { pos: [4, 0], time: clock.now, battery_Wh: 0 });
  world.add([nearRef, farRef, busyPeer, flyer, flyerPeer], clock.now);

  // Add a small finite-tank/hopper target design to verify capacity_exceeded enforcement
  const smallTankDesign = addDesign(store, alice, 'starter-buggy.json', (raw) => {
    raw.name = 'Tiny Tanker';
    raw.parts.push(
      { type: 'tank', radius: 0.25, height: 0.5, pos: [0, 0.9, 0], material: 'aluminum', contents: 'water' },
      { type: 'hopper', size: [0.4, 0.4, 0.4], pos: [0.4, 0.9, 0], material: 'aluminum' },
    );
  });
  const tinyTarget = make('tiny-target', alice, smallTankDesign, { pos: [3, 0], time: clock.now, battery_Wh: 0 });
  world.add([tinyTarget], clock.now);

  const flights = makeFlightManager({ stage: world, store });
  flights.registerFlyer('flyer-hardened', makeFlyerDesign());
  flights.registerFlyer('flyer-peer', makeFlyerDesign());

  // Seed initial fuel & cargo on flyer-hardened from nearRef
  flights.refuel({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'ref-near', lox_kg: 1750, ch4_kg: 500, nowMs: clock.now });
  flights.loadCargo({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'ref-near', cargo: { fluids: { water: 400 }, ore: { iron_oxide: 200 } }, nowMs: clock.now });

  // 1. Self-transfer refused on refuel, loadCargo, and unloadCargo (no duplication!)
  assert.throws(
    () => flights.refuel({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'flyer-hardened', lox_kg: 100, nowMs: clock.now }),
    (err) => err.status === 400 && err.message === 'same_thing',
  );
  assert.throws(
    () => flights.loadCargo({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'flyer-hardened', cargo: { fluids: { water: 50 } }, nowMs: clock.now }),
    (err) => err.status === 400 && err.message === 'same_thing',
  );
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-hardened', targetId: 'flyer-hardened', cargo: { fluids: { water: 50 } }, nowMs: clock.now }),
    (err) => err.status === 400 && err.message === 'same_thing',
  );
  assert.equal(flights.getFlyerSummary('flyer-hardened', clock.now).cargo.fluids.water, 400);

  // 2. Peer beyond physical transfer reach refused with 409 too_far
  assert.throws(
    () => flights.refuel({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'ref-far', lox_kg: 100, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'too_far',
  );
  assert.throws(
    () => flights.loadCargo({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'ref-far', cargo: { fluids: { water: 50 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'too_far',
  );
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-hardened', targetId: 'ref-far', cargo: { fluids: { water: 50 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'too_far',
  );

  // 3. Peer with active unfinished plan, refining/fabrication/link, or booksHold/designHold refused
  const liveBusySnap = world.v3.getMachineSnapshot('peer-busy', clock.now);
  liveBusySnap.thing.plan = [{
    kind: 'wait',
    t0: clock.now,
    t1: clock.now + 60_000,
    start: { ...liveBusySnap.thing.state },
    end: { ...liveBusySnap.thing.state },
  }];
  assert.throws(
    () => flights.refuel({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'peer-busy', lox_kg: 100, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'busy',
  );
  assert.throws(
    () => flights.loadCargo({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'peer-busy', cargo: { fluids: { water: 50 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'busy',
  );
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-hardened', targetId: 'peer-busy', cargo: { fluids: { water: 50 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'busy',
  );
  liveBusySnap.thing.plan = null;

  liveBusySnap.thing.booksHold = { reason: 'audit' };
  assert.throws(
    () => flights.loadCargo({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'peer-busy', cargo: { fluids: { water: 50 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'held',
  );
  liveBusySnap.thing.booksHold = null;

  // 4. Unloading into a finite-capacity target that would overflow tank_m3 or hopper_m3 is refused with 409 capacity_exceeded
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-hardened', targetId: 'tiny-target', cargo: { fluids: { water: 400 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'capacity_exceeded',
  );
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-hardened', targetId: 'tiny-target', cargo: { ore: { iron_oxide: 200 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'capacity_exceeded',
  );
  // Flyer cargo untouched after refused unload
  assert.equal(flights.getFlyerSummary('flyer-hardened', clock.now).cargo.fluids.water, 400);
  assert.equal(flights.getFlyerSummary('flyer-hardened', clock.now).cargo.ore.iron_oxide, 200);

  // 5. Peer in flight is refused for refuel, loadCargo, and unloadCargo
  flights.refuel({ owner: alice, flyerId: 'flyer-peer', sourceId: 'ref-near', lox_kg: 1750, ch4_kg: 500, nowMs: clock.now });
  flights.launch({ owner: alice, flyerId: 'flyer-peer', toSite: 'jezero', toPos: [1000, 0], nowMs: clock.now });
  assert.throws(
    () => flights.refuel({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'flyer-peer', lox_kg: 100, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'in_flight',
  );
  assert.throws(
    () => flights.loadCargo({ owner: alice, flyerId: 'flyer-hardened', sourceId: 'flyer-peer', cargo: { fluids: { water: 10 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'in_flight',
  );
  assert.throws(
    () => flights.unloadCargo({ owner: alice, flyerId: 'flyer-hardened', targetId: 'flyer-peer', cargo: { fluids: { water: 10 } }, nowMs: clock.now }),
    (err) => err.status === 409 && err.message === 'in_flight',
  );
});

test('rented or promised flyers cannot launch, and every transfer settles elapsed boil-off first', async (t) => {
  const { clock, store, world, alice, buggy } = await setupWorld(t);

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  const refinery = make('ref-enc', alice, buggy, { pos: [5, 0], time: clock.now, battery_Wh: 0 });
  refinery.state.stock = { oxygen: 10_000, methane: 3_000, water: 500 };
  const flyer = make('flyer-enc', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  world.add([refinery, flyer], clock.now);

  // Encumbrance comes from the world seam; stub it per thing for this test.
  const claims = new Map();
  const hadOwn = Object.prototype.hasOwnProperty.call(world.v3, 'isEncumbered');
  const original = world.v3.isEncumbered;
  world.v3.isEncumbered = (id) => (claims.has(id)
    ? { encumbered: true, reason: claims.get(id) }
    : (original?.call(world.v3, id) ?? { encumbered: false, reason: null }));
  t.after(() => {
    if (hadOwn) world.v3.isEncumbered = original;
    else delete world.v3.isEncumbered;
  });

  const detached = [];
  const flights = makeFlightManager({
    stage: world,
    store,
    onBeforeLaunch: async ({ flyerId }) => { detached.push(flyerId); return { ok: true, detached: true }; },
  });
  flights.registerFlyer('flyer-enc', makeFlyerDesign());
  flights.refuel({ owner: alice, flyerId: 'flyer-enc', sourceId: 'ref-enc', lox_kg: 1750, ch4_kg: 500, nowMs: clock.now });

  for (const reason of ['rented', 'promised']) {
    claims.set('flyer-enc', reason);
    // Refused before the pre-launch detach, so its bubble and control sockets are untouched.
    await assert.rejects(
      flights.prepareLaunch({ owner: alice, flyerId: 'flyer-enc' }),
      (err) => err.status === 409 && err.message === reason,
    );
    assert.throws(
      () => flights.launch({ owner: alice, flyerId: 'flyer-enc', toSite: 'jezero', toPos: [1000, 0], nowMs: clock.now }),
      (err) => err.status === 409 && err.message === reason,
    );
  }
  assert.deepEqual(detached, []);
  assert.equal(Boolean(world.v3.getMachineSnapshot('flyer-enc', clock.now).thing.inFlight), false);
  assert.equal(flights.getFlyerSummary('flyer-enc', clock.now).tanks.lox_kg, 1750);
  claims.clear();

  // Later on: the next refuel takes the boil-off owed first, so topping up cannot reset it away.
  // (Steps stay short of the world's next timer, which would refuse writes with 503.)
  const insulated = flights.getFlyerSpec('flyer-enc').insulated;
  const stepMs = 10 * 60_000;
  clock.now += stepMs;
  const owed = computeBoiloff({ loxKg: 1750, ch4Kg: 500, dtS: stepMs / 1000, insulated });
  assert.ok(owed.lox_lost_kg > 0 && owed.ch4_lost_kg > 0);
  const topped = flights.refuel({ owner: alice, flyerId: 'flyer-enc', sourceId: 'ref-enc', lox_kg: 100, ch4_kg: 10, nowMs: clock.now });
  assert.ok(Math.abs(topped.tanks.lox_kg - (owed.remaining_lox_kg + 100)) < 1e-9);
  assert.ok(Math.abs(topped.tanks.ch4_kg - (owed.remaining_ch4_kg + 10)) < 1e-9);

  // A second transfer at the same instant owes nothing more.
  const loaded = flights.loadCargo({ owner: alice, flyerId: 'flyer-enc', sourceId: 'ref-enc', cargo: { fluids: { water: 50 } }, nowMs: clock.now });
  assert.ok(Math.abs(loaded.current_wet_mass_kg - (flights.getFlyerSpec('flyer-enc').dry_mass_kg + 50 + topped.tanks.lox_kg + topped.tanks.ch4_kg)) < 1e-9);

  // A step on, loadCargo settles that step too.
  clock.now += stepMs;
  const step = computeBoiloff({ loxKg: topped.tanks.lox_kg, ch4Kg: topped.tanks.ch4_kg, dtS: stepMs / 1000, insulated });
  flights.loadCargo({ owner: alice, flyerId: 'flyer-enc', sourceId: 'ref-enc', cargo: { fluids: { water: 10 } }, nowMs: clock.now });
  const afterLoad = flights.getFlyerSummary('flyer-enc', clock.now);
  assert.ok(Math.abs(afterLoad.tanks.lox_kg - step.remaining_lox_kg) < 1e-9);
  assert.ok(Math.abs(afterLoad.tanks.ch4_kg - step.remaining_ch4_kg) < 1e-9);

  // And launch settles the next step before it burns: burn + boil-off + left = before.
  clock.now += stepMs;
  const preLaunch = computeBoiloff({ loxKg: afterLoad.tanks.lox_kg, ch4Kg: afterLoad.tanks.ch4_kg, dtS: stepMs / 1000, insulated });
  const launch = flights.launch({ owner: alice, flyerId: 'flyer-enc', toSite: 'jezero', toPos: [1000, 0], nowMs: clock.now });
  assert.ok(Math.abs(launch.remaining_lox_kg + launch.burn_lox_kg - preLaunch.remaining_lox_kg) < 1e-9);
  assert.ok(Math.abs(launch.remaining_ch4_kg + launch.burn_ch4_kg - preLaunch.remaining_ch4_kg) < 1e-9);
});

test('flyer-to-flyer refuel hydrates after restart and commits in one atomic transferStock transaction', async (t) => {
  const { clock, store, world, alice, buggy } = await setupWorld(t);

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  const refinery = make('ref-f2f', alice, buggy, { pos: [5, 0], time: clock.now, battery_Wh: 0 });
  refinery.state.stock = { oxygen: 10_000, methane: 3_000 };
  refinery.stock_mJ = { oxygen: 15_000_000_000, methane: 165_000_000_000 };

  const tanker = make('flyer-tanker', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  const receiver = make('flyer-receiver', alice, buggy, { pos: [8, 0], time: clock.now, battery_Wh: 0 });
  world.add([refinery, tanker, receiver], clock.now);

  // Initial manager refuels tanker and persists flight_state to world DB
  const mgr1 = makeFlightManager({ stage: world, store });
  mgr1.registerFlyer('flyer-tanker', makeFlyerDesign());
  mgr1.refuel({ owner: alice, flyerId: 'flyer-tanker', sourceId: 'ref-f2f', lox_kg: 3500, ch4_kg: 1000, nowMs: clock.now });

  // Simulate post-restart manager where startup siteThings hydration did NOT preload `flyer-tanker` into memory
  let transferStockCalls = 0;
  let relocateCalls = 0;
  let failNextTransfer = false;
  const wrappedStage = {
    ...world,
    v3: {
      ...world.v3,
      siteThings: () => [], // force lazy hydration via getMachineSnapshot(sourceId)
      transferStock(args) {
        transferStockCalls += 1;
        if (failNextTransfer) {
          failNextTransfer = false;
          throw new Error('simulated_db_503');
        }
        return world.v3.transferStock(args);
      },
      relocateMachine(args) {
        relocateCalls += 1;
        return world.v3.relocateMachine(args);
      },
    },
  };

  const mgr2 = makeFlightManager({ stage: wrappedStage, store });
  mgr2.registerFlyer('flyer-receiver', makeFlyerDesign());

  // Failed transaction must leave BOTH flyers untouched in memory (copy-then-commit)
  failNextTransfer = true;
  assert.throws(
    () => mgr2.refuel({ owner: alice, flyerId: 'flyer-receiver', sourceId: 'flyer-tanker', lox_kg: 1400, ch4_kg: 400, nowMs: clock.now }),
    /simulated_db_503/,
  );
  assert.equal(mgr2.getFlyerSummary('flyer-receiver', clock.now).tanks.lox_kg, 0);
  assert.equal(mgr2.getFlyerSummary('flyer-tanker', clock.now).tanks.lox_kg, 3500);

  // Successful flyer-to-flyer refuel executes in ONE single transferStock call (zero relocateMachine calls)
  transferStockCalls = 0;
  relocateCalls = 0;
  const res = mgr2.refuel({
    owner: alice,
    flyerId: 'flyer-receiver',
    sourceId: 'flyer-tanker',
    lox_kg: 1400,
    ch4_kg: 400,
    nowMs: clock.now,
  });
  assert.equal(transferStockCalls, 1, 'expected exactly one atomic transferStock transaction');
  assert.equal(relocateCalls, 0, 'flyer-to-flyer refuel must not issue separate persistFlyer calls');
  assert.equal(res.tanks.lox_kg, 1400);
  assert.equal(res.tanks.ch4_kg, 400);
  assert.equal(mgr2.getFlyerSummary('flyer-tanker', clock.now).tanks.lox_kg, 2100);
  assert.equal(mgr2.getFlyerSummary('flyer-tanker', clock.now).tanks.ch4_kg, 600);

  // Verify persisted snapshots in world DB reflect exact conserved tanks on both flyers
  const tankerSnap = world.v3.getMachineSnapshot('flyer-tanker', clock.now);
  const receiverSnap = world.v3.getMachineSnapshot('flyer-receiver', clock.now);
  assert.equal(tankerSnap.thing.state.v3_payload.flight_state.tanks.lox_kg, 2100);
  assert.equal(receiverSnap.thing.state.v3_payload.flight_state.tanks.lox_kg, 1400);
});

test('arrival landing re-check diverts when pad becomes occupied mid-flight and isolates per-flight errors', async (t) => {
  const { clock, store, world, alice, buggy } = await setupWorld(t);

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  world.land.grant(alice, 'jezero', { pos: [2000, 0], side_m: 200 });
  const refinery = make('ref-divert', alice, buggy, { pos: [5, 0], time: clock.now, battery_Wh: 0 });
  refinery.state.stock = { oxygen: 10_000, methane: 3_000 };

  const flyerA = make('flyer-divert-a', alice, buggy, { pos: [0, 0], time: clock.now, battery_Wh: 0 });
  const flyerB = make('flyer-divert-b', alice, buggy, { pos: [-5, 0], time: clock.now, battery_Wh: 0 });
  world.add([refinery, flyerA, flyerB], clock.now);

  let failRelocateForB = false;
  const wrappedStage = {
    ...world,
    v3: {
      ...world.v3,
      relocateMachine(args) {
        if (failRelocateForB && args.thingId === 'flyer-divert-b' && args.inFlight === false) {
          throw new Error('transient_503');
        }
        return world.v3.relocateMachine(args);
      },
    },
  };

  const flights = makeFlightManager({ stage: wrappedStage, store });
  flights.registerFlyer('flyer-divert-a', makeFlyerDesign());
  flights.registerFlyer('flyer-divert-b', makeFlyerDesign());

  flights.refuel({ owner: alice, flyerId: 'flyer-divert-a', sourceId: 'ref-divert', lox_kg: 1750, ch4_kg: 500, nowMs: clock.now });
  flights.refuel({ owner: alice, flyerId: 'flyer-divert-b', sourceId: 'ref-divert', lox_kg: 1750, ch4_kg: 500, nowMs: clock.now });

  const launchA = flights.launch({ owner: alice, flyerId: 'flyer-divert-a', toSite: 'jezero', toPos: [2000, 0], nowMs: clock.now });
  const launchB = flights.launch({ owner: alice, flyerId: 'flyer-divert-b', toSite: 'jezero', toPos: [2050, 0], nowMs: clock.now });

  // While flyerA is in flight, a fixed structure occupies its exact destination pad [2000, 0]!
  const blocker = make('pad-blocker', alice, buggy, { pos: [2000, 0], kind: 'placement', time: clock.now, battery_Wh: 0 });
  world.add([blocker], clock.now);

  // Fail flyerB landing transiently while flyerA arrives at a blocked pad
  failRelocateForB = true;
  clock.now = Math.max(launchA.arrives_at, launchB.arrives_at) + 100;
  const tick1 = flights.tickFlights(clock.now);

  // flyerA diverted cleanly to a nearby clear spot; flyerB remained active for retry (not stranded or lost!)
  assert.equal(tick1.completed.length, 1);
  assert.equal(tick1.completed[0].flyer_id, 'flyer-divert-a');
  assert.equal(tick1.completed[0].diverted, true);
  assert.notDeepEqual(tick1.completed[0].to_pos, [2000, 0]);
  const distFromPad = Math.hypot(tick1.completed[0].to_pos[0] - 2000, tick1.completed[0].to_pos[1]);
  assert.ok(distFromPad >= 4.9 && distFromPad <= 20.1, `expected nearby diversion within 5-20 m, got ${distFromPad} m`);
  assert.equal(tick1.active_count, 1);
  assert.equal(tick1.errors?.length, 1);
  assert.equal(tick1.errors[0].flyer_id, 'flyer-divert-b');

  // Once transient error clears, flyerB lands cleanly on the next tick!
  failRelocateForB = false;
  clock.now += 1000;
  const tick2 = flights.tickFlights(clock.now);
  assert.equal(tick2.completed.length, 1);
  assert.equal(tick2.completed[0].flyer_id, 'flyer-divert-b');
  assert.equal(tick2.active_count, 0);
  assert.deepEqual(world.v3.getMachineSnapshot('flyer-divert-b', clock.now).state.pos, [2050, 0]);
});
