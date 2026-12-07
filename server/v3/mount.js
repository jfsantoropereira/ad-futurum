// Lead-owned V3 server mount hub (M5 + Phase 2 cross-workstream runtime glue).
// Mounted once in `server/api.js` (HTTP routes), `server/mcp.js` (MCP tools),
// and `server/index.js` (WebSocket upgrade + graceful shutdown).
// Each orchestrator owns ONLY its own `server/v3/orch*.js` file.

import '../../shared/v3/compat.js';
import * as orch1Export from './orch1-export.js';
import * as orch2Physics from './orch2-physics.js';
import * as orch3Thermal from './orch3-thermal.js';
import * as orch4Flights from './orch4-flights.js';
import * as proving from './proving.js';

// `proving` comes after orch2: it drives the physics bridge orch2 creates for the stage.
const MODULES = [orch1Export, orch2Physics, orch3Thermal, orch4Flights, proving];
const wiredBridgeThermal = new WeakMap();
const wiredFlightsBridge = new WeakMap();
const wiredFlightsThermal = new WeakMap();
// stage -> latest env seen by a mount call. The landing hook reads it when a flyer lands,
// because the MCP mount carries no env and the mounts can run in any order.
const envByStage = new WeakMap();

/** MCP tool names from V3 modules that mutate state (charged as writes in `server/mcp.js`). */
export function v3McpWriteNames() {
  const names = [];
  for (const mod of MODULES) {
    if (Array.isArray(mod.MCP_WRITES)) names.push(...mod.MCP_WRITES);
  }
  return names;
}

/**
 * Wire cross-workstream runtime links idempotently per component pair:
 * 1. Orch 2 -> Orch 3: MuJoCo checkpoint `waste_heat_mJ` streams into `worldThermal.ingestWasteHeat()`
 *    (never metered into `econ_meter`; only `elec_draw_mJ` enters `econ_meter`).
 * 2. Orch 4 <-> Orch 2: Methalox launch awaits bubble detach (`onBeforeLaunch`) so `final_checkpoint`
 *    settles before `inFlight` flips to `true`, retains `onBubbleDetach` as a safety net for sync callers,
 *    and landing clears any stale origin-site detachment state and emits `flyer_landed`.
 * 3. Orch 4 -> Orch 3: with `ADF_THERMAL_AUTO=on`, landing runs `worldThermal.tickSite()` to
 *    re-evaluate the destination site at once. `tickSite` settles survival heat for every
 *    machine at the site, so with the auto loop off it is not called: bystanders are never
 *    billed by someone else's landing, and the flyer's thermal state is read lazily.
 *    Landing also closes any control socket still bound to the flyer's origin site.
 */
export function wireV3CrossLinks(stage, store = null, env = undefined) {
  if (!stage?.enabled) return false;
  if (env && typeof env === 'object') envByStage.set(stage, env);
  const bridge = orch2Physics.getPhysicsBridge?.(stage);
  const thermal = orch3Thermal.getWorldThermal?.(stage);
  const flights = orch4Flights.getFlightManager?.(stage, { store });
  let wiredAny = false;

  if (bridge && thermal) {
    let seen = wiredBridgeThermal.get(bridge);
    if (!seen) {
      seen = new WeakSet();
      wiredBridgeThermal.set(bridge, seen);
    }
    if (!seen.has(thermal)) {
      bridge.events.on('thermal', (sample) => {
        if (!sample?.machine_id || !(sample.waste_heat_mJ > 0)) return;
        const dtS = Math.max(0.004, (sample.ms || 1000) / 1000);
        try {
          thermal.ingestWasteHeat(sample.machine_id, sample.waste_heat_mJ, dtS);
        } catch (err) {
          console.error('v3 thermal ingest:', err?.message ?? err);
        }
      });
      seen.add(thermal);
      wiredAny = true;
    }
  }

  if (flights && bridge && wiredFlightsBridge.get(flights) !== bridge) {
    const detachFlyer = async (flyerId) => {
      if (typeof bridge.detachMachine === 'function') {
        return await bridge.detachMachine(flyerId);
      }
      const bubble = bridge.getBubbleForMachine?.(flyerId);
      if (bubble) return await bridge.hibernateBubble(bubble.bubble_id);
      return { ok: true, detached: false };
    };

    flights.setBubbleCallbacks({
      onBeforeLaunch: async ({ flyerId }) => detachFlyer(flyerId),
      onBubbleDetach: ({ flyerId }) => {
        detachFlyer(flyerId).catch(() => {});
      },
      onBubbleAttach: ({ flyerId, siteId, pos }) => {
        // Control sockets opened against the origin site (or during the flight) must not
        // outlive the landing: close them so clients reconnect at the destination.
        bridge.closeControlHandles?.(flyerId, 'flyer_landed');
        // Clear any stale origin-site bubble binding without opening an idle bubble.
        const stale = bridge.getBubbleForMachine?.(flyerId);
        if (stale && stale.site !== siteId && typeof bridge.detachMachine === 'function') {
          bridge.detachMachine(flyerId).catch(() => {});
        }
        bridge.events.emit('flyer_landed', { machine_id: flyerId, site: siteId, pos });
      },
    });
    wiredFlightsBridge.set(flights, bridge);
    wiredAny = true;
  }

  if (flights && thermal) {
    let seen = wiredFlightsThermal.get(flights);
    if (!seen) {
      seen = new WeakSet();
      wiredFlightsThermal.set(flights, seen);
    }
    if (!seen.has(thermal)) {
      flights.onLand?.(({ siteId, landedAt }) => {
        if (!siteId || !orch3Thermal.isThermalAutoEnabledForSite(envByStage.get(stage)?.ADF_THERMAL_AUTO, siteId)) return;
        try {
          thermal.tickSite(siteId, landedAt);
        } catch (err) {
          console.error('v3 landing thermal tick:', err?.message ?? err);
        }
      });
      seen.add(thermal);
      wiredAny = true;
    }
  }

  return wiredAny;
}

/** Mount V3 HTTP routes on Express `app`. Called once from `server/api.js`. */
export function mountV3Api(app, ctx) {
  for (const mod of MODULES) {
    mod.mountRoutes?.(app, ctx);
  }
  wireV3CrossLinks(ctx?.stage, ctx?.store, ctx?.env);
}

/** Register V3 MCP tools on an MCP request server. Called once from `server/mcp.js`. */
export function registerV3McpTools(ctx) {
  for (const mod of MODULES) {
    mod.registerMcpTools?.(ctx);
  }
  wireV3CrossLinks(ctx?.stage, ctx?.store, ctx?.env);
}

/**
 * Attach V3 WebSocket upgrade handlers (separate control + pose sockets in Orch 2).
 * Called once from `server/index.js` after HTTP `server` is created.
 * Returns a cleanup function called during `server.close()`.
 */
export function attachV3Server(httpServer, ctx) {
  const cleanups = [];
  for (const mod of MODULES) {
    const cleanup = mod.attachUpgrade?.(httpServer, ctx);
    if (typeof cleanup === 'function') cleanups.push(cleanup);
  }
  wireV3CrossLinks(ctx?.stage, ctx?.store, ctx?.env);
  return async () => {
    for (const fn of cleanups) {
      try { await fn(); } catch (err) { console.error('v3 cleanup:', err); }
    }
    for (const mod of MODULES) {
      try { await mod.close?.(); } catch (err) { console.error('v3 module close:', err); }
    }
  };
}
