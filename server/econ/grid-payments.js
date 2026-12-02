import { marsTime } from '../../shared/marstime.js';
import { addMoney } from './money.js';

export const GRID_INVOICES = { interval_ms: 3_600_000 };

export function makeGridPayments(db, sql, post) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS econ_grid_payments (
      id INTEGER PRIMARY KEY, parent INTEGER, site TEXT NOT NULL, receipt TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_grid_payment_parent ON econ_grid_payments(parent);
    CREATE INDEX IF NOT EXISTS econ_grid_payment_site ON econ_grid_payments(site, id);
  `);
  function flush(id) {
    const row = sql('DELETE FROM econ_grid_payments WHERE id = ? RETURNING receipt').get(id);
    if (row) return post(JSON.parse(row.receipt));
  }
  const due = (receipt, time) => time - receipt.from >= GRID_INVOICES.interval_ms || marsTime(time).sol !== receipt.sol;
  return {
    flushDue(id, time, force) {
      const row = sql('SELECT receipt FROM econ_grid_payments WHERE id = ?').get(id);
      if (row && (force || due(JSON.parse(row.receipt), time))) flush(id);
    },
    flush,
    close(id) {
      for (const row of sql('SELECT id FROM econ_grid_payments WHERE id = ? OR parent = ? ORDER BY id').all(id, id)) flush(row.id);
    },
    pending(site) {
      const rows = site === undefined ? sql('SELECT id, receipt FROM econ_grid_payments ORDER BY id').all()
        : sql('SELECT id, receipt FROM econ_grid_payments WHERE site = ? ORDER BY id').all(site);
      return rows.map(({ id, receipt }) => ({ id, ...JSON.parse(receipt) }));
    },
    add(id, parent, receipt) {
      const row = sql('SELECT receipt FROM econ_grid_payments WHERE id = ?').get(id);
      const previous = row && JSON.parse(row.receipt);
      // Keep different sols and the old rounding rule on separate invoices.
      const same = previous?.sol === receipt.sol && previous.rounding === receipt.rounding;
      if (previous && !same) flush(id);
      const payment = same ? {
        ...previous, time: receipt.time, given_mJ: previous.given_mJ + receipt.given_mJ,
        delivered_mJ: previous.delivered_mJ + receipt.delivered_mJ,
        price_J: addMoney(previous.price_J, receipt.price_J), legs: previous.legs + 1,
        ...(receipt.order_progress && { order_progress: receipt.order_progress }),
      } : { ...receipt, legs: 1 };
      sql(`INSERT INTO econ_grid_payments VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET receipt = excluded.receipt`).run(id, parent, receipt.site, JSON.stringify(payment));
      if (due(payment, receipt.time)) return flush(id);
    },
  };
}
