// Orchestrator 4 (Methalox Propulsion & Inter-Site Flyers) server mount.
// Owned exclusively by Orch 4 (`feat/methalox-hoppers-propulsion`).
//
// Mounts:
// - HTTP routes:
//     GET  /api/v3/flights
//     POST /api/v3/flights/plan
//     POST /api/v3/flights/launch
//     POST /api/v3/flights/refuel
//     GET  /api/v3/flyers/:id
//     POST /api/v3/flyers/:id/cargo
// - MCP tools:
//     flight_plan, flight_launch, flyer_refuel, flights_list

import { z } from 'zod';
import { planFlightTrajectory } from '../../shared/sim/propulsion.js';
import { ApiError, SITES, refusal, siteName } from '../input.js';
import { makeFlightManager } from '../world-flights.js';

export const MCP_WRITES = ['flight_launch', 'flyer_refuel'];

const managers = new WeakMap();
const activeTimers = new Set();

/** Return (or lazily create) the authoritative FlightManager bound to `stage`. */
export function getFlightManager(stage, storeOrOpts = null) {
  if (!stage?.enabled || !stage?.v3) return null;
  const store = storeOrOpts && typeof storeOrOpts === 'object' && 'store' in storeOrOpts
    ? (storeOrOpts.store ?? null)
    : storeOrOpts;
  let mgr = managers.get(stage);
  if (!mgr) {
    mgr = makeFlightManager({ stage, store });
    managers.set(stage, mgr);
  } else if (store && typeof mgr.setStore === 'function') {
    mgr.setStore(store);
  }
  return mgr;
}

function normalizePlanBody(body = {}) {
  return {
    flyerId: body.flyer_id ?? body.flyerId ?? null,
    fromSite: body.from_site ?? body.fromSite,
    fromPos: body.from_pos ?? body.fromPos,
    toSite: body.to_site ?? body.toSite,
    toPos: body.to_pos ?? body.toPos,
    dryMassKg: body.dry_mass_kg ?? body.dryMassKg,
    cargoKg: body.cargo_kg ?? body.cargoKg,
    loxKg: body.lox_kg ?? body.loxKg,
    ch4Kg: body.ch4_kg ?? body.ch4Kg,
    thrustN: body.thrust_n ?? body.thrustN,
    ispS: body.isp_s ?? body.ispS,
  };
}

export function mountRoutes(app, { stage, store, reads, auth, visitor, player, limit, parse }) {
  const manager = getFlightManager(stage, { store });

  const read = (kind, fn) => [
    visitor,
    limit('worldRead'),
    (req, res) => reads.run(req, () => res.set('Cache-Control', 'no-store').json(fn(req, res)), kind),
  ];
  const write = [auth, limit('worldWrite'), parse, auth];

  app.get('/api/v3/flights', ...read('things', (req) => {
    if (!manager) throw new ApiError(404, 'world_off');
    const site = req.query.site !== undefined ? siteName(req.query.site) : null;
    manager.tickFlights();
    const flights = manager.listActiveFlights(site);
    return {
      site: site ?? 'all',
      time: stage.time(),
      active_count: flights.length,
      flights,
    };
  }));

  app.post('/api/v3/flights/plan', visitor, limit('worldRead'), parse, (req, res) => {
    reads.run(req, () => {
      const input = normalizePlanBody(req.body ?? {});
      if (input.flyerId) {
        if (!manager) throw new ApiError(404, 'world_off');
        manager.tickFlights();
        return res.set('Cache-Control', 'no-store').json(manager.planFlight(input));
      }
      return res.set('Cache-Control', 'no-store').json(planFlightTrajectory(input));
    }, 'things');
  });

  app.post('/api/v3/flights/launch', ...write, async (req, res) => {
    if (!manager) throw new ApiError(404, 'world_off');
    if (stage.mode !== 'open') throw new ApiError(403, 'founder_only');
    const body = req.body ?? {};
    const flyerId = body.flyer_id ?? body.flyerId;
    const toSite = body.to_site ?? body.toSite;
    const toPos = body.to_pos ?? body.toPos;
    const caller = player(res);
    manager.tickFlights();
    await manager.prepareLaunch?.({ owner: caller, flyerId });
    const flight = manager.launch({
      owner: caller,
      flyerId,
      toSite,
      toPos,
    });
    res.status(201).json(flight);
  });

  app.post('/api/v3/flights/refuel', ...write, (req, res) => {
    if (!manager) throw new ApiError(404, 'world_off');
    if (stage.mode !== 'open') throw new ApiError(403, 'founder_only');
    const body = req.body ?? {};
    const flyerId = body.flyer_id ?? body.flyerId;
    const sourceId = body.source_id ?? body.sourceId;
    const lox_kg = body.lox_kg ?? 0;
    const ch4_kg = body.ch4_kg ?? 0;
    manager.tickFlights();
    const result = manager.refuel({
      owner: player(res),
      flyerId,
      sourceId,
      lox_kg,
      ch4_kg,
    });
    res.json(result);
  });

  app.get('/api/v3/flyers/:id', ...read('machine', (req) => {
    if (!manager) throw new ApiError(404, 'world_off');
    manager.tickFlights();
    return manager.getFlyerSummary(req.params.id);
  }));

  app.post('/api/v3/flyers/:id/cargo', ...write, (req, res) => {
    if (!manager) throw new ApiError(404, 'world_off');
    if (stage.mode !== 'open') throw new ApiError(403, 'founder_only');
    const body = req.body ?? {};
    const action = body.action ?? 'load';
    manager.tickFlights();
    if (action === 'load') {
      return res.json(manager.loadCargo({
        owner: player(res),
        flyerId: req.params.id,
        sourceId: body.source_id ?? body.sourceId ?? null,
        cargo: body.cargo,
      }));
    }
    if (action === 'unload') {
      return res.json(manager.unloadCargo({
        owner: player(res),
        flyerId: req.params.id,
        targetId: body.target_id ?? body.targetId ?? null,
        cargo: body.cargo ?? null,
      }));
    }
    throw refusal(400, 'bad_input', { field: 'action', reason: 'expected "load" or "unload"' });
  });
}

export function registerMcpTools({ tool, arg, stage, store = null, reads, rate, req, player }) {
  const manager = getFlightManager(stage, { store });
  if (!manager) return;

  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const read = (kind, fn) => (args) => {
    rate('worldRead', req, player);
    return reads ? reads.run(req, () => result(fn(args)), kind) : result(fn(args));
  };
  const write = (fn) => async (args) => {
    if (!player) throw new ApiError(401, 'auth_required');
    if (stage.mode !== 'open') throw new ApiError(403, 'founder_only');
    rate('worldWrite', req, player);
    return result(await fn(player, args));
  };

  const siteOpt = (desc) => arg(z.enum(SITES), desc, { check: z.string() });
  const posArg = (desc, required = false) => arg(z.array(z.number()).length(2), desc, { required, check: z.array(z.number()) });
  const nonNeg = (desc) => arg(z.number().min(0), desc, { check: z.number() });

  tool(
    'flights_list',
    'List active methalox flyer flights, live altitudes, velocities, phases (ascent/coast/landing), plume throttles, and trajectory arcs.',
    {
      site: siteOpt('Optional Mars site filter: jezero or korolev'),
    },
    read('things', ({ site }) => {
      if (site !== undefined) siteName(site);
      manager.tickFlights();
      const flights = manager.listActiveFlights(site ?? null);
      return {
        site: site ?? 'all',
        time: stage.time(),
        active_count: flights.length,
        flights,
      };
    }),
  );

  tool(
    'flight_plan',
    'Dry-run Tsiolkovsky delta-v, O/F=3.5 methalox propellant burn, Mars TWR, and ballistic trajectory quote for a local hop or Jezero <-> Korolev transit.',
    {
      flyer_id: arg(z.string(), 'Optional flyer thing ID to quote using its live state and tanks'),
      from_site: siteOpt('Departure site (jezero or korolev); inferred from flyer_id if given'),
      from_pos: posArg('Departure [x, z] in metres; inferred from flyer_id if given'),
      to_site: siteOpt('Destination site (jezero or korolev); defaults to departure site'),
      to_pos: posArg('Destination [x, z] in metres', true),
      dry_mass_kg: nonNeg('Dry mass in kg (required if flyer_id is omitted)'),
      cargo_kg: nonNeg('Cargo mass in kg (optional override)'),
      lox_kg: nonNeg('Available LOX in kg (optional override)'),
      ch4_kg: nonNeg('Available LCH4 in kg (optional override)'),
      thrust_n: nonNeg('Total engine thrust in Newtons (required if flyer_id is omitted)'),
      isp_s: nonNeg('Specific impulse in seconds, <= 380 s (required if flyer_id is omitted)'),
    },
    read('things', (args) => {
      manager.tickFlights();
      return manager.planFlight(normalizePlanBody(args));
    }),
  );

  if (stage.mode === 'open') {
    tool(
      'flyer_refuel',
      'Transfer liquid oxygen (O2) and/or liquid methane (CH4) from an owned refinery or tank at the same site into an owned flyer with strict mass conservation.',
      {
        flyer_id: arg(z.string(), 'Owned flyer thing ID', { required: true }),
        source_id: arg(z.string(), 'Owned refinery, tank, or flyer thing ID at the same site supplying O2/CH4', { required: true }),
        lox_kg: nonNeg('Liquid oxygen (O2) mass to transfer in kg'),
        ch4_kg: nonNeg('Liquid methane (CH4) mass to transfer in kg'),
      },
      write((owner, { flyer_id, source_id, lox_kg, ch4_kg }) => {
        manager.tickFlights();
        return manager.refuel({
          owner,
          flyerId: flyer_id,
          sourceId: source_id,
          lox_kg: lox_kg ?? 0,
          ch4_kg: ch4_kg ?? 0,
        });
      }),
      false,
    );

    tool(
      'flight_launch',
      'Launch an owned methalox flyer on a closed-form local hop or Jezero <-> Korolev suborbital transit. Validates TWR >= 1.25, landing legs, destination bounds, and O/F=3.5 propellant.',
      {
        flyer_id: arg(z.string(), 'Owned flyer thing ID', { required: true }),
        to_site: siteOpt('Destination Mars site (jezero or korolev); defaults to current site'),
        to_pos: posArg('Destination [x, z] in metres within destination site bounds', true),
      },
      write(async (owner, { flyer_id, to_site, to_pos }) => {
        manager.tickFlights();
        await manager.prepareLaunch?.({ owner, flyerId: flyer_id });
        return manager.launch({
          owner,
          flyerId: flyer_id,
          toSite: to_site,
          toPos: to_pos,
        });
      }),
      false,
    );
  }
}

export function attachUpgrade(_server, { stage, store } = {}) {
  const manager = getFlightManager(stage, { store });
  if (!manager) return () => {};
  const timer = setInterval(() => {
    try { manager.tickFlights(); } catch (err) { console.error('orch4 flight tick:', err); }
  }, 1000);
  timer.unref?.();
  const handle = { timer, stage };
  activeTimers.add(handle);
  return () => {
    clearInterval(timer);
    activeTimers.delete(handle);
  };
}

export async function close(targetStage = null) {
  for (const handle of [...activeTimers]) {
    if (targetStage && handle.stage !== targetStage) continue;
    clearInterval(handle.timer);
    activeTimers.delete(handle);
  }
  if (targetStage) {
    managers.delete(targetStage);
  }
}
