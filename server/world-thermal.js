// Authoritative Mars World Thermal Manager (Orchestrator 3).
//
// Responsibilities:
// - Maintains per-thing live lumped-node thermal state (`temp_K`, `heater_W`,
//   `rejection_W`, `solar_in_W`, `waste_in_W`, `prox_in_W`, `throttle_factor`,
//   `battery_efficiency`, `status`).
// - Consumes `waste_heat_mJ` from MuJoCo physics bubbles via `ingestWasteHeat()`
//   (NEVER settles waste heat into `econ_meter`).
// - Computes proximity waste-heat sharing across nearby things at each site
//   via `stage.v3.siteThings(siteId)`.
// - Advances survival heater electrical draw using telescoping float64->mJ
//   accounting (`telescopingDelta_mJ`) and settles ONLY `'heat'` draws via
//   `stage.v3.settleMachineDraw({ thingId, kind: 'heat', mJ, ms, tStartMs, tEndMs })`,
//   keeping `books.check()` 100% clean.

import { MOTOR } from '../shared/materials.js';
import { isruThermalFor } from '../shared/thermal-materials.js';
import { telescopingDelta_mJ } from '../shared/v3/worker-protocol.js';
import {
  siteAmbientAt,
  extractThermalModel,
  stepThermalNode,
  computeProximityHeat,
  solveSteadyStateTemp,
  computeThrottleFactor,
  throttledWasteW,
  computeBatteryEfficiency,
  classifyThermalStatus,
} from '../shared/sim/thermal.js';

const DEFAULT_TICK_INTERVAL_MS = 10_000;
const MAX_STEP_DT_S = 3600; // cap single wall-clock jump to 1 h per sub-advance loop

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function round3(n) {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

// A thing with a plan (running, or ended but not yet closed by its turn) belongs to that
// plan: settling would close it out of turn. An empty plan is no plan.
function hasPlan(thing) {
  return Array.isArray(thing?.plan) && thing.plan.length > 0;
}

/**
 * Create an authoritative per-world thermal manager attached to a `world` (`stage`).
 *
 * @param {object} stage World instance exposing `stage.v3` and `stage.time()`
 * @param {object} [options]
 * @param {object} [options.store] Optional SQLite store for resolving full design JSON
 * @param {number} [options.tickIntervalMs=10000] Background tick interval when `start()` is called
 * @param {function} [options.now] Optional clock override (defaults to `() => stage.time()`)
 */
export function makeWorldThermal(stage, options = {}) {
  if (!stage?.v3) {
    throw new TypeError('makeWorldThermal requires a world/stage with a v3 seam');
  }

  const store = options.store ?? null;
  const nowFn = options.now ?? (() => stage.time());
  const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;

  // Cached thermal model per design_id
  const modelCache = new Map();
  // Live per-thing thermal state
  const entries = new Map();
  // Buffer for waste_heat_mJ ingested before a thing has been observed in a tick
  const pendingWaste = new Map();
  let timer = null;

  function resolveModel(snap) {
    const designId = snap.thing?.design_id;
    if (designId && modelCache.has(designId)) {
      return modelCache.get(designId);
    }

    let model = null;
    if (designId && store && typeof store.design === 'function') {
      try {
        const row = store.design(designId, snap.thing.owner?.id);
        if (row?.json) {
          const parsed = typeof row.json === 'string' ? JSON.parse(row.json) : row.json;
          const stats = row.stats_json
            ? (typeof row.stats_json === 'string' ? JSON.parse(row.stats_json) : row.stats_json)
            : null;
          // Allow implicit battery survival heaters for legacy adf/0 designs;
          // adf/1 designs use their explicit `heater` components.
          model = extractThermalModel(parsed, stats, {
            allowImplicitHeater: parsed?.format !== 'adf/1',
          });
        }
      } catch {
        // Fall through to spec-based model extraction
      }
    }

    if (!model) {
      model = extractThermalModel(snap.spec ?? {}, null, { allowImplicitHeater: true });
    }
    if (designId) modelCache.set(designId, model);
    return model;
  }

  function estimateActivityWasteW(snap, model) {
    const spec = snap.spec ?? {};
    const activity = snap.state?.activity ?? 'idle';
    let wasteW = 0;

    // Continuous fission reactor waste heat (~3x electrical output at 25% conversion)
    if ((spec.reactor_W ?? 0) > 0) {
      wasteW += spec.reactor_W * isruThermalFor('reactor').waste_fraction;
    }

    // Active process equipment (fabricator / ISRU refinery)
    if (activity === 'fabricate' && (spec.fabricator_W ?? 0) > 0) {
      wasteW += spec.fabricator_W * isruThermalFor('fabricator').waste_fraction;
    } else if ((activity === 'refine' || activity === 'process') && (spec.refinery_W ?? 0) > 0) {
      const it = isruThermalFor(spec.apparatus ?? 'smelter') ?? isruThermalFor('smelter');
      wasteW += spec.refinery_W * it.waste_fraction;
    }

    // Active driving / digging motor losses (when not already covered by MuJoCo waste_heat_mJ)
    if ((activity === 'drive' || activity === 'move' || activity === 'dig') && (spec.drive_W ?? 0) > 0) {
      wasteW += spec.drive_W * (1 - MOTOR.efficiency) * 0.5;
    }

    // Standby avionics / communications dissipation (only when powered)
    if (snap.battery_mJ > 0 || (spec.reactor_W ?? 0) > 0) {
      wasteW += model.idle_waste_W > 0 ? Math.min(model.idle_waste_W, spec.aux_W ?? model.idle_waste_W) : 0;
    }

    return wasteW;
  }

  function initialTempFor(model, ambient, baseWasteW) {
    if (model.has_industrial && baseWasteW > 100) {
      const eq = solveSteadyStateTemp(model, ambient, baseWasteW, 0);
      return Math.max(ambient.temp_amb_K, Math.min(model.t_max_K - 20, eq));
    }
    if (model.needs_survival_heating) {
      return Math.max(ambient.temp_amb_K, model.heater_on_K);
    }
    return ambient.temp_amb_K;
  }

  function ensureEntry(snap, ambient, timeMs) {
    const id = snap.thing.id;
    let entry = entries.get(id);
    const model = resolveModel(snap);
    if (!entry) {
      const baseWasteW = estimateActivityWasteW(snap, model);
      const initT = initialTempFor(model, ambient, baseWasteW);
      const throttle = computeThrottleFactor(initT, model);
      const battEff = computeBatteryEfficiency(initT, model);
      const bufferedJ = pendingWaste.get(id) ?? 0;
      pendingWaste.delete(id);
      entry = {
        id,
        site: snap.siteId,
        design_id: snap.thing.design_id,
        name: snap.thing.name,
        model,
        temp_K: initT,
        heater_W: 0,
        heater_thermal_W: 0,
        rejection_W: 0,
        solar_in_W: 0,
        waste_in_W: baseWasteW,
        prox_in_W: 0,
        throttle_factor: throttle,
        battery_efficiency: battEff,
        status: classifyThermalStatus({ temp_K: initT, heater_W: 0, throttle_factor: throttle, model }),
        cum_heater_elec_J: 0,
        cum_settled_mJ: 0,
        pending_waste_J: bufferedJ,
        last_ms: Math.round(timeMs),
      };
      entries.set(id, entry);
    } else {
      entry.site = snap.siteId;
      entry.model = model;
      entry.name = snap.thing.name;
      if (pendingWaste.has(id)) {
        entry.pending_waste_J += pendingWaste.get(id);
        pendingWaste.delete(id);
      }
    }
    return entry;
  }

  /**
   * Ingest waste heat reported from a MuJoCo physics bubble checkpoint (Orch 2).
   * Feeds the thermal solver ONLY — NEVER enters `econ_meter`.
   */
  function ingestWasteHeat(thingId, waste_heat_mJ, dt_s = 1) {
    if (typeof thingId !== 'string' || !thingId) {
      throw new TypeError('ingestWasteHeat requires a non-empty thingId');
    }
    if (!Number.isFinite(waste_heat_mJ) || waste_heat_mJ < 0) {
      throw new RangeError('waste_heat_mJ must be a non-negative finite number');
    }
    const joules = waste_heat_mJ / 1000;
    const entry = entries.get(thingId);
    if (entry) {
      entry.pending_waste_J += joules;
      if (dt_s > 0) {
        entry.last_ingested_waste_W = joules / dt_s;
      }
    } else {
      pendingWaste.set(thingId, (pendingWaste.get(thingId) ?? 0) + joules);
    }
    return { thingId, ingested_J: joules };
  }

  /**
   * Advance all things at one site to `timeMs`, computing proximity waste-heat sharing
   * and settling survival heater electrical draws via `stage.v3.settleMachineDraw({ kind: 'heat' })`.
   */
  function tickSite(siteId, timeMs = nowFn()) {
    const tEnd = Math.round(timeMs);
    const ambient = siteAmbientAt(siteId, tEnd);
    const snaps = stage.v3.siteThings(siteId, tEnd);

    // 1. Ensure entries & gather snapshot data for proximity waste-heat coupling
    const prepared = [];
    for (const snap of snaps) {
      const entry = ensureEntry(snap, ambient, tEnd);
      const dt_ms = Math.max(0, tEnd - entry.last_ms);
      const dt_s = dt_ms / 1000;

      const activityWasteW = estimateActivityWasteW(snap, entry.model);
      const ingestedWasteW = dt_s > 0 ? entry.pending_waste_J / dt_s : 0;
      // The throttle first: an overheating industrial node makes less waste heat, and only what
      // it makes can be shared. The node's step then takes this figure as is (no second throttle).
      const totalWasteW = throttledWasteW(activityWasteW + ingestedWasteW, entry.temp_K, entry.model, entry.model.has_industrial);

      prepared.push({
        snap,
        entry,
        dt_ms,
        dt_s,
        totalWasteW,
      });
    }

    // 2. Proximity waste-heat sharing across co-located things at this site
    const proxInputs = prepared.map(({ snap, entry, totalWasteW }) => ({
      id: snap.thing.id,
      pos: Array.isArray(snap.state?.pos) ? snap.state.pos : [0, 0],
      temp_K: entry.temp_K,
      // Only the waste heat the node makes after its throttle is shared, and all of what is
      // shared leaves it; a hot hull's own radiation stays in its rejection.
      waste_out_W: totalWasteW,
      hull_area_m2: entry.model.hull_area_m2,
      has_heat_exchanger: entry.model.has_heat_exchanger,
      heat_exchanger_effectiveness: entry.model.heat_exchanger_effectiveness,
      heat_exchanger_range_m: entry.model.heat_exchanger_range_m,
    }));
    const proxMap = computeProximityHeat(proxInputs);

    // 3. Step each thing's thermal node & authoritatively settle survival heater draws
    const settled = [];
    for (const item of prepared) {
      const { snap, entry, dt_ms, dt_s, totalWasteW } = item;
      const proxW = proxMap.get(snap.thing.id) ?? 0;
      // What a receiver captures leaves its source: the waste heat given away is taken off the
      // source's own input, so kept + given is exactly what it made.
      const emittedW = proxMap.emitted?.get(snap.thing.id) ?? 0;
      const prox_out_W = Math.min(emittedW, totalWasteW);
      const netWasteW = totalWasteW - prox_out_W;
      // What the node made after its throttle: what it keeps (waste_in_W) plus what it gave away.
      entry.waste_made_W = totalWasteW;

      if (dt_ms <= 0) {
        entry.prox_in_W = proxW;
        entry.prox_out_W = prox_out_W;
        entry.waste_in_W = netWasteW;
        continue;
      }

      const tStart = entry.last_ms;
      // Consume buffered MuJoCo waste heat over this tick
      entry.pending_waste_J = 0;
      entry.deferred_heat_mJ = entry.deferred_heat_mJ ?? 0;
      entry.deferred_heat_ms = entry.deferred_heat_ms ?? 0;

      // Only a machine on the ground, in good standing, pays for heat from its own battery.
      // Every deployed, unheld placement with battery_Wh > 0 is a power-roster bank (see
      // isBank in world-power.js) whose energy backs player titles and market escrow:
      // world.js:v3Draw rejects non-machines (not_machine) and econ/audit.js:bankFlow
      // excludes heat. Roster banks and held/airborne things therefore get no heater so
      // nodes never warm on unpaid energy and the books stay clean.
      const thing = snap.thing ?? {};
      const settleable = thing.kind === 'machine' && !thing.booksHold && !thing.designHold && !thing.inFlight;
      // H5: Never interrupt a running v2 plan/delivery/charge lease; its heat is owed until it ends.
      const busy = settleable && (hasPlan(thing) || Boolean(thing.link || thing.fabrication || thing.refining));
      const battery_mJ = Math.max(0, snap.battery_mJ ?? 0);
      const capacity_mJ = Math.max(battery_mJ, Math.round((snap.spec?.battery_Wh ?? 0) * 3_600_000));
      const owed_mJ = entry.deferred_heat_mJ;
      let budget_mJ = settleable ? Math.max(0, battery_mJ - owed_mJ) : 0;
      // What may be owed is bounded by the battery: deferral cannot grow without end.
      if (busy) budget_mJ = Math.min(budget_mJ, Math.max(0, capacity_mJ - owed_mJ));
      const availElecJ = budget_mJ / 1000;

      // Step in chunks if dt_s is very large so diurnal ambient tracks accurately
      let remainingS = dt_s;
      let cursorMs = tStart;
      let remElecJ = availElecJ;
      let totalHeaterJ = 0;
      let lastStep = null;

      while (remainingS > 1e-9) {
        const chunkS = Math.min(remainingS, MAX_STEP_DT_S);
        const midMs = cursorMs + chunkS * 500;
        const ambChunk = dt_s > 600 ? siteAmbientAt(siteId, midMs) : ambient;
        const step = stepThermalNode({
          temp_K: entry.temp_K,
          model: entry.model,
          ambient: ambChunk,
          dt_s: chunkS,
          waste_in_W: netWasteW,
          prox_in_W: proxW,
          available_elec_J: remElecJ,
          heater_enabled: remElecJ > 0,
          apply_throttle_to_waste: false,
        });
        entry.temp_K = step.temp_K;
        totalHeaterJ += step.heater_elec_J;
        remElecJ = Math.max(0, remElecJ - step.heater_elec_J);
        cursorMs += chunkS * 1000;
        remainingS -= chunkS;
        lastStep = step;
      }

      const avgHeaterW = dt_s > 0 ? totalHeaterJ / dt_s : 0;
      entry.heater_W = avgHeaterW;
      entry.heater_thermal_W = lastStep.heater_thermal_W;
      entry.rejection_W = lastStep.rejection_W;
      entry.solar_in_W = lastStep.solar_in_W;
      entry.waste_in_W = lastStep.waste_in_W;
      entry.prox_in_W = proxW;
      entry.prox_out_W = prox_out_W;
      entry.throttle_factor = lastStep.throttle_factor;
      entry.battery_efficiency = lastStep.battery_efficiency;
      entry.status = classifyThermalStatus({
        temp_K: entry.temp_K,
        heater_W: avgHeaterW,
        throttle_factor: entry.throttle_factor,
        model: entry.model,
      });
      entry.last_ms = tEnd;

      // Authoritative telescoping settlement via world.v3.settleMachineDraw({ kind: 'heat' })
      const startCumJ = entry.cum_heater_elec_J;
      const endCumJ = startCumJ + totalHeaterJ;
      const draw_mJ = telescopingDelta_mJ(startCumJ, endCumJ);

      const defer = () => {
        if (draw_mJ > 0 || entry.deferred_heat_mJ > 0) {
          entry.deferred_start_ms ??= tStart;
          entry.deferred_heat_mJ = Math.min(capacity_mJ, entry.deferred_heat_mJ + draw_mJ);
          entry.deferred_heat_ms += dt_ms;
          entry.heater_deferred = true;
        }
        entry.cum_heater_elec_J = endCumJ;
      };

      if (!settleable) {
        // No heater ran (budget 0); keep the accumulator exact all the same.
        entry.cum_heater_elec_J = endCumJ;
        continue;
      }
      if (busy) {
        defer();
        continue;
      }

      const pending_mJ = draw_mJ + entry.deferred_heat_mJ;
      const pending_ms = dt_ms + entry.deferred_heat_ms;

      if (pending_mJ > 0 && battery_mJ > 0) {
        const capped_mJ = Math.min(pending_mJ, battery_mJ);
        let res;
        try {
          res = stage.v3.settleMachineDraw({
            thingId: snap.thing.id,
            kind: 'heat',
            mJ: capped_mJ,
            ms: pending_ms,
            tStartMs: entry.deferred_start_ms ?? tStart,
            tEndMs: tEnd,
          });
        } catch (error) {
          // A frozen turn (503) or a thing that changed under us (409): owe it and retry next tick.
          if (error?.status === 503 || error?.status === 409) {
            defer();
            continue;
          }
          throw error;
        }
        const deferredPart = entry.deferred_heat_mJ;
        entry.deferred_heat_mJ = 0;
        entry.deferred_heat_ms = 0;
        entry.deferred_start_ms = undefined;
        entry.heater_deferred = false;
        if (res.spent_mJ < pending_mJ) {
          // Clamped due to battery depletion: advance float64 accumulator by exact settled amount
          entry.cum_heater_elec_J = startCumJ + Math.max(0, res.spent_mJ - deferredPart) / 1000;
        } else {
          entry.cum_heater_elec_J = endCumJ;
        }
        entry.cum_settled_mJ += res.spent_mJ;
        settled.push({ thingId: snap.thing.id, spent_mJ: res.spent_mJ, battery_mJ: res.battery_mJ });
      } else {
        // Sub-millijoule accumulation carried losslessly to the next tick (telescoping invariant)
        entry.cum_heater_elec_J = endCumJ;
      }
    }

    return { site: siteId, time_ms: tEnd, ambient, count: prepared.length, settled };
  }

  /** Advance all sites in the world to `timeMs`. */
  function tick(timeMs = nowFn()) {
    const sites = stage.v3.siteIds();
    const out = {};
    for (const siteId of sites) {
      out[siteId] = tickSite(siteId, timeMs);
    }
    return out;
  }

  function formatTelemetry(entry, pos) {
    return {
      id: entry.id,
      name: entry.name,
      design_id: entry.design_id,
      pos: Array.isArray(pos) ? pos : null,
      temp_K: round2(entry.temp_K),
      temp_C: round2(entry.temp_K - 273.15),
      heater_W: round2(entry.heater_W),
      rejection_W: round2(entry.rejection_W),
      solar_in_W: round2(entry.solar_in_W),
      waste_in_W: round2(entry.waste_in_W),
      prox_in_W: round2(entry.prox_in_W),
      prox_out_W: round2(entry.prox_out_W ?? 0),
      waste_made_W: round2(entry.waste_made_W ?? entry.waste_in_W),
      heater_deferred: Boolean(entry.heater_deferred),
      throttle_factor: round3(entry.throttle_factor),
      battery_efficiency: round3(entry.battery_efficiency),
      status: entry.status,
      insulated: entry.model.insulated,
      radiator_area_m2: round2(entry.model.radiator_area_m2),
      heater_max_W: round2(entry.model.heater_max_W),
      t_min_K: entry.model.t_min_K,
      t_throttle_K: entry.model.t_throttle_K,
      t_max_K: entry.model.t_max_K,
      cum_settled_mJ: entry.cum_settled_mJ,
    };
  }

  /** Read live site ambient & per-thing thermal telemetry. */
  function siteThermal(siteId, timeMs = nowFn()) {
    const t = Math.round(timeMs);
    const ambient = siteAmbientAt(siteId, t);
    const snaps = stage.v3.siteThings(siteId, t);
    const machines = snaps.map((snap) => {
      const entry = ensureEntry(snap, ambient, t);
      return formatTelemetry(entry, snap.state?.pos);
    });
    return {
      site: siteId,
      time_ms: t,
      ambient: {
        ltst: round3(ambient.ltst),
        sol: ambient.sol,
        Ls: round2(ambient.Ls),
        sun_elevation_deg: round2(ambient.sun_elevation_deg),
        solar_irradiance_W_m2: round2(ambient.solar_irradiance_W_m2),
        temp_amb_K: round2(ambient.temp_amb_K),
        temp_amb_C: round2(ambient.temp_amb_K - 273.15),
        temp_sky_K: round2(ambient.temp_sky_K),
        h_conv_W_m2K: round3(ambient.h_conv_W_m2K),
        air_density_kg_m3: round3(ambient.air_density_kg_m3),
        wind_mps: round2(ambient.wind_mps),
      },
      machines,
    };
  }

  /** Read live thermal telemetry for a single machine/structure by thing ID. */
  function machineThermal(thingId, timeMs = nowFn()) {
    const t = Math.round(timeMs);
    const snap = stage.v3.getMachineSnapshot(thingId, t);
    const ambient = siteAmbientAt(snap.siteId, t);
    const entry = ensureEntry(snap, ambient, t);
    return {
      id: snap.thing.id,
      site: snap.siteId,
      time_ms: t,
      battery_mJ: snap.battery_mJ,
      ambient: {
        ltst: round3(ambient.ltst),
        sol: ambient.sol,
        sun_elevation_deg: round2(ambient.sun_elevation_deg),
        solar_irradiance_W_m2: round2(ambient.solar_irradiance_W_m2),
        temp_amb_K: round2(ambient.temp_amb_K),
        temp_sky_K: round2(ambient.temp_sky_K),
        h_conv_W_m2K: round3(ambient.h_conv_W_m2K),
      },
      thermal: formatTelemetry(entry, snap.state?.pos),
    };
  }

  /** Override a tracked thing's temperature (useful for tests or scenario seeding). */
  function setThingTemp(thingId, temp_K) {
    const entry = entries.get(thingId);
    if (!entry) return false;
    entry.temp_K = temp_K;
    entry.throttle_factor = computeThrottleFactor(temp_K, entry.model);
    entry.battery_efficiency = computeBatteryEfficiency(temp_K, entry.model);
    entry.status = classifyThermalStatus({
      temp_K,
      heater_W: entry.heater_W,
      throttle_factor: entry.throttle_factor,
      model: entry.model,
    });
    return true;
  }

  function start(intervalMs = tickIntervalMs, sites = null) {
    if (timer) return;
    const targetSites = Array.isArray(sites) && sites.length > 0 ? [...sites] : null;
    timer = setInterval(() => {
      try {
        if (targetSites) {
          const t = nowFn();
          for (const siteId of targetSites) tickSite(siteId, t);
        } else {
          tick();
        }
      } catch (err) {
        console.error('world-thermal tick:', err);
      }
    }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    tick,
    tickSite,
    ingestWasteHeat,
    siteThermal,
    machineThermal,
    setThingTemp,
    getEntry: (id) => entries.get(id) ?? null,
    start,
    stop,
  };
}
