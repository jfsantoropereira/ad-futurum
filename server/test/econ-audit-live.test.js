// The live books: every check runs every identity, with nothing skipped. The battery and bank
// spans run from a mark kept in the database, across sol boundaries and restarts, and the
// report says where the span's energy went.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { marsTime, solStart } from '../../shared/marstime.js';
import { auditEconomy } from '../econ/audit.js';
import { makeBooks } from '../econ/books.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { makeEconWrites } from '../econ/writes.js';
import { USE_KINDS } from '../econ/store.js';
import { GRID } from '../grid-config.js';
import { makeDesign } from '../input.js';
import { EPOCH, harness, make, stockThing } from './world-fixture.js';

const site = 'jezero', MJ = 1e6;
const sol = marsTime(EPOCH).sol + 1, boundary = solStart(sol);

async function colony(t) {
  let runtime, checkpoint = 0, h;
  h = await harness(t, {
    start: boundary - 20 * 60000,
    timers: {
      checkpoint: () => runtime?.timers.checkpoint() ?? checkpoint,
      afterGrid: (...args) => runtime.timers.afterGrid(...args),
      next: (skip) => runtime?.timers.next(skip),
      fire: (...args) => runtime.timers.fire(...args),
    },
    meter: (...args) => runtime?.meter(...args),
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    socket: (...args) => runtime?.socket(...args),
    energyDelivery: (...args) => runtime?.energyDelivery(...args),
    delivery: (...args) => runtime?.delivery(...args),
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  const attach = () => {
    runtime = makeMarketRuntime(h.store.econ);
    runtime.attach(h.world);
  };
  attach();
  const ada = h.player('Ada'), bo = h.player('Bo'), founder = h.founder;
  h.plot(ada, [0, 0]);
  h.plot(bo, [200, 0]);
  const di = h.player('Di');
  h.plot(di, [-200, 0]);
  const bank = h.design('battery-bank.json'), panels = h.design('solar-array.json'), buggy = h.design('starter-buggy.json');
  const digger = h.design('excavator.json'), fab = h.design('fabricator.json');
  const reactor = makeDesign({ format: 'adf/0', name: 'Test reactor', kind: 'structure', parts: [{ type: 'reactor', power_w: 20000, pos: [0, 1, 0] }] });
  const product = makeDesign({ name: 'Product', kind: 'structure', parts: [{ type: 'box', material: 'concrete', size: [0.1, 0.1, 0.1] }] });
  h.store.transaction(() => {
    h.store.putDesign(founder.id, reactor, true);
    h.store.putDesign(di.id, product, true);
  });
  const charge = buggy.stats.perf.battery_Wh;
  const maker = make('di-fab', di, fab, { kind: 'placement', pos: [-200, 0], battery_Wh: 0, time: h.time });
  stockThing(maker, product, { multiplier: 2, mJ: 500000 });
  h.add([
    make('ada-full', ada, bank, { kind: 'placement', pos: [0, 0], time: h.time }),
    make('ada-panels', ada, panels, { kind: 'placement', pos: [0, 50], time: h.time }),
    make('ada-reactor', ada, reactor, { kind: 'placement', pos: [50, 0], time: h.time }),
    make('ada-buggy', ada, buggy, { pos: [7, 0], battery_Wh: charge * 0.5, time: h.time,
      program: [{ kind: 'charge', source: 'ada-full', to_fraction: 0.7 }, { kind: 'go_to', pos: [7, -12] }, { kind: 'go_to', pos: [7, 0] },
        { kind: 'charge', source: 'ada-full', to_fraction: 0.9 }] }),
    make('bo-digger', bo, digger, { pos: [200, 40], time: h.time,
      program: [{ kind: 'dig', from: [210, 30], to: [218, 38], depth_m: 0.3, on_full: 'next' }, { kind: 'dump', pos: [230, 50] }] }),
    maker,
    make('bo-bank', bo, bank, { kind: 'placement', pos: [200, 0], battery_Wh: 0, time: h.time }),
    make('di-bank', di, bank, { kind: 'placement', pos: [-170, 0], battery_Wh: 2000, time: h.time }),
    make('founder-bank', founder, bank, { kind: 'placement', pos: [0, 150], battery_Wh: bank.stats.perf.battery_Wh / 2, time: h.time }),
    make('founder-reactor', founder, reactor, { kind: 'placement', pos: [50, 150], time: h.time }),
  ]);
  h.world.command(di, 'di-fab', { kind: 'build', design_id: product.id });
  const books = () => makeBooks(h.store.econ, h.world);
  const market = () => makeMarket({ econ: h.store.econ, stage: h.world });
  const reopen = async (at) => {
    runtime = null;
    const ro = new DatabaseSync(h.dir + '/adf.db', { readOnly: true });
    try { checkpoint = ro.prepare('SELECT coalesce(max(time), 0) AS time FROM econ_grid_round').get().time; }
    finally { ro.close(); }
    await h.open(at);
    attach();
  };
  // A writer beside the store, for the tampering a test does by hand.
  const tamper = (sqlText, ...args) => {
    const db = new DatabaseSync(h.dir + '/adf.db');
    try { return db.prepare(sqlText).run(...args); } finally { db.close(); }
  };
  const peek = (sqlText, ...args) => {
    const db = new DatabaseSync(h.dir + '/adf.db', { readOnly: true });
    try { return db.prepare(sqlText).all(...args).map((row) => ({ ...row })); } finally { db.close(); }
  };
  return { h, ada, bo, founder, bank, buggy, books, market, reopen, tamper, peek };
}

/** Everything that happens on a busy site: a landing, a new bank, a grid sale, a payment. */
async function busy({ h, ada, bo, bank, buggy, market }) {
  const cy = h.player('Cy');
  assert.deepEqual(h.world.landShips({ time: h.time, landings: [{ ship_id: 'cy-1', site, owner: cy, rect: [500, -60, 620, 60],
    things: [{ id: 'cy-bank', design_id: bank.id, pos: [530, 0], heading: 0 },
      { id: 'cy-rover', design_id: buggy.id, pos: [590, 0], heading: 0 }] }] }).landed, ['cy-1']);
  // A second bank for an owner who already has one, made mid-span with stock of its own.
  h.add(make('ada-extra', ada, bank, { kind: 'placement', pos: [-50, 0], battery_Wh: 400, time: h.time }));
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(ada, { to: bo.id, site, J: MJ });
  const offer = market().write.post(ada, { site, kind: 'energy_sell', source: 'ada-full', J: 5 * MJ, price_mJ_per_J: 1150, expires: h.time + 10 * GRID.round_ms });
  market().write.take(bo, { id: offer.id, into: 'bo-bank', J: 2 * MJ });
  // An open buy order: escrow the books report.
  market().write.post(bo, { site, kind: 'buy', design_id: buggy.id, price_J: 10, expires: h.time + 30 * 3600000 });
  h.world.command(cy, 'cy-rover', { kind: 'go_to', pos: [580, 20] });
  return { cy };
}

test('live books check with nothing skipped across landings, generation, driving, charging, digging, building and trades, and keep their mark across a restart', { timeout: 120000 }, async (t) => {
  const c = await colony(t), { h, books, peek } = c;
  // The first check marks the site and checks an empty span; nothing is skipped even then.
  const first = books().check({ site });
  assert.deepEqual([first.ok, first.skipped, first.violations], [true, [], []]);
  assert.equal(peek('SELECT count(*) AS n FROM econ_marks WHERE site = ?', site)[0].n, 1);

  await h.at(h.time + 60000);
  await busy(c);
  await h.at(boundary - 1000);
  const before = books().check({ site });
  assert.deepEqual([before.ok, before.skipped, before.violations], [true, [], []]);
  assert.equal(before.report.exact, true);
  assert.ok(before.report.sites[site].spans_checked > 10);

  // The sol boundary's own check (the journal's, which replays the closed sol only) runs every span too.
  await h.at(boundary + 2 * 3600000);
  const book = JSON.parse(h.store.econ.book(site).result);
  assert.equal(h.store.econ.book(site).time, boundary);
  assert.deepEqual([book.verdict, book.skipped, book.violations], ['clean', [], []]);
  assert.equal(book.report.clean, true);
  assert.ok(book.report.since.time >= before.time - 1000, 'the sol check started from the last clean mark');
  assert.ok(book.report.sites[site].spans_checked > 10);

  // Every kind of work happened, and each is in the report.
  const kinds = new Set(peek('SELECT DISTINCT kind FROM econ_meter WHERE site = ?', site).map(({ kind }) => kind));
  for (const kind of ['generated', 'stored', 'charge_in', 'charge_loss', 'drive', 'dig', 'build', 'grid_in', 'idle']) assert.ok(kinds.has(kind), kind + ' was metered');
  assert.ok(peek("SELECT count(*) AS n FROM things WHERE id LIKE 'built-%'")[0].n >= 1 || kinds.has('build'));
  assert.ok(peek('SELECT count(*) AS n FROM econ_charges')[0].n > 0, 'the recharge log was checked against the meter');

  const after = books().check({ site });
  assert.deepEqual([after.ok, after.skipped, after.violations], [true, [], []]);
  const marks = peek('SELECT time, ledger_seq FROM econ_marks WHERE site = ? ORDER BY time', site);
  assert.equal(marks.at(-1).time, h.time);
  assert.equal(marks.at(-1).ledger_seq, h.store.econ.ledgerHead(site));

  // A restart reads the same mark and goes on from it.
  const read = books().status(site);
  assert.deepEqual(read.mark, marks.at(-1));
  assert.equal(read.last_check.ok, true);
  assert.equal(read.report.clean, true);
  await c.reopen(h.time);
  assert.deepEqual(peek('SELECT time, ledger_seq FROM econ_marks WHERE site = ? ORDER BY time', site), marks);
  await h.at(h.time + 3600000);
  const restarted = books().check({ site });
  assert.deepEqual([restarted.ok, restarted.skipped, restarted.violations], [true, [], []]);
  assert.equal(restarted.report.since.time, marks.at(-1).time);
  // The public read gives the same verdict and report.
  const reads = makeEconReads({ econ: h.store.econ, stage: h.world, market: c.market() });
  assert.equal(reads.books(site).last_check.report.since.time, marks.at(-1).time);
});

test('the report breaks the span down by subsystem and its embodied energy matches the things', { timeout: 120000 }, async (t) => {
  const c = await colony(t), { h, books, peek } = c;
  // Past the sol boundary, so no sol check moves the mark during the span.
  await h.at(boundary + 60000);
  books().mark({ site });
  const [start] = peek('SELECT time FROM econ_marks WHERE site = ? ORDER BY time DESC LIMIT 1', site);
  // The meter at an instant: what is settled and what the world has not settled yet, as the books read it.
  const totals = () => {
    const sums = new Map(peek('SELECT kind, sum(mJ) AS mJ FROM econ_meter WHERE site = ? GROUP BY kind', site).map(({ kind, mJ }) => [kind, mJ]));
    for (const { kind, mJ } of h.world.energyNow(site, h.time)) sums.set(kind, (sums.get(kind) ?? 0) + mJ);
    return sums;
  };
  const was = totals();
  await h.at(h.time + 60000);
  await busy(c);
  await h.at(h.time + 2 * 3600000);
  const result = books().check({ site });
  assert.deepEqual([result.ok, result.skipped, result.violations], [true, [], []]);
  const report = result.report, row = report.sites[site], now = totals();
  assert.equal(report.since.time, start.time);
  assert.equal(report.clean, true);
  assert.deepEqual(report.skipped, []);
  assert.equal(report.tolerance.row_mJ, 1);
  const span = (kind) => (now.get(kind) ?? 0) - (was.get(kind) ?? 0);
  assert.equal(row.solar_reactor_generated_mJ, span('generated'));
  assert.ok(row.solar_reactor_generated_mJ > 0);
  assert.equal(row.consumption_mJ, USE_KINDS.reduce((sum, kind) => sum + span(kind), 0));
  for (const kind of USE_KINDS) assert.equal(row.consumption_by_kind[kind], span(kind), kind);
  assert.ok(row.consumption_by_kind.drive > 0, JSON.stringify(row));
  assert.equal(row.charge_loss_mJ, span('charge_loss'));
  assert.equal(row.other_loss_mJ, span('store_loss') + span('deposit_loss') + span('grid_loss'));
  assert.equal(row.curtailed_mJ, span('curtailed'));
  // Generation less use, losses and curtailment is what the batteries and banks gained.
  assert.ok(Math.abs(row.residual_mJ) <= row.residual_allowed_mJ, JSON.stringify(row));
  assert.equal(row.stock_delta_mJ, row.battery_delta_mJ + row.bank_delta_mJ);
  assert.ok(row.drift_mJ <= row.spans_checked * 4, 'rounding only: ' + row.drift_mJ);
  // The money side: escrow is the holds, wallets the players' bank energy, titles net to zero.
  assert.equal(row.market_escrow_mJ, peek('SELECT coalesce(sum(mJ), 0) AS mJ FROM econ_holds WHERE site = ?', site)[0].mJ);
  assert.ok(row.market_escrow_mJ >= 10000, 'the open buy order is held');
  const banks = h.world.bankEnergy(site, report.time);
  const founderId = h.store.econ.founder();
  assert.equal(row.wallet_bank_mJ, [...banks].filter(([owner]) => owner !== founderId).reduce((sum, [, J]) => sum + Math.round(J * 1000), 0));
  assert.equal(row.titles_net_mJ, 0);
  // Embodied energy is what the things say they hold, all of them.
  const embodied = peek('SELECT id FROM things WHERE site = ?', site)
    .reduce((sum, { id }) => sum + (h.world.get(id).thing.embodied_mJ ?? 0), 0);
  assert.equal(row.embodied_assets_mJ, embodied);
  for (const field of ['solar_reactor_generated_mJ', 'consumption_mJ', 'embodied_assets_mJ', 'residual_mJ']) {
    assert.equal(report.total[field], Object.values(report.sites).reduce((sum, one) => sum + one[field], 0), field);
  }
  // The array is still the array of violations; the rest is out of the way.
  const plain = auditEconomy({ econ: h.store.econ, world: h.world, sites: [site], since: undefined });
  assert.deepEqual(Object.keys(plain), []);
  assert.deepEqual(plain.skipped, ['battery and bank spans (no mark to measure from)']);
  assert.equal(plain.report.clean, true);
});

test('conjured battery energy, leaked bank energy, a dropped recharge and a wallet out of step with its bank all fail the live books', { timeout: 120000 }, async (t) => {
  const c = await colony(t), { h, ada, books, tamper, peek } = c;
  books().mark({ site });
  await h.at(h.time + 60000);
  await busy(c);
  await h.at(h.time + 3600000);
  const clean = books().check({ site });
  assert.deepEqual([clean.ok, clean.violations], [true, []]);
  const marks = () => peek('SELECT time FROM econ_marks WHERE site = ? ORDER BY time', site).map(({ time }) => time);
  const kept = marks();
  const failed = (result, ...checks) => {
    assert.equal(result.ok, false);
    assert.deepEqual(result.skipped, []);
    const found = new Set(result.violations.map(({ check }) => check));
    for (const check of checks) assert.ok(found.has(check), check + ' in ' + [...found]);
    assert.equal(result.report.clean, false);
    assert.ok(result.report.errors > 0);
    assert.deepEqual(marks(), kept, 'a failed check keeps the mark where it was');
    return result.report.sites[site];
  };
  // Battery energy from nowhere: a machine reads 5 J more than its meter allows.
  const conjure = Object.create(h.world, { batteryLevels: { value: (id, time) => {
    const levels = h.world.batteryLevels(id, time);
    levels.set('ada-buggy', levels.get('ada-buggy') + 5000);
    return levels;
  } } });
  let row = failed(makeBooks(h.store.econ, conjure).check({ site }), 'battery', 'conservation');
  assert.ok(row.drift_mJ >= 5000 && Math.abs(row.residual_mJ) >= 4990, JSON.stringify(row));

  // The same from the meter's side: work that was done and never metered.
  const [drive] = peek("SELECT sol, owner_id, mJ FROM econ_meter WHERE site = ? AND thing_id = 'ada-buggy' AND kind = 'drive'", site);
  tamper("UPDATE econ_meter SET mJ = mJ - 7000 WHERE site = ? AND thing_id = 'ada-buggy' AND kind = 'drive' AND sol = ? AND owner_id = ?", site, drive.sol, drive.owner_id);
  row = failed(books().check({ site }), 'battery', 'conservation');
  assert.ok(row.drift_mJ >= 7000);
  tamper("UPDATE econ_meter SET mJ = mJ + 7000 WHERE site = ? AND thing_id = 'ada-buggy' AND kind = 'drive' AND sol = ? AND owner_id = ?", site, drive.sol, drive.owner_id);
  assert.equal(books().check({ site }).ok, true);

  // Bank energy that leaks away: Ada's banks read 9 J less than their meter and the ledger allow.
  const leak = Object.create(h.world, { bankEnergy: { value: (id, time, only) => {
    const energy = h.world.bankEnergy(id, time, only);
    if (energy.has(ada.id)) energy.set(ada.id, (Math.round(energy.get(ada.id) * 1000) - 9000) / 1000);
    return energy;
  } } });
  row = failed(makeBooks(h.store.econ, leak).check({ site }), 'bank');
  assert.ok(row.drift_mJ >= 9000);

  // A recharge dropped from the log.
  const [charge] = peek('SELECT * FROM econ_charges ORDER BY seq LIMIT 1');
  tamper('DELETE FROM econ_charges WHERE seq = ?', charge.seq);
  failed(books().check({ site }), 'recharge_total');
  tamper(`INSERT INTO econ_charges (seq, site, thing_id, owner_id, source_id, t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, charge.seq, charge.site, charge.thing_id, charge.owner_id, charge.source_id,
  charge.t0, charge.t1, charge.in_mJ, charge.loss_mJ, charge.direct_mJ, charge.discharged_mJ);
  assert.equal(books().check({ site }).ok, true);

  // A wallet out of step with its bank: title that no ledger entry and no bank energy backs.
  tamper('UPDATE econ_titles SET mJ = mJ + 3000 WHERE site = ? AND owner_id = ?', site, ada.id);
  row = failed(books().check({ site }), 'titles_sum', 'title_ledger', 'accounts_sum');
  assert.equal(row.titles_net_mJ, 3000);
  tamper('UPDATE econ_titles SET mJ = mJ - 3000 WHERE site = ? AND owner_id = ?', site, ada.id);

  // The sol boundary's own check finds a fault in the span as well, and keeps its mark.
  tamper("UPDATE econ_meter SET mJ = mJ - 7000 WHERE site = ? AND thing_id = 'ada-buggy' AND kind = 'drive' AND sol = ? AND owner_id = ?", site, drive.sol, drive.owner_id);
  const held = marks();
  await h.at(solStart(sol + 1) + 60000);
  const book = JSON.parse(h.store.econ.book(site).result);
  assert.equal(book.verdict, 'violations');
  assert.deepEqual(book.skipped, []);
  assert.ok(book.violations.some(({ check, thing_id }) => check === 'battery' && thing_id === 'ada-buggy'));
  assert.ok(book.report.sites[site].drift_mJ >= 7000);
  assert.deepEqual(marks(), held);
});

test('a bank born and transferred within the same span reconciles cleanly, and books.check refuses past times', async (t) => {
  const c = await colony(t), { h, ada, bo, bank, books, market } = c;
  await h.at(boundary + 60000);
  books().mark({ site });

  // Past-time audit cannot safely compare current meter totals against a historical timestamp.
  assert.throws(() => books().check({ site, time: h.time - 1 }), RangeError);

  // Land a new bank owned by Ada on a fresh plot with initial charge, then sell the plot to Bo within the same span.
  const plot = h.plot(ada, [0, -400]);
  h.add(make('born-then-sold', ada, bank, { kind: 'placement', pos: [0, -400], battery_Wh: 50000, time: h.time }));
  const offer = market().write.post(ada, { kind: 'sell', plot: plot.id, price_J: 50000 * 3600, expires: h.time + 3600000 });
  // Give Bo funds to buy Ada's plot and its new bank.
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(ada, { to: bo.id, site, J: 50000 * 3600 });
  market().write.take(bo, { id: offer.id });
  assert.equal(h.world.get('born-then-sold').thing.owner.id, bo.id);
  await h.at(h.time + 60000);

  const result = books().check({ site });
  assert.deepEqual([result.ok, result.skipped, result.violations], [true, [], []]);
});

