// Shared set-up for the Mars world tests: a flat site on a clock the test steps by hand.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { billOfMaterials } from '../../shared/design.js';
import { SINTER } from '../../shared/sim/soil.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { parseAreas } from '../world-land.js';
import { makeWorld, newThing } from '../world.js';
import { root } from './fixture.js';

export const EPOCH = 1800000000000;
export const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, version: 'test-flat' };
export const closedCut = { ...flat, version: 'closed-cut',
  heightAt: (x, z) => Math.min(0, 1.5 * Math.max(0, Math.abs(x) - 3, Math.abs(z) - 3) - 0.7) };
export const exhibit = (rect = [-10000, -10000, 10000, 10000]) => {
  const [x, z, right, far] = rect;
  const polygon = [[x, z], [right, z], [right, far], [x, far]];
  return new Map([['jezero', parseAreas([{ id: 'test', kind: 'district', polygon }], 'jezero')]]);
};
export const forever = (steps) => [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps }];

export async function temp(t, prefix = 'adf-world-test-') {
  const parent = process.env.DATA_DIR ?? path.join(root, 'data');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A vehicle in the adf/0 format where there is one: the engine plans those itself, so a test needs no
// physics worker. The Season 0 vehicles are adf/1 and wait for one. Everything else is the Season 0 file.
export function designFile(file) {
  const legacy = path.join(root, 'server/test/fixtures/adf0', file);
  return existsSync(legacy) ? legacy : path.join(root, 'content/season0', file);
}

export const addDesign = (store, owner, file, change) => putDesign(store, owner, designFile(file), change);
/** The Season 0 file itself, adf/1 or not: for tests in which it does not have to drive or dig. */
export const addShipped = (store, owner, file, change) => putDesign(store, owner, path.join(root, 'content/season0', file), change);

function putDesign(store, owner, file, change) {
  const raw = JSON.parse(readFileSync(file));
  change?.(raw);
  const data = makeDesign(raw);
  store.transaction(() => store.putDesign(owner.id, data, true));
  return data;
}

// A test sink on the writer's SQLite connection. A second connection cannot
// write in the world transaction or exercise rollback and process death.
export function openMeteredStore(dir, onMeter) {
  const exec = DatabaseSync.prototype.exec;
  let connection;
  DatabaseSync.prototype.exec = function (sql) {
    connection ??= this;
    return exec.call(this, sql);
  };
  let store;
  try { store = openStore(dir, 7); }
  finally { DatabaseSync.prototype.exec = exec; }
  connection.exec(`
    CREATE TABLE IF NOT EXISTS engine_test_meter (
      site TEXT, owner_id TEXT, thing_id TEXT, sol INTEGER, kind TEXT, mJ INTEGER, ms INTEGER,
      PRIMARY KEY(site, thing_id, sol, kind, owner_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engine_test_charges (
      thing_id TEXT, t0 INTEGER, json TEXT, PRIMARY KEY(thing_id, t0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engine_test_deliveries (
      giver_id TEXT, time INTEGER, json TEXT, PRIMARY KEY(giver_id, time)
    ) STRICT
  `);
  const add = connection.prepare(`
    INSERT INTO engine_test_meter VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET mJ = mJ + excluded.mJ, ms = ms + excluded.ms
  `);
  const log = connection.prepare('INSERT INTO engine_test_charges VALUES (?, ?, ?)');
  const deliver = connection.prepare('INSERT INTO engine_test_deliveries VALUES (?, ?, ?)');
  const meter = (rows, charges = [], deliveries = [], bankMoves) => {
    assert.ok(connection.isTransaction);
    for (const row of rows) add.run(row.site, row.owner_id, row.thing_id, row.sol, row.kind, row.mJ, row.ms);
    for (const charge of charges) log.run(charge.thing_id, charge.t0, JSON.stringify(charge));
    for (const row of deliveries) deliver.run(row.giver_id, row.time, JSON.stringify(row));
    return onMeter?.(rows, charges, deliveries, bankMoves);
  };
  return { store, meter, connection };
}

const deadlineStores = new WeakMap();
export function deadlineRows(connection) {
  const existing = deadlineStores.get(connection);
  if (existing) return existing;
  connection.exec(`CREATE TABLE IF NOT EXISTS engine_test_deadlines (
    id TEXT PRIMARY KEY, time INTEGER NOT NULL, fired INTEGER, json TEXT NOT NULL
  ) STRICT`);
  const add = connection.prepare('INSERT INTO engine_test_deadlines VALUES (?, ?, NULL, ?)');
  const next = connection.prepare('SELECT id, time FROM engine_test_deadlines WHERE fired IS NULL ORDER BY time, id');
  const fire = connection.prepare('UPDATE engine_test_deadlines SET fired = ? WHERE id = ?');
  const get = connection.prepare('SELECT json FROM engine_test_deadlines WHERE id = ?');
  const all = connection.prepare('SELECT id, time, fired FROM engine_test_deadlines ORDER BY time, id');
  const rows = {
    add: (id, time, data) => add.run(id, time, JSON.stringify(data)),
    next(skip) {
      if (!skip) return next.get() ?? null;
      for (const row of next.iterate()) if (!skip(row.id, row.time)) return row;
      return null;
    },
    fire: (id, time) => { fire.run(time, id); return JSON.parse(get.get(id).json); },
    all: () => all.all().map((row) => ({ ...row })),
  };
  deadlineStores.set(connection, rows);
  return rows;
}

export function meteredRows(db) {
  return db.prepare('SELECT * FROM engine_test_meter ORDER BY site, thing_id, sol, kind, owner_id').all();
}

export function readMeter(dir) {
  const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
  try { return meteredRows(db); } finally { db.close(); }
}

export const deliveryOffer = { m3: 1, tag: { kind: 'delivery', id: 1, soil: 'any', m3: 1 } };

export function readDeliveries(dir) {
  const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
  try { return db.prepare('SELECT json FROM engine_test_deliveries ORDER BY time, giver_id').all().map(({ json }) => JSON.parse(json)); }
  finally { db.close(); }
}

export async function harness(t, { provider = flat, dir, start = EPOCH, onTurn, auto = false, withMeter = false, onMeter, ...options } = {}) {
  let time = start, store, world, connection;
  const providers = new Map([['jezero', provider], ['korolev', provider]]);
  const close = () => {
    world?.close();
    store?.close();
    store = null;
    world = null;
  };
  t.after(close);
  dir ??= await temp(t);
  const open = async (at = time) => {
    time = at;
    const opened = withMeter ? openMeteredStore(dir, onMeter) : { store: openStore(dir, 7) };
    ({ store, connection } = opened);
    world = await makeWorld(store, providers, { mode: 'open', auto, ...(!auto && { now: () => time }), onTurn,
      devPlacement: true, areas: new Map(), meter: opened.meter, ...options });
  };
  async function at(to = time) {
    assert.ok(to >= time);
    time = to;
    while (world.runTurn()) await yieldTurn();
  }
  await open();
  const h = {
    dir, open, close, at, get time() { return time; }, set time(value) { time = value; },
    get store() { return store; }, get world() { return world; }, get connection() { return connection; },
    get founder() { return store.ensureFounder(); },
    player: (name) => store.createPlayer(name, 'hash-' + name),
    design: (file, change) => addDesign(store, store.ensureFounder(), file, change),
    /** The vehicle players have, adf/1. It charges, discharges, transfers and builds here; to drive or dig it waits for a physics worker. */
    shipped: (file, change) => addShipped(store, store.ensureFounder(), file, change),
    /** A plot for an owner, as a landed ship would give. */
    plot: (owner, pos, side_m = 120) => world.land.grant(owner, 'jezero', { pos, side_m }).parcel,
    add: (...things) => world.add(things.flat(), time),
    status: (id) => { const { thing } = world.get(id); return thing.status + '/' + (thing.reason ?? ''); },
    /** Step the clock until `done(h)` or for `limit` ms. Returns the time taken. */
    async until(done, limit, step = 5000) {
      const from = time;
      while (time - from < limit && !done()) await at(time + step);
      return time - from;
    },
  };
  return h;
}

export const make = (id, owner, design, fields = {}) => newThing({
  id, owner, design_id: design.id, name: id, site: 'jezero',
  pos: [0, 0], battery_Wh: design.stats.perf.battery_Wh, time: EPOCH, ...fields,
});

/** Soil in the ground and in every hopper: the sum never changes. */
export function soilBalance(h) {
  let ground = 0, hoppers = 0;
  // The stored tiles hold what was folded at the last clean stop or batch; ask the world for the rest.
  h.close();
  const db = new DatabaseSync(path.join(h.dir, 'adf.db'), { readOnly: true });
  // Two things take soil out of the count: sintering, which packs it into a
  // denser slab (the surface settles by the difference), and feed bins, which use it up.
  let settled = 0, fed = 0;
  for (const { json } of db.prepare('SELECT json FROM site_tiles').all()) {
    const { cells, surface = [] } = JSON.parse(json);
    for (let i = 0; i < cells.length; i += 3) ground += cells[i + 1] * 0.0625;
    for (let i = 0; i < surface.length; i += 4) if (surface[i + 2] === 2) settled += surface[i + 3] * (SINTER.density / 1500 - 1) * 0.0625;
  }
  for (const { json } of db.prepare('SELECT json FROM things').all()) {
    const thing = JSON.parse(json);
    hoppers += thing.state.soil[0] + thing.state.soil[1];
    fed += thing.fed ?? 0;
  }
  db.close();
  return { ground, hoppers, settled, fed, sum: ground + hoppers + settled + fed };
}

/** Everything the world has stored, for comparing two runs. */
export function digest(dir, { loose = false } = {}) {
  const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
  const names = new Map(db.prepare('SELECT id, name FROM players').all().map((r) => [r.id, r.name]));
  let events = db.prepare('SELECT seq, time, thing_id, public_json FROM site_events ORDER BY seq').all();
  const things = db.prepare('SELECT t.id, t.due, t.json, p.json program FROM things t LEFT JOIN thing_programs p ON p.id = t.id ORDER BY t.id').all();
  const tiles = db.prepare('SELECT site, tx, tz, json FROM site_tiles ORDER BY site, tx, tz').all();
  const parcels = db.prepare('SELECT id, json FROM world_parcels ORDER BY json').all();
  const metered = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'engine_test_meter'").get();
  const meter = metered ? meteredRows(db) : [];
  const charges = metered ? db.prepare('SELECT json FROM engine_test_charges ORDER BY thing_id, t0').all() : [];
  const deliveries = metered ? db.prepare('SELECT json FROM engine_test_deliveries ORDER BY time, giver_id').all() : [];
  db.close();
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const text = (row) => {
    let s = JSON.stringify(row).replace(uuid, (u) => names.get(u) ?? 'U');
    if (loose) s = s.replace(/(plan_seq[\\"]+:)\d+/g, '$10').replace(/^\{"seq":\d+/, '{"seq":0');
    return s;
  };
  let rows = events.map(text);
  if (loose) {
    // Ignore the numbering: order by time, thing and content.
    const order = events.map((e, i) => [e.time, e.thing_id ?? '', rows[i]]);
    order.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
    rows = order.map((entry) => entry[2]);
  }
  // Meter rows that differ only by owner must be sorted after normalising the owner IDs.
  return { events: rows, things: things.map(text), tiles: tiles.map(text), parcels: parcels.map(text), meter: meter.map(text).sort(),
    charges: charges.map(text), deliveries: deliveries.map(text) };
}

export function sameDigest(a, b, label, keys = ['events', 'things', 'tiles', 'meter', 'charges']) {
  for (const key of keys) {
    assert.equal(a[key].length, b[key].length, `${label}: ${key} count`);
    for (let i = 0; i < a[key].length; i++) {
      if (a[key][i] === b[key][i]) continue;
      let j = 0;
      while (a[key][i][j] === b[key][i][j]) j++;
      assert.fail(`${label}: ${key}[${i}] differs at ${j}: …${a[key][i].slice(Math.max(0, j - 80), j + 60)} | …${b[key][i].slice(Math.max(0, j - 20), j + 60)}`);
    }
  }
}

export function stockFor(design, multiplier = 1) {
  const raw = typeof design?.json === 'string' ? JSON.parse(design.json) : design;
  const bom = design?.stats?.manufacturability ?? billOfMaterials(raw);
  assert.ok(bom?.isru_fabricable, `design ${design?.name ?? design?.id ?? ''} is not ISRU-fabricable`);
  const out = {};
  for (const [k, kg] of Object.entries(bom.feedstocks_kg ?? {})) {
    if (kg > 0) out[k] = kg * multiplier;
  }
  return out;
}

export function stockThing(thing, design, { multiplier = 1, mJ = 0 } = {}) {
  const req = stockFor(design, multiplier);
  const stock = { ...(thing.state.stock ?? {}) };
  for (const [k, kg] of Object.entries(req)) stock[k] = (stock[k] ?? 0) + kg;
  thing.state.stock = stock;
  if (mJ > 0) {
    const entries = Object.entries(req);
    const totalKg = entries.reduce((s, [, kg]) => s + kg, 0);
    const stock_mJ = { ...(thing.stock_mJ ?? {}) };
    let given = 0;
    for (let i = 0; i < entries.length; i++) {
      const [k, kg] = entries[i];
      const share = i === entries.length - 1 ? mJ - given : Math.floor(mJ * (kg / totalKg));
      if (share > 0) {
        stock_mJ[k] = (stock_mJ[k] ?? 0) + share;
        given += share;
      }
    }
    thing.stock_mJ = stock_mJ;
  }
  return thing;
}
