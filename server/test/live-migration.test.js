// Runs the migration on a copy of the live database. The copy is made by hand
// (data/adf.db with its -wal and -shm) into ADF_LIVE_COPY; this test copies it
// again into its own temporary directory, so the copy itself is never changed.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixture, PASSWORD } from './fixture.js';

const LIVE = process.env.ADF_LIVE_COPY ?? '/tmp/adf-r2/stageb-data/live-copy';
const rows = (db, query) => db.prepare(query).all().map((row) => ({ ...row }));

test('a copy of the live database migrates in place, keeps everything and migrates once', {
  skip: !existsSync(path.join(LIVE, 'adf.db')) && `no live copy in ${LIVE}`,
}, async (t) => {
  const f = await fixture(t, { manual: true });
  const data = path.join(f.dir, 'data');
  await mkdir(data);
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(path.join(LIVE, 'adf.db' + suffix))) await copyFile(path.join(LIVE, 'adf.db' + suffix), path.join(data, 'adf.db' + suffix));
  }
  let db = new DatabaseSync(path.join(data, 'adf.db'));
  const players = rows(db, 'SELECT id, name, key_hash, site, has_ship FROM players ORDER BY id');
  const designs = rows(db, 'SELECT id, json FROM designs ORDER BY id');
  const owners = rows(db, 'SELECT * FROM design_owners ORDER BY owner_id, design_id');
  const manifest = rows(db, 'SELECT * FROM manifest ORDER BY player_id, design_id');
  const founder = players.find(({ name }) => name === 'FOUNDER')?.id;
  db.close();
  assert.ok(players.length > 0);

  const check = () => {
    db = new DatabaseSync(path.join(data, 'adf.db'), { readOnly: true });
    try {
      assert.deepEqual(rows(db, 'PRAGMA foreign_key_check'), []);
      assert.deepEqual(rows(db, 'PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
      // Every old column of every player is as it was, but the legacy balance, which is cleared.
      assert.deepEqual(rows(db, 'SELECT id, name, key_hash, site, has_ship FROM players WHERE created_via IS NULL ORDER BY id'), players);
      assert.deepEqual(rows(db, 'SELECT id FROM players WHERE balance_J <> 0'), []);
      // Designs are content-addressed and nothing was deleted.
      const after = new Map(rows(db, 'SELECT id, json FROM designs').map(({ id, json }) => [id, json]));
      for (const { id, json } of designs) assert.equal(after.get(id), json);
      // Ownership rows of players are untouched; the founder's may be re-seeded.
      const ownersAfter = rows(db, 'SELECT * FROM design_owners ORDER BY owner_id, design_id');
      assert.deepEqual(ownersAfter.filter(({ owner_id }) => owner_id !== founder), owners.filter(({ owner_id }) => owner_id !== founder));
      for (const row of owners) assert.ok(ownersAfter.some((o) => o.owner_id === row.owner_id && o.design_id === row.design_id));
      // One ship 1 per player that had a ship, same destination, same cargo.
      const ships = rows(db, 'SELECT account_id, number, site, mode, version, created_via FROM ships WHERE number = 1 ORDER BY account_id');
      // Ships 2 and 3 are granted to everyone who had a ship, bound where ship 1 is.
      assert.deepEqual(rows(db, `SELECT account_id, number, site, created_via FROM ships WHERE number > 1 ORDER BY account_id, number`),
        players.filter(({ has_ship }) => has_ship).flatMap(({ id, site }) => [2, 3].map((number) => ({ account_id: id, number, site, created_via: 'grant' }))));
      const shipped = players.filter(({ has_ship }) => has_ship);
      assert.deepEqual(ships.map(({ account_id, number, site, created_via }) => ({ account_id, number, site, created_via })),
        shipped.map(({ id, site }) => ({ account_id: id, number: 1, site, created_via: 'legacy' })));
      const cargo = rows(db, `SELECT s.account_id AS player_id, c.design_id, c.slot, c.qty FROM ship_cargo c
        JOIN ships s ON s.id = c.ship_id ORDER BY s.account_id, c.design_id`);
      assert.deepEqual(cargo, manifest.map((row) => ({ slot: -1, ...row })));
      // Every old key is now a legacy agent key of the same player.
      const keys = rows(db, 'SELECT account_id, key_hash, legacy FROM agent_keys ORDER BY account_id');
      assert.deepEqual(keys, players.filter(({ key_hash }) => key_hash)
        .map(({ id, key_hash }) => ({ account_id: id, key_hash, legacy: 1 })));
      assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM sessions'), [{ n: 0 }]);
      assert.equal(players.find(({ name }) => name === 'FOUNDER')?.has_ship ?? 0, 0);
    } finally { db.close(); }
  };

  await f.start();
  check();
  const world = await f.json('/api/world');
  assert.equal(world.players, players.filter(({ has_ship }) => has_ship).length);
  // Only ships with cargo are counted.
  assert.equal(world.ships.jezero + world.ships.korolev, new Set(manifest.map(({ player_id }) => player_id)).size);
  await f.close();
  await f.start();
  check();
  // Old names stay taken; new accounts work beside them.
  for (const { name } of players) await f.json('/api/auth/signup', { method: 'POST', body: { name, password: PASSWORD } }, 409);
  await f.signup('After Migration');
});
