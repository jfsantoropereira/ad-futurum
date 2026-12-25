import assert from 'node:assert/strict';
import test from 'node:test';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { makeEconWrites } from '../econ/writes.js';
import { GRID } from '../grid-config.js';
import { makeDesign } from '../input.js';
import { harness, make, stockThing } from './world-fixture.js';

const site = 'jezero', MJ = 1e6;

// The econ-grid colony, cut down: a debtor's bank and the creditor's fabricator
// fed by the creditor's own charged bank.
async function colony(t) {
  let runtime;
  const h = await harness(t, {
    timers: {
      checkpoint: () => runtime?.timers.checkpoint() ?? 0,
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
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const debtor = h.player('Debtor'), creditor = h.player('Creditor');
  h.plot(debtor, [0, 0]);
  h.plot(creditor, [200, 0]);
  const bank = h.design('battery-bank.json');
  const addBank = (id, owner, J, pos) => h.add(make(id, owner, bank,
    { kind: 'placement', pos, time: h.time, battery_Wh: J / 3600 }));
  const brick = makeDesign({ name: 'Slow brick', kind: 'structure',
    parts: [{ type: 'box', material: 'concrete', size: [0.4, 0.4, 0.4] }] });
  h.store.transaction(() => h.store.putDesign(creditor.id, brick, true));
  const maker = stockThing(make('fab', creditor, h.design('fabricator.json'), { kind: 'placement', pos: [200, 0], time: h.time, battery_Wh: 0 }), brick, { multiplier: 2 });
  h.add(maker);
  const opts = { econ: h.store.econ, world: h.world };
  const market = () => makeMarket({ ...opts, stage: h.world });
  const reads = () => makeEconReads({ ...opts, stage: h.world, market: market() });
  const balance = (owner) => reads().balance(owner.id).balances[0];
  const books = () => reads().books(site);
  const tape = () => reads().market(site, 'deliveries').deliveries;
  const orders = () => reads().market(site, 'orders').orders;
  const check = (since) => assert.deepEqual([...auditEconomy({ ...opts, since })], []);
  return { h, debtor, creditor, addBank, brick, market, balance, books, tape, orders, check,
    mark: () => markEconomy(opts) };
}

const closed = (h, id) => h.store.econ.market.closedGridLinks(site).find((row) => row.id === id);

test('a redemption into a fabricator its own banks already run at full power warns, and its closing is recorded', async (t) => {
  const { h, debtor, creditor, addBank, brick, market, balance, books, tape, orders, check, mark } = await colony(t);
  addBank('source', debtor, 30 * MJ, [0, 0]);
  addBank('funds', creditor, 300 * MJ, [230, 0]);
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(debtor, { to: creditor.id, site, J: 5 * MJ });
  h.world.command(creditor, 'fab', { kind: 'build', design_id: brick.id });
  await h.at(h.time + 2 * GRID.round_ms + 30000);
  const since = mark();
  const before = { debtor: balance(debtor), creditor: balance(creditor) };
  const link = market().write.redeem(creditor, { site, source: 'source', into: 'fab', J: 2 * MJ });
  assert.equal(link.kind, 'grid_redeem');
  const [warning] = link.warnings;
  assert.equal(warning.code, 'into_port_shared');
  assert.equal(warning.field, 'into');
  assert.match(warning.reason, /the round moves nothing and the redemption closes/);
  assert.equal(warning.detail.into_W, 150000);
  await h.at(h.time + 2 * GRID.round_ms);
  // The round moved nothing, so the redemption closed: title and energy are where they were.
  const after = { debtor: balance(debtor), creditor: balance(creditor) };
  assert.equal(orders().some(({ id }) => id === link.id), false);
  assert.equal(tape().length, 0);
  assert.equal(after.creditor.title_J, before.creditor.title_J);
  assert.equal(after.debtor.title_J, before.debtor.title_J);
  assert.equal(after.debtor.bank_J, before.debtor.bank_J);
  // ... and says why, outside the audit's failure list.
  const note = closed(h, link.id);
  assert.equal(note.code, 'into_port_busy');
  assert.match(note.reason, /own banks and generators feed its build first/);
  assert.deepEqual([note.detail.into, note.detail.into_kind, note.detail.into_free_J, note.detail.sent_J], ['fab', 'fabricator', 0, 0]);
  assert.deepEqual(books().grid_links_stopped, []);
  // The site books show the closing where a player reads them (lead wiring in server/econ/books.js).
  assert.equal(books().grid_links_closed.length, 1);
  assert.ok(books().grid_links_closed[0].reason);
  check(since);
});

test('a redemption into a building fabricator with a free port moves all of it and balances the books', async (t) => {
  const { h, debtor, creditor, addBank, brick, market, balance, tape, check, mark } = await colony(t);
  addBank('source', debtor, 30 * MJ, [0, 0]);
  // No energy of its own: the redemption is all the build gets.
  addBank('funds', creditor, 0, [230, 0]);
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(debtor, { to: creditor.id, site, J: 5 * MJ });
  h.world.command(creditor, 'fab', { kind: 'build', design_id: brick.id });
  await h.at(h.time + 1000);
  const since = mark();
  const used = () => h.world.get('fab').thing.build.used_mJ;
  const before = { debtor: balance(debtor), creditor: balance(creditor), used: used() };
  const link = market().write.redeem(creditor, { site, source: 'source', into: 'fab', J: 2 * MJ });
  // A build is running, so the rule is noted; here its own supply leaves room and the round moves.
  assert.deepEqual(link.warnings.map(({ code }) => code), ['into_port_shared']);
  await h.at(h.time + 2 * GRID.round_ms);
  const after = { debtor: balance(debtor), creditor: balance(creditor), used: used() };
  const [receipt] = tape();
  assert.deepEqual([receipt.order_id, receipt.par, receipt.into_kind, receipt.transfer_efficiency], [link.id, true, 'fabricator', 1]);
  assert.deepEqual([receipt.given_mJ, receipt.delivered_mJ], [2000 * MJ, 2000 * MJ]);
  // 2 MJ leaves the debtor's bank, 2 MJ of title moves back, 2 MJ goes into the build.
  assert.equal(before.debtor.bank_J - after.debtor.bank_J, 2 * MJ);
  assert.equal(after.debtor.title_J - before.debtor.title_J, 2 * MJ);
  assert.equal(before.creditor.title_J - after.creditor.title_J, 2 * MJ);
  assert.equal(after.used - before.used, 2000 * MJ);
  assert.equal(closed(h, link.id), undefined);
  check(since);
});

test('a redemption into a fabricator with no build warns at once and its closing names that', async (t) => {
  const { h, debtor, creditor, addBank, market, balance, check, mark } = await colony(t);
  addBank('source', debtor, 30 * MJ, [0, 0]);
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(debtor, { to: creditor.id, site, J: 5 * MJ });
  const since = mark();
  const link = market().write.redeem(creditor, { site, source: 'source', into: 'fab', J: 2 * MJ });
  assert.deepEqual(link.warnings.map(({ code, field }) => [code, field]), [['into_not_building', 'into']]);
  // Asking again for the same bank and destination warns again.
  assert.equal(market().write.redeem(creditor, { site, source: 'source', into: 'fab', J: MJ }).warnings[0].code, 'into_not_building');
  const title = balance(creditor).title_J;
  await h.at(h.time + 2 * GRID.round_ms);
  assert.equal(closed(h, link.id).code, 'into_not_building');
  assert.equal(balance(creditor).title_J, title);
  check(since);
});

test('a redemption closed by an active socket charge reports spendable_exhausted without blaming postings', async (t) => {
  const { h, debtor, creditor, addBank, market, check, mark } = await colony(t);
  const host = h.player('Host');
  h.plot(host, [400, 0]);
  addBank('source', debtor, 30 * MJ, [0, 0]);
  addBank('dest', creditor, 0, [230, 0]);
  // A third player's bank sells power over a socket; the creditor's rover starts charging just
  // before the grid round so the active socket reservation consumes the entire 1 MJ spendable
  // balance while debtor still owes creditor and posting holds are zero.
  addBank('seller-bank', host, 1200 * MJ, [400, 0]);
  h.add(make('rover', creditor, h.shipped('starter-buggy.json'), { pos: [404, 0], time: h.time, battery_Wh: 100 }));
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(debtor, { to: creditor.id, site, J: 1 * MJ });
  market().write.socket(host, { bank: 'seller-bank', price: 2000 });
  const since = mark();
  const link = market().write.redeem(creditor, { site, source: 'source', into: 'dest', J: 1 * MJ });
  await h.at(h.time + GRID.round_ms - 5000);
  h.world.command(creditor, 'rover', { kind: 'charge', source: 'seller-bank', to_fraction: 0.9 });
  await h.until(() => h.world.get('rover').thing.current?.kind === 'charge', 10000, 500);
  await h.at(h.time + GRID.round_ms);
  const note = closed(h, link.id);
  assert.ok(note, 'redemption closed when spendable balance was exhausted');
  assert.equal(note.code, 'spendable_exhausted', JSON.stringify(note));
  assert.match(note.reason, /spendable balance is exhausted/);
  assert.doesNotMatch(note.reason, /close a posting|open postings/i);
  assert.equal(note.detail.caller_posting_held_J, 0);
  assert.ok(note.detail.caller_held_J > 0, JSON.stringify(note.detail));
  assert.ok(note.detail.caller_spendable_J <= 0, JSON.stringify(note.detail));
  check(since);
});

test('a redemption closed by open posting holds reports funds_held and advises closing a posting', async (t) => {
  const { h, debtor, creditor, addBank, market, check, mark } = await colony(t);
  addBank('source', debtor, 30 * MJ, [0, 0]);
  addBank('dest', creditor, 0, [230, 0]);
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(debtor, { to: creditor.id, site, J: 1 * MJ });
  const since = mark();
  const link = market().write.redeem(creditor, { site, source: 'source', into: 'dest', J: 1 * MJ });
  // Hold the entire 1 MJ balance in an open fabricator power buy order.
  market().write.post(creditor, { site, kind: 'energy', into: 'fab', J: 1 * MJ, price_mJ_per_J: 1000, expires: h.time + 10 * GRID.round_ms });
  await h.at(h.time + 2 * GRID.round_ms);
  const note = closed(h, link.id);
  assert.ok(note, 'redemption closed when posting holds exhausted spendable balance');
  assert.equal(note.code, 'funds_held', JSON.stringify(note));
  assert.match(note.reason, /close a posting/i);
  assert.ok(note.detail.caller_posting_held_J >= 1 * MJ, JSON.stringify(note.detail));
  assert.ok(note.detail.caller_spendable_J <= 0, JSON.stringify(note.detail));
  check(since);
});

