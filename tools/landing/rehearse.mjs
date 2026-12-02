// Rehearses slice 2's landing on a copy of a live backup, never on the original.
//   node tools/landing/rehearse.mjs <backup.db> <work dir>
// Copies the backup into <work dir>/adf.db, then: the ships migration alone
// (migrateAccounts, as storage.js runs it), test cargo in the five players'
// ship 1 (published founder designs plus one design whose stats are invalid),
// the plan, and the landing job against a stand-in world that only records
// plots. Prints the checks before and after.
import { copyFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeAccountStore, migrateAccounts } from '../../server/account-store.js';
import { loadSpots, makeLanding, planLanding, describeCargo } from '../../server/landing.js';
import { DESIGN_STATS_VERSION } from '../../shared/design.js';

const [source, dir] = process.argv.slice(2);
if (!source || !dir) throw new Error('usage: rehearse.mjs <backup.db> <work dir>');
const file = path.resolve(dir, 'adf.db');
if (path.resolve(source) === file) throw new Error('the copy must not be the backup');
mkdirSync(dir, { recursive: true });
for (const suffix of ['', '-wal', '-shm']) if (existsSync(file + suffix)) rmSync(file + suffix);
copyFileSync(source, file);

const db = new DatabaseSync(file);
const statements = new Map();
const sql = (query) => statements.get(query) ?? statements.set(query, db.prepare(query)).get(query);
const transaction = (fn) => {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; } catch (error) { db.exec('ROLLBACK'); throw error; }
};
const all = (query, ...args) => sql(query).all(...args).map((row) => ({ ...row }));
const digest = (rows) => createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
const tables = () => all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(({ name }) => name);
function checks(label) {
  const counts = Object.fromEntries(tables().map((name) => [name, sql(`SELECT COUNT(*) AS n FROM "${name}"`).get().n]));
  const out = {
    integrity_check: all('PRAGMA integrity_check').map((r) => r.integrity_check).join(' '),
    foreign_key_check: all('PRAGMA foreign_key_check').length,
    counts,
    players: digest(all('SELECT * FROM players ORDER BY id')),
    designs: digest(all('SELECT * FROM designs ORDER BY id')),
    design_stats: digest(all('SELECT * FROM design_stats ORDER BY design_id')),
    design_owners: digest(all('SELECT * FROM design_owners ORDER BY owner_id, design_id')),
  };
  console.log(`\n== ${label}`);
  console.log(JSON.stringify(out, null, 1));
  return out;
}

const before = checks('before (the copy as backed up)');
const shipsBefore = all('SELECT * FROM ships ORDER BY id');
const ddl = () => sql("SELECT sql FROM sqlite_master WHERE name = 'ships'").get().sql.match(/BETWEEN 1 AND \d/)[0];
console.log('ships check:', ddl());

// 1. The ships migration, twice, as two starts of the server would run it.
transaction(() => migrateAccounts(db, sql));
transaction(() => migrateAccounts(db, sql));
checks('after the ships migration (run twice)');
console.log('ships check:', ddl());
console.log('ship rows kept exactly:', shipsBefore.every((old) => JSON.stringify(all('SELECT * FROM ships WHERE id = ?', old.id)[0]) === JSON.stringify(old)));
console.log('ships per account:', JSON.stringify(all(`SELECT p.name, group_concat(s.number || ':' || s.created_via, ' ') AS ships
  FROM players p JOIN ships s ON s.account_id = p.id GROUP BY p.id ORDER BY p.rowid`)));

// 2. Test cargo. Founder designs as published; one design whose stored stats fail.
const founder = (name) => sql(`SELECT o.design_id FROM design_owners o JOIN players p ON p.id = o.owner_id
  WHERE p.name = 'FOUNDER' AND o.name = ? AND o.active = 1 AND o.published = 1`).get(name).design_id;
const bank = founder('Battery bank'), solar = founder('Solar array'), vehicle = founder('Pup');
const broken = { id: 'badbadbad000', json: JSON.stringify({ format: 'adf/0', name: 'Rehearsal broken', kind: 'structure', parts: [] }) };
const players = all("SELECT rowid AS signup, id, name FROM players WHERE has_ship = 1 ORDER BY rowid");
const cargo = {
  [players[0].name]: [[bank, -1, 1], [solar, -1, 2], [vehicle, -1, 1]],
  [players[1].name]: [[broken.id, -1, 1]],
  [players[2].name]: [[bank, -1, 1], [broken.id, -1, 1], [vehicle, -1, 2]],
  [players[3].name]: [[bank, 0, 2], [solar, 1, 1], [vehicle, 2, 1]],
  [players[4].name]: [[solar, -1, 2], [vehicle, -1, 3]],
};
transaction(() => {
  sql('INSERT INTO designs VALUES (?, ?)').run(broken.id, broken.json);
  sql('INSERT INTO design_stats VALUES (?, ?, ?, ?)').run(broken.id, DESIGN_STATS_VERSION,
    JSON.stringify({ ok: false, errors: ['parts must be a non-empty array'] }), JSON.stringify({ name: 'Rehearsal broken', kind: 'structure' }));
  for (const player of players) {
    const ship = sql('SELECT id FROM ships WHERE account_id = ? AND number = 1').get(player.id).id;
    for (const [design, slot, qty] of cargo[player.name]) {
      sql('INSERT INTO ship_cargo VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET qty = excluded.qty').run(ship, design, slot, qty);
    }
  }
});
console.log('\ncargo (ship 1 of each):', JSON.stringify(Object.fromEntries(Object.entries(cargo).map(([name, rows]) =>
  [name, rows.map(([d, slot, qty]) => `${qty}x ${d === bank ? 'bank' : d === solar ? 'solar' : d === vehicle ? 'Pup' : 'broken'}@${slot}`)]))));

// 3. The plan, from the store as server/landing.js reads it.
const accounts = makeAccountStore(sql, transaction);
const store = {
  ...accounts, transaction,
  world: () => ({ window: sql('SELECT closes_at FROM world WHERE season = 1').get() }),
  seededDesign: (seed) => sql('SELECT design_id AS id FROM seed_designs WHERE file = ?').get(seed),
  stage: {
    design: (id) => { const row = sql('SELECT json FROM designs WHERE id = ?').get(id); return row && JSON.parse(row.json); },
    designStats: (id, version) => { const row = sql('SELECT stats_json FROM design_stats WHERE design_id = ? AND version = ?').get(id, version); return row && JSON.parse(row.stats_json); },
  },
};
const spots = loadSpots();
const closesAt = store.world().window.closes_at, closes = Date.parse(closesAt);
const plans = [];
const world = {
  plots: new Set(),
  landShips(plan) {
    plans.push(plan);
    const landed = [], skipped = [];
    for (const { ship_id } of plan.landings) (this.plots.has(ship_id) ? skipped : landed).push(ship_id), this.plots.add(ship_id);
    return { landed, skipped };
  },
};
const landing = makeLanding({ store, world, env: { ADF_LANDING: 'on' }, spots, clock: () => closes });
const plan = landing.plan();
const name = new Map(players.map((p) => [p.id, p.name]));
const shipName = new Map(all('SELECT id, account_id, number FROM ships').map((s) => [s.id, `${name.get(s.account_id)}#${s.number}`]));
const designName = new Map(all('SELECT design_id, name FROM design_owners').map((r) => [r.design_id, r.name]));
console.log(`\n== plan (time ${new Date(plan.time).toISOString()})`);
for (const l of plan.landings) {
  console.log(`${shipName.get(l.ship_id)} -> ${l.site} spot ${l.spot} ${JSON.stringify(spots[l.site][l.spot])} rect ${JSON.stringify(l.rect)}`);
  for (const t of l.things) console.log(`   ${t.id.replace(l.ship_id, '<ship>')}  ${designName.get(t.design_id) ?? t.design_id}  ${JSON.stringify(t.pos)}`);
}
console.log('empty:', plan.empty.map((id) => shipName.get(id)).join(', '));
console.log('waiting:', plan.waiting.map((id) => shipName.get(id)).join(', ') || '(none)');
console.log('kept in the hold:', JSON.stringify(plan.kept.map(({ ship_id, design_id, n, reason }) => `${shipName.get(ship_id)} n=${n} ${designName.get(design_id) ?? design_id} ${reason}`)));
// The same plan from rows read in another order.
const input = accounts.landingInput(), starshipId = store.seededDesign('starship.json').id;
const reversed = describeCargo(store, [starshipId, ...input.cargo.map(({ design_id }) => design_id)]);
const again = planLanding({ time: closes, ships: input.ships.toReversed(), cargo: input.cargo.toReversed(), landed: input.landed, spots,
  designs: new Map([...reversed].reverse()), starship: { design_id: starshipId, radius_m: reversed.get(starshipId).radius_m } });
console.log('same plan from reversed rows:', JSON.stringify(again) === JSON.stringify(plan));

// 4. The job against the stand-in world: once, then again.
const first = landing.run(), second = landing.run();
console.log('\nrun 1:', first.status, 'landed', first.landed.length, '| run 2:', second.status, '| world calls:', plans.length);
console.log('landings rows:', JSON.stringify(all('SELECT ship_id, site, spot, plot_id, time FROM landings ORDER BY time, plot_id')
  .map((r) => ({ ...r, ship_id: shipName.get(r.ship_id) }))));
console.log('pinned (world_designs) has every landed design:', plan.landings.every((l) => l.things.every((t) => sql('SELECT 1 FROM world_designs WHERE design_id = ?').get(t.design_id))));

const after = checks('after cargo, plan and landing records');
const same = (key) => before[key] === after[key] ? 'unchanged' : 'CHANGED';
console.log('\nplayers:', same('players'), '| design_owners:', same('design_owners'));
const added = all('SELECT id FROM designs ORDER BY id').map(({ id }) => id).filter((id) => id !== broken.id);
console.log('designs other than the one added for the test:', digest(all('SELECT * FROM designs WHERE id <> ? ORDER BY id', broken.id)) === before.designs ? 'unchanged' : 'CHANGED', `(${added.length} rows)`);
console.log('design_stats other than the added one:', digest(all('SELECT * FROM design_stats WHERE design_id <> ? ORDER BY design_id', broken.id)) === before.design_stats ? 'unchanged' : 'CHANGED');
console.log('row count changes:', JSON.stringify(Object.fromEntries(Object.keys(after.counts)
  .filter((k) => after.counts[k] !== before.counts[k]).map((k) => [k, `${before.counts[k] ?? '-'} -> ${after.counts[k]}`]))));
db.close();
