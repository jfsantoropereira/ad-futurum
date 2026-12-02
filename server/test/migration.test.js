import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DESIGN_STATS_VERSION } from '../../shared/design.js';
import { makeKey } from '../auth.js';
import { makeDesign } from '../input.js';
import { makeGame } from '../game.js';
import { openStore } from '../storage.js';
import { fixture, sample } from './fixture.js';

test('old ship cargo, keys and destinations survive migration and a second startup', async (t) => {
  const f = await fixture(t, { manual: true });
  const data = path.join(f.dir, 'data');
  await mkdir(data);
  const filename = path.join(data, 'adf.db');
  const { token, keyHash } = makeKey();
  const { id, json, stats } = makeDesign({ ...sample, name: 'Legacy rover' });
  const before = new DatabaseSync(filename);
  before.exec(`
    CREATE TABLE players (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      key_hash TEXT UNIQUE, balance_J REAL NOT NULL, site TEXT NOT NULL,
      has_ship INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE designs (id TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
    CREATE TABLE design_owners (
      owner_id TEXT NOT NULL REFERENCES players(id), design_id TEXT NOT NULL REFERENCES designs(id),
      name TEXT NOT NULL, published INTEGER NOT NULL, updated_at TEXT NOT NULL, active INTEGER NOT NULL,
      PRIMARY KEY (owner_id, design_id)
    ) STRICT;
    CREATE TABLE manifest (
      player_id TEXT NOT NULL REFERENCES players(id), design_id TEXT NOT NULL REFERENCES designs(id),
      qty INTEGER NOT NULL, PRIMARY KEY (player_id, design_id)
    ) STRICT;
    CREATE INDEX manifest_by_design ON manifest(design_id);
  `);
  before.prepare('INSERT INTO players VALUES (?, ?, ?, ?, ?, 1)').run('player', 'Legacy', keyHash, 42, 'korolev');
  before.prepare('INSERT INTO designs VALUES (?, ?)').run(id, json);
  before.prepare('INSERT INTO design_owners VALUES (?, ?, ?, 0, ?, 0)').run('player', id, stats.name, new Date().toISOString());
  before.prepare('INSERT INTO manifest VALUES (?, ?, ?)').run('player', id, 2);
  before.close();

  await f.start();
  const migrated = new DatabaseSync(filename, { readOnly: true });
  assert.equal(migrated.prepare('SELECT version FROM design_stats WHERE design_id = ?').get(id), undefined);
  const manifest = await f.json('/api/manifest', { token });
  assert.ok(migrated.prepare('SELECT version FROM design_stats WHERE design_id = ?').get(id).version > 0);
  migrated.close();
  assert.equal(manifest.mode, 'bay');
  assert.equal(manifest.version, 0);
  assert.equal(manifest.ship.site, 'korolev');
  assert.deepEqual(manifest.items.map(({ design_id, qty }) => [design_id, qty]), [[id, 2]]);
  assert.equal(manifest.placements.length, 2);
  assert.equal(manifest.cost_J, stats.cost_J * 2);
  assert.ok(manifest.fits);
  const me = await f.json('/api/me', { token });
  assert.equal(me.balance_J, undefined);
  assert.equal(me.auth, 'legacy');
  assert.equal(me.mcp.key, token);
  assert.deepEqual(me.ships.map(({ number, site, pieces }) => [number, site, pieces]), [[1, 'korolev', 2], [2, 'korolev', 0], [3, 'korolev', 0]]);
  await f.close();
  await f.start();
  assert.deepEqual(await f.json('/api/manifest', { token }), manifest);

  const db = new DatabaseSync(filename, { readOnly: true });
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  // The old table stays as a frozen copy; ship 1 holds the live cargo.
  const row = db.prepare('SELECT * FROM manifest').get();
  assert.deepEqual({ ...row }, { player_id: 'player', design_id: id, slot: -1, qty: 2 });
  const cargo = db.prepare('SELECT s.number, s.account_id, c.design_id, c.slot, c.qty FROM ship_cargo c JOIN ships s ON s.id = c.ship_id').all();
  assert.deepEqual(cargo.map((r) => ({ ...r })), [{ number: 1, account_id: 'player', design_id: id, slot: -1, qty: 2 }]);
  // The legacy balance was never money: the economy's migration clears it.
  assert.equal(db.prepare('SELECT balance_J FROM players WHERE id = ?').get('player').balance_J, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM design_owners WHERE design_id = ?').get(id).count, 1);
  // Two starts made the three ships and one legacy key, and copied the cargo once.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ships').get().n, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ship_cargo').get().n, 1);
  assert.deepEqual({ ...db.prepare('SELECT account_id, key_hash, legacy FROM agent_keys').get() }, { account_id: 'player', key_hash: keyHash, legacy: 1 });
  db.close();
  // A change after deploy is not overwritten by the frozen table on the next start.
  await f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: id, qty: 1 } });
  await f.close();
  await f.start();
  assert.equal((await f.json('/api/manifest', { token })).items[0].qty, 1);
});

test('full manifests and design lists reuse stored stats and refresh stale rows one at a time', async (t) => {
  const f = await fixture(t, { manual: true });
  const data = path.join(f.dir, 'data');
  await mkdir(data);
  const db = new DatabaseSync(path.join(data, 'adf.db'));
  t.after(() => db.close());
  const events = { emit() {} };
  let store = openStore(data, 7);
  t.after(() => store.close());
  let game = makeGame(store, events);
  const player = store.createPlayer('Cargo tester');
  const saved = [];
  for (let k = 0; k < 4; k++) {
    const design = { name: `Plates ${k}`, parts: Array.from({ length: 600 }, (_, i) => {
      const rot = [i * 0.3, i * 0.7, i * 0.11 + k * 1e-6];
      return {
        type: 'box', material: 'insulation', size: [0.5, 0.002, 0.5], rot,
        stowed: { pos: [0, 0.0001, 0], rot: [rot[0] + 0.01, rot[1], rot[2]] },
      };
    }) };
    // The former server accepted larger documents. Exercise their read path
    // by writing these legacy rows before opening the newer service.
    const { id, json, stats } = makeDesign(design);
    store.transaction(() => store.putDesign(player.id, { id, json, stats }));
    const entry = { id, stats };
    await game.setCargo(player, entry.id, { qty: 1 });
    saved.push(entry);
  }
  const manifest = await game.manifest(player);
  const query = { limit: '100' };
  const list = await game.list(query, player);
  const statsRow = db.prepare('SELECT * FROM design_stats WHERE design_id = ?');
  for (const { id, stats } of saved) {
    const persisted = statsRow.get(id);
    assert.equal(persisted.version, DESIGN_STATS_VERSION);
    assert.deepEqual(JSON.parse(persisted.stats_json), stats);
    assert.deepEqual(JSON.parse(persisted.summary_json).cargo.hull, stats.states.stowed.hull);
  }

  store.close();
  store = openStore(data, 7);
  game = makeGame(store, events);
  const refresh = store.refreshDesignStats;
  store.refreshDesignStats = () => assert.fail('A current row should never be recomputed');
  assert.deepEqual(await game.manifest(player), manifest);
  assert.deepEqual(await game.list(query, player), list);
  const { can_ship, cannot_ship, keep_out_m, ...gotStats } = (await game.get(saved[0].id, player)).stats;
  assert.deepEqual(gotStats, saved[0].stats);

  const stale = db.prepare("UPDATE design_stats SET version = ?, stats_json = '{}', summary_json = '{}' WHERE design_id = ?");
  for (const { id } of saved) stale.run(DESIGN_STATS_VERSION - 1, id);
  const refreshed = [];
  let newTurn = true;
  store.refreshDesignStats = (id) => {
    assert.ok(newTurn, 'Each recomputation should give other requests a turn');
    newTurn = false;
    setImmediate(() => { newTurn = true; });
    refresh(id);
    refreshed.push(id);
  };
  game = makeGame(store, events);
  const loading = Promise.all([game.manifest(player), game.list(query, player)]);
  assert.deepEqual(refreshed, []);
  assert.deepEqual(await loading, [manifest, list]);
  assert.deepEqual(refreshed.toSorted(), saved.map(({ id }) => id).toSorted());
});
