import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { AGENT_KEY } from './auth.js';
import { ApiError, designFilters, designId, int, MANIFEST_MODES, requireValue, shipNumber, siteName } from './input.js';
import { PALLET, STARSHIP } from '../shared/constants.js';
import { newDesign, validateIncomingDesign } from './design-input.js';
import { packLoad, PALLET_LOAD, pieceCount } from '../shared/packer.js';
import { plotRoom, requirePlotRoom } from './landing.js';

const owner = (row) => ({ id: row.owner_id, name: row.owner_name });
// Season 0 shipped Kestrel disassembled. This revision has no stowed geometry for it.
const FOLDED_KESTREL = 'e9c0fdc2dd6d';
const MANIFEST_CACHE_SIZE = 128;
const BAY_SLOT = -1;
const palletSlots = Array.from({ length: PALLET.count }, (_, i) => i);
const envelope = (slot) => slot === BAY_SLOT ? STARSHIP : PALLET_LOAD;
const withSlot = (value, slot) => slot === BAY_SLOT ? value : { ...value, slot };
const total = (cargo, key) => cargo.reduce((sum, item) => sum + item.qty * item[key], 0);

function packedLoad(cargo, slot, shipOverLimit) {
  const limit = shipOverLimit ? { ...envelope(slot), max_pieces: 0 } : envelope(slot);
  const { placements, failures } = packLoad(cargo, limit);
  return {
    items: cargo.map(({ design_id, name, qty, mass_kg, cost_J, size }) =>
      withSlot({ design_id, name, qty, mass_kg, cost_J, size }, slot)),
    placements: placements.map((placement) => withSlot(placement, slot)),
    failures: failures.map((failure) => withSlot(failure, slot)),
    mass_kg: total(cargo, 'mass_kg'),
    cost_J: total(cargo, 'cost_J'),
    fits: failures.length === 0,
  };
}

function manifestView(ship, { mode, version, site }, loads) {
  const failures = loads.flatMap((load) => load.failures);
  return {
    mode, version, ship: { ...STARSHIP, number: ship.number, site, pallet: PALLET },
    items: loads.flatMap((load) => load.items),
    placements: loads.flatMap((load) => load.placements),
    mass_kg: loads.reduce((sum, load) => sum + load.mass_kg, 0),
    cost_J: loads.reduce((sum, load) => sum + load.cost_J, 0),
    fits: failures.length === 0,
    unplaced: [...new Set(failures.map(({ design_id }) => design_id))],
    failures,
    ...(mode === 'pallets' && {
      slots: loads.map(({ slot, mass_kg, cost_J, fits }) => ({ slot, mass_kg, cost_J, fits })),
    }),
  };
}

function replaceCargo(cargo, item, qty) {
  const next = cargo.filter(({ design_id }) => design_id !== item.design_id);
  if (qty) next.push({ ...item, qty });
  return next.sort((a, b) => a.design_id.localeCompare(b.design_id));
}

function loadingError(design_id, qty, reason, slot) {
  return new ApiError(409, reason, [withSlot({ design_id, qty, reason }, slot)]);
}

class MissingDesignStats extends Error {
  constructor(ids) {
    super('Design stats need refreshing');
    this.ids = ids;
  }
}

function record(row) {
  if (!row.stats_json) throw new MissingDesignStats([row.id]);
  return {
    id: row.id, design: JSON.parse(row.json), stats: JSON.parse(row.stats_json),
    owner: owner(row), published: Boolean(row.published), updated_at: row.updated_at,
  };
}

const shellWord = (value) => /^[\w:/.-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** The MCP address and, given a key, its command and link. */
export function mcpInfo(publicUrl, key) {
  const url = publicUrl() + '/mcp';
  return { url, key: key ?? null,
    command: key ? `claude mcp add --transport http adfuturum ${shellWord(url)} --header "Authorization: Bearer ${key}"` : null,
    // only an agent key signs in by link: an old 64-character key is given none
    link: key && AGENT_KEY.test(key) ? `${url}/${key}` : null };
}

export function makeGame(store, events, publicUrl, capacity = null) {
  // A new server process starts cold, so deployed code always computes fresh placements.
  const manifests = new Map();
  const feeds = new Map();
  const pendingStats = new Map();
  let refreshQueue = Promise.resolve();

  function refreshStats(id, run) {
    if (pendingStats.has(id)) return pendingStats.get(id);
    if (store.designSummary(id)) return;
    const pending = refreshQueue.then(async () => {
      await yieldToEventLoop();
      run(() => store.refreshDesignStats(id));
    }).finally(() => pendingStats.delete(id));
    pendingStats.set(id, pending);
    refreshQueue = pending.catch(() => {});
    return pending;
  }

  async function withDesignStats(use, run = (fn) => fn()) {
    for (;;) {
      try {
        return run(use);
      } catch (error) {
        if (!(error instanceof MissingDesignStats)) throw error;
        // Retry against the latest rows. Any open mutation transaction has
        // rolled back, so other requests can run between design computations.
        for (const id of new Set(error.ids)) await refreshStats(id, run);
      }
    }
  }

  function getDesign(id, player) {
    if (player && store.suspended(player.id)) throw new ApiError(401, 'auth_required');
    const row = store.design(designId(id), player?.id);
    if (!row) throw new ApiError(404, 'Design not found');
    return row;
  }

  function me({ player: { id, name }, token, kind, scope }) {
    const account = store.account(id);
    const ships = store.ships(id);
    // A key can never be read back. A caller holding a key (agent or legacy) gets
    // its own key echoed so the old client keeps working; a session gets null.
    const mcp = mcpInfo(publicUrl, kind === 'session' ? null : token);
    if (scope === 'account') mcp.keys = store.keys(id);
    return {
      player: { id, name }, site: ships[0]?.site ?? null, ships, auth: kind,
      account: { password: account.password, claimed: account.claimed, providers: account.providers, created_at: account.created_at },
      mcp,
    };
  }

  function findShip(player, value) {
    const number = shipNumber(value);
    const ship = store.ship(player.id, number);
    if (!ship) throw new ApiError(404, 'no_ship');
    return ship;
  }

  function loadCargo(rows) {
    const summaries = rows.map(({ design_id }) => store.designSummary(design_id));
    const missing = rows.filter((_, i) => !summaries[i]).map(({ design_id }) => design_id);
    if (missing.length) throw new MissingDesignStats(missing);
    return rows.map((row, i) => {
      const { name, mass_kg, cost_J, parts_count, cargo } = JSON.parse(summaries[i]);
      return {
        ...row, name, mass_kg, cost_J, parts_count, size: null, ...cargo,
        reason: !cargo ? 'invalid_design' : row.design_id === FOLDED_KESTREL ? 'folding_required' : undefined,
      };
    });
  }

  function prepareManifest(ship, { mode, version, site, cargo, packed = new Map() }) {
    const previous = manifests.get(ship.id);
    const shipOverLimit = pieceCount(cargo) > STARSHIP.max_pieces;
    const next = new Map();
    const loads = (mode === 'bay' ? [BAY_SLOT] : palletSlots).map((slot) => {
      const rows = cargo.filter((row) => row.slot === slot);
      // Design IDs are content hashes. Quantities and mode select the layout.
      const key = JSON.stringify([shipOverLimit, rows.map(({ design_id, qty }) => [design_id, qty])]);
      const cached = previous?.get(slot);
      const load = packed.get(slot) ??
        (cached?.key === key ? cached.load : packedLoad(loadCargo(rows), slot, shipOverLimit));
      next.set(slot, { key, load });
      return withSlot(load, slot);
    });
    return { next, manifest: { ...manifestView(ship, { mode, version, site }, loads), plot: plotRoom(store, cargo) } };
  }

  function rememberManifest(ship, { next, manifest }) {
    manifests.delete(ship.id);
    manifests.set(ship.id, next);
    if (manifests.size > MANIFEST_CACHE_SIZE) manifests.delete(manifests.keys().next().value);
    return manifest;
  }

  function changeManifest(player, ship, change, req) {
    return withDesignStats(() => {
      if (store.suspended(player.id)) throw new ApiError(401, 'auth_required');
      let changed = false;
      const next = store.transaction(() => {
        if (!store.manifestIsOpen()) throw new ApiError(409, 'window_closed');
        // A ship that has landed has flown: its hold is the record of what it carried.
        if (store.shipLanded?.(ship.id)) throw new ApiError(409, 'ship_landed');
        const { mode, version, site, cargo } = store.manifest(ship.id);
        const result = change(mode, cargo);
        // a request that leaves the ship as it was keeps its version and sends no event
        changed = result.changed !== false;
        return prepareManifest(ship, { ...result, site, version: changed ? store.bumpManifest(ship.id) : version });
      });
      // Unloading the last copy of a deleted design frees it: that goes back to the storage day too.
      capacity?.changed(req, store.designChanges());
      const manifest = rememberManifest(ship, next);
      if (changed) events.emit(player.id, 'manifest', { ship: ship.number, version: manifest.version });
      return manifest;
    });
  }

  return {
    me,
    ships: (player) => ({ ships: store.ships(player.id) }),
    chooseSite(player, site, ship) {
      siteName(site);
      let changed = false;
      const result = store.transaction(() => {
        const current = findShip(player, ship);
        changed = current.site !== site;
        if (changed) {
          store.setShipSite(player.id, current.number, site);
          store.bumpManifest(current.id);
        }
        return store.ships(player.id).find(({ number }) => number === current.number);
      });
      if (changed) events.emit(player.id, 'manifest', { ship: result.number, version: result.version });
      return result;
    },
    world: store.world,
    validate: (design) => validateIncomingDesign(design).stats,
    /** `req` is the request the save came in on: its address group shares in the site's room for new designs. */
    save(player, design, req) {
      const entry = newDesign(design);
      capacity?.requireDisk();
      store.designChanges();
      let changes;
      try {
        store.transaction(() => {
          store.saveDesign(player.id, entry);
          changes = store.designChanges();
          capacity?.allow(req, changes);
        });
      } catch (error) {
        // Counted for the owner (/api/admin/stats, `refused`): a full account is ordinary, a full site is not.
        if (error instanceof ApiError && ['design_quota', 'storage_full'].includes(error.message)) capacity?.note(error.message);
        throw error;
      }
      capacity?.changed(req, changes);
      const { id, stats } = entry;
      events.emit(player.id, 'design', { id, name: stats.name });
      return { id, stats };
    },
    get: (id, player, run, output = (value) => value) =>
      withDesignStats(() => output(record(getDesign(id, player))), run),
    previewDesign(id, player) {
      return getDesign(id, player).json;
    },
    list(query, player, run, output = (value) => value) {
      const filters = designFilters(query, player);
      return withDesignStats(() => {
        if (player && store.suspended(player.id)) throw new ApiError(401, 'auth_required');
        const rows = store.designs(filters, player?.id);
        const missing = rows.filter((row) => !row.summary_json).map(({ id }) => id);
        if (missing.length) throw new MissingDesignStats(missing);
        return output({ designs: rows.map((row) => {
          const { name, kind, mass_kg, cost_J, size } = JSON.parse(row.summary_json);
          return { id: row.id, name, kind, owner: owner(row), mass_kg, cost_J, size,
            published: Boolean(row.published), updated_at: row.updated_at };
        }) });
      }, run);
    },
    publish(player, id, action = 'publish') {
      return withDesignStats(() => {
        if (store.suspended(player.id)) throw new ApiError(401, 'auth_required');
        return store.transaction(() => record(store.changeDesign(player.id, designId(id), action)));
      });
    },
    /** What the player's designs take of their quota, and the quota (smaller in an account's first day). */
    usage(player) {
      const { count, bytes } = store.designUsage(player.id), max = store.designQuota(player.id);
      return { quota: { designs: count, designs_max: max.count, bytes, bytes_max: max.bytes } };
    },
    remove(player, id, req) {
      store.designChanges();
      store.transaction(() => {
        store.changeDesign(player.id, designId(id), 'delete');
        store.pruneDesigns(id);
      });
      capacity?.changed(req, store.designChanges());
    },
    manifest(player, shipValue, run, output = (value) => value) {
      const ship = findShip(player, shipValue);
      return withDesignStats(() => output(rememberManifest(ship, prepareManifest(ship, store.manifest(ship.id)))), run);
    },
    setManifestMode(player, desiredMode, shipValue) {
      requireValue(MANIFEST_MODES.includes(desiredMode), 'Invalid manifest mode');
      const ship = findShip(player, shipValue);
      return changeManifest(player, ship, (mode, cargo) => {
        if (desiredMode !== mode) {
          if (cargo.length) throw new ApiError(409, 'unload_first');
          store.setManifestMode(ship.id, desiredMode);
        }
        return { mode: desiredMode, cargo, changed: desiredMode !== mode };
      });
    },
    /**
     * Sets cargo within a slot selector. `qty` is the absolute total; `add` is
     * a signed change applied to what the server holds at that moment, so two
     * clients (or a player and their agent) can never undo each other's copies.
     */
    setCargo(player, id, { qty, add }, slot = 'any', shipValue = undefined, req = undefined) {
      designId(id);
      const ship = findShip(player, shipValue);
      requireValue((qty === undefined) !== (add === undefined), 'Invalid quantity');
      if (add === undefined) int(qty, 0, Number.MAX_SAFE_INTEGER, 'quantity');
      else int(add, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 'quantity');
      if (slot !== 'any') int(slot, 0, PALLET.count - 1, 'slot');
      return changeManifest(player, ship, (mode, before) => {
        requireValue(mode === 'pallets' || slot === 'any', 'Slots require pallet mode');
        const slots = mode === 'bay' ? [BAY_SLOT] : slot === 'any' ? palletSlots : [slot];
        const current = before.filter(({ design_id, slot }) => design_id === id && slots.includes(slot));
        const oldQty = current.reduce((sum, item) => sum + item.qty, 0);
        if (add !== undefined) qty = Math.max(0, oldQty + add);
        if (qty === oldQty) return { mode, cargo: before, changed: false };

        const replacements = new Map(), packed = new Map();
        const added = qty - oldQty;
        const changeSlot = (slot, newQty) => {
          const cargo = replaceCargo(before.filter((row) => row.slot === slot), { design_id: id, slot }, newQty);
          if (added > 0) {
            if (pieceCount(cargo) > envelope(slot).max_pieces) throw loadingError(id, added, 'piece_limit', slot);
            const items = loadCargo(cargo);
            if (total(items, 'mass_kg') > envelope(slot).payload_kg + 1e-9) throw loadingError(id, added, 'mass', slot);
            const load = packedLoad(items, slot);
            if (!load.fits) throw new ApiError(409, load.failures[0].reason, load.failures);
            packed.set(slot, load);
          }
          replacements.set(slot, { cargo, newQty });
        };
        if (added > 0) {
          if (pieceCount(before) + added > STARSHIP.max_pieces) {
            const failures = slots.map((slot) => withSlot({ design_id: id, qty: added, reason: 'piece_limit' }, slot));
            throw new ApiError(409, 'piece_limit', failures);
          }
          // Own designs, published designs (the founder's included) and anything
          // already on one of this player's ships.
          if (!store.loadable(id, player.id)) throw new ApiError(404, 'Design not found');
          const failures = [];
          for (const candidate of slots) {
            const existing = current.find((row) => row.slot === candidate)?.qty ?? 0;
            try {
              changeSlot(candidate, existing + added);
              break;
            } catch (error) {
              if (!(error instanceof ApiError) || !error.failures) throw error;
              failures.push(...error.failures);
            }
          }
          if (replacements.size === 0) throw new ApiError(409, failures[0].reason, failures);
        } else {
          // Unloading is allowed even if the remaining cargo is still invalid.
          let excess = oldQty - qty;
          for (const item of current.slice().reverse()) {
            const remove = Math.min(item.qty, excess);
            changeSlot(item.slot, item.qty - remove);
            excess -= remove;
            if (!excess) break;
          }
        }

        // The plot is a third limit beside mass and volume (server/landing.js, plotRoom).
        if (added > 0) requirePlotRoom(store, [...before.filter(({ slot }) => !replacements.has(slot)), ...[...replacements.values()].flatMap(({ cargo }) => cargo)], id, added);
        const cargo = before.filter(({ slot }) => !replacements.has(slot));
        for (const [slot, replacement] of replacements) {
          store.setCargo(ship.id, id, slot, replacement.newQty);
          cargo.push(...replacement.cargo);
        }
        store.pruneDesigns(id);
        return { mode, cargo, packed };
      }, req);
    },
    // Each design once, by id, and the placements that name it: a base places
    // a few dozen designs some eight hundred times (docs/API.md, Mars sites).
    placements(site) {
      siteName(site);
      const rows = store.placements(site), designs = {};
      for (const { design_id } of rows) designs[design_id] ??= JSON.parse(store.designJson(design_id));
      return { placements: rows.map((row) => ({
        id: row.id, name: row.name, design_id: row.design_id, owner: owner(row), pos: [row.x, row.z], rot_y: row.rot_y,
      })), designs, links: store.siteLinks(site) };
    },
    /**
     * The placements route's answer, built when the sites change and not per
     * request: the JSON, its gzip and an ETag.
     */
    placementsFeed(site) {
      siteName(site);
      const revision = store.siteRevision();
      let feed = feeds.get(site);
      if (feed?.revision === revision) return feed;
      const json = Buffer.from(JSON.stringify(this.placements(site)));
      feed = { revision, json, gzip: gzipSync(json, { level: 9 }),
        etag: '"p' + createHash('sha256').update(json).digest('base64url').slice(0, 22) + '"' };
      feeds.set(site, feed);
      return feed;
    },
  };
}
