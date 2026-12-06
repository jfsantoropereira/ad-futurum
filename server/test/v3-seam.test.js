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

// ---- Council round 1 regressions -----------------------------------------------

const refused = (status, code) => (error) => error?.status === status && error?.message === code;

async function openV3(t, dir, clock) {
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
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    world.close();
    store.close();
  };
  t.after(close);
  return { store, world, books, close };
}

async function setupV3(t) {
  const h = await harness(t, { start: EPOCH });
  const designs = { buggy: h.design('starter-buggy.json'), bank: h.design('battery-bank.json') };
  const alice = h.player('ALICE'), bob = h.player('BOB');
  const dir = h.dir;
  h.close();
  const clock = { now: EPOCH };
  const opened = await openV3(t, dir, clock);
  opened.world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 100 });
  opened.world.land.grant(bob, 'jezero', { pos: [200, 0], side_m: 50 });
  return { dir, clock, alice, bob, ...designs, ...opened };
}

const drain = (world) => { while (world.runTurn()) { /* to the clock */ } };
const clean = (books) => {
  const check = books.check();
  assert.deepEqual(check.violations, [], JSON.stringify(check.violations));
  assert.deepEqual(check.skipped, []);
  return check;
};

test('v3_payload survives a finished legacy go_to plan and a restart; views drop flight samples', async (t) => {
  const c = await setupV3(t);
  const { world, alice, clock } = c;
  world.add([make('pay-rover', alice, c.buggy, { pos: [0, 0], time: clock.now, battery_Wh: 500 })], clock.now);
  clock.now += 1000;
  world.v3.settleMachineDraw({ thingId: 'pay-rover', payload: {
    cargo: { lox_kg: 12 },
    flight_state: { tanks: { lox_kg: 120, ch4_kg: 35 }, active_flight: { flight_id: 'f-1', samples: [[0, 0, 0], [1, 2, 3]] } },
  } });

  // The stored thing keeps the samples; what everyone sees does not carry them.
  assert.equal(world.v3.getMachineSnapshot('pay-rover').thing.state.v3_payload.flight_state.active_flight.samples.length, 2);
  const seen = world.get('pay-rover', alice).thing.state.v3_payload;
  assert.equal(seen.flight_state.active_flight.flight_id, 'f-1');
  assert.equal(seen.flight_state.active_flight.samples, undefined);
  assert.equal(seen.flight_state.tanks.lox_kg, 120);

  world.command(alice, 'pay-rover', { kind: 'go_to', pos: [12, 0] });
  drain(world);
  // Mid-plan, the checkpoint keeps the payload too.
  clock.now += 2000;
  assert.equal(world.v3.getMachineSnapshot('pay-rover').thing.state.v3_payload.cargo.lox_kg, 12);
  for (let i = 0; i < 120 && world.v3.getMachineSnapshot('pay-rover').thing.plan?.length; i++) {
    clock.now += 5000;
    drain(world);
  }
  const done = world.v3.getMachineSnapshot('pay-rover');
  assert.ok(Math.abs(done.state.pos[0] - 12) < 0.5, `rover should have driven to x=12, at ${done.state.pos}`);
  assert.equal(done.thing.state.v3_payload.cargo.lox_kg, 12);
  assert.equal(done.thing.state.v3_payload.flight_state.tanks.ch4_kg, 35);

  c.close();
  const reopened = await openV3(t, c.dir, clock);
  const back = reopened.world.v3.getMachineSnapshot('pay-rover');
  assert.equal(back.thing.state.v3_payload.cargo.lox_kg, 12);
  assert.equal(back.thing.state.v3_payload.flight_state.active_flight.samples.length, 2);
});

test('transferStock refuses self transfers and busy things, and closes a finished plan before patching', async (t) => {
  const c = await setupV3(t);
  const { world, alice, clock } = c;
  world.add([
    make('xfer-a', alice, c.buggy, { pos: [0, 0], time: clock.now, battery_Wh: 500 }),
    make('xfer-b', alice, c.buggy, { pos: [5, 5], time: clock.now, battery_Wh: 500 }),
  ], clock.now);
  clock.now += 1000;
  assert.throws(() => world.v3.transferStock({ fromId: 'xfer-a', toId: 'xfer-a', fromPatch: { stock: { iron: 1 } } }), refused(400, 'same_thing'));

  world.command(alice, 'xfer-a', { kind: 'go_to', pos: [20, 0] });
  drain(world);
  clock.now += 1000;
  assert.ok(world.v3.getMachineSnapshot('xfer-a').thing.plan.some((s) => s.t1 > clock.now));
  assert.throws(() => world.v3.transferStock({ fromId: 'xfer-b', toId: 'xfer-a', toPatch: { stock: { iron: 1 } } }), refused(409, 'busy'));
  assert.throws(() => world.v3.transferStock({ fromId: 'xfer-a', fromPatch: { stock: { iron: 1 } } }), refused(409, 'busy'));

  // Let the plan end without its turn closing it: the patch closes it first and is kept.
  const plan = world.v3.getMachineSnapshot('xfer-a').thing.plan;
  clock.now = plan.at(-1).t1 + 1000;
  world.v3.transferStock({ fromId: 'xfer-b', toId: 'xfer-a', fromPatch: { stock: null }, toPatch: { stock: { iron: 2 } } });
  drain(world);
  clock.now += 5000;
  drain(world);
  const a = world.v3.getMachineSnapshot('xfer-a');
  assert.deepEqual(a.thing.state.stock, { iron: 2 });
  assert.ok(Math.abs(a.state.pos[0] - 20) < 0.5, `the finished drive stands, at ${a.state.pos}`);
  clean(c.books);
});

test('an airborne flyer refuses legacy commands, programs, drives and transfers until relocateMachine lands it', async (t) => {
  const c = await setupV3(t);
  const { world, alice, clock } = c;
  world.add([
    make('fly-1', alice, c.buggy, { pos: [0, 0], time: clock.now, battery_Wh: 500 }),
    make('fly-dock', alice, c.buggy, { pos: [8, 0], time: clock.now, battery_Wh: 500 }),
  ], clock.now);
  clock.now += 1000;
  world.v3.relocateMachine({ thingId: 'fly-1', inFlight: true });
  const launchedAt = clock.now;
  clock.now += 1000;
  assert.throws(() => world.command(alice, 'fly-1', { kind: 'go_to', pos: [10, 0] }), refused(409, 'in_flight'));
  assert.throws(() => world.program(alice, 'fly-1', [{ kind: 'go_to', pos: [10, 0] }]), refused(409, 'in_flight'));
  assert.throws(() => world.manualDrive(alice, 'fly-1', { pos: [1, 0], heading: 0, energy_J: 10 }), refused(409, 'in_flight'));
  assert.throws(() => world.v3.transferStock({ fromId: 'fly-dock', toId: 'fly-1', toPatch: { stock: { iron: 1 } } }), refused(409, 'in_flight'));
  assert.throws(() => world.v3.settleMachineDraw({ thingId: 'fly-1', mJ: 1000 }), refused(409, 'in_flight'));
  // The bubble's last checkpoint, ending at the launch, still settles.
  const last = world.v3.settleMachineDraw({ thingId: 'fly-1', mJ: 1000, tStartMs: launchedAt - 1000, tEndMs: launchedAt, allowInFlightBeforeMs: launchedAt });
  assert.equal(last.spent_mJ, 1000);

  clock.now += 1000;
  world.v3.relocateMachine({ thingId: 'fly-1', pos: [30, 0], inFlight: false });
  world.command(alice, 'fly-1', { kind: 'go_to', pos: [32, 0] });
  clean(c.books);
});

test('relocateMachine across sites keeps the books clean both ways and keeps the saved program across a restart', async (t) => {
  const c = await setupV3(t);
  const { world, alice, clock } = c;
  const program = [{ kind: 'go_to', pos: [14, 10] }];
  world.add([make('hop-1', alice, c.buggy, { pos: [10, 10], time: clock.now, battery_Wh: 500, program })], clock.now);
  clean(c.books);

  clock.now += 2000;
  world.v3.settleMachineDraw({ thingId: 'hop-1', kind: 'actuate', mJ: 250_000_000, ms: 2000, tStartMs: clock.now - 2000, tEndMs: clock.now });
  clean(c.books);

  clock.now += 3000;
  const before = world.v3.getMachineSnapshot('hop-1').battery_mJ;
  assert.ok(before > 0 && before < 500 * 3_600_000);
  world.v3.relocateMachine({ thingId: 'hop-1', toSite: 'korolev', pos: [25, -40], heading: 90, payload: { cargo: { ch4_kg: 3 } } });
  assert.equal(world.v3.getMachineSnapshot('hop-1').siteId, 'korolev');
  assert.equal(world.v3.getMachineSnapshot('hop-1').battery_mJ, before);
  const moved = (site, kind) => c.store.econ.meterRows(site).filter((row) => row.kind === kind).reduce((sum, row) => sum + row.mJ, 0);
  assert.equal(moved('jezero', 'relocate_out'), before);
  assert.equal(moved('korolev', 'relocate_in'), before);
  const there = clean(c.books);
  assert.equal(there.sites.korolev.verdict, 'clean');
  assert.equal(there.sites.jezero.verdict, 'clean');

  clock.now += 4000;
  world.v3.settleMachineDraw({ thingId: 'hop-1', kind: 'heat', mJ: 40_000_000, ms: 4000, tStartMs: clock.now - 4000, tEndMs: clock.now });
  clean(c.books);

  clock.now += 3000;
  world.v3.relocateMachine({ thingId: 'hop-1', toSite: 'jezero', pos: [12, 12] });
  assert.equal(world.v3.getMachineSnapshot('hop-1').siteId, 'jezero');
  clean(c.books);
  assert.deepEqual(world.get('hop-1', alice).program, program);

  c.close();
  const reopened = await openV3(t, c.dir, clock);
  const back = reopened.world.v3.getMachineSnapshot('hop-1');
  assert.equal(back.siteId, 'jezero');
  assert.deepEqual(back.state.pos, [12, 12]);
  assert.equal(back.thing.state.v3_payload.cargo.ch4_kg, 3);
  assert.deepEqual(reopened.world.get('hop-1', alice).program, program);
  clock.now += 1000;
  clean(reopened.books);
});

test('settleMachineDraw leaves idle machines unscheduled, refuses bank placements, holds voxel edits to the whole footprint and publishes them', async (t) => {
  const c = await setupV3(t);
  const { world, alice, clock } = c;
  world.add([
    make('idle-rover', alice, c.buggy, { pos: [10, 10], time: clock.now, battery_Wh: 500 }),
    make('alice-bank', alice, c.bank, { kind: 'placement', pos: [-20, -20], time: clock.now }),
  ], clock.now);
  clock.now += 1000;
  world.v3.settleMachineDraw({ thingId: 'idle-rover', kind: 'actuate', mJ: 5000, ms: 1000 });
  assert.equal(world.v3.getMachineSnapshot('idle-rover').thing.due, null);
  clock.now += 1000;
  assert.doesNotThrow(() => drain(world));

  assert.throws(() => world.v3.settleMachineDraw({ thingId: 'alice-bank', kind: 'heat', mJ: 5000, ms: 1000 }), refused(409, 'not_machine'));

  const ground = () => JSON.parse(world.voxelsText('jezero', [48, 0], 32)).chunks;
  const voxelsBefore = ground();
  const battery = world.v3.getMachineSnapshot('idle-rover').battery_mJ;
  // The centre is Alice's; the far edge is not. The whole footprint must be hers.
  const straddle = { op: 'dig', spec: { shape: 'box', min: [47, -0.5, 0], max: [52, 0.2, 0.5] } };
  const inside = { op: 'dig', spec: { shape: 'box', min: [40, -0.5, 0], max: [40.5, 0.2, 0.5] } };
  assert.throws(() => world.v3.settleMachineDraw({ thingId: 'idle-rover', mJ: 1000, voxelEdits: [inside, straddle] }), refused(403, 'forbidden'));
  assert.deepEqual(ground(), voxelsBefore);
  assert.equal(world.v3.getMachineSnapshot('idle-rover').battery_mJ, battery);

  const since = JSON.parse(world.changesText('jezero', 0)).seq ?? undefined;
  const dug = world.v3.settleMachineDraw({ thingId: 'idle-rover', mJ: 1000, voxelEdits: [inside] });
  assert.ok(dug.voxels.length > 0);
  const events = world.changes('jezero', since ?? 0).events;
  const voxelEvent = events.find((event) => event.voxels?.length);
  assert.ok(voxelEvent, 'the dig is published as a voxels event');
  assert.ok(Array.isArray(voxelEvent.box));
  assert.notDeepEqual(ground(), voxelsBefore);
  clean(c.books);
});

test('settleBubbleCheckpoint rolls back every machine and every chunk when a later machine is refused', async (t) => {
  const c = await setupV3(t);
  const { world, alice, clock } = c;
  world.add([
    make('bub-a', alice, c.buggy, { pos: [10, 10], time: clock.now, battery_Wh: 500 }),
    make('bub-b', alice, c.buggy, { pos: [20, 10], time: clock.now, battery_Wh: 500 }),
  ], clock.now);
  clock.now += 1000;
  const ground = () => JSON.parse(world.voxelsText('jezero', [10, 10], 16)).chunks;
  const voxelsBefore = ground(), rowsBefore = c.store.econ.meterRows('jezero').length;
  const battA = world.v3.getMachineSnapshot('bub-a').battery_mJ, battB = world.v3.getMachineSnapshot('bub-b').battery_mJ;
  const dig = { op: 'dig', actorId: 'bub-a', spec: { shape: 'box', min: [11, -0.5, 10], max: [11.5, 0.2, 10.5] } };
  // bub-b's pose is on Bob's plot: refused inside the transaction, after bub-a and the dig.
  assert.throws(() => world.v3.settleBubbleCheckpoint({
    entries: [
      { thingId: 'bub-a', kind: 'actuate', mJ: 30_000, ms: 1000, pos: [11, 10], payload: { soil_kg: 1 } },
      { thingId: 'bub-b', kind: 'actuate', mJ: 30_000, ms: 1000, pos: [200, 0] },
    ],
    voxelEdits: [dig],
  }), refused(409, 'blocked'));
  assert.deepEqual(ground(), voxelsBefore);
  assert.equal(world.v3.getMachineSnapshot('bub-a').battery_mJ, battA);
  assert.equal(world.v3.getMachineSnapshot('bub-b').battery_mJ, battB);
  assert.equal(world.v3.getMachineSnapshot('bub-a').thing.state.v3_payload, undefined);
  assert.deepEqual(world.v3.getMachineSnapshot('bub-a').state.pos, [10, 10]);
  assert.equal(c.store.econ.meterRows('jezero').length, rowsBefore);

  const ok = world.v3.settleBubbleCheckpoint({
    entries: [
      { thingId: 'bub-a', kind: 'actuate', mJ: 30_000, ms: 1000, pos: [11, 10], payload: { soil_kg: 1 } },
      { thingId: 'bub-b', kind: 'actuate', mJ: 20_000, ms: 1000, pos: [21, 10] },
    ],
    voxelEdits: [dig],
  });
  assert.deepEqual(ok.results.map((r) => [r.thingId, r.spent_mJ]), [['bub-a', 30_000], ['bub-b', 20_000]]);
  assert.ok(ok.voxels.length > 0);
  assert.notDeepEqual(ground(), voxelsBefore);
  assert.throws(() => world.v3.settleBubbleCheckpoint({ entries: [{ thingId: 'bub-a' }, { thingId: 'bub-a' }] }), refused(400, 'bad_input'));

  const patch = world.v3.getTerrainPatch('jezero', 11, 10, 2, 5);
  assert.equal(patch.heights.length, 25);
  assert.ok(patch.heights.some((h) => h < 0), 'the dug cell reads below the flat datum');
  assert.ok(patch.voxel_boxes.length > 0);
  clean(c.books);
});
