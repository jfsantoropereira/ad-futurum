// Orchestrator 2 (Persistent Mars Physics Bubbles & External ML Control) server module.
// Owned exclusively by Orch 2 (`feat/mars-mujoco-physics-worker`).
//
// Mounts:
//   - HTTP:
//       GET  /api/v3/bubbles
//       POST /api/v3/machines/:id/control-mode
//       GET  /api/v3/machines/:id/replay
//   - WebSockets (TWO separate WebSocketServer instances — NEVER shared!):
//       /ws/v3/control/:machineId  (50 Hz authenticated 88 B binary control + 380 B obs)
//       /ws/v3/poses/:site         (20 Hz lightweight WebGL pose fan-out)
//   - MCP tools:
//       bubble_status, machine_control_mode, machine_ml_endpoint

import { z } from 'zod';
import { WebSocketServer } from 'ws';
import { ApiError, SITES } from '../input.js';
import { sha256 } from '../auth.js';
import { actuatedJoints } from '../../shared/v3/contract.js';
import {
  CONTROL_MODES,
  CTRL_FRAME_BYTES,
  PHYSICS_DEFAULTS,
  WORKER_PROTOCOL_VERSION,
  decodeControlFrame,
} from '../../shared/v3/worker-protocol.js';
import { createPhysicsBridge } from '../physics-bridge.js';

export const MCP_WRITES = ['machine_control_mode'];

const OBS_FRAME_BYTES = 380;
const POSE_BACKPRESSURE_BYTES = 65_536;
const CONTROL_PATH_RE = /^\/ws\/v3\/control\/([^/?#]+)\/?$/;
const POSE_PATH_RE = /^\/ws\/v3\/poses\/([^/?#]+)\/?$/;
const TOKEN_RE = /^(adf[skt]_[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/;

// Per-stage bridge instances (isolated per server / test harness, mirroring server/econ/routes.js).
const bridgesByStage = new WeakMap();
const activeBridges = new Set();

export function getPhysicsBridge(stage) {
  return stage ? bridgesByStage.get(stage) ?? null : null;
}

export function attachPhysicsBridge(stage, bridge) {
  if (!stage || !bridge) return bridge;
  bridgesByStage.set(stage, bridge);
  activeBridges.add(bridge);
  return bridge;
}

function ensureBridge({ stage, store, env, bridge }) {
  if (bridge) return attachPhysicsBridge(stage, bridge);
  if (stage && bridgesByStage.has(stage)) return bridgesByStage.get(stage);
  const created = createPhysicsBridge({ stage, store, env });
  if (stage) bridgesByStage.set(stage, created);
  activeBridges.add(created);
  return created;
}

function lookupMachineAndVerifyOwner(stage, machineId, caller) {
  if (!stage?.v3 || typeof stage.v3.getMachineSnapshot !== 'function') {
    throw new ApiError(404, 'world_off');
  }
  let snap;
  try {
    snap = stage.v3.getMachineSnapshot(machineId);
  } catch {
    throw new ApiError(404, 'not_found');
  }
  if (caller && snap.thing?.owner?.id && snap.thing.owner.id !== caller.id) {
    throw new ApiError(403, 'not_owner');
  }
  return snap;
}

function authenticateUpgradeRequest(store, req, urlObj) {
  if (!store || typeof store.credential !== 'function') return null;
  let token = null;
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string') {
    const m = /^Bearer +(\S+)$/i.exec(authHeader);
    if (m && TOKEN_RE.test(m[1])) token = m[1];
  }
  if (!token) {
    const qToken = urlObj.searchParams.get('token');
    if (qToken && TOKEN_RE.test(qToken)) token = qToken;
  }
  if (!token) return null;
  return store.credential(token, sha256(token), Date.now()) || null;
}

function rejectUpgrade(socket, statusCode, message) {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${message}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}\r\n`
    );
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

function describeMlEndpoint(bridge, stage, machineId, snap = null) {
  const s = snap ?? (() => {
    try { return stage?.v3?.getMachineSnapshot?.(machineId) ?? null; } catch { return null; }
  })();
  const site = s?.siteId ?? bridge.getBubbleForMachine(machineId)?.site ?? 'jezero';
  const bubble = bridge.getBubbleForMachine(machineId);
  const design = s?.spec?.design ?? null;
  const joints = design ? actuatedJoints(design).map((j, idx) => ({
    slot: idx,
    joint_id: j.id,
    type: j.type,
    mode: j.actuator?.mode,
    power_w: j.actuator?.power_w,
    max_effort: j.actuator?.max_effort ?? null,
  })) : [];

  return {
    machine_id: machineId,
    site,
    control_mode: bridge.getControlMode(machineId),
    bubble: bubble ? {
      bubble_id: bubble.bubble_id,
      arch: bubble.arch,
      status: bubble.status,
      worker_id: bubble.worker_id,
    } : null,
    ws_control_path: `/ws/v3/control/${encodeURIComponent(machineId)}`,
    ws_pose_path: `/ws/v3/poses/${encodeURIComponent(site)}`,
    protocol: {
      version: WORKER_PROTOCOL_VERSION,
      separate_pose_socket: true,
      control_hz: PHYSICS_DEFAULTS.control_hz,
      pose_hz: PHYSICS_DEFAULTS.pose_hz,
      lidar_hz: PHYSICS_DEFAULTS.lidar_hz,
      lidar_rays: PHYSICS_DEFAULTS.lidar_rays,
      deadman_ms: PHYSICS_DEFAULTS.deadman_ms,
      ctrl_frame_bytes: CTRL_FRAME_BYTES,
      obs_frame_bytes: OBS_FRAME_BYTES,
      units: 'SI (radians, rad/s, N*m, m, m/s, N)',
      frame: 'ADF Y-up (+X east, +Y up, +Z south), quaternions [w, x, y, z]',
    },
    actuators: joints,
  };
}

export function mountRoutes(app, ctx) {
  const { stage, store, env, auth, visitor, player, limit, parse, reads } = ctx;
  const bridge = ensureBridge({ stage, store, env, bridge: ctx.bridge });

  const readWrap = (kind, fn) => [
    ...(visitor ? [visitor] : []),
    ...(limit ? [limit('worldRead')] : []),
    (req, res) => {
      const run = () => res.set('Cache-Control', 'no-store').json(fn(req, res));
      return reads ? reads.run(req, run, kind) : run();
    },
  ];

  // GET /api/v3/bubbles — active bubbles & multi-host worker fleet status
  app.get('/api/v3/bubbles', ...readWrap('machines', (req) => {
    const site = typeof req.query.site === 'string' && req.query.site ? req.query.site : null;
    if (site && !SITES.includes(site)) throw new ApiError(400, 'bad_site');
    return bridge.status(site);
  }));

  // POST /api/v3/machines/:id/control-mode — set stock_firmware | external_ws | manual_drive | brake_hold
  const writeMiddlewares = [
    ...(auth ? [auth] : []),
    ...(limit ? [limit('worldWrite')] : []),
    ...(parse ? [parse] : []),
    ...(auth ? [auth] : []),
  ];
  app.post('/api/v3/machines/:id/control-mode', ...writeMiddlewares, async (req, res) => {
    const caller = player ? player(res) : res.locals?.auth?.player;
    if (!caller) throw new ApiError(401, 'auth_required');
    const machineId = req.params.id;
    const body = req.body ?? {};
    const mode = body.mode;
    if (typeof mode !== 'string' || !CONTROL_MODES.includes(mode)) {
      throw new ApiError(400, 'invalid_control_mode');
    }
    const snap = lookupMachineAndVerifyOwner(stage, machineId, caller);
    try {
      const updated = await bridge.setControlMode(machineId, mode, {
        site: snap.siteId,
        waypoint: body.waypoint,
        dig: body.dig,
        manual: body.manual,
        arch: body.arch,
      });
      res.set('Cache-Control', 'no-store').json(updated);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const msg = String(err?.message ?? err);
      if (msg.includes('no_online_')) throw new ApiError(503, msg);
      if (msg.includes('arch_mismatch')) throw new ApiError(409, msg);
      throw new ApiError(400, msg);
    }
  });

  // GET /api/v3/machines/:id/replay — latest deterministic replay envelope metadata
  app.get('/api/v3/machines/:id/replay', ...readWrap('machines', (req) => {
    const machineId = req.params.id;
    const replay = bridge.getLatestReplay(machineId);
    if (!replay) throw new ApiError(404, 'no_replay_recorded');
    return replay;
  }));
}

export function registerMcpTools(ctx) {
  const { tool, arg, stage, reads, rate, req, player } = ctx;
  const bridge = getPhysicsBridge(stage);
  if (!bridge) return;

  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const read = (kind, fn) => (args) => {
    rate?.('worldRead', req, player);
    return reads ? reads.run(req, () => result(fn(args)), kind) : result(fn(args));
  };

  tool(
    'bubble_status',
    'Inspect active V3 MuJoCo physics bubbles and connected Linux x86_64 / Mac Mini arm64 worker fleet status.',
    {
      site: arg(z.enum(SITES), 'Optional Mars site filter: jezero or korolev', { check: z.string() }),
    },
    read('machines', ({ site }) => bridge.status(site ?? null)),
    true,
  );

  tool(
    'machine_control_mode',
    'Set a machine’s V3 physics control mode (stock_firmware, external_ws, manual_drive, or brake_hold) and wake its physics bubble if hibernated.',
    {
      id: arg(z.string(), 'Machine ID from machines_list', { required: true }),
      mode: arg(z.enum(CONTROL_MODES), `Control mode: ${CONTROL_MODES.join(', ')}`, { required: true, check: z.string() }),
      waypoint: arg(z.tuple([z.number(), z.number()]), 'Optional [x, z] target waypoint (metres) for stock_firmware', { check: z.array(z.number()) }),
      dig: arg(z.boolean(), 'Optional dig toggle for stock_firmware', { check: z.boolean() }),
    },
    async ({ id, mode, waypoint, dig }) => {
      if (!player) throw new ApiError(401, 'auth_required');
      rate?.('worldWrite', req, player);
      const snap = lookupMachineAndVerifyOwner(stage, id, player);
      const updated = await bridge.setControlMode(id, mode, {
        site: snap.siteId,
        waypoint,
        dig,
      });
      return result(updated);
    },
    false,
  );

  tool(
    'machine_ml_endpoint',
    'Return the external ML 50 Hz binary control WebSocket path (/ws/v3/control/:machineId), separate 20 Hz pose stream path (/ws/v3/poses/:site), 88-byte frame spec, and actuator slot mapping for a machine.',
    {
      id: arg(z.string(), 'Machine ID from machines_list', { required: true }),
    },
    read('machines', ({ id }) => describeMlEndpoint(bridge, stage, id)),
    true,
  );
}

/**
 * Attach TWO strictly separate WebSocketServer instances on the HTTP server:
 *   1. `controlWss` -> `/ws/v3/control/:machineId` (50 Hz authenticated binary ML control + obs)
 *   2. `poseWss`    -> `/ws/v3/poses/:site`        (20 Hz lightweight WebGL pose fan-out)
 */
export function attachUpgrade(server, ctx) {
  const { store, stage, env } = ctx;
  const bridge = ensureBridge({ stage, store, env, bridge: ctx.bridge });

  // Dedicated, completely separate WS servers — NEVER share a socket between control and poses!
  const controlWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const poseWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  controlWss.on('connection', async (ws, _req, meta) => {
    const { machineId } = meta;
    let workerHandle = null;
    try {
      workerHandle = await bridge.attachControlClient(machineId, (obsBytes) => {
        if (ws.readyState === ws.OPEN && ws.bufferedAmount < POSE_BACKPRESSURE_BYTES) {
          ws.send(obsBytes, { binary: true });
        }
      });
    } catch (err) {
      ws.close(1013, String(err?.message ?? 'worker_unavailable').slice(0, 120));
      return;
    }

    ws.on('message', (data, isBinary) => {
      try {
        if (isBinary) {
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          if (bytes.byteLength !== CTRL_FRAME_BYTES) {
            ws.send(JSON.stringify({ type: 'error', error: `expected_${CTRL_FRAME_BYTES}_bytes` }));
            return;
          }
          // Validate version byte and framing before forwarding
          decodeControlFrame(bytes);
          workerHandle.sendControlFrame(bytes);
        } else {
          const text = typeof data === 'string' ? data : data.toString('utf8');
          const msg = JSON.parse(text);
          workerHandle.sendJson?.(msg);
        }
      } catch (err) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', error: String(err?.message ?? 'bad_control_frame') }));
        }
      }
    });

    const cleanup = () => {
      if (workerHandle) {
        workerHandle.close();
        workerHandle = null;
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  poseWss.on('connection', (ws, _req, meta) => {
    const { site } = meta;
    const unsubscribe = bridge.subscribeSitePoses(site, (poseFrame) => {
      if (ws.readyState !== ws.OPEN) return;
      // Drop stale pose frames for slow browser clients instead of building latency
      if (ws.bufferedAmount > POSE_BACKPRESSURE_BYTES) return;
      ws.send(JSON.stringify(poseFrame));
    });
    ws.on('close', unsubscribe);
    ws.on('error', unsubscribe);
  });

  const onUpgrade = (req, socket, head) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://localhost');
    } catch {
      return;
    }

    const ctrlMatch = CONTROL_PATH_RE.exec(urlObj.pathname);
    if (ctrlMatch) {
      const machineId = decodeURIComponent(ctrlMatch[1]);
      const auth = authenticateUpgradeRequest(store, req, urlObj);
      if (!auth?.player) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      try {
        lookupMachineAndVerifyOwner(stage, machineId, auth.player);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 404;
        rejectUpgrade(socket, status, err?.message || 'Forbidden');
        return;
      }
      controlWss.handleUpgrade(req, socket, head, (ws) => {
        controlWss.emit('connection', ws, req, { machineId, player: auth.player });
      });
      return;
    }

    const poseMatch = POSE_PATH_RE.exec(urlObj.pathname);
    if (poseMatch) {
      const site = decodeURIComponent(poseMatch[1]);
      const validSites = stage?.v3?.siteIds?.() ?? SITES;
      if (!validSites.includes(site)) {
        rejectUpgrade(socket, 404, 'Unknown Site');
        return;
      }
      poseWss.handleUpgrade(req, socket, head, (ws) => {
        poseWss.emit('connection', ws, req, { site });
      });
    }
  };

  server.on('upgrade', onUpgrade);

  return async () => {
    server.off('upgrade', onUpgrade);
    for (const client of controlWss.clients) {
      try { client.close(1001, 'server_closing'); } catch { /* ignore */ }
    }
    for (const client of poseWss.clients) {
      try { client.close(1001, 'server_closing'); } catch { /* ignore */ }
    }
    await Promise.all([
      new Promise((r) => controlWss.close(() => r())),
      new Promise((r) => poseWss.close(() => r())),
    ]);
  };
}

export async function close() {
  const list = [...activeBridges];
  activeBridges.clear();
  for (const bridge of list) {
    try { await bridge.close(); } catch { /* ignore */ }
  }
}
