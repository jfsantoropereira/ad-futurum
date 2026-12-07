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
import { ApiError, SITES, refusal } from '../input.js';
import { sha256 } from '../auth.js';
import { actuatedJoints } from '../../shared/v3/contract.js';
import {
  CONTROL_MODES,
  CTRL_FRAME_BYTES,
  PHYSICS_DEFAULTS,
  SUPPORTED_ARCHS,
  WORKER_PROTOCOL_VERSION,
  decodeControlFrame,
} from '../../shared/v3/worker-protocol.js';
import { createPhysicsBridge, isProvingId } from '../physics-bridge.js';

export const MCP_WRITES = ['machine_control_mode'];

const OBS_FRAME_BYTES = 380;
const POSE_BACKPRESSURE_BYTES = 65_536;
// `/ws/v3/ctrl/:id` is the proving ground's alias of `/ws/v3/control/:id`; Mars machines use `control`.
const CONTROL_PATH_RE = /^\/ws\/v3\/(control|ctrl)\/([^/?#]+)\/?$/;
const POSE_PATH_RE = /^\/ws\/v3\/poses\/([^/?#]+)\/?$/;
const TOKEN_RE = /^(adf[skt]_[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/;

// Per-stage bridge instances (isolated per server / test harness, mirroring server/econ/routes.js).
const bridgesByStage = new WeakMap();
const activeBridges = new Set();

export function getPhysicsBridge(stage) {
  return stage ? bridgesByStage.get(stage) ?? null : null;
}

// The bridge drives the world's `adf/1` program steps (go_to, dig, dump, grade) in live
// bubbles: the world never moves those machines kinematically.
function driveWorldPrograms(stage, bridge) {
  if (stage?.v3 && typeof stage.v3.registerPhysicsDriver === 'function' && typeof bridge?.attachProgramDriver === 'function') {
    bridge.attachProgramDriver();
  }
  return bridge;
}

export function attachPhysicsBridge(stage, bridge) {
  if (!stage || !bridge) return bridge;
  bridgesByStage.set(stage, bridge);
  activeBridges.add(bridge);
  return driveWorldPrograms(stage, bridge);
}

function ensureBridge({ stage, store, env, bridge }) {
  if (bridge) return attachPhysicsBridge(stage, bridge);
  if (stage && bridgesByStage.has(stage)) return bridgesByStage.get(stage);
  const created = createPhysicsBridge({ stage, store, env });
  if (stage) bridgesByStage.set(stage, created);
  activeBridges.add(created);
  return driveWorldPrograms(stage, created);
}

// Driving machines live is an open-world action; in founder mode the world belongs to the founder's plan.
function requireOpenWorld(stage) {
  if (stage?.mode !== 'open') {
    throw refusal(409, 'founder_mode', { reason: 'live machine control opens with the open world' });
  }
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
  if (snap.thing?.kind && snap.thing.kind !== 'machine') {
    throw new ApiError(409, 'not_machine');
  }
  if (snap.thing?.inFlight || snap.state?.in_flight) {
    throw new ApiError(409, 'in_flight');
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

function describeMlEndpoint(bridge, stage, machineId, snap = null, store = null) {
  const s = snap ?? (() => {
    try { return stage?.v3?.getMachineSnapshot?.(machineId) ?? null; } catch { return null; }
  })();
  const site = s?.siteId ?? bridge.getBubbleForMachine(machineId)?.site ?? 'jezero';
  const bubble = bridge.getBubbleForMachine(machineId);
  let design = s?.spec?.design ?? null;
  if (!design && s?.thing?.design_id && store && typeof store.design === 'function') {
    try {
      const row = store.design(s.thing.design_id, s.thing.owner?.id);
      if (row?.json) {
        const parsed = typeof row.json === 'string' ? JSON.parse(row.json) : row.json;
        if (parsed?.format === 'adf/1') design = parsed;
      }
    } catch { /* ignore */ }
  }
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
    requireOpenWorld(stage);
    const machineId = req.params.id;
    const body = req.body ?? {};
    const mode = body?.mode;
    if (typeof mode !== 'string' || !CONTROL_MODES.includes(mode)) {
      throw new ApiError(400, 'invalid_control_mode');
    }
    const opts = sanitizeControlModeBody(body);
    const snap = lookupMachineAndVerifyOwner(stage, machineId, caller);
    try {
      const updated = await bridge.setControlMode(machineId, mode, { site: snap.siteId, ...opts });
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
  const { tool, arg, stage, store, reads, rate, req, player } = ctx;
  if (!stage?.enabled || !stage?.v3) return;
  const bridge = getPhysicsBridge(stage);
  if (!bridge) return;

  const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const read = (kind, fn) => (args) => {
    rate?.('worldRead', req, player);
    return reads ? reads.run(req, () => result(fn(args)), kind) : result(fn(args));
  };

  tool(
    'bubble_status',
    'Inspect active V3 MuJoCo physics bubbles and the connected x86_64 / arm64 physics worker fleet.',
    {
      site: arg(z.enum(SITES), 'Optional Mars site filter: jezero or korolev', { check: z.string() }),
    },
    read('machines', ({ site }) => bridge.status(site ?? null)),
    true,
  );

  if (stage.mode === 'open') {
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
        requireOpenWorld(stage);
        rate?.('worldWrite', req, player);
        const opts = sanitizeControlModeBody({ mode, waypoint, dig });
        const snap = lookupMachineAndVerifyOwner(stage, id, player);
        const updated = await bridge.setControlMode(id, mode, { site: snap.siteId, ...opts });
        return result(updated);
      },
      false,
    );
  }

  tool(
    'machine_ml_endpoint',
    'Return the external ML 50 Hz binary control WebSocket path (/ws/v3/control/:machineId), separate 20 Hz pose stream path (/ws/v3/poses/:site), 88-byte frame spec, and actuator slot mapping for a machine.',
    {
      id: arg(z.string(), 'Machine ID from machines_list', { required: true }),
    },
    read('machines', ({ id }) => describeMlEndpoint(bridge, stage, id, null, store)),
    true,
  );
}

const MAX_CTRL_SOCKETS_PER_MACHINE = 4;
const MAX_POSE_SOCKETS_PER_SITE = 128;

// Same keys as MANUAL_COMMAND_KEYS in physics-worker/bubble.py. `scoop_curl` is an alias of
// `scoop_pitch`; `dig` and `brake` are on/off (booleans become 1 / 0).
export const MANUAL_KEYS = ['throttle', 'steer', 'arm_pitch', 'scoop_pitch', 'scoop_curl', 'dig', 'brake'];

function sanitizeManual(manual) {
  if (!manual || typeof manual !== 'object' || Array.isArray(manual)) {
    throw new Error('bad_manual_command');
  }
  const safeManual = {};
  for (const k of MANUAL_KEYS) {
    if (manual[k] !== undefined) {
      const raw = manual[k];
      if (typeof raw !== 'number' && typeof raw !== 'boolean') throw new Error(`bad_manual_${k}`);
      const v = Number(raw);
      if (!Number.isFinite(v)) throw new Error(`non_finite_manual_${k}`);
      safeManual[k] = v;
    }
  }
  return safeManual;
}

export function sanitizeControlJson(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    throw new Error('control_json_must_be_object');
  }
  // SECURITY (C2): Never forward `machine_id` or arbitrary keys from client JSON.
  if (msg.manual !== undefined) {
    return { manual: sanitizeManual(msg.manual) };
  }
  if (msg.waypoint !== undefined) {
    if (!Array.isArray(msg.waypoint) || msg.waypoint.length !== 2
      || !msg.waypoint.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new Error('bad_waypoint');
    }
    const out = { waypoint: [Number(msg.waypoint[0]), Number(msg.waypoint[1])] };
    if (msg.dig !== undefined) out.dig = Boolean(msg.dig);
    return out;
  }
  throw new Error('unsupported_control_json');
}

const CONTROL_MODE_BODY_KEYS = new Set(['mode', 'waypoint', 'dig', 'manual', 'arch']);

/**
 * Allowlist a control-mode request (HTTP body or MCP args) into setControlMode options,
 * with the same rules as WS control JSON. Throws a 400 refusal naming the field at fault.
 */
export function sanitizeControlModeBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw refusal(400, 'bad_input', { reason: 'expected a JSON object' });
  }
  for (const k of Object.keys(body)) {
    if (!CONTROL_MODE_BODY_KEYS.has(k)) throw refusal(400, 'bad_input', { field: k, reason: 'unknown field' });
  }
  const out = {};
  const wrap = (field, fn) => {
    try { return fn(); } catch (err) {
      throw refusal(400, 'bad_input', { field, reason: String(err?.message ?? err) });
    }
  };
  if (body.dig !== undefined && typeof body.dig !== 'boolean') {
    throw refusal(400, 'bad_input', { field: 'dig', reason: 'expected true or false' });
  }
  if (body.waypoint !== undefined) {
    Object.assign(out, wrap('waypoint', () => sanitizeControlJson({ waypoint: body.waypoint, dig: body.dig })));
  } else if (body.dig !== undefined) {
    out.dig = body.dig;
  }
  if (body.manual !== undefined) {
    out.manual = wrap('manual', () => sanitizeManual(body.manual));
  }
  if (body.arch !== undefined) {
    if (!SUPPORTED_ARCHS.includes(body.arch)) {
      throw refusal(400, 'bad_input', { field: 'arch', reason: `expected ${SUPPORTED_ARCHS.join(' or ')}` });
    }
    out.arch = body.arch;
  }
  return out;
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
  const controlWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4096 });
  const poseWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 });
  const ctrlByMachine = new Map();
  const poseBySite = new Map();

  const trackAdd = (map, key, ws) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(ws);
    return set;
  };
  const trackDel = (map, key, ws) => {
    const set = map.get(key);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) map.delete(key);
  };

  controlWss.on('connection', async (ws, _req, meta) => {
    const { machineId } = meta;
    trackAdd(ctrlByMachine, machineId, ws);
    let workerHandle = null;
    let closed = false;

    const cleanup = () => {
      closed = true;
      trackDel(ctrlByMachine, machineId, ws);
      if (workerHandle) {
        workerHandle.close();
        workerHandle = null;
      }
    };
    // M11: Attach close/error handlers BEFORE awaiting attachControlClient so disconnects during await never leak!
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    if (meta.proving) {
      // A proving bubble's machine: JSON drive commands only, and the session ends with the bubble.
      try {
        workerHandle = bridge.attachProvingControl(machineId, {
          onClose: (reason, opts = {}) => {
            workerHandle = null;
            if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
              ws.close(Number.isInteger(opts?.code) ? opts.code : 1000, String(reason || 'proving_closed').slice(0, 120));
            }
          },
        });
      } catch (err) {
        cleanup();
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1013, String(err?.message ?? 'proving_closed').slice(0, 120));
        return;
      }
    } else try {
      const handle = await bridge.attachControlClient(machineId, (obsBytes) => {
        if (ws.readyState === ws.OPEN && ws.bufferedAmount < POSE_BACKPRESSURE_BYTES) {
          ws.send(obsBytes, { binary: true });
        }
      }, {
        // The worker's control socket went away: end the client's socket too.
        onClose: (reason, opts = {}) => {
          workerHandle = null;
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            const closeCode = Number.isInteger(opts?.code) && opts.code >= 1000 && opts.code <= 4999 ? opts.code : 1011;
            ws.close(closeCode, String(reason || 'worker_closed').slice(0, 120));
          }
        },
      });
      if (closed || ws.readyState !== ws.OPEN) {
        handle.close();
        return;
      }
      workerHandle = handle;
    } catch (err) {
      cleanup();
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        ws.close(1013, String(err?.message ?? 'worker_unavailable').slice(0, 120));
      }
      return;
    }

    ws.on('message', (data, isBinary) => {
      if (!workerHandle) return;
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
          const safe = sanitizeControlJson(msg);
          workerHandle.sendJson?.(safe);
        }
      } catch (err) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', error: String(err?.message ?? 'bad_control_frame') }));
        }
      }
    });
  });

  poseWss.on('connection', (ws, _req, meta) => {
    const { site } = meta;
    trackAdd(poseBySite, site, ws);
    const unsubscribe = bridge.subscribeSitePoses(site, (poseFrame) => {
      if (ws.readyState !== ws.OPEN) return;
      // Drop stale pose frames for slow browser clients instead of building latency
      if (ws.bufferedAmount > POSE_BACKPRESSURE_BYTES) return;
      ws.send(JSON.stringify(poseFrame));
      if (poseFrame?.type === 'proving_closed') ws.close(1000, 'proving_closed');
    });
    const cleanup = () => {
      trackDel(poseBySite, site, ws);
      unsubscribe();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const onUpgrade = (req, socket, head) => {
    try {
      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://localhost');
      } catch {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }

      const ctrlMatch = CONTROL_PATH_RE.exec(urlObj.pathname);
      if (ctrlMatch) {
        let machineId;
        try {
          machineId = decodeURIComponent(ctrlMatch[2]);
        } catch {
          rejectUpgrade(socket, 400, 'Bad Request');
          return;
        }
        // A live proving-ground session (server/v3/proving.js): its unguessable bubble id is the
        // capability, so a browser or spectator may drive it in any world mode. It is never a
        // Mars machine, and nothing it does is settled to the world.
        if (isProvingId(machineId)) {
          if (!bridge.provingBubbles?.has(machineId)) {
            rejectUpgrade(socket, 404, 'Not Found');
            return;
          }
          if ((ctrlByMachine.get(machineId)?.size ?? 0) >= MAX_CTRL_SOCKETS_PER_MACHINE) {
            rejectUpgrade(socket, 429, 'Too Many Connections');
            return;
          }
          controlWss.handleUpgrade(req, socket, head, (ws) => {
            controlWss.emit('connection', ws, req, { machineId, proving: true });
          });
          return;
        }
        // Mars machines keep `/ws/v3/control/` and every check below.
        if (ctrlMatch[1] !== 'control') {
          rejectUpgrade(socket, 404, 'Not Found');
          return;
        }
        if (stage?.mode !== 'open') {
          rejectUpgrade(socket, 409, 'Founder Mode');
          return;
        }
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
        if ((ctrlByMachine.get(machineId)?.size ?? 0) >= MAX_CTRL_SOCKETS_PER_MACHINE) {
          rejectUpgrade(socket, 429, 'Too Many Connections');
          return;
        }
        controlWss.handleUpgrade(req, socket, head, (ws) => {
          controlWss.emit('connection', ws, req, { machineId, player: auth.player });
        });
        return;
      }

      const poseMatch = POSE_PATH_RE.exec(urlObj.pathname);
      if (poseMatch) {
        let site;
        try {
          site = decodeURIComponent(poseMatch[1]);
        } catch {
          rejectUpgrade(socket, 400, 'Bad Request');
          return;
        }
        const validSites = stage?.v3?.siteIds?.() ?? SITES;
        const proving = isProvingId(site);
        if (proving ? !bridge.provingBubbles?.has(site) : !validSites.includes(site)) {
          rejectUpgrade(socket, 404, 'Unknown Site');
          return;
        }
        if ((poseBySite.get(site)?.size ?? 0) >= MAX_POSE_SOCKETS_PER_SITE) {
          rejectUpgrade(socket, 429, 'Too Many Connections');
          return;
        }
        poseWss.handleUpgrade(req, socket, head, (ws) => {
          poseWss.emit('connection', ws, req, { site });
        });
        return;
      }

      // C1: Destroy unmatched upgrade sockets so they cannot leak open forever.
      rejectUpgrade(socket, 404, 'Not Found');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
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

/**
 * Close physics bridges. With a stage, only that stage's bridge (so one test harness or
 * server never closes another's); with none, every bridge this module knows (server shutdown).
 */
export async function close(stage) {
  let list;
  if (stage) {
    const bridge = bridgesByStage.get(stage);
    if (!bridge) return;
    bridgesByStage.delete(stage);
    activeBridges.delete(bridge);
    list = [bridge];
  } else {
    list = [...activeBridges];
    activeBridges.clear();
  }
  for (const bridge of list) {
    try { await bridge.close(); } catch { /* ignore */ }
  }
}
