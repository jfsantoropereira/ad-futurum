// The world of a release tree on a simulated clock, wired as server/index.js wires it
// (Season 0 seeds, the market runtime's meter, floors, timers, sockets and deliveries),
// for the grid rehearsal (tools/deploy/rehearse.mjs grid). Reports every simulated hour.
//
//   ADF_WORLD=open node tools/deploy/grid-run.mjs <tree> <data dir> <until ms> [--step-ms 60000]
//        [--redeem '{"actor":<player id>,"site":"jezero","source":<bank>,"into":<bank>,"J":<J>}']
//
// --redeem asks for a redemption at the boot time, through the market's own write (as
// POST /api/redeem does), then asks again with the same request; it prints both answers.
//
// The clock starts at the later of the saved clock (<data>/clock.json) and the newest stored
// event, so a run killed part way continues from where its database is. Prints lines
// starting with `@@` as JSON for the parent.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const [tree, data, untilArg] = process.argv.slice(2);
const stepAt = process.argv.indexOf('--step-ms'), step = stepAt > 0 ? Number(process.argv[stepAt + 1]) : 60000;
const imp = (file) => import(pathToFileURL(path.join(tree, file)).href);
const out = (message) => process.stdout.write('@@' + JSON.stringify(message) + '\n');
const file = path.join(data, 'adf.db'), clockFile = path.join(data, 'clock.json');

const latest = (() => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT max(time) AS t FROM site_events').get().t ?? 0; } finally { db.close(); }
})();
let clock = Math.max(Date.now(), latest + 1000, existsSync(clockFile) ? JSON.parse(readFileSync(clockFile, 'utf8')).clock : 0);
const until = Number(untilArg);

const { openStore } = await imp('server/storage.js');
const { seedSeason0 } = await imp('server/season0.js');
const { loadElevation } = await imp('server/elevation.js');
const { makeWorld } = await imp('server/world.js');
const { makeMarketRuntime } = await imp('server/econ/market.js');
const { auditEconomy } = await imp('server/econ/audit.js');
const warn = console.warn;
console.warn = (...a) => { if (!String(a[0]).includes('slow scheduler')) warn(...a); };
const store = openStore(data, 7);
const seeds = seedSeason0(store, path.join(tree, 'content/season0'));
const market = makeMarketRuntime(store.econ);
const world = await makeWorld(store, await loadElevation(tree, undefined, 'open'), {
  now: () => clock, auto: false, mode: 'open', seeds, meter: market.meter, owed: market.bankFloor, timers: market.timers,
  socket: market.socket, lessor: market.lessor, delivery: market.delivery, energyDelivery: market.energyDelivery, ownerChanged: market.ownerChanged,
});
market.attach(world);
out({ boot: new Date(clock).toISOString(), until: new Date(until).toISOString() });
const redeemAt = process.argv.indexOf('--redeem');
if (redeemAt > 0) {
  const { makeMarket } = await imp('server/econ/market.js');
  const { actor, ...input } = JSON.parse(process.argv[redeemAt + 1]);
  const writes = makeMarket({ econ: store.econ, stage: world }).write;
  const settle = (run) => world.marketAction ? world.marketAction(run) : run();
  for (const label of ['redeem', 'again']) {
    try {
      // A request that meets a grid round in progress waits for the world's next turn.
      let done = false;
      const pending = Promise.resolve(settle(() => writes.redeem({ id: actor }, input))).finally(() => { done = true; });
      pending.catch(() => {});
      for (let i = 0; !done && i < 1000; i++) { world.runTurn(); await yieldTurn(); }
      const row = await pending;
      out({ [label]: { id: row.id, kind: row.kind, J: row.J, link: row.link } });
    } catch (error) { out({ [label]: { error: error.code ?? error.message, message: error.message, status: error.status } }); }
  }
}

const db = new DatabaseSync(file, { readOnly: true });
const owners = new Map(db.prepare('SELECT id, name FROM players').all().map((r) => [r.id, r.name]));
let hour = Math.floor(clock / 3600000);
const ledgerSince = (t0, t1) => db.prepare(`SELECT kind, count(*) AS n, sum(J) AS J FROM econ_ledger WHERE time > ? AND time <= ? GROUP BY kind`).all(t0, t1)
  .map((r) => ({ ...r }));
let last = clock;
while (clock < until) {
  clock = Math.min(until, clock + step);
  while (world.runTurn()) await yieldTurn();
  if (Math.floor(clock / 3600000) !== hour || clock >= until) {
    hour = Math.floor(clock / 3600000);
    writeFileSync(clockFile, JSON.stringify({ clock }));
    const banks = world.bankEnergy('jezero', clock);
    out({ at: new Date(clock).toISOString(), ledger: ledgerSince(last, clock),
      banks: Object.fromEntries([...banks].filter(([id]) => owners.get(id) !== 'FOUNDER').map(([id, J]) => [owners.get(id), Math.round(J / 1e6)])),
      sun: world.snapshot ? undefined : undefined });
    last = clock;
  }
}
const violations = auditEconomy({ econ: store.econ, world });
out({ end: new Date(clock).toISOString(), audit: Array.isArray(violations) ? violations.length : violations, violations: Array.isArray(violations) ? violations.slice(0, 5) : [] });
world.close();
db.close();
store.close();
