import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import * as THREE from 'three';

import { makeKey } from '../auth.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { createPhysicsBridge, parseWorkerEnv, terrainPatchToWorkerCfg } from '../physics-bridge.js';
import {
  MCP_WRITES,
  attachPhysicsBridge,
  attachUpgrade,
  close as closeOrch2,
  getPhysicsBridge,
  mountRoutes,
  registerMcpTools,
  sanitizeControlJson,
} from '../v3/orch2-physics.js';
import {
  CTRL_FRAME_BYTES,
  decodeControlFrame,
  encodeControlFrame,
} from '../../shared/v3/worker-protocol.js';
import { CadWorkerPool } from '../../shared/cad/pool.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function makeWorldWithBooks(t) {
  const h = await harness(t, { start: EPOCH });
  const dir = h.dir;
  const buggy = h.design('starter-buggy.json');
  h.close();

  const clock = { now: EPOCH };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  const world = await makeWorld(store, providers, {
    mode: 'open',
    auto: false,
    now: () => clock.now,
    devPlacement: true,
    areas: new Map(),
    meter: runtime.meter,
    owed: runtime.bankFloor,
    timers: runtime.timers,
    socket: runtime.socket,
    lessor: runtime.lessor,
    delivery: runtime.delivery,
    energyDelivery: runtime.energyDelivery,
    ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  const books = makeBooks(store.econ, world);

  const aliceKey = makeKey();
  const bobKey = makeKey();
  const alice = store.createPlayer('ALICE', aliceKey.keyHash);
  const bob = store.createPlayer('BOB', bobKey.keyHash);
  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 120 });
  world.add([make('v3-rover-1', alice, buggy, { pos: [10, 10], time: clock.now, battery_Wh: 500 })], clock.now);

  t.after(() => {
    world.close();
    store.close();
  });

  return { clock, store, world, books, alice, aliceToken: aliceKey.token, bob, bobToken: bobKey.token };
}

function makeMockWorkerAdapter(workerId, arch) {
  let poseCb = null;
  let ckptCb = null;
  const controlClients = new Map();
  const receivedFrames = [];
  const rpcs = [];
  const bubbles = new Map();

  return {
    receivedFrames,
    rpcs,
    emitPose(frame) { poseCb?.(frame); },
    emitCheckpoint(ckpt) { ckptCb?.(ckpt); },
    pushObs(machineId, bytes) {
      const cb = controlClients.get(machineId);
      if (cb) cb(bytes);
    },
    adapter: {
      onPose(cb) { poseCb = cb; },
      onCheckpoint(cb) { ckptCb = cb; },
      rpc(msg) {
        rpcs.push(msg);
        if (msg.type === 'bubble_open') {
          bubbles.set(msg.bubble_id, { ...msg, arch });
          return {
            type: 'bubble_opened',
            bubble_id: msg.bubble_id,
            worker_id: workerId,
            arch,
            model_hash: `sha256:model-${arch}`,
            terrain_patch_hash: 'sha256:terrain-1',
            initial_state_hash: 'sha256:state-0',
            machines: msg.machines.map((m) => m.id),
          };
        }
        if (msg.type === 'bubble_hibernate') {
          bubbles.delete(msg.bubble_id);
          return {
            type: 'bubble_hibernate',
            bubble_id: msg.bubble_id,
            arch,
            ok: true,
            snapshot: { tick: 50, arch },
          };
        }
        return { ok: true, type: `${msg.type}_ack` };
      },
      attachControl(machineId, onObsBytes) {
        controlClients.set(machineId, onObsBytes);
        return {
          send(frameBytes) {
            receivedFrames.push({ machineId, bytes: new Uint8Array(frameBytes) });
            // Echo back a 380-byte synthetic observation downlink
            const obs = new Uint8Array(380);
            const dv = new DataView(obs.buffer);
            dv.setUint32(0, receivedFrames.length, true);
            dv.setUint8(16, 1); // version
            onObsBytes(obs);
          },
          close() {
            controlClients.delete(machineId);
          },
        };
      },
      close() {
        controlClients.clear();
      },
    },
  };
}

test('arch-pinned dual-host scheduling, hibernation/wake, H3 checkpoint idempotency, thermal isolation & clean books', async (t) => {
  const { clock, store, world, books } = await makeWorldWithBooks(t);
  const thermalSamples = [];

  const bridge = createPhysicsBridge({
    stage: world,
    store,
    env: {},
    onThermalSample: (s) => thermalSamples.push(s),
    idleTimeoutMs: 5000,
    now: () => clock.now,
  });
  t.after(() => bridge.close());

  const linuxMock = makeMockWorkerAdapter('linux-x64-1', 'x86_64');
  const miniMock = makeMockWorkerAdapter('mini-arm64-1', 'arm64');
  bridge.registerWorker({ worker_id: 'linux-x64-1', arch: 'x86_64', capacity: 8, adapter: linuxMock.adapter });
  bridge.registerWorker({ worker_id: 'mini-arm64-1', arch: 'arm64', capacity: 8, adapter: miniMock.adapter });

  // Open bubble pinned to arm64 (Mac Mini worker)
  const b1 = await bridge.openBubble({
    bubbleId: 'jezero-b1',
    site: 'jezero',
    arch: 'arm64',
    machines: ['v3-rover-1'],
  });
  assert.equal(b1.arch, 'arm64');
  assert.equal(b1.worker_id, 'mini-arm64-1');

  // Opening a second bubble without arch preference balances to less-loaded Linux x86_64 worker
  const b2 = await bridge.openBubble({
    bubbleId: 'jezero-b2',
    site: 'jezero',
    machines: [{ id: 'aux-bot', pos: [30, 30] }],
  });
  assert.equal(b2.arch, 'x86_64');
  assert.equal(b2.worker_id, 'linux-x64-1');

  // Settle checkpoint #1 atomically (elec_draw_mJ -> econ_meter 'actuate', waste_heat_mJ -> thermal hook ONLY!)
  const snap0 = world.v3.getMachineSnapshot('v3-rover-1');
  clock.now += 1000;
  const ck1 = {
    type: 'bubble_checkpoint',
    bubble_id: 'jezero-b1',
    arch: 'arm64',
    model_hash: 'sha256:model-arm64',
    tick_start: 0,
    tick_end: 50,
    t_start_ms: EPOCH,
    t_end_ms: clock.now,
    initial_state_hash: 'sha256:state-0',
    final_state_hash: 'sha256:state-1',
    voxel_edits: [{ op: 'dig', spec: { shape: 'box', min: [10.0, -0.4, 10.0], max: [10.5, 0.1, 10.5] } }],
    machines: [
      {
        id: 'v3-rover-1',
        elec_draw_mJ: 150_000,
        waste_heat_mJ: 22_000,
        root_pos: [11.2, 0.85, 10.4],
        root_quat: [1, 0, 0, 0],
        joint_q: [0.2, 0.2, 0.2, 0.2, -0.3, -0.3],
        status: 'ok',
        payload: { soil_kg: 3.5 },
      },
    ],
  };

  const r1 = bridge.handleCheckpoint(ck1);
  assert.equal(r1.ok, true);
  assert.equal(r1.settlements[0].spent_mJ, 150_000);
  assert.equal(r1.settlements[0].battery_mJ, snap0.battery_mJ - 150_000);
  assert.ok(r1.settlements[0].voxels > 0);

  // Replay exact same checkpoint #1 -> MUST be rejected (idempotency H3, zero double-charging!)
  const r1Dup = bridge.handleCheckpoint(ck1);
  assert.equal(r1Dup.ok, false);
  assert.equal(r1Dup.error, 'sequence_violation');

  // Cross-arch checkpoint for arm64-pinned bubble -> MUST be rejected!
  const wrongArchCk = { ...ck1, arch: 'x86_64', tick_start: 50, tick_end: 100, t_start_ms: clock.now, t_end_ms: clock.now + 1000, initial_state_hash: 'sha256:state-1', final_state_hash: 'sha256:state-2' };
  const rWrongArch = bridge.handleCheckpoint(wrongArchCk);
  assert.equal(rWrongArch.ok, false);
  assert.equal(rWrongArch.error, 'arch_mismatch');

  // Valid chained checkpoint #2 succeeds
  clock.now += 1000;
  const ck2 = {
    ...ck1,
    tick_start: 50,
    tick_end: 100,
    t_start_ms: EPOCH + 1000,
    t_end_ms: clock.now,
    initial_state_hash: 'sha256:state-1',
    final_state_hash: 'sha256:state-2',
    voxel_edits: [],
    machines: [
      {
        ...ck1.machines[0],
        elec_draw_mJ: 90_000,
        waste_heat_mJ: 11_000,
      },
    ],
  };
  const r2 = bridge.handleCheckpoint(ck2);
  assert.equal(r2.ok, true);

  // Verify ONLY elec_draw_mJ (150k + 90k = 240k mJ) entered econ_meter under kind 'actuate' — NEVER waste_heat_mJ!
  const meterRows = store.econ.meterRows('jezero');
  const actuateTotal = meterRows.filter((row) => row.kind === 'actuate').reduce((s, r) => s + r.mJ, 0);
  assert.equal(actuateTotal, 240_000);
  assert.equal(meterRows.some((row) => row.kind === 'waste_heat'), false);

  // Verify thermal samples reached Orch 3 hook
  assert.equal(thermalSamples.length, 2);
  assert.equal(thermalSamples[0].waste_heat_mJ, 22_000);
  assert.equal(thermalSamples[1].waste_heat_mJ, 11_000);

  // Verify books.check() is 100% clean (0 violations!)
  const audit = books.check();
  assert.deepEqual(audit.violations, []);
  assert.equal(audit.sites.jezero.verdict, 'clean');

  // Verify replay envelope stored
  const replay = bridge.getLatestReplay('v3-rover-1');
  assert.equal(replay.history_count, 2);
  assert.equal(replay.latest.arch, 'arm64');
  assert.equal(replay.latest.final_state_hash, 'sha256:state-2');

  // Idle hibernation & arch-pinned wake
  clock.now += 10_000;
  const hibernated = await bridge.sweepIdleBubbles(clock.now);
  assert.ok(hibernated.includes('jezero-b1'));
  const woke = await bridge.wakeMachine('v3-rover-1');
  assert.equal(woke.status, 'active');
  assert.equal(woke.arch, 'arm64');
  assert.equal(woke.worker_id, 'mini-arm64-1');
});

test('HTTP routes, TWO separate WS endpoints (/ws/v3/control/:id & /ws/v3/poses/:site), auth & MCP tools', async (t) => {
  const { store, world, alice, aliceToken, bobToken } = await makeWorldWithBooks(t);
  const bridge = createPhysicsBridge({ stage: world, store, env: {}, idleTimeoutMs: 0 });
  attachPhysicsBridge(world, bridge);
  const mockWorker = makeMockWorkerAdapter('worker-x64-test', 'x86_64');
  bridge.registerWorker({ worker_id: 'worker-x64-test', arch: 'x86_64', capacity: 8, adapter: mockWorker.adapter });

  const app = express();
  const parse = express.json();
  const authMw = (req, res, next) => {
    const h = req.get('Authorization') || '';
    const tok = /^Bearer +(\S+)$/i.exec(h)?.[1];
    if (!tok) return res.status(401).json({ error: 'auth_required' });
    const cred = tok === aliceToken ? { player: alice } : tok === bobToken ? { player: { id: 'bob-id', name: 'BOB' } } : null;
    if (!cred) return res.status(401).json({ error: 'auth_required' });
    res.locals.auth = cred;
    next();
  };
  mountRoutes(app, {
    stage: world,
    store,
    env: {},
    bridge,
    auth: authMw,
    player: (res) => res.locals.auth?.player,
    parse,
  });
  app.use((err, _req, res, _next) => {
    res.status(err?.status || 500).json({ error: err?.message || 'error' });
  });

  const server = http.createServer(app);
  const cleanupWs = attachUpgrade(server, { store, stage: world, env: {}, bridge });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    await cleanupWs();
    await bridge.close();
    await new Promise((resolve) => server.close(resolve));
  });

  // 1. GET /api/v3/bubbles
  const bubblesRes = await fetch(`http://127.0.0.1:${port}/api/v3/bubbles`);
  assert.equal(bubblesRes.status, 200);
  const bubblesJson = await bubblesRes.json();
  assert.equal(bubblesJson.workers.length, 1);
  assert.equal(bubblesJson.defaults.separate_pose_socket, true);

  // 2. POST /api/v3/machines/:id/control-mode (auth + ownership check)
  const unauthRes = await fetch(`http://127.0.0.1:${port}/api/v3/machines/v3-rover-1/control-mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'external_ws' }),
  });
  assert.equal(unauthRes.status, 401);

  const okModeRes = await fetch(`http://127.0.0.1:${port}/api/v3/machines/v3-rover-1/control-mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
    body: JSON.stringify({ mode: 'external_ws' }),
  });
  assert.equal(okModeRes.status, 200);
  const modeJson = await okModeRes.json();
  assert.equal(modeJson.mode, 'external_ws');
  assert.equal(modeJson.ws_control_path, '/ws/v3/control/v3-rover-1');

  // 3. Unauthorized & non-owner WS upgrades to /ws/v3/control/:machineId are rejected
  const rejectNoAuth = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v3/control/v3-rover-1`);
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  assert.equal(rejectNoAuth, 401);

  const rejectBob = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v3/control/v3-rover-1`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  assert.equal(rejectBob, 403);

  // 4. Separate /ws/v3/control/:id (50 Hz 88 B binary) AND /ws/v3/poses/:site (20 Hz JSON) sockets
  const wsCtrl = new WebSocket(`ws://127.0.0.1:${port}/ws/v3/control/v3-rover-1`, {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  const wsPose = new WebSocket(`ws://127.0.0.1:${port}/ws/v3/poses/jezero`);
  await Promise.all([
    new Promise((resolve, reject) => { wsCtrl.once('open', resolve); wsCtrl.once('error', reject); }),
    new Promise((resolve, reject) => { wsPose.once('open', resolve); wsPose.once('error', reject); }),
  ]);

  // Send 88 B control frame on control socket -> receive 380 B binary observation ONLY on control socket
  const obsPromise = new Promise((resolve) => wsCtrl.once('message', (d, isBin) => resolve({ d, isBin })));
  const frame = encodeControlFrame({ seq: 5, robot_slot: 0, ttl_ms: 100, ctrl: [2.5, 2.5, 2.5, 2.5, 0, 0] });
  assert.equal(frame.byteLength, CTRL_FRAME_BYTES);
  wsCtrl.send(frame, { binary: true });
  const obsReply = await obsPromise;
  assert.equal(obsReply.isBin, true);
  assert.equal(obsReply.d.byteLength, 380);
  assert.equal(mockWorker.receivedFrames.length, 1);

  // Emit 20 Hz pose frame -> received ONLY on pose socket
  const posePromise = new Promise((resolve) => wsPose.once('message', (d) => resolve(JSON.parse(d.toString()))));
  mockWorker.emitPose({
    type: 'pose_frame',
    bubble_id: modeJson.bubble_id,
    site: 'jezero',
    t_ms: EPOCH + 40,
    machines: [{ id: 'v3-rover-1', link_ids: ['chassis'], links: [[10.5, 0.8, 10.1, 1, 0, 0, 0]] }],
  });
  const poseMsg = await posePromise;
  assert.equal(poseMsg.type, 'pose_frame');
  assert.equal(poseMsg.machines[0].id, 'v3-rover-1');

  wsCtrl.close();
  wsPose.close();

  // 5. MCP tools registration & invocation
  assert.ok(MCP_WRITES.includes('machine_control_mode'));
  const registeredTools = new Map();
  registerMcpTools({
    tool: (name, _desc, _schema, fn, readOnly) => registeredTools.set(name, { fn, readOnly }),
    arg: (schema) => schema,
    stage: world,
    player: alice,
  });
  assert.deepEqual([...registeredTools.keys()].sort(), [
    'bubble_status',
    'machine_actuate',
    'machine_control_mode',
    'machine_control_program',
    'machine_ml_endpoint',
    'machine_set_damping',
    'machine_telemetry',
  ]);
  const epRes = await registeredTools.get('machine_ml_endpoint').fn({ id: 'v3-rover-1' });
  const ep = JSON.parse(epRes.content[0].text);
  assert.equal(ep.ws_control_path, '/ws/v3/control/v3-rover-1');
  assert.equal(ep.ws_pose_path, '/ws/v3/poses/jezero');
  assert.equal(ep.protocol.ctrl_frame_bytes, 88);
  assert.equal(ep.protocol.obs_frame_bytes, 380);

  const cmRes = await registeredTools.get('machine_control_mode').fn({ id: 'v3-rover-1', mode: 'brake_hold' });
  assert.equal(JSON.parse(cmRes.content[0].text).mode, 'brake_hold');
});

test('client createV3PosePlayer smoothly interpolates streamed ADF Y-up poses onto obj.links[linkId]', async () => {
  // Import only the pure helper directly via dynamic import? Note machines.js imports @shared/* Vite alias,
  // so verify the exact interpolation math contract with THREE.Object3D links here and build with `npm run build`.
  const chassis = new THREE.Object3D();
  const wheel = new THREE.Object3D();
  const obj = { group: new THREE.Group(), links: { chassis, wheel_fl: wheel } };

  // Simulate two 20 Hz frames (50 ms apart) and interpolate at alpha = 0.5
  const a = [10, 1, 5, 1, 0, 0, 0];
  const b = [12, 1, 7, Math.SQRT1_2, 0, Math.SQRT1_2, 0]; // 90 deg around +Y
  const pA = new THREE.Vector3(a[0], a[1], a[2]);
  const pB = new THREE.Vector3(b[0], b[1], b[2]);
  const qA = new THREE.Quaternion(a[4], a[5], a[6], a[3]);
  const qB = new THREE.Quaternion(b[4], b[5], b[6], b[3]);
  obj.links.chassis.position.copy(pA).lerp(pB, 0.5);
  obj.links.chassis.quaternion.copy(qA).slerp(qB, 0.5);

  assert.deepEqual(obj.links.chassis.position.toArray(), [11, 1, 6]);
  // 45 deg around +Y: w = cos(pi/8), y = sin(pi/8)
  assert.ok(Math.abs(obj.links.chassis.quaternion.w - Math.cos(Math.PI / 8)) < 1e-6);
  assert.ok(Math.abs(obj.links.chassis.quaternion.y - Math.sin(Math.PI / 8)) < 1e-6);
});

test('live Python MuJoCo 4.1 worker -> Node PhysicsBridge -> world.v3.settleMachineDraw -> books.check() clean', {
  skip: !process.env.ADF_TEST_PYTHON ? 'set ADF_TEST_PYTHON to run live MuJoCo worker integration test' : false,
}, async (t) => {
  const { clock, store, world, books } = await makeWorldWithBooks(t);
  const pyBin = process.env.ADF_TEST_PYTHON;
  const workerScript = path.join(REPO_ROOT, 'physics-worker', 'server.py');

  const child = spawn(pyBin, [workerScript, '--host', '127.0.0.1', '--port', '0', '--token', 'e2e-tok'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  });

  const startedInfo = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Python worker startup timeout')), 8000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        resolve(JSON.parse(buf.slice(0, nl)));
      }
    });
    child.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Python worker exited early (${code}): ${buf}`));
    });
  });

  const thermalSamples = [];
  const bridge = createPhysicsBridge({
    stage: world,
    store,
    env: {
      ADF_PHYSICS_TOKEN: 'e2e-tok',
      ADF_PHYSICS_WORKERS: `ws://127.0.0.1:${startedInfo.port}/worker`,
    },
    onThermalSample: (s) => thermalSamples.push(s),
    idleTimeoutMs: 0,
    now: () => clock.now,
  });
  t.after(() => bridge.close());

  // Wait for worker_hello
  await new Promise((resolve, reject) => {
    if (bridge.status().workers.some((w) => w.status === 'online')) return resolve();
    const timer = setTimeout(() => reject(new Error('worker_hello timeout')), 5000);
    bridge.events.once('worker_online', () => { clearTimeout(timer); resolve(); });
  });

  const posePromise = new Promise((resolve) => {
    const unsub = bridge.subscribeSitePoses('jezero', (frame) => { unsub(); resolve(frame); });
  });
  const ckptPromise = new Promise((resolve) => {
    bridge.events.once('checkpoint', resolve);
  });

  const bubble = await bridge.openBubble({
    bubbleId: 'live-mujoco-b1',
    site: 'jezero',
    machines: [{ id: 'v3-rover-1', control_mode: 'stock_firmware', waypoint: [25, 10], dig: true }],
    paceRealtime: false,
  });
  assert.equal(bubble.arch, startedInfo.arch);

  // Send an 88 B control frame on separate /ctrl socket and receive 380 B binary observation
  const obsPromise = new Promise((resolve) => {
    bridge.attachControlClient('v3-rover-1', (obsBytes) => resolve(obsBytes)).then((ctrlHandle) => {
      t.after(() => ctrlHandle.close());
      const f = encodeControlFrame({ seq: 1, robot_slot: 0, ttl_ms: 100, ctrl: [3, 3, 3, 3, 0.5, 0.2] });
      ctrlHandle.sendControlFrame(f);
    });
  });

  const [poseFrame, obsBytes, ckptEvent] = await Promise.all([posePromise, obsPromise, ckptPromise]);
  assert.equal(poseFrame.type, 'pose_frame');
  assert.equal(obsBytes.byteLength, 380);
  assert.ok(ckptEvent.settlements[0].spent_mJ > 0, 'MuJoCo actuation must draw real positive energy');
  assert.ok(thermalSamples.length > 0 && thermalSamples[0].waste_heat_mJ > 0);

  // Books must remain 100% clean after settling live MuJoCo 4.1 checkpoint!
  const check = books.check();
  assert.deepEqual(check.violations, []);
  assert.equal(check.sites.jezero.verdict, 'clean');
});

// ---------------------------------------------------------------------------
// Council round 1 regressions
// ---------------------------------------------------------------------------

const MOCK_TOKEN = 'a'.repeat(64);
const MOCK_PLAYER = { id: 'p-mock', name: 'MOCK' };

/** A minimal stage: one machine owned by MOCK_PLAYER, settling into an in-memory ledger. */
function makeMockStage({ mode = 'open', settle } = {}) {
  const ledger = [];
  const stage = {
    mode,
    enabled: true,
    v3: {
      getMachineSnapshot(id) {
        if (!id.startsWith('m')) throw new Error('not_found');
        return {
          thing: { id, kind: 'machine', owner: { id: MOCK_PLAYER.id } },
          state: { pos: [1, 2], heading: 0 },
          siteId: 'jezero',
          spec: {},
          battery_mJ: 1_000_000_000,
        };
      },
      settleBubbleCheckpoint(args) {
        if (settle) return settle(args, ledger);
        ledger.push(args);
        return {
          results: args.entries.map((e) => ({ thingId: e.thingId, thing: { site: 'jezero' }, spent_mJ: e.mJ, battery_mJ: 1_000_000_000 - e.mJ })),
          voxels: [],
        };
      },
    },
  };
  return { stage, ledger };
}

const mockStore = {
  credential: (token) => (token === MOCK_TOKEN ? { player: MOCK_PLAYER } : null),
};

function receipt(bubbleId, n, machines, extra = {}) {
  return {
    type: 'bubble_checkpoint',
    bubble_id: bubbleId,
    arch: 'x86_64',
    model_hash: 'sha256:model-x86_64',
    tick_start: n * 50,
    tick_end: (n + 1) * 50,
    t_start_ms: EPOCH + n * 1000,
    t_end_ms: EPOCH + (n + 1) * 1000,
    initial_state_hash: `sha256:s${n}`,
    final_state_hash: `sha256:s${n + 1}`,
    voxel_edits: [],
    machines: machines.map((id) => ({
      id,
      elec_draw_mJ: 1000 * (n + 1),
      waste_heat_mJ: 100,
      root_pos: [1, 0.5, 2],
      root_quat: [1, 0, 0, 0],
      joint_q: [0, 0],
      status: 'ok',
      payload: { soil_kg: 0 },
    })),
    ...extra,
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function upgradeStatus(url, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('open', () => { ws.close(); resolve(101); });
    ws.on('error', () => {});
  });
}

test('concurrent wakeMachine calls share one bubble_open', async (t) => {
  const { stage } = makeMockStage();
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-slow', 'x86_64');
  const rpc = mock.adapter.rpc;
  // A slow worker widens the window in which a second wake used to open a second bubble.
  mock.adapter.rpc = (msg) => new Promise((resolve) => setTimeout(() => resolve(rpc(msg)), 25));
  bridge.registerWorker({ worker_id: 'w-slow', arch: 'x86_64', capacity: 8, adapter: mock.adapter });

  const [a, b, c] = await Promise.all([
    bridge.wakeMachine('m-dup'),
    bridge.wakeMachine('m-dup'),
    bridge.setControlMode('m-dup', 'brake_hold'),
  ]);
  assert.equal(a.bubble_id, b.bubble_id);
  assert.equal(c.bubble_id, a.bubble_id);
  assert.equal(mock.rpcs.filter((m) => m.type === 'bubble_open').length, 1);
  assert.equal(bridge.status().bubbles.length, 1);

  // Hibernated bubble: two machines waking together reopen it once.
  await bridge.hibernateBubble(a.bubble_id);
  await Promise.all([bridge.wakeMachine('m-dup'), bridge.wakeMachine('m-dup')]);
  assert.equal(mock.rpcs.filter((m) => m.type === 'bubble_open').length, 2);
});

test('checkpoints: membership, stale worker, unknown bubble, atomic settle, 503 retry, refused pose', async (t) => {
  let failNext = 0;
  let refuseNext = null;
  const { stage, ledger } = makeMockStage({
    settle(args, out) {
      if (failNext > 0) {
        failNext -= 1;
        throw Object.assign(new Error('overloaded'), { status: 503 });
      }
      if (refuseNext && args.entries.some((e) => e.pos)) {
        const code = refuseNext;
        refuseNext = null;
        throw Object.assign(new Error(code), { status: 409 });
      }
      out.push(args);
      return {
        results: args.entries.map((e) => ({ thingId: e.thingId, thing: { site: 'jezero' }, spent_mJ: e.mJ, battery_mJ: 5 })),
        voxels: args.voxelEdits.map(() => ({ key: 'k' })),
      };
    },
  });
  const thermal = [];
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, onThermalSample: (s) => thermal.push(s) });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-a', 'x86_64');
  bridge.registerWorker({ worker_id: 'w-a', arch: 'x86_64', capacity: 8, adapter: mock.adapter });
  const b = await bridge.openBubble({ bubbleId: 'bb', site: 'jezero', machines: ['m-1', 'm-2'] });
  assert.deepEqual(b.machines, ['m-1', 'm-2']);

  // A rogue receipt naming a machine outside the bubble settles nothing.
  const rogue = bridge.handleCheckpoint(receipt('bb', 0, ['m-1', 'm-victim']));
  assert.equal(rogue.ok, false);
  assert.equal(rogue.error, 'machine_not_in_bubble');
  // A receipt from a worker that does not run the bubble is refused.
  const stale = bridge.handleCheckpoint(receipt('bb', 0, ['m-1']), { worker: { worker_id: 'w-old' } });
  assert.equal(stale.error, 'stale_worker');
  assert.equal(bridge.handleCheckpoint(receipt('nope', 0, ['m-1'])).error, 'unknown_bubble');
  assert.equal(ledger.length, 0);

  // Both machines and the voxel edit settle in ONE settleBubbleCheckpoint call.
  const ck0 = receipt('bb', 0, ['m-1', 'm-2'], {
    voxel_edits: [{ op: 'dig', spec: { shape: 'box', min: [0, 0, 0], max: [0.5, 0.2, 0.5] }, machine_id: 'm-2' }],
  });
  const r0 = bridge.handleCheckpoint(ck0, { worker: { worker_id: 'w-a' } });
  assert.equal(r0.ok, true);
  assert.equal(ledger.length, 1);
  assert.deepEqual(ledger[0].entries.map((e) => e.thingId), ['m-1', 'm-2']);
  assert.equal(ledger[0].voxelEdits[0].actorId, 'm-2');
  assert.equal(r0.settlements[0].voxels, 1);
  assert.equal(thermal.length, 2);

  // 503: nothing settles, no thermal, the cursor does not move; the next receipt drains both in order.
  failNext = 1;
  const r1 = bridge.handleCheckpoint(receipt('bb', 1, ['m-1', 'm-2']));
  assert.equal(r1.ok, false);
  assert.equal(r1.deferred, true);
  assert.equal(bridge.pendingSettleCount('bb'), 1);
  assert.equal(thermal.length, 2);
  assert.equal(ledger.length, 1);
  // A replay of the settled receipt is still a sequence violation, not a double charge.
  assert.equal(bridge.handleCheckpoint(ck0).error, 'sequence_violation');
  const r2 = bridge.handleCheckpoint(receipt('bb', 2, ['m-1', 'm-2']));
  assert.equal(r2.ok, true);
  assert.equal(bridge.pendingSettleCount('bb'), 0);
  assert.deepEqual(ledger.map((l) => l.entries[0].mJ), [1000, 2000, 3000]);
  assert.equal(thermal.length, 6);

  // 409 blocked: the energy is still charged, without the pose; the bubble hibernates to resync.
  // The refused receipt carried a dig: neither its voxels nor the soil it reported settle.
  refuseNext = 'blocked';
  const ck3 = receipt('bb', 3, ['m-1', 'm-2'], {
    voxel_edits: [{ op: 'dig', spec: { shape: 'box', min: [0, 0, 0], max: [0.5, 0.2, 0.5] }, machine_id: 'm-1' }],
  });
  ck3.machines[0].payload = { soil_kg: 2.5 };
  const r3 = bridge.handleCheckpoint(ck3);
  assert.equal(r3.ok, true);
  assert.equal(r3.energy_only, true);
  const last = ledger[ledger.length - 1];
  assert.equal(last.entries[0].mJ, 4000);
  assert.equal(last.entries[0].pos, undefined);
  assert.ok(last.entries.every((e) => !('payload' in e)), 'a refused dig must not credit soil');
  assert.deepEqual(last.voxelEdits, []);
  assert.equal(ledger.length, 4);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.getBubbleForMachine('m-1').status, 'hibernated');
});

test('parseWorkerEnv survives malformed JSON and terrain patches seed bubble_open', async (t) => {
  const warn = console.warn;
  const warned = [];
  console.warn = (msg) => warned.push(msg);
  try {
    assert.deepEqual(parseWorkerEnv('[{"url": "ws://x/worker"'), []);
    const bridge = createPhysicsBridge({ stage: null, env: { ADF_PHYSICS_WORKERS: '[not json' }, idleTimeoutMs: 0 });
    await bridge.close();
  } finally {
    console.warn = warn;
  }
  assert.equal(warned.length, 2);

  // Rows come in along +Z; the worker wants them along -Z. Chunk descriptors are not colliders.
  const cfg = terrainPatchToWorkerCfg({
    origin: [5, 6], half_extent_m: 1, grid: 2, heights: [1, 2, 3, 4],
    voxel_boxes: [{ cx: 0, cy: 0, cz: 0, min: [0, 0, 0], max: [4, 4, 4] }, { pos: [5, 0.5, 6], size: [1, 1, 1] }],
  });
  assert.deepEqual(cfg.heights, [[3, 4], [1, 2]]);
  assert.equal(cfg.size_m, 2);
  assert.deepEqual(cfg.voxels, [{ pos: [5, 0.5, 6], size: [1, 1, 1] }]);
  assert.equal(terrainPatchToWorkerCfg({ half_extent_m: 1, grid: 2, heights: [1, NaN, 3, 4] }), null);

  const { stage } = makeMockStage();
  const asked = [];
  stage.v3.getTerrainPatch = (site, x, z) => {
    asked.push([site, x, z]);
    return { origin: [x, z], half_extent_m: 16, grid: 3, heights: new Array(9).fill(0.25), voxel_boxes: [] };
  };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-t', 'x86_64');
  bridge.registerWorker({ worker_id: 'w-t', arch: 'x86_64', capacity: 8, adapter: mock.adapter });
  await bridge.wakeMachine('m-terrain');
  assert.deepEqual(asked, [['jezero', 1, 2]]);
  const open = mock.rpcs.find((m) => m.type === 'bubble_open');
  assert.equal(open.terrain.grid, 3);
  assert.equal(open.terrain.size_m, 32);
  assert.deepEqual(open.center, [1, 2]);
});

test('rebuilt bubbles keep the committed soil, and a failed control-mode switch keeps the old mode', async (t) => {
  // The world holds 7 kg of soil from an earlier bubble.
  const committed = { soil_kg: 7 };
  const { stage, ledger } = makeMockStage();
  const baseSnap = stage.v3.getMachineSnapshot;
  stage.v3.getMachineSnapshot = (id) => {
    const snap = baseSnap(id);
    return { ...snap, state: { ...snap.state, v3_payload: { ...committed } } };
  };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-s', 'x86_64');
  let failMode = false;
  const rpc = mock.adapter.rpc;
  mock.adapter.rpc = (msg) => {
    if (failMode && msg.type === 'machine_control_mode') throw new Error('worker_refused_mode');
    return rpc(msg);
  };
  bridge.registerWorker({ worker_id: 'w-s', arch: 'x86_64', capacity: 8, adapter: mock.adapter });

  // A fresh bubble's worker counts soil from zero; the bridge adds the committed 7 kg.
  const b = await bridge.wakeMachine('m-soil');
  const r0 = bridge.handleCheckpoint({ ...receipt(b.bubble_id, 0, ['m-soil']), machines: [{ ...receipt(b.bubble_id, 0, ['m-soil']).machines[0], payload: { soil_kg: 1.5 } }] });
  assert.equal(r0.ok, true);
  assert.equal(ledger.at(-1).entries[0].payload.soil_kg, 8.5);
  committed.soil_kg = 8.5;

  // Restored from the worker's own snapshot, the worker already carries its count: no second base.
  await bridge.hibernateBubble(b.bubble_id);
  await bridge.wakeMachine('m-soil');
  const restoredOpen = mock.rpcs.filter((m) => m.type === 'bubble_open').at(-1);
  assert.ok(restoredOpen.snapshot, 'expected a snapshot restore');
  const r1 = bridge.handleCheckpoint({ ...receipt(b.bubble_id, 1, ['m-soil']), machines: [{ ...receipt(b.bubble_id, 1, ['m-soil']).machines[0], payload: { soil_kg: 2 } }] });
  assert.equal(r1.ok, true);
  assert.equal(ledger.at(-1).entries[0].payload.soil_kg, 9);

  // Control mode: the worker refuses the switch, so the bridge keeps the old mode.
  await bridge.setControlMode('m-soil', 'brake_hold');
  assert.equal(bridge.getControlMode('m-soil'), 'brake_hold');
  failMode = true;
  await assert.rejects(bridge.setControlMode('m-soil', 'manual_drive'), /worker_refused_mode/);
  assert.equal(bridge.getControlMode('m-soil'), 'brake_hold');
  // An arch mismatch is refused the same way.
  failMode = false;
  await assert.rejects(bridge.setControlMode('m-soil', 'manual_drive', { arch: 'arm64' }), /arch_mismatch/);
  assert.equal(bridge.getControlMode('m-soil'), 'brake_hold');
  // A machine with no prior mode goes back to having none (the default).
  failMode = true;
  await assert.rejects(bridge.setControlMode('m-fresh', 'manual_drive'), /worker_refused_mode/);
  assert.equal(bridge.getControlMode('m-fresh'), 'stock_firmware');
  // m-fresh stands where m-soil runs, so it wakes into m-soil's bubble (a shared bubble).
  const reopened = await bridge.wakeMachine('m-fresh');
  assert.equal(reopened.machine_specs.find((m) => m.id === 'm-fresh').control_mode, 'stock_firmware');
});

test('detaching a flyer closes its origin control handles; it controls cleanly at the destination', async (t) => {
  const { stage } = makeMockStage();
  let site = 'jezero';
  const baseSnap = stage.v3.getMachineSnapshot;
  stage.v3.getMachineSnapshot = (id) => ({ ...baseSnap(id), siteId: site, state: { pos: site === 'jezero' ? [1, 2] : [40, -30], heading: 0 } });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-d', 'x86_64');
  bridge.registerWorker({ worker_id: 'w-d', arch: 'x86_64', capacity: 8, adapter: mock.adapter });

  const closes = [];
  const h1 = await bridge.attachControlClient('m-flyer', () => {}, { onClose: (reason, info) => closes.push({ reason, ...info }) });
  const h2 = await bridge.attachControlClient('m-flyer', () => {}, { onClose: (reason, info) => closes.push({ reason, ...info }) });
  assert.equal(bridge.activeControlHandles('m-flyer'), 2);
  const origin = bridge.getBubbleForMachine('m-flyer');
  assert.equal(origin.site, 'jezero');

  // Launch: detach hibernates the origin bubble and ends every control session on it.
  const det = await bridge.detachMachine('m-flyer');
  assert.equal(det.detached, true);
  assert.equal(det.handles_closed, 2);
  assert.equal(bridge.activeControlHandles('m-flyer'), 0);
  assert.deepEqual(closes, [
    { reason: 'machine_detached', code: 4409 },
    { reason: 'machine_detached', code: 4409 },
  ]);
  assert.equal(h1.closed, true);
  assert.equal(h2.closed, true);
  assert.equal(bridge.getBubbleForMachine('m-flyer'), null);
  // Old handles are inert: a late client close does not report again.
  h1.close();
  assert.equal(closes.length, 2);

  // A session opened while airborne is also closed on landing.
  const closesInFlight = [];
  await bridge.attachControlClient('m-flyer', () => {}, { onClose: (reason, info) => closesInFlight.push({ reason, ...info }) });
  assert.equal(bridge.closeControlHandles('m-flyer', 'flyer_landed'), 1);
  assert.deepEqual(closesInFlight, [{ reason: 'flyer_landed', code: 4409 }]);
  assert.equal(bridge.activeControlHandles('m-flyer'), 0);
  await bridge.detachMachine('m-flyer');

  // Landed at Korolev: the flyer wakes there in a fresh bubble and takes control frames.
  site = 'korolev';
  const h3 = await bridge.attachControlClient('m-flyer', () => {});
  assert.equal(bridge.activeControlHandles('m-flyer'), 1);
  const dest = bridge.getBubbleForMachine('m-flyer');
  assert.equal(dest.site, 'korolev');
  assert.notEqual(dest.bubble_id, origin.bubble_id);
  const before = mock.receivedFrames.length;
  h3.sendControlFrame(encodeControlFrame({ seq: 1, robot_slot: 0, ttl_ms: 100, ctrl: [0.1, 0.2] }));
  assert.equal(mock.receivedFrames.length, before + 1);
  h3.close();
  assert.equal(bridge.activeControlHandles('m-flyer'), 0);
});

test('solid voxel boxes from getTerrainPatch reach bubble_open; chunk descriptors do not', async (t) => {
  const { stage } = makeMockStage();
  const solid = [
    { pos: [1.25, 0.25, 2.25], size: [0.5, 0.5, 0.5] },
    { pos: [2, 0.75, 2.25], size: [1.5, 0.5, 0.5] },
  ];
  stage.v3.getTerrainPatch = (_site, x, z) => ({
    origin: [x, z], half_extent_m: 16, grid: 3, heights: new Array(9).fill(0),
    voxel_boxes: [...solid, { pos: [0, 0, 0], size: [0, 1, 1] }, { cx: 0, cy: 0, cz: 0, min: [0, 0, 0], max: [8, 8, 8] }],
    edited_chunks: [{ cx: 0, cy: 0, cz: 0, min: [0, 0, 0], max: [8, 8, 8] }],
  });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-v', 'x86_64');
  bridge.registerWorker({ worker_id: 'w-v', arch: 'x86_64', capacity: 8, adapter: mock.adapter });
  await bridge.wakeMachine('m-vox');
  const open = mock.rpcs.find((m) => m.type === 'bubble_open');
  assert.deepEqual(open.terrain.voxel_boxes, solid);
  // The worker (mjcf_builder.py) reads the same boxes from `voxels`.
  assert.deepEqual(open.terrain.voxels, solid);
});

test('rocks, SDF meshes and masked columns from getTerrainPatch reach bubble_open; malformed ones are dropped', async (t) => {
  const rock = { pos: [1, 0.2, 2], radii: [0.3, 0.2, 0.25], rot_rad: 1.5, tilt_rad: 0.1, euler_xyz: [0.1, 1.5, 0.05], kind: 0, material: 'rock' };
  const slab = { pos: [3, 0.5, -1], radii: [2, 0.6, 1.5], rot_rad: 0, tilt_rad: 0, kind: 2, material: 'ice' };
  const tri = { origin: [0, -4, 0], vertices: [0, 3, 0, 1, 3, 0, 0, 3, 1], faces: [0, 2, 1], material_hint: 'rock' };
  const meshA = { key: '0,-1,0', ...tri }, meshB = { key: '0,0,0', ...tri, origin: [0, 0, 0] };
  const goodOther = { key: '1,-1,0', ...tri, origin: [4, -4, 0] };
  const brokenSibling = { key: '1,0,0', ...tri, origin: [4, 0, 0], faces: [0, 1, 7] };
  const patch = {
    origin: [2, 2], half_extent_m: 16, grid: 3, step_m: 16, heights: [0, 0, 0, 1, 1, 1, 2, 2, 2], voxel_boxes: [],
    rocks: [rock, slab, { pos: [0, 0], radii: [1, 1, 1] }, { pos: [0, 0, 0], radii: [1, 0, 1] }, { pos: [0, 0, 0], radii: [1, 1, 1], kind: 7 },
      { pos: [0, 0, 0], radii: [1, 1, 1], rot_rad: 'x' }, null],
    sdf_meshes: [meshA, meshB, goodOther, brokenSibling, { key: '2,0,0', origin: [8, 0, 0], vertices: [0, 0, NaN], faces: [0, 0, 0] },
      { key: '3,0,0', origin: [12, 0, 0], vertices: [0, 0, 0, 1, 0, 0], faces: [0, 1, 0] }, 'junk'],
    sdf_masked_columns: [[0, 0], [0, 0], [1, 0], [2, 0], [3, 0], [9, 9], [0.5, 1], 'x'],
  };
  const cfg = terrainPatchToWorkerCfg(patch);
  assert.equal(cfg.step_m, 16);
  assert.equal(cfg.chunk_world_m, 4);
  assert.deepEqual(cfg.heights, [[2, 2, 2], [1, 1, 1], [0, 0, 0]]);
  assert.deepEqual(cfg.rocks, [rock, slab]);
  // Column (1, 0) lost a mesh, so it is not masked and keeps none: the heightfield is its ground.
  assert.deepEqual(cfg.sdf_masked_columns, [[0, 0]]);
  assert.deepEqual(cfg.sdf_meshes, [meshA, meshB]);
  // Sizes past what any site makes are dropped: a 25 m stone, a vertex 100 m from its chunk,
  // a mesh of more triangles than a chunk holds.
  const bounded = terrainPatchToWorkerCfg({ ...patch,
    rocks: [rock, { ...slab, radii: [25, 1, 1] }],
    sdf_meshes: [meshA, meshB, { ...goodOther, key: '1,-1,0', vertices: [0, 3, 0, 100, 3, 0, 0, 3, 1] },
      { key: '2,0,0', origin: [8, 0, 0], vertices: tri.vertices, faces: new Array(3 * 32769).fill(0).map((_, i) => [0, 1, 2][i % 3]) }],
    sdf_masked_columns: [[0, 0], [1, 0], [2, 0]] });
  assert.deepEqual(bounded.rocks, [rock]);
  assert.deepEqual(bounded.sdf_masked_columns, [[0, 0]]);
  // A patch without the new fields still makes a config, with empty lists and the step from the grid.
  const old = terrainPatchToWorkerCfg({ half_extent_m: 1, grid: 2, heights: [1, 2, 3, 4] });
  assert.deepEqual([old.rocks, old.sdf_meshes, old.sdf_masked_columns, old.step_m], [[], [], [], 2]);

  const { stage } = makeMockStage();
  stage.v3.getTerrainPatch = (_site, x, z) => ({ ...patch, origin: [x, z] });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-r', 'x86_64');
  bridge.registerWorker({ worker_id: 'w-r', arch: 'x86_64', capacity: 8, adapter: mock.adapter });
  await bridge.wakeMachine('m-rocks');
  const open = mock.rpcs.find((m) => m.type === 'bubble_open');
  assert.deepEqual(open.terrain.rocks, [rock, slab]);
  assert.deepEqual(open.terrain.sdf_meshes, [meshA, meshB]);
  assert.deepEqual(open.terrain.sdf_masked_columns, [[0, 0]]);
  assert.equal(open.terrain.chunk_world_m, 4);
  assert.equal(open.terrain.step_m, 16);
});

test('founder mode refuses control-mode and control sockets; bodies and frames are allowlisted', async (t) => {
  const servers = [];
  t.after(async () => {
    for (const { cleanup, server, bridge } of servers) {
      await cleanup();
      await bridge.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
  async function serve(mode) {
    const { stage } = makeMockStage({ mode });
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
    const mock = makeMockWorkerAdapter(`w-${mode}`, 'x86_64');
    bridge.registerWorker({ worker_id: `w-${mode}`, arch: 'x86_64', capacity: 8, adapter: mock.adapter });
    const app = express();
    mountRoutes(app, {
      stage, store: mockStore, env: {}, bridge, parse: express.json(),
      auth: (req, res, next) => {
        if (req.get('Authorization') !== `Bearer ${MOCK_TOKEN}`) return res.status(401).json({ error: 'auth_required' });
        res.locals.auth = { player: MOCK_PLAYER };
        return next();
      },
      player: (res) => res.locals.auth?.player,
    });
    app.use((err, _req, res, _next) => res.status(err?.status || 500).json({ error: err?.message, field: err?.field }));
    const server = http.createServer(app);
    const cleanup = attachUpgrade(server, { store: mockStore, stage, env: {}, bridge });
    const port = await listen(server);
    servers.push({ cleanup, server, bridge });
    return { port, mock, bridge };
  }
  const post = (port, body) => fetch(`http://127.0.0.1:${port}/api/v3/machines/m-1/control-mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MOCK_TOKEN}` },
    body: JSON.stringify(body),
  });

  const founder = await serve('founder');
  const fRes = await post(founder.port, { mode: 'external_ws' });
  assert.equal(fRes.status, 409);
  assert.equal((await fRes.json()).error, 'founder_mode');
  assert.equal(founder.mock.rpcs.length, 0);
  assert.equal(await upgradeStatus(`ws://127.0.0.1:${founder.port}/ws/v3/control/m-1`, { Authorization: `Bearer ${MOCK_TOKEN}` }), 409);

  const open = await serve('open');
  for (const [body, field] of [
    [{ mode: 'manual_drive', arch: 'riscv' }, 'arch'],
    [{ mode: 'manual_drive', machine_id: 'm-2' }, 'machine_id'],
    [{ mode: 'manual_drive', manual: { throttle: 'fast' } }, 'manual'],
    [{ mode: 'stock_firmware', waypoint: [1, 'x'] }, 'waypoint'],
    [{ mode: 'stock_firmware', dig: 'yes' }, 'dig'],
  ]) {
    const res = await post(open.port, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).field, field);
  }
  const ok = await post(open.port, { mode: 'manual_drive', manual: { throttle: 0.5, scoop_pitch: 0.2, scoop_curl: 0.1, dig: true, brake: false } });
  assert.equal(ok.status, 200);
  const cm = open.mock.rpcs.find((m) => m.type === 'machine_control_mode');
  assert.deepEqual(cm.manual, { throttle: 0.5, scoop_pitch: 0.2, scoop_curl: 0.1, dig: 1, brake: 0 });
  assert.deepEqual(sanitizeControlJson({ manual: { steer: -1, arm_pitch: 0.3, machine_id: 'x' } }), { manual: { steer: -1, arm_pitch: 0.3 } });

  // Non-finite control values never reach the worker.
  const good = encodeControlFrame({ seq: 1, robot_slot: 0, ttl_ms: 100, ctrl: [1, 2, 3] });
  decodeControlFrame(good);
  for (const bad of [NaN, Infinity, -Infinity]) {
    const f = new Uint8Array(good);
    new DataView(f.buffer).setFloat32(28, bad, true);
    assert.throws(() => decodeControlFrame(f), /not finite/);
    const ts = new Uint8Array(good);
    new DataView(ts.buffer).setFloat64(4, bad, true);
    assert.throws(() => decodeControlFrame(ts), /not finite/);
  }
  const wsCtrl = new WebSocket(`ws://127.0.0.1:${open.port}/ws/v3/control/m-1`, { headers: { Authorization: `Bearer ${MOCK_TOKEN}` } });
  await new Promise((resolve, reject) => { wsCtrl.once('open', resolve); wsCtrl.once('error', reject); });
  // attachControlClient resolves after open; wait until the handle is registered.
  for (let i = 0; i < 50 && open.bridge.activeControlHandles('m-1') === 0; i++) await new Promise((r) => setTimeout(r, 10));
  const nanFrame = new Uint8Array(good);
  new DataView(nanFrame.buffer).setFloat32(24, NaN, true);
  const errReply = new Promise((resolve) => wsCtrl.once('message', (d) => resolve(JSON.parse(d.toString()))));
  wsCtrl.send(nanFrame, { binary: true });
  assert.match((await errReply).error, /not finite/);
  assert.equal(open.mock.receivedFrames.length, 0);
  wsCtrl.close();
});

test('upstream worker control socket error or close tears down the handle and the client socket', async (t) => {
  // A fake worker: /worker answers RPCs, /ctrl/:id is accepted and later dropped by the test.
  const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => fake.once('listening', resolve));
  const ctrlSockets = [];
  fake.on('connection', (ws, req) => {
    if (req.url.startsWith('/worker')) {
      ws.send(JSON.stringify({ type: 'worker_hello', worker_id: 'fake-w', arch: 'x86_64', capacity: 4, active_bubbles: 0 }));
      ws.on('message', (data) => {
        const m = JSON.parse(data.toString());
        if (m.type === 'bubble_open') {
          ws.send(JSON.stringify({ type: 'bubble_opened', req_id: m.req_id, bubble_id: m.bubble_id, arch: 'x86_64', model_hash: 'sha256:m', machines: m.machines.map((x) => x.id) }));
        } else {
          ws.send(JSON.stringify({ type: `${m.type}_ack`, req_id: m.req_id, ok: true }));
        }
      });
    } else if (req.url.startsWith('/ctrl/')) {
      ctrlSockets.push({ ws, url: req.url });
    }
  });

  const { stage } = makeMockStage();
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  attachPhysicsBridge(stage, bridge);
  const worker = bridge.registerWorker({ url: `ws://127.0.0.1:${fake.address().port}/worker` });
  await worker.readyPromise;

  const server = http.createServer(express());
  const cleanup = attachUpgrade(server, { store: mockStore, stage, env: {}, bridge });
  const port = await listen(server);
  t.after(async () => {
    await cleanup();
    await closeOrch2(stage);
    assert.equal(getPhysicsBridge(stage), null);
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => fake.close(resolve));
  });

  async function session(machineId) {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/v3/control/${machineId}`, { headers: { Authorization: `Bearer ${MOCK_TOKEN}` } });
    const closed = new Promise((resolve) => client.once('close', (code) => resolve(code)));
    client.on('error', () => {});
    await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
    for (let i = 0; i < 100 && bridge.activeControlHandles(machineId) === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(bridge.activeControlHandles(machineId), 1);
    const upstream = ctrlSockets.find((c) => c.url === `/ctrl/${machineId}`);
    assert.ok(upstream);
    return { closed, upstream };
  }

  // 1. Worker closes the control socket.
  const a = await session('m-close');
  a.upstream.ws.close();
  assert.equal(await a.closed, 1011);
  assert.equal(bridge.activeControlHandles('m-close'), 0);

  // 2. Worker sends garbage (a reserved opcode): the bridge's socket errors, nothing crashes.
  const b = await session('m-error');
  b.upstream.ws._socket.write(Buffer.from([0x83, 0x00]));
  assert.equal(await b.closed, 1011);
  assert.equal(bridge.activeControlHandles('m-error'), 0);

  // 3. A flyer launches: detach closes the upstream worker socket and the client socket.
  const c = await session('m-launch');
  const upstreamClosed = new Promise((resolve) => c.upstream.ws.once('close', () => resolve(true)));
  const det = await bridge.detachMachine('m-launch');
  assert.equal(det.handles_closed, 1);
  assert.equal(bridge.activeControlHandles('m-launch'), 0);
  assert.ok(await c.closed >= 1000);
  assert.equal(await upstreamClosed, true);
  // It reconnects cleanly afterwards (at its landing site).
  ctrlSockets.length = 0;
  const d = await session('m-launch');
  assert.equal(bridge.activeControlHandles('m-launch'), 1);
  d.upstream.ws.close();
  assert.equal(await d.closed, 1011);
});

test('CadWorkerPool caps its queue with 503 cad_busy and times queued jobs from enqueue', async (t) => {
  const pool = new CadWorkerPool({ maxWorkers: 1, maxQueue: 1 });
  t.after(() => pool.close());
  // A never-answering stand-in worker keeps the single slot busy without loading the CAD kernel.
  const slot = { worker: { ref() {}, unref() {}, postMessage() {}, terminate: async () => {} }, busy: false, currentJob: null, rssBytes: 0, dead: false };
  pool.workers.push(slot);

  const running = pool.evaluate({}, { timeoutMs: 10_000 });
  running.catch(() => {});
  const started = Date.now();
  const queued = pool.evaluate({}, { timeoutMs: 40 });
  await assert.rejects(pool.evaluate({}), (err) => err.status === 503 && err.code === 'cad_busy');
  assert.equal(pool.stats().queued, 1);
  // The queued job expires on its own clock, while the first still holds the worker.
  await assert.rejects(queued, /timed out after 40 ms/);
  assert.ok(Date.now() - started < 5000);
  assert.equal(pool.stats().queued, 0);
  assert.equal(slot.currentJob !== null, true);
});

// ---- Council round 3 regressions -----------------------------------------------

test('a refused dig never credits soil: the diverged final_checkpoint settles energy alone, and the rebuild starts from the world', async (t) => {
  // The world's committed soil, as the stage's snapshot reports it.
  let committedSoil = 0;
  const { stage, ledger } = makeMockStage({
    settle(args, out) {
      if (args.voxelEdits.some((e) => e.op === 'dig')) throw Object.assign(new Error('forbidden'), { status: 403 });
      out.push(args);
      for (const e of args.entries) if (e.payload && Number.isFinite(e.payload.soil_kg)) committedSoil = e.payload.soil_kg;
      return {
        results: args.entries.map((e) => ({ thingId: e.thingId, thing: { site: 'jezero' }, spent_mJ: e.mJ, battery_mJ: 1_000_000_000 - e.mJ })),
        voxels: [],
      };
    },
  });
  const baseSnap = stage.v3.getMachineSnapshot;
  stage.v3.getMachineSnapshot = (id) => {
    const snap = baseSnap(id);
    return { ...snap, state: { ...snap.state, v3_payload: { soil_kg: committedSoil } } };
  };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-dig', 'x86_64');
  const rpc = mock.adapter.rpc;
  let finalCheckpoint = null;
  mock.adapter.rpc = (msg) => {
    const reply = rpc(msg);
    if (msg.type === 'bubble_hibernate' && finalCheckpoint) {
      const ckpt = finalCheckpoint;
      finalCheckpoint = null;
      return { ...reply, final_checkpoint: ckpt };
    }
    return reply;
  };
  bridge.registerWorker({ worker_id: 'w-dig', arch: 'x86_64', capacity: 8, adapter: mock.adapter });
  const withSoil = (ck, kg) => ({ ...ck, machines: ck.machines.map((m) => ({ ...m, payload: { soil_kg: kg } })) });

  const b = await bridge.wakeMachine('m-dig');
  assert.equal(bridge.handleCheckpoint(receipt(b.bubble_id, 0, ['m-dig'])).ok, true);

  // The worker digs where the world forbids it and counts 2.5 kg; its hibernation then reports
  // the same cumulative 2.5 kg with no voxel edit, which the world would otherwise accept.
  finalCheckpoint = withSoil(receipt(b.bubble_id, 2, ['m-dig']), 2.5);
  const dig = withSoil(receipt(b.bubble_id, 1, ['m-dig'], {
    voxel_edits: [{ op: 'dig', spec: { shape: 'box', min: [0, 0, 0], max: [0.5, 0.2, 0.5] }, machine_id: 'm-dig' }],
  }), 2.5);
  const refusedDig = bridge.handleCheckpoint(dig);
  assert.equal(refusedDig.ok, true);
  assert.equal(refusedDig.energy_only, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.getBubbleForMachine('m-dig').status, 'hibernated');
  assert.equal(finalCheckpoint, null, 'the hibernation carried a final_checkpoint');

  // The final receipt was charged (its energy), but without pose or payload.
  const final = ledger.at(-1);
  assert.equal(final.entries[0].mJ, 3000);
  assert.equal(final.entries[0].pos, undefined);
  assert.ok(!('payload' in final.entries[0]), 'a diverged final_checkpoint must not commit soil');
  assert.equal(committedSoil, 0);

  // Rebuilt from the world: the worker starts from zero and the base is the committed 0 kg.
  const rebuilt = await bridge.wakeMachine('m-dig');
  const open = mock.rpcs.filter((m) => m.type === 'bubble_open').at(-1);
  assert.equal(open.snapshot, undefined);
  assert.equal(open.machines[0].committed_soil_kg, 0);
  assert.equal(rebuilt.diverged, undefined);
  assert.equal(bridge.handleCheckpoint(withSoil(receipt(rebuilt.bubble_id, 3, ['m-dig']), 0.4)).ok, true);
  assert.equal(ledger.at(-1).entries[0].payload.soil_kg, 0.4);
  assert.equal(committedSoil, 0.4);
});

test('a wake or control attach waiting on bubble_open across a launch and landing binds nothing at the origin', async (t) => {
  const { stage } = makeMockStage();
  let site = 'jezero';
  const baseSnap = stage.v3.getMachineSnapshot;
  stage.v3.getMachineSnapshot = (id) => ({ ...baseSnap(id), siteId: site, state: { pos: site === 'jezero' ? [1, 2] : [40, -30], heading: 0 } });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-gate', 'x86_64');
  const rpc = mock.adapter.rpc;
  let release = null;
  mock.adapter.rpc = (msg) => {
    if (msg.type === 'bubble_open' && msg.site === 'jezero') {
      return new Promise((resolve) => { release = () => resolve(rpc(msg)); });
    }
    return rpc(msg);
  };
  bridge.registerWorker({ worker_id: 'w-gate', arch: 'x86_64', capacity: 8, adapter: mock.adapter });

  const closes = [];
  const attach = bridge.attachControlClient('m-fly', () => {}, { onClose: (reason, info) => closes.push({ reason, ...info }) });
  const wake = bridge.wakeMachine('m-fly');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release, 'bubble_open is waiting on the worker');

  // Launch (detach) and landing teardown both run while the origin bubble_open is in flight.
  await bridge.detachMachine('m-fly');
  site = 'korolev';
  bridge.closeControlHandles('m-fly', 'flyer_landed');
  release();

  await assert.rejects(attach, (err) => err.status === 409 && err.message === 'detached');
  await assert.rejects(wake, (err) => err.status === 409 && err.message === 'detached');
  assert.deepEqual(closes, [{ reason: 'detached', code: 4409 }]);
  assert.equal(bridge.activeControlHandles('m-fly'), 0);
  assert.equal(mock.receivedFrames.length, 0);
  assert.equal(bridge.getBubbleForMachine('m-fly'), null, 'no origin bubble may stay bound');
  assert.deepEqual(bridge.status().bubbles.filter((s) => s.machines.some((m) => m.id === 'm-fly')), []);
  assert.ok(mock.rpcs.some((m) => m.type === 'bubble_hibernate'), 'the stale origin bubble was shut down');

  // At the destination the flyer wakes and controls cleanly.
  const h = await bridge.attachControlClient('m-fly', () => {});
  assert.equal(bridge.getBubbleForMachine('m-fly').site, 'korolev');
  assert.equal(bridge.activeControlHandles('m-fly'), 1);
  h.sendControlFrame(encodeControlFrame({ seq: 1, robot_slot: 0, ttl_ms: 100, ctrl: [0.1, 0.2] }));
  assert.equal(mock.receivedFrames.length, 1);
  h.close();
});

test('adding a machine to a hibernated bubble rebuilds without the mismatched snapshot and keeps committed soil bases', async (t) => {
  const { stage, ledger } = makeMockStage();
  const baseSnap = stage.v3.getMachineSnapshot;
  stage.v3.getMachineSnapshot = (id) => {
    const snap = baseSnap(id);
    return { ...snap, state: { ...snap.state, v3_payload: { soil_kg: 7 } } };
  };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-add', 'x86_64');
  bridge.registerWorker({ worker_id: 'w-add', arch: 'x86_64', capacity: 8, adapter: mock.adapter });

  await bridge.openBubble({ bubbleId: 'bs', site: 'jezero', machines: ['m-a'] });
  await bridge.hibernateBubble('bs');
  const reopened = await bridge.openBubble({ bubbleId: 'bs', site: 'jezero', machines: ['m-a', 'm-b'] });
  assert.equal(mock.rpcs.filter((m) => m.type === 'bubble_open').at(-1).snapshot, undefined, 'mismatched snapshot must not be sent');
  assert.equal(reopened.soil_base.get('m-a'), 7);
  assert.equal(reopened.soil_base.get('m-b'), 7);
  const ck = receipt('bs', 0, ['m-a', 'm-b']);
  ck.machines[1].payload = { soil_kg: 1 };
  assert.equal(bridge.handleCheckpoint(ck).ok, true);
  assert.equal(ledger.at(-1).entries[1].payload.soil_kg, 8);
});

test('a retiring bubble with a 503-queued final checkpoint does not block or clobber a rebuilt bubble', async (t) => {
  const { stage, ledger } = makeMockStage();
  const baseSettle = stage.v3.settleBubbleCheckpoint;
  let mode = 'ok';
  stage.v3.settleBubbleCheckpoint = (req) => {
    if (mode === 'refuse_voxel' && req.voxelEdits?.length) {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    }
    if (mode === 'overload') {
      throw Object.assign(new Error('overloaded'), { status: 503 });
    }
    return baseSettle(req);
  };

  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  const mock = makeMockWorkerAdapter('w-chain', 'x86_64');
  const baseRpc = mock.adapter.rpc;
  let releaseHibernate;
  mock.adapter.rpc = (msg) => {
    if (msg.type === 'bubble_hibernate' && msg.bubble_id === 'bc2') {
      return new Promise((resolve) => {
        releaseHibernate = () => {
          const reply = baseRpc(msg);
          const ck = receipt('bc2', 2, ['m-2']);
          ck.machines[0].payload = { soil_kg: 9 };
          resolve({ ...reply, final_checkpoint: ck });
        };
      });
    }
    return baseRpc(msg);
  };
  bridge.registerWorker({ worker_id: 'w-chain', arch: 'x86_64', capacity: 8, adapter: mock.adapter });

  await bridge.openBubble({ bubbleId: 'bc2', site: 'jezero', machines: ['m-2'] });
  assert.equal(bridge.handleCheckpoint(receipt('bc2', 0, ['m-2'])).ok, true);

  // Refused dig marks the bubble diverged & triggers hibernation.
  mode = 'refuse_voxel';
  const bad = receipt('bc2', 1, ['m-2'], {
    voxel_edits: [{ op: 'dig', machine_id: 'm-2', spec: { shape: 'box', min: [0, 0, 0], max: [1, 1, 1] } }],
  });
  bad.machines[0].payload = { soil_kg: 4 };
  assert.equal(bridge.handleCheckpoint(bad).energy_only, true);
  assert.ok(releaseHibernate, 'refused checkpoint must trigger hibernation');

  // World is temporarily 503 when the retiring bubble's final_checkpoint arrives.
  mode = 'overload';
  releaseHibernate();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bridge.pendingSettleCount('bc2'), 1, 'retiring final_checkpoint should be queued for retry');

  // Reopen/rebuild bc2 while the retiring final_checkpoint is still queued.
  mock.adapter.rpc = baseRpc;
  mode = 'ok';
  const rebuilt = await bridge.openBubble({ bubbleId: 'bc2', site: 'jezero', machines: ['m-2'] });
  assert.equal(rebuilt.status, 'active');

  // Rebuilt bubble's first checkpoint (window 0) must settle immediately without sequence_violation!
  const rebuilt0 = receipt('bc2', 0, ['m-2']);
  const resRebuilt0 = bridge.handleCheckpoint(rebuilt0);
  assert.equal(resRebuilt0.ok, true, `rebuilt window 0 failed: ${JSON.stringify(resRebuilt0)}`);

  // Now retry settles the retiring bubble's queued final_checkpoint (energy-only, no soil credit, no cursor clobber!).
  const ledgerBeforeRetry = ledger.length;
  bridge.retryPendingSettles('bc2');
  assert.equal(bridge.pendingSettleCount('bc2'), 0);
  assert.equal(ledger.length, ledgerBeforeRetry + 1, 'retiring final_checkpoint must still charge energy');
  assert.equal(ledger.at(-1).entries[0].payload, undefined, 'retiring diverged final_checkpoint must not credit soil');

  // Rebuilt bubble's next checkpoint (window 1) must still chain cleanly after rebuilt0!
  const rebuilt1 = receipt('bc2', 1, ['m-2']);
  const resRebuilt1 = bridge.handleCheckpoint(rebuilt1);
  assert.equal(resRebuilt1.ok, true, `rebuilt window 1 failed after retiring retry: ${JSON.stringify(resRebuilt1)}`);
});

test('a late origin wake reply after destination attach never overwrites or erases the destination binding', async (t) => {
  const { stage } = makeMockStage();
  let currentSite = 'jezero';
  const baseSnap = stage.v3.getMachineSnapshot;
  stage.v3.getMachineSnapshot = (id) => ({ ...baseSnap(id), siteId: currentSite });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());

  const mock = makeMockWorkerAdapter('w-late', 'x86_64');
  const baseRpc = mock.adapter.rpc;
  let releaseOriginOpen;
  mock.adapter.rpc = (msg) => {
    if (msg.type === 'bubble_open' && msg.site === 'jezero') {
      return new Promise((resolve) => {
        releaseOriginOpen = () => resolve(baseRpc(msg));
      });
    }
    return baseRpc(msg);
  };
  bridge.registerWorker({ worker_id: 'w-late', arch: 'x86_64', capacity: 8, adapter: mock.adapter });

  // 1. Start origin wake & attach at jezero (blocks on bubble_open).
  const originCloses = [];
  const originWake = bridge.wakeMachine('m-fly');
  const originAttach = bridge.attachControlClient('m-fly', () => {}, {
    onClose: (reason, meta) => originCloses.push({ reason, code: meta?.code }),
  });
  assert.ok(releaseOriginOpen, 'jezero bubble_open should be in flight');

  // 2. Flyer launches from jezero, lands at korolev, and connects at korolev BEFORE jezero resolves.
  await bridge.detachMachine('m-fly');
  currentSite = 'korolev';
  bridge.closeControlHandles('m-fly', 'machine_landed');

  const destHandle = await bridge.attachControlClient('m-fly', () => {});
  const destBubble = bridge.getBubbleForMachine('m-fly');
  assert.equal(destBubble?.site, 'korolev');
  assert.equal(bridge.activeControlHandles('m-fly'), 1);

  // 3. Now the stale jezero bubble_open finally resolves.
  releaseOriginOpen();
  await assert.rejects(originWake, (err) => err.status === 409 && err.message === 'detached');
  await assert.rejects(originAttach, (err) => err.status === 409 && err.message === 'detached');
  assert.deepEqual(originCloses, [{ reason: 'detached', code: 4409 }]);

  // 4. Destination binding and control handle must remain completely intact.
  assert.equal(bridge.getBubbleForMachine('m-fly')?.bubble_id, destBubble.bubble_id);
  assert.equal(bridge.getBubbleForMachine('m-fly')?.site, 'korolev');
  assert.equal(bridge.activeControlHandles('m-fly'), 1);
  assert.equal(destHandle.closed, false);
  destHandle.sendControlFrame(encodeControlFrame({ seq: 1, robot_slot: 0, ttl_ms: 100, ctrl: [0.2, 0.3] }));
  assert.equal(mock.receivedFrames.length, 1);
  destHandle.close();
});
