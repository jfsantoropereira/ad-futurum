// What the close costs the server: the landing job's run, which the server waits for.
//
//   node tools/landing/close-cost.mjs [--backup <adf-*.db>] [--data <dir>] [--src <tree>]
//        [--real] [--ships N] [--site jezero]
//
// On a COPY of a backup (default: the newest hourly one; the original is never opened):
// --real gives every account that has a ship (live's five) a first player's hold in
// ship 1 (a battery bank, four Fold arrays, a Pup); --ships N adds N new accounts with
// the same hold. The window closes, and the real landing job lands them on the real
// world, wired as server/index.js wires it, with the real spots, reactors' facing,
// areas, keep-outs and ground. Prints how long the job's run took, and how much of it
// was the plan and how much the world's landing.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const tree = path.resolve(option('src', path.join(here, '../..')));
const hourly = (process.env.ADF_BACKUPS || 'backups/hourly');
const backup = path.resolve(option('backup', path.join(hourly, readdirSync(hourly).filter((f) => /^adf-.*\.db$/.test(f)).sort().at(-1))));
const data = path.resolve(option('data', path.join(here, '../../data/landing/close-cost')));
const extra = Number(option('ships', 0)), site = option('site', 'jezero'), real = args.includes('--real');
process.env.ADF_WORLD = 'open';
process.env.ADF_LANDING = 'on';
const imp = (file) => import(pathToFileURL(path.join(tree, file)).href);

const file = path.join(data, 'adf.db');
if (file === backup || (process.env.ADF_LIVE && backup.startsWith(process.env.ADF_LIVE))) throw new Error('refusing to open the backup or live data');
mkdirSync(data, { recursive: true });
for (const name of readdirSync(data)) if (name.startsWith('adf.db')) rmSync(path.join(data, name));
copyFileSync(backup, file);

const { openStore } = await imp('server/storage.js');
const { seedSeason0 } = await imp('server/season0.js');
const { loadElevation } = await imp('server/elevation.js');
const { makeWorld } = await imp('server/world.js');
const { makeMarketRuntime } = await imp('server/econ/market.js');
const { makeLanding, reserveLanding } = await imp('server/landing.js');
const warn = console.warn;
console.warn = (...a) => { if (!String(a[0]).includes('slow scheduler')) warn(...a); };

const store = openStore(data, 7);
seedSeason0(store, path.join(tree, 'content/season0'));
const design = (f) => store.seededDesign(f).id;
const hold = [[design('battery-bank.json'), 0, 1], [design('fold-array.json'), 1, 4], [design('starter-buggy.json'), 2, 1]];
const db = new DatabaseSync(file);
const accounts = real ? db.prepare('SELECT id FROM players WHERE has_ship = 1 ORDER BY rowid').all().map(({ id }) => id) : [];
db.close();
store.transaction(() => {
  for (let i = 0; i < extra; i++) accounts.push(store.createPlayer(`Close ${i + 1}`).id);
  for (const id of accounts) {
    store.setShipSite(id, 1, site);
    const ship = store.ship(id, 1).id;
    for (const [d, slot, qty] of hold) store.setCargo(ship, d, slot, qty);
  }
});
const latest = new DatabaseSync(file, { readOnly: true });
let clock = Math.max(Date.now(), latest.prepare('SELECT max(time) AS t FROM site_events').get().t ?? 0) + 1000;
latest.close();
{ const w = new DatabaseSync(file); w.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(new Date(clock + 60000).toISOString()); w.close(); }
const env = { ADF_LANDING: 'on' };
const landingAt = reserveLanding(store, env, clock);
const seeds = seedSeason0(store, path.join(tree, 'content/season0'));
const market = makeMarketRuntime(store.econ);
const world = await makeWorld(store, await loadElevation(tree, undefined, 'open'), {
  now: () => clock, auto: false, mode: 'open', seeds, meter: market.meter, owed: market.bankFloor, timers: market.timers,
  socket: market.socket, lessor: market.lessor, delivery: market.delivery, energyDelivery: market.energyDelivery,
  ownerChanged: market.ownerChanged, landingAt,
});
market.attach(world);
const job = makeLanding({ store, world, env, clock: () => clock, log: { log() {}, error: (...a) => console.error('landing:', ...a.map(String)) } });
await job.ready;
while (clock < landingAt) {
  clock = Math.min(landingAt, clock + 10000);
  while (world.runTurn()) await yieldTurn();
}
let landMs = 0;
const landShips = world.landShips;
world.landShips = (input) => { const t0 = performance.now(); try { return landShips(input); } finally { landMs += performance.now() - t0; } };
const t0 = performance.now();
const outcome = job.run();
const total = performance.now() - t0;
console.log(JSON.stringify({ backup: path.basename(backup), site, ships: accounts.length, landed: outcome.landed.length, waiting: outcome.waiting.length,
  run_s: +(total / 1000).toFixed(2), world_landing_s: +(landMs / 1000).toFixed(2), plan_and_record_s: +((total - landMs) / 1000).toFixed(2),
  per_ship_s: +(total / 1000 / Math.max(1, outcome.landed.length)).toFixed(3) }));
world.close();
store.close();
