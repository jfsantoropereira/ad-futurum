// Orchestrator 3 (Structural & Mars Thermodynamics) server mount module.
// Owned exclusively by Orch 3 (`feat/structural-and-thermodynamics`).
//
// - Registers the V3 `'structural'` and `'thermal'` design pipeline stages on load.
// - Mounts HTTP routes:
//     GET /api/v3/sites/:site/thermal
//     GET /api/v3/machines/:id/thermal
// - Registers read-only MCP tools:
//     site_thermal, machine_thermal
// - Manages live `makeWorldThermal` instance lifecycle per world `stage`.

import { z } from 'zod';
import { SITES, siteName } from '../input.js';
import { makeWorldThermal } from '../world-thermal.js';
import '../../shared/sim/structural.js';
import '../../shared/sim/thermal.js';

export const MCP_WRITES = [];

const thermalByStage = new WeakMap();
const activeManagers = new Set();

const OFF_ROUTES = ['/api/v3/sites/:site/thermal', '/api/v3/machines/:id/thermal'];

export function getWorldThermal(stage) {
  return stage ? thermalByStage.get(stage) ?? null : null;
}

function ensureWorldThermal(stage, store = null) {
  let mgr = thermalByStage.get(stage);
  if (!mgr) {
    mgr = makeWorldThermal(stage, { store });
    thermalByStage.set(stage, mgr);
    activeManagers.add(mgr);
  }
  return mgr;
}

export function mountRoutes(app, ctx) {
  const { stage, store, visitor, limit, reads } = ctx ?? {};
  if (!stage?.enabled || !stage?.v3) {
    app.use(OFF_ROUTES, (_req, res) => res.status(404).json({ error: 'world_off' }));
    return;
  }

  const thermal = ensureWorldThermal(stage, store);
  const middlewares = [];
  if (visitor) middlewares.push(visitor);
  if (limit) middlewares.push(limit('worldRead'));

  const runRead = (kind, fn) => [...middlewares, (req, res) => {
    const exec = () => res.set('Cache-Control', 'no-store').json(fn(req, res));
    return reads ? reads.run(req, exec, kind) : exec();
  }];

  app.get('/api/v3/sites/:site/thermal', ...runRead('thermal', (req) => {
    const site = siteName(req.params.site);
    return thermal.siteThermal(site);
  }));

  app.get('/api/v3/machines/:id/thermal', ...runRead('thermal', (req) => {
    return thermal.machineThermal(req.params.id);
  }));
}

export function registerMcpTools(ctx) {
  const { tool, arg, stage, reads, rate, req, player } = ctx ?? {};
  if (!stage?.enabled || !stage?.v3 || typeof tool !== 'function' || typeof arg !== 'function') return;

  const thermal = ensureWorldThermal(stage);
  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const read = (kind, fn) => (args) => {
    rate?.('worldRead', req, player);
    return reads ? reads.run(req, () => result(fn(args)), kind) : result(fn(args));
  };

  tool(
    'site_thermal',
    'Read live Mars diurnal thermal ambient conditions (temperature, sky sink, solar irradiance, CO2 convection) and per-machine thermal telemetry at a site.',
    {
      site: arg(z.enum(SITES), 'Mars site: jezero or korolev', { required: true, check: z.string() }),
    },
    read('thermal', ({ site }) => thermal.siteThermal(siteName(site))),
    true,
  );

  tool(
    'machine_thermal',
    'Read live thermal state (temperature, survival heater draw, radiative/convective rejection, waste heat, proximity heat, throttling factor, and status) for a single Mars machine or structure.',
    {
      id: arg(z.string(), 'Thing ID from machines_list or site_things', { required: true }),
    },
    read('thermal', ({ id }) => thermal.machineThermal(id)),
    true,
  );
}

/**
 * Parse `ADF_THERMAL_AUTO` env value:
 * - `'on'` / `'all'` / `'true'` -> `{ enabled: true, sites: null }` (all sites)
 * - comma-separated valid site names (e.g. `'korolev'`) -> `{ enabled: true, sites: ['korolev'] }`
 * - empty / `'off'` / `'false'` / invalid -> `{ enabled: false, sites: [] }`
 */
export function parseThermalAutoSites(raw) {
  if (typeof raw !== 'string') return { enabled: false, sites: [] };
  const val = raw.trim().toLowerCase();
  if (!val || val === 'off' || val === 'false' || val === '0') {
    return { enabled: false, sites: [] };
  }
  if (val === 'on' || val === 'all' || val === 'true' || val === '1') {
    return { enabled: true, sites: null };
  }
  const sites = [...new Set(
    val.split(',').map((s) => s.trim()).filter((s) => SITES.includes(s)),
  )];
  return sites.length > 0 ? { enabled: true, sites } : { enabled: false, sites: [] };
}

export function isThermalAutoEnabledForSite(raw, siteId) {
  const cfg = parseThermalAutoSites(raw);
  if (!cfg.enabled) return false;
  return cfg.sites === null || cfg.sites.includes(siteId);
}

export function attachUpgrade(_server, ctx) {
  const { stage, store, env } = ctx ?? {};
  if (!stage?.enabled || !stage?.v3) return;
  const thermal = ensureWorldThermal(stage, store);
  // H5: Default auto-loop OFF until explicitly enabled via ADF_THERMAL_AUTO=on or site list (e.g. korolev).
  const cfg = parseThermalAutoSites(env?.ADF_THERMAL_AUTO);
  if (cfg.enabled) {
    thermal.start(undefined, cfg.sites);
  }
  return () => {
    thermal.stop();
    activeManagers.delete(thermal);
  };
}

export async function close() {
  for (const mgr of activeManagers) {
    mgr.stop();
  }
  activeManagers.clear();
}
