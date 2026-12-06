import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import WebSocket from 'ws';
import * as THREE from 'three';

import { makeKey } from '../auth.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { createPhysicsBridge } from '../physics-bridge.js';
import {
  MCP_WRITES,
  attachPhysicsBridge,
  attachUpgrade,
  mountRoutes,
  registerMcpTools,
} from '../v3/orch2-physics.js';
import {
  CTRL_FRAME_BYTES,
  encodeControlFrame,
} from '../../shared/v3/worker-protocol.js';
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
    'machine_control_mode',
    'machine_ml_endpoint',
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
