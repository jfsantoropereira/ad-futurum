// The economy's store, reads and audit, against a world that is faked here:
// docs/ECONOMY.md is the contract, and the engine's side of it is not this file's to test.
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { marsTime, solStart } from '../../shared/marstime.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { ECON_PAGE, makeEconReads } from '../econ/reads.js';
import { openStore } from '../storage.js';
import { temp } from './world-fixture.js';

const T0 = 1800000000000, SOL = marsTime(T0).sol;
const row = (thing_id, kind, mJ, ms = 1000, more = {}) => ({ site: 'jezero', owner_id: 'owner-a', thing_id, sol: SOL, kind, mJ, ms, ...more });
const code = (status, message) => (error) => error.status === status && error.message === message;

async function open(t) {
  let store, peek;
  // Before temp(), whose own hook deletes the folder: the store must have let go of it by then.
  t.after(() => { peek?.close(); try { store?.close(); } catch { /* a test that closed it itself */ } });
  const dir = await temp(t, 'adf-econ-test-');
  store = openStore(dir, 7);
  const file = path.join(dir, 'adf.db');
  // Another connection, to look at what is stored and to see whether anything was written.
  peek = new DatabaseSync(file, { readOnly: true });
  const rows = (query, ...args) => peek.prepare(query).all(...args).map((r) => ({ ...r }));
  return { dir, store, econ: store.econ, rows, version: () => peek.prepare('PRAGMA data_version').get().data_version };
}

/** A world for the reads: a clock, bank energy by owner and unsettled rows, all set by the test. */
function fakeWorld() {
  const world = { enabled: true, now: T0, bank: new Map(), unsettled: [], asked: 0,
    time: () => world.now,
    bankEnergy: (site) => new Map(world.bank.get(site) ?? []),
    energyNow: (site) => { world.asked++; return world.unsettled.filter((r) => r.site === site); } };
  return world;
}

test('the economy tables are made once and the meter adds whole millijoules and milliseconds', async (t) => {
  const { dir, store, econ, rows } = await open(t);
  const tables = () => rows("SELECT name FROM sqlite_schema WHERE name LIKE 'econ_%' ORDER BY name").map(({ name }) => name);
  assert.deepEqual(tables(), ['econ_asset_moves', 'econ_bank_moves', 'econ_book_checks', 'econ_book_invoices', 'econ_book_meter', 'econ_book_progress', 'econ_book_titles', 'econ_book_titles_nonzero', 'econ_books', 'econ_cancel_log', 'econ_cancel_log_player', 'econ_charge_legs', 'econ_charge_legs_by_sol', 'econ_charges', 'econ_charges_by_end', 'econ_charges_by_thing',
    'econ_deliveries', 'econ_deliveries_site', 'econ_delivery_archive', 'econ_delivery_carry', 'econ_delivery_cut', 'econ_delivery_order', 'econ_delivery_wire', 'econ_discharge_legs', 'econ_discharge_legs_by_sol', 'econ_extend_promise_pause', 'econ_gifts', 'econ_gifts_accepted',
    'econ_gifts_by_sender', 'econ_gifts_by_site', 'econ_grid_clock', 'econ_grid_closed', 'econ_grid_payment_parent', 'econ_grid_payment_site', 'econ_grid_payments', 'econ_grid_round', 'econ_grid_sink', 'econ_grid_source', 'econ_grid_stopped', 'econ_holds', 'econ_holds_owner', 'econ_ledger', 'econ_ledger_by_site',
    'econ_market', 'econ_market_asset', 'econ_market_due', 'econ_market_expiry', 'econ_market_grid_links', 'econ_market_owner', 'econ_market_parent', 'econ_market_redemption', 'econ_market_site', 'econ_market_taker',
    'econ_marks', 'econ_meter', 'econ_meter_by_sol', 'econ_meter_grid_owner', 'econ_meter_groundwork', 'econ_pause_promises', 'econ_recharge_archive', 'econ_sockets', 'econ_sockets_site', 'econ_soil_costs', 'econ_titles', 'econ_titles_nonzero',
    'econ_trade_pairs', 'econ_trade_prices', 'econ_trade_prices_all', 'econ_trades', 'econ_trades_site']);
  assert.deepEqual(rows('PRAGMA table_info(econ_meter)').map(({ name, type, pk }) => [name, type, pk]),
    [['site', 'TEXT', 1], ['owner_id', 'TEXT', 5], ['thing_id', 'TEXT', 2], ['sol', 'INTEGER', 3], ['kind', 'TEXT', 4], ['mJ', 'INTEGER', 0], ['ms', 'INTEGER', 0]]);
  assert.deepEqual(rows('PRAGMA table_info(econ_titles)').map(({ name, type, pk }) => [name, type, pk]), [['site', 'TEXT', 1], ['owner_id', 'TEXT', 2], ['mJ', 'INTEGER', 0]]);
  assert.deepEqual(rows('PRAGMA table_info(econ_ledger)').map(({ name, type, pk }) => [name, type, pk]),
    [['seq', 'INTEGER', 1], ['time', 'INTEGER', 0], ['site', 'TEXT', 0], ['kind', 'TEXT', 0], ['from_id', 'TEXT', 0], ['to_id', 'TEXT', 0], ['mJ', 'INTEGER', 0], ['ref', 'TEXT', 0]]);

  store.transaction(() => econ.meter([row('rover', 'drive', 1500, 2000), row('rover', 'idle', 7, 30), row('rover', 'drive', 0, 0)]));
  store.transaction(() => econ.meter([row('rover', 'drive', 2500, 1000), row('rover', 'drive', 1, 0, { owner_id: 'owner-b' }), row('rover', 'drive', 9, 9, { sol: SOL + 1 })]));
  const meter = () => rows('SELECT owner_id, sol, kind, mJ, ms FROM econ_meter ORDER BY sol, kind, owner_id');
  assert.deepEqual(meter(), [
    { owner_id: 'owner-a', sol: SOL, kind: 'drive', mJ: 4000, ms: 3000 }, { owner_id: 'owner-b', sol: SOL, kind: 'drive', mJ: 1, ms: 0 },
    { owner_id: 'owner-a', sol: SOL, kind: 'idle', mJ: 7, ms: 30 }, { owner_id: 'owner-a', sol: SOL + 1, kind: 'drive', mJ: 9, ms: 9 }]);
  assert.deepEqual(rows("SELECT typeof(mJ) a, typeof(ms) b FROM econ_meter GROUP BY 1, 2"), [{ a: 'integer', b: 'integer' }]);
  assert.deepEqual(econ.meterStats(), { rows: 5, failed: 0 });

  // It is part of the world's transaction: rolled back with it.
  assert.throws(() => store.transaction(() => { econ.meter([row('rover', 'dig', 5)]); throw new Error('turn failed'); }), /turn failed/);
  assert.equal(meter().length, 4);

  // A malformed contribution rolls back the whole call, including preceding valid rows.
  const logged = [], error = console.error;
  console.error = (...args) => logged.push(args);
  try {
    for (const bad of [row('rover', 'dig', 1.5), row('rover', 'dig', NaN), { site: 'jezero' }, null,
      row('rover', 'dig', 2, '5'), row('rover', 'dig', 2 ** 60), row(undefined, 'dig', 1), row('rover', '', 1)]) {
      assert.throws(() => store.transaction(() => econ.meter([row('rover', 'dig', 3), bad])), /invalid economy meter row/);
    }
  } finally { console.error = error; }
  assert.deepEqual(rows("SELECT mJ, ms FROM econ_meter WHERE kind = 'dig'"), []);
  assert.deepEqual(econ.meterStats(), { rows: 6, failed: 8 });
  assert.equal(logged.length, 1);
  assert.deepEqual(auditEconomy({ econ }).filter(({ check }) => check === 'meter_write_failed'),
    [{ check: 'meter_write_failed', rows: 6, failed: 8 }]);

  // A second start finds the tables and leaves them as they are.
  const before = meter();
  store.close();
  const again = openStore(dir, 7);
  t.after(() => again.close());
  assert.deepEqual(meter(), before);
  again.transaction(() => again.econ.meter([row('rover', 'idle', 3, 3)]));
  assert.deepEqual(rows("SELECT mJ, ms FROM econ_meter WHERE kind = 'idle'"), [{ mJ: 10, ms: 33 }]);
});

test('the migration sets legacy balances to zero, once', async (t) => {
  const { dir, store, econ, rows } = await open(t);
  const a = store.createPlayer('Early One', 'hash-a'), b = store.createPlayer('Early Two', 'hash-b');
  const db = new DatabaseSync(path.join(dir, 'adf.db'));
  db.prepare('UPDATE players SET balance_J = 1e13 WHERE id IN (?, ?)').run(a.id, b.id);
  db.close();
  assert.equal(econ.legacyBalances(), 2);
  assert.deepEqual(auditEconomy({ econ }).map(({ check }) => check), ['legacy_balance']);
  const players = rows('SELECT id, name, key_hash, site, has_ship FROM players ORDER BY id');
  assert.equal(store.transaction(() => econ.zeroLegacyBalances()), 2);
  assert.equal(store.transaction(() => econ.zeroLegacyBalances()), 0);
  assert.deepEqual(rows('SELECT DISTINCT balance_J FROM players'), [{ balance_J: 0 }]);
  assert.deepEqual(rows('SELECT id, name, key_hash, site, has_ship FROM players ORDER BY id'), players, 'nothing else about a player changes');
  assert.deepEqual([...auditEconomy({ econ })], []);
});

test('a site’s energy by sol: pages newest first, and the open sol has the unsettled part added', async (t) => {
  const { store, econ, version } = await open(t);
  const world = fakeWorld(), reads = makeEconReads({ econ, stage: world });
  const { local_solar_hour, ...empty } = reads.siteEnergy('jezero');
  assert.ok(local_solar_hour >= 0 && local_solar_hour < 24);
  assert.deepEqual(empty, { site: 'jezero', time: T0, sol: SOL, sols: [], after: null });
  store.transaction(() => {
    for (let back = 0; back < 11; back++) {
      // Sols with a gap in them: only sols that have rows are pages' rows.
      const sol = SOL - back * 2;
      econ.meter([row('reactor', 'generated', 10000 + back, 500, { sol }), row('bank', 'stored', 8100, 500, { sol }), row('bank', 'store_loss', 900, 500, { sol }),
        row('bank', 'curtailed', 1000 + back, 500, { sol }), row('rover', 'drive', 300, 20, { sol }), row('rover', 'dig', 200, 10, { sol }),
        row('rover-2', 'drive', 50, 5, { sol, owner_id: 'owner-b' }), row('rover', 'idle', 25, 400, { sol }), row('rover', 'charge_loss', 100, 60, { sol })]);
    }
    econ.meter([row('other', 'generated', 99, 1, { site: 'korolev' })]);
  });
  const before = version();
  const first = reads.siteEnergy('jezero');
  assert.deepEqual(first.sols.map(({ sol }) => sol), Array.from({ length: ECON_PAGE.sols }, (_, i) => SOL - i * 2));
  assert.equal(first.after, SOL - (ECON_PAGE.sols - 1) * 2);
  assert.deepEqual(first.sols[0], { sol: SOL, open: false, generated_J: 10, stored_J: 8.1, lost_J: 1, curtailed_J: 1, used_J: 0.575,
    kinds: { drive: { J: 0.35, ms: 25 }, dig: { J: 0.2, ms: 10 }, idle: { J: 0.025, ms: 400 }, charge_loss: { J: 0.1, ms: 60 },
      generated: { J: 10, ms: 500 }, stored: { J: 8.1, ms: 500 }, store_loss: { J: 0.9, ms: 500 }, curtailed: { J: 1, ms: 500 } } });
  // The cursor is given back as it came, as text over HTTP or as a number over MCP.
  const second = reads.siteEnergy('jezero', String(first.after));
  assert.deepEqual(second.sols.map(({ sol }) => sol), [SOL - 16, SOL - 18, SOL - 20]);
  assert.equal(second.after, null);
  assert.deepEqual(reads.siteEnergy('jezero', first.after), second);
  assert.equal(reads.siteEnergy('korolev').sols[0].generated_J, 0.099);

  // What is not settled yet is the world's to say. It is added to the sol it names and that sol is marked open.
  world.now += 5000;
  world.unsettled = [row('rover', 'drive', 700, 70), row('reactor', 'generated', 4000, 100), row('rover', 'dig', 40, 4, { sol: SOL - 2 }),
    row('new', 'idle', 5, 5, { sol: SOL + 1 }), row('other', 'drive', 1, 1, { site: 'korolev' })];
  const live = reads.siteEnergy('jezero');
  assert.equal(live.time, world.now);
  assert.deepEqual(live.sols.slice(0, 3).map(({ sol, open, generated_J, used_J, kinds }) => [sol, open, generated_J, used_J, kinds.drive?.ms]),
    [[SOL, true, 14, 1.275, 95], [SOL - 2, true, 10.001, 0.615, 25], [SOL - 4, false, 10.002, 0.575, 25]]);
  // (A row for a sol after the clock's own is not on the first page: the page starts at the present sol.)
  assert.equal(reads.siteEnergy('jezero', SOL + 2).sols[0].sol, SOL + 1);
  // Asked again within the second, the world is not asked again: everyone is given the same page.
  const asked = world.asked;
  world.now += 900;
  assert.deepEqual(reads.siteEnergy('jezero'), live);
  assert.equal(world.asked, asked);

  // A plan settles: its rows are written and the world stops reporting it. Within the same second a
  // reader is still given the figures of a moment ago, whole: nothing is counted twice or left out.
  assert.equal(version(), before, 'reading wrote nothing');
  store.transaction(() => econ.meter([row('rover', 'drive', 700, 70)]));
  const written = version();
  assert.notEqual(written, before);
  world.unsettled = world.unsettled.filter((r) => r.kind !== 'drive' || r.site !== 'jezero');
  assert.deepEqual(reads.siteEnergy('jezero'), live);
  world.now += 200;
  const settled = reads.siteEnergy('jezero');
  assert.deepEqual(settled.sols[0].kinds.drive, live.sols[0].kinds.drive);
  assert.equal(settled.sols[0].used_J, live.sols[0].used_J);
  assert.equal(settled.time, world.now);

  for (const bad of ['x', '-1', '1.5', 1.5, -3, '1e3', ['1'], {}, '9999999999999999999']) assert.throws(() => reads.siteEnergy('jezero', bad), code(400, 'bad_input'), String(bad));
  assert.throws(() => reads.siteEnergy('phobos'), code(404, 'bad_site'));
  assert.equal(version(), written, 'nor did the reads after it, refused ones included');
});

test('one thing’s energy by sol and kind, whoever owned it, with what is not settled', async (t) => {
  const { store, econ, version } = await open(t);
  const world = fakeWorld(), reads = makeEconReads({ econ, stage: world });
  store.transaction(() => {
    for (let back = 0; back < 10; back++) econ.meter([row('rover', 'drive', 1000 * (back + 1), 100, { sol: SOL - back }), row('rover', 'charge_in', 900, 50, { sol: SOL - back }),
      row('rover', 'charge_loss', 100, 50, { sol: SOL - back })]);
    // Sold during the sol: the rows are filed under each owner, and the thing's meter is all of them.
    econ.meter([row('rover', 'drive', 11, 1, { owner_id: 'owner-b' }), row('rover-2', 'drive', 5, 5), row('rover', 'drive', 3, 3, { site: 'korolev' })]);
  });
  const before = version();
  const first = reads.machineEnergy('rover');
  assert.deepEqual({ id: first.id, site: first.site, time: first.time, sol: first.sol }, { id: 'rover', site: 'jezero', time: T0, sol: SOL });
  assert.deepEqual(first.sols.map(({ sol }) => sol), Array.from({ length: ECON_PAGE.sols }, (_, i) => SOL - i));
  assert.deepEqual(first.sols[0], { sol: SOL, open: false, generated_J: 0, stored_J: 0, lost_J: 0.1, curtailed_J: 0, used_J: 1.011,
    kinds: { drive: { J: 1.011, ms: 101 }, charge_in: { J: 0.9, ms: 50 }, charge_loss: { J: 0.1, ms: 50 } } });
  assert.equal(first.after, SOL - ECON_PAGE.sols + 1);
  const second = reads.machineEnergy('rover', String(first.after));
  assert.deepEqual(second.sols.map(({ sol, used_J }) => [sol, used_J]), [[SOL - 8, 9], [SOL - 9, 10]]);
  assert.equal(second.after, null);

  world.now += 2000;
  world.unsettled = [row('rover', 'drive', 500, 40), row('rover', 'idle', 20, 300), row('rover-2', 'drive', 1, 1), row('rover', 'idle', 9, 9, { sol: SOL + 1 })];
  const live = reads.machineEnergy('rover');
  assert.deepEqual(live.sols.slice(0, 2).map(({ sol, open, used_J }) => [sol, open, used_J]), [[SOL, true, 1.531], [SOL - 1, false, 2]]);
  assert.deepEqual(live.sols[0].kinds.idle, { J: 0.02, ms: 300 });
  // This thing's plan settles inside the second. Its settled rows are read as they are now, so the
  // unsettled part is asked for again rather than added to them a second time.
  assert.equal(version(), before, 'reading wrote nothing');
  store.transaction(() => econ.meter([row('rover', 'drive', 500, 40), row('rover', 'idle', 20, 300)]));
  const written = version();
  world.unsettled = [row('rover-2', 'drive', 1, 1)];
  world.now += 100;
  const settled = reads.machineEnergy('rover');
  assert.deepEqual(settled.sols[0], { ...live.sols[0], open: false });
  // Another thing's reader is not made to ask again by that.
  const asked = world.asked;
  assert.equal(reads.machineEnergy('rover-2').sols[0].used_J, 0.006);
  assert.equal(world.asked, asked);

  // A thing nobody has heard of is not found. (One the world holds and the meter does not yet: econ-api.test.js.)
  assert.throws(() => reads.machineEnergy('nobody'), code(404, 'not_found'));
  for (const bad of ['', 'UPPER', 'a b', 'x'.repeat(129), 5, null]) assert.throws(() => reads.machineEnergy(bad), code(400, 'bad_input'), String(bad));
  assert.throws(() => reads.machineEnergy('rover', 'soon'), code(400, 'bad_input'));
  assert.equal(version(), written);
});

test('recharges (proposed): rounds that follow on are one recharge, newest first, in pages', async (t) => {
  const { store, econ, rows } = await open(t);
  const world = fakeWorld(), reads = makeEconReads({ econ, stage: world });
  const charge = (t0, t1, more = {}) => ({ site: 'jezero', thing_id: 'rover', owner_id: 'owner-a', source_id: 'bank', t0, t1,
    in_mJ: 9000, loss_mJ: 1000, direct_mJ: 4000, discharged_mJ: 6000, ...more });
  store.transaction(() => {
    econ.meter([row('rover', 'charge_in', 27000, 30000), row('rover', 'charge_loss', 3000, 30000)],
      [charge(T0, T0 + 10000), charge(T0 + 10000, T0 + 20000), charge(T0 + 20000, T0 + 30000)]);
    // A gap, another source or another owner starts a new one.
    econ.meter([], [charge(T0 + 40000, T0 + 50000), charge(T0 + 50000, T0 + 60000, { source_id: 'reactor' }), charge(T0 + 60000, T0 + 70000, { source_id: 'reactor', owner_id: 'owner-b' })]);
  });
  // A malformed charge also rolls back preceding valid meter and charge rows.
  const error = console.error;
  console.error = () => {};
  try {
    for (const bad of [charge(T0 + 5, T0), charge(T0, T0 + 1, { in_mJ: 0.5 })]) {
      assert.throws(() => store.transaction(() => econ.meter([row('rover-3', 'charge_in', 1)],
        [charge(T0, T0 + 10000, { thing_id: 'rover-2' }), bad])), /invalid economy charge/);
    }
  } finally { console.error = error; }
  assert.equal(econ.meterStats().failed, 2);
  assert.deepEqual(rows("SELECT * FROM econ_charges WHERE thing_id = 'rover-2'"), []);
  assert.deepEqual(rows("SELECT * FROM econ_meter WHERE thing_id = 'rover-3'"), []);
  assert.deepEqual(rows("SELECT t0, t1, source_id, owner_id, in_mJ FROM econ_charges WHERE thing_id = 'rover' ORDER BY seq"), [
    { t0: T0, t1: T0 + 30000, source_id: 'bank', owner_id: 'owner-a', in_mJ: 27000 },
    { t0: T0 + 40000, t1: T0 + 50000, source_id: 'bank', owner_id: 'owner-a', in_mJ: 9000 },
    { t0: T0 + 50000, t1: T0 + 60000, source_id: 'reactor', owner_id: 'owner-a', in_mJ: 9000 },
    { t0: T0 + 60000, t1: T0 + 70000, source_id: 'reactor', owner_id: 'owner-b', in_mJ: 9000 }]);
  const page = reads.machineRecharges('rover');
  assert.equal(page.after, null);
  assert.deepEqual(page.recharges.at(-1), { site: 'jezero', owner_id: 'owner-a', source_id: 'bank', t0: T0, t1: T0 + 30000,
    charged_J: 27, lost_J: 3, direct_J: 12, discharged_J: 18 });
  assert.deepEqual(page.recharges.map(({ t0 }) => t0 - T0), [60000, 50000, 40000, 0]);
  store.transaction(() => econ.meter([row('rover-3', 'charge_in', 1)],
    Array.from({ length: ECON_PAGE.recharges + 5 }, (_, i) => charge(T0 + 1e6 + i * 20000, T0 + 1e6 + i * 20000 + 10000, { thing_id: 'rover-3' }))));
  const first = reads.machineRecharges('rover-3');
  assert.equal(first.recharges.length, ECON_PAGE.recharges);
  const rest = reads.machineRecharges('rover-3', String(first.after));
  assert.equal(rest.recharges.length, 5);
  assert.equal(rest.after, null);
  assert.ok(first.recharges.at(-1).t0 > rest.recharges[0].t0);
  assert.throws(() => reads.machineRecharges('nobody'), code(404, 'not_found'));
});

test('an account is the energy in the owner’s banks in whole joules plus title, and FOUNDER has none', async (t) => {
  const { dir, store, econ, version } = await open(t);
  const world = fakeWorld(), reads = makeEconReads({ econ, stage: world });
  const founder = store.ensureFounder();
  const players = Array.from({ length: 53 }, (_, i) => store.createPlayer('Player ' + String(i).padStart(2, '0'), 'hash-' + i)).sort((a, b) => a.id < b.id ? -1 : 1);
  const [a, b, c] = players;
  world.bank.set('jezero', players.map((p, i) => [p.id, 1000.9 + i]).concat([[founder.id, 5e9]]));
  world.bank.set('korolev', [[a.id, 77.999]]);
  const before = version();
  const first = reads.balances('jezero');
  assert.equal(first.count, 53);
  assert.equal(first.time, T0);
  assert.equal(first.balances.length, ECON_PAGE.balances);
  assert.equal(first.balances[0].owner.id, a.id);
  assert.equal(first.balances[0].balance_J, 1000);
  assert.equal(first.balances[0].balance_mJ, 1000900);
  assert.ok(!JSON.stringify(first).includes(founder.id), 'the exhibit has no account');
  // All accounts at a site together are the energy in the players' banks: no more, and not FOUNDER's.
  assert.equal(first.total_mJ, players.reduce((sum, _p, i) => sum + 1000900 + i * 1000, 0));
  const rest = reads.balances('jezero', first.after);
  assert.deepEqual(rest.balances.map(({ owner }) => owner.id), players.slice(50).map(({ id }) => id));
  assert.equal(rest.after, null);
  assert.deepEqual(reads.balances('jezero', 'zzzz').balances, []);
  assert.deepEqual(reads.balances('korolev').balances.map(({ owner, balance_J }) => [owner.name, balance_J]), [[a.name, 77]]);

  assert.deepEqual(reads.balance(a.id).balances.map(({ balance_mJ }) => balance_mJ), [1000900, 77999]);
  assert.deepEqual(reads.balance('me', b), reads.balance(b.id));
  assert.equal(reads.balance(b.id).balances[1].available_mJ, 0);
  assert.throws(() => reads.balance('me'), code(401, 'auth_required'));
  assert.throws(() => reads.balance(founder.id), code(404, 'no_account'));
  assert.throws(() => reads.balance('00000000-0000-4000-8000-000000000000'), code(404, 'not_found'));
  for (const bad of [undefined, '', 'a b', {}, 7]) assert.throws(() => reads.balance(bad), code(400, 'bad_input'), String(bad));
  assert.throws(() => reads.balances('jezero', 'not an id'), code(400, 'bad_input'));
  assert.throws(() => reads.balances('deimos'), code(404, 'bad_site'));
  assert.equal(version(), before, 'reading accounts writes nothing');
  assert.deepEqual([...auditEconomy({ econ, world })], []);

  // Title (slice 2 writes it; here it is put in by hand): a pays b 300 J. The energy stays in a's bank and is b's.
  const db = new DatabaseSync(path.join(dir, 'adf.db'));
  t.after(() => db.isOpen && db.close());
  db.exec(`INSERT INTO econ_titles VALUES ('jezero', '${a.id}', -300000), ('jezero', '${b.id}', 300000);
    INSERT INTO econ_ledger (time, site, kind, from_id, to_id, mJ) VALUES (${T0}, 'jezero', 'pay', '${a.id}', '${b.id}', 300000)`);
  world.now += 1000;
  const paid = reads.balances('jezero');
  assert.deepEqual(paid.balances.slice(0, 2).map(({ balance_J, bank_J, title_J }) => [balance_J, bank_J, title_J]), [[700, 1000, -300], [1301, 1001, 300]]);
  assert.equal(paid.total_J, first.total_J);
  assert.deepEqual([...auditEconomy({ econ, world })], []);

  // The audit: titles that do not sum to zero, a title the ledger does not account for, a balance below zero, a title of FOUNDER's.
  const checks = () => auditEconomy({ econ, world }).map(({ check }) => check).sort();
  db.exec(`UPDATE econ_titles SET mJ = 300001 WHERE owner_id = '${b.id}'`);
  assert.deepEqual(checks(), ['accounts_sum', 'title_ledger', 'titles_sum']);
  db.exec(`UPDATE econ_titles SET mJ = 300000 WHERE owner_id = '${b.id}';
    INSERT INTO econ_titles VALUES ('jezero', '${c.id}', -5000000), ('jezero', '${founder.id}', 5000000);
    INSERT INTO econ_ledger (time, site, kind, from_id, to_id, mJ) VALUES (${T0 + 1}, 'jezero', 'pay', '${c.id}', '${founder.id}', 5000000)`);
  assert.deepEqual(checks(), ['accounts_sum', 'bank_floor', 'founder_title', 'ledger_entry', 'negative_balance']);
  db.exec(`DELETE FROM econ_titles WHERE mJ IN (5000000, -5000000); DELETE FROM econ_ledger WHERE mJ = 5000000`);
  world.bank.get('jezero')[0][1] = NaN;
  assert.deepEqual(checks(), ['accounts_sum', 'bank_energy']);
  world.bank.get('jezero')[0][1] = 1000.9;
  assert.deepEqual(checks(), []);
  db.close();

  // Until the world can say what the banks hold there are no accounts to read, and the rest still answers.
  const bare = makeEconReads({ econ, stage: { enabled: true, time: () => T0 } });
  assert.throws(() => bare.balances('jezero'), code(404, 'economy_off'));
  assert.throws(() => bare.balance(a.id), code(404, 'economy_off'));
  assert.deepEqual(bare.siteEnergy('jezero').sols, []);
});

// A world small enough to be right by inspection: one owner with a reactor, a bank and a rover.
// Every figure is a whole number of millijoules and every transfer into a battery arrives at 0.9.
function plant(store, econ, world) {
  const level = { bank: 5_000_000, rover: 2_000_000 }, live = { rows: [] };
  let clock = 0;
  const put = (...rows) => store.transaction(() => econ.meter(rows));
  const steps = {
    // The reactor makes `mJ`; the bank absorbs what it is offered up to `room` and the rest is curtailed.
    generate(mJ, room, ms = 10000) {
      const absorbed = Math.min(mJ, room), stored = Math.round(absorbed * 0.9);
      level.bank += stored;
      put(row('reactor', 'generated', mJ, ms), row('bank', 'stored', stored, ms), row('bank', 'store_loss', absorbed - stored, ms), row('bank', 'curtailed', mJ - absorbed, ms));
    },
    // The rover takes `sent` from the bank's storage and `direct` from live generation.
    charge(sent, direct = 0, ms = 10000) {
      const reached = Math.round((sent + direct) * 0.9);
      level.bank -= sent;
      level.rover += reached;
      put(row('bank', 'discharged', sent, ms), row('reactor', 'generated', direct, ms), row('reactor', 'direct', direct, ms),
        row('rover', 'charge_in', reached, ms), row('rover', 'charge_loss', sent + direct - reached, ms));
    },
    work(kind, mJ, ms = 5000) {
      level.rover -= mJ;
      put(row('rover', kind, mJ, ms));
    },
    // Work in a plan that has not closed: the battery has given it, the meter has not been told.
    begin(kind, mJ, ms = 5000) {
      level.rover -= mJ;
      live.rows.push(row('rover', kind, mJ, ms));
    },
    close() { put(...live.rows.splice(0)); },
  };
  const here = (site, value) => site === 'jezero' ? value : [];
  world.energyNow = (site) => here(site, live.rows.slice());
  world.bankEnergy = (site) => new Map(here(site, [['owner-a', level.bank / 1000]]));
  const levels = (site) => new Map(here(site, [['bank', level.bank / 1000], ['rover', level.rover / 1000], ['reactor', 0]]));
  const run = (count) => {
    for (let i = 0; i < count; i++, clock++) {
      steps.generate(40_000_000 + clock * 7, clock % 3 ? 30_000_001 : 50_000_000);
      if (clock % 4 === 0) steps.charge(1_234_560 + clock * 10, clock % 8 ? 0 : 333_330);
      steps.work(['drive', 'dig', 'dump', 'grade', 'sinter', 'transfer', 'idle'][clock % 7], 100_003 + clock);
      if (clock % 5 === 0) steps.begin('drive', 77_777);
      if (clock % 5 === 3) steps.close();
    }
  };
  return { level, steps, levels, run, put };
}

test('the audit: a sound history has no violations, and each identity that is broken is named', async (t) => {
  const { store, econ, version } = await open(t);
  const world = fakeWorld(), { level, levels, run, put } = plant(store, econ, world);
  run(23);
  const mark = markEconomy({ econ, world, levels });
  run(40);
  const before = version();
  const audit = (more) => auditEconomy({ econ, world, levels, since: mark, ...more });
  const sound = audit();
  assert.deepEqual([...sound], []);
  assert.deepEqual(sound.skipped, []);
  assert.equal(version(), before, 'the audit reads and never writes');
  // What it was not given, it says it did not check.
  assert.deepEqual(auditEconomy({ econ }).skipped, ['battery and bank spans (no mark to measure from)', 'accounts against bank energy (no world given)']);
  assert.deepEqual(auditEconomy({ econ, world, since: mark }).skipped, ['battery spans per thing (no battery levels given)']);
  // The rounding it allows is of what entered the identity and no more: one joule out of place is found.
  const strict = { tolerance: { row_mJ: 1 } };
  assert.deepEqual([...audit(strict)], []);

  const found = (more) => audit(more).map(({ check, thing_id, owner_id }) => check + (thing_id ? ':' + thing_id : owner_id ? ':' + owner_id : '')).sort();
  // Generation that went nowhere.
  put(row('reactor', 'generated', 1000, 0));
  assert.deepEqual(found(strict), ['generation:owner-a']);
  put(row('bank', 'curtailed', 1000, 0));
  assert.deepEqual(found(strict), []);
  // Energy that reached the bank's battery without being stored (or the reverse): the bank's span is out, and the bank's as a thing.
  level.bank += 2_000;
  assert.deepEqual(found(strict), ['bank:owner-a', 'battery:bank']);
  level.bank -= 2_000;
  // Work the meter was never told of.
  level.rover -= 50_000;
  assert.deepEqual(found(), ['battery:rover']);
  put(row('rover', 'dig', 50_000, 0));
  assert.deepEqual(found(strict), []);
  // A charge that took more from the sources than it accounts for...
  put(row('bank', 'discharged', 100_000, 0));
  level.bank -= 100_000;
  assert.deepEqual(found(strict), ['charge']);
  // ... and one that arrived at more than nine tenths.
  put(row('rover', 'charge_in', 100_000, 0));
  level.rover += 100_000;
  assert.deepEqual(found(strict), ['charge_efficiency:rover']);
  put(row('rover', 'charge_in', -10_000, 0), row('rover', 'charge_loss', 10_000, 0));
  level.rover -= 10_000;
  assert.deepEqual(found(strict), []);
  // A kind the contract does not have, and a total below zero.
  put(row('rover', 'teleport', 5), row('rover-9', 'idle', -400, 0));
  assert.deepEqual(found(), ['meter_kind:rover', 'meter_negative:rover-9']);

  // The default does not let a drift of 40 mJ through just because the span is long.
  const { store: s2, econ: e2 } = await open(t);
  const w2 = fakeWorld(), p2 = plant(s2, e2, w2);
  p2.run(10);
  const m2 = markEconomy({ econ: e2, world: w2, levels: p2.levels });
  p2.run(10);
  p2.level.rover -= 40;
  assert.deepEqual(auditEconomy({ econ: e2, world: w2, levels: p2.levels, since: m2 }).map(({ check }) => check), ['battery']);
  p2.level.rover -= 1000;
  assert.deepEqual(auditEconomy({ econ: e2, world: w2, levels: p2.levels, since: m2 }).map(({ check, off_mJ }) => [check, off_mJ]), [['battery', -1040]]);
});

test('the audit of the proposed recharge log: each recharge adds up and they are all of the meter’s charging', async (t) => {
  const { store, econ } = await open(t);
  const charge = (t0, more = {}) => ({ site: 'jezero', thing_id: 'rover', owner_id: 'owner-a', source_id: 'bank', t0, t1: t0 + 10000,
    in_mJ: 9000, loss_mJ: 1000, direct_mJ: 4000, discharged_mJ: 6000, ...more });
  const rows = [row('rover', 'charge_in', 9000, 10000), row('rover', 'charge_loss', 1000, 10000), row('bank', 'discharged', 6000, 10000),
    row('reactor', 'generated', 4000, 10000), row('reactor', 'direct', 4000, 10000)];
  store.transaction(() => econ.meter(rows, [charge(T0)]));
  const checks = () => auditEconomy({ econ }).map(({ check }) => check);
  assert.deepEqual(checks(), []);
  store.transaction(() => econ.meter([], [charge(T0 + 50000, { in_mJ: 900, loss_mJ: 100, direct_mJ: 1000, discharged_mJ: 500 })]));
  assert.deepEqual(checks(), ['recharge', 'recharge_total']);
});

test('the charge ratio allows one rounded contribution per leg, even for a sol-spanning recharge', async (t) => {
  const { store, econ, rows } = await open(t);
  const boundary = solStart(SOL + 1);
  for (let i = -8; i < 8; i++) {
    const t0 = boundary + i * 10000 - 5000, t1 = t0 + 10000;
    const parts = i === 0 ? [[SOL, 48, 5], [SOL + 1, 47, 5]] : [[i < 0 ? SOL : SOL + 1, 95, 10]];
    store.transaction(() => econ.meter(parts.flatMap(([sol, incoming, loss]) => [
      row('rover', 'charge_in', incoming, 10000, { sol }),
      row('rover', 'charge_loss', loss, 10000, { sol }),
      row('bank', 'discharged', incoming + loss, 10000, { sol }),
    ]), [{ site: 'jezero', owner_id: 'owner-a', thing_id: 'rover', source_id: 'bank', t0, t1,
      in_mJ: 95, loss_mJ: 10, direct_mJ: 0, discharged_mJ: 105 }]));
  }
  assert.deepEqual(rows('SELECT sol, count FROM econ_charge_legs ORDER BY sol'), [{ sol: SOL, count: 9 }, { sol: SOL + 1, count: 8 }]);
  assert.equal(rows('SELECT count(*) AS n FROM econ_charges')[0].n, 1);
  assert.deepEqual([...auditEconomy({ econ })], []);
  store.transaction(() => econ.meter([row('rover', 'charge_in', 10, 0), row('rover', 'charge_loss', -10, 0)]));
  assert.ok(auditEconomy({ econ }).some(({ check, sol }) => check === 'charge_efficiency' && sol === SOL));
});

test('recharge pruning archives at most 256 rows per batch and preserves the meter audit', async (t) => {
  const { store, econ } = await open(t);
  const time = solStart(SOL + 11);
  store.transaction(() => {
    econ.saveBook('jezero', time, { verdict: 'clean', violations: [] });
    for (let i = 0; i < 300; i++) {
      const t0 = T0 + i * 2000, t1 = t0 + 1000;
      econ.meter([row('rover', 'charge_in', 900, 1000), row('rover', 'charge_loss', 100, 1000),
        row('bank', 'discharged', 1000, 1000)], [
        { site: 'jezero', owner_id: 'owner-a', thing_id: 'rover', source_id: 'bank', t0, t1,
          in_mJ: 900, loss_mJ: 100, direct_mJ: 0, discharged_mJ: 1000 },
      ]);
    }
  });
  assert.equal(store.transaction(() => econ.pruneRecharges('jezero', solStart(SOL + 1), time)), 256);
  assert.equal(econ.book('jezero').prune_at, time + 10);
  assert.equal([...econ.allCharges()].length, 44);
  assert.equal(store.transaction(() => econ.pruneRecharges('jezero', solStart(SOL + 1), time + 10)), 44);
  assert.equal(econ.book('jezero').prune_at, null);
  assert.deepEqual([...econ.allCharges()], []);
  assert.deepEqual([...auditEconomy({ econ })], []);
});

test('what the meter costs a turn: fifty rows are a fraction of a millisecond', async (t) => {
  const { store, econ } = await open(t);
  const kinds = ['drive', 'dig', 'idle', 'charge_in', 'charge_loss', 'generated', 'stored', 'discharged'];
  const turn = (n) => Array.from({ length: 50 }, (_, i) => row('machine-' + (i * 7 + n) % 300, kinds[i % 8], 100000 + i, 10000));
  store.transaction(() => { for (let n = 0; n < 300; n++) econ.meter(turn(n)); });
  const times = [];
  for (let n = 0; n < 50; n++) {
    const rows = turn(n), from = performance.now();
    store.transaction(() => econ.meter(rows));
    times.push(performance.now() - from);
  }
  times.sort((x, y) => x - y);
  t.diagnostic(`50 rows in their own transaction: median ${times[25].toFixed(3)} ms, worst ${times[49].toFixed(3)} ms`);
  // A turn of the scheduler is 6 ms. (A loose bound: the machine running the tests may be busy.)
  assert.ok(times[25] < 3, 'median ' + times[25]);
});

test('windowed discharge leg counts come from the discharge meter', async (t) => {
  const { store, econ } = await open(t);
  store.transaction(() => {
    econ.meter([
      row('rover', 'discharge', 1, 1), row('rover', 'discharge', 2, 1), row('rover', 'discharge', 3, 1),
      row('rover', 'discharge', 4, 1, { sol: SOL + 1 }),
    ], [{ site: 'jezero', thing_id: 'rover', owner_id: 'owner-a', source_id: 'bank', t0: T0, t1: T0 + 1,
      in_mJ: 1, loss_mJ: 0, direct_mJ: 1, discharged_mJ: 0 }]);
  });
  assert.deepEqual(Array.from(econ.dischargeLegs('jezero', SOL, SOL + 1), (row) => ({ ...row })), [
    { site: 'jezero', owner_id: 'owner-a', sol: SOL, count: 3 },
  ]);
});

test('the live title and replay tables drop zero balances and skip historic zero rows', async (t) => {
  const { dir, store, econ, rows } = await open(t);
  const journal = econ.journal('jezero');
  store.transaction(() => {
    econ.pay(T0, 'jezero', 'payer', 'payee', 1_000_000);
    journal.addTitles(new Map([['jezero|payer', -1000000000n], ['jezero|payee', 1000000000n]]));
    econ.pay(T0, 'jezero', 'payee', 'payer', 1_000_000);
    journal.addTitles(new Map([['jezero|payer', 1000000000n], ['jezero|payee', -1000000000n]]));
  });
  assert.deepEqual(rows('SELECT owner_id FROM econ_titles'), []);
  assert.deepEqual(rows('SELECT owner_id FROM econ_book_titles'), []);
  const db = new DatabaseSync(path.join(dir, 'adf.db'));
  try {
    db.exec(`INSERT INTO econ_titles VALUES ('jezero', 'former', 0);
      INSERT INTO econ_book_titles VALUES ('jezero', 'former', 0);`);
  } finally { db.close(); }
  assert.deepEqual(econ.titles('jezero'), []);
  assert.deepEqual(journal.titles(), []);
});

test('siteEnergy, machineEnergy and holdings take owner "me" from a signed-in player, and refuse it from anyone else', async (t) => {
  const { store, econ } = await open(t), alice = store.createPlayer('Alice', 'k-alice'), bob = store.createPlayer('Bob', 'k-bob');
  store.transaction(() => econ.meter([row('rover', 'drive', 4000, 2000, { owner_id: alice.id }), row('rover', 'drive', 9000, 3000, { owner_id: bob.id })]));
  const reads = makeEconReads({ econ, stage: fakeWorld(), market: { view: (r) => r, viewHolding: (id) => ({ id }), viewSocket: (r) => r } });
  const refused = (error) => error.status === 401 && error.message === 'auth_required' && error.field === 'owner';
  for (const read of [(owner, player) => reads.siteEnergy('jezero', undefined, owner, player), (owner, player) => reads.machineEnergy('rover', undefined, owner, player)]) {
    const mine = read('me', alice);
    assert.deepEqual(mine, read(alice.id));
    assert.deepEqual([mine.owner, mine.sols[0].used_J], [{ id: alice.id, name: 'Alice' }, 4]);
    assert.throws(() => read('me'), refused);
  }
  assert.deepEqual(reads.market('jezero', 'holdings', undefined, alice, 'all', 'me').owner, { id: alice.id, name: 'Alice' });
  assert.throws(() => reads.market('jezero', 'holdings', undefined, undefined, 'all', 'me'), refused);
});
