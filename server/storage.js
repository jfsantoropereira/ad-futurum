import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { computeDesign, designCapabilities, DESIGN_STATS_VERSION } from '../shared/design.js';
import '../shared/v3/compat.js';
import { describeDesign } from './landing.js';
import { ApiError, DESIGN_QUOTA, refusal, SITES, YOUNG_QUOTA } from './input.js';
import { makeWorldStore } from './world-store.js';
import { makeEconStore } from './econ/store.js';
import { startCheckpointer } from './world-wal.js';
import { makeAccountStore, migrateAccounts } from './account-store.js';
import { cargoHullOffsets } from '../shared/packer.js';

const now = () => new Date().toISOString();

/**
 * What is stored beside a design's stats (design_stats.summary_json), from the design
 * and its computed stats: what lists show, how it packs, what it can do and how it
 * lands. Pure, so a draft can be judged the same way without storing it (game.js).
 */
export function summaryOf(design, stats) {
  // `format` decides whether a vehicle needs a proving-ground proof to ship (game.js). Summaries stored
  // before it was kept lack it: readers fall back to the design's own bytes.
  const summary = { name: design.name, kind: design.kind || 'machine', format: design.format || 'adf/0', mass_kg: null, cost_J: null, size: null };
  if (stats.ok) {
    const { name, kind, mass_kg, cost_J, parts_count, bbox } = stats;
    const stowed = stats.states?.stowed ?? stats;
    const center = stowed.bbox.min.map((min, i) => min + stowed.bbox.size[i] / 2);
    // What a list needs to show what the design can do and whether it can ship, worked
    // out once here and not per list (game.js): its capabilities, and how it lands.
    const { model, ...plot } = describeDesign(design, stats);
    Object.assign(summary, {
      name, kind, mass_kg, cost_J, parts_count, size: bbox.size,
      cargo: { size: stowed.bbox.size, center, hull: stowed.hull, hullOffsets: cargoHullOffsets(design, stowed) },
      caps: designCapabilities(stats), plot,
    });
  }
  return summary;
}

export function openStore(dataDir, windowDays, env = process.env) {
  const file = path.join(dataDir, 'adf.db');
  const db = new DatabaseSync(file, { timeout: 5000 });
  // No commit on this connection checkpoints: a worker does it (world-wal.js),
  // so a write never waits for the disk on the event loop. The log is cut back
  // each time it is started afresh, so its size says how much is waiting.
  const checkpointer = startCheckpointer(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA wal_autocheckpoint = 0;
    PRAGMA journal_size_limit = 0;
    CREATE TABLE IF NOT EXISTS world (
      season INTEGER PRIMARY KEY, opens_at TEXT NOT NULL, closes_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS players (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      key_hash TEXT UNIQUE, balance_J REAL NOT NULL, site TEXT NOT NULL,
      has_ship INTEGER NOT NULL,
      manifest_mode TEXT NOT NULL DEFAULT 'bay' CHECK (manifest_mode IN ('bay', 'pallets')),
      manifest_version INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS designs (
      id TEXT PRIMARY KEY, json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS design_stats (
      design_id TEXT PRIMARY KEY REFERENCES designs(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, stats_json TEXT NOT NULL, summary_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS design_owners (
      owner_id TEXT NOT NULL REFERENCES players(id), design_id TEXT NOT NULL REFERENCES designs(id),
      name TEXT NOT NULL, published INTEGER NOT NULL, updated_at TEXT NOT NULL,
      active INTEGER NOT NULL,
      PRIMARY KEY (owner_id, design_id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS active_design_name ON design_owners(owner_id, name) WHERE active = 1;
    CREATE INDEX IF NOT EXISTS design_access ON design_owners(design_id, active);
    CREATE INDEX IF NOT EXISTS recent_designs ON design_owners(updated_at DESC, design_id, owner_id) WHERE active = 1;
    CREATE INDEX IF NOT EXISTS recent_owner_designs ON design_owners(owner_id, updated_at DESC, design_id) WHERE active = 1;
    CREATE TABLE IF NOT EXISTS hidden_designs (
      design_id TEXT PRIMARY KEY
    ) STRICT;
    CREATE TABLE IF NOT EXISTS suspended_accounts (
      account_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS publish_holds (
      owner_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, design_id TEXT NOT NULL,
      PRIMARY KEY (owner_id, design_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS manifest (
      player_id TEXT NOT NULL REFERENCES players(id), design_id TEXT NOT NULL REFERENCES designs(id),
      slot INTEGER NOT NULL CHECK (slot >= -1),
      qty INTEGER NOT NULL, PRIMARY KEY (player_id, design_id, slot)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS manifest_by_design ON manifest(design_id);
    CREATE TABLE IF NOT EXISTS placements (
      id TEXT PRIMARY KEY, site TEXT NOT NULL, idx INTEGER NOT NULL, name TEXT NOT NULL,
      owner_id TEXT NOT NULL REFERENCES players(id), design_id TEXT NOT NULL REFERENCES designs(id),
      x REAL NOT NULL, z REAL NOT NULL, rot_y REAL NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS placements_by_design ON placements(design_id);
    CREATE TABLE IF NOT EXISTS site_links (
      site TEXT PRIMARY KEY, json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS seed_designs (
      file TEXT PRIMARY KEY, design_id TEXT NOT NULL REFERENCES designs(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS design_proofs (
      content_hash TEXT NOT NULL,
      course_version TEXT NOT NULL,
      design_id TEXT NOT NULL,
      passed INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      replay_json TEXT NOT NULL,
      proved_at TEXT NOT NULL,
      wall_ms REAL NOT NULL,
      PRIMARY KEY (content_hash, course_version)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS design_proofs_by_id ON design_proofs(design_id, course_version, proved_at DESC);
  `);
  const statements = new Map();
  const sql = (query) => {
    if (!statements.has(query)) statements.set(query, db.prepare(query));
    return statements.get(query);
  };
  // Counts of changes to what the landing plans from (`holds`) and to stored design stats
  // (`designs`), for caches of it (server/landing.js). Kept in this process, so they only
  // grow: a rolled-back transaction bumps both, since what was read inside it is undone.
  const revisions = { holds: 0, designs: 0 };
  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK');
        revisions.holds++;
        revisions.designs++;
      }
      throw error;
    }
  };
  // Old rows have no slot. Keep them in the full bay and retain their design references.
  const { freshDefault } = transaction(() => {
    if (!sql('PRAGMA table_info(players)').all().some(({ name }) => name === 'manifest_mode')) {
      db.exec(`ALTER TABLE players ADD COLUMN manifest_mode TEXT NOT NULL
        DEFAULT 'bay' CHECK (manifest_mode IN ('bay', 'pallets'))`);
    }
    if (!sql('PRAGMA table_info(players)').all().some(({ name }) => name === 'manifest_version')) {
      db.exec('ALTER TABLE players ADD COLUMN manifest_version INTEGER NOT NULL DEFAULT 0');
    }
    if (!sql('PRAGMA table_info(manifest)').all().some(({ name }) => name === 'slot')) {
      db.exec(`
        CREATE TABLE manifest_v2 (
          player_id TEXT NOT NULL REFERENCES players(id), design_id TEXT NOT NULL REFERENCES designs(id),
          slot INTEGER NOT NULL CHECK (slot >= -1),
          qty INTEGER NOT NULL, PRIMARY KEY (player_id, design_id, slot)
        ) STRICT;
        INSERT INTO manifest_v2 (player_id, design_id, slot, qty)
          SELECT player_id, design_id, -1, qty FROM manifest;
        DROP TABLE manifest;
        ALTER TABLE manifest_v2 RENAME TO manifest;
        CREATE INDEX manifest_by_design ON manifest(design_id);
      `);
    }
    // Accounts and ships. The manifest table above stays as it was at this
    // moment: a frozen copy for rollback. Cargo lives in ship_cargo from now on.
    return migrateAccounts(db, sql, Date.now(), env);
  });
  // The bytes of every stored design with its computed stats, kept exact by
  // triggers that live in this connection only (nothing is added to the
  // database file, so older code opens it unchanged). One pass at start; the
  // lengths come from the row headers, so the content is not read.
  // `design_delta` is the same changes design by design, for whoever accounts
  // for them (capacity.js): written inside the transaction that made them, so a
  // save that is rolled back leaves none.
  db.exec(`
    CREATE TEMP TABLE design_total (bytes INTEGER NOT NULL);
    CREATE TEMP TABLE design_delta (design_id TEXT NOT NULL, bytes INTEGER NOT NULL);
    INSERT INTO design_total VALUES (
      coalesce((SELECT sum(octet_length(json)) FROM main.designs), 0) +
      coalesce((SELECT sum(octet_length(stats_json) + octet_length(summary_json)) FROM main.design_stats), 0));
    CREATE TEMP TRIGGER design_total_change AFTER INSERT ON temp.design_delta BEGIN
      UPDATE design_total SET bytes = bytes + NEW.bytes; END;
    CREATE TEMP TRIGGER design_total_add AFTER INSERT ON main.designs BEGIN
      INSERT INTO design_delta VALUES (NEW.id, octet_length(NEW.json)); END;
    CREATE TEMP TRIGGER design_total_drop AFTER DELETE ON main.designs BEGIN
      INSERT INTO design_delta VALUES (OLD.id, -octet_length(OLD.json)); END;
    CREATE TEMP TRIGGER design_total_stats_add AFTER INSERT ON main.design_stats BEGIN
      INSERT INTO design_delta VALUES (NEW.design_id, octet_length(NEW.stats_json) + octet_length(NEW.summary_json)); END;
    CREATE TEMP TRIGGER design_total_stats_drop AFTER DELETE ON main.design_stats BEGIN
      INSERT INTO design_delta VALUES (OLD.design_id, -octet_length(OLD.stats_json) - octet_length(OLD.summary_json)); END;
    CREATE TEMP TRIGGER design_total_stats_change AFTER UPDATE ON main.design_stats BEGIN
      INSERT INTO design_delta VALUES (NEW.design_id, octet_length(NEW.stats_json) + octet_length(NEW.summary_json)
        - octet_length(OLD.stats_json) - octet_length(OLD.summary_json)); END;
  `);
  let designCeiling = Infinity, newAccounts = { age_ms: 0, part: 1 };
  const accounts = makeAccountStore(sql, transaction, { inTransaction: () => db.isTransaction, freshDefault });
  const worldStore = transaction(() => makeWorldStore(db, sql));
  const econ = transaction(() => makeEconStore(db, sql));
  // Every write in this connection to a table the landing plans from bumps `holds`; a
  // change or removal of a design's stats bumps both. Triggers that live in this
  // connection only, like design_total's; another connection's commits are seen
  // through PRAGMA data_version.
  db.function('adf_landing_changed', (designs) => {
    revisions.holds++;
    if (designs) revisions.designs++;
    return null;
  });
  for (const [table, events, designs] of [['ships', ['INSERT', 'UPDATE', 'DELETE'], 0], ['ship_cargo', ['INSERT', 'UPDATE', 'DELETE'], 0],
    ['landings', ['INSERT', 'UPDATE', 'DELETE'], 0], ['suspended_accounts', ['INSERT', 'UPDATE', 'DELETE'], 0],
    ['world_parcels', ['INSERT', 'UPDATE', 'DELETE'], 0], ['design_stats', ['UPDATE', 'DELETE'], 1], ['designs', ['UPDATE', 'DELETE'], 1]]) {
    for (const event of events) {
      db.exec(`CREATE TEMP TRIGGER landing_${table}_${event.toLowerCase()} AFTER ${event} ON main.${table}
        BEGIN SELECT adf_landing_changed(${designs}); END;`);
    }
  }
  const dataVersion = () => sql('PRAGMA data_version').get().data_version;
  // The balance column from before the economy was never money: an account is derived.
  econ.zeroLegacyBalances();
  const opens = Date.now();
  sql('INSERT OR IGNORE INTO world VALUES (1, ?, ?)')
    .run(new Date(opens).toISOString(), new Date(opens + windowDays * 86400000).toISOString());

  let siteRevision = 0;
  const activeOwner = 'o.active = 1';
  const hasReferences = `(EXISTS (SELECT 1 FROM manifest m WHERE m.design_id = d.id) OR
    EXISTS (SELECT 1 FROM ship_cargo c WHERE c.design_id = d.id) OR
    EXISTS (SELECT 1 FROM placements s WHERE s.design_id = d.id) OR
    EXISTS (SELECT 1 FROM world_designs t WHERE t.design_id = d.id))`;
  const notHidden = 'NOT EXISTS (SELECT 1 FROM hidden_designs h WHERE h.design_id = d.id)';
  const notSuspended = 'NOT EXISTS (SELECT 1 FROM suspended_accounts a WHERE a.account_id = o.owner_id)';
  // Public: published by an account in good standing and not hidden. `publicOwner`
  // says that of an owner's row; the row must also be active (not deleted, not
  // replaced) to be offered, listed or loaded.
  const publicOwner = `o.published = 1 AND ${notSuspended} AND ${notHidden}`;
  // The one exception is for reading by id: a founder design retired by a change
  // of its file (season0.js keeps it under `<file>@<id>`) still resolves, for the
  // cargo that holds it and for links made while it was current.
  const retiredSeed = `(p.name = 'FOUNDER' AND EXISTS (SELECT 1 FROM seed_designs r WHERE r.design_id = d.id))`;
  // What counts against an owner: designs on their list, and ones they deleted
  // or replaced that a ship of their own still carries. A design kept only
  // because someone else's ship carries it counts against nobody's list (a ship
  // holds a bounded number of designs), so no one can pin another player's quota.
  const counted = `(o.active = 1 OR EXISTS (SELECT 1 FROM ship_cargo c JOIN ships h ON h.id = c.ship_id
    WHERE c.design_id = o.design_id AND h.account_id = o.owner_id))`;
  const ownerColumns = 'd.id, o.published, o.updated_at, p.id AS owner_id, p.name AS owner_name';
  const designQuery = `FROM designs d JOIN design_owners o ON o.design_id = d.id JOIN players p ON p.id = o.owner_id
    LEFT JOIN design_stats s ON s.design_id = d.id AND s.version = ?`;
  function putStats(id, design, stats) {
    const summary = summaryOf(design, stats);
    sql(`INSERT INTO design_stats VALUES (?, ?, ?, ?) ON CONFLICT(design_id) DO UPDATE SET
      version = excluded.version, stats_json = excluded.stats_json, summary_json = excluded.summary_json`)
      .run(id, DESIGN_STATS_VERSION, JSON.stringify(stats), JSON.stringify(summary));
  }
  const store = {
    ...accounts,
    close() {
      checkpointer.close();
      db.close();
    },
    checkpoints: () => checkpointer.status(),
    transaction,
    stage: worldStore,
    econ,
    stageTransaction(fn) {
      db.exec('PRAGMA busy_timeout = 100');
      try { return transaction(fn); }
      catch (error) {
        if ((error.errcode & 255) === 5 || (error.errcode & 255) === 6) throw new ApiError(503, 'overloaded');
        throw error;
      } finally { db.exec('PRAGMA busy_timeout = 5000'); }
    },

    ensureFounder() {
      sql('INSERT OR IGNORE INTO players (id, name, key_hash, balance_J, site, has_ship) VALUES (?, ?, NULL, 0, ?, 0)')
        .run(randomUUID(), 'FOUNDER', 'jezero');
      return sql('SELECT id, name FROM players WHERE name = ?').get('FOUNDER');
    },
    // A callsign-only player as before accounts: one ship, and `keyHash` (if
    // given) as its legacy key. Tests and tools use it; sign-up goes through accounts.
    createPlayer(name, keyHash = null) {
      const create = () => accounts.createAccount({ name, keyHash, via: 'legacy', now: Date.now() });
      return db.isTransaction ? create() : transaction(create);
    },
    player(id) {
      return sql('SELECT id, name FROM players WHERE id = ?').get(id);
    },
    world() {
      const { opens_at, closes_at } = sql('SELECT opens_at, closes_at FROM world WHERE season = 1').get();
      const ships = Object.fromEntries(SITES.map((site) => [site, 0]));
      for (const { site, count } of sql(`SELECT site, COUNT(*) AS count FROM ships s
        WHERE EXISTS (SELECT 1 FROM ship_cargo c WHERE c.ship_id = s.id) GROUP BY site`).all()) ships[site] = count;
      const { players } = sql('SELECT COUNT(DISTINCT account_id) AS players FROM ships').get();
      return { season: 1, window: { opens_at, closes_at }, now: now(), players, ships };
    },
    /**
     * Changes exactly when anything the landing plans from may have changed: ships,
     * their cargo and destinations, landings, suspensions, plots in the world, stored
     * design stats; in this connection or committed by another.
     */
    landingRevision: () => `${dataVersion()}:${revisions.holds}`,
    /** Changes whenever a stored design's stats may have changed or gone. */
    designRevision: () => `${dataVersion()}:${revisions.designs}`,
    /** When this window closes (ISO text): what world() says, without its counts. */
    windowClosesAt() {
      return sql('SELECT closes_at FROM world WHERE season = 1').get().closes_at;
    },
    manifestIsOpen() {
      return now() < sql('SELECT closes_at FROM world WHERE season = 1').get().closes_at;
    },
    putDesign(owner, { id, json, stats, name = stats?.name }, publish = false) {
      const content = sql('SELECT json FROM designs WHERE id = ?').get(id);
      if (content && content.json !== json) throw new ApiError(409, 'Design id collision');
      if (!content) sql('INSERT INTO designs VALUES (?, ?)').run(id, json);
      if (stats && !store.designSummary(id)) putStats(id, JSON.parse(json), stats);
      const current = sql('SELECT active, published FROM design_owners WHERE owner_id = ? AND design_id = ?').get(owner, id);
      if (publish && current?.active && current.published) return;
      sql(`UPDATE design_owners SET active = 0 WHERE owner_id = ? AND name = ? AND design_id <> ? AND active = 1`)
        .run(owner, name, id);
      sql(`INSERT INTO design_owners VALUES (?, ?, ?, ?, ?, 1)
        ON CONFLICT (owner_id, design_id) DO UPDATE SET
          published = excluded.published, updated_at = excluded.updated_at, active = 1`)
        .run(owner, id, name, Number(publish || Boolean(current?.active && current.published)), now());
    },
    hidden(id) {
      return Boolean(sql('SELECT 1 FROM hidden_designs WHERE design_id = ?').get(id));
    },
    // Hiding a design also holds its owners: whoever had it public (or, if nobody
    // did, whoever lists it) cannot publish anything until it is restored. The
    // hold is by account, so saving the design again with a byte changed, or
    // under another name, gets nowhere. What they had already published stays.
    hideDesign(id, hidden) {
      if (!sql('SELECT 1 FROM designs WHERE id = ?').get(id) && !store.hidden(id)) {
        throw new ApiError(404, 'Design not found');
      }
      const run = () => {
        if (hidden) {
          sql('INSERT OR IGNORE INTO hidden_designs VALUES (?)').run(id);
          const owners = `SELECT o.owner_id, o.design_id FROM design_owners o JOIN players p ON p.id = o.owner_id
            WHERE o.design_id = ? AND p.name <> 'FOUNDER'`;
          const held = sql(`INSERT OR IGNORE INTO publish_holds ${owners} AND o.published = 1`).run(id).changes;
          if (!held && !sql('SELECT 1 FROM publish_holds WHERE design_id = ?').get(id)) {
            sql(`INSERT OR IGNORE INTO publish_holds ${owners} AND o.active = 1`).run(id);
          }
        } else {
          sql('DELETE FROM hidden_designs WHERE design_id = ?').run(id);
          sql('DELETE FROM publish_holds WHERE design_id = ?').run(id);
        }
      };
      if (db.isTransaction) run();
      else transaction(run);
      siteRevision++;
    },
    publishHeld(ownerId) {
      return Boolean(sql('SELECT 1 FROM publish_holds WHERE owner_id = ?').get(ownerId));
    },
    /** Bytes of all stored designs and their stats. */
    designBytes: () => sql('SELECT bytes FROM temp.design_total').get().bytes,
    /**
     * What has changed in the store since this was last asked, design by design: [{ id, bytes }],
     * bytes added or (negative) freed. Asked inside a transaction, it is that transaction's so far.
     */
    designChanges() {
      const rows = sql('SELECT design_id AS id, sum(bytes) AS bytes FROM temp.design_delta GROUP BY design_id').all();
      if (rows.length) sql('DELETE FROM temp.design_delta').run();
      return rows.filter(({ bytes }) => bytes !== 0);
    },
    /**
     * The most `designBytes()` may reach: a save that would grow it past this is refused. An
     * account younger than `age_ms` may grow it only to `part` of that, so the rest is kept for
     * the accounts that were here before a flood of new ones.
     */
    setDesignCeiling(bytes, young = { age_ms: 0, part: 1 }) {
      designCeiling = bytes;
      newAccounts = young;
    },
    designUsage(ownerId) {
      return sql(`SELECT count(*) count, coalesce(sum(octet_length(d.json) +
        coalesce(octet_length(s.stats_json) + octet_length(s.summary_json), 0)), 0) bytes
        FROM design_owners o JOIN designs d ON d.id = o.design_id
        LEFT JOIN design_stats s ON s.design_id = d.id WHERE o.owner_id = ? AND ${counted}`).get(ownerId);
    },
    designQuota(ownerId, at = Date.now()) {
      const made = sql('SELECT created_at FROM players WHERE id = ?').get(ownerId)?.created_at;
      return made != null && at - made < YOUNG_QUOTA.age_ms ? YOUNG_QUOTA : DESIGN_QUOTA;
    },
    /** The ceiling as it stands for this owner (an account from before accounts had dates is an old one). */
    designCeilingFor(ownerId, at = Date.now()) {
      const made = sql('SELECT created_at FROM players WHERE id = ?').get(ownerId)?.created_at;
      return made != null && at - made < newAccounts.age_ms ? designCeiling * newAccounts.part : designCeiling;
    },
    /**
     * Save within a transaction: a refusal here rolls the whole save back. Only a save that
     * grows the store can meet the ceiling: one that replaces by the same size or less, or
     * saves what is already stored, passes whatever the store holds.
     */
    saveDesign(ownerId, entry) {
      const before = store.designUsage(ownerId), stored = store.designBytes();
      const previous = sql('SELECT design_id FROM design_owners WHERE owner_id = ? AND name = ? AND active = 1')
        .get(ownerId, entry.stats.name);
      store.putDesign(ownerId, entry);
      if (previous?.design_id !== undefined && previous.design_id !== entry.id) store.pruneDesigns(previous.design_id);
      const after = store.designUsage(ownerId), quota = store.designQuota(ownerId);
      for (const metric of ['count', 'bytes']) {
        if (after[metric] > Math.max(before[metric], quota[metric])) throw new ApiError(409, 'design_quota');
      }
      const grown = store.designBytes() - stored;
      if (grown > 0 && stored + grown > store.designCeilingFor(ownerId)) throw new ApiError(507, 'storage_full');
      return Math.max(0, grown);
    },
    design(id, playerId) {
      return sql(`SELECT ${ownerColumns}, d.json, s.stats_json ${designQuery}
        WHERE d.id = ? AND (o.owner_id = ? OR (${publicOwner} AND (o.active = 1 OR ${retiredSeed}))
          OR (${notHidden} AND EXISTS (SELECT 1 FROM world_designs w WHERE w.design_id = d.id)))
        ORDER BY (o.owner_id = ?) DESC, o.active DESC, o.published DESC, o.updated_at, o.owner_id LIMIT 1`)
        .get(DESIGN_STATS_VERSION, id, playerId ?? '', playerId ?? '');
    },
    designs({ owner, published, limit, offset = 0 }, viewer) {
      const filter = [
        activeOwner, owner && 'o.owner_id = ?', published && 'o.published = 1',
        `(${publicOwner} ${viewer && !published ? 'OR o.owner_id = ?' : ''})`,
      ].filter(Boolean).join(' AND ');
      const args = [owner, viewer && !published ? viewer : undefined].filter(Boolean);
      return sql(`SELECT ${ownerColumns}, s.summary_json ${designQuery} WHERE ${filter}
        ORDER BY o.updated_at DESC, o.design_id, o.owner_id LIMIT ? OFFSET ?`)
        .all(DESIGN_STATS_VERSION, ...args, limit, offset);
    },
    ownedDesign(ownerId, id) {
      return sql('SELECT name FROM design_owners WHERE owner_id = ? AND design_id = ? AND active = 1').get(ownerId, id);
    },
    changeDesign(ownerId, id, action) {
      const own = sql('SELECT name, active, published FROM design_owners WHERE owner_id = ? AND design_id = ?').get(ownerId, id);
      // The author's own version that is off their list (replaced by a save under the same
      // name, or deleted) but kept because something carries it: unpublishing it is harmless
      // and done; publishing or deleting it again is refused with the truth.
      if (own && !own.active) {
        if (action === 'unpublish') {
          if (own.published) sql('UPDATE design_owners SET published = 0 WHERE owner_id = ? AND design_id = ?').run(ownerId, id);
          return store.design(id, ownerId);
        }
        const current = sql('SELECT design_id FROM design_owners WHERE owner_id = ? AND name = ? AND active = 1').get(ownerId, own.name)?.design_id ?? null;
        // Each ship once, however many slots hold it; a landed ship cannot unload, so it is named apart.
        const carriers = sql(`SELECT DISTINCT s.id, s.number FROM ship_cargo c JOIN ships s ON s.id = c.ship_id
          WHERE c.design_id = ? AND s.account_id = ? ORDER BY s.number`).all(id, ownerId);
        const ships = carriers.filter(({ id: ship }) => !store.shipLanded(ship)).map(({ number }) => number);
        const landed_ships = carriers.filter(({ id: ship }) => store.shipLanded(ship)).map(({ number }) => number);
        const names = (list) => `ship${list.length > 1 ? 's' : ''} ${list.join(' and ')}`;
        const carried = !carriers.length ? "; it is kept only because another player's ship or something on Mars uses it, and does not count in your quota"
          : '; it is kept, and counts in your quota' +
            (ships.length ? `, while your ${names(ships)} ${ships.length > 1 ? 'carry' : 'carries'} it: unload it there to free it` : '') +
            (landed_ships.length ? `${ships.length ? '; ' : ', because '}your landed ${names(landed_ships)} carried it, and a landed ship's hold stays as it landed` : '');
        const what = current ? `this is an earlier version of your design "${own.name}", replaced by ${current}` : `you deleted this design "${own.name}"`;
        throw refusal(409, current ? 'design_superseded' : 'design_deleted', { field: 'id',
          reason: what + (action === 'publish' ? ', so it cannot be published' + (current ? `: publish ${current}` : '') : '') + carried,
          detail: { design_id: id, name: own.name, current_id: current, ships, landed_ships, counts_in_quota: carriers.length > 0 } });
      }
      if (!own?.active) {
        if (!store.design(id, ownerId)) throw new ApiError(404, 'Design not found');
        throw new ApiError(403, 'Design belongs to another player');
      }
      if (action === 'publish' || action === 'unpublish') {
        const published = Number(action === 'publish');
        if (published && store.hidden(id)) throw new ApiError(403, 'design_hidden');
        if (published && store.publishHeld(ownerId)) throw new ApiError(403, 'publish_held');
        if (own.published !== published) sql(`UPDATE design_owners SET published = ?, updated_at = ?
          WHERE owner_id = ? AND design_id = ?`).run(published, now(), ownerId, id);
        return store.design(id, ownerId);
      }
      sql('UPDATE design_owners SET active = 0, published = 0 WHERE owner_id = ? AND design_id = ?').run(ownerId, id);
    },
    manifest(shipId) {
      const rows = sql(`SELECT s.mode, s.version, s.site, c.slot, c.design_id, c.qty
        FROM ships s LEFT JOIN ship_cargo c ON s.id = c.ship_id
        WHERE s.id = ? ORDER BY c.slot, c.design_id`).all(shipId);
      const cargo = rows.filter(({ design_id }) => design_id !== null).map(({ slot, design_id, qty }) => ({ slot, design_id, qty }));
      return { mode: rows[0].mode, version: rows[0].version, site: rows[0].site, cargo };
    },
    bumpManifest(shipId) {
      sql('UPDATE ships SET version = version + 1 WHERE id = ?').run(shipId);
      return sql('SELECT version FROM ships WHERE id = ?').get(shipId).version;
    },
    // What a player may put on a ship: their own designs, anything published, and
    // anything already on one of their ships. Design rows never change (the id is
    // the content hash) and are kept while any ship holds them, so cargo stays
    // loadable after its author unpublishes or deletes it. A design nobody lists
    // any more (deleted, replaced, or a founder design retired) is not loaded
    // anew by anyone: only the ships that hold it keep it.
    loadable(id, accountId) {
      return Boolean(sql(`SELECT 1 FROM designs d WHERE d.id = ? AND (
        EXISTS (SELECT 1 FROM design_owners o WHERE o.design_id = d.id
          AND o.active = 1 AND (o.owner_id = ? OR (${publicOwner})))
        OR EXISTS (SELECT 1 FROM ship_cargo c JOIN ships s ON s.id = c.ship_id WHERE c.design_id = d.id AND s.account_id = ?))`)
        .get(id, accountId, accountId));
    },
    designSummary(id) {
      return sql('SELECT summary_json FROM design_stats WHERE design_id = ? AND version = ?')
        .get(id, DESIGN_STATS_VERSION)?.summary_json;
    },
    /** The current computed stats of a design as stored (JSON text), or undefined. */
    designStatsJson(id) {
      return sql('SELECT stats_json FROM design_stats WHERE design_id = ? AND version = ?')
        .get(id, DESIGN_STATS_VERSION)?.stats_json;
    },
    refreshDesignStats(id) {
      transaction(() => {
        if (store.designSummary(id)) return;
        const row = sql('SELECT json FROM designs WHERE id = ?').get(id);
        if (!row) return;
        const design = JSON.parse(row.json);
        putStats(id, design, computeDesign(design));
        // Recomputed stats are nobody's growth: no address group is counted for them.
        sql('DELETE FROM temp.design_delta WHERE design_id = ?').run(id);
      });
    },
    setManifestMode(shipId, mode) {
      sql('UPDATE ships SET mode = ? WHERE id = ?').run(mode, shipId);
    },
    setCargo(shipId, designId, slot, qty) {
      if (qty === 0) sql('DELETE FROM ship_cargo WHERE ship_id = ? AND design_id = ? AND slot = ?').run(shipId, designId, slot);
      else sql(`INSERT INTO ship_cargo (ship_id, design_id, slot, qty) VALUES (?, ?, ?, ?)
        ON CONFLICT (ship_id, design_id, slot) DO UPDATE SET qty = excluded.qty`)
        .run(shipId, designId, slot, qty);
    },
    // Rows only: a base places a few dozen designs some eight hundred times.
    placements(site) {
      return sql(`SELECT s.id, s.name, s.design_id, s.x, s.z, s.rot_y,
        p.id AS owner_id, p.name AS owner_name FROM placements s
        JOIN players p ON s.owner_id = p.id WHERE s.site = ?
        AND NOT EXISTS (SELECT 1 FROM hidden_designs h WHERE h.design_id = s.design_id)
        ORDER BY s.idx`).all(site);
    },
    designJson(id) {
      return sql('SELECT json FROM designs WHERE id = ?').get(id)?.json;
    },
    /** Counts the changes to the sites' placements and links made by this process. */
    siteRevision: () => siteRevision,
    siteLinks(site) {
      return JSON.parse(sql('SELECT json FROM site_links WHERE site = ?').get(site)?.json ?? '[]');
    },
    replaceSite(site, ownerId, placements, links) {
      siteRevision++;
      sql('DELETE FROM placements WHERE site = ?').run(site);
      placements.forEach(({ id, designId, name, pos, rot_y }, index) => {
        sql('INSERT INTO placements VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, site, index, name, ownerId, designId, ...pos, rot_y);
      });
      sql(`INSERT INTO site_links VALUES (?, ?) ON CONFLICT (site) DO UPDATE SET json = excluded.json`)
        .run(site, JSON.stringify(links));
    },
    // A seeded design whose file changes is retired, never deleted: it leaves the
    // founder's list (its owner row goes inactive) but stays under `<file>@<id>`
    // in seed_designs, which pruneDesigns() never touches and design() resolves.
    // A design id is a content address that a ship's cargo, a link or an agent
    // may already hold; new content must not turn those into dead ends.
    seedDesign(file, ownerId, design) {
      const previous = store.seededDesign(file)?.id;
      store.putDesign(ownerId, design, true);
      sql(`INSERT INTO seed_designs VALUES (?, ?) ON CONFLICT (file) DO UPDATE SET design_id = excluded.design_id`)
        .run(file, design.id);
      sql('DELETE FROM seed_designs WHERE file = ?').run(`${file}@${design.id}`);
      if (previous && previous !== design.id) {
        sql('INSERT OR IGNORE INTO seed_designs VALUES (?, ?)').run(`${file}@${previous}`, previous);
        sql(`UPDATE design_owners SET active = 0 WHERE owner_id = ? AND design_id = ? AND
          NOT EXISTS (SELECT 1 FROM seed_designs WHERE design_id = ? AND instr(file, '@') = 0)`).run(ownerId, previous, previous);
      }
    },
    // The founder's list is the content as it is now, each design once: a seed
    // whose file has gone is retired as a changed one is, and no other founder
    // row stays listed (an older server run on this database may have listed some).
    retireStaleSeeds(ownerId, files) {
      const present = new Set(files);
      for (const { file, design_id } of sql("SELECT file, design_id FROM seed_designs WHERE instr(file, '@') = 0").all()) {
        if (present.has(file)) continue;
        sql('DELETE FROM seed_designs WHERE file = ?').run(file);
        sql('INSERT OR IGNORE INTO seed_designs VALUES (?, ?)').run(`${file}@${design_id}`, design_id);
      }
      sql(`UPDATE design_owners SET active = 0 WHERE owner_id = ? AND active = 1 AND design_id NOT IN
        (SELECT design_id FROM seed_designs WHERE instr(file, '@') = 0)`).run(ownerId);
    },
    seededDesign(file) {
      return sql('SELECT d.id, d.json FROM seed_designs s JOIN designs d ON s.design_id = d.id WHERE s.file = ?').get(file);
    },
    /**
     * Proving-ground runs (server/v3/proving.js), one row per design content and course version.
     * Keyed by the full sha256 of the canonical JSON; `design_id` is its 12-hex prefix, the design id.
     * Not tied to the designs table: a draft can be proved before it is saved.
     */
    saveDesignProof({ design_id, content_hash, course_version, passed, metrics, replay, proved_at = now(), wall_ms = 0 }) {
      sql(`INSERT INTO design_proofs (content_hash, course_version, design_id, passed, metrics_json, replay_json, proved_at, wall_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (content_hash, course_version) DO UPDATE SET
          design_id = excluded.design_id, passed = excluded.passed, metrics_json = excluded.metrics_json,
          replay_json = excluded.replay_json, proved_at = excluded.proved_at, wall_ms = excluded.wall_ms`)
        .run(content_hash, course_version, design_id, passed ? 1 : 0, JSON.stringify(metrics ?? {}),
          JSON.stringify(replay ?? null), proved_at, Number.isFinite(wall_ms) ? wall_ms : 0);
    },
    /** The latest proof of a design (by 12-hex id or 64-hex content hash), on one course version or any; or null. */
    getDesignProof(designIdOrHash, courseVersion = null) {
      const row = courseVersion === null
        ? sql(`SELECT * FROM design_proofs WHERE design_id = ? OR content_hash = ? ORDER BY proved_at DESC LIMIT 1`)
          .get(designIdOrHash, designIdOrHash)
        : sql(`SELECT * FROM design_proofs WHERE (design_id = ? OR content_hash = ?) AND course_version = ?
          ORDER BY proved_at DESC LIMIT 1`).get(designIdOrHash, designIdOrHash, courseVersion);
      if (!row) return null;
      const { metrics_json, replay_json, ...rest } = row;
      return { ...rest, passed: Boolean(row.passed), metrics: JSON.parse(metrics_json), replay: JSON.parse(replay_json) };
    },
    hasPassingDesignProof(designIdOrHash, courseVersion) {
      return Boolean(sql(`SELECT 1 FROM design_proofs WHERE (design_id = ? OR content_hash = ?) AND course_version = ?
        AND passed = 1 LIMIT 1`).get(designIdOrHash, designIdOrHash, courseVersion));
    },
    listProvedDesignIds(courseVersion) {
      return new Set(sql('SELECT DISTINCT design_id FROM design_proofs WHERE course_version = ? AND passed = 1')
        .all(courseVersion).map(({ design_id }) => design_id));
    },
    pruneDesigns(id) {
      sql(`DELETE FROM design_owners WHERE active = 0 AND design_id IN (
        SELECT d.id FROM designs d WHERE d.id = ? AND NOT ${hasReferences}
        AND NOT EXISTS (SELECT 1 FROM seed_designs s WHERE s.design_id = d.id)
      )`).run(id);
      sql(`DELETE FROM designs AS d WHERE d.id = ? AND NOT EXISTS (SELECT 1 FROM design_owners o WHERE o.design_id = d.id)
        AND NOT ${hasReferences} AND NOT EXISTS (SELECT 1 FROM seed_designs s WHERE s.design_id = d.id)`).run(id);
    },
  };
  return store;
}
