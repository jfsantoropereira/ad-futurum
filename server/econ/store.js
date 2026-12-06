// The economy's tables (docs/ECONOMY.md): the meter, titles, ledger and gifts.
// Everything stored is an integer: millijoules and milliseconds in the meter,
// millijoules in titles and the ledger.

import { marsTime } from '../../shared/marstime.js';
import { joules, millis, money } from './money.js';
import { installPromisePauses } from './pause.js';
import { makeDeliveryArchive } from './delivery-archive.js';
import { makeBookStore } from './book-store.js';
import { makeGridPayments } from './grid-payments.js';
import { makeMarketStore } from './market-store.js';

/** What a meter row can say (docs/ECONOMY.md, The meter). */
export const WORK_KINDS = ['drive', 'dig', 'dump', 'grade', 'sinter', 'transfer', 'actuate', 'heat'];
export const USE_KINDS = [...WORK_KINDS, 'idle', 'build', 'refine'];
export const METER_KINDS = [...USE_KINDS, 'charge_in', 'charge_loss', 'generated', 'stored', 'store_loss',
  'curtailed', 'direct', 'discharged', 'discharge', 'deposit', 'deposit_loss', 'groundwork', 'energy_delivery',
  'grid_in', 'grid_loss', 'grid_sent', 'grid_surplus',
  // A battery carried between sites (a v3 flight): out of one site's books, into the other's.
  'relocate_out', 'relocate_in'];

export const MIN_PAY_J = 1_000_000;
export const GIFT_LIMIT = 16;

const text = (value) => typeof value === 'string' && value !== '';
const whole = Number.isSafeInteger;

export function makeEconStore(db, sql) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS econ_meter (
      site TEXT NOT NULL, owner_id TEXT NOT NULL, thing_id TEXT NOT NULL, sol INTEGER NOT NULL, kind TEXT NOT NULL,
      mJ INTEGER NOT NULL, ms INTEGER NOT NULL, PRIMARY KEY(site, thing_id, sol, kind, owner_id)
    ) STRICT, WITHOUT ROWID;
    -- A site's totals for a sol are read from this index alone (the key above files a site's rows by thing).
    CREATE INDEX IF NOT EXISTS econ_meter_by_sol ON econ_meter(site, sol, kind, mJ, ms);
    CREATE INDEX IF NOT EXISTS econ_meter_grid_owner ON econ_meter(site, owner_id, sol, kind, thing_id, mJ)
      WHERE kind IN ('curtailed','stored','store_loss','deposit','deposit_loss','discharged','build','grid_surplus');
    CREATE INDEX IF NOT EXISTS econ_meter_groundwork ON econ_meter(site, thing_id, mJ) WHERE kind = 'groundwork';
    CREATE TABLE IF NOT EXISTS econ_titles (
      site TEXT NOT NULL, owner_id TEXT NOT NULL, mJ INTEGER NOT NULL, J REAL GENERATED ALWAYS AS (mJ / 1000.0) VIRTUAL, PRIMARY KEY(site, owner_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS econ_titles_nonzero ON econ_titles(site, owner_id) WHERE mJ <> 0;
    CREATE TABLE IF NOT EXISTS econ_ledger (
      seq INTEGER PRIMARY KEY, time INTEGER NOT NULL, site TEXT NOT NULL, kind TEXT NOT NULL,
      from_id TEXT NOT NULL, to_id TEXT NOT NULL, mJ INTEGER NOT NULL, ref TEXT,
      J REAL GENERATED ALWAYS AS (mJ / 1000.0) VIRTUAL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_ledger_by_site ON econ_ledger(site, seq);
    CREATE TABLE IF NOT EXISTS econ_gifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time INTEGER NOT NULL, expires_at INTEGER NOT NULL, site TEXT NOT NULL,
      from_id TEXT NOT NULL, to_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('thing', 'plot')), asset_id TEXT NOT NULL,
      accepted_seq INTEGER REFERENCES econ_ledger(seq), bank_mJ INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_gifts_by_sender ON econ_gifts(from_id) WHERE accepted_seq IS NULL;
    CREATE INDEX IF NOT EXISTS econ_gifts_by_site ON econ_gifts(site, id) WHERE accepted_seq IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS econ_gifts_accepted ON econ_gifts(accepted_seq) WHERE accepted_seq IS NOT NULL;
    CREATE TABLE IF NOT EXISTS econ_charges (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, thing_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      source_id TEXT NOT NULL, t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, in_mJ INTEGER NOT NULL,
      loss_mJ INTEGER NOT NULL, direct_mJ INTEGER NOT NULL, discharged_mJ INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_charges_by_thing ON econ_charges(thing_id, seq);
    CREATE INDEX IF NOT EXISTS econ_charges_by_end ON econ_charges(site, t1, seq);
    CREATE TABLE IF NOT EXISTS econ_recharge_archive (
      site TEXT NOT NULL, thing_id TEXT NOT NULL, in_mJ INTEGER NOT NULL, loss_mJ INTEGER NOT NULL,
      PRIMARY KEY(site, thing_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS econ_books (
      site TEXT PRIMARY KEY, time INTEGER NOT NULL, result TEXT NOT NULL, prune_at INTEGER
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS econ_charge_legs (
      site TEXT NOT NULL, thing_id TEXT NOT NULL, sol INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(site, thing_id, sol)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS econ_charge_legs_by_sol ON econ_charge_legs(site, sol);
    CREATE TABLE IF NOT EXISTS econ_discharge_legs (
      site TEXT NOT NULL, owner_id TEXT NOT NULL, sol INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(site, owner_id, sol)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS econ_discharge_legs_by_sol ON econ_discharge_legs(site, sol);
  `);
  const stats = { rows: 0, failed: 0 };
  // What has been written since a reader last looked: reads keep nothing longer than these allow.
  const watchers = new Set();
  let logged = 0;
  const report = (what, detail) => {
    if (Date.now() - logged < 10000) return;
    logged = Date.now();
    console.error('econ meter:', what, detail);
  };
  const add = `INSERT INTO econ_meter (site, owner_id, thing_id, sol, kind, mJ, ms) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site, thing_id, sol, kind, owner_id) DO UPDATE SET mJ = mJ + excluded.mJ, ms = ms + excluded.ms`;
  const lastCharge = 'SELECT seq, owner_id, source_id, t1 FROM econ_charges WHERE thing_id = ? ORDER BY seq DESC LIMIT 1';

  function addCharge(charge) {
    const { site, thing_id, owner_id, source_id, t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ } = charge;
    if (![site, thing_id, owner_id, source_id].every(text) || ![t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ].every(whole) || t1 <= t0)
      throw new Error('invalid economy charge');
    const count = sql(`INSERT INTO econ_charge_legs VALUES (?, ?, ?, 1)
      ON CONFLICT(site, thing_id, sol) DO UPDATE SET count = count + 1`);
    const lastSol = marsTime(t1 - 1).sol;
    for (let sol = marsTime(t0).sol; sol <= lastSol; sol++) count.run(site, thing_id, sol);
    // A recharge is planned a round at a time: rounds that follow on are one recharge.
    const last = sql(lastCharge).get(thing_id);
    if (last && last.t1 === t0 && last.source_id === source_id && last.owner_id === owner_id) {
      sql(`UPDATE econ_charges SET t1 = ?, in_mJ = in_mJ + ?, loss_mJ = loss_mJ + ?, direct_mJ = direct_mJ + ?,
        discharged_mJ = discharged_mJ + ? WHERE seq = ?`).run(t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ, last.seq);
    } else {
      sql(`INSERT INTO econ_charges (site, thing_id, owner_id, source_id, t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(site, thing_id, owner_id, source_id, t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ);
    }
  }

  /**
   * Add to the meter. The world calls this inside the transaction of the
   * change that moved the energy, with `[{ site, owner_id, thing_id, sol, kind, mJ, ms }]`:
   * each row is added to the running total it names. Malformed rows and failed
   * writes throw so the turn that caused them rolls back.
   */
  function meter(rows, charges) {
    try {
      const insert = sql(add);
      let written = 0;
      for (const row of rows) {
        const { site, owner_id, thing_id, sol, kind, mJ, ms } = row ?? {};
        if (!text(site) || !text(owner_id) || !text(thing_id) || !text(kind) || !whole(sol) || !whole(mJ) || !whole(ms)) {
          throw new Error('invalid economy meter row');
        }
        if (mJ === 0 && ms === 0) continue;
        insert.run(site, owner_id, thing_id, sol, kind, mJ, ms);
        if (kind === 'discharge') sql(`INSERT INTO econ_discharge_legs VALUES (?, ?, ?, 1)
          ON CONFLICT(site, owner_id, sol) DO UPDATE SET count = count + 1`).run(site, owner_id, sol);
        written++;
        for (const watch of watchers) watch(site, thing_id, sol);
      }
      if (charges) for (const charge of charges) addCharge(charge ?? {});
      stats.rows += written;
    } catch (error) {
      // The world's turn rolls back with it: the meter and the world never part.
      stats.failed++;
      report('write failed', error);
      throw error;
    }
  }

  const reserved = (name) => sql('SELECT id FROM players WHERE name = ?').get(name)?.id;
  const title_mJ = (site, owner) => sql('SELECT mJ FROM econ_titles WHERE site = ? AND owner_id = ?').get(site, owner)?.mJ ?? 0;
  const title = (site, owner) => joules(title_mJ(site, owner));
  const entry = `INSERT INTO econ_ledger (time, site, kind, from_id, to_id, mJ, ref)
    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`;
  const giftFields = 'id, time, expires_at, site, from_id, to_id, kind, asset_id';
  const journal = makeBookStore(db, sql);
  const payments = makeGridPayments(db, sql, (receipt) => {
    const { time, site, bank_owner, giver_owner, price_J, order_id } = receipt;
    const row = sql(entry).get(time, site, 'delivery', bank_owner, giver_owner, millis(price_J), String(order_id));
    market.logDelivery(row.seq, receipt);
    return row;
  });
  const market = makeMarketStore(db, sql, payments.close);
  const archivedDeliveries = makeDeliveryArchive(db, sql);
  installPromisePauses(db);
  function moveTitle(site, from, to, J) {
    if (!money(J) || J < 0 || from === to) throw new Error('invalid economy transfer');
    if (!J) return;
    const debit = title_mJ(site, from) - millis(J), credit = title_mJ(site, to) + millis(J);
    if (!whole(debit) || !whole(credit)) throw new Error('title out of range');
    const move = sql(`INSERT INTO econ_titles VALUES (?, ?, ?) ON CONFLICT(site, owner_id) DO UPDATE SET mJ = excluded.mJ`);
    const remove = sql('DELETE FROM econ_titles WHERE site = ? AND owner_id = ?');
    for (const [owner, mJ] of [[from, debit], [to, credit]]) {
      if (mJ) move.run(site, owner, mJ);
      else remove.run(site, owner);
    }
  }
  function transfer(time, site, kind, from, to, J, ref = null, bankMove) {
    moveTitle(site, from, to, J);
    const row = sql(entry).get(time, site, kind, from, to, millis(J), ref);
    if (bankMove?.mJ) market.bankMove(row.seq, bankMove.from, bankMove.to, bankMove.mJ);
    return row;
  }
  return {
    meter,
    market, journal, archivedDeliveries,
    pendingGrid: payments.pending,
    bookGrid(id, parent, receipt) {
      moveTitle(receipt.site, receipt.bank_owner, receipt.giver_owner, receipt.price_J);
      return payments.add(id, parent, receipt);
    },
    flushGrid: payments.flush,
    flushGridDue: payments.flushDue,
    /** Rows written and failed calls in this process. */
    meterStats: () => ({ ...stats }),
    /** Call `fn(site, thing_id, sol)` for every meter row written from now on. Returns a function that stops it. */
    watch(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    /**
     * Zero the old placeholder balances. Returns how many rows it changed.
     */
    zeroLegacyBalances: () => sql('UPDATE players SET balance_J = 0 WHERE balance_J <> 0').run().changes,
    legacyBalances: () => sql('SELECT count(*) AS n FROM players WHERE balance_J <> 0').get().n,
    founder: () => reserved('FOUNDER'),
    publicOwner: () => reserved('PUBLIC'),
    title, title_mJ,
    owed: (owner, site) => Math.max(0, -title(site, owner)),
    /** Economy writes are part of a world transaction. */
    transfer,
    pay: (time, site, from, to, J) => transfer(time, site, 'pay', from, to, J),
    plotSites: (owner) => sql("SELECT DISTINCT site FROM world_parcels WHERE owner_id = ? AND kind = 'plot'").all(owner).map(({ site }) => site),
    thing: (id) => sql('SELECT site, owner_id FROM things WHERE id = ?').get(id),
    plot: (id) => sql('SELECT site, owner_id, kind FROM world_parcels WHERE id = ?').get(id),
    outgoingGifts(from, time) {
      sql('DELETE FROM econ_gifts WHERE from_id = ? AND accepted_seq IS NULL AND expires_at <= ?').run(from, time);
      return sql('SELECT kind, asset_id FROM econ_gifts WHERE from_id = ? AND accepted_seq IS NULL').all(from);
    },
    offerGift: (time, expires, site, from, to, kind, asset) => sql(`INSERT INTO econ_gifts
      (time, expires_at, site, from_id, to_id, kind, asset_id) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${giftFields}`)
      .get(time, expires, site, from, to, kind, asset),
    gift: (id) => sql(`SELECT ${giftFields} FROM econ_gifts WHERE id = ? AND accepted_seq IS NULL`).get(id),
    declineGift: (id) => sql('DELETE FROM econ_gifts WHERE id = ?').run(id),
    acceptGift(time, gift, bank_mJ, things) {
      const { id, site, from_id, to_id, kind, asset_id } = gift;
      const row = sql(entry).get(time, site, 'give', from_id, to_id, 0, asset_id);
      sql('UPDATE econ_gifts SET accepted_seq = ?, bank_mJ = ? WHERE id = ?').run(row.seq, bank_mJ, id);
      market.recordMoves(row, things ?? (kind === 'thing' ? [asset_id] : []), kind === 'plot' ? asset_id : null);
      return row;
    },
    ledgerHead: (site) => sql('SELECT seq FROM econ_ledger WHERE site = ? ORDER BY seq DESC LIMIT 1').get(site)?.seq ?? 0,
    ledgerPage: (site, before, limit) => sql(`SELECT l.*, g.kind AS gift_kind, pf.name AS from_name, pt.name AS to_name
      FROM econ_ledger l
      LEFT JOIN econ_gifts g ON g.accepted_seq = l.seq
      LEFT JOIN players pf ON pf.id = l.from_id
      LEFT JOIN players pt ON pt.id = l.to_id
      WHERE l.site = ? AND l.seq < ? ORDER BY l.seq DESC LIMIT ?`).all(site, before, limit).map(({ gift_kind, ...row }) => {
      const ref_kind = row.ref === null || row.ref === undefined ? null
        : row.kind === 'give' ? gift_kind ?? (row.ref.startsWith('plot-') ? 'plot' : 'thing')
        : row.kind === 'trade' ? 'offer'
        : row.kind === 'rent' ? 'rental'
        : row.kind === 'rent_bank' ? (/^\d+$/.test(row.ref) && !sql('SELECT 1 FROM things WHERE id = ?').get(row.ref) ? 'rental' : 'thing')
        : row.kind === 'loan' || row.kind === 'repay' || row.kind === 'default' ? 'loan'
        : row.kind === 'delivery' ? 'order'
        : row.kind === 'socket' || row.kind === 'bank_recovery' ? 'thing'
        : null;
      return { ...row, ref_kind };
    }),
    giftsPage: (site, time, before, limit) => sql(`SELECT ${giftFields} FROM econ_gifts WHERE site = ? AND accepted_seq IS NULL
      AND expires_at > ? AND id < ? ORDER BY id DESC LIMIT ?`).all(site, time, before, limit),
    ownerGifts: (site, id, time) => sql(`SELECT ${giftFields} FROM econ_gifts WHERE site = ? AND (from_id = ? OR to_id = ?)
      AND accepted_seq IS NULL AND expires_at > ? ORDER BY id LIMIT 50`).all(site, id, id, time),
    player(id) {
      const row = sql('SELECT id, name FROM players WHERE id = ?').get(id);
      return row && { id: row.id, name: row.name };
    },
    /** The site a thing is at, or was when it was last metered. */
    thingSite(id, sites) {
      const row = sql('SELECT site FROM things WHERE id = ?').get(id);
      if (row) return row.site;
      return sites.find((site) => sql('SELECT 1 FROM econ_meter WHERE site = ? AND thing_id = ? LIMIT 1').get(site, id));
    },
    /** The newest sol below `before` that a site has rows for. */
    solBefore: (site, before, owner = null) => sql(`SELECT max(sol) AS sol FROM econ_meter INDEXED BY econ_meter_by_sol
      WHERE site = ? AND sol < ? AND (? IS NULL OR owner_id = ?)`).get(site, before, owner, owner).sol,
    // (Totals are read as reals: exact up to 2^53, and never too large for a number.)
    /** A site's totals for one sol: [{ kind, mJ, ms }]. */
    siteSol: (site, sol, owner = null) => sql(`SELECT kind, CAST(sum(mJ) AS REAL) AS mJ, CAST(sum(ms) AS REAL) AS ms FROM econ_meter INDEXED BY econ_meter_by_sol
      WHERE site = ? AND sol = ? AND (? IS NULL OR owner_id = ?) GROUP BY kind`).all(site, sol, owner, owner),
    groundwork: (site, plot) => sql(`SELECT coalesce(sum(mJ), 0) AS mJ FROM econ_meter
      WHERE site = ? AND thing_id = ? AND kind = 'groundwork'`).get(site, plot).mJ,
    /** A thing's rows below sol `before`, newest sol first: [{ sol, kind, mJ, ms }], lazily. */
    thingRows: (site, id, before, owner = null) => sql(`SELECT sol, kind, CAST(sum(mJ) AS REAL) AS mJ, CAST(sum(ms) AS REAL) AS ms FROM econ_meter
      WHERE site = ? AND thing_id = ? AND sol < ? AND (? IS NULL OR owner_id = ?) GROUP BY sol, kind ORDER BY sol DESC`).iterate(site, id, before, owner, owner),
    charges: (id, before, limit) => sql(`SELECT seq, site, owner_id, source_id, t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ
      FROM econ_charges WHERE thing_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(id, before, limit),
    /** Every owner's title at a site: [{ owner_id, J }]. */
    titles: (site) => sql('SELECT owner_id, J, mJ FROM econ_titles WHERE site = ? AND mJ <> 0 ORDER BY owner_id').all(site),
    meterStart: (site) => sql('SELECT meter_start FROM world_sites WHERE site = ?').get(site)?.meter_start,
    book: (site) => sql('SELECT time, result, prune_at FROM econ_books WHERE site = ?').get(site),
    postponePrune: (site, time) => sql('UPDATE econ_books SET prune_at = ? WHERE site = ?').run(time, site),
    saveBook: (site, time, result, finished = time) => sql(`INSERT INTO econ_books VALUES (?, ?, ?, ?)
      ON CONFLICT(site) DO UPDATE SET time = excluded.time, result = excluded.result, prune_at = excluded.prune_at`)
      .run(site, time, JSON.stringify(result), finished + 1),
    pruneRecharges(site, before, time) {
      const rows = sql('SELECT * FROM econ_charges WHERE site = ? AND t1 <= ? ORDER BY t1, seq LIMIT 256').all(site, before);
      const move = sql(`INSERT INTO econ_recharge_archive VALUES (?, ?, ?, ?)
        ON CONFLICT(site, thing_id) DO UPDATE SET in_mJ = in_mJ + excluded.in_mJ, loss_mJ = loss_mJ + excluded.loss_mJ`);
      const remove = sql('DELETE FROM econ_charges WHERE seq = ?');
      for (const row of rows) {
        if (Math.abs(row.in_mJ + row.loss_mJ - row.direct_mJ - row.discharged_mJ) > 4) throw new Error('invalid recharge ' + row.seq);
        move.run(site, row.thing_id, row.in_mJ, row.loss_mJ);
        remove.run(row.seq);
      }
      // Give the world a turn between chunks even after a long absence.
      sql('UPDATE econ_books SET prune_at = ? WHERE site = ?').run(rows.length === 256 ? time + 10 : null, site);
      return rows.length;
    },
    archivedRecharges: (site) => site === undefined
      ? sql('SELECT * FROM econ_recharge_archive').iterate()
      : sql('SELECT * FROM econ_recharge_archive WHERE site = ?').iterate(site),
    /** Whole tables, for the audit and nothing else. */
    meterRows: (site, fromSol, untilSol) => fromSol !== undefined
      ? sql('SELECT * FROM econ_meter WHERE site = ? AND sol >= ? AND sol < ?').iterate(site, fromSol, untilSol)
      : site === undefined ? sql('SELECT * FROM econ_meter').iterate()
      : sql('SELECT * FROM econ_meter WHERE site = ?').iterate(site),
    allTitles: () => sql('SELECT site, owner_id, J, mJ FROM econ_titles').iterate(),
    ledger: (site = null) => sql(`SELECT l.*, coalesce(g.bank_mJ, b.mJ) AS bank_mJ, b.from_id AS bank_from, b.to_id AS bank_to
      FROM econ_ledger l LEFT JOIN econ_gifts g ON g.accepted_seq = l.seq
      LEFT JOIN econ_bank_moves b ON b.seq = l.seq WHERE (? IS NULL OR l.site = ?) ORDER BY l.seq`).iterate(site, site),
    allCharges: (site) => site === undefined ? sql('SELECT * FROM econ_charges ORDER BY seq').iterate()
      : sql('SELECT * FROM econ_charges WHERE site = ? ORDER BY t1, seq').iterate(site),
    chargeLegs: (site, fromSol, untilSol) => fromSol !== undefined
      ? sql('SELECT * FROM econ_charge_legs WHERE site = ? AND sol >= ? AND sol < ?').iterate(site, fromSol, untilSol)
      : site === undefined ? sql('SELECT * FROM econ_charge_legs').iterate()
      : sql('SELECT * FROM econ_charge_legs WHERE site = ?').iterate(site),
    dischargeLegs: (site, fromSol, untilSol) => fromSol !== undefined
      ? sql('SELECT * FROM econ_discharge_legs WHERE site = ? AND sol >= ? AND sol < ?').iterate(site, fromSol, untilSol)
      : site === undefined ? sql('SELECT * FROM econ_discharge_legs').iterate()
      : sql('SELECT * FROM econ_discharge_legs WHERE site = ?').iterate(site),
  };
}
