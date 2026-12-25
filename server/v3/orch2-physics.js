// Orchestrator 2 (Persistent Mars Physics Bubbles & External ML Control) server module.
// Owned exclusively by Orch 2 (`feat/mars-mujoco-physics-worker`).
//
// Mounts:
//   - HTTP:
//       GET  /api/v3/bubbles
//       POST /api/v3/machines/:id/control-mode
//       GET  /api/v3/machines/:id/replay
//       GET  /api/v3/machines/:id/telemetry
//       POST /api/v3/machines/:id/actuate
//       POST /api/v3/machines/:id/damping
//       POST /api/v3/machines/:id/control-program
//   - WebSockets (TWO separate WebSocketServer instances — NEVER shared!):
//       /ws/v3/control/:machineId  (50 Hz authenticated 88 B binary control + 380 B obs)
//       /ws/v3/poses/:site         (20 Hz lightweight WebGL pose fan-out)
//                                  (`?marks=1`: paced by the page's answers, pose-feed.js)
//   - MCP tools:
//       bubble_status, machine_control_mode, machine_ml_endpoint,
//       machine_telemetry, machine_actuate, machine_set_damping, machine_control_program

import { z } from 'zod';
import { WebSocketServer } from 'ws';
import { ApiError, SITES, refusal } from '../input.js';
import { sha256 } from '../auth.js';
import { actuatedJoints } from '../../shared/v3/contract.js';
import {
  ACTUATE_LIMITS,
  CONTROL_MODES,
  CONTROL_PROGRAM_FORMAT,
  CTRL_FRAME_BYTES,
  PHYSICS_DEFAULTS,
  SUPPORTED_ARCHS,
  WORKER_PROTOCOL_VERSION,
  decodeControlFrame,
  sanitizeActuateCommand,
  validateControlProgram,
} from '../../shared/v3/worker-protocol.js';
import { createPhysicsBridge, isProvingId } from '../physics-bridge.js';
import { createPoseFeed } from './pose-feed.js';

export const MCP_WRITES = ['machine_control_mode', 'machine_actuate', 'machine_set_damping', 'machine_control_program'];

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

/** A machine anyone may read: it exists and is a machine (spectators see everything). */
function lookupMachine(stage, machineId) {
  if (typeof machineId !== 'string' || !machineId) throw refusal(400, 'bad_input', { field: 'machine_id', reason: 'machine id required' });
  if (!stage?.v3 || typeof stage.v3.getMachineSnapshot !== 'function') throw new ApiError(404, 'world_off');
  let snap;
  try {
    snap = stage.v3.getMachineSnapshot(machineId);
  } catch {
    throw new ApiError(404, 'not_found');
  }
  if (snap.thing?.kind && snap.thing.kind !== 'machine') throw new ApiError(409, 'not_machine');
  return snap;
}

/** Bridge and worker errors as API refusals: bad input 400, no worker 503, pinning or launch 409. */
function controlError(err, field) {
  if (err instanceof ApiError) return err;
  const msg = String(err?.message ?? err);
  if (err?.status === 400 || err instanceof RangeError) return refusal(400, 'bad_input', { field, reason: msg.slice(0, 600) });
  if (err?.code === 'detached' || msg === 'detached') return new ApiError(409, 'in_flight');
  if (msg.includes('no_online_') || msg.includes('not connected') || msg.includes('RPC timeout') || msg.includes('bubble_not_active')) {
    return refusal(503, 'physics_unavailable', { reason: msg.slice(0, 200), retryAfter: 5 });
  }
  if (msg.includes('arch_mismatch')) return new ApiError(409, msg);
  if (msg.includes('not in active bubble')) return refusal(503, 'physics_unavailable', { reason: 'bubble is being rebuilt', retryAfter: 2 });
  return refusal(400, 'bad_input', { field, reason: msg.slice(0, 600) });
}

const ACTUATE_KEYS = ['throttle', 'steer', 'arm_pitch', 'scoop_pitch', 'scoop_curl', 'dig', 'drill', 'drill_speed', 'brake', 'joint_targets', 'dampers', 'duration_s'];

/** Pick the actuate fields out of MCP args or an HTTP body (anything else is refused by the sanitizer). */
function actuateCommandOf(body) {
  const cmd = {};
  for (const [k, v] of Object.entries(body ?? {})) {
    if (k === 'machine_id' || k === 'id') continue;
    if (v !== undefined) cmd[k] = v;
  }
  const checked = sanitizeActuateCommand(cmd);
  if (!checked.ok) throw refusal(400, 'bad_input', { field: 'cmd', reason: checked.errors.join('; ').slice(0, 600), detail: { errors: checked.errors } });
  return checked.cmd;
}

/** The code-control writes, shared by MCP and HTTP: owner and open world checked first. */
function codeControl(stage, bridge) {
  const owned = (machineId, caller) => {
    if (!caller) throw new ApiError(401, 'auth_required');
    requireOpenWorld(stage);
    if (typeof machineId !== 'string' || !machineId) throw refusal(400, 'bad_input', { field: 'machine_id', reason: 'machine id required' });
    return lookupMachineAndVerifyOwner(stage, machineId, caller);
  };
  return {
    async telemetry(machineId) {
      lookupMachine(stage, machineId);
      return bridge.getMachineTelemetry(machineId);
    },
    async actuate(machineId, body, caller) {
      const snap = owned(machineId, caller);
      const cmd = actuateCommandOf(body);
      try { return await bridge.actuateMachine(machineId, cmd, { site: snap.siteId, owner: caller.id }); } catch (err) { throw controlError(err, 'cmd'); }
    },
    async damping(machineId, dampers, caller) {
      const snap = owned(machineId, caller);
      if (!dampers || typeof dampers !== 'object' || Array.isArray(dampers) || !Object.keys(dampers).length) {
        throw refusal(400, 'bad_input', { field: 'dampers', reason: 'object mapping damper id -> damping required' });
      }
      try { return await bridge.setMachineDamping(machineId, dampers, { site: snap.siteId, owner: caller.id }); } catch (err) { throw controlError(err, 'dampers'); }
    },
    async program(machineId, action, program, caller) {
      const snap = owned(machineId, caller);
      if (action === 'stop') {
        try { return await bridge.stopMachineControlProgram(machineId); } catch (err) { throw controlError(err, 'action'); }
      }
      if (action !== 'set') throw refusal(400, 'bad_input', { field: 'action', reason: 'expected set or stop' });
      const checked = validateControlProgram(program);
      if (!checked.ok) {
        throw refusal(400, 'bad_program', { field: 'program', reason: checked.errors.slice(0, 8).join('; ').slice(0, 900), detail: { errors: checked.errors } });
      }
      try { return await bridge.setMachineControlProgram(machineId, program, { site: snap.siteId, owner: caller.id }); } catch (err) { throw controlError(err, 'program'); }
    },
  };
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
      machines: [...(bubble.machines ?? [])],
    } : null,
    blocked: bridge.blockedState?.(machineId) ?? null,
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

  // Code control (Track E): live telemetry, timed actuation, damper tuning, adf-ctrl/1 programs.
  const control = codeControl(stage, bridge);
  const callerOf = (res) => (player ? player(res) : res.locals?.auth?.player);
  const send = (res, value) => res.set('Cache-Control', 'no-store').json(value);
  const readAsync = (fn) => [
    ...(visitor ? [visitor] : []),
    ...(limit ? [limit('worldRead')] : []),
    async (req, res) => send(res, await fn(req, res)),
  ];

  // GET /api/v3/machines/:id/telemetry — live kinematics, contacts, energy, lidar, program state
  app.get('/api/v3/machines/:id/telemetry', ...readAsync((req) => control.telemetry(req.params.id)));

  // POST /api/v3/machines/:id/actuate — bounded direct actuation for duration_s of sim time
  app.post('/api/v3/machines/:id/actuate', ...writeMiddlewares, async (req, res) => {
    send(res, await control.actuate(req.params.id, req.body ?? {}, callerOf(res)));
  });

  // POST /api/v3/machines/:id/damping — { dampers: { id: N*s/m } }
  app.post('/api/v3/machines/:id/damping', ...writeMiddlewares, async (req, res) => {
    const body = req.body ?? {};
    for (const k of Object.keys(body)) if (k !== 'dampers') throw refusal(400, 'bad_input', { field: k, reason: 'unknown field' });
    send(res, await control.damping(req.params.id, body.dampers, callerOf(res)));
  });

  // POST /api/v3/machines/:id/control-program — { action: 'set' | 'stop', program? }
  app.post('/api/v3/machines/:id/control-program', ...writeMiddlewares, async (req, res) => {
    const body = req.body ?? {};
    for (const k of Object.keys(body)) if (k !== 'action' && k !== 'program') throw refusal(400, 'bad_input', { field: k, reason: 'unknown field' });
    send(res, await control.program(req.params.id, body.action, body.program, callerOf(res)));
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

  if (stage.mode === 'open') {
    // Code control (Track E): live telemetry and the three writes.
    const control = codeControl(stage, bridge);
    tool(
      'machine_telemetry',
      'Live telemetry of a machine from its physics bubble this tick: pos [x,y,z] m, vel, speed_mps, heading_deg, tilt_deg, yaw_rate_deg_s, wheel and chassis contacts, battery_mJ and battery_frac, power_w, payload_soil_kg, lidar ranges and sectors (m), joints {q, qd}, actuators (effort, power), dampers, scoop clearance, drill state, target distance and bearing, control_mode and the adf-ctrl/1 program state. With no running bubble: bubble_active false and what the world last recorded.',
      {
        machine_id: arg(z.string(), 'Machine ID from machines_list or site_things', { required: true }),
      },
      async ({ machine_id }) => {
        rate?.('worldRead', req, player);
        return result(await control.telemetry(machine_id));
      },
      true,
    );
    const unit = (what) => arg(z.number().min(-1).max(1), what, { check: z.number() });
    const flag = (what) => arg(z.boolean(), what, { check: z.union([z.boolean(), z.number()]) });
    tool(
      'machine_actuate',
      `Drive your machine directly for duration_s seconds of simulation time (${ACTUATE_LIMITS.min_duration_s}-${ACTUATE_LIMITS.max_duration_s}, default ${ACTUATE_LIMITS.default_duration_s}), then it holds still (brake_hold). Wakes its physics bubble. Inputs are -1..1 (steer > 0 turns right); joint_targets sets actuated joints by id in SI units; dampers tunes damper components. Stops a running adf-ctrl/1 program. Energy is drawn from the machine's battery.`,
      {
        machine_id: arg(z.string(), 'Machine ID from machines_list', { required: true }),
        throttle: unit('Drive, -1 (reverse) to 1 (forward)'),
        steer: unit('Steer, -1 (left) to 1 (right)'),
        arm_pitch: unit('Boom pitch command'),
        scoop_pitch: unit('Scoop pitch command'),
        scoop_curl: unit('Alias of scoop_pitch'),
        dig: flag('Lower boom and scoop into the ground and dig'),
        drill: flag('Run the drill'),
        drill_speed: unit('Drill speed, -1 to 1 (default 1 while drill is on)'),
        brake: flag('Hold the wheels'),
        joint_targets: arg(z.record(z.string(), z.number()), 'Per-joint targets by joint id, SI units (rad, rad/s, m)', { check: z.record(z.string(), z.unknown()) }),
        dampers: arg(z.record(z.string(), z.number().min(0)), 'Damper id -> damping (N*s/m or N*m*s/rad)', { check: z.record(z.string(), z.unknown()) }),
        duration_s: arg(z.number().min(ACTUATE_LIMITS.min_duration_s).max(ACTUATE_LIMITS.max_duration_s), 'Seconds of simulation time to apply this command', { check: z.number() }),
      },
      async ({ machine_id, ...rest }) => {
        rate?.('worldWrite', req, player);
        return result(await control.actuate(machine_id, rest, player));
      },
      false,
    );
    tool(
      'machine_set_damping',
      'Tune the damping of your machine\'s damper components at runtime (each value is clamped to that damper\'s min_damping..max_damping). Wakes its physics bubble.',
      {
        machine_id: arg(z.string(), 'Machine ID from machines_list', { required: true }),
        dampers: arg(z.record(z.string(), z.number().min(0)), 'Damper id -> damping (N*s/m or N*m*s/rad)', { required: true, check: z.record(z.string(), z.unknown()) }),
      },
      async ({ machine_id, dampers }) => {
        rate?.('worldWrite', req, player);
        return result(await control.damping(machine_id, dampers, player));
      },
      false,
    );
    tool(
      'machine_control_program',
      `Upload (action "set") or stop (action "stop") an ${CONTROL_PROGRAM_FORMAT} program: a state machine your machine runs itself 50 times a second. program = {format:"${CONTROL_PROGRAM_FORMAT}", initial, vars?, max_runtime_s?, states:{name:{outputs?, set_vars?, transitions?:[{when, to}], terminal?}}}. Expressions use telemetry names (x, z, speed_mps, heading_deg, target_dist_m, target_bearing_deg, lidar_front_m, battery_frac, t_s, state_t_s, ...), your vars, + - * / % comparisons && || ! ?: and abs min max clamp sqrt sign wrap_deg. A terminal state or max_runtime_s ends it and the machine holds still.`,
      {
        machine_id: arg(z.string(), 'Machine ID from machines_list', { required: true }),
        action: arg(z.enum(['set', 'stop']), 'set uploads and starts program; stop ends the running one', { required: true, check: z.string() }),
        program: arg(z.looseObject({}), `The ${CONTROL_PROGRAM_FORMAT} program (for action set)`, { check: z.unknown() }),
      },
      async ({ machine_id, action, program }) => {
        rate?.('worldWrite', req, player);
        return result(await control.program(machine_id, action, program, player));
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
    // Pages that open the stream with `?marks=1` get a feed paced by their answers; others all that Node can pass on.
    const feed = meta.marks ? createPoseFeed(ws) : null;
    const unsubscribe = bridge.subscribeSitePoses(site, (poseFrame) => {
      if (ws.readyState !== ws.OPEN) return;
      if (feed) feed.push(poseFrame);
      else {
        // Drop stale pose frames for slow browser clients instead of building latency
        if (ws.bufferedAmount > POSE_BACKPRESSURE_BYTES) return;
        ws.send(JSON.stringify(poseFrame));
      }
      if (poseFrame?.type === 'proving_closed') ws.close(1000, 'proving_closed');
    });
    if (feed) ws.on('message', (data) => feed.answer(Number(data)));
    const cleanup = () => {
      trackDel(poseBySite, site, ws);
      unsubscribe();
      feed?.clear();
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
          poseWss.emit('connection', ws, req, { site, marks: urlObj.searchParams.get('marks') === '1' });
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
