// Accounts, browser sessions, agent keys, provider identities and ships.
// An account is a row of `players`. This migration adds tables, columns and rows.
import { randomUUID } from 'node:crypto';
import { PUBLIC } from '../shared/constants.js';
import { ApiError } from './input.js';
import { newSecret, PREFIX, publicId } from './auth.js';

export const SESSION = {
  idle_ms: 30 * 86400000,       // a session unused for 30 days ends
  absolute_ms: 180 * 86400000,  // and none lives longer than 180 days
  renew_ms: 3600000,            // sliding renewal is written at most hourly
  per_account: 20,
};
export const KEYS = { per_account: 10 };
export const SHIPS = { max: 3 };
export const DEFAULT_COOLDOWN_DAYS = 7;
export const DEFAULT_TRANSIT_SECONDS = 300;

const columns = (sql, table) => sql(`PRAGMA table_info(${table})`).all().map(({ name }) => name);
const iso = (ms) => ms == null ? null : new Date(ms).toISOString();
const parseConfigNum = (raw, fallback, { min = 0, max = Infinity } = {}) => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

export function migrateAccounts(db, sql, now = Date.now(), env = process.env) {
  const have = columns(sql, 'players');
  if (!have.includes('password')) db.exec('ALTER TABLE players ADD COLUMN password TEXT');
  if (!have.includes('created_at')) db.exec('ALTER TABLE players ADD COLUMN created_at INTEGER');
  if (!have.includes('created_via')) db.exec('ALTER TABLE players ADD COLUMN created_via TEXT');
  if (!have.includes('last_launched_at')) db.exec('ALTER TABLE players ADD COLUMN last_launched_at INTEGER');
  if (!have.includes('next_salvo_at')) db.exec('ALTER TABLE players ADD COLUMN next_salvo_at INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS world_config (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES players(id),
      token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, used_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, agent TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS sessions_by_account ON sessions(account_id, used_at);
    CREATE TABLE IF NOT EXISTS agent_keys (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES players(id),
      key_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, hint TEXT,
      legacy INTEGER NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS agent_keys_by_account ON agent_keys(account_id);
    CREATE TABLE IF NOT EXISTS identities (
      provider TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES players(id),
      linked_at INTEGER NOT NULL, PRIMARY KEY (provider, subject)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS identities_by_account ON identities(account_id, provider);
    CREATE TABLE IF NOT EXISTS identity_grants (
      provider TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES players(id),
      granted_at INTEGER NOT NULL, PRIMARY KEY (provider, subject)
    ) STRICT;
    ${shipsTable('ships')}
    CREATE INDEX IF NOT EXISTS ships_by_time ON ships(created_at);
    ${cargoTable('ship_cargo', 'ships')}
    CREATE INDEX IF NOT EXISTS ship_cargo_by_design ON ship_cargo(design_id);
    CREATE TABLE IF NOT EXISTS landings (
      ship_id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES players(id), site TEXT NOT NULL,
      spot INTEGER NOT NULL, plot_id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL, json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS landing_windows (
      closes_at TEXT PRIMARY KEY, time INTEGER NOT NULL, json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS landing_times (
      closes_at TEXT PRIMARY KEY, time INTEGER NOT NULL, set_at INTEGER NOT NULL
    ) STRICT;
  `);
  rebuildShips(db, sql);
  const cooldownDays = parseConfigNum(env?.ADF_LAUNCH_COOLDOWN_DAYS, DEFAULT_COOLDOWN_DAYS, { min: 0, max: 3650 });
  const transitSeconds = parseConfigNum(env?.ADF_TRANSIT_SECONDS, DEFAULT_TRANSIT_SECONDS, { min: 0, max: 86400 * 30 });
  const cSeed = sql('INSERT OR IGNORE INTO world_config (key, value, updated_at) VALUES (?, ?, ?)').run('cooldown_days', String(cooldownDays), now);
  const tSeed = sql('INSERT OR IGNORE INTO world_config (key, value, updated_at) VALUES (?, ?, ?)').run('transit_seconds', String(transitSeconds), now);
  // Track keys seeded with fallback defaults on a fresh DB so startServer({ env }) overrides apply once.
  const freshDefault = {
    cooldown_days: cSeed.changes > 0 && env?.ADF_LAUNCH_COOLDOWN_DAYS === undefined,
    transit_seconds: tSeed.changes > 0 && env?.ADF_TRANSIT_SECONDS === undefined,
  };
  // Old callsign keys become agent keys marked legacy. players.key_hash is kept
  // (old code reads it); revoking the key here clears it there too.
  sql(`INSERT INTO agent_keys (id, account_id, key_hash, label, hint, legacy, created_at, used_at)
    SELECT lower(hex(randomblob(8))), p.id, p.key_hash, 'legacy', NULL, 1, ?, NULL FROM players p
    WHERE p.key_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_keys k WHERE k.key_hash = p.key_hash)`).run(now);
  // Each player's single manifest becomes ship 1 (salvo 1). Cargo is copied only for ships
  // made in this same transaction, so a second start never copies it twice.
  sql(`INSERT INTO ships (id, account_id, number, site, mode, version, created_at, created_via, salvo, status)
    SELECT lower(hex(randomblob(16))), p.id, 1, p.site, p.manifest_mode, p.manifest_version, ?, 'migrating', 1, 'loading'
    FROM players p WHERE p.has_ship = 1
      AND NOT EXISTS (SELECT 1 FROM ships s WHERE s.account_id = p.id AND s.salvo = 1 AND s.number = 1)`).run(now);
  sql(`INSERT INTO ship_cargo (ship_id, design_id, slot, qty)
    SELECT s.id, m.design_id, m.slot, m.qty FROM manifest m
    JOIN ships s ON s.account_id = m.player_id AND s.salvo = 1 AND s.number = 1 AND s.created_via = 'migrating'`).run();
  sql(`UPDATE ships SET created_via = 'legacy' WHERE created_via = 'migrating'`).run();
  // Every account holds all its ships in salvo 1, bound where its first one is.
  for (let number = 2; number <= SHIPS.max; number++) {
    sql(`INSERT INTO ships (id, account_id, number, site, mode, version, created_at, created_via, salvo, status)
      SELECT lower(hex(randomblob(16))), s.account_id, ?, s.site, 'bay', 0, ?, 'grant', 1, 'loading' FROM ships s
      WHERE s.salvo = 1 AND s.number = 1 AND NOT EXISTS (SELECT 1 FROM ships t WHERE t.account_id = s.account_id AND t.salvo = 1 AND t.number = ?)`)
      .run(number, now, number);
  }
  return { freshDefault };
}

// A landing names a ship by its ID and has no foreign key into `ships`, so this
// rebuild only ever has `ship_cargo` to carry over. Ship rows are never deleted.
const shipsTable = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES players(id),
      number INTEGER NOT NULL CHECK (number BETWEEN 1 AND ${SHIPS.max}), site TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'bay' CHECK (mode IN ('bay', 'pallets')),
      version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, created_via TEXT NOT NULL,
      salvo INTEGER NOT NULL DEFAULT 1 CHECK (salvo >= 1),
      status TEXT NOT NULL DEFAULT 'loading' CHECK (status IN ('loading', 'in_transit', 'landed', 'unused')),
      launched_at INTEGER,
      lands_at INTEGER,
      UNIQUE (account_id, salvo, number)
    ) STRICT;`;
const cargoTable = (name, ships) => `CREATE TABLE IF NOT EXISTS ${name} (
      ship_id TEXT NOT NULL REFERENCES ${ships}(id), design_id TEXT NOT NULL REFERENCES designs(id),
      slot INTEGER NOT NULL CHECK (slot >= -1), qty INTEGER NOT NULL,
      PRIMARY KEY (ship_id, design_id, slot)
    ) STRICT;`;

/**
 * A `ships` table made with an older ship limit or without salvo/transit columns is
 * rebuilt with this one, rows as they were. Runs inside the caller's transaction with
 * foreign keys on: the new cargo table points at the new ships table before either old
 * one goes, and renaming the new ships table carries that reference to its final name.
 */
function rebuildShips(db, sql) {
  const ddl = sql("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ships'").get().sql;
  const have = columns(sql, 'ships');
  const current = ddl.includes(`BETWEEN 1 AND ${SHIPS.max})`) &&
    ddl.includes('UNIQUE (account_id, salvo, number)') &&
    ['salvo', 'status', 'launched_at', 'lands_at'].every((col) => have.includes(col));
  if (current) {
    db.exec('CREATE INDEX IF NOT EXISTS ships_by_transit ON ships(lands_at) WHERE launched_at IS NOT NULL;');
    return;
  }
  const base = 'id, account_id, number, site, mode, version, created_at, created_via';
  const targetCols = `${base}, salvo, status, launched_at, lands_at`;
  const selectCols = [
    base,
    have.includes('salvo') ? 'salvo' : '1',
    have.includes('status') ? 'status' : "'loading'",
    have.includes('launched_at') ? 'launched_at' : 'NULL',
    have.includes('lands_at') ? 'lands_at' : 'NULL',
  ].join(', ');
  const cargo = 'ship_id, design_id, slot, qty';
  const before = [sql('SELECT COUNT(*) AS n FROM ships').get().n, sql('SELECT COUNT(*) AS n FROM ship_cargo').get().n];
  db.exec(`
    ${shipsTable('ships_rebuilt')}
    INSERT INTO ships_rebuilt (${targetCols}) SELECT ${selectCols} FROM ships;
    ${cargoTable('ship_cargo_rebuilt', 'ships_rebuilt')}
    INSERT INTO ship_cargo_rebuilt (${cargo}) SELECT ${cargo} FROM ship_cargo;
    DROP TABLE ship_cargo;
    DROP TABLE ships;
    ALTER TABLE ships_rebuilt RENAME TO ships;
    ALTER TABLE ship_cargo_rebuilt RENAME TO ship_cargo;
    CREATE INDEX ships_by_time ON ships(created_at);
    CREATE INDEX ships_by_transit ON ships(lands_at) WHERE launched_at IS NOT NULL;
    CREATE INDEX ship_cargo_by_design ON ship_cargo(design_id);
  `);
  db.exec(`UPDATE ships SET status = 'landed' WHERE status = 'loading'
    AND EXISTS (SELECT 1 FROM landings l WHERE l.ship_id = ships.id);`);
  const after = [sql('SELECT COUNT(*) AS n FROM ships').get().n, sql('SELECT COUNT(*) AS n FROM ship_cargo').get().n];
  const target = sql("SELECT \"table\" FROM pragma_foreign_key_list('ship_cargo') WHERE \"from\" = 'ship_id'").get()?.table;
  if (after.join() !== before.join() || target !== 'ships' || sql('PRAGMA foreign_key_check(ship_cargo)').all().length) {
    throw new Error('ships rebuild did not keep every row');
  }
}

export function makeAccountStore(sql, transaction, { inTransaction = () => false, freshDefault = { cooldown_days: false, transit_seconds: false } } = {}) {
  const accountColumns = 'p.id, p.name';
  const claimed = `(p.password IS NOT NULL OR EXISTS (SELECT 1 FROM identities i WHERE i.account_id = p.id))`;

  function addShip(accountId, number, site, via, now, salvo = 1) {
    const id = publicId() + publicId();
    sql(`INSERT INTO ships (id, account_id, number, site, mode, version, created_at, created_via, salvo, status)
      VALUES (?, ?, ?, ?, 'bay', 0, ?, ?, ?, 'loading') ON CONFLICT (account_id, salvo, number) DO NOTHING`)
      .run(id, accountId, number, site, now, via, salvo);
  }

  function currentSalvo(accountId) {
    return sql('SELECT MAX(salvo) AS salvo FROM ships WHERE account_id = ?').get(accountId)?.salvo ?? 1;
  }

  function requireSignIn(accountId, { provider = '', keyId = '' }) {
    const remaining = sql(`SELECT p.password IS NOT NULL
      OR EXISTS (SELECT 1 FROM identities WHERE account_id = p.id AND provider <> ?)
      OR EXISTS (SELECT 1 FROM agent_keys WHERE account_id = p.id AND legacy = 1 AND id <> ?) AS available
      FROM players p WHERE p.id = ?`).get(provider, keyId, accountId);
    if (!remaining?.available) throw new ApiError(409, 'last_sign_in');
  }

  const suspended = (id) => Boolean(sql('SELECT 1 FROM suspended_accounts WHERE account_id = ?').get(id));
  // The world's tables are made after these, by the world's store on the same database.
  const worldParcels = () => Boolean(sql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'world_parcels'").get());
  const active = 'NOT EXISTS (SELECT 1 FROM suspended_accounts a WHERE a.account_id = p.id)';
  // A ship has landed once it has a landing record, or once the world holds its plot
  // (an interrupted landing: the record follows). `ships` is the alias of the ships table.
  const landed = (ships) => `(EXISTS (SELECT 1 FROM landings l WHERE l.ship_id = ${ships}.id)` +
    (worldParcels() ? ` OR EXISTS (SELECT 1 FROM world_parcels w WHERE w.id = 'plot-' || ${ships}.id))` : ')');
  const accounts = {
    suspended,
    suspendAccount(id, suspend) {
      if (!sql('SELECT 1 FROM players WHERE id = ? AND has_ship = 1').get(id)) throw new ApiError(404, 'no_account');
      if (suspend) {
        sql('INSERT OR IGNORE INTO suspended_accounts VALUES (?)').run(id);
        accounts.revokeSessions(id);
      } else sql('DELETE FROM suspended_accounts WHERE account_id = ?').run(id);
    },
    /** Resolve a bearer token. Returns the auth context or null. */
    credential(token, hash, now) {
      if (token.startsWith(PREFIX.ticket)) return null;
      if (token.startsWith(PREFIX.session)) {
        const row = sql(`SELECT s.id AS session_id, s.created_at, s.used_at, s.expires_at, ${accountColumns}
          FROM sessions s JOIN players p ON p.id = s.account_id WHERE s.token_hash = ? AND ${active}`).get(hash);
        if (!row) return null;
        if (row.expires_at <= now) {
          sql('DELETE FROM sessions WHERE id = ?').run(row.session_id);
          return null;
        }
        if (now - row.used_at >= SESSION.renew_ms) {
          sql('UPDATE sessions SET used_at = ?, expires_at = ? WHERE id = ?')
            .run(now, Math.min(now + SESSION.idle_ms, row.created_at + SESSION.absolute_ms), row.session_id);
        }
        return { player: { id: row.id, name: row.name }, kind: 'session', scope: 'account', sessionId: row.session_id, token };
      }
      const row = sql(`SELECT k.id AS key_id, k.legacy, k.used_at, ${accountColumns}, ${claimed} AS claimed
        FROM agent_keys k JOIN players p ON p.id = k.account_id WHERE k.key_hash = ? AND ${active}`).get(hash);
      if (!row) return null;
      if (row.used_at === null || now - row.used_at >= SESSION.renew_ms) {
        sql('UPDATE agent_keys SET used_at = ? WHERE id = ?').run(now, row.key_id);
      }
      // Until a player has another way in, their old key is also their browser token.
      const browser = row.legacy && !row.claimed;
      return { player: { id: row.id, name: row.name }, kind: row.legacy ? 'legacy' : 'agent',
        scope: browser ? 'account' : 'agent', keyId: row.key_id, keyHash: hash, token };
    },

    createAccount({ name, password = null, via, now, site = 'jezero', keyHash = null }) {
      const id = randomUUID();
      const inserted = sql(`INSERT INTO players (id, name, key_hash, balance_J, site, has_ship, password, created_at, created_via)
        VALUES (?, ?, ?, 0, ?, 1, ?, ?, ?) ON CONFLICT (name) DO NOTHING`)
        .run(id, name, keyHash, site, password, now, via);
      if (!inserted.changes) throw new ApiError(409, 'name_taken');
      if (keyHash) {
        sql(`INSERT INTO agent_keys (id, account_id, key_hash, label, hint, legacy, created_at, used_at)
          VALUES (?, ?, ?, 'legacy', NULL, 1, ?, NULL)`).run(publicId(), id, keyHash, now);
      }
      for (let number = 1; number <= SHIPS.max; number++) addShip(id, number, site, via, now);
      return { id, name };
    },
    /**
     * The commons: a reserved player row, like FOUNDER's, that owns each site's
     * public reactors. No key, no password, no ship, so nobody signs in as it,
     * and the name is taken for good (names are unique whatever their case).
     */
    ensurePublic() {
      sql(`INSERT OR IGNORE INTO players (id, name, key_hash, balance_J, site, has_ship, created_via)
        VALUES (?, ?, NULL, 0, 'jezero', 0, 'reserved')`).run(randomUUID(), PUBLIC.name);
      const row = sql('SELECT id, name, has_ship FROM players WHERE name = ?').get(PUBLIC.name);
      if (row.has_ship) throw new Error(`the name ${PUBLIC.name} is held by an account: rename it before the public reactors are placed`);
      return { id: row.id, name: row.name };
    },
    /** Whether a callsign is in use (by anyone, FOUNDER, PUBLIC and suspended accounts included). */
    nameTaken: (name) => Boolean(sql('SELECT 1 FROM players WHERE name = ?').get(name)),
    accountByName(name) {
      return sql(`SELECT id, name, password FROM players p WHERE name = ? AND has_ship = 1 AND ${active}`).get(name);
    },
    account(id) {
      const row = sql(`SELECT ${accountColumns}, p.password IS NOT NULL AS has_password, p.created_at, ${claimed} AS claimed
        FROM players p WHERE p.id = ?`).get(id);
      return row && {
        id: row.id, name: row.name, password: Boolean(row.has_password), claimed: Boolean(row.claimed),
        created_at: iso(row.created_at),
        providers: sql('SELECT provider, linked_at FROM identities WHERE account_id = ? ORDER BY provider').all(id)
          .map(({ provider, linked_at }) => ({ provider, linked_at: iso(linked_at) })),
      };
    },
    passwordRecord: (id) => sql('SELECT password FROM players WHERE id = ?').get(id)?.password ?? null,
    setPassword(id, record) {
      sql('UPDATE players SET password = ? WHERE id = ?').run(record, id);
    },

    createSession(accountId, agent, now) {
      if (suspended(accountId)) throw new ApiError(401, 'bad_credentials');
      sql('DELETE FROM sessions WHERE account_id = ? AND expires_at <= ?').run(accountId, now);
      const extra = sql('SELECT COUNT(*) AS n FROM sessions WHERE account_id = ?').get(accountId).n - SESSION.per_account + 1;
      if (extra > 0) {
        sql(`DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE account_id = ?
          ORDER BY used_at, id LIMIT ?)`).run(accountId, extra);
      }
      const { token, hash } = newSecret(PREFIX.session);
      const id = publicId(), expires = Math.min(now + SESSION.idle_ms, now + SESSION.absolute_ms);
      sql('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, accountId, hash, now, now, expires, String(agent ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 120));
      return { token, id, expires_at: iso(expires) };
    },
    sessions(accountId, now) {
      return sql(`SELECT id, created_at, used_at, expires_at, agent FROM sessions
        WHERE account_id = ? AND expires_at > ? ORDER BY used_at DESC, id`).all(accountId, now)
        .map((row) => ({ id: row.id, agent: row.agent, created_at: iso(row.created_at),
          used_at: iso(row.used_at), expires_at: iso(row.expires_at) }));
    },
    sessionAlive(accountId, id) {
      return !suspended(accountId) && !!sql('SELECT 1 FROM sessions WHERE account_id = ? AND id = ? AND expires_at > ?').get(accountId, id, Date.now());
    },
    accountCredentialAlive({ player, sessionId, keyId }) {
      if (suspended(player.id)) return false;
      if (sessionId) return accounts.sessionAlive(player.id, sessionId);
      return !!sql(`SELECT 1 FROM agent_keys k JOIN players p ON p.id = k.account_id
        WHERE p.id = ? AND k.id = ? AND k.legacy = 1 AND NOT ${claimed}`).get(player.id, keyId);
    },
    revokeSession(accountId, id) {
      return sql('DELETE FROM sessions WHERE account_id = ? AND id = ?').run(accountId, id).changes > 0;
    },
    revokeSessions(accountId, exceptId = '') {
      sql('DELETE FROM sessions WHERE account_id = ? AND id <> ?').run(accountId, exceptId);
    },

    keys(accountId) {
      return sql(`SELECT id, label, hint, legacy, created_at, used_at FROM agent_keys
        WHERE account_id = ? ORDER BY created_at, id`).all(accountId).map(keyView);
    },
    keyAlive(accountId, id, hash) {
      return !suspended(accountId) && !!sql('SELECT 1 FROM agent_keys WHERE account_id = ? AND id = ? AND key_hash = ?').get(accountId, id, hash);
    },
    createKey(accountId, label, now) {
      const count = sql('SELECT COUNT(*) AS n FROM agent_keys WHERE account_id = ?').get(accountId).n;
      if (count >= KEYS.per_account) throw new ApiError(409, 'key_limit');
      const { token, hash } = newSecret(PREFIX.agent), id = publicId();
      sql('INSERT INTO agent_keys VALUES (?, ?, ?, ?, ?, 0, ?, NULL)').run(id, accountId, hash, label, token.slice(-4), now);
      return { token, key: keyView(sql('SELECT * FROM agent_keys WHERE id = ?').get(id)) };
    },
    rotateKey(accountId, id, now) {
      const row = sql('SELECT key_hash, legacy, label FROM agent_keys WHERE account_id = ? AND id = ?').get(accountId, id);
      if (!row) throw new ApiError(404, 'no_key');
      if (row.legacy) requireSignIn(accountId, { keyId: id });
      const { token, hash } = newSecret(PREFIX.agent);
      sql('UPDATE agent_keys SET key_hash = ?, hint = ?, legacy = 0, created_at = ?, used_at = NULL WHERE id = ?')
        .run(hash, token.slice(-4), now, id);
      if (row.legacy) sql('UPDATE players SET key_hash = NULL WHERE id = ? AND key_hash = ?').run(accountId, row.key_hash);
      return { token, key: keyView(sql('SELECT * FROM agent_keys WHERE id = ?').get(id)) };
    },
    revokeKey(accountId, id) {
      const row = sql('SELECT key_hash, legacy FROM agent_keys WHERE account_id = ? AND id = ?').get(accountId, id);
      if (!row) throw new ApiError(404, 'no_key');
      if (row.legacy) requireSignIn(accountId, { keyId: id });
      sql('DELETE FROM agent_keys WHERE id = ?').run(id);
      if (row.legacy) sql('UPDATE players SET key_hash = NULL WHERE id = ? AND key_hash = ?').run(accountId, row.key_hash);
    },

    identity: (provider, subject) =>
      sql('SELECT account_id FROM identities WHERE provider = ? AND subject = ?').get(provider, subject),
    /**
     * Link (provider, subject) to an account. Every account has all its ships
     * from the start, so a link gives none (identity_grants keeps the old grants).
     */
    link(accountId, provider, subject, now) {
      const owner = accounts.identity(provider, subject);
      if (owner && owner.account_id !== accountId) throw new ApiError(409, 'identity_taken');
      if (owner) return { linked: false };
      if (sql('SELECT 1 FROM identities WHERE account_id = ? AND provider = ?').get(accountId, provider)) {
        throw new ApiError(409, 'provider_linked');
      }
      sql('INSERT INTO identities VALUES (?, ?, ?, ?)').run(provider, subject, accountId, now);
      return { linked: true };
    },
    unlink(accountId, provider) {
      if (!sql('SELECT 1 FROM identities WHERE account_id = ? AND provider = ?').get(accountId, provider)) {
        throw new ApiError(404, 'not_linked');
      }
      requireSignIn(accountId, { provider });
      sql('DELETE FROM identities WHERE account_id = ? AND provider = ?').run(accountId, provider);
    },

    launchConfig() {
      const rows = Object.fromEntries(sql('SELECT key, value FROM world_config').all().map(({ key, value }) => [key, value]));
      return {
        cooldown_days: parseConfigNum(rows.cooldown_days, DEFAULT_COOLDOWN_DAYS, { min: 0, max: 3650 }),
        transit_seconds: parseConfigNum(rows.transit_seconds, DEFAULT_TRANSIT_SECONDS, { min: 0, max: 86400 * 30 }),
      };
    },
    setLaunchConfig(patch = {}, now = Date.now()) {
      const parseStrict = (raw, { min, max }, label) => {
        if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.trim() === '')) {
          throw new ApiError(400, `Invalid ${label}`);
        }
        const value = Number(raw);
        if (!Number.isFinite(value) || value < min || value > max) {
          throw new ApiError(400, `Invalid ${label}`);
        }
        return value;
      };
      const run = () => {
        let updated = false;
        if (patch.cooldown_days !== undefined) {
          const value = parseStrict(patch.cooldown_days, { min: 0, max: 3650 }, 'cooldown_days');
          sql(`INSERT INTO world_config (key, value, updated_at) VALUES ('cooldown_days', ?, ?)
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(String(value), now);
          freshDefault.cooldown_days = false;
          updated = true;
        }
        if (patch.transit_seconds !== undefined) {
          const value = parseStrict(patch.transit_seconds, { min: 0, max: 86400 * 30 }, 'transit_seconds');
          sql(`INSERT INTO world_config (key, value, updated_at) VALUES ('transit_seconds', ?, ?)
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(String(value), now);
          freshDefault.transit_seconds = false;
          updated = true;
        }
        if (!updated) throw new ApiError(400, 'No launch config fields provided');
        return accounts.launchConfig();
      };
      return inTransaction() ? run() : transaction(run);
    },
    seedLaunchConfig(env, now = Date.now()) {
      if (!env) return;
      const patch = {};
      if (freshDefault.cooldown_days && env.ADF_LAUNCH_COOLDOWN_DAYS !== undefined) {
        patch.cooldown_days = parseConfigNum(env.ADF_LAUNCH_COOLDOWN_DAYS, DEFAULT_COOLDOWN_DAYS, { min: 0, max: 3650 });
      }
      if (freshDefault.transit_seconds && env.ADF_TRANSIT_SECONDS !== undefined) {
        patch.transit_seconds = parseConfigNum(env.ADF_TRANSIT_SECONDS, DEFAULT_TRANSIT_SECONDS, { min: 0, max: 86400 * 30 });
      }
      if (Object.keys(patch).length) accounts.setLaunchConfig(patch, now);
    },
    playerCooldown(accountId, now = Date.now()) {
      const { cooldown_days, transit_seconds } = accounts.launchConfig();
      const salvo = currentSalvo(accountId);
      const hasLoading = Boolean(sql(`SELECT 1 FROM ships s WHERE s.account_id = ? AND s.salvo = ?
        AND s.status = 'loading' AND NOT ${landed('s')} LIMIT 1`).get(accountId, salvo));
      if (hasLoading) {
        return { active: false, next_salvo_at: null, next_salvo_at_ms: null, cooldown_days, transit_seconds };
      }
      const row = sql('SELECT last_launched_at, next_salvo_at FROM players WHERE id = ?').get(accountId);
      const anchor = cooldownAnchor(accountId, salvo, row?.last_launched_at ?? null);
      if (anchor == null) {
        return { active: false, next_salvo_at: null, next_salvo_at_ms: null, cooldown_days, transit_seconds };
      }
      const nextMs = Math.round(anchor + cooldown_days * 86400000);
      const active = now < nextMs;
      return {
        active,
        next_salvo_at: active ? iso(nextMs) : null,
        next_salvo_at_ms: active ? nextMs : null,
        cooldown_days,
        transit_seconds,
      };
    },
    ensureActiveSalvo(accountId, now = Date.now()) {
      const salvo = currentSalvo(accountId);
      const hasLoading = Boolean(sql(`SELECT 1 FROM ships s WHERE s.account_id = ? AND s.salvo = ?
        AND s.status = 'loading' AND NOT ${landed('s')} LIMIT 1`).get(accountId, salvo));
      if (hasLoading) return { provisioned: false, salvo };
      const row = sql('SELECT last_launched_at, site FROM players WHERE id = ?').get(accountId);
      const anchor = cooldownAnchor(accountId, salvo, row?.last_launched_at ?? null);
      if (anchor == null) return { provisioned: false, salvo };
      const { cooldown_days } = accounts.launchConfig();
      const nextMs = Math.round(anchor + cooldown_days * 86400000);
      if (now < nextMs) return { provisioned: false, salvo };
      const nextSalvo = salvo + 1;
      const run = () => {
        if (currentSalvo(accountId) !== salvo) return { provisioned: false, salvo: currentSalvo(accountId) };
        const defaultSite = sql('SELECT site FROM ships WHERE account_id = ? AND salvo = ? AND number = 1').get(accountId, salvo)?.site
          ?? row.site ?? 'jezero';
        for (let number = 1; number <= SHIPS.max; number++) {
          addShip(accountId, number, defaultSite, 'salvo', now, nextSalvo);
        }
        return { provisioned: true, salvo: nextSalvo };
      };
      return inTransaction() ? run() : transaction(run);
    },

    ships(accountId) {
      const salvo = currentSalvo(accountId);
      return sql(`SELECT s.id, s.number, s.salvo, s.status, s.site, s.mode, s.version, s.created_at,
          s.launched_at, s.lands_at, ${landed('s')} AS landed,
          coalesce((SELECT SUM(qty) FROM ship_cargo c WHERE c.ship_id = s.id), 0) AS pieces
        FROM ships s WHERE s.account_id = ? AND s.salvo = ? ORDER BY s.number`).all(accountId, salvo)
        .map((row) => {
          const isLanded = Boolean(row.landed);
          const status = isLanded ? 'landed' : row.status === 'unused' ? 'unused' : row.launched_at != null ? 'in_transit' : 'loading';
          return {
            number: row.number, salvo: row.salvo, status, site: row.site, mode: row.mode, version: row.version,
            pieces: row.pieces, created_at: iso(row.created_at),
            launched_at: iso(row.launched_at), launched_at_ms: row.launched_at ?? null,
            lands_at: iso(row.lands_at), lands_at_ms: row.lands_at ?? null,
          };
        });
    },
    /** A ship's landing record as the player may see it, or null before it lands. */
    shipLanding(shipId) {
      const row = sql('SELECT site, spot, plot_id, time, json FROM landings WHERE ship_id = ?').get(shipId);
      if (!row) return null;
      const { rect, things, kept = [], unreached = [] } = JSON.parse(row.json);
      return { site: row.site, spot: row.spot, plot_id: row.plot_id, time: row.time, rect, pieces_landed: things.length - 1, kept, unreached };
    },
    ship(accountId, number) {
      const row = sql(`SELECT s.id, s.number, s.site, s.salvo, s.status, s.launched_at, s.lands_at, ${landed('s')} AS landed
        FROM ships s WHERE s.account_id = ? AND s.number = ? ORDER BY s.salvo DESC LIMIT 1`).get(accountId, number);
      if (!row) return undefined;
      const isLanded = Boolean(row.landed);
      const status = isLanded ? 'landed' : row.status === 'unused' ? 'unused' : row.launched_at != null ? 'in_transit' : 'loading';
      return {
        id: row.id, number: row.number, site: row.site, salvo: row.salvo, status,
        landed: isLanded, in_transit: !isLanded && row.launched_at != null,
        launched_at: row.launched_at, lands_at: row.lands_at,
      };
    },
    /**
     * A landed ship is on Mars: its hold and destination are fixed for good. Landed
     * once it has a record, or once the world holds its plot (the record follows).
     */
    shipLanded: (shipId) => Boolean(sql(`SELECT ${landed('s')} AS landed FROM ships s WHERE s.id = ?`).get(shipId)?.landed),
    shipInTransit: (shipId) => Boolean(sql(`SELECT 1 FROM ships s WHERE s.id = ? AND s.launched_at IS NOT NULL AND NOT ${landed('s')}`).get(shipId)),
    setShipSite(accountId, number, site) {
      const ship = accounts.ship(accountId, number);
      if (!ship) return false;
      if (ship.landed) throw new ApiError(409, 'ship_landed');
      if (ship.in_transit) throw new ApiError(409, 'ship_in_transit');
      return sql('UPDATE ships SET site = ? WHERE id = ?').run(site, ship.id).changes > 0;
    },
    launchSalvoShips(accountId, { shipIds, unusedIds, now, landsAt, nextSalvoAt }) {
      const run = () => {
        for (const id of shipIds) {
          sql(`UPDATE ships SET status = 'in_transit', launched_at = ?, lands_at = ?, version = version + 1 WHERE id = ?`)
            .run(now, landsAt, id);
        }
        for (const id of unusedIds) {
          sql(`UPDATE ships SET status = 'unused', version = version + 1 WHERE id = ?`).run(id);
        }
        sql('UPDATE players SET last_launched_at = ?, next_salvo_at = ? WHERE id = ?').run(now, nextSalvoAt, accountId);
      };
      if (inTransaction()) run();
      else transaction(run);
    },
    activeTransits() {
      return sql(`SELECT s.id AS ship_id, s.number, s.salvo, s.site, s.launched_at, s.lands_at,
        p.id AS owner_id, p.name AS owner, p.rowid AS signup
        FROM ships s JOIN players p ON p.id = s.account_id
        WHERE s.launched_at IS NOT NULL AND NOT ${landed('s')} AND ${active}
        ORDER BY s.lands_at, s.launched_at, p.rowid, s.number, s.id`).all().map((row) => ({ ...row }));
    },
    nextTransitAt() {
      return sql(`SELECT MIN(s.lands_at) AS t FROM ships s JOIN players p ON p.id = s.account_id
        WHERE s.launched_at IS NOT NULL AND s.lands_at IS NOT NULL AND NOT ${landed('s')} AND ${active}`).get()?.t ?? null;
    },
    dueTransitInput(now) {
      const due = `s.launched_at IS NOT NULL AND s.lands_at IS NOT NULL AND s.lands_at <= ?
        AND NOT ${landed('s')} AND ${active}`;
      return {
        ships: sql(`SELECT s.id, s.site, s.number, s.salvo, s.launched_at, s.lands_at,
          p.rowid AS signup, p.id AS owner_id, p.name AS owner_name
          FROM ships s JOIN players p ON p.id = s.account_id WHERE ${due}
          ORDER BY s.lands_at, s.launched_at, p.rowid, s.number, s.id`).all(now)
          .map(({ owner_id, owner_name, ...ship }) => ({ ...ship, owner: { id: owner_id, name: owner_name } })),
        cargo: sql(`SELECT c.ship_id, c.design_id, c.slot, c.qty FROM ship_cargo c
          JOIN ships s ON s.id = c.ship_id JOIN players p ON p.id = s.account_id
          WHERE c.qty > 0 AND ${due}`).all(now).map((row) => ({ ...row })),
        landed: sql('SELECT ship_id, site, json FROM landings').all()
          .map(({ ship_id, site, json }) => ({ ship_id, site, rect: JSON.parse(json).rect })),
      };
    },

    /**
     * What server/landing.js plans from: ships not yet landed with their sign-up
     * order (`players.rowid`), their holds, and the plots landed before. Ships of
     * suspended accounts are left out: they stay in transit.
     */
    landingInput() {
      // A ship whose plot the world already holds has landed, recorded or not.
      const notLanded = `s.status <> 'unused'
        AND NOT EXISTS (SELECT 1 FROM landings l WHERE l.ship_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM suspended_accounts a WHERE a.account_id = s.account_id)
        ${worldParcels() ? "AND NOT EXISTS (SELECT 1 FROM world_parcels w WHERE w.id = 'plot-' || s.id)" : ''}`;
      return {
        ships: sql(`SELECT s.id, s.site, s.number, s.salvo, s.launched_at, s.lands_at,
          p.rowid AS signup, p.id AS owner_id, p.name AS owner_name
          FROM ships s JOIN players p ON p.id = s.account_id WHERE ${notLanded}`).all()
          .map(({ owner_id, owner_name, ...ship }) => ({ ...ship, owner: { id: owner_id, name: owner_name } })),
        cargo: sql(`SELECT c.ship_id, c.design_id, c.slot, c.qty FROM ship_cargo c JOIN ships s ON s.id = c.ship_id
          WHERE c.qty > 0 AND ${notLanded}`).all().map((row) => ({ ...row })),
        landed: sql('SELECT ship_id, site, json FROM landings').all()
          .map(({ ship_id, site, json }) => ({ ship_id, site, rect: JSON.parse(json).rect })),
      };
    },
    /**
     * Move the cargo of ships from design `from` to design `to` (rows of both in one
     * slot are added together) and bump their versions: for a founder design corrected
     * in place (season0.js). Only while the window is open, and never for a ship that
     * has landed (its hold is the record of what it carried) or whose account holds
     * `from` as a design of its own (it loaded its own copy). `fits(cargo)` is asked of
     * each ship's hold as it would be; a ship it refuses is left as it is.
     * Returns { moved, kept, closed }: the ships changed and refused as
     * { ship_id, account, number }, and whether the window has closed.
     */
    retypeCargo(from, to, fits = () => true) {
      const out = { moved: [], kept: [], closed: false };
      if (from === to) return out;
      if (new Date().toISOString() >= sql('SELECT closes_at FROM world WHERE season = 1').get().closes_at) return { ...out, closed: true };
      const ships = sql(`SELECT DISTINCT s.id AS ship_id, p.name AS account, s.number FROM ship_cargo c JOIN ships s ON s.id = c.ship_id
        JOIN players p ON p.id = s.account_id WHERE c.design_id = ? AND s.launched_at IS NULL AND s.status = 'loading' AND NOT ${landed('s')}
        AND NOT EXISTS (SELECT 1 FROM design_owners o WHERE o.design_id = c.design_id AND o.owner_id = s.account_id)
        ORDER BY s.id`).all(from).map((row) => ({ ...row }));
      for (const ship of ships) {
        const after = new Map();
        for (const { design_id, slot, qty } of sql('SELECT design_id, slot, qty FROM ship_cargo WHERE ship_id = ? AND qty > 0').all(ship.ship_id)) {
          const id = design_id === from ? to : design_id, key = id + ':' + slot;
          after.set(key, { design_id: id, slot, qty: (after.get(key)?.qty ?? 0) + qty });
        }
        if (!fits([...after.values()])) {
          out.kept.push(ship);
          continue;
        }
        sql(`INSERT INTO ship_cargo (ship_id, design_id, slot, qty) SELECT ship_id, ?, slot, qty FROM ship_cargo
          WHERE ship_id = ? AND design_id = ? ON CONFLICT (ship_id, design_id, slot) DO UPDATE SET qty = qty + excluded.qty`).run(to, ship.ship_id, from);
        sql('DELETE FROM ship_cargo WHERE ship_id = ? AND design_id = ?').run(ship.ship_id, from);
        sql('UPDATE ships SET version = version + 1 WHERE id = ?').run(ship.ship_id);
        out.moved.push(ship);
      }
      return out;
    },
    /**
     * The landing time of the window that closes at `closesAt`, fixed the first
     * time it is asked: the close itself if asked before it, otherwise a minute
     * after `now`. Every later call, from any restart, gets the same time.
     */
    landingTime(closesAt, now) {
      const closes = Date.parse(closesAt);
      sql('INSERT INTO landing_times VALUES (?, ?, ?) ON CONFLICT (closes_at) DO NOTHING')
        .run(closesAt, now < closes ? closes : now + 60000, now);
      return sql('SELECT time FROM landing_times WHERE closes_at = ?').get(closesAt).time;
    },
    /** The landing time already fixed for the window closing at `closesAt`, or null; fixes nothing. */
    landingTimeIfSet(closesAt) {
      return sql('SELECT time FROM landing_times WHERE closes_at = ?').get(closesAt)?.time ?? null;
    },
    /** Move a reserved landing time (one behind the world's last write can never be applied). */
    moveLandingTime(closesAt, time, now) {
      sql('UPDATE landing_times SET time = ?, set_at = ? WHERE closes_at = ?').run(time, now, closesAt);
    },
    landingWindow(closesAt) {
      const row = sql('SELECT time, json FROM landing_windows WHERE closes_at = ?').get(closesAt);
      return row && { time: row.time, ...JSON.parse(row.json) };
    },
    landings({ windowOnly = false } = {}) {
      const q = windowOnly
        ? `SELECT l.ship_id, l.account_id, l.site, l.spot, l.plot_id, l.time, l.json FROM landings l
           LEFT JOIN ships s ON s.id = l.ship_id WHERE s.launched_at IS NULL ORDER BY l.time, l.plot_id`
        : 'SELECT ship_id, account_id, site, spot, plot_id, time, json FROM landings ORDER BY time, plot_id';
      return sql(q).all().map(({ json, ...row }) => ({ ...row, ...JSON.parse(json) }));
    },
    /** A ship as the landing plans it, with its hold, whether landed or not. */
    shipHold(shipId) {
      const ship = sql(`SELECT s.id, s.site, s.number, p.rowid AS signup, p.id AS owner_id, p.name AS owner_name
        FROM ships s JOIN players p ON p.id = s.account_id WHERE s.id = ?`).get(shipId);
      if (!ship) return null;
      const { owner_id, owner_name, ...rest } = ship;
      return { ship: { ...rest, owner: { id: owner_id, name: owner_name } },
        cargo: sql('SELECT ship_id, design_id, slot, qty FROM ship_cargo WHERE ship_id = ? AND qty > 0').all(shipId).map((row) => ({ ...row })) };
    },
    /**
     * Ships the world has landed (their plot `plot-<ship id>` is in the world) with no
     * landing record: an interrupted landing. Each is described from what the world
     * holds: the plot's site, owner and rect, the time the world landed it, and the
     * ship's things as the world wrote them at that time (their current rows if the
     * events have been folded away since).
     */
    worldLandings() {
      if (!worldParcels()) return [];
      return sql(`SELECT s.id AS ship_id, s.launched_at, w.json FROM ships s JOIN world_parcels w ON w.id = 'plot-' || s.id
        WHERE NOT EXISTS (SELECT 1 FROM landings l WHERE l.ship_id = s.id) ORDER BY s.id`).all().map(({ ship_id, launched_at, json }) => {
        const parcel = JSON.parse(json), prefix = `land-${ship_id}-`, found = new Map();
        const like = prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
        for (const { thing_id, public_json } of sql(`SELECT thing_id, public_json FROM site_events
          WHERE site = ? AND time = ? AND thing_id LIKE ? ESCAPE '\\' ORDER BY seq`).all(parcel.site, parcel.created, like)) {
          const thing = JSON.parse(public_json).things?.find(({ id }) => id === thing_id);
          if (thing && !found.has(thing_id)) found.set(thing_id, thing);
        }
        for (const { id, json: row } of sql(`SELECT id, json FROM things WHERE id LIKE ? ESCAPE '\\'`).all(like)) {
          if (!found.has(id)) found.set(id, JSON.parse(row));
        }
        const order = (id) => id === prefix + 'ship' ? -1 : Number(id.slice(prefix.length));
        const things = [...found.values()].sort((a, b) => order(a.id) - order(b.id))
          .map(({ id, design_id, state }) => ({ id, design_id, pos: state.pos, heading: state.heading }));
        return { ship_id, launched_at, site: parcel.site, owner: { id: parcel.owner.id, name: parcel.owner.name }, rect: parcel.rect,
          time: parcel.created, things };
      });
    },
    /**
     * An account's ships the world has landed (their plot is in the world) with no
     * landing record yet: an interrupted landing. [{ ship_id, site, rect, time }].
     */
    worldPlots(accountId) {
      if (!worldParcels()) return [];
      return sql(`SELECT s.id AS ship_id, w.json FROM ships s JOIN world_parcels w ON w.id = 'plot-' || s.id
        WHERE s.account_id = ? AND NOT EXISTS (SELECT 1 FROM landings l WHERE l.ship_id = s.id)`).all(accountId)
        .map(({ ship_id, json }) => {
          const { site, rect, created } = JSON.parse(json);
          return { ship_id, site, rect, time: created };
        });
    },
    /**
     * Record landed ships, inside the caller's transaction (the world's own, when it
     * offers one). A ship's own `time` wins over the window's. Every landed design
     * stays stored and in the world.
     */
    recordShips(time, landings) {
      for (const { ship_id, owner, site, spot, rect, things, kept, unreached, time: landed = time } of landings) {
        // What stayed aboard and what no machine can reach go with the ship's own record,
        // so the window's summary can be rebuilt from the records after any restart.
        const json = { rect, things, ...(kept?.length && { kept }), ...(unreached?.length && { unreached }) };
        sql(`INSERT INTO landings (ship_id, account_id, site, spot, plot_id, time, json) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (ship_id) DO NOTHING`).run(ship_id, owner.id, site, spot, `plot-${ship_id}`, landed, JSON.stringify(json));
        sql(`UPDATE ships SET status = 'landed' WHERE id = ?`).run(ship_id);
        for (const { design_id } of things) sql('INSERT OR IGNORE INTO world_designs VALUES (?)').run(design_id);
      }
    },
    /** Record a window's landing, inside the caller's transaction. */
    recordLanding(closesAt, { time, landings }, report) {
      accounts.recordShips(time, landings);
      sql('INSERT INTO landing_windows VALUES (?, ?, ?) ON CONFLICT (closes_at) DO NOTHING').run(closesAt, time, JSON.stringify(report));
    },

    /** Accounts and ships created per hour since `since`, by how they were made. */
    signupStats(since, now) {
      const hours = new Map();
      const hour = (h) => {
        if (!hours.has(h)) hours.set(h, { hour: iso(h * 3600000), accounts: {}, ships: {} });
        return hours.get(h);
      };
      for (const row of sql(`SELECT created_at / 3600000 AS h, created_via AS via, COUNT(*) AS n FROM players
        WHERE created_at >= ? GROUP BY h, via`).all(since)) hour(row.h).accounts[row.via] = row.n;
      for (const row of sql(`SELECT created_at / 3600000 AS h, created_via AS via, number, COUNT(*) AS n FROM ships
        WHERE created_at >= ? AND created_via <> 'legacy' GROUP BY h, via, number`).all(since)) {
        hour(row.h).ships[`${row.via}:${row.number}`] = row.n;
      }
      const totals = (query) => Object.fromEntries(sql(query).all().map(({ k, n }) => [k, n]));
      return {
        since: iso(since), now: iso(now),
        hours: [...hours.entries()].sort((a, b) => b[0] - a[0]).map(([, value]) => value),
        totals: {
          accounts: totals(`SELECT coalesce(created_via, 'legacy') AS k, COUNT(*) AS n FROM players
            WHERE has_ship = 1 GROUP BY k`),
          ships: totals(`SELECT created_via || ':' || number AS k, COUNT(*) AS n FROM ships GROUP BY k`),
          identities: totals('SELECT provider AS k, COUNT(*) AS n FROM identities GROUP BY k'),
          claimed_legacy: sql(`SELECT COUNT(*) AS n FROM players p WHERE p.created_via IS NULL AND p.has_ship = 1
            AND ${claimed}`).get().n,
        },
      };
    },
  };
  return accounts;

  function cooldownAnchor(accountId, salvo, lastLaunchedAt) {
    if (lastLaunchedAt != null) return lastLaunchedAt;
    // Legacy / window-landed accounts have all ships in this salvo landed without
    // last_launched_at set. Anchor cooldown to the salvo's latest landing time so
    // they transition into the next salvo instead of being permanently stranded.
    const hasInTransit = Boolean(sql(`SELECT 1 FROM ships s WHERE s.account_id = ? AND s.salvo = ?
      AND s.launched_at IS NOT NULL AND NOT ${landed('s')} LIMIT 1`).get(accountId, salvo));
    if (hasInTransit) return null;
    return sql(`SELECT MAX(l.time) AS t FROM landings l JOIN ships s ON s.id = l.ship_id
      WHERE s.account_id = ? AND s.salvo = ?`).get(accountId, salvo)?.t ?? null;
  }

  function keyView(row) {
    return { id: row.id, label: row.label, hint: row.hint, legacy: Boolean(row.legacy),
      created_at: iso(row.created_at), used_at: iso(row.used_at) };
  }
}
