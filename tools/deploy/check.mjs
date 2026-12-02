// What a database holds, read-only, for the economy release's before and after checks
// (docs/API.md, "Release: the economy"). Opens the file read-only, as the hourly backup does.
//
//   node tools/deploy/check.mjs <adf.db>
//
// Prints integrity and foreign keys, then one line per fact. Run it on the pre-deploy
// backup and on the live database after the first start, and compare with the runbook.
import { DatabaseSync } from 'node:sqlite';

const file = process.argv[2];
if (!file) throw new Error('usage: check.mjs <adf.db>');
const db = new DatabaseSync(file, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000');
const all = (q, ...a) => db.prepare(q).all(...a);
const one = (q, ...a) => db.prepare(q).get(...a);
const has = (t) => Boolean(one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", t));
const n = (t) => has(t) ? one(`SELECT count(*) AS n FROM "${t}"`).n : '-';

console.log(`integrity ${one('PRAGMA integrity_check').integrity_check}; foreign keys ${all('PRAGMA foreign_key_check').length} problems`);
console.log(`window ${JSON.stringify(one('SELECT opens_at, closes_at FROM world WHERE season = 1'))}`);
console.log(`players ${n('players')}: ${all('SELECT name, has_ship, balance_J FROM players ORDER BY rowid').map((p) => `${p.name}${p.has_ship ? '' : ' (no ship)'}${p.balance_J ? ' balance_J=' + p.balance_J : ''}`).join(', ')}`);
console.log(`sessions ${n('sessions')}, agent_keys ${n('agent_keys')}, identities ${n('identities')}`);
console.log(`ships ${n('ships')} (${has('ships') ? all('SELECT number, count(*) n FROM ships GROUP BY number').map((r) => `#${r.number}: ${r.n}`).join(', ') : ''}); limit ${one("SELECT sql FROM sqlite_master WHERE name = 'ships'")?.sql.match(/BETWEEN 1 AND (\d)/)?.[1] ?? '-'}; cargo rows ${n('ship_cargo')}`);
console.log(`designs ${n('designs')}, founder seeds ${has('seed_designs') ? one("SELECT count(*) n FROM seed_designs WHERE instr(file, '@') = 0").n : '-'} current and ${has('seed_designs') ? one("SELECT count(*) n FROM seed_designs WHERE instr(file, '@') > 0").n : '-'} retired; design_stats ${has('design_stats') ? all('SELECT version, count(*) n FROM design_stats GROUP BY version').map((r) => `v${r.version}: ${r.n}`).join(', ') : '-'}`);
if (has('things')) {
  const owners = all(`SELECT p.name, json_extract(t.json, '$.kind') AS kind, count(*) AS n FROM things t JOIN players p ON p.id = t.owner_id GROUP BY 1, 2 ORDER BY 1, 2`);
  console.log(`things ${n('things')}: ${owners.map((r) => `${r.name} ${r.n} ${r.kind}s`).join(', ')}; programs ${n('thing_programs')}`);
}
console.log(`placements ${n('placements')}; plots ${has('world_parcels') ? one("SELECT count(*) n FROM world_parcels WHERE id LIKE 'plot-%'").n : '-'}`);
console.log(`economy tables ${all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'econ_%'").length}; meter rows ${n('econ_meter')}; ledger ${n('econ_ledger')}; titles ${n('econ_titles')}`);
console.log(`landing_times ${has('landing_times') ? JSON.stringify(all('SELECT closes_at, time FROM landing_times').map((r) => ({ closes_at: r.closes_at, at: new Date(r.time).toISOString() }))) : '-'}; landings ${n('landings')}; windows landed ${n('landing_windows')}`);
db.close();
