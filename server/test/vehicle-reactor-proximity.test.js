// Vehicles have no reactor radiation proximity restriction: they only collide
// with a reactor's physical hull (`physical_radius_m`), while placements,
// land claims, and charging reach keep the full reactor `structure_radius_m`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { machineModel } from '../../shared/sim/model.js';
import { makeDesign } from '../input.js';
import { LAND } from '../world-land.js';
import '../v3/mount.js';
import { EPOCH, harness, make } from './world-fixture.js';

function addAdf0Digger(store, owner) {
  const raw = {
    format: 'adf/0',
    name: 'Legacy Sprout Digger',
    kind: 'vehicle',
    parts: [
      { type: 'box', size: [1.8, 0.25, 0.95], pos: [0, 0.68, 0], material: 'steel', shell: 0.003 },
      { type: 'wheel', radius: 0.4, width: 0.3, motor_w: 1200, steer: true, pos: [0.65, 0.4, 0.72], mirror: 'z' },
      { type: 'wheel', radius: 0.4, width: 0.3, motor_w: 1200, pos: [-0.65, 0.4, 0.72], mirror: 'z' },
      { type: 'battery', chem: 'lfp', size: [0.6, 0.18, 0.7], pos: [0.45, 0.9, 0] },
      { type: 'hopper', size: [0.85, 0.5, 0.9], pos: [-0.45, 1.06, 0], material: 'aluminum', shell: 0.004 },
      { type: 'scoop', width: 0.8, depth: 0.08, motor_w: 500, pos: [1.38, 0.3, 0], material: 'steel' },
      { type: 'box', size: [0.5, 0.06, 0.06], pos: [1.1, 0.5, 0.32], rot: [0, 0, -28], material: 'steel', mirror: 'z' },
      { type: 'computer', size: [0.14, 0.16, 0.5], pos: [0.82, 0.89, 0] },
      { type: 'starlink', size: [0.45, 0.3], pos: [0.4, 1.12, 0] },
      { type: 'cylinder', radius: 0.02, height: 0.14, pos: [0.4, 1.05, 0], material: 'aluminum' },
    ],
  };
  const data = makeDesign(raw);
  store.transaction(() => store.putDesign(owner.id, data, true));
  return data;
}

test('adf/0 vehicle drives and digs inside a reactor radiation keep-out zone, but still collides with the reactor physical hull', async (t) => {
  const h = await harness(t);
  const alice = h.player('alice');
  const reactorDesign = h.design('reactor-unit.json');
  const diggerDesign = addAdf0Digger(h.store, alice);
  const reactorSpec = machineModel(reactorDesign.stats, reactorDesign);
  assert.ok(reactorSpec.structure_radius_m >= 100, `expected large reactor keep-out, got ${reactorSpec.structure_radius_m}`);
  assert.ok(reactorSpec.physical_radius_m < 10, `expected small reactor physical hull, got ${reactorSpec.physical_radius_m}`);

  h.plot(alice, [0, 0], 120);
  h.add(
    make('rx', alice, reactorDesign, { kind: 'placement', pos: [0, 0] }),
    // Place rover well inside the 200 m radiation keep-out, outside physical hull.
    make('rov', alice, diggerDesign, { pos: [-30, 0] }),
  );
  // Reactor still reports its full radiation keep-out on its placement view.
  assert.equal(h.world.get('rx').thing.keep_out_m, Math.round(reactorSpec.structure_radius_m * 100) / 100);

  // 1. Driving past the reactor inside its radiation disc (from [-30, 0] to [30, 12], clearing physical hull).
  h.world.command(alice, 'rov', { kind: 'go_to', pos: [30, 12] });
  await h.until(() => h.world.get('rov').thing.status === 'stopped', 5 * 60_000, 1000);
  const afterDrive = h.world.get('rov').thing;
  assert.equal(h.status('rov'), 'stopped/done', `expected drive inside reactor keep-out to finish, got ${h.status('rov')}`);
  assert.ok(Math.hypot(afterDrive.state.pos[0] - 30, afterDrive.state.pos[1] - 12) < 1,
    `expected rover at [30, 12], got ${JSON.stringify(afterDrive.state.pos)}`);

  // 2. Digging inside the radiation disc (at [14..18, 14..18], inside 200 m keep-out, outside physical hull).
  h.world.command(alice, 'rov', { kind: 'dig', from: [14, 14], to: [18, 18], depth_m: 0.25 });
  await h.until(() => h.world.get('rov').thing.status === 'stopped', 10 * 60_000, 2000);
  const afterDig = h.world.get('rov').thing;
  assert.ok(['stopped/done', 'stopped/full'].includes(h.status('rov')),
    `expected dig inside reactor keep-out to succeed, got ${h.status('rov')}`);
  assert.ok(afterDig.state.soil[0] + afterDig.state.soil[1] > 0, 'expected excavated soil inside radiation zone');

  // 3. Driving into the reactor's physical hull center [0, 0] is STILL blocked.
  h.world.command(alice, 'rov', { kind: 'go_to', pos: [0, 0] });
  await h.until(() => h.world.get('rov').thing.status === 'stopped', 60_000, 1000);
  const hitHull = h.world.get('rov').thing;
  assert.equal(hitHull.status, 'stopped');
  assert.equal(hitHull.reason, 'no_path');
  assert.equal(hitHull.detail?.blocker, 'rx');
  assert.ok(hitHull.detail?.keep_out_m < 10, `expected physical hull keep_out_m in routeDetail, got ${hitHull.detail?.keep_out_m}`);
});

test('adf/1 v3 settleBubbleCheckpoint allows vehicles inside reactor radiation keep-out but blocks physical hull', async (t) => {
  const h = await harness(t);
  const alice = h.player('alice');
  const reactorDesign = h.design('reactor-unit.json');
  const buggyDesign = h.shipped('starter-buggy.json');

  h.add(
    make('rx', alice, reactorDesign, { kind: 'placement', pos: [0, 0] }),
    make('rov', alice, buggyDesign, { pos: [35, 0] }),
  );

  // Settle a checkpoint at [20, 0] (inside 200 m radiation keep-out, outside ~3.5 m physical hull).
  const ok = h.world.v3.settleBubbleCheckpoint({
    entries: [{
      siteId: 'jezero',
      thingId: 'rov',
      t0: EPOCH,
      t: EPOCH + 1000,
      kind: 'actuate',
      mJ: 1000,
      ms: 1000,
      pos: [20, 0],
      heading: 180,
    }],
  });
  assert.deepEqual(ok.results[0].thing.state.pos, [20, 0]);

  // Attempting to settle inside the reactor's physical hull [0, 0] MUST still throw 409 blocked.
  assert.throws(() => h.world.v3.settleBubbleCheckpoint({
    entries: [{
      siteId: 'jezero',
      thingId: 'rov',
      t0: EPOCH + 1000,
      t: EPOCH + 2000,
      kind: 'actuate',
      mJ: 1000,
      ms: 1000,
      pos: [0, 0],
      heading: 180,
    }],
  }), (err) => err?.status === 409 && err?.message === 'blocked');
});

test('land claims still enforce full reactor radiation keep-out', async (t) => {
  const h = await harness(t, { land: { ...LAND, claims_per_ship: 2 } });
  const alice = h.player('alice');
  const bob = h.player('bob');
  const reactorDesign = h.design('reactor-unit.json');

  h.plot(bob, [400, 0], 120);
  h.add(make('rx', alice, reactorDesign, { kind: 'placement', pos: [0, 0] }));

  // Bob tries to claim land at [40..60, -10..10] — outside physical hull, inside 200 m radiation keep-out.
  assert.throws(() => h.world.land.claim(bob, 'jezero', {
    from: [40, -10],
    to: [60, 10],
  }), (err) => err?.status === 409 && err?.message === 'keep_out');
});
