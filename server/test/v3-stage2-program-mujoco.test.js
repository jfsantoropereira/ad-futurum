// V3.5 Stage 2.3: an `adf/1` vehicle's program steps (go_to, dig, dump, grade) run only in a
// live MuJoCo bubble, never on the kinematic planner; the bubble's answer (goal reached, or a
// physical failure) moves the program on, into its `on` fallback, or stops it. Grandfathered
// `adf/0` machines keep the planner. Every run ends with clean books.
//
// The live tests spawn the real Python MuJoCo worker (physics-worker/server.py) when
// ADF_TEST_PYTHON names a Python with MuJoCo 4.1, as server/test/v3-physics-bridge.test.js does.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { makeKey } from '../auth.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { createPhysicsBridge } from '../physics-bridge.js';
import { attachPhysicsBridge, close as closeOrch2 } from '../v3/orch2-physics.js';
// Registers the adf/1 pipeline stages (CAD, structure, thermal, propulsion) makeDesign uses.
import '../v3/mount.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Rolling ground with a scatter of 10-15 cm stones on the drive from (10, 10) to (16, 10),
// and a 2.5 m wall at x > 53.5 for the rovers that must fail.
const WALL_X = 53.5;
const rollingAt = (x, z) => 0.06 * Math.sin(0.9 * x) * Math.cos(0.7 * z) + 0.03 * Math.sin(2.3 * x + 1.1 * z);
const PEBBLES = [[11.6, 9.4], [12.4, 10.7], [13.3, 9.8], [14.1, 10.5], [15.0, 9.3], [12.9, 11.6], [14.6, 8.7]];
const rough = {
  ...flat,
  version: 'b3-rough-wall',
  heightAt: (x, z) => rollingAt(x, z) + (x > WALL_X ? 2.5 : 0),
  stones: {
    scatter(T, tx, tz) {
      if (T !== 0 || tx !== 0 || tz !== 0) return [];
      return PEBBLES.map(([x, z], i) => ({
        x, z, y: rollingAt(x, z), sx: 0.11 + 0.01 * (i % 4), sy: 0.13, sz: 0.11 + 0.01 * ((i + 1) % 4),
        rot: 0.4 * i, tilt: 0.05, kind: 0, col: 1, sink: 0.3, id: i,
      }));
    },
  },
};

// A four-wheel skid-steer rover in the adf/1 format: battery, computer, link, a drive on each wheel.
function adf1Rover() {
  const wheel = (id) => ({
    id, solids: [{ id: 'rim_' + id, material: 'aluminum', cad: { op: 'cylinder', radius: 0.35, height: 0.24, rot: [90, 0, 0] } }],
  });
  const drive = { mode: 'velocity', power_w: 2500, damping: 400, max_effort: 900 };
  const corners = { wheel_fl: [0.75, -0.72], wheel_fr: [0.75, 0.72], wheel_rl: [-0.75, -0.72], wheel_rr: [-0.75, 0.72] };
  return {
    format: 'adf/1', name: 'B3 Skid Rover', kind: 'vehicle',
    links: [
      { id: 'chassis', root: true, pos: [0, 0.62, 0], solids: [{ id: 'hull', material: 'aluminum', cad: { op: 'box', size: [1.8, 0.3, 1.1] } }] },
      ...Object.keys(corners).map(wheel),
    ],
    joints: Object.entries(corners).map(([link, [x, z]]) => ({
      id: 'j_' + link, type: 'continuous', parent: 'chassis', child: link, parent_pos: [x, -0.27, z], axis: [0, 0, 1], actuator: drive,
    })),
    components: [
      { type: 'battery', link: 'chassis', pos: [-0.2, 0.02, 0], size: [0.8, 0.18, 0.6], chem: 'nmc' },
      { type: 'computer', link: 'chassis', pos: [0.25, 0.05, 0], size: [0.22, 0.12, 0.3] },
      { type: 'starlink', link: 'chassis', pos: [0, 0.2, 0] },
      ...Object.keys(corners).map((link) => ({ type: 'wheel_drive', link, joint: 'j_' + link, radius: 0.35, width: 0.24 })),
    ],
  };
}

async function makeStage(t) {
  const h = await harness(t, { start: EPOCH, provider: rough });
  const dir = h.dir;
  const buggy = h.design('starter-buggy.json');
  h.close();

  const clock = { now: EPOCH };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const world = await makeWorld(store, new Map([['jezero', rough], ['korolev', rough]]), {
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
  const alice = store.createPlayer('ALICE', makeKey().keyHash);
  const rover = makeDesign(adf1Rover());
  store.transaction(() => store.putDesign(alice.id, rover, true));
  world.land.grant(alice, 'jezero', { pos: [30, 5], side_m: 100 });
  t.after(() => {
    world.close();
    store.close();
  });
  async function at(to) {
    clock.now = Math.max(clock.now, to);
    while (world.runTurn()) await yieldTurn();
  }
  return { clock, store, world, books, alice, rover, buggy, at };
}

function assertBooksClean(books) {
  const check = books.check();
  assert.deepEqual(check.violations, []);
  assert.equal(check.sites.jezero.verdict, 'clean');
}

const flush = async () => {
  for (let i = 0; i < 3; i++) await yieldTurn();
};

test('adf/1 go_to never moves kinematically: with no worker online it waits in place for MuJoCo', async (t) => {
  const { clock, store, world, books, alice, rover, at } = await makeStage(t);
  world.add([make('rover-a', alice, rover, { pos: [10, 10], time: clock.now })], clock.now);
  assert.equal(world.v3.isAdf1Vehicle('rover-a'), true);

  // Physical failures are fallback reasons a program may handle on its physical steps.
  world.program(alice, 'rover-a', [{ kind: 'go_to', pos: [16, 10], on: { stalled: [{ kind: 'wait', seconds: 2 }], tipped: [{ kind: 'wait', seconds: 2 }] } }]);
  assert.throws(() => world.program(alice, 'rover-a', [{ kind: 'wait', seconds: 2, on: { stalled: [{ kind: 'wait', seconds: 2 }] } }]),
    (err) => err.status === 400);

  for (let i = 1; i <= 12; i++) await at(EPOCH + i * 10_000);
  let got = world.get('rover-a');
  assert.deepEqual(got.state.pos, [10, 10], 'no teleport, no interpolation');
  assert.equal(got.thing.status, 'waiting');
  assert.equal(got.thing.reason, 'physics');
  assert.equal(got.thing.waiting?.detail?.step, 'go_to');
  assert.deepEqual(world.v3.physicsStep('rover-a').legs, [{ pos: [16, 10], dig: false }]);

  // A bridge with no worker: the step is taken but stays pending, and still nothing moves.
  const bridge = createPhysicsBridge({ stage: world, store, env: {}, idleTimeoutMs: 0, now: () => clock.now });
  attachPhysicsBridge(world, bridge);
  t.after(() => closeOrch2(world));
  await flush();
  assert.equal(bridge.programStep('rover-a')?.status, 'pending');
  for (let i = 13; i <= 20; i++) await at(EPOCH + i * 10_000);
  // A direct command takes the same road.
  world.command(alice, 'rover-a', { kind: 'go_to', pos: [10, 16] });
  for (let i = 21; i <= 30; i++) await at(EPOCH + i * 10_000);
  await flush();
  got = world.get('rover-a');
  assert.deepEqual(got.state.pos, [10, 10]);
  assert.equal(got.thing.reason, 'physics');
  assert.deepEqual(bridge.programStep('rover-a')?.legs, [{ pos: [10, 16], dig: false }]);
  assert.equal(bridge.programStep('rover-a')?.status, 'pending');
  assert.ok(got.state.battery_Wh < rover.stats.perf.battery_Wh, 'the computer still draws while it waits');
  assertBooksClean(books);
});

test('the physics driver ends steps: complete moves on, failure runs the on fallback or stops in place; adf/0 keeps the planner', async (t) => {
  const { clock, world, books, alice, rover, buggy, at } = await makeStage(t);
  world.add([
    make('rover-a', alice, rover, { pos: [10, 10], time: clock.now }),
    make('rover-b', alice, rover, { pos: [10, 0], time: clock.now }),
    make('buggy-1', alice, buggy, { pos: [20, -20], time: clock.now, battery_Wh: 500 }),
  ], clock.now);
  const notes = [];
  const off = world.v3.registerPhysicsDriver((note) => notes.push(note));
  t.after(off);
  const startOf = (id) => notes.filter((n) => n.machineId === id && n.type === 'start').at(-1);

  world.program(alice, 'rover-a', [
    { kind: 'go_to', pos: [16, 10], on: { stalled: [{ kind: 'go_to', pos: [10, 4] }] } },
    { kind: 'wait', seconds: 5 },
    { kind: 'dig', from: [12, 4], to: [14, 4], depth_m: 0.3 },
  ]);
  world.program(alice, 'rover-b', [{ kind: 'go_to', pos: [16, 0] }, { kind: 'go_to', pos: [10, 0] }]);
  world.program(alice, 'buggy-1', [{ kind: 'go_to', pos: [26, -20] }]);
  await at(EPOCH + 1000);
  await flush();
  const first = startOf('rover-a');
  assert.equal(first.action, 'go_to');
  assert.equal(first.mode, 'stock_firmware');
  assert.deepEqual(first.targetPos, [16, 10]);
  assert.equal(first.siteId, 'jezero');
  assert.ok(!notes.some((n) => n.machineId === 'buggy-1'), 'an adf/0 machine never reaches the physics driver');

  // A checkpoint while the step runs: the pose and the energy land, the hold stays, nobody is told again.
  const t0 = clock.now;
  await at(t0 + 1000);
  const before = notes.length;
  const settled = world.v3.settleBubbleCheckpoint({ entries: [{ thingId: 'rover-a', kind: 'actuate', mJ: 3_000_000, ms: 1000,
    tStartMs: t0, tEndMs: t0 + 1000, pos: [13, 10], heading: 0 }] });
  assert.equal(settled.results[0].spent_mJ, 3_000_000);
  await flush();
  assert.equal(notes.length, before);
  assert.deepEqual(world.get('rover-a').state.pos, [13, 10]);
  assert.equal(world.get('rover-a').thing.reason, 'physics');

  // An answer for a step the machine has left is refused.
  assert.throws(() => world.v3.completePhysicsStep('rover-a', { key: 'stale' }), (err) => err.status === 409);

  // Stalled, with a fallback: the fallback's go_to is the next physical step.
  await at(clock.now + 500);
  world.v3.failPhysicsStep('rover-a', 'stalled', { window_s: 4.5 }, { key: first.key });
  await at(clock.now + 100);
  await flush();
  const fallbackStep = startOf('rover-a');
  assert.notEqual(fallbackStep.key, first.key);
  assert.deepEqual(fallbackStep.targetPos, [10, 4]);
  assert.deepEqual(world.get('rover-a').state.pos, [13, 10], 'it stays where the physics left it');

  // Reached: on to the wait (the bubble is told the machine is no longer driving), then the dig.
  world.v3.completePhysicsStep('rover-a', { key: fallbackStep.key });
  await at(clock.now + 100);
  await flush();
  assert.equal(notes.filter((n) => n.machineId === 'rover-a').at(-1).type, 'stop');
  // The wait step runs on the planner as before: no physics hold.
  assert.equal(world.get('rover-a').thing.status, 'running');
  assert.equal(world.v3.physicsStep('rover-a'), null);
  await at(clock.now + 6000);
  await flush();
  const dig = startOf('rover-a');
  assert.equal(dig.action, 'dig');
  assert.deepEqual(dig.legs, [{ pos: [12, 4], dig: false }, { pos: [14, 4], dig: true }]);
  world.v3.completePhysicsStep('rover-a', { key: dig.key });
  await at(clock.now + 100);
  await flush();
  assert.equal(world.get('rover-a').thing.status, 'stopped');
  assert.equal(world.get('rover-a').thing.reason, 'done');

  // Tipped, no fallback: the program stops with the reason, the machine where it came to rest.
  const b = startOf('rover-b');
  const tb = clock.now;
  await at(tb + 1000);
  world.v3.settleBubbleCheckpoint({ entries: [{ thingId: 'rover-b', kind: 'actuate', mJ: 2_000_000, ms: 1000, tStartMs: tb, tEndMs: tb + 1000, pos: [11.4, 0.2], heading: 12 }] });
  world.v3.failPhysicsStep('rover-b', 'tipped', { tilt_deg: 88 }, { key: b.key });
  await at(clock.now + 1000);
  await flush();
  const gotB = world.get('rover-b');
  assert.equal(gotB.thing.status, 'stopped');
  assert.equal(gotB.thing.reason, 'tipped');
  assert.equal(gotB.thing.detail.step, 'go_to');
  assert.equal(gotB.thing.detail.tilt_deg, 88);
  assert.deepEqual(gotB.state.pos, [11.4, 0.2]);
  assert.equal(notes.filter((n) => n.machineId === 'rover-b').at(-1).reason, 'tipped');
  assert.throws(() => world.v3.failPhysicsStep('rover-b', 'tipped'), (err) => err.status === 409);
  assert.throws(() => world.v3.failPhysicsStep('rover-a', 'sideways'), (err) => err.status === 400);

  // A cancelled program tells the driver too.
  world.program(alice, 'rover-b', [{ kind: 'go_to', pos: [12, 0] }]);
  await at(clock.now + 100);
  await flush();
  const again = startOf('rover-b');
  world.stop(alice, 'rover-b');
  await flush();
  const last = notes.filter((n) => n.machineId === 'rover-b').at(-1);
  assert.equal(last.type, 'stop');
  assert.equal(last.key, again.key);
  assert.equal(last.reason, 'cancelled');

  // Grandfathered adf/0: the kinematic planner as before.
  assert.equal(world.v3.isAdf1Vehicle('buggy-1'), false);
  await at(clock.now + 120_000);
  assert.deepEqual(world.get('buggy-1').state.pos, [26, -20]);
  assert.equal(world.get('buggy-1').thing.reason, 'done');
  assertBooksClean(books);
});

// ---------------------------------------------------------------------------
// Live MuJoCo 4.1 worker
// ---------------------------------------------------------------------------

async function spawnWorker(t) {
  const child = spawn(process.env.ADF_TEST_PYTHON, [path.join(REPO_ROOT, 'physics-worker', 'server.py'),
    '--host', '127.0.0.1', '--port', '0', '--token', 'e2e-tok'], { stdio: ['ignore', 'pipe', 'pipe'] });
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

/** Run the world on a clock that keeps pace with the worker's real time. */
function realtime(t, { clock, world }) {
  const real0 = Date.now(), base = clock.now;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      clock.now = Math.max(clock.now, base + (Date.now() - real0));
      for (let i = 0; i < 64 && world.runTurn(); i++) await yieldTurn();
    } finally { running = false; }
  }, 20);
  t.after(() => clearInterval(timer));
}

function waitFor(check, ms, what) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = setInterval(() => {
      let value;
      try { value = check(); } catch (err) { clearInterval(poll); reject(err); return; }
      if (value) {
        clearInterval(poll);
        resolve(value);
      } else if (Date.now() - start > ms) {
        clearInterval(poll);
        reject(new Error(`timed out waiting for ${what}`));
      }
    }, 25);
  });
}

test('live MuJoCo: program_set drives an adf/1 rover over rocks, fails genuinely into its fallback or a stop, auto-hibernates, books clean', {
  skip: !process.env.ADF_TEST_PYTHON ? 'set ADF_TEST_PYTHON to run the live MuJoCo program test' : false,
  timeout: 180_000,
}, async (t) => {
  const stage = await makeStage(t);
  const { clock, store, world, books, alice, rover, buggy } = stage;
  const worker = await spawnWorker(t);
  const bridge = createPhysicsBridge({
    stage: world, store, idleTimeoutMs: 0, now: () => clock.now, programIdleGraceMs: 300,
    env: { ADF_PHYSICS_TOKEN: 'e2e-tok', ADF_PHYSICS_WORKERS: `ws://127.0.0.1:${worker.port}/worker` },
  });
  // The server's wiring: orch2 attaches the bridge, which takes the world's adf/1 steps.
  attachPhysicsBridge(world, bridge);
  t.after(() => closeOrch2(world));
  await waitFor(() => bridge.status().workers.some((w) => w.status === 'online'), 10_000, 'worker_hello');

  const steps = [];
  const receipts = new Map();
  bridge.events.on('program_step', (e) => steps.push(e));
  bridge.events.on('checkpoint', ({ receipt, settlements }) => {
    for (const m of receipt.machines) {
      const list = receipts.get(m.id) ?? [];
      list.push({ m, settled: settlements.find((s) => s.machine_id === m.id), t: receipt.t_end_ms });
      receipts.set(m.id, list);
    }
  });
  const errors = [];
  bridge.events.on('checkpoint_error', (e) => errors.push(e));

  world.add([
    make('rover-a', alice, rover, { pos: [10, 10], time: clock.now }),
    make('rover-b', alice, rover, { pos: [50, 0], time: clock.now }),
    make('rover-c', alice, rover, { pos: [50, 14], time: clock.now }),
    make('buggy-1', alice, buggy, { pos: [20, -20], time: clock.now, battery_Wh: 500 }),
  ], clock.now);
  realtime(t, stage);
  const battery0 = world.get('rover-a').state.battery_Wh;

  // (b) A whole program step in MuJoCo, start to finish.
  const seen = new Set();
  world.program(alice, 'rover-a', [{ kind: 'go_to', pos: [16, 10] }]);
  world.program(alice, 'buggy-1', [{ kind: 'go_to', pos: [26, -20] }]);
  const watch = setInterval(() => {
    const th = world.get('rover-a').thing;
    seen.add(`${th.status}/${th.reason}`);
  }, 50);
  t.after(() => clearInterval(watch));
  await waitFor(() => bridge.getBubbleForMachine('rover-a')?.status === 'active', 20_000, 'rover-a bubble to wake');
  const bubbleA = bridge.getBubbleForMachine('rover-a');
  assert.ok(bubbleA.terrain.rocks.length >= 5, 'the bubble collides with the stones');
  await waitFor(() => world.get('rover-a').thing.reason === 'done', 60_000, 'rover-a to finish its program');
  clearInterval(watch);
  const endA = world.get('rover-a');
  assert.ok(Math.hypot(endA.state.pos[0] - 16, endA.state.pos[1] - 10) < 1.0, `arrived at ${endA.state.pos}`);
  assert.ok(!seen.has('running/go_to') && [...seen].every((s) => !s.startsWith('running')), `never a kinematic segment: ${[...seen]}`);
  assert.ok(seen.has('waiting/physics'));
  const trackA = receipts.get('rover-a');
  assert.ok(trackA.length >= 3, 'several 1 Hz checkpoints settled');
  const xs = trackA.map((r) => r.m.root_pos[0]);
  assert.ok(xs.at(-1) - xs[0] > 4, `the real pose moved towards the goal: ${xs.map((x) => x.toFixed(2))}`);
  const spent = trackA.reduce((sum, r) => sum + (r.settled?.spent_mJ ?? 0), 0);
  assert.ok(spent > 1_000_000, `real actuation energy settled: ${spent} mJ`);
  assert.ok(endA.state.battery_Wh < battery0 - spent / 3.6e6 + 1e-6, 'the battery paid for it');
  assert.ok(steps.some((e) => e.machine_id === 'rover-a' && e.phase === 'completed'));
  await waitFor(() => bubbleA.status === 'hibernated', 10_000, 'rover-a bubble to hibernate');

  // (e) The adf/0 buggy drove on the planner meanwhile, never in a bubble.
  await waitFor(() => world.get('buggy-1').thing.reason === 'done', 30_000, 'the buggy to finish');
  assert.deepEqual(world.get('buggy-1').state.pos, [26, -20]);
  assert.equal(bridge.getBubbleForMachine('buggy-1'), null);

  // (c) Into the wall: B has no fallback and stops; C has one and runs it.
  world.program(alice, 'rover-b', [{ kind: 'go_to', pos: [60, 0] }]);
  world.program(alice, 'rover-c', [
    { kind: 'go_to', pos: [60, 14], on: { stalled: [{ kind: 'wait', seconds: 1 }], high_centered: [{ kind: 'wait', seconds: 1 }], tipped: [{ kind: 'wait', seconds: 1 }] } },
  ]);
  const failures = ['stalled', 'high_centered', 'tipped'];
  await waitFor(() => world.get('rover-b').thing.status === 'stopped', 60_000, 'rover-b to fail');
  await waitFor(() => world.get('rover-c').thing.reason === 'done', 60_000, 'rover-c to run its fallback');
  const gotB = world.get('rover-b');
  assert.ok(failures.includes(gotB.thing.reason), `B stopped for a physical reason: ${gotB.thing.reason}`);
  assert.equal(gotB.thing.detail.step, 'go_to');
  const trackB = receipts.get('rover-b');
  const failedB = trackB.find((r) => r.m.failure_reason);
  assert.equal(failedB.m.failure_reason, gotB.thing.reason, 'the reason MuJoCo reported');
  assert.equal(failedB.m.status, gotB.thing.reason === 'tipped' ? 'tipped' : 'stuck');
  await waitFor(() => bridge.getBubbleForMachine('rover-b')?.status === 'hibernated', 10_000, 'rover-b bubble to hibernate');
  const lastB = world.get('rover-b').state.pos, restB = trackB.at(-1).m.root_pos;
  assert.ok(Math.abs(lastB[0] - restB[0]) < 0.01 && Math.abs(lastB[1] - restB[2]) < 0.01, 'B stays where MuJoCo left it');
  assert.ok(lastB[0] > 51 && lastB[0] < WALL_X + 2, `B came to rest at the wall: ${lastB}`);
  const failedC = steps.find((e) => e.machine_id === 'rover-c' && e.phase === 'failed');
  assert.ok(failedC && failures.includes(failedC.reason), 'C failed physically');
  assert.ok(world.get('rover-c').state.pos[0] > 51, 'C drove before it failed');
  await waitFor(() => ['rover-b', 'rover-c'].every((id) => bridge.getBubbleForMachine(id)?.status === 'hibernated'), 10_000,
    'the failed rovers\' bubbles to hibernate');

  t.diagnostic(`A: ${trackA.length} checkpoints, x ${xs.map((x) => x.toFixed(2)).join(' ')}, ${spent} mJ, rocks ${bubbleA.terrain.rocks.length}`);
  t.diagnostic(`B: ${gotB.thing.reason} at ${lastB} (${JSON.stringify(failedB.m.failure_detail)})`);
  t.diagnostic(`C: ${failedC.reason}, fallback ran, program ${world.get('rover-c').thing.reason}`);

  // (d) Books after the live run: every checkpoint settled whole.
  assert.deepEqual(errors, []);
  assertBooksClean(books);
});

test('live MuJoCo: driving >20 m across the 16 m patch boundary recenters the terrain patch without falling off, books clean', {
  skip: !process.env.ADF_TEST_PYTHON ? 'set ADF_TEST_PYTHON to run the live MuJoCo recenter test' : false,
  timeout: 180_000,
}, async (t) => {
  const stage = await makeStage(t);
  const { clock, store, world, books, alice, rover } = stage;
  const worker = await spawnWorker(t);
  const bridge = createPhysicsBridge({
    stage: world, store, idleTimeoutMs: 0, now: () => clock.now, programIdleGraceMs: 300,
    env: { ADF_PHYSICS_TOKEN: 'e2e-tok', ADF_PHYSICS_WORKERS: `ws://127.0.0.1:${worker.port}/worker` },
  });
  attachPhysicsBridge(world, bridge);
  t.after(() => closeOrch2(world));
  await waitFor(() => bridge.status().workers.some((w) => w.status === 'online'), 10_000, 'worker_hello');

  const recentered = [];
  const errors = [];
  let minY = Infinity;
  bridge.events.on('bubble_recentered', (e) => recentered.push(e));
  bridge.events.on('checkpoint_error', (e) => errors.push(e));
  bridge.events.on('checkpoint', ({ receipt }) => {
    for (const m of receipt.machines) {
      if (m.id === 'rover-long' && Array.isArray(m.root_pos)) minY = Math.min(minY, m.root_pos[1]);
    }
  });

  // Drive 22 m in flat/gently-sloped open terrain (-20, -35) -> (+2, -35), well past half_extent = 16 m.
  world.add([make('rover-long', alice, rover, { pos: [-20, -35], time: clock.now })], clock.now);
  realtime(t, stage);
  world.program(alice, 'rover-long', [{ kind: 'go_to', pos: [2, -35] }]);

  await waitFor(() => world.get('rover-long').thing.reason === 'done', 90_000, 'rover-long to complete 22 m drive');
  const end = world.get('rover-long');
  assert.ok(Math.hypot(end.state.pos[0] - 2, end.state.pos[1] - (-35)) < 1.2, `arrived at ${end.state.pos}`);
  assert.ok(recentered.length >= 1, `expected >=1 terrain patch recenter over 22 m, got ${recentered.length}`);
  assert.ok(minY > -5.0, `rover must stay on terrain (never fall off heightfield), minY=${minY}`);
  const bubble = bridge.getBubbleForMachine('rover-long');
  await waitFor(() => bubble?.status === 'hibernated', 10_000, 'rover-long bubble to hibernate');

  t.diagnostic(`rover-long: arrived at ${end.state.pos.map((n) => n.toFixed(2))}, recentered ${recentered.length}x, minY=${minY.toFixed(2)}`);
  assert.deepEqual(errors, []);
  assertBooksClean(books);
});
