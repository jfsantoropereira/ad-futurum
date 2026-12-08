import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { AGENT_KEY } from './auth.js';
import { ApiError, designFilters, designId, int, MANIFEST_MODES, refusal, requireValue, shipNumber, siteName, SITES } from './input.js';
import { PALLET, SITES as SITE_INFO, STARSHIP } from '../shared/constants.js';
import { marsTime, SOL_MS, solStart, sunAtSite } from '../shared/marstime.js';
import { newDesign, newDesignAsync, validateIncomingDesign, validateIncomingDesignAsync } from './design-input.js';
import { designCapabilities } from '../shared/design.js';
import { summaryOf } from './storage.js';
import { packLoad, PALLET_LOAD, pieceCount } from '../shared/packer.js';
import { PROVING_COURSE_VERSION } from '../shared/terrain/proving-ground.js';
import { worldMode } from './world-mode.js';
import { expectedSpots, LANDING, landingSites, MAX_KEEP_OUT_M, nearestReactor, neverFitsPlot, plotAlone, plotRoom, requirePlotRoom, wakeLanding } from './landing.js';

const owner = (row) => ({ id: row.owner_id, name: row.owner_name });
// Season 0 shipped Kestrel disassembled. This revision has no stowed geometry for it.
const FOLDED_KESTREL = 'e9c0fdc2dd6d';
const MANIFEST_CACHE_SIZE = 128;
const BAY_SLOT = -1;
const palletSlots = Array.from({ length: PALLET.count }, (_, i) => i);
const envelope = (slot) => slot === BAY_SLOT ? STARSHIP : PALLET_LOAD;
const withSlot = (value, slot) => slot === BAY_SLOT ? value : { ...value, slot };
const total = (cargo, key) => cargo.reduce((sum, item) => sum + item.qty * item[key], 0);
// An adf/1 vehicle ships only with a passing proving-ground run of its exact content on the
// current course (server/v3/proving.js). adf/0 designs and adf/1 structures, machines and
// flyers are not gated, and cargo already aboard or landed is never re-checked.
export const UNPROVED_VEHICLE = Object.freeze({
  can_ship: false,
  cannot_ship: Object.freeze({
    code: 'unproved_vehicle',
    reason: 'adf/1 vehicle requires a passing proving ground run (' + PROVING_COURSE_VERSION + '); run design_prove before manifest_add',
  }),
});
export const needsProving = (design) => design?.format === 'adf/1' && design?.kind === 'vehicle';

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
    mode, version, ship: { ...STARSHIP, id: ship.id, number: ship.number, salvo: ship.salvo ?? 1, site, pallet: PALLET },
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

const r2 = (v) => Math.round(v * 100) / 100 || 0;
const place = (slot) => slot === BAY_SLOT ? 'the bay' : `pallet ${slot}`;

/**
 * Why `added` copies of a design (`item`, loadCargo's record of it) did not go
 * into `slot` with `cargo` (the slot's rows with the copies added): a refusal
 * with `code`, the packer's `failures`, and the numbers behind it, about the
 * design being added even when the packer left out a piece already aboard.
 */
function loadRefusal(code, failures, { item, added, slot, cargo, name = () => null }) {
  const space = envelope(slot), where = place(slot), id = item.design_id;
  const detail = { design_id: id, adding: added, slot: slot === BAY_SLOT ? 'bay' : slot };
  const pieces = pieceCount(cargo) - added;
  // A piece already aboard that can never be packed (the folded Kestrel, an invalid design) blocks the slot.
  const blocker = (code === 'folding_required' || code === 'invalid_design') && !failures.some(({ design_id }) => design_id === id)
    ? failures.find(({ reason }) => reason === code) : null;
  let reason;
  if (blocker) {
    detail.unplaced_design_id = blocker.design_id;
    const what = name(blocker.design_id) ?? blocker.design_id;
    reason = `${what} (${blocker.design_id}) aboard ${code === 'folding_required' ? 'is the Season 0 Kestrel revision that has no stowed geometry' : 'fails current validation'}, ` +
      `so nothing more can be loaded in ${where}: unload it there`;
  } else if (code === 'folding_required') {
    reason = 'this Season 0 Kestrel revision was shipped disassembled and has no stowed geometry here, so it can never be loaded; ship another flyer or your own';
  } else if (code === 'invalid_design') {
    reason = 'the saved design fails current validation; design_validate with its id says why';
  } else if (code === 'piece_limit') {
    Object.assign(detail, { max_pieces: space.max_pieces, pieces_aboard: pieces });
    reason = `${where} takes at most ${space.max_pieces} pieces: ${pieces} aboard plus ${added}`;
  } else if (code === 'mass') {
    const aboard_kg = r2(total(cargo, 'mass_kg') - added * item.mass_kg);
    const adding_kg = r2(added * item.mass_kg), payload_kg = r2(space.payload_kg);
    // From the exact figures, rounded up to the hundredth: refused means over by something.
    const over_kg = Math.max(0.01, Math.ceil((total(cargo, 'mass_kg') - space.payload_kg) * 100 - 1e-6) / 100);
    Object.assign(detail, { payload_kg, aboard_kg, adding_kg, over_kg });
    reason = `${where} carries at most ${payload_kg} kg: ${aboard_kg} kg aboard plus ${adding_kg} kg is ${detail.over_kg} kg over`;
  } else {
    // footprint, height, packing_budget: does one copy fit this space when it is empty?
    const [length, height, width] = item.size ?? [];
    const fitsAlone = (limit) => packLoad([{ ...item, qty: 1 }], limit).failures.length === 0;
    const alone = fitsAlone(space), bay = slot !== BAY_SLOT && !alone && fitsAlone(STARSHIP);
    Object.assign(detail, { stowed_length_m: r2(length), stowed_height_m: r2(height), stowed_width_m: r2(width),
      space_diameter_m: space.bay_diameter_m, space_height_m: r2(space.bay_height_m), pieces_aboard: pieces, fits_alone: alone,
      ...(slot !== BAY_SLOT && { fits_bay_alone: alone || bay }) });
    const other = failures.find(({ design_id }) => design_id !== id);
    if (other && !failures.some(({ design_id }) => design_id === id)) detail.unplaced_design_id = other.design_id;
    const placed = added - (failures.find(({ design_id }) => design_id === id)?.qty ?? 0);
    if (code === 'packing_budget') {
      reason = `the search for an off-centre fit in ${where} reached its work limit before it found one` +
        (pieces > 0 || added > 1 ? '; load fewer large pieces in it' : '');
    } else if (!alone) {
      reason = `stowed it is ${r2(length)} x ${r2(width)} m and ${r2(height)} m high, which fits ${where} (${space.bay_diameter_m} m across, ${r2(space.bay_height_m)} m high) in no orientation` +
        (bay ? '; it fits the bay: set the ship to bay mode while it is empty' : '');
    } else if (detail.unplaced_design_id) {
      reason = `no space in ${where} beside what is aboard: with it, ${name(other.design_id) ?? other.design_id} no longer fits`;
    } else if (pieces === 0) {
      reason = `${where} takes ${placed} of the ${added} copies: the rest do not fit beside them`;
    } else reason = `no space left in ${where} beside the ${pieces} pieces aboard`;
  }
  const error = refusal(409, code, { field: 'design_id', reason, detail });
  error.failures = failures;
  return error;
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

const isoMs = (text) => text == null ? null : Date.parse(text);
const isoOf = (ms) => ms == null ? null : new Date(ms).toISOString();

const AT_CLOSE = 'Load 1-3 Starships with landable cargo and launch your salvo immediately via POST /api/ships/launch (or MCP ships_launch). Launched ships land on Mars after transit_seconds (default 300 s), and a fresh salvo of 3 Starships unlocks after cooldown_days.';

// The sun at a site crosses the horizon at most twice a sol; a polar site may not at all.
// Searched two sols ahead: just after a sunrise the next one is about a sol away, give
// or take the minutes the season moves it (up to about 25 at Korolev).
const SUN_STEP_MS = 10 * 60000;
export function nextSunCrossing(site, from, rising) {
  const { lat, lon } = SITE_INFO[site];
  const up = (t) => sunAtSite(lat, lon, t).elevation > 0;
  let a = from, upA = up(a);
  for (let b = from + SUN_STEP_MS; b <= from + 2 * SOL_MS; a = b, b += SUN_STEP_MS) {
    const upB = up(b);
    if (upA !== upB && upB === rising) {
      let lo = a, hi = b;
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2);
        if (up(mid) === rising) hi = mid; else lo = mid;
      }
      return hi;
    }
    upA = upB;
  }
  return null;
}

/** Each Mars site's clock now (real time, no compression: shared/marstime.js) and what sets it apart. */
export function siteClock(site, now) {
  const { name, lat, lon, radius_m } = SITE_INFO[site];
  const sun = sunAtSite(lat, lon, now);
  const sunrise = nextSunCrossing(site, now, true), sunset = nextSunCrossing(site, now, false);
  const { spots, keepOuts } = landingSites();
  return {
    name, lat_deg: lat, lon_east_deg: lon, radius_m,
    // Positions are [x, z] in metres in the site's world frame, as machine and plot positions are.
    landing_spots: spots[site]?.length ?? 0,
    public_reactors: (keepOuts[site] ?? []).map(({ pos }) => pos),
    public_reactor_keep_out_m: keepOuts[site]?.[0]?.r ?? null,
    // Rounded, kept in [0, 24) and never -0.
    local_solar_hour: (Math.round(sun.ltst * 1000) / 1000) % 24,
    day: sun.elevation > 0,
    sun_elevation_deg: Math.round(sun.elevation * 10) / 10 || 0,
    // null: the sun does not cross the horizon within the next two sols (polar day or night).
    next_sunrise_at: isoOf(sunrise), next_sunrise_at_ms: sunrise,
    next_sunset_at: isoOf(sunset), next_sunset_at_ms: sunset,
  };
}

// Why a piece stayed in the hold at landing (server/landing.js, planLanding; docs/ECONOMY.md, Landing).
const KEPT_WHY = {
  invalid_design: 'the design fails current validation',
  no_room: 'no room left for it on the 120 m plot',
  no_way_out: 'a machine with no way off the plot',
  unknown: 'not recorded',
};
// What `unreached` means to the player (server/landing.js, layoutPlot).
const UNREACHED_WHY = 'these landed, are yours and work where they stand, but no machine that came in this hold can drive ' +
  'within reach of them to charge from, discharge into or fill them; a machine from elsewhere may still reach them';
// Why a ship with cargo stayed in transit when its window landed.
const TRANSIT_WHY = {
  no_free_spot: 'no free landing spot left at its site',
  nothing_landable: 'nothing in its hold can land',
};

const shellWord = (value) => /^[\w:/.-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** The MCP address and, given a key, its command and link. */
export function mcpInfo(publicUrl, key) {
  const url = publicUrl() + '/mcp';
  return { url, key: key ?? null,
    command: key ? `claude mcp add --transport http adfuturum ${shellWord(url)} --header "Authorization: Bearer ${key}"` : null,
    // only an agent key signs in by link: an old 64-character key is given none
    link: key && AGENT_KEY.test(key) ? `${url}/${key}` : null };
}

/**
 * `landing`: whether this server lands ships at the close, as it was started
 * (ADF_LANDING=on with the world running: server/index.js). Without it, read
 * once from the environment here.
 */
export function makeGame(store, events, publicUrl, capacity = null,
  { landing: landingOn = process.env.ADF_LANDING === 'on' && worldMode() !== 'off' } = {}) {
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

  // Kept by design ID (a content hash), the least recently used dropped first.
  const recent = (map, key, make, max = 4096) => {
    if (map.has(key)) {
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    }
    const value = make();
    if (value === undefined) return undefined;
    if (map.size >= max) map.delete(map.keys().next().value);
    map.set(key, value);
    return value;
  };

  // Whether one copy of a design can ever ship: it packs into an empty bay (the
  // largest space, carrying the most: what fails it fails a pallet too) and lays out
  // on an empty plot. From the stored summary (`summaryText`, read here if not given).
  // Only that static packing and plot verdict is cached; the proof of an adf/1 vehicle is
  // looked up on every call (one indexed read), so a proving run flips can_ship at once.
  const shipChecks = new Map();
  function shipCheck(id, summaryText) {
    // A check made without the seeded Starship has no plot to test: it is given, not kept.
    let unkept = null;
    const check = recent(shipChecks, id, () => {
      const summary = summaryText ?? store.designSummary(id);
      if (!summary) throw new MissingDesignStats([id]);
      const verdict = shipVerdict(id, JSON.parse(summary));
      if (verdict.kept) return verdict.check;
      unkept = verdict.check;
      return undefined;
    }) ?? unkept;
    return provedCheck(id, check, () => storedNeedsProving(id, summaryText));
  }
  /** `check` with the proving gate applied: a design that packs and plots but needs an absent proof cannot ship. */
  function provedCheck(id, check, needs) {
    if (!check?.can_ship || !needs()) return check;
    return store.hasPassingDesignProof?.(id, PROVING_COURSE_VERSION) ? check : UNPROVED_VEHICLE;
  }
  // Whether a stored design is an adf/1 vehicle: from its summary, or for a summary stored before
  // summaries named their format, from the design's bytes. Content-addressed, so kept.
  const provingNeeds = new Map();
  function storedNeedsProving(id, summaryText) {
    return recent(provingNeeds, id, () => {
      const summary = JSON.parse(summaryText ?? store.designSummary(id) ?? 'null');
      if (summary?.format) return summary.format === 'adf/1' && summary.kind === 'vehicle';
      const json = store.designJson(id);
      if (!json || !json.includes('"format":"adf/1"')) return false;
      try { return needsProving(JSON.parse(json)); } catch { return false; }
    });
  }
  /**
   * Whether one copy of a design can ever ship, from its summary (storage.js summaryOf):
   * { check: { can_ship, cannot_ship? }, kept }. `kept` is false when there was no plot
   * to test (no seeded Starship).
   */
  function shipVerdict(id, summary) {
    const check = (() => {
      const { mass_kg, parts_count, cargo, plot: described } = summary;
      const no = (code, reason) => ({ can_ship: false, cannot_ship: { code, reason } });
      if (!cargo) return no('invalid_design', 'the design fails current validation; design_validate with its id says why');
      if (id === FOLDED_KESTREL) {
        return no('folding_required', 'this Season 0 Kestrel revision was shipped disassembled and has no stowed geometry here, so it can never be loaded');
      }
      const piece = [{ design_id: id, qty: 1, mass_kg, parts_count, ...cargo }];
      let bay = packLoad(piece, STARSHIP).failures;
      // What fails the bay for size or mass fails a pallet too. Not so the work limit: the bay spends it
      // on tall orientations that a pallet skips for free, so a pallet may still take the piece.
      if (bay[0]?.reason === 'packing_budget' && !packLoad(piece, PALLET_LOAD).failures.length) bay = [];
      if (bay.length) {
        const [length, height, width] = cargo.size, code = bay[0].reason;
        return no(code, code === 'mass'
          ? `its ${r2(mass_kg)} kg is more than a ship carries (${STARSHIP.payload_kg} kg)`
          : code === 'packing_budget' ? 'the search for an off-centre fit in an empty bay reached its work limit before it found one'
            : `stowed it is ${r2(length)} x ${r2(width)} m and ${r2(height)} m high, which fits neither the bay (${STARSHIP.bay_diameter_m} m across, ${STARSHIP.bay_height_m} m high) nor a pallet in any orientation`);
      }
      const plot = plotAlone(store, id, described ?? null);
      if (!plot) return null;
      return plot.fits ? { can_ship: true } : no('plot_full', neverFitsPlot(plot.keep_out_m, plot.how));
    })();
    return check ? { check, kept: true } : { check: { can_ship: true }, kept: false };
  }
  // A design's keep-out radius on Mars (what a plot must hold), or null for an invalid design.
  const keepOut = (summary) => summary?.plot?.ok ? r2(summary.plot.radius_m) : null;

  // What a design can do, as design_list shows it to pick by: from its stored summary,
  // or for a summary stored before it carried them, from its stats.
  const capabilities = new Map();
  function capabilitiesOf(id, summary) {
    return summary?.caps ?? recent(capabilities, id, () => {
      const json = store.designStatsJson(id);
      if (!json) throw new MissingDesignStats([id]);
      return designCapabilities(JSON.parse(json));
    });
  }

  function getDesign(id, player) {
    if (player && store.suspended(player.id)) throw new ApiError(401, 'auth_required');
    const row = store.design(designId(id), player?.id);
    if (!row) throw new ApiError(404, 'Design not found');
    return row;
  }

  function me({ player: { id, name }, token, kind, scope }) {
    store.ensureActiveSalvo?.(id);
    const account = store.account(id);
    const ships = store.ships(id);
    // A key can never be read back. A caller holding a key (agent or legacy) gets
    // its own key echoed so the old client keeps working; a session gets null.
    const mcp = mcpInfo(publicUrl, kind === 'session' ? null : token);
    if (scope === 'account') mcp.keys = store.keys(id);
    return {
      player: { id, name }, site: ships[0]?.site ?? null, ships, auth: kind,
      cooldown: store.playerCooldown?.(id) ?? null,
      account: { password: account.password, claimed: account.claimed, providers: account.providers, created_at: account.created_at },
      mcp,
    };
  }

  /**
   * What became of a ship's cargo at landing: pieces left in the hold with the
   * recorded reason, landed things no machine can reach, and for a ship that
   * stayed in transit when its window landed, why. Empty before any landing.
   */
  function landingOutcome(shipId, { record = store.shipLanding?.(shipId) ?? null, report } = {}) {
    const name = (id) => {
      const summary = store.designSummary(id);
      return summary ? JSON.parse(summary).name : null;
    };
    // The ship's own record may leave out its ship_id; the window's report is everyone's, so only rows naming this ship.
    const kept = (rows, own) => rows.filter((row) => row.ship_id === shipId || (own && row.ship_id === undefined))
      .map(({ design_id, slot, n, reason }) => ({ design_id, name: name(design_id), slot, n, reason, why: KEPT_WHY[reason] ?? reason }));
    if (record) {
      const unreached = record.unreached.map(({ n }) => ({ n, thing_id: `land-${shipId}-${n}` }));
      return { kept: kept(record.kept, true), unreached, ...(unreached.length && { unreached_count: unreached.length, unreached_why: UNREACHED_WHY }) };
    }
    if (report === undefined) report = windowReport();
    if (!report) return { kept: [], unreached: [] };
    const refused = report.refused?.find(({ ship_id }) => ship_id === shipId);
    const reason = refused ? refused.reason : report.waiting.includes(shipId) ? 'no_free_spot'
      : report.empty.includes(shipId) ? 'nothing_landable' : null;
    return { kept: kept(report.kept), unreached: [],
      ...(reason && { transit: { reason, why: TRANSIT_WHY[reason] ?? 'refused by the world' } }) };
  }
  // This window's landing report, or null before it has landed.
  const windowReport = () => store.landingWindow?.(store.windowClosesAt?.() ?? store.world().window.closes_at) ?? null;

  /**
   * Where a ship has landed, or where it would land if it arrived now.
   * `status`: 'landed'; 'expected'; 'no_free_spot'; 'nothing_landable'; 'unknown'.
   */
  function landingPlot(ship, landing, expected, id, open) {
    const at = (site, spot, rect) => {
      const centre = [(rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2];
      return { site, spot, centre, rect, side_m: rect[2] - rect[0], nearest_public_reactor: nearestReactor(site, centre) };
    };
    if (landing) return { status: 'landed', ...at(landing.site, landing.spot, landing.rect),
      ...(landing.recording && { note: 'landed; the record of its landing is still being written' }) };
    if (ship.status === 'unused') return null;
    if (!open) return null;
    if (!expected) return { status: 'unknown', site: ship.site };
    if (!expected.has(id)) return { status: 'nothing_landable', site: ship.site };
    const spot = expected.get(id);
    if (!spot) return { status: 'no_free_spot', site: ship.site };
    return { status: 'expected', ...at(ship.site, spot.spot, spot.rect),
      note: ship.status === 'in_transit'
        ? 'reserved landing spot for this in-transit ship'
        : 'expected spot if launched now; moves as other ships launch or land first' };
  }

  const landedRefusal = (number) => refusal(409, 'ship_landed', { field: 'ship',
    reason: 'the ship has landed; its hold and destination are fixed', detail: { ship: number } });

  const inTransitRefusal = (number) => refusal(409, 'ship_in_transit', { field: 'ship',
    reason: 'the ship has launched and is in transit to Mars; its hold and destination are locked', detail: { ship: number } });

  const cooldownRefusal = (cooldown) => {
    const error = refusal(409, 'launch_cooldown', {
      reason: `salvo cooldown active; next salvo available at ${cooldown.next_salvo_at}`,
      detail: { next_salvo_at: cooldown.next_salvo_at, next_salvo_at_ms: cooldown.next_salvo_at_ms, cooldown_days: cooldown.cooldown_days },
    });
    error.extra = { next_salvo_at: cooldown.next_salvo_at, next_salvo_at_ms: cooldown.next_salvo_at_ms, cooldown_days: cooldown.cooldown_days };
    return error;
  };

  function requireEditableShip(player, ship) {
    if (store.shipLanded?.(ship.id)) throw landedRefusal(ship.number);
    if (store.shipInTransit?.(ship.id)) throw inTransitRefusal(ship.number);
    const latest = store.ship(player.id, ship.number);
    if (latest?.id === ship.id && latest.status === 'unused') {
      const cooldown = store.playerCooldown?.(player.id);
      if (cooldown?.active) throw cooldownRefusal(cooldown);
      throw refusal(409, 'ship_unused', { field: 'ship',
        reason: 'this ship was left empty when its salvo launched', detail: { ship: ship.number } });
    }
  }

  function findShip(player, value) {
    store.ensureActiveSalvo?.(player.id);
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
        requireEditableShip(player, ship);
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

  function persistSavedDesign(player, entry, req) {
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
    return { id, stats, ...shipCheck(id) };
  }

  function hasLandableCargo(cargo) {
    const activeRows = cargo.filter(({ qty }) => qty > 0);
    if (!activeRows.length) return false;
    const room = plotRoom(store, activeRows);
    if (room) return room.placed > 0;
    return loadCargo(activeRows).some((item) => item.reason === undefined);
  }

  return {
    me,
    ships(player) {
      store.ensureActiveSalvo?.(player.id);
      const rows = store.ships(player.id).map((ship) => ({ ship, id: store.ship(player.id, ship.number).id }));
      // A ship whose plot the world holds but whose record is not written yet (an interrupted landing) has landed too.
      const inWorld = new Map((store.worldPlots?.(player.id) ?? []).map((plot) => [plot.ship_id, plot]));
      const fromWorld = (id) => {
        const plot = inWorld.get(id);
        if (!plot) return null;
        const centre = [(plot.rect[0] + plot.rect[2]) / 2, (plot.rect[1] + plot.rect[3]) / 2];
        const spot = (landingSites().spots[plot.site] ?? []).findIndex(([x, z]) => Math.abs(x - centre[0]) < 0.01 && Math.abs(z - centre[1]) < 0.01);
        return { site: plot.site, spot: spot < 0 ? null : spot, plot_id: `plot-${id}`, time: plot.time, rect: plot.rect, recording: true };
      };
      // Each thing read once a call: every ship's record, and the window's report.
      const records = new Map(rows.map(({ id }) => [id, store.shipLanding?.(id) ?? null]));
      const landings = new Map(rows.map(({ id }) => [id, records.get(id) ?? fromWorld(id)]));
      const report = windowReport();
      const needsExpected = rows.some(({ ship, id }) => !landings.get(id) && ship.status !== 'unused' && (!report || ship.status === 'in_transit' || ship.salvo > 1));
      const expected = needsExpected ? expectedSpots(store) : null;
      return {
        ships: rows.map(({ ship, id }) => {
          const landing = landings.get(id);
          const open = !report || ship.status === 'in_transit' || ship.salvo > 1;
          // A landed ship is on Mars at `site`, on plot `plot_id` (a parcel id in the world).
          return {
            ...ship, ship_id: id, created_at_ms: isoMs(ship.created_at), landed: Boolean(landing), landed_at: isoOf(landing?.time), landed_at_ms: landing?.time ?? null,
            plot_id: landing?.plot_id ?? null, landing_plot: landingPlot(ship, landing, expected, id, open), ...landingOutcome(id, { record: records.get(id), report }),
          };
        }),
        cooldown: store.playerCooldown?.(player.id) ?? null,
        server_now_ms: Date.now(),
      };
    },
    launchSalvo(player, now = Date.now()) {
      return withDesignStats(() => {
        if (store.suspended(player.id)) throw new ApiError(401, 'auth_required');
        const outcome = store.transaction(() => {
          store.ensureActiveSalvo?.(player.id, now);
          const current = store.ships(player.id).map((s) => store.ship(player.id, s.number)).filter(Boolean);
          const loading = current.filter((s) => s.status === 'loading' && !s.landed && !s.in_transit);
          if (!loading.length) {
            const cooldown = store.playerCooldown?.(player.id, now);
            if (cooldown?.active) throw cooldownRefusal(cooldown);
            throw new ApiError(400, 'nothing_to_launch');
          }
          const loaded = [], unused = [];
          for (const ship of loading) {
            const { cargo } = store.manifest(ship.id);
            if (hasLandableCargo(cargo)) loaded.push(ship);
            else unused.push(ship);
          }
          if (!loaded.length) throw new ApiError(400, 'nothing_to_launch');
          const { cooldown_days, transit_seconds } = store.launchConfig();
          const landsAt = now + Math.round(transit_seconds * 1000);
          const nextSalvoAt = Math.round(now + cooldown_days * 86400000);
          const salvo = loaded[0].salvo;
          store.launchSalvoShips(player.id, {
            shipIds: loaded.map((s) => s.id),
            unusedIds: unused.map((s) => s.id),
            now,
            landsAt,
            nextSalvoAt,
          });
          return { salvo, loaded, unused, landsAt, transit_seconds, cooldown: store.playerCooldown(player.id, now) };
        });
        wakeLanding(store);
        const expected = expectedSpots(store);
        const launched = outcome.loaded.map((ship) => {
          const spot = expected?.get(ship.id) ?? null;
          return {
            ship_id: ship.id,
            number: ship.number,
            salvo: outcome.salvo,
            site: ship.site,
            status: 'in_transit',
            launched_at: isoOf(now),
            launched_at_ms: now,
            lands_at: isoOf(outcome.landsAt),
            lands_at_ms: outcome.landsAt,
            spot: spot?.spot ?? null,
            target_pos: spot?.ship_pos ?? spot?.pos ?? null,
          };
        });
        events.emit(player.id, 'launch', {
          salvo: outcome.salvo,
          ships: outcome.loaded.map((s) => s.number),
          launched_at: isoOf(now),
          launched_at_ms: now,
          lands_at: isoOf(outcome.landsAt),
          lands_at_ms: outcome.landsAt,
        });
        return {
          salvo: outcome.salvo,
          launched,
          unused: outcome.unused.map((s) => s.number),
          launched_at: isoOf(now),
          launched_at_ms: now,
          lands_at: isoOf(outcome.landsAt),
          lands_at_ms: outcome.landsAt,
          transit_seconds: outcome.transit_seconds,
          cooldown: outcome.cooldown,
        };
      });
    },
    chooseSite(player, site, ship) {
      siteName(site);
      let changed = false;
      const result = store.transaction(() => {
        const current = findShip(player, ship);
        requireEditableShip(player, current);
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
    /**
     * The season's window, active in-transit salvos, live launch config, Mars
     * time at each site, and counts.
     */
    world() {
      const world = store.world();
      const now = isoMs(world.now), closesAt = world.window.closes_at, closes = isoMs(closesAt);
      const landed = store.landingWindow?.(closesAt) ?? null;
      const fixed = landed ? landed.time : store.landingTimeIfSet?.(closesAt) ?? null;
      const phase = landed ? 'landed' : now < closes ? 'open' : 'closed';
      const mars = marsTime(now), nextSol = solStart(mars.sol + 1);
      const activeTransits = store.activeTransits?.() ?? [];
      const expected = activeTransits.length ? expectedSpots(store) : null;
      const transits = activeTransits.map((row) => {
        const spot = expected?.get(row.ship_id) ?? null;
        return {
          ship_id: row.ship_id,
          number: row.number,
          salvo: row.salvo,
          owner_id: row.owner_id,
          owner: row.owner,
          site: row.site,
          launched_at: isoOf(row.launched_at),
          launched_at_ms: row.launched_at,
          lands_at: isoOf(row.lands_at),
          lands_at_ms: row.lands_at,
          spot: spot?.spot ?? null,
          target_pos: spot?.ship_pos ?? spot?.pos ?? null,
        };
      });
      const launch_config = store.launchConfig?.() ?? { transit_seconds: 300, cooldown_days: 7 };
      return {
        ...world,
        // Every time here as ISO text also comes as Unix milliseconds (`*_ms`), as market times are.
        window: { ...world.window, opens_at_ms: isoMs(world.window.opens_at), closes_at_ms: closes },
        now_ms: now,
        phase,
        transits,
        launch_config,
        landing: {
          at_close: AT_CLOSE,
          // Landing runs only where the server has it switched on and its world running; until then closed ships wait in transit.
          on: landingOn,
          // The close itself unless the server came up after it; null until fixed.
          time: isoOf(fixed), time_ms: fixed,
          done: Boolean(landed),
        },
        next_window: null,
        next_window_reason: 'not scheduled: the server knows only this window',
        sol: { number: mars.sol, length_s: Math.round(SOL_MS) / 1000, real_time: true, next_at: isoOf(nextSol), next_at_ms: nextSol },
        sites: Object.fromEntries(SITES.map((site) => [site, siteClock(site, now)])),
      };
    },
    /**
     * A draft's stats, and for a valid one whether it could ship and its keep-out, as a
     * save would say: worked out the same way, and nothing stored.
     */
    validate(design) {
      const { id, stats } = validateIncomingDesign(design);
      if (!stats.ok) return stats;
      const summary = summaryOf(design, stats);
      return { ...stats, ...provedCheck(id, shipVerdict(id, summary).check, () => needsProving(design)), keep_out_m: keepOut(summary) };
    },
    async validateAsync(design) {
      const { id, stats } = await validateIncomingDesignAsync(design);
      if (!stats.ok) return stats;
      const summary = summaryOf(design, stats);
      return { ...stats, ...provedCheck(id, shipVerdict(id, summary).check, () => needsProving(design)), keep_out_m: keepOut(summary) };
    },
    /** The same for a draft (`id`, `design` and its computed `stats`), as validate answers it. */
    canShipDraft(id, design, stats) {
      if (!stats?.ok) return null;
      return provedCheck(id, shipVerdict(id, summaryOf(design, stats)).check, () => needsProving(design));
    },
    /**
     * Whether one copy of a stored design can ship now ({ can_ship, cannot_ship? }), the proving
     * gate included; null while its stats are being recomputed.
     */
    canShip(id) {
      try { return shipCheck(id); } catch (error) {
        if (error instanceof MissingDesignStats) {
          refreshStats(id, (fn) => fn())?.catch?.(() => {});
          return null;
        }
        throw error;
      }
    },
    /** `req` is the request the save came in on: its address group shares in the site's room for new designs. */
    save(player, design, req) {
      const entry = newDesign(design);
      return persistSavedDesign(player, entry, req);
    },
    async saveAsync(player, design, req) {
      const entry = await newDesignAsync(design);
      return persistSavedDesign(player, entry, req);
    },
    get: (id, player, run, output = (value) => value) =>
      withDesignStats(() => {
        const row = record(getDesign(id, player));
        const ship = { ...shipCheck(row.id), keep_out_m: keepOut(JSON.parse(store.designSummary(row.id) ?? 'null')) ?? plotAlone(store, row.id)?.keep_out_m ?? null };
        // In stats too: design_validate with an id answers with the stats alone.
        return output({ ...row, stats: { ...row.stats, ...ship }, ...ship });
      }, run),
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
          const summary = JSON.parse(row.summary_json), { name, kind, mass_kg, cost_J, size } = summary;
          return { id: row.id, name, kind, owner: owner(row), mass_kg, cost_J, size,
            published: Boolean(row.published), updated_at: row.updated_at, ...capabilitiesOf(row.id, summary), ...shipCheck(row.id, row.summary_json) };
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
      return withDesignStats(() => {
        const manifest = rememberManifest(ship, prepareManifest(ship, store.manifest(ship.id)));
        // Only once the ship has landed, or its window has landed without it: an open manifest reads as before.
        const outcome = landingOutcome(ship.id);
        return output(ship.landed || outcome.transit ? { ...manifest, landed: ship.landed, ...outcome } : manifest);
      }, run);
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
        const name = (designId) => { const summary = store.designSummary(designId); return summary ? JSON.parse(summary).name : null; };
        const changeSlot = (slot, newQty) => {
          const cargo = replaceCargo(before.filter((row) => row.slot === slot), { design_id: id, slot }, newQty);
          if (added > 0) {
            const items = loadCargo(cargo), item = items.find((row) => row.design_id === id);
            const refuse = (code, failures) => loadRefusal(code, failures, { item, added, slot, cargo: items, name });
            if (pieceCount(cargo) > envelope(slot).max_pieces) throw refuse('piece_limit', [withSlot({ design_id: id, qty: added, reason: 'piece_limit' }, slot)]);
            if (total(items, 'mass_kg') > envelope(slot).payload_kg + 1e-9) throw refuse('mass', [withSlot({ design_id: id, qty: added, reason: 'mass' }, slot)]);
            const load = packedLoad(items, slot);
            if (!load.fits) {
              // The code is the added design's own failure when it has one: the packer may have left out a piece already aboard instead.
              const code = (load.failures.find((failure) => failure.design_id === id) ?? load.failures[0]).reason;
              throw refuse(code, load.failures);
            }
            packed.set(slot, load);
          }
          replacements.set(slot, { cargo, newQty });
        };
        if (added > 0) {
          // Own designs, published designs (the founder's included) and anything
          // already on one of this player's ships.
          if (!store.loadable(id, player.id)) throw new ApiError(404, 'Design not found');
          // A design no ship or plot can ever take is told so first, whatever else this load meets.
          const ship = shipCheck(id);
          if (!ship.can_ship) {
            const { code } = ship.cannot_ship;
            let { reason } = ship.cannot_ship, detail = { design_id: id, adding: added, can_ship: false };
            if (code === 'plot_full') {
              Object.assign(detail, { plot_side_m: LANDING.plot_side_m, keep_out_m: plotAlone(store, id)?.keep_out_m ?? null, max_keep_out_m: MAX_KEEP_OUT_M });
            } else if (code === 'mass') {
              // One copy is heavier than a ship carries: its own mass, not a sum with what is aboard.
              Object.assign(detail, { mass_kg: r2(loadCargo([{ design_id: id, slot: BAY_SLOT, qty: 1 }])[0].mass_kg), payload_kg: STARSHIP.payload_kg });
            } else if (['footprint', 'height', 'packing_budget'].includes(code)) {
              // The numbers of one copy in an empty bay: the largest space, and it is refused there.
              const alone = loadCargo([{ design_id: id, slot: BAY_SLOT, qty: 1 }]);
              const empty = loadRefusal(code, [{ design_id: id, qty: 1, reason: code }], { item: alone[0], added: 1, slot: BAY_SLOT, cargo: alone, name });
              ({ reason } = empty);
              detail = { ...empty.detail, adding: added, can_ship: false };
            }
            // An unproved vehicle can ship once proved: it is not told it never can.
            const told = code === 'unproved_vehicle' || /^it can never ship/.test(reason) ? reason : `it can never ship: ${reason}`;
            if (code === 'unproved_vehicle') Object.assign(detail, { course_version: PROVING_COURSE_VERSION, tool: 'design_prove' });
            const error = refusal(409, code, { field: 'design_id', detail, reason: told });
            error.failures = slots.map((slot) => withSlot({ design_id: id, qty: added, reason: code }, slot));
            throw error;
          }
          if (pieceCount(before) + added > STARSHIP.max_pieces) {
            const failures = slots.map((slot) => withSlot({ design_id: id, qty: added, reason: 'piece_limit' }, slot));
            const pieces = pieceCount(before);
            const error = refusal(409, 'piece_limit', { field: 'design_id', detail: { design_id: id, adding: added, max_pieces: STARSHIP.max_pieces, pieces_aboard: pieces },
              reason: `a ship takes at most ${STARSHIP.max_pieces} pieces: ${pieces} aboard plus ${added}` });
            error.failures = failures;
            throw error;
          }
          const failures = [];
          let first = null, empty = null;
          for (const candidate of slots) {
            const existing = current.find((row) => row.slot === candidate)?.qty ?? 0;
            try {
              changeSlot(candidate, existing + added);
              break;
            } catch (error) {
              if (!(error instanceof ApiError) || !error.failures) throw error;
              first ??= error;
              // An empty slot's refusal is about the piece itself, not about what another slot holds.
              if (!before.some((row) => row.slot === candidate)) empty ??= error;
              failures.push(...error.failures);
            }
          }
          if (replacements.size === 0) {
            first = empty ?? first;
            // Every slot refused: the reason of the first empty slot (else the first slot), with every slot's failures.
            const error = refusal(409, first.message, { field: first.field, reason: first.reason,
              detail: { ...first.detail, ...(slots.length > 1 && { slots_tried: slots.length }) } });
            error.failures = failures;
            throw error;
          }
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
        if (added > 0) requirePlotRoom(store, [...before.filter(({ slot }) => !replacements.has(slot)), ...[...replacements.values()].flatMap(({ cargo }) => cargo)], id, added, name);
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
