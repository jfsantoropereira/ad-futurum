// Does the economy audit still catch a real fault? On COPIES of a simulated database
// (tools/econ/sim.mjs --data <dir>, kept after the run), apply one edit at a time and audit
// the whole history the way the simulator's own sol audits do: with the world attached, at
// the instant after the last stored event. The world adds what is not settled yet (a charge
// leg still open across the last boundary), so the verdict does not depend on where the
// run stopped. (Audited without the world, such a leg reads as a `charge` violation.)
//
//   node tools/econ/audit-tamper.mjs <sim data dir> [<scratch dir>]
//
// Run it from the tree whose server code is being checked (it imports ../../server).
// Cases: a coherent overpayment on a grid buy receipt (A), the same with the receipt's
// order_progress falsified to agree (A2), extra energy on a receipt (B, B2 with progress
// falsified), and an open buy order's stored totals with no receipt (C). Each must report at
// least one violation and the baseline none. Exit 0: all as expected; 1: a case missed or
// the baseline not clean; 2: the database has no grid buy receipt or no open buy order to
// edit (run the simulation longer, with --switch sockets,delivery,fabricator,grid).
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const S = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.resolve(process.argv[2] ?? ''), BASE = path.resolve(process.argv[3] ?? path.dirname(SRC));
if (!existsSync(SRC + '/adf.db')) {
  console.error('usage: audit-tamper.mjs <sim data dir> [<scratch dir>]');
  process.exit(2);
}
const imp = (file) => import(pathToFileURL(path.join(S, file)).href);
const { openStore } = await imp('server/storage.js');
const { makeWorld } = await imp('server/world.js');
const { loadElevation } = await imp('server/elevation.js');
const { makeMarketRuntime } = await imp('server/econ/market.js');
const { auditEconomy } = await imp('server/econ/audit.js');
const providers = await loadElevation(S, undefined, 'open');

// One base copy with the log folded in, so that each case copies a small file.
const base = path.join(BASE, 'tamper-base');
rmSync(base, { recursive: true, force: true });
mkdirSync(base, { recursive: true });
for (const s of ['', '-wal', '-shm']) if (existsSync(SRC + '/adf.db' + s)) copyFileSync(SRC + '/adf.db' + s, base + '/adf.db' + s);
{
  const db = new DatabaseSync(base + '/adf.db');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
}

const buyReceipt = (db) => db.prepare('SELECT d.seq, d.delivery, l.mJ, l.from_id, l.to_id FROM econ_deliveries d JOIN econ_ledger l ON l.seq = d.seq ORDER BY d.seq DESC').all()
  .map((r) => ({ ...r, d: JSON.parse(r.delivery) })).find((r) => r.d.kind === 'grid' && r.d.order_kind === 'energy' && !r.d.par && r.d.order_progress);
const openOrder = (db) => db.prepare("SELECT id, terms FROM econ_market WHERE kind = 'energy' ORDER BY id DESC LIMIT 1").get();
{
  const db = new DatabaseSync(base + '/adf.db', { readOnly: true });
  const missing = [!buyReceipt(db) && 'no grid buy receipt with order_progress', !openOrder(db) && 'no open energy buy order'].filter(Boolean);
  db.close();
  if (missing.length) {
    console.error(`NOTHING TO EDIT: the database has ${missing.join(' and ')}. Run the simulation longer (4 sols or more) with --switch sockets,delivery,fabricator,grid.`);
    rmSync(base, { recursive: true, force: true });
    process.exit(2);
  }
}

let missed = 0;
async function trial(name, edit) {
  const dir = path.join(BASE, 'tamper-' + name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  copyFileSync(base + '/adf.db', dir + '/adf.db');
  const db = new DatabaseSync(dir + '/adf.db');
  const note = edit ? edit(db) : 'none';
  const last = db.prepare('SELECT max(time) AS t FROM site_events').get().t;
  db.close();
  const store = openStore(dir, 7), runtime = makeMarketRuntime(store.econ);
  const clock = last + 1;
  const world = await makeWorld(store, providers, {
    now: () => clock, auto: false, mode: 'open', meter: runtime.meter, owed: runtime.bankFloor, timers: runtime.timers,
    socket: runtime.socket, lessor: runtime.lessor, delivery: runtime.delivery, energyDelivery: runtime.energyDelivery,
    ownerChanged: runtime.ownerChanged, areas: new Map(), feeds: new Map(),
  });
  runtime.attach(world);
  const v = auditEconomy({ econ: store.econ, world, time: world.time() });
  const by = {};
  for (const x of v) by[x.check] = (by[x.check] ?? 0) + 1;
  const caught = v.length > 0;
  if (edit ? !caught : caught) missed++;
  console.log(name.padEnd(26), edit ? (caught ? 'reported ' : 'MISSED   ') : (caught ? 'NOT CLEAN' : 'clean    '), JSON.stringify(by), '|', note);
  world.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
const move = (db, from, to, mJ) => {
  db.prepare('UPDATE econ_titles SET mJ = mJ - ? WHERE owner_id = ?').run(mJ, from);
  db.prepare('UPDATE econ_titles SET mJ = mJ + ? WHERE owner_id = ?').run(mJ, to);
};
await trial('baseline');
await trial('A-overpay', (db) => {
  const r = buyReceipt(db), extra = 100000; // 100 J
  r.d.price_J = r.d.price_J + 100;
  db.prepare('UPDATE econ_deliveries SET delivery = ? WHERE seq = ?').run(JSON.stringify(r.d), r.seq);
  db.prepare('UPDATE econ_ledger SET mJ = mJ + ? WHERE seq = ?').run(extra, r.seq);
  move(db, r.from_id, r.to_id, extra);
  return `receipt ${r.seq} (order ${r.d.order_id}) pays 100 J more; ledger and titles moved to match; order_progress left as the engine wrote it`;
});
await trial('A2-overpay-progress', (db) => {
  const r = buyReceipt(db), extra = 100000;
  r.d.price_J = r.d.price_J + 100;
  r.d.order_progress = { ...r.d.order_progress, paid_mJ: r.d.order_progress.paid_mJ + extra };
  db.prepare('UPDATE econ_deliveries SET delivery = ? WHERE seq = ?').run(JSON.stringify(r.d), r.seq);
  db.prepare('UPDATE econ_ledger SET mJ = mJ + ? WHERE seq = ?').run(extra, r.seq);
  move(db, r.from_id, r.to_id, extra);
  return 'as A, and the receipt\'s order_progress.paid_mJ raised to agree';
});
await trial('B-installments', (db) => {
  const r = buyReceipt(db), extra = 1e9; // 1 MJ more given and kept, no money
  r.d.given_mJ += extra;
  r.d.delivered_mJ += Math.round(extra * 0.9);
  db.prepare('UPDATE econ_deliveries SET delivery = ?, cost_mJ = ? WHERE seq = ?').run(JSON.stringify(r.d), r.d.given_mJ, r.seq);
  return `receipt ${r.seq}: given +1 MJ, delivered +0.9 MJ (cost_mJ kept in step), payment and order_progress unchanged`;
});
await trial('B2-installments-progress', (db) => {
  const r = buyReceipt(db), extra = 1e9;
  r.d.given_mJ += extra;
  r.d.delivered_mJ += Math.round(extra * 0.9);
  const p = r.d.order_progress;
  r.d.order_progress = { ...p, given_mJ: p.given_mJ + extra, delivered_mJ: p.delivered_mJ + Math.round(extra * 0.9) };
  db.prepare('UPDATE econ_deliveries SET delivery = ?, cost_mJ = ? WHERE seq = ?').run(JSON.stringify(r.d), r.d.given_mJ, r.seq);
  return 'as B, and order_progress raised to agree';
});
await trial('C-stored-totals', (db) => {
  const o = openOrder(db), t = JSON.parse(o.terms);
  t.delivered_mJ = (t.delivered_mJ ?? 0) + 1e9;
  t.given_mJ = (t.given_mJ ?? 0) + Math.round(1e9 / 0.9);
  db.prepare('UPDATE econ_market SET terms = ? WHERE id = ?').run(JSON.stringify(t), o.id);
  return `open energy order ${o.id}: stored delivered +1 MJ, given +1.11 MJ, no receipt`;
});
rmSync(base, { recursive: true, force: true });
console.log(missed ? `FAILED: ${missed} case(s) not as expected` : 'PASSED: the baseline is clean and every planted fault is reported');
process.exit(missed ? 1 : 0);
