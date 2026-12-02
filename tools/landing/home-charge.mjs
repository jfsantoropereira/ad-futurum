// Every landed machine charges at, and discharges into, its own bank from where it landed.
//
//   node tools/landing/home-charge.mjs [--backup <adf-*.db>] [--data <dir>] [--src <tree>]
//        [--sites jezero,korolev] [--spots all | 0,5,9] [--minutes 20] [--out <file.json>]
//        [--real-holds]
//
// --real-holds: the holds as the backup has them, nothing added (the 9 December check):
// the window closes on the real spots, and every landed machine that drives is told to
// charge from, then discharge into, each bank landed on its own plot.
//
// On a COPY of a backup (default: the newest hourly one; the original is never opened):
// one new player per chosen spot, each with the hold a first player brings (a battery
// bank, four Fold arrays and a Pup) in ship 1 bound for that site. The window closes,
// and the real landing job (server/landing.js, the spots, reactors' facing, areas and
// keep-outs, the real ground) lands every ship on the real world, wired as
// server/index.js wires it, on a simulated clock. Then, on every plot, the Pup is told
// `charge` from its own bank, and the world runs until the Pup charges or stops; then
// `discharge` into the same bank. Prints one line per plot and a table by site and
// facing (the edge of the plot the Starship stands on). Exits 1 if any plot fails.
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
const data = path.resolve(option('data', path.join(here, '../../data/landing/home')));
const sites = option('sites', 'jezero,korolev').split(',');
const minutes = Number(option('minutes', 20));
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
const { makeLanding, reserveLanding, loadSpots, describeCargo } = await imp('server/landing.js');
const realHolds = args.includes('--real-holds');
const warn = console.warn;
console.warn = (...a) => { if (!String(a[0]).includes('slow scheduler')) warn(...a); };

const allSpots = loadSpots();
const chosen = Object.fromEntries(sites.map((site) => {
  const list = allSpots[site] ?? [], pick = option('spots', 'all');
  const idx = pick === 'all' ? list.map((_, i) => i) : pick.split(',').map(Number).filter((i) => i < list.length);
  return [site, idx];
}));

let store = openStore(data, 7);
seedSeason0(store, path.join(tree, 'content/season0'));
const design = (f) => store.seededDesign(f).id;
const bank = design('battery-bank.json'), fold = design('fold-array.json'), pup = design('starter-buggy.json');
const players = [];
if (!realHolds) store.transaction(() => {
  for (const site of sites) for (const i of chosen[site]) {
    const player = store.createPlayer(`Home ${site.slice(0, 3)} ${i}`);
    store.setShipSite(player.id, 1, site);
    const ship = store.ship(player.id, 1).id;
    store.setCargo(ship, bank, 0, 1);
    store.setCargo(ship, fold, 1, 4);
    store.setCargo(ship, pup, 2, 1);
    players.push({ ...player, site, spot: i, ship });
  }
});
const latest = new DatabaseSync(file, { readOnly: true });
let clock = Math.max(Date.now(), latest.prepare('SELECT max(time) AS t FROM site_events').get().t ?? 0) + 1000;
latest.close();
{
  const db = new DatabaseSync(file);
  db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(new Date(clock + 60000).toISOString());
  db.close();
}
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
// Only the chosen spots, in order: each player's ship takes the next one.
const spots = Object.fromEntries(sites.map((site) => [site, chosen[site].map((i) => allSpots[site][i])]));
for (const site of Object.keys(allSpots)) spots[site] ??= [];
const log = { log() {}, error: (...a) => console.error('landing:', ...a.map(String)) };
const job = makeLanding({ store, world, env, clock: () => clock, ...(!realHolds && { spots }), log });
await job.ready;
const run = async (until) => {
  while (clock < until) {
    clock = Math.min(until, clock + 10000);
    while (world.runTurn()) await yieldTurn();
  }
};
await run(landingAt);
const started = performance.now();
const outcome = job.run();
console.log(`landed ${outcome.landed.length}, waiting ${outcome.waiting.length}, refused ${JSON.stringify(outcome.refused ?? [])}, in ${((performance.now() - started) / 1000).toFixed(1)} s`);

const records = new Map(store.landings().map((l) => [l.ship_id, l]));
const facing = ({ rect, things }) => {
  const ship = things.find(({ id }) => id.endsWith('-ship')).pos, cx = (rect[0] + rect[2]) / 2, cz = (rect[1] + rect[3]) / 2;
  const dx = ship[0] - cx, dz = ship[1] - cz;
  return Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : (dz > 0 ? 'south' : 'north');
};
let cases;
if (realHolds) {
  // Every machine that drives, with each bank of its own plot.
  const reader = new DatabaseSync(file, { readOnly: true });
  const names = new Map(reader.prepare('SELECT id, name FROM players').all().map((r) => [r.id, r.name]));
  reader.close();
  const described = describeCargo(store, [...new Set([...records.values()].flatMap((r) => r.things.map((t) => t.design_id)))]);
  cases = [];
  for (const record of records.values()) {
    const machines = record.things.filter((t) => described.get(t.design_id)?.role === 'drive');
    const banks = record.things.filter((t) => described.get(t.design_id)?.bank);
    const base = { id: record.account_id, name: names.get(record.account_id), site: record.site, spot: record.spot, ship: record.ship_id,
      landed: true, edge: facing(record), rect: record.rect };
    if (!machines.length || !banks.length) {
      console.log(`${record.site} spot ${record.spot} (${base.name}): ${machines.length} machines, ${banks.length} banks: nothing to try`);
      continue;
    }
    banks.forEach((b, round) => machines.forEach((m) => cases.push({ ...base, pup: m, bank: b, round })));
  }
  const window = store.landingWindow(store.world().window.closes_at);
  const wayOut = (window?.kept ?? []).filter(({ reason }) => reason === 'no_way_out');
  console.log(`the window's record: unreached ${JSON.stringify(window?.unreached ?? [])}, no_way_out ${JSON.stringify(wayOut)}, ` +
    `kept ${(window?.kept ?? []).length}, refused ${JSON.stringify(window?.refused ?? [])}`);
} else {
  cases = players.map((p) => {
    const record = records.get(p.ship);
    if (!record) return { ...p, landed: false };
    const of = (id) => record.things.find((t) => t.design_id === id);
    return { ...p, landed: true, edge: facing(record), bank: of(bank), pup: of(pup), rect: record.rect };
  });
}

/** Tell every landed Pup (machine) one step, run the world, and see what each did. */
async function trial(kind, list = cases) {
  const live = list.filter((c) => c.landed && c.pup && c.bank);
  const start = new Map();
  for (const c of live) {
    const owner = { id: c.id, name: c.name };
    const before = world.get(c.pup.id, owner).thing;
    start.set(c.pup.id, before.state.battery_Wh);
    const step = kind === 'charge' ? { kind, source: c.bank.id, to_fraction: 0.9 } : { kind, to: c.bank.id, to_fraction: 0.1 };
    // The planning throttle can refuse a command for a moment: the world runs on and it is asked again.
    for (let tries = 0; ; tries++) {
      try { world.command(owner, c.pup.id, step); break; } catch (error) {
        if (error.status === 429 && tries < 20) { await run(clock + 15000); continue; }
        c[kind] = { ok: false, reason: 'refused ' + (error.message ?? error) };
        break;
      }
    }
  }
  const until = clock + minutes * 60000;
  const done = new Set(live.filter((c) => c[kind]).map((c) => c.pup.id));
  while (clock < until && done.size < live.length) {
    await run(clock + 30000);
    for (const c of live) {
      if (done.has(c.pup.id)) continue;
      const now = world.get(c.pup.id, { id: c.id, name: c.name }).thing;
      const wh = now.state.battery_Wh, moved = wh - start.get(c.pup.id);
      const current = now.current?.kind ?? now.plan?.[0]?.kind;
      const working = current === kind || (kind === 'charge' ? moved > 1 : moved < -1);
      if (working || now.status === 'stopped' || now.status === 'idle') {
        c[kind] = { ok: working || (now.status === 'stopped' && ['done'].includes(now.reason)), status: now.status, reason: now.reason ?? null,
          battery_Wh: Math.round(wh), moved_Wh: Math.round(moved), pos: now.state.pos.map((v) => Math.round(v * 10) / 10) };
        done.add(c.pup.id);
      }
    }
  }
  for (const c of live) if (!c[kind]) {
    const now = world.get(c.pup.id, { id: c.id, name: c.name }).thing;
    c[kind] = { ok: false, status: now.status, reason: now.reason ?? 'timeout', pos: now.state.pos.map((v) => Math.round(v * 10) / 10) };
  }
  for (const c of live) {
    for (let tries = 0; tries < 20; tries++) {
      try { world.stop({ id: c.id, name: c.name }, c.pup.id); break; } catch (error) {
        if (error.status !== 429) break;
        await run(clock + 15000);
      }
    }
  }
  await run(clock + 60000);
}
// A machine tries one bank at a time: as many rounds as the most banks on a plot.
for (let round = 0; round <= Math.max(0, ...cases.map((c) => c.round ?? 0)); round++) {
  const batch = cases.filter((c) => (c.round ?? 0) === round);
  await trial('charge', batch);
  await trial('discharge', batch);
}

const table = {};
let failures = 0;
for (const c of cases) {
  const key = `${c.site} ${c.landed ? c.edge : 'not landed'}`;
  const row = table[key] ??= { plots: 0, charge_ok: 0, discharge_ok: 0, failed: [] };
  row.plots++;
  if (c.charge?.ok) row.charge_ok++;
  if (c.discharge?.ok) row.discharge_ok++;
  if (!c.landed || !c.charge?.ok || !c.discharge?.ok) {
    failures++;
    row.failed.push(c.spot);
  }
  console.log(`${c.site} spot ${String(c.spot).padStart(2)} ${c.landed ? c.edge.padEnd(5) : 'NOT LANDED'} ${realHolds ? `${c.name} ${c.pup?.id}` : 'pup'} ${c.pup ? c.pup.pos.join(',') : '-'} bank ${c.bank ? c.bank.pos.join(',') : '-'}` +
    ` | charge ${c.charge ? (c.charge.ok ? 'ok' : 'FAIL') + ` ${c.charge.status}/${c.charge.reason} ${c.charge.moved_Wh ?? ''}Wh at ${c.charge.pos}` : '-'}` +
    ` | discharge ${c.discharge ? (c.discharge.ok ? 'ok' : 'FAIL') + ` ${c.discharge.status}/${c.discharge.reason} ${c.discharge.moved_Wh ?? ''}Wh at ${c.discharge.pos}` : '-'}`);
}
console.log('\nby site and facing:');
for (const [key, row] of Object.entries(table).sort()) console.log(`  ${key.padEnd(16)} ${realHolds ? 'pairs' : 'plots'} ${String(row.plots).padStart(3)}  charge ok ${String(row.charge_ok).padStart(3)}  discharge ok ${String(row.discharge_ok).padStart(3)}${row.failed.length ? '  failed spots ' + row.failed.join(',') : ''}`);
if (option('out')) writeFileSync(option('out'), JSON.stringify({ backup, tree, cases, table }, null, 1));
world.close();
store.close();
console.log(realHolds
  ? (failures ? `\n${failures} of ${cases.length} machine and bank pair(s) failed` : `\nall ${cases.length} machine and bank pair(s): charge and discharge from where the machine landed`)
  : (failures ? `\n${failures} plot(s) failed` : '\nevery plot: charge and discharge at its own bank from where the Pup landed'));
process.exit(failures ? 1 : 0);
