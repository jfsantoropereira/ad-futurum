// Authoritative closed-form methalox flight, refuel, and cargo manager (Orch 4).
//
// Enforces the frozen M6 propulsion/bubble boundary:
// - Flights execute closed-form in this module using `shared/sim/propulsion.js`.
// - On launch: detaches from any active MuJoCo bubble (`onBubbleDetach`), deducts
//   exact O/F=3.5 LOX/CH4 mass, and marks `inFlight: true` via `stage.v3.relocateMachine`.
// - On landing (`tickFlights`): relocates the flyer to `toSite` / `toPos` with
//   `inFlight: false`, intact cargo, and remaining propellant, then calls `onBubbleAttach`.

import { randomUUID } from 'node:crypto';
import { SITES } from '../shared/constants.js';
import { isFeedstock, isFluid, isRawOre } from '../shared/resources.js';
import {
  G_MARS,
  METHALOX,
  computeBoiloff,
  evaluatePropulsion,
  matchedMethalox,
  maxBallisticRangeKm,
  planFlightTrajectory,
  sampleFlightAt,
  tsiolkovskyDeltaV,
} from '../shared/sim/propulsion.js';
import { isAdf1 } from '../shared/v3/contract.js';
import { estimateAdf1BaseStats } from '../shared/v3/pipeline.js';
import { refusal } from './input.js';

const EPS = 1e-9;
const MAX_HISTORY = 100;

function ownerIdOf(owner) {
  if (!owner) return null;
  return typeof owner === 'string' ? owner : (owner.id ?? null);
}

function emptyCargo() {
  return { ore: {}, feedstocks: {}, fluids: {} };
}

function cloneCargo(cargo) {
  return {
    ore: { ...(cargo?.ore ?? {}) },
    feedstocks: { ...(cargo?.feedstocks ?? {}) },
    fluids: { ...(cargo?.fluids ?? {}) },
  };
}

function sumBucket(map) {
  let total = 0;
  for (const v of Object.values(map ?? {})) {
    if (Number.isFinite(v) && v > 0) total += v;
  }
  return total;
}

export function cargoMassKg(cargo) {
  if (!cargo || typeof cargo !== 'object') return 0;
  return sumBucket(cargo.ore) + sumBucket(cargo.feedstocks) + sumBucket(cargo.fluids);
}

function categoryForResource(key) {
  if (isRawOre(key)) return 'ore';
  if (isFeedstock(key)) return 'feedstocks';
  if (isFluid(key)) return 'fluids';
  return null;
}

/**
 * Normalize either structured `{ ore, feedstocks, fluids }` or a flat
 * `{ water: 200, iron_oxide: 500 }` cargo manifest into validated buckets.
 */
function normalizeCargoSpec(raw) {
  const out = emptyCargo();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw refusal(400, 'bad_input', { field: 'cargo', reason: 'cargo object required' });
  }
  const hasStructured = 'ore' in raw || 'feedstocks' in raw || 'fluids' in raw;
  const addEntry = (expectedCat, key, kg) => {
    const actualCat = categoryForResource(key);
    if (!actualCat || (expectedCat && actualCat !== expectedCat)) {
      throw refusal(400, 'bad_input', { field: `cargo.${key}`, reason: `unknown or mismatched resource "${key}"` });
    }
    if (typeof kg !== 'number' || !Number.isFinite(kg) || kg < 0) {
      throw refusal(400, 'bad_input', { field: `cargo.${key}`, reason: 'mass in kg must be a non-negative finite number' });
    }
    if (kg > EPS) {
      out[actualCat][key] = (out[actualCat][key] ?? 0) + kg;
    }
  };

  if (hasStructured) {
    for (const bucket of ['ore', 'feedstocks', 'fluids']) {
      if (raw[bucket] === undefined) continue;
      if (!raw[bucket] || typeof raw[bucket] !== 'object' || Array.isArray(raw[bucket])) {
        throw refusal(400, 'bad_input', { field: `cargo.${bucket}`, reason: 'expected object mapping resource -> kg' });
      }
      for (const [k, v] of Object.entries(raw[bucket])) addEntry(bucket, k, v);
    }
  } else {
    for (const [k, v] of Object.entries(raw)) addEntry(null, k, v);
  }
  return out;
}

function cleanZeroEntries(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (Number.isFinite(v) && v > EPS) out[k] = v;
  }
  return out;
}

function proportionInt(totalInt, taken, available) {
  if (!Number.isSafeInteger(totalInt) || totalInt <= 0 || !(available > 0) || !(taken > 0)) return 0;
  if (taken >= available - EPS) return totalInt;
  return Math.min(totalInt, Math.round(totalInt * (taken / available)));
}

function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * Create the authoritative closed-form flight & refuel manager for a Mars world `stage`.
 */
export function makeFlightManager({
  stage,
  store = null,
  onBubbleDetach = null,
  onBubbleAttach = null,
  autoBoiloff = false,
} = {}) {
  if (!stage?.v3) {
    throw new TypeError('makeFlightManager requires a world stage exposing stage.v3');
  }

  let bubbleDetachCb = typeof onBubbleDetach === 'function' ? onBubbleDetach : null;
  let bubbleAttachCb = typeof onBubbleAttach === 'function' ? onBubbleAttach : null;

  // Per-flyer authoritative runtime state keyed by thingId.
  const flyers = new Map();
  // Active in-flight trajectories keyed by flyerId.
  const activeFlights = new Map();
  // Recent completed flights (ring buffer).
  const completedFlights = [];

  const nowMsOf = (explicitNow) => (Number.isFinite(explicitNow) ? explicitNow : stage.time());

  function getSnapshotOrThrow(thingId, nowMs) {
    if (typeof thingId !== 'string' || thingId.length === 0) {
      throw refusal(400, 'bad_input', { field: 'flyer_id', reason: 'thing id required' });
    }
    try {
      return stage.v3.getMachineSnapshot(thingId, nowMs);
    } catch (err) {
      if (err?.status === 404) throw err;
      throw refusal(404, 'not_found', { field: 'flyer_id', reason: `unknown machine "${thingId}"` });
    }
  }

  function resolveDesignForThing(thing) {
    const existing = flyers.get(thing.id);
    if (existing?.design) return { design: existing.design, baseStats: existing.baseStats ?? null };

    const persistedDesign = thing.state?.v3_payload?.flight_state?.design;
    if (persistedDesign && typeof persistedDesign === 'object') {
      return { design: persistedDesign, baseStats: thing.state?.v3_payload?.flight_state?.baseStats ?? null };
    }

    if (store?.design && thing.design_id) {
      const row = store.design(thing.design_id, thing.owner?.id);
      if (row) {
        const design = parseJsonSafe(row.json);
        const stats = parseJsonSafe(row.stats_json);
        if (design) return { design, baseStats: stats };
      }
    }
    return { design: null, baseStats: null };
  }

  function computePropulsionForThing(thing) {
    const { design, baseStats } = resolveDesignForThing(thing);
    if (design) {
      const effectiveStats = baseStats ?? (isAdf1(design) ? estimateAdf1BaseStats(design) : null);
      return evaluatePropulsion(design, effectiveStats);
    }
    const persistedProp = thing.state?.v3_payload?.flight_state?.propulsion;
    if (persistedProp && typeof persistedProp === 'object') return persistedProp;
    return evaluatePropulsion({ format: 'adf/0', parts: [] }, { mass_kg: 0 });
  }

  function ensureFlyerState(snap, nowMs) {
    const id = snap.thing.id;
    let entry = flyers.get(id);
    if (!entry) {
      // H4: Read raw thing.state.v3_payload because record() view strips v3_payload from snap.state.
      const saved = (snap.thing?.state?.v3_payload ?? snap.state?.v3_payload)?.flight_state;
      entry = {
        id,
        design: saved?.design ?? null,
        baseStats: saved?.baseStats ?? null,
        tanks: {
          lox_kg: Number.isFinite(saved?.tanks?.lox_kg) ? Math.max(0, saved.tanks.lox_kg) : 0,
          ch4_kg: Number.isFinite(saved?.tanks?.ch4_kg) ? Math.max(0, saved.tanks.ch4_kg) : 0,
        },
        tanks_mJ: {
          oxygen: Number.isSafeInteger(saved?.tanks_mJ?.oxygen) ? saved.tanks_mJ.oxygen : 0,
          methane: Number.isSafeInteger(saved?.tanks_mJ?.methane) ? saved.tanks_mJ.methane : 0,
        },
        cargo: cloneCargo(saved?.cargo),
        cargo_mJ: { ...(saved?.cargo_mJ ?? {}) },
        last_boiloff_ms: Number.isFinite(saved?.last_boiloff_ms) ? saved.last_boiloff_ms : nowMs,
      };
      flyers.set(id, entry);
      if (saved?.active_flight && !activeFlights.has(id)) {
        activeFlights.set(id, saved.active_flight);
      }
    }
    return entry;
  }

  function buildPayload(snap, entry, activeFlight = null) {
    const rawPrev = snap.thing?.state?.v3_payload ?? snap.state?.v3_payload;
    const prev = rawPrev && typeof rawPrev === 'object' ? rawPrev : {};
    return {
      ...prev,
      flight_state: {
        tanks: { lox_kg: entry.tanks.lox_kg, ch4_kg: entry.tanks.ch4_kg },
        tanks_mJ: { oxygen: entry.tanks_mJ.oxygen, methane: entry.tanks_mJ.methane },
        cargo: cloneCargo(entry.cargo),
        cargo_mJ: { ...entry.cargo_mJ },
        last_boiloff_ms: entry.last_boiloff_ms,
        active_flight_id: activeFlight ? activeFlight.flight_id : null,
        active_flight: activeFlight ? { ...activeFlight } : null,
      },
    };
  }

  function persistFlyer(snap, entry, { toSite, pos, heading, inFlight, activeFlight } = {}) {
    return stage.v3.relocateMachine({
      thingId: snap.thing.id,
      toSite: toSite ?? snap.siteId,
      pos: pos ?? snap.state.pos,
      heading: heading ?? snap.state.heading,
      inFlight: inFlight !== undefined ? inFlight : Boolean(activeFlight),
      payload: buildPayload(snap, entry, activeFlight ?? null),
    });
  }

  function requireOwner(owner, thing, field = 'flyer_id') {
    const callerId = ownerIdOf(owner);
    if (!callerId) throw refusal(401, 'auth_required');
    if (thing.owner?.id !== callerId) {
      throw refusal(403, 'not_owner', { field, reason: `machine "${thing.id}" belongs to another player` });
    }
    return callerId;
  }

  function computeLiveMetrics(entry, prop) {
    const cargo_kg = cargoMassKg(entry.cargo);
    const lox_kg = entry.tanks.lox_kg;
    const ch4_kg = entry.tanks.ch4_kg;
    const matched = matchedMethalox(lox_kg, ch4_kg);
    const wet_mass_kg = prop.dry_mass_kg + cargo_kg + lox_kg + ch4_kg;
    const burnout_mass_kg = wet_mass_kg - matched.usable_propellant_kg;
    const takeoff_twr = wet_mass_kg > 0 ? prop.thrust_n / (wet_mass_kg * G_MARS) : 0;
    const delta_v_mps = tsiolkovskyDeltaV(wet_mass_kg, burnout_mass_kg, prop.isp_s);
    const max_range_km = takeoff_twr >= METHALOX.min_takeoff_twr && prop.landing_leg_count > 0
      ? maxBallisticRangeKm(delta_v_mps, takeoff_twr)
      : 0;
    return {
      cargo_mass_kg: cargo_kg,
      wet_mass_kg,
      burnout_mass_kg,
      takeoff_twr,
      delta_v_mps,
      max_range_km,
      usable_lox_kg: matched.usable_lox_kg,
      usable_ch4_kg: matched.usable_ch4_kg,
      usable_propellant_kg: matched.usable_propellant_kg,
    };
  }

  function applyBoiloffToEntry(entry, prop, nowMs, ambientTempK = METHALOX.ambient_ref_k) {
    const dtS = Math.max(0, (nowMs - (entry.last_boiloff_ms ?? nowMs)) / 1000);
    if (dtS <= 0 || (entry.tanks.lox_kg <= 0 && entry.tanks.ch4_kg <= 0)) {
      entry.last_boiloff_ms = nowMs;
      return { lox_lost_kg: 0, ch4_lost_kg: 0 };
    }
    const res = computeBoiloff({
      loxKg: entry.tanks.lox_kg,
      ch4Kg: entry.tanks.ch4_kg,
      dtS,
      ambientTempK,
      insulated: prop.insulated,
    });
    if (res.lox_lost_kg > 0 && entry.tanks.lox_kg > 0) {
      entry.tanks_mJ.oxygen -= proportionInt(entry.tanks_mJ.oxygen, res.lox_lost_kg, entry.tanks.lox_kg);
      entry.tanks.lox_kg = res.remaining_lox_kg <= EPS ? 0 : res.remaining_lox_kg;
    }
    if (res.ch4_lost_kg > 0 && entry.tanks.ch4_kg > 0) {
      entry.tanks_mJ.methane -= proportionInt(entry.tanks_mJ.methane, res.ch4_lost_kg, entry.tanks.ch4_kg);
      entry.tanks.ch4_kg = res.remaining_ch4_kg <= EPS ? 0 : res.remaining_ch4_kg;
    }
    entry.last_boiloff_ms = nowMs;
    return res;
  }

  function formatActiveFlight(flight, nowMs) {
    const elapsed_s = Math.max(0, Math.min(flight.flight_time_s, (nowMs - flight.launched_at) / 1000));
    const remaining_s = Math.max(0, flight.flight_time_s - elapsed_s);
    const sample = sampleFlightAt(flight, elapsed_s);
    return {
      flight_id: flight.flight_id,
      flyer_id: flight.flyer_id,
      owner_id: flight.owner_id,
      status: flight.status,
      from_site: flight.from_site,
      from_pos: [...flight.from_pos],
      to_site: flight.to_site,
      to_pos: [...flight.to_pos],
      distance_m: flight.distance_m,
      distance_km: flight.distance_km,
      delta_v_mps: flight.delta_v_mps,
      burn_lox_kg: flight.burn_lox_kg,
      burn_ch4_kg: flight.burn_ch4_kg,
      remaining_lox_kg: flight.remaining_lox_kg,
      remaining_ch4_kg: flight.remaining_ch4_kg,
      cargo_mass_kg: flight.cargo_mass_kg,
      takeoff_mass_kg: flight.takeoff_mass_kg,
      landing_mass_kg: flight.landing_mass_kg,
      takeoff_twr: flight.takeoff_twr,
      landing_twr: flight.landing_twr,
      apex_altitude_km: flight.apex_altitude_km,
      flight_time_s: flight.flight_time_s,
      launched_at: flight.launched_at,
      arrives_at: flight.arrives_at,
      elapsed_s,
      remaining_s,
      progress: sample.frac,
      pos: sample.pos,
      vel: sample.vel,
      altitude_m: sample.altitude_m,
      phase: sample.phase,
      plume_throttle: sample.plume_throttle,
      mass_kg: sample.mass_kg,
      heading_deg: flight.heading_deg,
      samples: flight.samples,
    };
  }

  // ---------- public manager API ----------

  /** Explicitly bind an `adf/1` (or `adf/0`) design to a flyer thing in the world. */
  function registerFlyer(flyerId, design, { baseStats = null, nowMs } = {}) {
    const t = nowMsOf(nowMs);
    const snap = getSnapshotOrThrow(flyerId, t);
    const entry = ensureFlyerState(snap, t);
    entry.design = design;
    entry.baseStats = baseStats;
    return computePropulsionForThing(snap.thing);
  }

  function setBubbleCallbacks({ onBubbleDetach: detach, onBubbleAttach: attach } = {}) {
    if (detach !== undefined) bubbleDetachCb = typeof detach === 'function' ? detach : null;
    if (attach !== undefined) bubbleAttachCb = typeof attach === 'function' ? attach : null;
  }

  function getFlyerSpec(flyerId, nowMs) {
    const snap = getSnapshotOrThrow(flyerId, nowMsOf(nowMs));
    return computePropulsionForThing(snap.thing);
  }

  function getFlyerSummary(flyerId, nowMs) {
    const t = nowMsOf(nowMs);
    const snap = getSnapshotOrThrow(flyerId, t);
    const entry = ensureFlyerState(snap, t);
    const prop = computePropulsionForThing(snap.thing);
    const live = computeLiveMetrics(entry, prop);
    const active = activeFlights.get(flyerId);
    return {
      flyer_id: flyerId,
      name: snap.thing.name,
      owner_id: snap.thing.owner?.id ?? null,
      site: snap.siteId,
      pos: snap.state.pos,
      heading: snap.state.heading ?? 0,
      in_flight: Boolean(active || snap.thing.inFlight),
      propulsion: prop,
      tanks: {
        lox_kg: entry.tanks.lox_kg,
        ch4_kg: entry.tanks.ch4_kg,
        lox_capacity_kg: prop.lox_capacity_kg,
        ch4_capacity_kg: prop.ch4_capacity_kg,
        usable_lox_kg: live.usable_lox_kg,
        usable_ch4_kg: live.usable_ch4_kg,
        usable_propellant_kg: live.usable_propellant_kg,
      },
      tanks_mJ: { ...entry.tanks_mJ },
      cargo: cloneCargo(entry.cargo),
      cargo_mass_kg: live.cargo_mass_kg,
      cargo_capacity_kg: prop.cargo_capacity_kg,
      current_wet_mass_kg: live.wet_mass_kg,
      current_takeoff_twr: live.takeoff_twr,
      current_delta_v_mps: live.delta_v_mps,
      current_max_range_km: live.max_range_km,
      active_flight: active ? formatActiveFlight(active, t) : null,
    };
  }

  /**
   * Transfer real liquid oxygen (O2) and/or liquid methane (CH4) from an owned
   * refinery, tank, another flyer, or explicit `fuelStock` onto `flyerId`.
   * Strictly conserves mass (never creates propellant out of thin air).
   */
  function refuel({
    owner,
    flyerId,
    sourceId = null,
    fuelStock = null,
    lox_kg = 0,
    ch4_kg = 0,
    nowMs,
  }) {
    const t = nowMsOf(nowMs);
    const flyerSnap = getSnapshotOrThrow(flyerId, t);
    requireOwner(owner, flyerSnap.thing, 'flyer_id');

    if (activeFlights.has(flyerId) || flyerSnap.thing.inFlight) {
      throw refusal(409, 'in_flight', { field: 'flyer_id', reason: 'cannot refuel while in flight' });
    }
    if (!Number.isFinite(lox_kg) || lox_kg < 0) {
      throw refusal(400, 'bad_input', { field: 'lox_kg', reason: 'must be a non-negative finite number' });
    }
    if (!Number.isFinite(ch4_kg) || ch4_kg < 0) {
      throw refusal(400, 'bad_input', { field: 'ch4_kg', reason: 'must be a non-negative finite number' });
    }
    if (lox_kg <= EPS && ch4_kg <= EPS) {
      throw refusal(400, 'bad_input', { field: 'lox_kg', reason: 'request positive lox_kg and/or ch4_kg' });
    }
    if (!sourceId && !fuelStock) {
      throw refusal(400, 'missing_fuel_source', {
        field: 'source_id',
        reason: 'propellant must come from an owned refinery/tank source_id or explicit fuelStock',
      });
    }

    const entry = ensureFlyerState(flyerSnap, t);
    const prop = computePropulsionForThing(flyerSnap.thing);

    if (lox_kg > EPS && entry.tanks.lox_kg + lox_kg > prop.lox_capacity_kg + EPS) {
      throw refusal(409, 'tank_capacity_exceeded', {
        field: 'lox_kg',
        reason: 'LOX transfer exceeds flyer tank capacity',
        detail: { current_lox_kg: entry.tanks.lox_kg, requested_lox_kg: lox_kg, lox_capacity_kg: prop.lox_capacity_kg },
      });
    }
    if (ch4_kg > EPS && entry.tanks.ch4_kg + ch4_kg > prop.ch4_capacity_kg + EPS) {
      throw refusal(409, 'tank_capacity_exceeded', {
        field: 'ch4_kg',
        reason: 'CH4 transfer exceeds flyer tank capacity',
        detail: { current_ch4_kg: entry.tanks.ch4_kg, requested_ch4_kg: ch4_kg, ch4_capacity_kg: prop.ch4_capacity_kg },
      });
    }

    let movedLox_mJ = 0;
    let movedCh4_mJ = 0;
    let sourcePatch = null;

    if (sourceId) {
      if (sourceId === flyerId) {
        throw refusal(400, 'bad_input', { field: 'source_id', reason: 'cannot refuel flyer from itself' });
      }
      const sourceSnap = getSnapshotOrThrow(sourceId, t);
      requireOwner(owner, sourceSnap.thing, 'source_id');
      if (sourceSnap.siteId !== flyerSnap.siteId) {
        throw refusal(409, 'wrong_site', {
          field: 'source_id',
          reason: `source is at ${sourceSnap.siteId}, flyer is at ${flyerSnap.siteId}`,
        });
      }
      if (activeFlights.has(sourceId) || sourceSnap.thing.inFlight) {
        throw refusal(409, 'source_in_flight', { field: 'source_id', reason: 'source flyer is in flight' });
      }
      if (sourceSnap.thing.refining) {
        throw refusal(409, 'source_busy', { field: 'source_id', reason: 'refinery is actively running a batch' });
      }

      // Check whether source is another tracked flyer with tanks, or a refinery/tank structure with `state.stock`.
      const sourceFlyer = flyers.get(sourceId);
      const sourceHasFlyerTanks = Boolean(sourceFlyer && (sourceFlyer.tanks.lox_kg > EPS || sourceFlyer.tanks.ch4_kg > EPS));
      if (sourceHasFlyerTanks) {
        const availLox = sourceFlyer.tanks.lox_kg;
        const availCh4 = sourceFlyer.tanks.ch4_kg;
        if (lox_kg > availLox + EPS || ch4_kg > availCh4 + EPS) {
          throw refusal(409, 'insufficient_propellant', {
            field: 'source_id',
            reason: 'source flyer lacks requested propellant',
            detail: { available_lox_kg: availLox, available_ch4_kg: availCh4, requested_lox_kg: lox_kg, requested_ch4_kg: ch4_kg },
          });
        }
        movedLox_mJ = proportionInt(sourceFlyer.tanks_mJ.oxygen, lox_kg, availLox);
        movedCh4_mJ = proportionInt(sourceFlyer.tanks_mJ.methane, ch4_kg, availCh4);
        sourceFlyer.tanks.lox_kg = Math.max(0, availLox - lox_kg);
        sourceFlyer.tanks.ch4_kg = Math.max(0, availCh4 - ch4_kg);
        sourceFlyer.tanks_mJ.oxygen -= movedLox_mJ;
        sourceFlyer.tanks_mJ.methane -= movedCh4_mJ;
        persistFlyer(sourceSnap, sourceFlyer, { inFlight: false });
      } else {
        const stock = { ...(sourceSnap.state.stock ?? {}) };
        const availLox = Number.isFinite(stock.oxygen) ? stock.oxygen : 0;
        const availCh4 = Number.isFinite(stock.methane) ? stock.methane : 0;
        if (lox_kg > availLox + EPS || ch4_kg > availCh4 + EPS) {
          throw refusal(409, 'insufficient_propellant', {
            field: 'source_id',
            reason: 'source refinery/tank lacks requested O2/CH4 stock',
            detail: { available_lox_kg: availLox, available_ch4_kg: availCh4, requested_lox_kg: lox_kg, requested_ch4_kg: ch4_kg },
          });
        }
        const stock_mJ = { ...(sourceSnap.thing.stock_mJ ?? {}) };
        if (lox_kg > EPS) {
          movedLox_mJ = proportionInt(stock_mJ.oxygen ?? 0, lox_kg, availLox);
          const rem = availLox - lox_kg;
          if (rem > EPS) stock.oxygen = rem;
          else delete stock.oxygen;
          if (stock_mJ.oxygen !== undefined) {
            const remMj = stock_mJ.oxygen - movedLox_mJ;
            if (remMj > 0) stock_mJ.oxygen = remMj;
            else delete stock_mJ.oxygen;
          }
        }
        if (ch4_kg > EPS) {
          movedCh4_mJ = proportionInt(stock_mJ.methane ?? 0, ch4_kg, availCh4);
          const rem = availCh4 - ch4_kg;
          if (rem > EPS) stock.methane = rem;
          else delete stock.methane;
          if (stock_mJ.methane !== undefined) {
            const remMj = stock_mJ.methane - movedCh4_mJ;
            if (remMj > 0) stock_mJ.methane = remMj;
            else delete stock_mJ.methane;
          }
        }
        // Defer source patch until both source and flyer commit atomically in ONE transaction (M9).
        sourcePatch = {
          stock: cleanZeroEntries(stock),
          stock_mJ,
        };
      }
    } else if (fuelStock) {
      if (typeof fuelStock !== 'object' || Array.isArray(fuelStock)) {
        throw refusal(400, 'bad_input', { field: 'fuelStock', reason: 'expected fuel stock object' });
      }
      const loxKey = 'oxygen' in fuelStock ? 'oxygen' : 'lox_kg';
      const ch4Key = 'methane' in fuelStock ? 'methane' : 'ch4_kg';
      const availLox = Number.isFinite(fuelStock[loxKey]) ? fuelStock[loxKey] : 0;
      const availCh4 = Number.isFinite(fuelStock[ch4Key]) ? fuelStock[ch4Key] : 0;
      if (lox_kg > availLox + EPS || ch4_kg > availCh4 + EPS) {
        throw refusal(409, 'insufficient_propellant', {
          field: 'fuelStock',
          reason: 'explicit fuel stock lacks requested O2/CH4',
          detail: { available_lox_kg: availLox, available_ch4_kg: availCh4, requested_lox_kg: lox_kg, requested_ch4_kg: ch4_kg },
        });
      }
      if (lox_kg > EPS) fuelStock[loxKey] = Math.max(0, availLox - lox_kg);
      if (ch4_kg > EPS) fuelStock[ch4Key] = Math.max(0, availCh4 - ch4_kg);
    }

    entry.tanks.lox_kg += lox_kg;
    entry.tanks.ch4_kg += ch4_kg;
    entry.tanks_mJ.oxygen += movedLox_mJ;
    entry.tanks_mJ.methane += movedCh4_mJ;
    entry.last_boiloff_ms = t;

    const flyerPayload = buildPayload(flyerSnap, entry, null);
    if (sourcePatch && typeof stage.v3.transferStock === 'function') {
      stage.v3.transferStock({
        fromId: sourceId,
        toId: flyerId,
        fromPatch: sourcePatch,
        toPatch: { v3_payload: flyerPayload },
      });
    } else {
      persistFlyer(flyerSnap, entry, { inFlight: false });
    }
    const live = computeLiveMetrics(entry, prop);

    return {
      flyer_id: flyerId,
      source_id: sourceId ?? null,
      transferred: { lox_kg, ch4_kg },
      tanks: {
        lox_kg: entry.tanks.lox_kg,
        ch4_kg: entry.tanks.ch4_kg,
        lox_capacity_kg: prop.lox_capacity_kg,
        ch4_capacity_kg: prop.ch4_capacity_kg,
        usable_lox_kg: live.usable_lox_kg,
        usable_ch4_kg: live.usable_ch4_kg,
        usable_propellant_kg: live.usable_propellant_kg,
      },
      current_wet_mass_kg: live.wet_mass_kg,
      current_takeoff_twr: live.takeoff_twr,
      current_delta_v_mps: live.delta_v_mps,
      current_max_range_km: live.max_range_km,
    };
  }

  /**
   * Load cargo (`ore`, `feedstocks`, `fluids`) onto a grounded flyer from an owned
   * source thing (`sourceId`) or explicit `sourceStock`, strictly conserving mass
   * within `cargo_capacity_kg`.
   */
  function loadCargo({
    owner,
    flyerId,
    sourceId = null,
    sourceStock = null,
    cargo,
    nowMs,
  }) {
    const t = nowMsOf(nowMs);
    const flyerSnap = getSnapshotOrThrow(flyerId, t);
    requireOwner(owner, flyerSnap.thing, 'flyer_id');
    if (activeFlights.has(flyerId) || flyerSnap.thing.inFlight) {
      throw refusal(409, 'in_flight', { field: 'flyer_id', reason: 'cannot load cargo while in flight' });
    }
    if (!sourceId && !sourceStock) {
      throw refusal(400, 'missing_cargo_source', {
        field: 'source_id',
        reason: 'cargo must be transferred from an owned source_id or explicit sourceStock',
      });
    }

    const req = normalizeCargoSpec(cargo);
    const addMass = cargoMassKg(req);
    if (addMass <= EPS) {
      throw refusal(400, 'bad_input', { field: 'cargo', reason: 'must specify positive cargo mass' });
    }

    const entry = ensureFlyerState(flyerSnap, t);
    const prop = computePropulsionForThing(flyerSnap.thing);
    const currentMass = cargoMassKg(entry.cargo);
    if (currentMass + addMass > prop.cargo_capacity_kg + EPS) {
      throw refusal(409, 'cargo_capacity_exceeded', {
        field: 'cargo',
        reason: 'cargo exceeds flyer cargo_capacity_kg',
        detail: {
          current_cargo_kg: currentMass,
          requested_cargo_kg: addMass,
          cargo_capacity_kg: prop.cargo_capacity_kg,
        },
      });
    }

    const items = [];
    for (const bucket of ['ore', 'feedstocks', 'fluids']) {
      for (const [k, kg] of Object.entries(req[bucket])) items.push([bucket, k, kg]);
    }

    let loadSourcePatch = null;
    if (sourceId) {
      const sourceSnap = getSnapshotOrThrow(sourceId, t);
      requireOwner(owner, sourceSnap.thing, 'source_id');
      if (sourceSnap.siteId !== flyerSnap.siteId) {
        throw refusal(409, 'wrong_site', {
          field: 'source_id',
          reason: `source is at ${sourceSnap.siteId}, flyer is at ${flyerSnap.siteId}`,
        });
      }
      if (sourceSnap.thing.refining) {
        throw refusal(409, 'source_busy', { field: 'source_id', reason: 'source refinery is busy' });
      }
      const nextOre = { ...(sourceSnap.state.ore ?? {}) };
      const nextStock = { ...(sourceSnap.state.stock ?? {}) };
      const nextStock_mJ = { ...(sourceSnap.thing.stock_mJ ?? {}) };
      const planDeduct = [];

      for (const [bucket, k, kg] of items) {
        const inOre = bucket === 'ore' && Number.isFinite(nextOre[k]) ? nextOre[k] : 0;
        const inStock = Number.isFinite(nextStock[k]) ? nextStock[k] : 0;
        if (inOre + inStock + EPS < kg) {
          throw refusal(409, 'insufficient_cargo', {
            field: `cargo.${k}`,
            reason: `source lacks ${kg} kg of ${k}`,
            detail: { resource: k, available_kg: inOre + inStock, requested_kg: kg },
          });
        }
        planDeduct.push({ bucket, k, kg, fromOre: Math.min(inOre, kg), fromStock: Math.max(0, kg - inOre), availTotal: inOre + inStock });
      }

      for (const d of planDeduct) {
        if (d.fromOre > EPS) {
          const rem = (nextOre[d.k] ?? 0) - d.fromOre;
          if (rem > EPS) nextOre[d.k] = rem;
          else delete nextOre[d.k];
        }
        if (d.fromStock > EPS) {
          const rem = (nextStock[d.k] ?? 0) - d.fromStock;
          if (rem > EPS) nextStock[d.k] = rem;
          else delete nextStock[d.k];
        }
        const movedMj = proportionInt(nextStock_mJ[d.k] ?? 0, d.kg, d.availTotal);
        if (movedMj > 0) {
          const remMj = (nextStock_mJ[d.k] ?? 0) - movedMj;
          if (remMj > 0) nextStock_mJ[d.k] = remMj;
          else delete nextStock_mJ[d.k];
          entry.cargo_mJ[d.k] = (entry.cargo_mJ[d.k] ?? 0) + movedMj;
        }
      }

      loadSourcePatch = {
        ore: cleanZeroEntries(nextOre),
        stock: cleanZeroEntries(nextStock),
        stock_mJ: nextStock_mJ,
      };
    } else if (sourceStock) {
      if (typeof sourceStock !== 'object' || Array.isArray(sourceStock)) {
        throw refusal(400, 'bad_input', { field: 'sourceStock', reason: 'expected source stock object' });
      }
      const structured = 'ore' in sourceStock || 'feedstocks' in sourceStock || 'fluids' in sourceStock;
      for (const [bucket, k, kg] of items) {
        const container = structured ? (sourceStock[bucket] ?? {}) : sourceStock;
        const avail = Number.isFinite(container[k]) ? container[k] : 0;
        if (avail + EPS < kg) {
          throw refusal(409, 'insufficient_cargo', {
            field: `cargo.${k}`,
            reason: `sourceStock lacks ${kg} kg of ${k}`,
            detail: { resource: k, available_kg: avail, requested_kg: kg },
          });
        }
      }
      for (const [bucket, k, kg] of items) {
        const container = structured ? sourceStock[bucket] : sourceStock;
        const rem = container[k] - kg;
        if (rem > EPS) container[k] = rem;
        else delete container[k];
      }
    }

    for (const [bucket, k, kg] of items) {
      entry.cargo[bucket][k] = (entry.cargo[bucket][k] ?? 0) + kg;
    }

    const flyerPayload = buildPayload(flyerSnap, entry, null);
    if (loadSourcePatch && typeof stage.v3.transferStock === 'function') {
      stage.v3.transferStock({
        fromId: sourceId,
        toId: flyerId,
        fromPatch: loadSourcePatch,
        toPatch: { v3_payload: flyerPayload },
      });
    } else {
      persistFlyer(flyerSnap, entry, { inFlight: false });
    }
    const live = computeLiveMetrics(entry, prop);

    return {
      flyer_id: flyerId,
      loaded: req,
      cargo: cloneCargo(entry.cargo),
      cargo_mass_kg: live.cargo_mass_kg,
      cargo_capacity_kg: prop.cargo_capacity_kg,
      current_wet_mass_kg: live.wet_mass_kg,
      current_takeoff_twr: live.takeoff_twr,
      current_delta_v_mps: live.delta_v_mps,
    };
  }

  /**
   * Unload cargo from a grounded flyer into an owned `targetId`, explicit
   * `targetStock`, or returned unloaded manifest, strictly conserving mass.
   */
  function unloadCargo({
    owner,
    flyerId,
    targetId = null,
    targetStock = null,
    cargo = null,
    nowMs,
  }) {
    const t = nowMsOf(nowMs);
    const flyerSnap = getSnapshotOrThrow(flyerId, t);
    requireOwner(owner, flyerSnap.thing, 'flyer_id');
    if (activeFlights.has(flyerId) || flyerSnap.thing.inFlight) {
      throw refusal(409, 'in_flight', { field: 'flyer_id', reason: 'cannot unload cargo while in flight' });
    }

    const entry = ensureFlyerState(flyerSnap, t);
    const prop = computePropulsionForThing(flyerSnap.thing);
    const req = cargo ? normalizeCargoSpec(cargo) : cloneCargo(entry.cargo);
    const moveMass = cargoMassKg(req);
    if (moveMass <= EPS) {
      throw refusal(400, 'bad_input', { field: 'cargo', reason: 'no cargo to unload' });
    }

    const items = [];
    for (const bucket of ['ore', 'feedstocks', 'fluids']) {
      for (const [k, kg] of Object.entries(req[bucket])) {
        const avail = entry.cargo[bucket][k] ?? 0;
        if (avail + EPS < kg) {
          throw refusal(409, 'insufficient_cargo', {
            field: `cargo.${k}`,
            reason: `flyer only holds ${avail} kg of ${k}`,
            detail: { resource: k, available_kg: avail, requested_kg: kg },
          });
        }
        items.push([bucket, k, kg, avail]);
      }
    }

    if (!targetId && !(targetStock && typeof targetStock === 'object' && !Array.isArray(targetStock))) {
      throw refusal(400, 'bad_input', {
        field: 'target_id',
        reason: 'unload requires target_id or targetStock so cargo is strictly conserved',
      });
    }

    let targetSnap = null;
    if (targetId) {
      targetSnap = getSnapshotOrThrow(targetId, t);
      requireOwner(owner, targetSnap.thing, 'target_id');
      if (targetSnap.siteId !== flyerSnap.siteId) {
        throw refusal(409, 'wrong_site', {
          field: 'target_id',
          reason: `target is at ${targetSnap.siteId}, flyer is at ${flyerSnap.siteId}`,
        });
      }
      if (targetSnap.thing.refining) {
        throw refusal(409, 'target_busy', { field: 'target_id', reason: 'target refinery is busy' });
      }
    }

    const movedMjByKey = {};
    for (const [bucket, k, kg, avail] of items) {
      const rem = avail - kg;
      if (rem > EPS) entry.cargo[bucket][k] = rem;
      else delete entry.cargo[bucket][k];
      const movedMj = proportionInt(entry.cargo_mJ[k] ?? 0, kg, avail);
      if (movedMj > 0) {
        const remMj = (entry.cargo_mJ[k] ?? 0) - movedMj;
        if (remMj > 0) entry.cargo_mJ[k] = remMj;
        else delete entry.cargo_mJ[k];
        movedMjByKey[k] = movedMj;
      }
    }

    const flyerPayload = buildPayload(flyerSnap, entry, null);
    if (targetSnap) {
      const nextOre = { ...(targetSnap.state.ore ?? {}) };
      const nextStock = { ...(targetSnap.state.stock ?? {}) };
      const nextStock_mJ = { ...(targetSnap.thing.stock_mJ ?? {}) };
      for (const [bucket, k, kg] of items) {
        if (bucket === 'ore' && !(k in nextStock)) {
          nextOre[k] = (nextOre[k] ?? 0) + kg;
        } else {
          nextStock[k] = (nextStock[k] ?? 0) + kg;
        }
        if (movedMjByKey[k]) nextStock_mJ[k] = (nextStock_mJ[k] ?? 0) + movedMjByKey[k];
      }
      const targetPatch = {
        ore: cleanZeroEntries(nextOre),
        stock: cleanZeroEntries(nextStock),
        stock_mJ: nextStock_mJ,
      };
      if (typeof stage.v3.transferStock === 'function') {
        stage.v3.transferStock({
          fromId: flyerId,
          toId: targetId,
          fromPatch: { v3_payload: flyerPayload },
          toPatch: targetPatch,
        });
      } else {
        persistFlyer(flyerSnap, entry, { inFlight: false });
      }
    } else if (targetStock && typeof targetStock === 'object' && !Array.isArray(targetStock)) {
      const structured = 'ore' in targetStock || 'feedstocks' in targetStock || 'fluids' in targetStock;
      for (const [bucket, k, kg] of items) {
        if (structured) {
          targetStock[bucket] ??= {};
          targetStock[bucket][k] = (targetStock[bucket][k] ?? 0) + kg;
        } else {
          targetStock[k] = (targetStock[k] ?? 0) + kg;
        }
      }
      persistFlyer(flyerSnap, entry, { inFlight: false });
    }
    const live = computeLiveMetrics(entry, prop);

    return {
      flyer_id: flyerId,
      target_id: targetId ?? null,
      unloaded: req,
      unloaded_mass_kg: moveMass,
      cargo: cloneCargo(entry.cargo),
      cargo_mass_kg: live.cargo_mass_kg,
      cargo_capacity_kg: prop.cargo_capacity_kg,
      current_wet_mass_kg: live.wet_mass_kg,
      current_takeoff_twr: live.takeoff_twr,
      current_delta_v_mps: live.delta_v_mps,
    };
  }

  /**
   * Dry-run delta-v, propellant, TWR, and ballistic arc quote.
   * Accepts either `flyerId` (reads live flyer state) or raw vehicle parameters.
   */
  function planFlight({
    flyerId = null,
    fromSite,
    fromPos,
    toSite,
    toPos,
    dryMassKg,
    cargoKg,
    loxKg,
    ch4Kg,
    thrustN,
    ispS,
    nowMs,
  } = {}) {
    const t = nowMsOf(nowMs);
    if (flyerId) {
      const snap = getSnapshotOrThrow(flyerId, t);
      const entry = ensureFlyerState(snap, t);
      const prop = computePropulsionForThing(snap.thing);
      const effectiveCargo = cargoKg !== undefined ? cargoKg : cargoMassKg(entry.cargo);
      if (effectiveCargo > prop.cargo_capacity_kg + EPS) {
        return {
          ok: false,
          reason: 'overweight_cargo',
          cargo_kg: effectiveCargo,
          cargo_capacity_kg: prop.cargo_capacity_kg,
          distance_km: 0,
          delta_v_mps: 0,
          burn_lox_kg: 0,
          burn_ch4_kg: 0,
          flight_time_s: 0,
          apex_altitude_km: 0,
          landing_twr: 0,
          trajectory_samples: [],
        };
      }
      return planFlightTrajectory({
        fromSite: fromSite ?? snap.siteId,
        fromPos: fromPos ?? snap.state.pos,
        toSite: toSite ?? snap.siteId,
        toPos: toPos ?? [0, 0],
        dryMassKg: dryMassKg ?? prop.dry_mass_kg,
        cargoKg: effectiveCargo,
        loxKg: loxKg !== undefined ? loxKg : entry.tanks.lox_kg,
        ch4Kg: ch4Kg !== undefined ? ch4Kg : entry.tanks.ch4_kg,
        thrustN: thrustN ?? prop.thrust_n,
        ispS: ispS ?? prop.isp_s,
        landingMaxMassKg: prop.landing_max_mass_kg,
        legCount: prop.landing_leg_count,
      });
    }
    return planFlightTrajectory({
      fromSite,
      fromPos,
      toSite: toSite ?? fromSite,
      toPos,
      dryMassKg,
      cargoKg: cargoKg ?? 0,
      loxKg: loxKg ?? 0,
      ch4Kg: ch4Kg ?? 0,
      thrustN,
      ispS,
    });
  }

  /**
   * Authoritatively launch an owned flyer on a closed-form local hop or
   * Jezero <-> Korolev suborbital transit.
   */
  function launch({ owner, flyerId, toSite, toPos, nowMs }) {
    const t = nowMsOf(nowMs);
    const snap = getSnapshotOrThrow(flyerId, t);
    const ownerId = requireOwner(owner, snap.thing, 'flyer_id');

    if (activeFlights.has(flyerId) || snap.thing.inFlight) {
      throw refusal(409, 'already_in_flight', { field: 'flyer_id', reason: 'flyer is already in flight' });
    }

    const fromSite = snap.siteId;
    const targetSite = toSite ?? fromSite;
    const validSites = stage.v3.siteIds();
    if (!validSites.includes(targetSite) || !SITES[targetSite]) {
      throw refusal(400, 'invalid_site', { field: 'to_site', reason: `unknown destination site "${targetSite}"` });
    }
    if (!Array.isArray(toPos) || toPos.length < 2 || !Number.isFinite(toPos[0]) || !Number.isFinite(toPos[1])) {
      throw refusal(400, 'bad_input', { field: 'to_pos', reason: 'destination [x, z] required' });
    }
    const destRadius = Math.hypot(toPos[0], toPos[1]);
    if (destRadius > SITES[targetSite].radius_m) {
      throw refusal(400, 'destination_out_of_bounds', {
        field: 'to_pos',
        reason: `destination exceeds ${targetSite} site radius (${SITES[targetSite].radius_m} m)`,
        detail: { destination_radius_m: destRadius, site_radius_m: SITES[targetSite].radius_m },
      });
    }
    if (typeof stage.v3.checkLandingSpot === 'function') {
      const spot = stage.v3.checkLandingSpot(targetSite, ownerId, [toPos[0], toPos[1]], flyerId);
      if (!spot.ok) {
        throw refusal(409, 'landing_blocked', {
          field: 'to_pos',
          reason: `destination landing spot refused (${spot.reason})`,
        });
      }
    }

    const entry = ensureFlyerState(snap, t);
    const prop = computePropulsionForThing(snap.thing);

    if (autoBoiloff) {
      applyBoiloffToEntry(entry, prop, t);
    }

    if (prop.thruster_count <= 0 || !(prop.thrust_n > 0)) {
      throw refusal(409, 'no_thruster', { field: 'flyer_id', reason: 'flyer has no methalox thruster' });
    }
    if (prop.landing_leg_count <= 0) {
      throw refusal(409, 'no_landing_legs', { field: 'flyer_id', reason: 'flyer must have landing_leg components to launch' });
    }

    const cargoKg = cargoMassKg(entry.cargo);
    if (cargoKg > prop.cargo_capacity_kg + EPS) {
      throw refusal(409, 'overweight_cargo', {
        field: 'cargo',
        reason: 'cargo mass exceeds flyer cargo_capacity_kg',
        detail: { cargo_mass_kg: cargoKg, cargo_capacity_kg: prop.cargo_capacity_kg },
      });
    }

    const plan = planFlightTrajectory({
      fromSite,
      fromPos: snap.state.pos,
      toSite: targetSite,
      toPos: [toPos[0], toPos[1]],
      dryMassKg: prop.dry_mass_kg,
      cargoKg,
      loxKg: entry.tanks.lox_kg,
      ch4Kg: entry.tanks.ch4_kg,
      thrustN: prop.thrust_n,
      ispS: prop.isp_s,
      landingMaxMassKg: prop.landing_max_mass_kg,
      legCount: prop.landing_leg_count,
    });

    if (!plan.ok) {
      throw refusal(409, plan.reason, {
        field: 'flyer_id',
        reason: `flight refused: ${plan.reason}`,
        detail: {
          distance_km: plan.distance_km,
          delta_v_mps: plan.delta_v_mps,
          takeoff_twr: plan.takeoff_twr,
          burn_lox_kg: plan.burn_lox_kg,
          burn_ch4_kg: plan.burn_ch4_kg,
          available_lox_kg: entry.tanks.lox_kg,
          available_ch4_kg: entry.tanks.ch4_kg,
          landing_mass_kg: plan.landing_mass_kg,
          landing_max_mass_kg: prop.landing_max_mass_kg,
        },
      });
    }

    // Atomically deduct burned LOX and CH4 propellant (and proportional embodied mJ).
    const prevLox = entry.tanks.lox_kg;
    const prevCh4 = entry.tanks.ch4_kg;
    entry.tanks_mJ.oxygen -= proportionInt(entry.tanks_mJ.oxygen, plan.burn_lox_kg, prevLox);
    entry.tanks_mJ.methane -= proportionInt(entry.tanks_mJ.methane, plan.burn_ch4_kg, prevCh4);
    entry.tanks.lox_kg = Math.max(0, prevLox - plan.burn_lox_kg);
    entry.tanks.ch4_kg = Math.max(0, prevCh4 - plan.burn_ch4_kg);
    if (entry.tanks.lox_kg <= EPS) entry.tanks.lox_kg = 0;
    if (entry.tanks.ch4_kg <= EPS) entry.tanks.ch4_kg = 0;
    entry.last_boiloff_ms = t;

    const flight = {
      flight_id: 'flt-' + randomUUID(),
      flyer_id: flyerId,
      owner_id: ownerId,
      from_site: fromSite,
      from_pos: [...snap.state.pos],
      to_site: targetSite,
      to_pos: [toPos[0], toPos[1]],
      heading_deg: plan.heading_deg,
      distance_m: plan.distance_m,
      distance_km: plan.distance_km,
      delta_v_mps: plan.delta_v_mps,
      burn_lox_kg: plan.burn_lox_kg,
      burn_ch4_kg: plan.burn_ch4_kg,
      burn_total_kg: plan.burn_total_kg,
      remaining_lox_kg: entry.tanks.lox_kg,
      remaining_ch4_kg: entry.tanks.ch4_kg,
      cargo_mass_kg: cargoKg,
      takeoff_mass_kg: plan.takeoff_mass_kg,
      landing_mass_kg: plan.landing_mass_kg,
      takeoff_twr: plan.takeoff_twr,
      landing_twr: plan.landing_twr,
      apex_altitude_m: plan.apex_altitude_m,
      apex_altitude_km: plan.apex_altitude_km,
      flight_time_s: plan.flight_time_s,
      phases: plan.phases,
      samples: plan.trajectory_samples,
      launched_at: t,
      arrives_at: t + Math.round(plan.flight_time_s * 1000),
      status: 'in_flight',
    };

    activeFlights.set(flyerId, flight);

    // M6 boundary: detach flyer from active MuJoCo bubble and persist inFlight=true.
    bubbleDetachCb?.({
      flyerId,
      siteId: fromSite,
      flightId: flight.flight_id,
      launchedAt: t,
    });
    persistFlyer(snap, entry, {
      toSite: fromSite,
      pos: snap.state.pos,
      heading: plan.heading_deg,
      inFlight: true,
      activeFlight: flight,
    });

    return formatActiveFlight(flight, t);
  }

  /**
   * Advance all active flights to `nowMs`. Completed flights land cleanly at
   * `toSite` / `toPos` via `stage.v3.relocateMachine` with intact cargo and
   * remaining propellant, then notify `onBubbleAttach`.
   */
  function tickFlights(nowMs) {
    const t = nowMsOf(nowMs);
    const completed = [];
    for (const [flyerId, flight] of [...activeFlights.entries()]) {
      if (t < flight.arrives_at) continue;
      activeFlights.delete(flyerId);
      const snap = getSnapshotOrThrow(flyerId, t);
      const entry = ensureFlyerState(snap, t);
      entry.last_boiloff_ms = t;

      const landedRecord = {
        ...flight,
        status: 'landed',
        landed_at: t,
      };
      completedFlights.push(landedRecord);
      if (completedFlights.length > MAX_HISTORY) completedFlights.shift();

      persistFlyer(snap, entry, {
        toSite: flight.to_site,
        pos: flight.to_pos,
        heading: flight.heading_deg,
        inFlight: false,
        activeFlight: null,
      });

      bubbleAttachCb?.({
        flyerId,
        siteId: flight.to_site,
        pos: [...flight.to_pos],
        heading: flight.heading_deg,
        flightId: flight.flight_id,
        landedAt: t,
      });

      completed.push(landedRecord);
    }
    return { now_ms: t, completed, active_count: activeFlights.size };
  }

  /** Apply cryogenic boil-off across all grounded tracked flyers up to `nowMs`. */
  function tickBoiloff(nowMs, { ambientTempK = METHALOX.ambient_ref_k } = {}) {
    const t = nowMsOf(nowMs);
    const report = [];
    for (const [flyerId, entry] of flyers.entries()) {
      if (activeFlights.has(flyerId)) continue;
      let snap;
      try { snap = stage.v3.getMachineSnapshot(flyerId, t); } catch { continue; }
      const prop = computePropulsionForThing(snap.thing);
      const res = applyBoiloffToEntry(entry, prop, t, ambientTempK);
      if (res.lox_lost_kg > 0 || res.ch4_lost_kg > 0) {
        persistFlyer(snap, entry, { inFlight: false });
        report.push({ flyer_id: flyerId, ...res });
      }
    }
    return report;
  }

  /** List active flights (optionally filtered to those departing or arriving at `site`). */
  function listActiveFlights(site = null, nowMs) {
    const t = nowMsOf(nowMs);
    const out = [];
    for (const flight of activeFlights.values()) {
      if (site && flight.from_site !== site && flight.to_site !== site) continue;
      out.push(formatActiveFlight(flight, t));
    }
    return out;
  }

  /** Return live trajectory state for an in-flight flyer, or grounded status if landed. */
  function getFlightState(flyerId, nowMs) {
    const t = nowMsOf(nowMs);
    const active = activeFlights.get(flyerId);
    if (active) return formatActiveFlight(active, t);
    const summary = getFlyerSummary(flyerId, t);
    return {
      status: 'landed',
      flyer_id: summary.flyer_id,
      owner_id: summary.owner_id,
      site: summary.site,
      pos: summary.pos,
      vel: [0, 0, 0],
      altitude_m: 0,
      phase: 'grounded',
      plume_throttle: 0,
      tanks: summary.tanks,
      cargo: summary.cargo,
      cargo_mass_kg: summary.cargo_mass_kg,
    };
  }

  // H4: Hydrate persisted flyer tanks, cargo, and active flights on startup/restart.
  if (typeof stage.v3.siteIds === 'function' && typeof stage.v3.siteThings === 'function') {
    const initNow = nowMsOf();
    for (const siteId of stage.v3.siteIds()) {
      let things;
      try { things = stage.v3.siteThings(siteId, initNow); } catch { continue; }
      for (const snap of things) {
        const fs = (snap.thing?.state?.v3_payload ?? snap.state?.v3_payload)?.flight_state;
        if (fs && typeof fs === 'object') {
          ensureFlyerState(snap, initNow);
        }
      }
    }
  }

  return {
    registerFlyer,
    setBubbleCallbacks,
    getFlyerSpec,
    getFlyerSummary,
    refuel,
    loadCargo,
    unloadCargo,
    planFlight,
    launch,
    tickFlights,
    tickBoiloff,
    listActiveFlights,
    getFlightState,
    recentCompleted: () => [...completedFlights],
  };
}
