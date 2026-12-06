import { PUBLIC_MODEL } from './world-power.js';

// Fields are stored in name order. The order an object happened to get its keys
// in depends on its history in memory, which a restart resets: stored rows must
// not differ by it.
function rowData(thing) {
  const { program: _program, plan: _plan, ...fields } = thing;
  const data = {};
  for (const key of Object.keys(fields).sort()) if (fields[key] !== undefined) data[key] = fields[key];
  return data;
}

export function makeWorldStore(db, sql) {
  // Only Mars v2 makes site_voxels, and Mars v2 brought the PUBLIC rules: a store that has the
  // table before this runs has settled its sites under them, whether or not it recorded so.
  const ranMarsV2 = Boolean(sql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'site_voxels'").get());
  db.exec(`
    CREATE TABLE IF NOT EXISTS things (
      id TEXT PRIMARY KEY, site TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES players(id),
      design_id TEXT NOT NULL REFERENCES designs(id), due INTEGER, json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS things_site ON things(site, id);
    CREATE INDEX IF NOT EXISTS things_owner ON things(owner_id, id);
    CREATE TABLE IF NOT EXISTS world_designs (
      design_id TEXT PRIMARY KEY REFERENCES designs(id)
    ) STRICT;
    INSERT OR IGNORE INTO world_designs SELECT DISTINCT design_id FROM things;
    CREATE TABLE IF NOT EXISTS site_events (
      seq INTEGER PRIMARY KEY, site TEXT NOT NULL, time INTEGER NOT NULL,
      public_json TEXT NOT NULL, internal_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS site_events_by_site ON site_events(site, seq);
    CREATE INDEX IF NOT EXISTS site_events_time ON site_events(time);
    CREATE TABLE IF NOT EXISTS site_bites (
      site TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES site_events(seq),
      json TEXT NOT NULL, PRIMARY KEY(site, seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS site_tiles (
      site TEXT NOT NULL, tx INTEGER NOT NULL, tz INTEGER NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY(site, tx, tz)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS site_checkpoints (
      site TEXT PRIMARY KEY, seq INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS site_voxels (
      site TEXT NOT NULL, cx INTEGER NOT NULL, cy INTEGER NOT NULL, cz INTEGER NOT NULL,
      rev INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY(site, cx, cy, cz)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS site_voxels_col ON site_voxels(site, cx, cz);
  `);
  const columns = (table) => sql('PRAGMA table_info(' + table + ')').all().map(({ name }) => name);
  if (!columns('site_events').includes('thing_id')) db.exec('ALTER TABLE site_events ADD COLUMN thing_id TEXT');
  if (!columns('site_checkpoints').includes('time')) db.exec(`
    ALTER TABLE site_checkpoints ADD COLUMN time INTEGER NOT NULL DEFAULT 0;
    UPDATE site_checkpoints SET time = coalesce((SELECT time FROM site_events WHERE seq = site_checkpoints.seq), 0);
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS site_events_legacy ON site_events(site, seq) WHERE thing_id IS NULL;
    CREATE INDEX IF NOT EXISTS site_events_by_thing ON site_events(thing_id, seq) WHERE thing_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS world_sites (
      site TEXT PRIMARY KEY, provider TEXT NOT NULL, version TEXT NOT NULL, floor INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS world_runtime (
      id INTEGER PRIMARY KEY CHECK (id = 1), time INTEGER NOT NULL, observed INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS world_deadline_failures (
      key TEXT PRIMARY KEY, json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS world_planning (
      owner_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
      window INTEGER NOT NULL, count INTEGER NOT NULL, work INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS world_pauses (
      start INTEGER PRIMARY KEY, end INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS thing_programs (
      id TEXT PRIMARY KEY REFERENCES things(id) ON DELETE CASCADE, json TEXT NOT NULL
    ) STRICT;
  `);
  if (!columns('world_runtime').includes('observed')) db.exec(`
    ALTER TABLE world_runtime ADD COLUMN observed INTEGER NOT NULL DEFAULT 0;
    UPDATE world_runtime SET observed = time WHERE observed = 0;
  `);
  if (!columns('world_runtime').includes('epoch')) db.exec(`
    ALTER TABLE world_runtime ADD COLUMN epoch TEXT;
    ALTER TABLE world_runtime ADD COLUMN clean INTEGER NOT NULL DEFAULT 0;
  `);
  // The region an event touches, so a regional follower's backlog is an index read.
  if (!columns('site_events').includes('x0')) db.exec(`
    ALTER TABLE site_events ADD COLUMN x0 REAL;
    ALTER TABLE site_events ADD COLUMN z0 REAL;
    ALTER TABLE site_events ADD COLUMN x1 REAL;
    ALTER TABLE site_events ADD COLUMN z1 REAL;
  `);
  // An owner's planning account: the time up to which its pool is spent.
  if (!columns('world_planning').includes('tag')) db.exec('ALTER TABLE world_planning ADD COLUMN tag INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    CREATE TABLE IF NOT EXISTS world_site_planning (
      owner_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      site TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL,
      work INTEGER NOT NULL, tag INTEGER NOT NULL,
      PRIMARY KEY (owner_id, site)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS world_parcels (
      id TEXT PRIMARY KEY, site TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES players(id),
      kind TEXT NOT NULL, json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS world_parcels_site ON world_parcels(site, id);
    CREATE TABLE IF NOT EXISTS world_bite_log (
      site TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY(site, seq)
    ) STRICT;
  `);
  if (!columns('world_sites').includes('meter_time')) db.exec('ALTER TABLE world_sites ADD COLUMN meter_time INTEGER');
  if (!columns('world_sites').includes('meter_start')) db.exec('ALTER TABLE world_sites ADD COLUMN meter_start INTEGER');
  if (!columns('world_sites').includes('rate_scale')) db.exec('ALTER TABLE world_sites ADD COLUMN rate_scale REAL NOT NULL DEFAULT 1');
  // The PUBLIC reactor rules the site was settled under; null for sites stored before them.
  if (!columns('world_sites').includes('public_model')) {
    db.exec('ALTER TABLE world_sites ADD COLUMN public_model TEXT');
    if (ranMarsV2) sql('UPDATE world_sites SET public_model = ?').run(PUBLIC_MODEL);
  }
  const decode = ({ json }) => JSON.parse(json);
  let nextSeq = sql('SELECT coalesce(max(seq), 0) + 1 AS seq FROM site_events').get().seq;
  return {
    /** The sequence number the next event will get. */
    peekSeq: () => nextSeq,
    resetSeq(seq) { nextSeq = seq; },
    deadlineFailures: () => sql('SELECT key, json FROM world_deadline_failures ORDER BY key').all()
      .map((row) => [row.key, decode(row)]),
    deferDeadline(key, failure) {
      sql('INSERT INTO world_deadline_failures VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json')
        .run(key, JSON.stringify(failure));
    },
    clearDeadline(key) {
      sql('DELETE FROM world_deadline_failures WHERE key = ?').run(key);
    },
    parcels(site) {
      return sql('SELECT json FROM world_parcels WHERE site = ? ORDER BY id').all(site).map(decode);
    },
    writeParcel(parcel) {
      const { lapse, ...data } = parcel;
      sql(`INSERT INTO world_parcels VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner_id = excluded.owner_id, json = excluded.json`)
        .run(parcel.id, parcel.site, parcel.owner.id, parcel.kind, JSON.stringify(data));
    },
    removeParcel(id) {
      sql('DELETE FROM world_parcels WHERE id = ?').run(id);
    },
    budgets(site) {
      return sql(`SELECT owner_id AS owner, tag FROM world_site_planning WHERE site = ?1 AND tag > 0
        UNION ALL SELECT owner_id, tag FROM world_planning AS old WHERE tag > 0 AND NOT EXISTS
          (SELECT 1 FROM world_site_planning WHERE owner_id = old.owner_id AND site = ?1)`).all(site);
    },
    epoch(value, clean) {
      if (value === undefined) return sql('SELECT epoch, clean FROM world_runtime WHERE id = 1').get();
      sql('UPDATE world_runtime SET epoch = ?, clean = ? WHERE id = 1').run(value, clean ? 1 : 0);
    },
    *things(site) {
      for (const row of sql(`SELECT t.json, p.json AS program FROM things t
        LEFT JOIN thing_programs p ON p.id = t.id WHERE t.site = ? ORDER BY t.id`).iterate(site)) {
        const thing = decode(row);
        if (row.program) {
          try { thing.program = JSON.parse(row.program); }
          catch { thing.invalidProgram = true; }
        }
        else if (thing.program) thing.legacy = true;
        // Older builds retained the event reference on a settled transfer peer.
        // Its link is gone and it is idle or due to plan at its checkpoint.
        if (thing.plan_seq && thing.link === null && !thing.routeCut &&
            (thing.due === null || Number.isSafeInteger(thing.powerTime) && thing.due === thing.powerTime)) thing.plan_seq = null;
        if (thing.plan_seq) {
          try {
            const { plan, version } = this.plan(thing.plan_seq, thing.id);
            thing.plan = plan;
            thing.planVersion = version;
          } catch { thing.invalidProgram = true; }
        }
        yield thing;
      }
    },
    ownerMachines(owner, after, limit) {
      return sql(`SELECT id FROM things WHERE owner_id = ? AND id > ?
        AND (json_extract(json, '$.kind') = 'machine' OR json_extract(json, '$.fabricator_W') > 0 OR json_extract(json, '$.refinery_W') > 0)
        ORDER BY id LIMIT ?`).all(owner, after, limit);
    },
    site(site, name, version, rateScale = 1, publicModel = null) {
      sql('INSERT OR IGNORE INTO world_sites (site, provider, version, rate_scale, public_model) VALUES (?, ?, ?, ?, ?)')
        .run(site, name, version, rateScale, publicModel);
      return sql('SELECT provider, version, floor, meter_start, meter_time, rate_scale, public_model FROM world_sites WHERE site = ?').get(site);
    },
    siteRateScale(site, rateScale, publicModel = null) {
      sql('UPDATE world_sites SET rate_scale = ?, public_model = ? WHERE site = ?').run(rateScale, publicModel, site);
    },
    startMeter(site, time) {
      sql('UPDATE world_sites SET meter_start = ?, meter_time = ? WHERE site = ?').run(time, time, site);
    },
    meterTime(site, time) {
      sql('UPDATE world_sites SET meter_time = ? WHERE site = ?').run(time, site);
    },
    /**
     * Put a site on new ground (a terrain provider of another name or version).
     * Every stored edit is a difference from the old surface and every plan was
     * made on it, so both go: the site's tiles and logged bites are deleted, and
     * each thing that was following a plan is left without one, due at `time`,
     * in the state that plan began from, keeping its program. A marker event
     * moves the site's floor past everything sent so far, so followers start
     * again from a snapshot. Returns the counts, for the log. Call inside a
     * transaction.
     */
    rebase(site, name, version, time) {
      const count = (table) => sql('SELECT count(*) AS n FROM ' + table + ' WHERE site = ?').get(site).n;
      const was = sql('SELECT provider, version FROM world_sites WHERE site = ?').get(site);
      const report = { site, from: was, to: { provider: name, version }, tiles: count('site_tiles'),
        bites: count('site_bites') + count('world_bite_log'), voxels: count('site_voxels'), plans: 0, things: count('things') };
      sql('DELETE FROM site_tiles WHERE site = ?').run(site);
      sql('DELETE FROM site_voxels WHERE site = ?').run(site);
      sql('DELETE FROM site_bites WHERE site = ?').run(site);
      sql('DELETE FROM world_bite_log WHERE site = ?').run(site);
      const planKeys = ['plan_seq', 'current', 'next', 'advanceOnFinish', 'lease', 'leaseParts', 'resume'];
      for (const { id, json } of sql('SELECT id, json FROM things WHERE site = ?').all(site)) {
        const thing = JSON.parse(json);
        if (!planKeys.some((key) => thing[key] != null)) continue;
        for (const key of planKeys) delete thing[key];
        thing.due = time;
        sql('UPDATE things SET due = ?, json = ? WHERE id = ?').run(time, JSON.stringify(thing), id);
        report.plans++;
      }
      const floor = this.event(site, time, { type: 'terrain', terrain: { name, version }, things: [] });
      sql('UPDATE world_sites SET provider = ?, version = ?, floor = max(floor, ?) WHERE site = ?').run(name, version, floor, site);
      sql(`INSERT INTO site_checkpoints (site, seq, time) VALUES (?, ?, ?)
        ON CONFLICT(site) DO UPDATE SET seq = max(seq, excluded.seq), time = max(time, excluded.time)`).run(site, floor, time);
      return report;
    },
    runtime(time, observed) {
      if (time === undefined) return sql('SELECT time, observed FROM world_runtime WHERE id = 1').get();
      sql(`INSERT INTO world_runtime (id, time, observed) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET
        time = max(time, excluded.time), observed = excluded.observed`).run(time, observed);
    },
    planning(owner, window) {
      return sql(`SELECT coalesce(sum(count), 0) AS count, coalesce(sum(work), 0) AS work
        FROM world_site_planning WHERE owner_id = ? AND window = ?`).get(owner, window);
    },
    debitPlanning(owner, site, window, work, tag) {
      sql(`INSERT INTO world_site_planning (owner_id, site, window, count, work, tag) VALUES (?, ?, ?, 1, ?, ?)
        ON CONFLICT(owner_id, site) DO UPDATE SET
        count = CASE WHEN window = excluded.window THEN count + 1 ELSE 1 END,
        work = CASE WHEN window = excluded.window THEN work + excluded.work ELSE excluded.work END,
        window = excluded.window, tag = excluded.tag`).run(owner, site, window, work, tag);
    },
    pauses() {
      return sql('SELECT start AS "from", end AS "to" FROM world_pauses ORDER BY start').all();
    },
    pause(from, to) {
      sql(`INSERT INTO world_pauses VALUES (?, ?) ON CONFLICT(start) DO UPDATE SET end = max(end, excluded.end)`)
        .run(from, to);
    },
    writeThing(thing, saveProgram, changeOwner = false) {
      const { program } = thing, data = rowData(thing);
      sql('INSERT OR IGNORE INTO world_designs VALUES (?)').run(thing.design_id);
      sql(`INSERT INTO things VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        owner_id = excluded.owner_id, design_id = excluded.design_id, due = excluded.due, json = excluded.json
        WHERE site = excluded.site AND (owner_id = excluded.owner_id OR ?)`)
        .run(thing.id, thing.site, thing.owner.id, thing.design_id, thing.due, JSON.stringify(data), +changeOwner);
      if (saveProgram) {
        if (program) sql('INSERT INTO thing_programs VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
          .run(thing.id, JSON.stringify(program));
        else sql('DELETE FROM thing_programs WHERE id = ?').run(thing.id);
      }
    },
    /**
     * Move a thing's row to another site in place. Deleting and inserting the row
     * would cascade to thing_programs and drop the saved program.
     */
    moveThingSite(thing) {
      sql('INSERT OR IGNORE INTO world_designs VALUES (?)').run(thing.design_id);
      const { changes } = sql('UPDATE things SET site = ?, owner_id = ?, design_id = ?, due = ?, json = ? WHERE id = ?')
        .run(thing.site, thing.owner.id, thing.design_id, thing.due, JSON.stringify(rowData(thing)), thing.id);
      if (changes !== 1) throw new Error('moveThingSite: no row for ' + thing.id);
    },
    removeThing(id) {
      sql('DELETE FROM things WHERE id = ?').run(id);
    },
    // Stores one event and returns its sequence number. The JSON written is
    // kept in `lastEvent` so the stream can send the same bytes.
    event(site, time, view, id, internal) {
      const json = JSON.stringify(view), box = view.box ?? [null, null, null, null];
      const internalJson = internal ? JSON.stringify(internal) : '{}';
      const seq = nextSeq;
      sql(`INSERT INTO site_events (seq, site, time, public_json, internal_json, thing_id, x0, z0, x1, z1)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(seq, site, time, json, internalJson, id ?? null, ...box);
      nextSeq = seq + 1;
      this.lastEvent = json;
      return seq;
    },
    // A thing's stored plan and the format it is in: 2 is packed, anything older is full segments.
    plan(seq, id) {
      const stored = sql('SELECT public_json, internal_json FROM site_events WHERE seq = ?').get(seq);
      const event = JSON.parse(stored.public_json);
      const row = event.things.find((thing) => thing.id === id) ?? event.things[0];
      const tags = stored.internal_json && stored.internal_json !== '{}' ? JSON.parse(stored.internal_json).tags?.[row.id] : null;
      const plan = tags && Array.isArray(row.plan)
        ? row.plan.map((s, i) => tags[i] !== undefined && s.power ? { ...s, power: { ...s.power, tag: tags[i] } } : s)
        : row.plan;
      return { plan, version: event.v ?? 1 };
    },
    // Drop a thing's old events, keeping its newest `cap`.
    rotate(site, id, cap, cutoff) {
      const old = sql(`SELECT max(seq) AS seq FROM site_events WHERE thing_id = ? AND time <= ? AND seq <=
        (SELECT seq FROM site_events WHERE thing_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)`)
        .get(id, cutoff, id, cap);
      if (!old.seq) return 0;
      sql('DELETE FROM site_events WHERE thing_id = ? AND seq <= ? AND time <= ?').run(id, old.seq, cutoff);
      sql('UPDATE world_sites SET floor = max(floor, ?) WHERE site = ?').run(old.seq, site);
      return old.seq;
    },
    legacyFloor(site) {
      return sql(`SELECT seq FROM site_events WHERE site = ? AND thing_id IS NULL
        ORDER BY seq DESC LIMIT 1`).get(site)?.seq ?? 0;
    },
    retireLegacy(site, floor) {
      return sql(`DELETE FROM site_events WHERE seq IN (SELECT seq FROM site_events WHERE site = ?
        AND thing_id IS NULL AND seq < ? ORDER BY seq LIMIT 128)`).run(site, floor).changes === 128;
    },
    latestTime() {
      return sql(`SELECT max(coalesce((SELECT max(time) FROM site_events), 0),
        coalesce((SELECT max(meter_time) FROM world_sites), 0)) AS time`).get().time;
    },
    // A grid round or part of a sol checkpoint can commit without publishing an event.
    latestPowerTime() {
      return sql(`SELECT coalesce(max(max(coalesce(json_extract(json, '$.powerTime'), 0),
        coalesce(json_extract(json, '$.generationTime'), 0))), 0) AS time FROM things`).get().time;
    },
    sequence(site) {
      return sql('SELECT coalesce(MAX(seq), 0) AS seq FROM site_events WHERE site = ?').get(site).seq;
    },
    // Stored events as {seq, time, json} rows, oldest first.
    events(site, after, limit) {
      return sql('SELECT seq, time, public_json AS json FROM site_events WHERE site = ? AND seq > ? ORDER BY seq LIMIT ?')
        .all(site, after, limit);
    },
    // The same rows for chosen sequence numbers, in the order given. One that has been rotated away is left out.
    eventsBySeq(seqs) {
      const rows = [], one = sql('SELECT seq, time, public_json AS json FROM site_events WHERE seq = ?');
      for (const seq of seqs) {
        const row = one.get(seq);
        if (row) rows.push(row);
      }
      return rows;
    },
    // Sequence number and box of every retained event of a site above its floor.
    eventIndex(site, floor) {
      return sql('SELECT seq, x0, z0, x1, z1 FROM site_events WHERE site = ? AND seq > ? ORDER BY seq').all(site, floor);
    },
    *tiles(site) {
      for (const row of sql('SELECT json FROM site_tiles WHERE site = ? ORDER BY tx, tz').iterate(site)) yield decode(row);
    },
    // Bites finished since the tiles were last written: {seq, time, bites} per event.
    // A row from before that log held one bite, flat.
    bites(site) {
      return sql(`SELECT seq, json FROM site_bites WHERE site = ?1 UNION ALL
        SELECT seq, json FROM world_bite_log WHERE site = ?1 ORDER BY seq`).all(site)
        .map(({ seq, json }) => ({ seq, ...JSON.parse(json) }));
    },
    // Voxel chunks that differ from the virgin ground, as RLE blobs (shared/voxels.js).
    voxels(site) {
      return sql('SELECT cx, cy, cz, rev, data FROM site_voxels WHERE site = ? ORDER BY cx, cy, cz').all(site)
        .map((row) => ({ ...row, data: new Uint8Array(row.data) }));
    },
    // A chunk with no rle is back to virgin ground and its row goes.
    writeVoxels(site, chunks) {
      for (const { cx, cy, cz, rev, rle } of chunks) {
        if (rle?.length) sql(`INSERT INTO site_voxels VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(site, cx, cy, cz)
          DO UPDATE SET rev = excluded.rev, data = excluded.data`).run(site, cx, cy, cz, rev, rle);
        else sql('DELETE FROM site_voxels WHERE site = ? AND cx = ? AND cy = ? AND cz = ?').run(site, cx, cy, cz);
      }
    },
    deleteSiteVoxels(site) {
      sql('DELETE FROM site_voxels WHERE site = ?').run(site);
    },
    logBites(site, seq, time, bites) {
      sql('INSERT INTO world_bite_log VALUES (?, ?, ?)').run(site, seq, JSON.stringify({ time, bites }));
    },
    // Write tiles as they are now and drop the logged bites they contain. The
    // tiles and the log entries must be closed over each other: every entry
    // that touched one of the tiles, and every tile those entries touched.
    fold(site, seq, time, tiles, entries) {
      for (const tile of tiles) {
        const { tx, tz, cells } = tile;
        if (cells.length) sql(`INSERT INTO site_tiles VALUES (?, ?, ?, ?) ON CONFLICT(site, tx, tz)
          DO UPDATE SET json = excluded.json`).run(site, tx, tz, JSON.stringify(tile));
        else sql('DELETE FROM site_tiles WHERE site = ? AND tx = ? AND tz = ?').run(site, tx, tz);
      }
      for (const entry of entries) {
        sql('DELETE FROM world_bite_log WHERE site = ? AND seq = ?').run(site, entry);
        sql('DELETE FROM site_bites WHERE site = ? AND seq = ?').run(site, entry);
      }
      sql(`INSERT INTO site_checkpoints (site, seq, time) VALUES (?, ?, ?)
        ON CONFLICT(site) DO UPDATE SET seq = max(seq, excluded.seq), time = max(time, excluded.time)`).run(site, seq, time);
    },
    compact(site, seq, time, tiles) {
      for (const tile of tiles) {
        const { tx, tz, cells } = tile;
        if (cells.length) sql(`INSERT INTO site_tiles VALUES (?, ?, ?, ?) ON CONFLICT(site, tx, tz)
          DO UPDATE SET json = excluded.json`).run(site, tx, tz, JSON.stringify(tile));
        else sql('DELETE FROM site_tiles WHERE site = ? AND tx = ? AND tz = ?').run(site, tx, tz);
      }
      sql('DELETE FROM site_bites WHERE site = ? AND seq = ?').run(site, seq);
      sql(`INSERT INTO site_checkpoints (site, seq, time) VALUES (?, ?, ?)
        ON CONFLICT(site) DO UPDATE SET seq = max(seq, excluded.seq), time = max(time, excluded.time)`).run(site, seq, time);
    },
    checkpoint(site) {
      return sql('SELECT seq, time FROM site_checkpoints WHERE site = ?').get(site) ?? { seq: 0, time: 0 };
    },
    designStats(id, version) {
      const row = version === undefined
        ? sql('SELECT stats_json AS json FROM design_stats WHERE design_id = ?').get(id)
        : sql('SELECT stats_json AS json FROM design_stats WHERE design_id = ? AND version = ?').get(id, version);
      return row && decode(row);
    },
    buildableDesign(id, owner) {
      // Read access to a design used in the world does not make it buildable.
      return Boolean(sql(`SELECT 1 FROM design_owners o WHERE o.design_id = ? AND o.active = 1 AND (
        o.owner_id = ? OR (o.published = 1 AND NOT EXISTS (SELECT 1 FROM hidden_designs h WHERE h.design_id = o.design_id)
          AND NOT EXISTS (SELECT 1 FROM suspended_accounts a WHERE a.account_id = o.owner_id))) LIMIT 1`).get(id, owner));
    },
    design(designId) {
      const row = sql('SELECT json FROM designs WHERE id = ?').get(designId);
      if (!row) return;
      return JSON.parse(row.json);
    },
  };
}
