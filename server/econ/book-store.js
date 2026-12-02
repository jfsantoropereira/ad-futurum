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
  `);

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
  });
}
