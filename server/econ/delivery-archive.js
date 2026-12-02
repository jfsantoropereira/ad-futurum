import { marsTime } from '../../shared/marstime.js';
import { millis } from './money.js';

const BATCH = 128;

export function makeDeliveryArchive(db, sql) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS econ_delivery_archive (
      site TEXT NOT NULL, sol INTEGER NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, asset TEXT NOT NULL,
      given INTEGER NOT NULL, kept INTEGER NOT NULL, dust REAL NOT NULL, regolith REAL NOT NULL,
      cost INTEGER NOT NULL, paid INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(site, sol, kind, owner, asset)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS econ_delivery_cut (
      site TEXT PRIMARY KEY, seq INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS econ_delivery_order ON econ_deliveries(site, json_extract(delivery, '$.order_id'), seq);
    CREATE INDEX IF NOT EXISTS econ_delivery_wire ON econ_deliveries(site, json_extract(delivery, '$.link_id'), seq);
    CREATE TABLE IF NOT EXISTS econ_delivery_carry (
      site TEXT NOT NULL, kind TEXT NOT NULL, id INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(site, kind, id)
    ) STRICT, WITHOUT ROWID;
  `);

  const head = (site) => sql('SELECT seq FROM econ_delivery_cut WHERE site = ?').get(site)?.seq ?? 0;
  const state = (site, kind) => ({
    get(id) {
      const row = sql('SELECT state FROM econ_delivery_carry WHERE site = ? AND kind = ? AND id = ?').get(site, kind, id);
      return row && JSON.parse(row.state);
    },
    set(id, value) {
      sql(`INSERT INTO econ_delivery_carry VALUES (?, ?, ?, ?)
        ON CONFLICT(site, kind, id) DO UPDATE SET state = excluded.state`).run(site, kind, id, JSON.stringify(value));
    },
  });
  const summaries = (site) => sql('SELECT * FROM econ_delivery_archive WHERE site = ? ORDER BY sol, kind').iterate(site);
  return {
    head, state, summaries,
    page(site, before, checked) {
      const rows = sql(`SELECT d.*, l.time, l.J, l.from_id, l.to_id, l.ref FROM econ_deliveries d
        JOIN econ_ledger l USING(seq) WHERE d.site = ? AND d.seq <= ? ORDER BY d.seq LIMIT ?`).all(site, checked, BATCH);
      const newer = rows.findIndex(({ time }) => time > before);
      return { rows: newer < 0 ? rows : rows.slice(0, newer), more: newer < 0 && rows.length === BATCH };
    },
    prune(site, rows) {
      const orders = new Set(), wires = new Set();
      for (const { seq, delivery, dust_m3, regolith_m3, cost_mJ, J, time } of rows) {
        const row = JSON.parse(delivery);
        const { kind = 'soil', bank_owner, bin_owner, bank, bin_id, given_mJ = 0,
          delivered_mJ = 0, order_id, link_id } = row;
        const sol = row.sol ?? marsTime(time).sol;
        sql(`INSERT INTO econ_delivery_archive VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT(site, sol, kind, owner, asset) DO UPDATE SET
            given = given + excluded.given, kept = kept + excluded.kept, dust = dust + excluded.dust,
            regolith = regolith + excluded.regolith, cost = cost + excluded.cost,
            paid = paid + excluded.paid, count = count + 1`)
          .run(site, sol, kind, bank_owner ?? bin_owner, bank ?? bin_id,
            given_mJ, delivered_mJ, dust_m3, regolith_m3, cost_mJ, millis(J));
        orders.add(order_id);
        if (link_id ?? row.par) wires.add(link_id ?? order_id);
        sql('DELETE FROM econ_deliveries WHERE seq = ?').run(seq);
      }
      for (const [kind, ids] of [['order', orders], ['wire', wires]]) for (const id of ids) {
        const receipt = kind === 'order' ? 'order_id' : 'link_id';
        const stillNeeded = sql(`SELECT 1 FROM econ_deliveries WHERE site = ? AND json_extract(delivery, '$.${receipt}') = ?
          UNION ALL SELECT 1 FROM econ_market WHERE id = ? LIMIT 1`).get(site, id, id);
        if (!stillNeeded) {
          for (const table of ['econ_delivery_carry', 'econ_book_invoices']) {
            sql(`DELETE FROM ${table} WHERE site = ? AND kind = ? AND id = ?`).run(site, kind, id);
          }
        }
      }
      const last = rows.at(-1);
      if (last) sql('INSERT INTO econ_delivery_cut VALUES (?, ?) ON CONFLICT(site) DO UPDATE SET seq = excluded.seq').run(site, last.seq);
    },
  };
}
