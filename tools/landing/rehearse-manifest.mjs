// The plot as a manifest limit, rehearsed on a COPY of a live backup:
//   node tools/landing/rehearse-manifest.mjs [--backup <adf-*.db>] [--data <dir>]
// Copies the backup (default: the newest /home/admin/adf-backups/hourly/adf-*.db) into
// <data>/adf.db, opens it with the store as the server does (its own migrations, then the
// Season 0 seeds), and reads every player's ships through the manifest handler: each hold
// and its plot. Every hold must read back unchanged. Then on one player's empty ship: a copy
// that fits is taken, a load the plot cannot hold is refused plot_full and leaves nothing.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, '../..');
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const hourly = '/home/admin/adf-backups/hourly';
const backup = path.resolve(option('backup', path.join(hourly, readdirSync(hourly).filter((f) => /^adf-.*\.db$/.test(f)).sort().at(-1))));
const data = path.resolve(option('data', path.join(root, 'data/landing/manifest')));
const file = path.join(data, 'adf.db');
if (file === backup) throw new Error('the copy must not be the backup');
mkdirSync(data, { recursive: true });
for (const name of readdirSync(data)) if (name.startsWith('adf.db')) rmSync(path.join(data, name));
copyFileSync(backup, file);
console.log(`backup ${backup}\ncopy   ${file}`);

const rows = (query) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(query).all().map((row) => ({ ...row })); } finally { db.close(); }
};
const holds = () => JSON.stringify(rows('SELECT s.account_id, s.number, s.site, s.mode, s.version, c.design_id, c.slot, c.qty FROM ships s LEFT JOIN ship_cargo c ON c.ship_id = s.id ORDER BY s.account_id, s.number, c.slot, c.design_id'));

const { openStore } = await import(path.join(root, 'server/storage.js'));
const { seedSeason0 } = await import(path.join(root, 'server/season0.js'));
const { makeGame } = await import(path.join(root, 'server/game.js'));
const store = openStore(data, 7);
seedSeason0(store, path.join(root, 'content/season0'));
const game = makeGame(store, { emit() {} }, () => '');
const before = holds();
const names = new Map(rows('SELECT design_id, name FROM design_owners').map(({ design_id, name }) => [design_id, name]));
const players = rows('SELECT id, name FROM players WHERE has_ship = 1 ORDER BY rowid');
console.log(`\n== ${players.length} players, their ships through the manifest`);
for (const player of players) {
  for (const { number } of store.ships(player.id)) {
    const started = performance.now();
    const manifest = await game.manifest(player, number);
    const ms = performance.now() - started;
    const cargo = manifest.items.map(({ design_id, qty, slot }) => `${qty}x ${names.get(design_id) ?? design_id}${slot !== undefined ? '@' + slot : ''}`).join(', ') || 'empty';
    const more = manifest.plot?.more.map(({ design_id, qty }) => `${names.get(design_id) ?? design_id} +${qty}`).join(', ');
    console.log(`${player.name}#${number} (${manifest.mode}, v${manifest.version}): ${cargo}; plot fits ${manifest.plot?.fits}, placed ${manifest.plot?.placed}, unplaced ${JSON.stringify(manifest.plot?.unplaced)}${more ? ', room for ' + more : ''} [${ms.toFixed(1)} ms]`);
  }
}
console.log(`\nholds after every read: ${holds() === before ? 'unchanged' : 'CHANGED'}`);

// On a copy only: one player's empty third ship takes a copy that fits and refuses a load that would not.
const player = players.at(-1), fold = store.seededDesign('fold-array.json').id, pup = store.seededDesign('starter-buggy.json').id;
const ok = await game.setCargo(player, pup, { add: 1 }, 'any', 3);
console.log(`\n${player.name}#3 add 1 Pup: plot fits ${ok.plot.fits}, room for ${ok.plot.more.map(({ design_id, qty }) => `${names.get(design_id)} +${qty}`).join(', ')}`);
const room = (await game.setCargo(player, fold, { add: 1 }, 'any', 3)).plot.more.find(({ design_id }) => design_id === fold).qty;
console.log(`${player.name}#3 add 1 Fold array: room for ${room} more Fold arrays`);
try {
  await game.setCargo(player, fold, { add: room + 1 }, 'any', 3);
  console.log('a load beyond the plot was accepted: WRONG');
} catch (error) {
  console.log(`${player.name}#3 add ${room + 1} Fold arrays: ${error.status} ${error.message} ${JSON.stringify(error.failures)}`);
}
const after = await game.manifest(player, 3);
console.log(`${player.name}#3 after the refusal: ${after.items.map(({ design_id, qty }) => `${qty}x ${names.get(design_id)}`).join(', ')}; version ${after.version}`);
store.close();
const db = new DatabaseSync(file, { readOnly: true });
console.log(`\nintegrity ${db.prepare('PRAGMA integrity_check').get().integrity_check}, foreign keys ${db.prepare('PRAGMA foreign_key_check').all().length} problems`);
db.close();
