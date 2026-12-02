// An author acting on their own superseded or deleted design is told the truth,
// never that it belongs to another player (alignment REPORT.md C5).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeGame } from '../game.js';
import { openStore } from '../storage.js';

const crate = (side) => ({ format: 'adf/0', name: 'Crate', kind: 'structure', parts: [{ type: 'box', size: [side, side, side], material: 'aluminum' }] });

test('design_delete, design_publish and design_unpublish on the author\'s own superseded or deleted design (REPORT C5)', async (t) => {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-play-cargo-superseded-'));
  const store = openStore(dir, 7);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const game = makeGame(store, { emit() {} }, () => 'http://test');
  const author = store.createPlayer('Author'), other = store.createPlayer('Other');

  const first = game.save(author, crate(1));
  await game.publish(author, first.id, 'publish');
  await game.setCargo(author, first.id, { add: 1 }, 'any', 2);
  const second = game.save(author, crate(1.5));
  assert.notEqual(first.id, second.id);

  const refused = async (action) => {
    try { await action(); } catch (error) { return error; }
    assert.fail('expected a refusal');
  };
  for (const action of [() => game.remove(author, first.id), () => game.publish(author, first.id, 'publish')]) {
    const error = await refused(action);
    assert.equal(error.status, 409);
    assert.equal(error.message, 'design_superseded');
    assert.equal(error.field, 'id');
    assert.deepEqual(error.detail, { design_id: first.id, name: 'Crate', current_id: second.id, ships: [2], landed_ships: [], counts_in_quota: true });
    assert.match(error.reason, new RegExp(`earlier version of your design "Crate", replaced by ${second.id}`));
    assert.match(error.reason, /while your ship 2 carries it: unload it there to free it$/);
  }
  assert.match((await refused(() => game.publish(author, first.id, 'publish'))).reason, new RegExp(`cannot be published: publish ${second.id}`));
  // Unpublishing it is done: it was published when it was replaced.
  assert.equal((await game.publish(author, first.id, 'unpublish')).published, false);

  // Deleted while a ship carries it: the same truth under its own code.
  game.remove(author, second.id);
  await game.setCargo(author, first.id, { add: -1 }, 'any', 2);
  const third = game.save(author, crate(2));
  await game.setCargo(author, third.id, { add: 1 });
  game.remove(author, third.id);
  const deleted = await refused(() => game.remove(author, third.id));
  assert.equal(deleted.message, 'design_deleted');
  assert.deepEqual(deleted.detail, { design_id: third.id, name: 'Crate', current_id: null, ships: [1], landed_ships: [], counts_in_quota: true });
  assert.match(deleted.reason, /^you deleted this design "Crate"; it is kept, and counts in your quota, while your ship 1 carries it/);

  // Someone else's design still answers as before.
  const theirs = game.save(other, { ...crate(3), name: 'Their crate' });
  await game.publish(other, theirs.id, 'publish');
  assert.equal((await refused(() => game.remove(author, theirs.id))).message, 'Design belongs to another player');
});

test('a design in two pallet slots names its ship once; a landed ship is named apart and not told to unload (round 2, 4)', async (t) => {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-play-cargo-superseded-'));
  const store = openStore(dir, 7);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const game = makeGame(store, { emit() {} }, () => 'http://test');
  const author = store.createPlayer('Two Slots');
  const first = game.save(author, crate(1));
  await game.setManifestMode(author, 'pallets', 1);
  await game.setCargo(author, first.id, { add: 1 }, 0, 1);
  await game.setCargo(author, first.id, { add: 1 }, 1, 1);
  await game.setCargo(author, first.id, { add: 1 }, 'any', 3);
  const second = game.save(author, crate(1.5));
  // Ship 3 lands with it.
  const landed = store.ship(author.id, 3).id;
  store.transaction(() => store.recordShips(Date.now(), [{ ship_id: landed, owner: author, site: 'jezero', spot: 0, rect: [0, 0, 120, 120],
    things: [{ id: `land-${landed}-ship`, design_id: first.id, pos: [60, 60], heading: 0 }] }]));
  let error;
  try { game.remove(author, first.id); } catch (caught) { error = caught; }
  assert.equal(error.message, 'design_superseded');
  assert.deepEqual(error.detail, { design_id: first.id, name: 'Crate', current_id: second.id, ships: [1], landed_ships: [3], counts_in_quota: true });
  assert.equal(error.reason, `this is an earlier version of your design "Crate", replaced by ${second.id}; it is kept, and counts in your quota, ` +
    "while your ship 1 carries it: unload it there to free it; your landed ship 3 carried it, and a landed ship's hold stays as it landed");
  // Unloaded from ship 1: only the landed ship is left, and no unloading is advised.
  await game.setCargo(author, first.id, { qty: 0 }, 'any', 1);
  try { game.remove(author, first.id); } catch (caught) { error = caught; }
  assert.deepEqual(error.detail.ships, []);
  assert.doesNotMatch(error.reason, /unload/);
  assert.match(error.reason, /counts in your quota, because your landed ship 3 carried it/);
});
