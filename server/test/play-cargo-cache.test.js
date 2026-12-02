// The expected landing spots are kept between changes, and every change that can
// move them is seen: plots in the world, direct store writes, design stats, other
// connections; and one store's designs never answer for another's (review round 2, 1).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { expectedSpots, landingSites } from '../landing.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { DESIGN_STATS_VERSION } from '../../shared/design.js';
import { root } from './fixture.js';

async function seeded(t) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-play-cargo-cache-'));
  const store = openStore(dir, 7);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  seedSeason0(store, path.join(root, 'content/season0'));
  return { store, file: path.join(dir, 'adf.db') };
}
const rectAt = ([x, z]) => [x - 60, z - 60, x + 60, z + 60];

test('a plot made, changed, lapsed and made again in the world moves the expected spots (1b)', async (t) => {
  const { store } = await seeded(t);
  const bank = store.seededDesign('battery-bank.json').id;
  const player = store.createPlayer('Spotter'), owner = store.createPlayer('Claimer');
  const ship = store.ship(player.id, 1).id;
  store.transaction(() => store.setCargo(ship, bank, -1, 1));
  const spots = landingSites().spots.jezero;
  const first = expectedSpots(store).get(ship).spot;
  // The owner's name is padded so that every claim's JSON has the same length.
  const parcel = (id, spot) => {
    const out = { id, site: 'jezero', owner: { id: owner.id, name: 'Claimer' }, kind: 'claim', rect: rectAt(spots[spot]), created: 1 };
    out.owner.name += ' '.repeat(80 - JSON.stringify(out).length + 'Claimer'.length + 120);
    return out;
  };
  // A claim on the expected spot: the ship moves on.
  store.transaction(() => store.stage.writeParcel(parcel('claim-a', first)));
  const moved = expectedSpots(store).get(ship).spot;
  assert.notEqual(moved, first);
  // It lapses and another claim of the same length takes its row, on the spot the ship moved to.
  store.transaction(() => store.stage.removeParcel('claim-a'));
  store.transaction(() => store.stage.writeParcel(parcel('claim-b', moved)));
  assert.equal(JSON.stringify(parcel('claim-a', first)).length, JSON.stringify(parcel('claim-b', moved)).length);
  assert.equal(expectedSpots(store).get(ship).spot, first);
  // Changed in place, same length: moved back to the first spot.
  store.transaction(() => store.stage.writeParcel(parcel('claim-b', first)));
  assert.equal(expectedSpots(store).get(ship).spot, moved);
});

test('direct store writes of cargo and destination are seen without a version bump (1c)', async (t) => {
  const { store } = await seeded(t);
  const bank = store.seededDesign('battery-bank.json').id;
  const [a, b] = ['First', 'Second'].map((name) => store.createPlayer(name));
  const shipA = store.ship(a.id, 1).id, shipB = store.ship(b.id, 1).id;
  store.transaction(() => store.setCargo(shipB, bank, -1, 1));
  const alone = expectedSpots(store).get(shipB).spot;
  store.transaction(() => store.setCargo(shipA, bank, -1, 1));
  const behind = expectedSpots(store).get(shipB).spot;
  assert.notEqual(behind, alone, 'the earlier sign-up takes the first spot');
  store.transaction(() => store.setShipSite(a.id, 1, 'korolev'));
  assert.equal(expectedSpots(store).get(shipB).spot, alone);
});

test('a design whose stored stats become invalid, written by another connection, leaves the expected spots; another store is not answered from this one (1a)', async (t) => {
  const one = await seeded(t), two = await seeded(t);
  const bank = one.store.seededDesign('battery-bank.json').id;
  assert.equal(two.store.seededDesign('battery-bank.json').id, bank);
  const hold = (store) => {
    const player = store.createPlayer('Holder'), ship = store.ship(player.id, 1).id;
    store.transaction(() => store.setCargo(ship, bank, -1, 1));
    return ship;
  };
  const shipOne = hold(one.store), shipTwo = hold(two.store);
  assert.ok(expectedSpots(one.store).get(shipOne));
  // The second store's row for the same design says it is invalid.
  const db = new DatabaseSync(two.file);
  db.prepare('UPDATE design_stats SET stats_json = ? WHERE design_id = ? AND version = ?').run('{"ok":false,"errors":["test"]}', bank, DESIGN_STATS_VERSION);
  db.close();
  assert.equal(expectedSpots(two.store).has(shipTwo), false, 'nothing landable in the second store');
  assert.ok(expectedSpots(one.store).get(shipOne), 'the first store is unchanged');
  // And in the first store, once its own row says so.
  const db1 = new DatabaseSync(one.file);
  db1.prepare('UPDATE design_stats SET stats_json = ? WHERE design_id = ? AND version = ?').run('{"ok":false,"errors":["test"]}', bank, DESIGN_STATS_VERSION);
  db1.close();
  assert.equal(expectedSpots(one.store).has(shipOne), false);
});
