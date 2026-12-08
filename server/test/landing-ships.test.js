import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SHIPS } from '../account-store.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';

const rows = (db, query) => db.prepare(query).all().map((row) => ({ ...row }));
const box = (name) => ({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] });

// The shape live databases have: ship numbers checked against two.
function downgrade(file, keep) {
  const db = new DatabaseSync(file);
  db.exec('BEGIN IMMEDIATE');
  db.exec(`DELETE FROM ship_cargo WHERE ship_id IN (SELECT id FROM ships WHERE ${keep});
    DELETE FROM ships WHERE ${keep};`);
  db.exec(`
    CREATE TABLE ships_old (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES players(id),
      number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 2), site TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'bay' CHECK (mode IN ('bay', 'pallets')),
      version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, created_via TEXT NOT NULL,
      UNIQUE (account_id, number)
    ) STRICT;
    INSERT INTO ships_old SELECT id, account_id, number, site, mode, version, created_at, created_via FROM ships;
    CREATE TABLE ship_cargo_old (
      ship_id TEXT NOT NULL REFERENCES ships_old(id), design_id TEXT NOT NULL REFERENCES designs(id),
      slot INTEGER NOT NULL CHECK (slot >= -1), qty INTEGER NOT NULL,
      PRIMARY KEY (ship_id, design_id, slot)
    ) STRICT;
    INSERT INTO ship_cargo_old SELECT * FROM ship_cargo;
    DROP TABLE ship_cargo; DROP TABLE ships;
    ALTER TABLE ships_old RENAME TO ships; ALTER TABLE ship_cargo_old RENAME TO ship_cargo;
    CREATE INDEX ships_by_time ON ships(created_at);
    CREATE INDEX ship_cargo_by_design ON ship_cargo(design_id);
    DROP TABLE IF EXISTS landings; DROP TABLE IF EXISTS landing_windows;
  `);
  db.exec('COMMIT');
  assert.ok(rows(db, "SELECT sql FROM sqlite_master WHERE name = 'ships'")[0].sql.includes('BETWEEN 1 AND 2)'));
  db.close();
}

test('three ships for every account: the old table is rebuilt once, keeping every ship, hold and setting', async (t) => {
  assert.equal(SHIPS.max, 3);
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-ships-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'adf.db');

  let store = openStore(dir, 7);
  const one = store.createPlayer('One Ship'), two = store.createPlayer('Two Ships');
  const design = makeDesign(box('Hold test'));
  store.transaction(() => {
    store.putDesign(one.id, design);
    const a = store.ship(one.id, 1).id, b = store.ship(two.id, 1).id, c = store.ship(two.id, 2).id;
    store.setCargo(a, design.id, -1, 4);
    store.setManifestMode(c, 'pallets');
    store.setCargo(c, design.id, 3, 2);
    store.setShipSite(two.id, 2, 'korolev');
    store.bumpManifest(c);
  });
  store.close();
  downgrade(file, `number = 3 OR (account_id = '${one.id}' AND number = 2)`);

  const db = new DatabaseSync(file, { readOnly: true });
  const ships = rows(db, 'SELECT * FROM ships ORDER BY account_id, number');
  const cargo = rows(db, 'SELECT * FROM ship_cargo ORDER BY ship_id, design_id, slot');
  const players = rows(db, 'SELECT * FROM players ORDER BY id');
  db.close();
  assert.equal(ships.length, 3);

  for (let start = 0; start < 2; start++) {
    store = openStore(dir, 7);
    store.close();
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      assert.deepEqual(rows(after, 'PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
      assert.deepEqual(rows(after, 'PRAGMA foreign_key_check'), []);
      assert.ok(rows(after, "SELECT sql FROM sqlite_master WHERE name = 'ships'")[0].sql.includes('BETWEEN 1 AND 3)'));
      assert.deepEqual(rows(after, "SELECT \"table\" FROM pragma_foreign_key_list('ship_cargo') WHERE \"from\" = 'ship_id'"), [{ table: 'ships' }]);
      const now = rows(after, 'SELECT * FROM ships ORDER BY account_id, number');
      // The old ships are exactly as they were (plus salvo defaults); the new ones are empty, in the bay, bound where ship 1 is.
      for (const old of ships) assert.deepEqual(now.find(({ id }) => id === old.id), { salvo: 1, status: 'loading', launched_at: null, lands_at: null, ...old });
      const added = now.filter(({ id }) => !ships.some((old) => old.id === id));
      assert.deepEqual(added.map(({ account_id, number, site, mode, version, created_via }) => [account_id, number, site, mode, version, created_via]).sort(),
        start ? [] : [[one.id, 2, 'jezero', 'bay', 0, 'grant'], [one.id, 3, 'jezero', 'bay', 0, 'grant'], [two.id, 3, 'jezero', 'bay', 0, 'grant']].sort());
      assert.deepEqual(rows(after, 'SELECT * FROM ship_cargo ORDER BY ship_id, design_id, slot'), cargo);
      assert.deepEqual(rows(after, 'SELECT * FROM players ORDER BY id'), players);
      ships.push(...added);
      assert.equal(now.length, 6);
    } finally { after.close(); }
  }

  // New accounts have all three from the start; the store still refuses a fourth.
  store = openStore(dir, 7);
  t.after(() => store.close());
  const fresh = store.createPlayer('Fresh Pilot');
  assert.deepEqual(store.ships(fresh.id).map(({ number, pieces }) => [number, pieces]), [[1, 0], [2, 0], [3, 0]]);
  assert.throws(() => store.transaction(() => store.setCargo('nope', design.id, -1, 1)), /FOREIGN KEY/);
  // Linking a provider no longer gives a ship.
  assert.deepEqual(store.transaction(() => store.link(fresh.id, 'fake', 'fresh-subject', Date.now())), { linked: true });
  assert.equal(store.ships(fresh.id).length, 3);
});
