// Serves a built client and this tree's server for the economy screens, on a
// COPY of a live backup, bound to 127.0.0.1.
//
//   node tools/screens/serve.mjs [--port 4347] [--data <dir>] [--dist <dir>] [--scratch <dir>] [--fresh] [--land-in <s>]
//        [--cargo grid] [--clock-ltst <hour> --clock-rate <x> [--clock-calm <s>]]
//
// --clock-ltst 4.5 --clock-rate 12: this process's clock (Date, which the world
// and the economy read) starts at that local solar hour at Jezero and runs
// twelve times faster, so a night turns into day in minutes. Only this scratch
// server's own clock: the database copy, the browser and everything else are
// untouched. --cargo grid: the holds for the site grid's pictures (a player
// with arrays and no bank, whose generation is all spare; one with a
// fabricator and a digger and no bank).
//
// --fresh copies the newest /home/admin/adf-backups/hourly/adf-*.db into <data>
// (never opening the original), gives the players with a ship some cargo
// (published founder designs), makes a session for each (their tokens go to
// <data>/tokens.json for the screenshots), and moves the window's close a few
// seconds ahead so the ships land when the server starts (ADF_LANDING=on in
// this process only). The built client in <dist> is served as the tree's
// dist/ through a folder of links, so the tree's own dist/ is never touched.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
{
  const argv = process.argv, at = (n) => (argv.includes('--' + n) ? argv[argv.indexOf('--' + n) + 1] : null);
  const rate = Number(at('clock-rate') ?? 1), ltst = at('clock-ltst');
  if (rate !== 1 || ltst != null) {
    const { localSolarTime, SOL_MS } = await import(path.join(root, 'shared/marstime.js'));
    const RealDate = Date, t0 = RealDate.now();
    const offset = ltst == null ? 0 : ((((Number(ltst) - localSolarTime(77.45, t0)) % 24) + 24) % 24) * SOL_MS / 24;
    // (At the true rate until the ships have landed: the landing reserves its time and refuses one already past.)
    const calm = Number(at('clock-calm') ?? 90) * 1000;
    const now = () => { const e = RealDate.now() - t0; return Math.round(t0 + offset + Math.min(e, calm) + Math.max(0, e - calm) * rate); };
    globalThis.Date = class extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(now()); }
      static now() { return now(); }
    };
    console.log(`clock: starts at ${ltst ?? 'now'} at Jezero, ${rate}x after ${calm / 1000} s`);
  }
}
// --scratch <dir>: where the data, the build and the folder of links live (for a copy of the tree served from elsewhere).
const scratch = path.resolve(process.argv.includes('--scratch') ? process.argv[process.argv.indexOf('--scratch') + 1] : path.join(root, '../adf-market-data/screens'));
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const port = Number(option('port', 4347));
const data = path.resolve(option('data', path.join(scratch, 'data')));
const dist = path.resolve(option('dist', path.join(scratch, 'dist')));
// --content <dir>: another content/ (the site files of an earlier commit, for a picture of the base as it was).
const content = option('content', null);
process.env.ADF_WORLD = 'open';

if (args.includes('--fresh')) {
  const hourly = '/home/admin/adf-backups/hourly';
  const backup = path.join(hourly, readdirSync(hourly).filter((f) => /^adf-.*\.db$/.test(f)).sort().at(-1));
  const file = path.join(data, 'adf.db');
  mkdirSync(data, { recursive: true });
  for (const name of readdirSync(data)) if (name.startsWith('adf.db')) rmSync(path.join(data, name));
  copyFileSync(backup, file);
  console.log(`backup ${backup} -> ${file}`);
  const { openStore } = await import(path.join(root, 'server/storage.js'));
  const store = openStore(data, 7);
  // (The season's designs as the server will seed them on start: one added since the backup, the Fabricator, can then be cargo.)
  const { seedSeason0 } = await import(path.join(root, 'server/season0.js'));
  seedSeason0(store, path.join(root, 'content/season0'));
  const founder = store.ensureFounder().id;
  const design = (name) => store.designs({ owner: founder, published: true, limit: 200 }, null)
    .find((row) => JSON.parse(store.designJson(row.id) ?? '{}').name === name)?.id;
  const bank = design('Battery bank'), solar = design('Solar array'), pup = design('Pup'), fab = design('Fabricator'), mole = design('Mole 1'), fold = design('Fold array');
  const read = new DatabaseSync(file, { readOnly: true });
  const players = read.prepare('SELECT id, name FROM players WHERE has_ship = 1 ORDER BY rowid').all().map((r) => ({ ...r }));
  read.close();
  // Cargo [ship number, design, count]: Prime lands a fabricator and a digger as well, bia a digger.
  const named = {
    Prime: [[1, bank, 2], [1, solar, 1], [1, pup, 1], [1, mole, 1], [1, fab, 1]],
    bia: [[1, bank, 1], [1, solar, 1], [1, pup, 2], [1, mole, 1]],
    ...(option('cargo', '') === 'grid' && {
      // Generation and no bank: every joule CenatoPork's arrays make is spare, to sell on the grid.
      CenatoPork: [[1, solar, 2], [1, fold, 20], [1, pup, 1]],
      // A fabricator and a digger, no bank: what test builds with is power bought over the grid.
      test: [[1, fab, 1], [1, mole, 1]],
    }),
  };
  const cargo = [
    [[1, bank, 1], [1, pup, 2]],
    [[1, solar, 1], [1, bank, 2], [1, pup, 1]],
    [[1, bank, 1], [1, pup, 1]],
    [[1, bank, 1], [1, pup, 2], [2, solar, 1]],
  ];
  const tokens = {};
  store.transaction(() => players.forEach((p, i) => {
    for (const [n, d, q] of named[p.name] ?? cargo[i % cargo.length]) if (d) store.setCargo(store.ship(p.id, n).id, d, -1, q);
    tokens[p.id] = { name: p.name, token: store.createSession(p.id, 'screens', Date.now()).token };
  }));
  store.close();
  const closes = new Date(Date.now() + Number(option('land-in', 20)) * 1000).toISOString();
  { const db = new DatabaseSync(file); db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(closes); db.close(); }
  writeFileSync(path.join(data, 'tokens.json'), JSON.stringify(tokens, null, 1));
  console.log(`${players.length} players with cargo; window closes ${closes}`);
  process.env.ADF_LANDING = 'on';
}

// The tree with dist/ swapped for the scratch build.
const farm = path.join(scratch, 'root');
rmSync(farm, { recursive: true, force: true });
mkdirSync(farm, { recursive: true });
for (const name of readdirSync(root)) if (name !== 'dist' && name !== '.git' && !(content && name === 'content')) symlinkSync(path.join(root, name), path.join(farm, name));
if (content) symlinkSync(path.resolve(content), path.join(farm, 'content'));
if (!existsSync(dist)) throw new Error('no build at ' + dist + ': npx vite build --outDir ' + dist + ' --emptyOutDir');
symlinkSync(dist, path.join(farm, 'dist'));

const { startServer } = await import(path.join(root, 'server/index.js'));
const server = await startServer({ root: farm, dataDir: data, port, dev: false });
console.log(`screens on http://127.0.0.1:${server.port} data=${data} pid=${process.pid}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close().finally(() => process.exit(0)));
await sleep(2 ** 31 - 1);
