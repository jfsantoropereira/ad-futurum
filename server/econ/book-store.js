export function makeBookStore(db, sql) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS econ_book_progress (
      site TEXT PRIMARY KEY, state TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS econ_book_titles (
      site TEXT NOT NULL, owner_id TEXT NOT NULL, mJ INTEGER NOT NULL,
      PRIMARY KEY(site, owner_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS econ_book_titles_nonzero ON econ_book_titles(site, owner_id) WHERE mJ <> 0;
    CREATE TABLE IF NOT EXISTS econ_book_invoices (
      site TEXT NOT NULL, kind TEXT NOT NULL, id INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(site, kind, id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS econ_book_meter (
      site TEXT NOT NULL, kind TEXT NOT NULL, sol INTEGER NOT NULL, id TEXT NOT NULL, mJ INTEGER NOT NULL,
      PRIMARY KEY(site, kind, sol, id)
    ) STRICT, WITHOUT ROWID;
    -- Where the books' battery and bank spans start: a site's ledger head, battery and bank levels,
    -- the meter's running totals and the embodied energy of its things at one instant (audit.js markEconomy).
    -- The last few are kept so a check can start from the newest mark at or before its own time.
    CREATE TABLE IF NOT EXISTS econ_marks (
      site TEXT NOT NULL, time INTEGER NOT NULL, ledger_seq INTEGER NOT NULL, mark TEXT NOT NULL,
      PRIMARY KEY(site, time)
    ) STRICT, WITHOUT ROWID;
    -- The last on-demand check of a site's books (books.check()), kept apart from the sol verdict in
    -- econ_books so a check at any time never moves the next sol boundary.
    CREATE TABLE IF NOT EXISTS econ_book_checks (
      site TEXT PRIMARY KEY, time INTEGER NOT NULL, result TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
  `);
  const MARKS_KEPT = 8;
  // Things are the world's table; an economy store opened on its own has none.
  const hasThings = () => Boolean(sql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'things'").get());

  function invoice(site, kind) {
    return {
      get(id) {
        const row = sql('SELECT state FROM econ_book_invoices WHERE site = ? AND kind = ? AND id = ?').get(site, kind, id);
        return row && JSON.parse(row.state);
      },
      set(id, state) {
        sql(`INSERT INTO econ_book_invoices VALUES (?, ?, ?, ?)
          ON CONFLICT(site, kind, id) DO UPDATE SET state = excluded.state`).run(site, kind, id, JSON.stringify(state));
      },
    };
  }

  return (site) => ({
    get() {
      const row = sql('SELECT state FROM econ_book_progress WHERE site = ?').get(site);
      return row && JSON.parse(row.state);
    },
    save(state) {
      sql(`INSERT INTO econ_book_progress VALUES (?, ?)
        ON CONFLICT(site) DO UPDATE SET state = excluded.state`).run(site, JSON.stringify(state));
    },
    page(after, through, limit) {
      return sql(`SELECT l.*, coalesce(g.bank_mJ, b.mJ) AS bank_mJ, d.site AS delivery_site,
        d.delivery, d.dust_m3, d.regolith_m3, d.cost_mJ FROM econ_ledger l
        LEFT JOIN econ_gifts g ON g.accepted_seq = l.seq
        LEFT JOIN econ_bank_moves b ON b.seq = l.seq
        LEFT JOIN econ_deliveries d ON d.seq = l.seq
        WHERE l.site = ? AND l.seq > ? AND l.seq <= ? ORDER BY l.seq LIMIT ?`).all(site, after, through, limit);
    },
    titles: () => sql('SELECT owner_id, mJ FROM econ_book_titles WHERE site = ? AND mJ <> 0').all(site),
    addTitles(rows) {
      const add = sql(`INSERT INTO econ_book_titles VALUES (?, ?, ?)
        ON CONFLICT(site, owner_id) DO UPDATE SET mJ = mJ + excluded.mJ RETURNING mJ`);
      const remove = sql('DELETE FROM econ_book_titles WHERE site = ? AND owner_id = ?');
      for (const [id, mJ] of rows) {
        if (!mJ) continue;
        const owner = id.slice(site.length + 1);
        if (!add.get(site, owner, mJ).mJ) remove.run(site, owner);
      }
    },
    orders: invoice(site, 'order'),
    wires: invoice(site, 'wire'),
    addMeter(kind, rows) {
      for (const [id, mJ] of rows) {
        sql(`INSERT INTO econ_book_meter VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(site, kind, sol, id) DO UPDATE SET mJ = mJ + excluded.mJ`)
          .run(site, kind, Number(id.slice(id.lastIndexOf('|') + 1)), id, mJ);
      }
    },
    metered(from, until) {
      const read = (kind) => new Map(sql('SELECT id, mJ FROM econ_book_meter WHERE site = ? AND kind = ? AND sol >= ? AND sol < ?')
        .all(site, kind, from, until).map(({ id, mJ }) => [id, mJ]));
      return { energyBilled: read('energy'), gridBilled: read('grid'), gridLoss: read('grid_loss') };
    },

    /** The newest mark at or before `time` (or the newest of all), as stored: { time, ledger_seq, mark }. */
    mark(time = Infinity) {
      return sql(`SELECT time, ledger_seq, mark FROM econ_marks WHERE site = ? AND time <= ?
        ORDER BY time DESC LIMIT 1`).get(site, Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER);
    },
    marks: () => sql('SELECT time, ledger_seq FROM econ_marks WHERE site = ? ORDER BY time').all(site),
    saveMark(time, ledgerSeq, text) {
      sql(`INSERT INTO econ_marks VALUES (?, ?, ?, ?)
        ON CONFLICT(site, time) DO UPDATE SET ledger_seq = excluded.ledger_seq, mark = excluded.mark`).run(site, time, ledgerSeq, text);
      sql(`DELETE FROM econ_marks WHERE site = ? AND time NOT IN
        (SELECT time FROM econ_marks WHERE site = ? ORDER BY time DESC LIMIT ?)`).run(site, site, MARKS_KEPT);
    },
    check() {
      const row = sql('SELECT time, result FROM econ_book_checks WHERE site = ?').get(site);
      return row && { time: row.time, ...JSON.parse(row.result) };
    },
    saveCheck(time, result) {
      sql(`INSERT INTO econ_book_checks VALUES (?, ?, ?)
        ON CONFLICT(site) DO UPDATE SET time = excluded.time, result = excluded.result`).run(site, time, JSON.stringify(result));
    },
    /** The meter's running totals across every sol, by thing, owner and kind: [{ thing_id, owner_id, kind, mJ, ms, rows }]. */
    meterTotals: () => sql(`SELECT thing_id, owner_id, kind, sum(mJ) AS mJ, sum(ms) AS ms, count(*) AS rows FROM econ_meter
      WHERE site = ? GROUP BY thing_id, owner_id, kind`).all(site),
    /** Bank energy that changed hands with a ledger entry after `after` and by `time`. */
    bankMoves: (after, time) => sql(`SELECT l.seq, l.from_id, l.to_id, coalesce(g.bank_mJ, b.mJ) AS bank_mJ,
      b.from_id AS bank_from, b.to_id AS bank_to FROM econ_ledger l
      LEFT JOIN econ_gifts g ON g.accepted_seq = l.seq LEFT JOIN econ_bank_moves b ON b.seq = l.seq
      WHERE l.site = ? AND l.seq > ? AND l.time <= ? AND coalesce(g.bank_mJ, b.mJ) IS NOT NULL ORDER BY l.seq`).all(site, after, time),
    /** What each thing at the site came with, and the energy embodied in what it holds. */
    things() {
      if (!hasThings()) return [];
      return sql(`SELECT id, owner_id, json_extract(json, '$.born_mJ') AS born_mJ,
        json_extract(json, '$.born_owner_id') AS born_owner_id,
        json_extract(json, '$.embodied_mJ') AS embodied_mJ FROM things WHERE site = ?`).all(site);
    },
    held_mJ: () => sql('SELECT coalesce(sum(mJ), 0) AS mJ FROM econ_holds WHERE site = ?').get(site).mJ,
  });
}
