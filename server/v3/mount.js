// Lead-owned V3 server mount hub (M5).
// Mounted once in `server/api.js` (HTTP routes), `server/mcp.js` (MCP tools),
// and `server/index.js` (WebSocket upgrade + graceful shutdown).
// Each orchestrator owns ONLY its own `server/v3/orch*.js` file.

import * as orch1Export from './orch1-export.js';
import * as orch2Physics from './orch2-physics.js';
import * as orch3Thermal from './orch3-thermal.js';
import * as orch4Flights from './orch4-flights.js';

const MODULES = [orch1Export, orch2Physics, orch3Thermal, orch4Flights];

/** MCP tool names from V3 modules that mutate state (charged as writes in `server/mcp.js`). */
export function v3McpWriteNames() {
  const names = [];
  for (const mod of MODULES) {
    if (Array.isArray(mod.MCP_WRITES)) names.push(...mod.MCP_WRITES);
  }
  return names;
}

/** Mount V3 HTTP routes on Express `app`. Called once from `server/api.js`. */
export function mountV3Api(app, ctx) {
  for (const mod of MODULES) {
    mod.mountRoutes?.(app, ctx);
  }
}

/** Register V3 MCP tools on an MCP request server. Called once from `server/mcp.js`. */
export function registerV3McpTools(ctx) {
  for (const mod of MODULES) {
    mod.registerMcpTools?.(ctx);
  }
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
  return async () => {
    for (const fn of cleanups) {
      try { await fn(); } catch (err) { console.error('v3 cleanup:', err); }
    }
    for (const mod of MODULES) {
      try { await mod.close?.(); } catch (err) { console.error('v3 module close:', err); }
    }
  };
}
