import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

test('world.v3 settles actuate/heat draws + voxel edits atomically with clean books and supports cross-site relocation', async (t) => {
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
    mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(),
    meter: runtime.meter, owed: runtime.bankFloor, timers: runtime.timers, socket: runtime.socket,
    lessor: runtime.lessor, delivery: runtime.delivery, energyDelivery: runtime.energyDelivery,
    ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  const books = makeBooks(store.econ, world);
  let closed1 = false;
  t.after(() => { if (!closed1) { world.close(); store.close(); } });

  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  world.add([make('v3-rover-1', alice, buggy, { pos: [10, 10], time: clock.now, battery_Wh: 500 })], clock.now);

  const snap0 = world.v3.getMachineSnapshot('v3-rover-1');
  assert.equal(snap0.siteId, 'jezero');
  assert.equal(snap0.battery_mJ, 500 * 3600000);

  // Settle an actuation draw + voxel dig atomically (H3)
  clock.now += 1000;
  const r1 = world.v3.settleMachineDraw({
    thingId: 'v3-rover-1',
    kind: 'actuate',
    mJ: 120_000,
    ms: 1000,
    tStartMs: EPOCH,
    tEndMs: clock.now,
    pos: [11.5, 10.2],
    heading: 15,
    payload: { soil_kg: 4.2 },
    voxelEdits: [{ op: 'dig', spec: { shape: 'box', min: [11.0, -0.5, 10.0], max: [11.5, 0.2, 10.5] } }],
  });
  assert.equal(r1.spent_mJ, 120_000);
  assert.equal(r1.battery_mJ, snap0.battery_mJ - 120_000);
  assert.ok(r1.voxels.length > 0);

  // Settle a thermal survival heater draw (Orch 3 kind='heat')
  clock.now += 2000;
  const r2 = world.v3.settleMachineDraw({
    thingId: 'v3-rover-1',
    kind: 'heat',
    mJ: 80_000,
    ms: 2000,
    tStartMs: EPOCH + 1000,
    tEndMs: clock.now,
  });
  assert.equal(r2.spent_mJ, 80_000);
  assert.equal(r2.battery_mJ, snap0.battery_mJ - 200_000);

  // Books must be 100% clean (0 violations) with actuate & heat metered
  const check = books.check();
  assert.deepEqual(check.violations, []);
  assert.equal(check.sites.jezero.verdict, 'clean');

  // Verify meter rows exist for both 'actuate' and 'heat'
  const kinds = new Map(store.econ.meterRows('jezero').map((row) => [row.kind, row.mJ]));
  assert.equal(kinds.get('actuate'), 120_000);
  assert.equal(kinds.get('heat'), 80_000);

  // Cross-site relocation (Jezero -> Korolev) for Orch 4 flyers + restart persistence (C3)
  clock.now += 5000;
  const moved = world.v3.relocateMachine({
    thingId: 'v3-rover-1',
    toSite: 'korolev',
    pos: [25, -40],
    heading: 90,
    inFlight: false,
    payload: { flight_state: { tanks: { lox_kg: 120, ch4_kg: 35 } } },
  });
  assert.equal(moved.thing.site, 'korolev');
  assert.deepEqual(moved.state.pos, [25, -40]);
  assert.equal(world.v3.getMachineSnapshot('v3-rover-1').siteId, 'korolev');
  assert.equal(world.v3.siteThings('jezero').some((x) => x.thing.id === 'v3-rover-1'), false);
  assert.equal(world.v3.siteThings('korolev').some((x) => x.thing.id === 'v3-rover-1'), true);

  // H4: A subsequent settleMachineDraw payload must merge into v3_payload rather than wiping flight_state
  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 150 });
  clock.now += 1000;
  world.v3.settleMachineDraw({
    thingId: 'v3-rover-1',
    kind: 'actuate',
    mJ: 10_000,
    ms: 1000,
    tStartMs: clock.now - 1000,
    tEndMs: clock.now,
    payload: { soil_kg: 2.5 },
  });
  const afterMerge = world.v3.getMachineSnapshot('v3-rover-1');
  assert.equal(afterMerge.thing.state.v3_payload.soil_kg, 2.5);
  assert.equal(afterMerge.thing.state.v3_payload.flight_state.tanks.lox_kg, 120);

  // C3: Close and reopen store + world from SQLite and prove relocation + payload persisted!
  closed1 = true;
  world.close();
  store.close();
  const store2 = openStore(dir, 7);
  const runtime2 = makeMarketRuntime(store2.econ);
  const world2 = await makeWorld(store2, providers, {
    mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(),
    meter: runtime2.meter, owed: runtime2.bankFloor, timers: runtime2.timers, socket: runtime2.socket,
    lessor: runtime2.lessor, delivery: runtime2.delivery, energyDelivery: runtime2.energyDelivery,
    ownerChanged: runtime2.ownerChanged,
  });
  runtime2.attach(world2);
  t.after(() => { world2.close(); store2.close(); });

  const reopened = world2.v3.getMachineSnapshot('v3-rover-1');
  assert.equal(reopened.siteId, 'korolev');
  assert.deepEqual(reopened.state.pos, [25, -40]);
  assert.equal(reopened.thing.state.v3_payload.flight_state.tanks.lox_kg, 120);
  assert.equal(reopened.thing.state.v3_payload.soil_kg, 2.5);
});
