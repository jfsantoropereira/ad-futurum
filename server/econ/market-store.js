import { joules, millis } from './money.js';
import { makeTradeHistory } from './trade-history.js';

export function makeMarketStore(db, sql, settlePayments) {
  const expiry = "kind IN ('buy', 'delivery', 'energy', 'energy_sell', 'grid_redeem')";
  db.exec(`
    CREATE TABLE IF NOT EXISTS econ_market (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('sell','buy','rent','loan','delivery','energy','energy_sell','grid_link','grid_redeem')),
      owner_id TEXT NOT NULL, time INTEGER NOT NULL, expires INTEGER,
      asset_kind TEXT, asset_id TEXT, terms TEXT NOT NULL,
      taker_id TEXT, started INTEGER, due INTEGER,
      parent_id INTEGER REFERENCES econ_market(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_market_site ON econ_market(site, kind, id);
    CREATE INDEX IF NOT EXISTS econ_market_asset ON econ_market(asset_kind, asset_id);
    CREATE INDEX IF NOT EXISTS econ_market_owner ON econ_market(owner_id);
    CREATE INDEX IF NOT EXISTS econ_market_due ON econ_market(due) WHERE due IS NOT NULL;
    CREATE INDEX IF NOT EXISTS econ_market_taker ON econ_market(taker_id) WHERE kind = 'grid_link';
    CREATE INDEX IF NOT EXISTS econ_market_parent ON econ_market(parent_id) WHERE parent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS econ_market_expiry ON econ_market(expires) WHERE ${expiry};
    CREATE INDEX IF NOT EXISTS econ_market_grid_links ON econ_market(site, id)
      WHERE kind IN ('grid_link', 'grid_redeem');
    CREATE INDEX IF NOT EXISTS econ_grid_source ON econ_market(site, json_extract(terms, '$.link.source'), id)
      WHERE kind IN ('grid_link', 'grid_redeem');
    CREATE INDEX IF NOT EXISTS econ_grid_sink ON econ_market(site, json_extract(terms, '$.link.into'), id)
      WHERE kind IN ('grid_link', 'grid_redeem');
    CREATE INDEX IF NOT EXISTS econ_market_redemption ON econ_market(owner_id, site,
      json_extract(terms, '$.link.source'))
      WHERE kind = 'grid_redeem';
    CREATE TABLE IF NOT EXISTS econ_grid_clock (
      site TEXT PRIMARY KEY, next INTEGER NOT NULL, sample TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS econ_grid_round (
      site TEXT PRIMARY KEY, time INTEGER NOT NULL, progress TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS econ_grid_stopped (
      site TEXT NOT NULL, id INTEGER NOT NULL, time INTEGER NOT NULL, error TEXT NOT NULL,
      PRIMARY KEY(site, time, id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS econ_grid_closed (
      site TEXT NOT NULL, id INTEGER NOT NULL, time INTEGER NOT NULL, note TEXT NOT NULL,
      PRIMARY KEY(site, time, id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS econ_holds (
      id INTEGER PRIMARY KEY, site TEXT NOT NULL, owner_id TEXT NOT NULL, mJ INTEGER NOT NULL CHECK(mJ > 0),
      J REAL GENERATED ALWAYS AS (mJ / 1000.0) VIRTUAL,
      ref INTEGER NOT NULL UNIQUE REFERENCES econ_market(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_holds_owner ON econ_holds(site, owner_id);
    CREATE TABLE IF NOT EXISTS econ_sockets (
      bank TEXT PRIMARY KEY, site TEXT NOT NULL, owner_id TEXT NOT NULL, price INTEGER NOT NULL CHECK(price >= 0)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_sockets_site ON econ_sockets(site, bank);
    CREATE TABLE IF NOT EXISTS econ_trades (
      seq INTEGER PRIMARY KEY REFERENCES econ_ledger(seq),
      site TEXT NOT NULL, trade TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_trades_site ON econ_trades(site, seq);
    CREATE TABLE IF NOT EXISTS econ_deliveries (
      seq INTEGER PRIMARY KEY REFERENCES econ_ledger(seq), site TEXT NOT NULL,
      dust_m3 REAL NOT NULL, regolith_m3 REAL NOT NULL, cost_mJ INTEGER NOT NULL, delivery TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_deliveries_site ON econ_deliveries(site, seq);
    CREATE TABLE IF NOT EXISTS econ_soil_costs (
      site TEXT PRIMARY KEY, dust REAL NOT NULL, regolith REAL NOT NULL, cost REAL NOT NULL, dust_cost REAL NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS econ_cancel_log (
      player_id TEXT NOT NULL, site TEXT NOT NULL, kind TEXT NOT NULL, canceled_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS econ_cancel_log_player ON econ_cancel_log(player_id, site, canceled_at);
    CREATE TABLE IF NOT EXISTS econ_bank_moves (
      seq INTEGER PRIMARY KEY REFERENCES econ_ledger(seq),
      from_id TEXT NOT NULL, to_id TEXT NOT NULL, mJ INTEGER NOT NULL CHECK(mJ > 0)
    ) STRICT;
  `);
  const live = '(taker_id IS NOT NULL OR expires IS NULL OR expires > ?)';
  const power = "kind IN ('energy', 'energy_sell', 'grid_redeem')";
  const ownership = "kind IN ('sell', 'rent', 'loan')";
  const held_mJ = (site, owner) => sql('SELECT coalesce(sum(mJ), 0) AS mJ FROM econ_holds WHERE site = ? AND owner_id = ?').get(site, owner).mJ;
  const row = (value) => value && { ...value, terms: JSON.parse(value.terms) };
  const giftPromise = (kind, asset, time) => sql(`SELECT id FROM econ_gifts
    WHERE kind = ? AND asset_id = ? AND accepted_seq IS NULL AND expires_at > ? LIMIT 1`).get(kind, asset, time);
  const nextDue = (query, skip) => {
    if (!skip) return sql(query + ' LIMIT 1').get();
    for (const item of sql(query).iterate()) if (!skip(item.id, item.time)) return item;
  };
  return {
    ...makeTradeHistory(db, sql),
    post: (site, kind, owner, time, expires, assetKind, asset, terms, parent = null) => row(sql(`INSERT INTO econ_market
      (site, kind, owner_id, time, expires, asset_kind, asset_id, terms, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
      .get(site, kind, owner, time, expires, assetKind, asset, JSON.stringify(terms), parent)),
    get: (id) => row(sql('SELECT * FROM econ_market WHERE id = ?').get(id)),
    activate: (id, taker, time, due, terms) => row(sql('UPDATE econ_market SET taker_id = ?, started = ?, due = ?, terms = ? WHERE id = ? RETURNING *')
      .get(taker, time, due, JSON.stringify(terms), id)),
    close(id) {
      settlePayments(id);
      return sql('DELETE FROM econ_market WHERE id = ?').run(id);
    },
    setTerms: (id, terms) => sql('UPDATE econ_market SET terms = ? WHERE id = ?').run(JSON.stringify(terms), id),
    gridLinks: (site) => sql(`SELECT * FROM econ_market WHERE site = ? AND kind IN ('grid_link', 'grid_redeem') ORDER BY id`).all(site).map(row),
    offerLinks: (id) => sql('SELECT * FROM econ_market WHERE parent_id = ? ORDER BY id').all(id).map(row),
    gridParties: (site) => sql(`SELECT expires, json_extract(terms, '$.link.seller') AS seller,
      json_extract(terms, '$.link.buyer') AS buyer FROM econ_market
      WHERE site = ? AND kind IN ('grid_link', 'grid_redeem') ORDER BY id`).all(site),
    gridAtAssets(site, assets, surplusOwner) {
      const scope = "site = ? AND kind IN ('grid_link', 'grid_redeem')";
      const ids = JSON.stringify(assets);
      return sql(`SELECT * FROM econ_market WHERE id IN (
        SELECT id FROM econ_market WHERE ${scope} AND json_extract(terms, '$.link.source') IN (SELECT value FROM json_each(?))
        UNION SELECT id FROM econ_market WHERE ${scope} AND json_extract(terms, '$.link.into') IN (SELECT value FROM json_each(?))
        UNION SELECT id FROM econ_market WHERE ${scope} AND json_extract(terms, '$.link.source') = 'surplus'
          AND json_extract(terms, '$.link.seller') = ?
      ) ORDER BY id`).all(site, ids, site, ids, site, surplusOwner).map(row);
    },
    gridFirst: (site, id) => row(sql(`SELECT * FROM econ_market WHERE site = ? AND kind IN ('grid_link', 'grid_redeem')
      AND id > ? ORDER BY id LIMIT 1`).get(site, id)),
    linkCount: (actor, site) => sql(`SELECT
      (SELECT count(*) FROM econ_market WHERE kind = 'grid_link' AND taker_id = ? AND site = ?) +
      (SELECT count(*) FROM econ_market WHERE kind = 'grid_redeem' AND owner_id = ? AND site = ?) AS n`)
      .get(actor, site, actor, site).n,
    redemption: (site, actor, source) => row(sql(`SELECT * FROM econ_market WHERE site = ? AND owner_id = ?
      AND kind = 'grid_redeem' AND json_extract(terms, '$.link.source') = ?
      ORDER BY id LIMIT 1`).get(site, actor, source)),
    gridSample: (site) => {
      const state = sql('SELECT sample FROM econ_grid_clock WHERE site = ?').get(site);
      return state ? JSON.parse(state.sample) : null;
    },
    powerAt: (site, limit = -1) => sql(`SELECT * FROM econ_market WHERE site = ? AND ${power} ORDER BY id LIMIT ?`).all(site, limit).map(row),
    powerSites: () => sql(`SELECT DISTINCT site FROM econ_market WHERE ${power}
      UNION SELECT site FROM econ_grid_clock ORDER BY site`).all().map(({ site }) => site),
    gridTick: (skip) => nextDue(`SELECT 'grid:' || c.site AS id, coalesce(r.time, c.next) AS time,
      r.time IS NOT NULL AS continuation FROM econ_grid_clock c LEFT JOIN econ_grid_round r USING (site)
      ORDER BY time, continuation DESC, c.site`, skip),
    gridDue: (site) => sql(`SELECT coalesce(r.time, c.next) AS time FROM econ_grid_clock c
      LEFT JOIN econ_grid_round r USING (site) WHERE c.site = ?`).get(site)?.time,
    gridCheckpoint: () => sql('SELECT coalesce(max(time), 0) AS time FROM econ_grid_round').get().time,
    gridRound: (site) => {
      const row = sql('SELECT time, progress FROM econ_grid_round WHERE site = ?').get(site);
      return row && { time: row.time, ...JSON.parse(row.progress) };
    },
    setGridRound: (site, { time, ...progress }) => sql(`INSERT INTO econ_grid_round VALUES (?, ?, ?)
      ON CONFLICT(site) DO UPDATE SET time = excluded.time, progress = excluded.progress`).run(site, time, JSON.stringify(progress)),
    clearGridRound: (site) => sql('DELETE FROM econ_grid_round WHERE site = ?').run(site),
    setGridClock: (site, next, sample) => sql(`INSERT INTO econ_grid_clock VALUES (?, ?, ?)
      ON CONFLICT(site) DO UPDATE SET next = excluded.next, sample = excluded.sample`).run(site, next, JSON.stringify(sample)),
    clearGridClock: (site) => sql('DELETE FROM econ_grid_clock WHERE site = ?').run(site),
    stopGridLink: (site, id, time, error) => sql('INSERT INTO econ_grid_stopped VALUES (?, ?, ?, ?)').run(site, id, time, error),
    // Links the grid closed by its rules (not failures, which go to econ_grid_stopped
    // and fail the audit): { id, time, code, reason, detail }.
    closeGridLink: (site, id, time, note) => sql('INSERT OR REPLACE INTO econ_grid_closed VALUES (?, ?, ?, ?)')
      .run(site, id, time, JSON.stringify(note)),
    closedGridLinks: (site) => sql('SELECT id, time, note FROM econ_grid_closed WHERE site = ? ORDER BY time DESC, id LIMIT 50').all(site)
      .map(({ id, time, note }) => ({ id, time, ...JSON.parse(note) })),
    stoppedGridLinks: (site) => sql('SELECT id, time, error FROM econ_grid_stopped WHERE site = ? ORDER BY time DESC, id LIMIT 50').all(site),
    gridMeter: (site, owner, sol) => sql(`SELECT thing_id, kind, mJ FROM econ_meter
      WHERE site = ? AND sol = ? AND kind IN ('curtailed','stored','store_loss','deposit','deposit_loss','discharged','build','grid_surplus')
      AND owner_id = ?`).all(site, sol, owner),
    deliveryOrders: (asset, time, kind = 'delivery') => sql(`SELECT * FROM econ_market WHERE kind = ?
      AND asset_id = ? AND expires > ? ORDER BY id`).all(kind, asset, time).map(row),
    closePowerAndDelivery(asset, owner) {
      const orders = sql("SELECT id FROM econ_market WHERE kind IN ('energy', 'delivery', 'energy_sell') AND asset_id = ? AND owner_id = ?")
        .all(asset, owner);
      const site = sql('SELECT site FROM things WHERE id = ?').get(asset)?.site;
      const links = site ? this.gridAtAssets(site, [asset], null) : [];
      for (const { id } of orders) this.close(id);
      for (const { id, terms: { link } } of links) {
        if (link.source === asset && link.seller === owner || link.into === asset && link.buyer === owner) this.close(id);
      }
      sql('DELETE FROM econ_sockets WHERE bank = ? AND owner_id = ?').run(asset, owner);
    },
    prune: (owner, time) => sql("DELETE FROM econ_market WHERE owner_id = ? AND taker_id IS NULL AND kind IN ('sell', 'energy_sell', 'loan') AND expires <= ? AND NOT EXISTS (SELECT 1 FROM econ_market AS link WHERE link.parent_id = econ_market.id)")
      .run(owner, time),
    plotCount: (owner, site) => sql("SELECT count(*) AS n FROM world_parcels WHERE owner_id = ? AND site = ? AND kind = 'plot'")
      .get(owner, site).n,
    excessPostings: (owner, site, time, limit, completing) => sql(`SELECT * FROM econ_market WHERE owner_id = ? AND site = ?
      AND id <> ? AND taker_id IS NULL AND ${live} ORDER BY id LIMIT -1 OFFSET ?`).all(owner, site, completing, time, limit).map(row),
    excessLinks: (owner, site, limit) => sql(`SELECT id FROM econ_market WHERE site = ? AND
      (kind = 'grid_link' AND taker_id = ? OR kind = 'grid_redeem' AND owner_id = ?)
      ORDER BY id LIMIT -1 OFFSET ?`).all(site, owner, owner, limit),
    openOrders: (owner, site, kind, time) => sql(`SELECT * FROM econ_market WHERE owner_id = ? AND site = ? AND kind = ?
      AND taker_id IS NULL AND ${live} ORDER BY id`).all(owner, site, kind, time).map(row),
    // Zero-fill cancels feed the repost cooldown and the hourly throttle.
    // Rows older than the longest window are dropped as new ones arrive.
    logCancel(owner, site, kind, time, keep_ms) {
      sql('DELETE FROM econ_cancel_log WHERE player_id = ? AND canceled_at <= ?').run(owner, time - keep_ms);
      sql('INSERT INTO econ_cancel_log VALUES (?, ?, ?, ?)').run(owner, site, kind, time);
    },
    lastCancel: (owner, site, kind) => sql(`SELECT max(canceled_at) AS time FROM econ_cancel_log
      WHERE player_id = ? AND site = ? AND kind = ?`).get(owner, site, kind).time,
    cancelWindow: (owner, site, kind, since) => sql(`SELECT count(*) AS n, min(canceled_at) AS oldest FROM econ_cancel_log
      WHERE player_id = ? AND site = ? AND kind = ? AND canceled_at > ?`).get(owner, site, kind, since),
    postingCount: (owner, site, time) => sql(`SELECT count(*) AS n FROM econ_market WHERE owner_id = ? AND site = ?
      AND taker_id IS NULL AND ${live}`).get(owner, site, time).n,
    promised: (kind, asset, time, except = 0) => sql(`SELECT 1 FROM econ_market WHERE asset_kind = ? AND asset_id = ?
      AND id <> ? AND ${ownership} AND ${live} LIMIT 1`).get(kind, asset, except, time) || giftPromise(kind, asset, time),
    marketPromise: (kind, asset, time) => sql(`SELECT 1 FROM econ_market WHERE asset_kind = ? AND asset_id = ?
      AND ${ownership} AND ${live} LIMIT 1`).get(kind, asset, time),
    plotPromise(plot, time) {
      const posting = sql(`SELECT id, kind FROM econ_market WHERE asset_kind = 'plot' AND asset_id = ?
        AND kind IN ('sell', 'loan') AND ${live} LIMIT 1`).get(plot, time);
      if (posting) return posting;
      const gift = giftPromise('plot', plot, time);
      if (gift) return { id: gift.id, kind: 'give' };
    },
    rentalBankFlow(id, mJ, claimant = null) {
      const rental = row(sql(`SELECT * FROM econ_market WHERE asset_kind = 'thing' AND asset_id = ?
        AND kind = 'rent' AND taker_id IS NOT NULL`).get(id));
      if (!rental || rental.terms.opening_mJ === undefined) return;
      const { terms, owner_id } = rental;
      const { opening_mJ, renter_mJ } = terms;
      const draw = Math.max(0, -mJ);
      const fromLessor = claimant === owner_id ? Math.min(draw, opening_mJ) : Math.min(opening_mJ, Math.max(0, draw - renter_mJ));
      terms.opening_mJ -= fromLessor;
      terms.renter_mJ = Math.max(0, renter_mJ + mJ + fromLessor);
      this.setTerms(rental.id, terms);
    },
    // A rental is always of a thing. Naming the asset kind lets the (asset_kind, asset_id) index
    // answer this: holdings and sockets ask it for every row they show.
    rental: (id) => sql(`SELECT owner_id AS lessor_id, taker_id AS renter_id, due AS returns_at FROM econ_market
      WHERE asset_kind = 'thing' AND asset_id = ? AND kind = 'rent' AND taker_id IS NOT NULL`).get(id),
    placementPledge: (id, owner, time) => sql(`SELECT 1 FROM econ_market WHERE kind = 'loan' AND asset_kind = 'thing'
      AND asset_id = ? AND owner_id = ? AND ${live} LIMIT 1`).get(id, owner, time),
    estates: (owner, site) => sql(`SELECT id FROM things WHERE owner_id = ? AND site = ?
      UNION SELECT asset_id FROM econ_market WHERE kind = 'rent' AND taker_id IS NOT NULL AND owner_id = ? AND site = ?
      ORDER BY id`).all(owner, site, owner, site),
    withdrawThing(id) {
      sql(`DELETE FROM econ_market WHERE asset_kind = 'thing' AND asset_id = ? AND taker_id IS NULL AND ${ownership}`).run(id);
      sql("DELETE FROM econ_gifts WHERE kind = 'thing' AND asset_id = ? AND accepted_seq IS NULL").run(id);
    },
    hold(ref, site, owner, J) {
      const mJ = millis(J);
      if (!Number.isSafeInteger(mJ) || mJ < 0) throw new Error('invalid economy hold');
      if (mJ) sql('INSERT INTO econ_holds(site, owner_id, mJ, ref) VALUES (?, ?, ?, ?)').run(site, owner, mJ, ref);
    },
    release: (ref) => sql('DELETE FROM econ_holds WHERE ref = ? RETURNING J').get(ref)?.J ?? 0,
    replaceHold(ref, site, owner, before, after) {
      if (before === after) {
        if ((sql('SELECT mJ FROM econ_holds WHERE ref = ?').get(ref)?.mJ ?? 0) !== millis(before)) throw new Error('grid hold mismatch');
        return;
      }
      if (this.release(ref) !== before) throw new Error('grid hold mismatch');
      this.hold(ref, site, owner, after);
    },
    spendHold(ref, J) {
      const spent = millis(J), before = sql('SELECT mJ FROM econ_holds WHERE ref = ?').get(ref)?.mJ ?? 0;
      if (spent > before) throw new Error('delivery hold exhausted');
      if (spent && spent === before) sql('DELETE FROM econ_holds WHERE ref = ?').run(ref);
      else if (spent) sql('UPDATE econ_holds SET mJ = mJ - ? WHERE ref = ?').run(spent, ref);
      return joules(before);
    },
    held_mJ,
    held: (site, owner) => joules(held_mJ(site, owner)),
    holds: () => sql('SELECT * FROM econ_holds ORDER BY id').all(),
    promises: (time) => sql(`SELECT * FROM econ_market WHERE ${live}`).all(time).map(row),
    ownerPromises: (site, id, time) => sql(`SELECT * FROM econ_market WHERE site = ? AND (owner_id = ? OR taker_id = ?)
      AND ${live} ORDER BY id LIMIT 100`).all(site, id, id, time).map(row),
    giftPromises: (time) => sql('SELECT id, site, kind, asset_id FROM econ_gifts WHERE accepted_seq IS NULL AND expires_at > ?').all(time),
    next(skip) {
      const active = nextDue('SELECT id, due AS time FROM econ_market WHERE due IS NOT NULL ORDER BY due, id', skip);
      const buy = nextDue(`SELECT id, expires AS time FROM econ_market WHERE ${expiry} ORDER BY expires, id`, skip);
      if (!active) return buy ?? null;
      if (!buy) return active;
      return active.time < buy.time || (active.time === buy.time && active.id < buy.id) ? active : buy;
    },
    page: (site, kind, time, before, limit, commodity = 'all') => {
      const working = "NOT EXISTS (SELECT 1 FROM things t WHERE t.id = econ_market.asset_id AND json_type(t.json, '$.designHold') IS NOT NULL)";
      const soil = "kind = 'delivery'";
      const orders = commodity === 'soil' ? soil : commodity === 'power' ? power : `${soil} OR ${power}`;
      const filter = {
        offers: "kind IN ('sell', 'buy')",
        rentals: `kind = 'rent' AND (taker_id IS NOT NULL OR ${working})`, loans: "kind = 'loan'",
        orders: `(${orders}) AND ${working}`,
      }[kind];
      return sql(`SELECT * FROM econ_market WHERE site = ? AND ${filter} AND ${live} AND id < ? ORDER BY id DESC LIMIT ?`)
        .all(site, time, before, limit).map(row);
    },
    logDelivery(seq, delivery) {
      if (delivery.kind === 'energy' || delivery.kind === 'grid') {
        sql('INSERT INTO econ_deliveries VALUES (?, ?, 0, 0, ?, ?)').run(seq, delivery.site, delivery.given_mJ, JSON.stringify(delivery));
        return;
      }
      const { site, soil: [dust, regolith], cost_mJ } = delivery;
      sql('INSERT INTO econ_deliveries VALUES (?, ?, ?, ?, ?, ?)').run(seq, site, dust, regolith, cost_mJ, JSON.stringify(delivery));
      sql(`INSERT INTO econ_soil_costs VALUES (?, ?, ?, ?, ?) ON CONFLICT(site) DO UPDATE SET
        dust = dust + excluded.dust, regolith = regolith + excluded.regolith,
        cost = cost + excluded.cost, dust_cost = dust_cost + excluded.dust_cost`)
        .run(site, dust, regolith, cost_mJ, cost_mJ * (dust / (dust + regolith)));
    },
    deliveries(site, before, limit, commodity = 'all') {
      const power = "json_extract(delivery, '$.kind') IN ('energy', 'grid')";
      const filter = commodity === 'all' ? '' : commodity === 'power' ? `AND ${power}` : `AND NOT coalesce(${power}, 0)`;
      return sql(`SELECT seq, delivery FROM econ_deliveries WHERE site = ? AND seq < ? ${filter} ORDER BY seq DESC LIMIT ?`)
        .all(site, before, limit).map(({ seq, delivery }) => ({ seq, ...JSON.parse(delivery) }));
    },
    allDeliveries: (site) => site === undefined ? sql('SELECT * FROM econ_deliveries ORDER BY seq').iterate()
      : sql('SELECT * FROM econ_deliveries WHERE site = ? ORDER BY seq').iterate(site),
    soilCost: (site) => sql('SELECT dust, regolith, cost, dust_cost FROM econ_soil_costs WHERE site = ?').get(site),
    holdings: (site, owner, after, limit) => sql('SELECT id FROM things WHERE owner_id = ? AND site = ? AND id > ? ORDER BY id LIMIT ?')
      .all(owner, site, after, limit),
    socket: (bank, owner) => sql('SELECT bank, site, owner_id, price FROM econ_sockets WHERE bank = ? AND owner_id = ?').get(bank, owner),
    setSocket(bank, site, owner, price) {
      if (price === null) {
        sql('DELETE FROM econ_sockets WHERE bank = ? AND owner_id = ?').run(bank, owner);
        return { bank, site, owner_id: owner, price };
      }
      return sql(`INSERT INTO econ_sockets VALUES (?, ?, ?, ?) ON CONFLICT(bank) DO UPDATE SET owner_id = excluded.owner_id,
        price = excluded.price RETURNING *`).get(bank, site, owner, price);
    },
    closeSocket: (bank) => sql('DELETE FROM econ_sockets WHERE bank = ?').run(bank),
    sockets: (site, after, limit) => sql(`SELECT s.bank, s.site, s.owner_id, s.price FROM econ_sockets s
      JOIN things t ON t.id = s.bank AND t.owner_id = s.owner_id
      WHERE s.site = ? AND s.bank > ? AND json_type(t.json, '$.designHold') IS NULL ORDER BY s.bank LIMIT ?`)
      .all(site, after, limit),
    bankMove: (seq, from, to, mJ) => sql('INSERT INTO econ_bank_moves VALUES (?, ?, ?, ?)').run(seq, from, to, mJ),
    plots: (owner, site) => sql("SELECT json FROM world_parcels WHERE owner_id = ? AND site = ? AND kind = 'plot' ORDER BY id")
      .all(owner, site).map(({ json }) => JSON.parse(json)),
    sitePlots: (site) => sql("SELECT id, owner_id FROM world_parcels WHERE site = ? AND kind = 'plot' ORDER BY id").all(site),
    siteGroundwork: (site) => sql(`SELECT thing_id AS plot_id, coalesce(sum(mJ), 0) AS mJ FROM econ_meter
      WHERE site = ? AND kind = 'groundwork' GROUP BY thing_id`).all(site),
    things: (owner, site) => sql('SELECT id FROM things WHERE owner_id = ? AND site = ? ORDER BY id').all(owner, site),
    siteThings: (site) => sql(`SELECT id, owner_id, design_id,
      coalesce(json_extract(json, '$.fabrication.feedstock_mJ'), json_extract(json, '$.fabrication.soil_mJ')) AS fab_soil_mJ
      FROM things WHERE site = ? ORDER BY id`).all(site),
    activeRentals: (site) => sql(`SELECT asset_id AS id, owner_id AS lessor_id, taker_id AS renter_id FROM econ_market
      WHERE site = ? AND kind = 'rent' AND taker_id IS NOT NULL ORDER BY id`).all(site),
    design: (id) => sql('SELECT stats_json FROM design_stats WHERE design_id = ?').get(id),
  };
}
