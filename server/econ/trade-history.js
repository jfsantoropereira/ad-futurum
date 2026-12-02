import { SOL_MS } from '../../shared/marstime.js';

const windowMs = Math.floor(10 * SOL_MS);
const tradeTime = "json_extract(trade, '$.time')";
const plotKey = "json_extract(trade, '$.plot')";
const designKey = "json_extract(trade, '$.design_id')";
const clean = "json_extract(trade, '$.round_trip') IS NOT 1";

export function makeTradeHistory(db, sql) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS econ_asset_moves (
      kind TEXT NOT NULL, asset_id TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES econ_ledger(seq),
      PRIMARY KEY (kind, asset_id, seq)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS econ_trade_prices_all ON econ_trades
      (site, ${plotKey}, ${designKey}, ${tradeTime} DESC, seq DESC);
    CREATE INDEX IF NOT EXISTS econ_trade_prices ON econ_trades
      (site, ${plotKey}, ${designKey}, ${tradeTime} DESC, seq DESC) WHERE ${clean};
    CREATE INDEX IF NOT EXISTS econ_trade_pairs ON econ_ledger
      (site, min(from_id, to_id), max(from_id, to_id), time, seq) WHERE kind = 'trade';
  `);

  function recordMoves(entry, things, plot) {
    const { seq, site, time } = entry;
    // A gift follows the ledger direction. A sale or foreclosure conveys
    // the asset in the opposite direction from title.
    const recipient = entry.kind === 'give' ? entry.to_id : entry.from_id;
    const assets = things.map((id) => ['thing', id]);
    if (plot) assets.push(['plot', plot]);
    for (const [kind, id] of assets) {
      const departure = sql(`SELECT m.seq FROM econ_asset_moves m JOIN econ_ledger l USING (seq)
        WHERE m.kind = ? AND m.asset_id = ? AND m.seq < ? AND l.site = ? AND l.time BETWEEN ? AND ?
        AND (CASE l.kind WHEN 'give' THEN l.from_id ELSE l.to_id END) = ?
        ORDER BY m.seq DESC LIMIT 1`).get(kind, id, seq, site, time - windowMs, time, recipient);
      sql('INSERT INTO econ_asset_moves VALUES (?, ?, ?)').run(kind, id, seq);
      if (!departure) continue;
      // Include the outward sale when the loop closes by gift or foreclosure.
      sql(`UPDATE econ_trades SET trade = json_set(trade, '$.round_trip', json('true'))
        WHERE ${clean} AND seq IN (SELECT seq FROM econ_asset_moves
          WHERE kind = ? AND asset_id = ? AND seq BETWEEN ? AND ?)`).run(kind, id, departure.seq, seq);
    }
  }

  function tapeRow({ seq, trade: json }) {
    const trade = JSON.parse(json);
    const { site, time, buyer_id, seller_id } = trade;
    const { n } = sql(`SELECT count(*) AS n FROM econ_ledger WHERE kind = 'trade' AND site = ?
      AND min(from_id, to_id) = min(?, ?) AND max(from_id, to_id) = max(?, ?)
      AND time >= ? AND (time, seq) <= (?, ?)`)
      .get(site, buyer_id, seller_id, buyer_id, seller_id, time - windowMs, time, seq);
    return { seq, round_trip: false, ...trade, pair_trades_10_sols: n };
  }

  return {
    recordMoves,
    trade(entry, trade) {
      sql('INSERT INTO econ_trades VALUES (?, ?, ?)').run(entry.seq, entry.site, JSON.stringify(trade));
      recordMoves(entry, trade.thing_ids, trade.plot);
      return tapeRow(sql('SELECT seq, trade FROM econ_trades WHERE seq = ?').get(entry.seq));
    },
    trades: (site, before, limit) => sql('SELECT seq, trade FROM econ_trades WHERE site = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
      .all(site, before, limit).map(tapeRow),
    tradePrices(site, time, { design_id = null, plot = null }) {
      const prices = `SELECT json_extract(trade, '$.price_J') AS J FROM econ_trades
        WHERE site = ? AND ${plotKey} IS ? AND ${designKey} IS ?`;
      const key = [site, plot, design_id];
      const latest = (filter) => sql(`${prices} ${filter} AND ${tradeTime} <= ?
        ORDER BY ${tradeTime} DESC, seq DESC LIMIT 1`).get(...key, time)?.J ?? null;
      const last_trade_J = latest('AND ' + clean), latest_trade_J = latest('');
      const last = { last_trade_J, ...(latest_trade_J !== last_trade_J && { latest_trade_J }) };
      if (plot) return last;
      const recent = sql(`${prices} AND ${clean} AND ${tradeTime} BETWEEN ? AND ? ORDER BY J`).all(...key, time - windowMs, time);
      const n = recent.length, mid = Math.floor(n / 2);
      const median = !n ? null : n % 2 ? recent[mid].J : recent[mid - 1].J + (recent[mid].J - recent[mid - 1].J) / 2;
      return { ...last, median_trade_J_10_sols: median, trades_10_sols: n };
    },
  };
}
