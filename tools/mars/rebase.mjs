#!/usr/bin/env node
// Says whether a server's stored sites stand on the ground this tree gives
// now, and puts on the new ground those that do not.
//
//   node tools/mars/rebase.mjs --data <DATA_DIR>                    what is stored, what is loaded; changes nothing
//   node tools/mars/rebase.mjs --data <DATA_DIR> --reset [--site jezero]
//
// Stop the server first. A site stores its ground as differences from the
// terrain it was made on and its machines' plans as paths over it; under
// another terrain version both are meaningless. --reset deletes the site's
// ground tiles and logged bites and takes every plan from its machines (they
// keep their places as of the start of those plans, their programs and their
// loads, and plan again when the server starts). The same thing happens at
// start-up when the server is run once with ADF_TERRAIN_REBASE=reset.
// Take a copy of adf.db before either.
import { DatabaseSync } from 'node:sqlite';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { loadElevation } from '../../server/elevation.js';
import { openStore } from '../../server/storage.js';

const args = process.argv.slice(2), opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };
const dataDir = opt('data'), only = opt('site'), reset = args.includes('--reset');
if (!dataDir) { console.log('usage: node tools/mars/rebase.mjs --data <DATA_DIR> [--reset] [--site <site>]'); process.exit(2); }
const file = path.join(path.resolve(dataDir), 'adf.db');
try { await access(file); } catch { console.log(`no database at ${file}`); process.exit(2); }

const providers = await loadElevation(null, opt('elevation'), 'founder');
const db = new DatabaseSync(file, { readOnly: true });
const has = (table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const stored = has('world_sites') ? db.prepare('SELECT site, provider, version FROM world_sites ORDER BY site').all() : [];
const count = (table, site) => (has(table) ? db.prepare(`SELECT count(*) AS n FROM ${table} WHERE site = ?`).get(site).n : 0);
const stale = [];
for (const row of stored) {
  const p = providers.get(row.site);
  if (!p) { console.log(`${row.site}: stored on ${row.provider}@${row.version}; this tree has no such site`); continue; }
  const same = row.provider === p.name && row.version === p.version;
  console.log(`${row.site}: stored on ${row.provider}@${row.version}; loaded ${p.name}@${p.version}: ${same ? 'same ground' : 'DIFFERENT GROUND'}; ${count('site_tiles', row.site)} ground tiles, ${count('site_bites', row.site) + count('world_bite_log', row.site)} logged bites, ${count('things', row.site)} things`);
  if (!same && (!only || only === row.site)) stale.push(row.site);
}
db.close();
if (!stored.length) console.log('no site is stored yet: the server will start on the loaded ground');
if (!reset) { if (stale.length) console.log(`run again with --reset to re-base ${stale.join(', ')} (server stopped, database copied)`); process.exit(stale.length ? 1 : 0); }
if (!stale.length) { console.log('nothing to re-base'); process.exit(0); }
const store = openStore(path.resolve(dataDir), Number(process.env.WINDOW_DAYS ?? 7));
try {
  const time = Math.max(Date.now(), store.stage.latestTime());
  for (const site of stale) {
    const p = providers.get(site);
    const r = store.stageTransaction(() => store.stage.rebase(site, p.name, p.version, time));
    console.log(`${site}: re-based ${r.from.provider}@${r.from.version} -> ${p.name}@${p.version}; dropped ${r.tiles} ground tiles and ${r.bites} logged bites; ${r.plans} of ${r.things} things lost their plans`);
  }
} finally { store.close(); }
