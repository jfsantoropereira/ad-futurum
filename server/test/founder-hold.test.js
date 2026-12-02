// Founder mode on a database that has run in open mode: nobody's machine but
// FOUNDER's plans, moves or changes the ground; the others are held where they
// stand, kept, and go on when the mode is open again.
import assert from 'node:assert/strict';
import test from 'node:test';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { addDesign, EPOCH, flat, make, temp } from './world-fixture.js';

test('founder mode holds other owners\' machines where they stand and open mode lets them go on', async (t) => {
  const dir = await temp(t);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  let time = EPOCH, store, world;
  const open = async (mode) => {
    store = openStore(dir, 7);
    world = await makeWorld(store, providers, { auto: false, now: () => time, areas: new Map(), devPlacement: true, mode });
  };
  const close = () => { world.close(); store.close(); };
  const run = async (until) => { time = until; while (world.runTurn()) { /* to the end of the turn */ } };
  t.after(() => { try { close(); } catch { /* closed */ } });

  await open('open');
  const founder = store.ensureFounder(), player = store.createPlayer('Held Rover', 'held-hash');
  const design = addDesign(store, founder, 'starter-buggy.json');
  world.land.grant(player, 'jezero', { pos: [-300, 0] });
  world.add([
    make('driving', player, design, { pos: [0, 20], program: [{ kind: 'go_to', pos: [200, 20] }] }),
    make('founders', founder, design, { pos: [0, 40], program: [{ kind: 'go_to', pos: [30, 40] }] }),
  ], time);
  // `driving` sets off and is under way when the server stops.
  await run(EPOCH + 1);
  await run(EPOCH + 20000);
  const read = (id) => world.get(id).state.pos;
  assert.equal(world.get('driving').thing.status, 'running');
  const underWay = read('driving');
  assert.ok(underWay[0] > 1, 'driving has moved: ' + underWay);
  // A drive queued just before the server stops has not been planned yet.
  world.add([make('queued', player, design, { program: [{ kind: 'go_to', pos: [30, 0] }] })], time);
  assert.equal(world.get('queued').thing.status, 'waiting');
  close();

  await open('founder');
  for (const id of ['queued', 'driving']) {
    const { thing } = world.get(id);
    assert.equal(thing.status, 'stopped', id);
    assert.equal(thing.reason, 'founder_only', id);
    assert.equal(thing.plan_seq, null, id);
  }
  const heldAt = read('driving');
  assert.ok(Math.abs(heldAt[0] - underWay[0]) < 5, `held where it stood: ${heldAt} against ${underWay}`);
  // Kept, program and all: its owner can still read what it was told.
  assert.deepEqual(world.get('queued', player).program, [{ kind: 'go_to', pos: [30, 0] }]);
  assert.throws(() => world.program(player, 'queued', [{ kind: 'go_to', pos: [5, 0] }]), { message: 'founder_only' });
  await run(EPOCH + 300000);
  assert.deepEqual(read('queued'), [0, 0]);
  assert.deepEqual(read('driving'), heldAt);
  assert.equal(world.get('queued').thing.status, 'stopped');
  // FOUNDER's machine works as before.
  assert.deepEqual(read('founders').map(Math.round), [30, 40]);
  // However a machine of someone else's comes to be scheduled, its turn holds it.
  world.add([make('late', player, design, { pos: [0, 60], program: [{ kind: 'go_to', pos: [30, 60] }] })], time);
  await run(EPOCH + 360000);
  assert.deepEqual(read('late'), [0, 60]);
  assert.equal(world.get('late').thing.reason, 'founder_only');
  // A restart in founder mode leaves them as they are.
  close();
  await open('founder');
  assert.equal(world.get('driving').thing.reason, 'founder_only');
  await run(EPOCH + 400000);
  assert.deepEqual(read('driving'), heldAt);
  close();

  await open('open');
  assert.notEqual(world.get('queued').thing.reason, 'founder_only');
  await run(EPOCH + 401000);
  await run(EPOCH + 700000);
  assert.deepEqual(read('queued').map(Math.round), [30, 0]);
  assert.deepEqual(read('driving').map(Math.round), [200, 20]);
  assert.deepEqual(read('late').map(Math.round), [30, 60]);
});
