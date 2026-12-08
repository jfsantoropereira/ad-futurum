// Track E: driving a machine by code over MCP and HTTP, live, with the real Python MuJoCo worker.
//
// machine_telemetry (parked, then live), machine_actuate (a timed drive in simulation time that
// moves the rover and draws its battery, then holds), machine_set_damping (the canonical write
// path), machine_control_program (an adf-ctrl/1 state machine that drives to a target and ends in a
// terminal state, neither parked by the idle sweep nor clobbered by the world's program sync
// while it runs), owner and sign-in refusals, and clean books at the end.
//
// ADF_TEST_PYTHON names a Python with MuJoCo 4.1 (as the other live tests).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '../index.js';
import { makeBooks } from '../econ/books.js';
import { makeDesign } from '../input.js';
import { getPhysicsBridge } from '../v3/orch2-physics.js';
import { makeTestReadBudget, PASSWORD } from './fixture.js';
import { flat, make } from './world-fixture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TOKEN = 'track-e-tok';
const LIVE_SKIP = process.env.ADF_TEST_PYTHON ? false : 'set ADF_TEST_PYTHON to run the live MuJoCo code-control test';

// A four-wheel skid-steer adf/1 rover with a sensor mast on a damped hinge (a tunable joint damper).
function controlRover() {
  const wheel = (id) => ({ id, solids: [{ id: 'rim_' + id, material: 'aluminum', cad: { op: 'cylinder', radius: 0.35, height: 0.24, rot: [90, 0, 0] } }] });
  const drive = { mode: 'velocity', power_w: 2500, damping: 400, max_effort: 900 };
  const corners = { wheel_fl: [0.75, -0.72], wheel_fr: [0.75, 0.72], wheel_rl: [-0.75, -0.72], wheel_rr: [-0.75, 0.72] };
  return {
    format: 'adf/1', name: 'Track E Rover', kind: 'vehicle',
    links: [
      { id: 'chassis', root: true, pos: [0, 0.62, 0], solids: [{ id: 'hull', material: 'aluminum', cad: { op: 'box', size: [1.8, 0.3, 1.1] } }] },
      ...Object.keys(corners).map(wheel),
      { id: 'mast', solids: [{ id: 'mast_bar', material: 'aluminum', cad: { op: 'box', size: [0.08, 0.6, 0.08], pos: [0, 0.3, 0] } }] },
    ],
    joints: [
      ...Object.entries(corners).map(([link, [x, z]]) => ({
        id: 'j_' + link, type: 'continuous', parent: 'chassis', child: link, parent_pos: [x, -0.27, z], axis: [0, 0, 1], actuator: drive,
      })),
      { id: 'j_mast', type: 'revolute', parent: 'chassis', child: 'mast', parent_pos: [-0.6, 0.15, 0], axis: [0, 0, 1], limits: [-15, 15], joint_damping: 5, armature: 0.05 },
    ],
    components: [
      { type: 'battery', link: 'chassis', pos: [-0.2, 0.02, 0], size: [0.8, 0.18, 0.6], chem: 'nmc' },
      { type: 'computer', link: 'chassis', pos: [0.25, 0.05, 0], size: [0.22, 0.12, 0.3] },
      { type: 'starlink', link: 'chassis', pos: [0, 0.2, 0] },
      ...Object.keys(corners).map((link) => ({ type: 'wheel_drive', link, joint: 'j_' + link, radius: 0.35, width: 0.24 })),
      { type: 'damper', id: 'd_front', link: 'chassis', joint: 'j_mast', damping: 50, min_damping: 5, max_damping: 300 },
    ],
  };
}

async function spawnWorker(t) {
  const child = spawn(process.env.ADF_TEST_PYTHON, [path.join(REPO_ROOT, 'physics-worker', 'server.py'),
    '--host', '127.0.0.1', '--port', '0', '--token', TOKEN], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  });
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Python worker startup timeout')), 15000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        resolve(JSON.parse(buf.slice(0, nl)));
      }
    });
    child.stderr.on('data', (chunk) => { buf += chunk.toString('utf8'); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Python worker exited early (${code}): ${buf}`));
    });
  });
}

function waitFor(check, ms, what, intervalMs = 250) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let timer = null;
    const step = async () => {
      let value;
      try { value = await check(); } catch (err) { reject(err); return; }
      if (value) {
        resolve(value);
      } else if (Date.now() - start > ms) {
        reject(new Error(`timed out waiting for ${what}`));
      } else {
        timer = setTimeout(step, intervalMs);
        timer.unref?.();
      }
    };
    timer = setTimeout(step, intervalMs);
    timer.unref?.();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('live MuJoCo: machine_telemetry, machine_actuate, machine_set_damping and an adf-ctrl/1 program over MCP and HTTP, owner-checked, books clean', {
  skip: LIVE_SKIP,
  timeout: 240_000,
}, async (t) => {
  const worker = await spawnWorker(t);
  const parent = process.env.DATA_DIR ?? process.env.TMPDIR ?? '/tmp';
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'adf-track-e-'));
  // Open world; dev placement lets the test grant Alice a plot without landing a ship.
  const prev = { ADF_WORLD: process.env.ADF_WORLD, ADF_DEV_PLACE: process.env.ADF_DEV_PLACE };
  process.env.ADF_WORLD = 'open';
  process.env.ADF_DEV_PLACE = '1';
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const env = { ...process.env, ADF_PHYSICS_TOKEN: TOKEN, ADF_PHYSICS_WORKERS: `ws://127.0.0.1:${worker.port}/worker` };
  let srv = null;
  t.after(async () => {
    try { await srv?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  srv = await startServer({
    root: REPO_ROOT, port: 0, dev: false, dataDir: path.join(dir, 'data'), env, rateScale: 1,
    readBudget: makeTestReadBudget(), worldProviders: new Map([['jezero', flat], ['korolev', flat]]),
  });
  const { world, store } = srv;
  const bridge = getPhysicsBridge(world);
  assert.ok(bridge, 'the server attached a physics bridge');
  await waitFor(() => bridge.status().workers.some((w) => w.status === 'online'), 15_000, 'worker_hello');
  const checkpointErrors = [];
  bridge.events.on('checkpoint_error', (e) => checkpointErrors.push(e));
  const ended = [];
  bridge.events.on('code_control_ended', (e) => ended.push(e));

  const base = `http://127.0.0.1:${srv.port}`;
  const http = async (route, { method = 'GET', token, body } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  const signup = async (name) => {
    const res = await http('/api/auth/signup', { method: 'POST', body: { name, password: PASSWORD } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const aliceAcct = await signup('ALICE');
  const bobAcct = await signup('BOB');
  const alice = store.player(aliceAcct.player.id);

  // The rover, on Alice's plot.
  const rover = makeDesign(controlRover());
  store.transaction(() => store.putDesign(alice.id, rover, true));
  world.land.grant(alice, 'jezero', { pos: [30, 5], side_m: 100 });
  const ID = 'rover-e';
  world.add([make(ID, alice, rover, { pos: [10, 10], time: Date.now() })], Date.now());
  const books = makeBooks(store.econ, world);

  const client = new Client({ name: 'track-e-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + aliceAcct.token } } }));
  t.after(() => client.close());
  const tools = new Set((await client.listTools()).tools.map(({ name }) => name));
  for (const name of ['machine_telemetry', 'machine_actuate', 'machine_set_damping', 'machine_control_program']) assert.ok(tools.has(name), name);
  const raw = (name, args = {}) => client.callTool({ name, arguments: args });
  const call = async (name, args = {}) => {
    const res = await raw(name, args);
    assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
    return JSON.parse(res.content[0].text);
  };
  const telemetry = () => call('machine_telemetry', { machine_id: ID });

  // 1. Parked: what the world knows, no bubble woken.
  const parked = await telemetry();
  assert.equal(parked.bubble_active, false);
  assert.equal(parked.source, 'parked');
  assert.equal(bridge.getBubbleForMachine(ID), null, 'a telemetry read never wakes a bubble');
  const battery0 = world.get(ID).state.battery_Wh;

  // 2. Owner, sign-in and input refusals (HTTP and MCP).
  assert.equal((await http(`/api/v3/machines/${ID}/actuate`, { method: 'POST', token: bobAcct.token, body: { throttle: 1 } })).status, 403);
  assert.equal((await http(`/api/v3/machines/${ID}/damping`, { method: 'POST', token: bobAcct.token, body: { dampers: { d_front: 80 } } })).status, 403);
  assert.equal((await http(`/api/v3/machines/${ID}/control-program`, { method: 'POST', token: bobAcct.token, body: { action: 'stop' } })).status, 403);
  assert.equal((await http(`/api/v3/machines/${ID}/actuate`, { method: 'POST', body: { throttle: 1 } })).status, 401);
  const badDur = await http(`/api/v3/machines/${ID}/actuate`, { method: 'POST', token: aliceAcct.token, body: { throttle: 1, duration_s: 60 } });
  assert.equal(badDur.status, 400);
  assert.match(JSON.stringify(badDur.body), /duration_s/);
  const badProgram = await raw('machine_control_program', {
    machine_id: ID, action: 'set', program: { format: 'adf-ctrl/1', initial: 'a', states: { a: { outputs: { throttle: 'sin(t_s)' } } } },
  });
  assert.ok(badProgram.isError);
  assert.match(badProgram.content[0].text, /bad_program.*disallowed function "sin"/s);
  assert.equal(bridge.getBubbleForMachine(ID), null, 'refused writes wake nothing');

  // 3. machine_actuate: 3 s of simulation time forward, then the worker holds it.
  const act = await call('machine_actuate', { machine_id: ID, throttle: 0.7, duration_s: 3 });
  assert.equal(act.control_mode, 'manual_drive');
  assert.equal(act.actuate.active, true);
  assert.equal(act.actuate.duration_s, 3);
  const live = await telemetry();
  assert.equal(live.bubble_active, true);
  assert.equal(live.source, 'live');
  assert.equal(live.actuate.active, true);
  const x0 = live.pos[0];
  assert.ok(Array.isArray(live.lidar_ranges_m) && live.lidar_ranges_m.length === 32);
  assert.ok(live.joints.j_wheel_fl && Number.isFinite(live.joints.j_wheel_fl.qd));
  await waitFor(async () => (await telemetry()).control_mode === 'brake_hold', 15_000, 'the actuation to expire into brake_hold');
  const afterAct = await telemetry();
  assert.equal(afterAct.actuate.active, false);
  const actDisp = afterAct.pos[0] - x0;
  assert.ok(actDisp > 1.5, `machine_actuate moved the rover: ${actDisp.toFixed(2)} m`);
  assert.ok(afterAct.battery_mJ < live.battery_mJ, 'and drew its battery');
  await sleep(1500);
  const held = await telemetry();
  await sleep(1000);
  const heldLater = await telemetry();
  assert.ok(held.speed_mps < 0.1 && Math.abs(heldLater.pos[0] - held.pos[0]) < 0.05, `then held: ${held.speed_mps} m/s`);
  await waitFor(() => ended.some((e) => e.machine_id === ID && e.reason === 'actuate_expired'), 5000, 'the bridge to follow the worker');
  assert.equal(bridge.getControlMode(ID), 'brake_hold');

  // 4. machine_set_damping: clamped to the damper's range, one canonical path, shown in telemetry.
  const damp = await call('machine_set_damping', { machine_id: ID, dampers: { d_front: 9000 } });
  assert.deepEqual(damp.applied, { d_front: 300 });
  const viaHttp = await http(`/api/v3/machines/${ID}/damping`, { method: 'POST', token: aliceAcct.token, body: { dampers: { d_front: 120 } } });
  assert.equal(viaHttp.status, 200, JSON.stringify(viaHttp.body));
  assert.deepEqual(viaHttp.body.applied, { d_front: 120 });
  const unknown = await raw('machine_set_damping', { machine_id: ID, dampers: { d_rear: 50 } });
  assert.ok(unknown.isError);
  assert.match(unknown.content[0].text, /d_rear: no damper component/);
  assert.equal((await telemetry()).dampers.d_front, 120);

  // 5. machine_control_program: wait, drive 6 m east of where it stands, settle, end.
  const start = await telemetry();
  const target = [Math.round((start.pos[0] + 6) * 100) / 100, Math.round(start.pos[2] * 100) / 100];
  const program = {
    format: 'adf-ctrl/1',
    initial: 'wait',
    vars: { peak: 0 },
    max_runtime_s: 60,
    states: {
      wait: { outputs: { brake: true }, transitions: [{ when: 'state_t_s >= 0.5', to: 'go' }] },
      go: {
        outputs: {
          target_x: target[0], target_z: target[1],
          throttle: 'clamp(target_dist_m / 4, 0.25, 0.7)',
          steer: 'clamp(target_bearing_deg / 30, -1, 1)',
          dampers: { d_front: '60' },
        },
        set_vars: { peak: 'max(peak, speed_mps)' },
        transitions: [{ when: 'target_dist_m < 1', to: 'settle' }, { when: 'lidar_front_m < 1', to: 'done' }],
      },
      settle: { outputs: { brake: true }, transitions: [{ when: 'speed_mps < 0.05 && state_t_s > 0.5', to: 'done' }] },
      done: { terminal: true },
    },
  };
  const setRes = await call('machine_control_program', { machine_id: ID, action: 'set', program });
  assert.equal(setRes.control_mode, 'program');
  assert.equal(setRes.program.state, 'wait');
  const states = new Set();
  const bubble = bridge.getBubbleForMachine(ID);
  // While it runs: the idle sweep (as if it had been idle for an hour), the stalled sweep and a
  // world program step start and stop for this machine leave it in `program` mode, awake.
  await waitFor(async () => {
    const tl = await telemetry();
    states.add(tl.program.state);
    return tl.program.state === 'go';
  }, 10_000, 'the program to start driving');
  await bridge.sweepIdleBubbles(Date.now() + 3_600_000);
  bridge.sweepStalledBubbles();
  bridge.handleProgramNote({ type: 'start', machineId: ID, key: 'track-e-probe', siteId: 'jezero', action: 'go_to', targetPos: [90, 50] });
  await sleep(300);
  assert.equal(bridge.getControlMode(ID), 'program', 'a world step dispatch keeps the code program');
  bridge.handleProgramNote({ type: 'stop', machineId: ID, key: 'track-e-probe', action: 'go_to', reason: 'cancelled' });
  await sleep(2000); // past the park grace
  assert.equal(bubble.status, 'active', 'never parked mid-run');
  const mid = await telemetry();
  assert.equal(mid.control_mode, 'program', 'never clobbered back to stock_firmware');
  assert.ok(mid.program.active);
  await waitFor(async () => {
    const tl = await telemetry();
    states.add(tl.program.state);
    return tl.program.active === false;
  }, 60_000, 'the program to reach its terminal state');
  const fin = await telemetry();
  assert.equal(fin.program.stopped_reason, 'terminal:done');
  assert.equal(fin.control_mode, 'brake_hold');
  assert.ok(states.has('go') && states.has('done'), [...states].join(','));
  const progDisp = Math.hypot(fin.pos[0] - start.pos[0], fin.pos[2] - start.pos[2]);
  const miss = Math.hypot(fin.pos[0] - target[0], fin.pos[2] - target[1]);
  assert.ok(progDisp > 4.5 && miss < 1.3, `the program drove ${progDisp.toFixed(2)} m, ${miss.toFixed(2)} m from its target`);
  assert.ok(fin.program.vars.peak > 0.3, `peak speed ${fin.program.vars.peak}`);
  assert.equal(fin.dampers.d_front, 60, 'program damper output went through set_damping');
  await waitFor(() => ended.some((e) => e.machine_id === ID && e.reason === 'terminal:done'), 5000, 'the bridge to see the program end');
  await waitFor(() => bubble.status === 'hibernated', 15_000, 'the bubble to park once the program ended');

  // 6. The world followed: pose and energy settled from the worker's receipts.
  await waitFor(() => Math.abs(world.get(ID).state.pos[0] - fin.pos[0]) < 0.05, 5000, 'the world pose to settle');
  const parkedAgain = await telemetry();
  assert.equal(parkedAgain.bubble_active, false);
  assert.equal(parkedAgain.program.stopped_reason, 'terminal:done');
  const battery1 = world.get(ID).state.battery_Wh;
  assert.ok(battery1 < battery0, `the battery paid for it: ${battery0} -> ${battery1} Wh`);

  // 7. Stop with no bubble running answers, and a program stop over HTTP too.
  const stopped = await http(`/api/v3/machines/${ID}/control-program`, { method: 'POST', token: aliceAcct.token, body: { action: 'stop' } });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));

  // 8. World settlement guard: a narrow cylinder dig removing 0 world voxels never credits soil_kg,
  // and a subsequent non-digging checkpoint carrying the worker's uncapped count cannot restore it.
  const patch = world.v3.getTerrainPatch('jezero', 50, 50, 2);
  const surfY = Array.isArray(patch.heights[0]) ? patch.heights[0][0] : patch.heights[Math.floor(patch.heights.length / 2)];
  const beforeSoil = world.v3.getMachineSnapshot(ID).thing.state.v3_payload?.soil_kg ?? 0;
  const settledNarrow = world.v3.settleBubbleCheckpoint({
    entries: [{
      thingId: ID, siteId: 'jezero', kind: 'actuate', mJ: 1000, ms: 1000,
      payload: { soil_kg: beforeSoil + 2.5 },
    }],
    voxelEdits: [{
      op: 'dig', actorId: ID,
      spec: { shape: 'cylinder', x: 50.125, z: 50.125, radius: 0.04, y0: surfY - 0.5, y1: surfY + 0.05 },
    }],
  });
  assert.equal(settledNarrow.results[0].thingId, ID, 'checkpoint settled');
  assert.equal(settledNarrow.results[0].thing.state.v3_payload?.soil_kg ?? 0, beforeSoil, 'no soil credited without world voxel removal');
  const settledFollowup = world.v3.settleBubbleCheckpoint({
    entries: [{
      thingId: ID, siteId: 'jezero', kind: 'actuate', mJ: 1000, ms: 1000,
      payload: { soil_kg: beforeSoil + 2.5 },
    }],
    voxelEdits: [],
  });
  assert.equal(settledFollowup.results[0].thing.state.v3_payload?.soil_kg ?? 0, beforeSoil, 'subsequent non-dig checkpoint cannot restore clipped soil');

  t.diagnostic(`actuate: ${actDisp.toFixed(2)} m in 3 s, ${(live.battery_mJ - afterAct.battery_mJ).toFixed(0)} mJ`);
  t.diagnostic(`program: ${progDisp.toFixed(2)} m, ${miss.toFixed(2)} m from target, peak ${fin.program.vars.peak.toFixed(2)} m/s, states ${[...states].join('>')}`);
  t.diagnostic(`battery ${battery0.toFixed(1)} -> ${battery1.toFixed(1)} Wh`);
  assert.deepEqual(checkpointErrors, []);
  const check = books.check();
  assert.deepEqual(check.violations, []);
  assert.equal(check.sites.jezero.verdict, 'clean');
});
