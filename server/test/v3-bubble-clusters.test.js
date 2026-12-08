// Shared bubbles (vehicle-to-vehicle collision), parked-vehicle proxies, the world refusing a
// bubble's poses (409 blocked) and the bridge waking bubbles that stalled.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldTurn } from 'node:timers/promises';

import { makeKey } from '../auth.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { clusterByRadius, createPhysicsBridge, parkedFootprint } from '../physics-bridge.js';
import { attachPhysicsBridge, close as closeOrch2 } from '../v3/orch2-physics.js';
import { BUBBLE_CLUSTERING, parkedProxy } from '../../shared/v3/worker-protocol.js';
import '../v3/mount.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PYTHON = process.env.ADF_TEST_PYTHON || '/srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python';

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await yieldTurn();
};

const SPEC = { physical_radius_m: 1.5, width_m: 1.6, com: [0, 0.6, 0] };

/** A stage whose machines stand where `positions` says; settled poses move them. */
function makeClusterStage(positions, { refuse = null } = {}) {
  const pos = new Map(Object.entries(positions).map(([id, p]) => [id, [...p]]));
  const ledger = [], patches = [], failed = [], completed = [];
  const sites = new Map();
  const snap = (id) => ({
    thing: { id, kind: 'machine', owner: { id: 'p1' }, site: sites.get(id) ?? 'jezero' },
    state: { pos: [...pos.get(id)], heading: 0 },
    siteId: sites.get(id) ?? 'jezero',
    spec: SPEC,
    battery_mJ: 1_000_000_000,
  });
  const stage = {
    enabled: true,
    v3: {
      getMachineSnapshot(id) {
        if (!pos.has(id)) throw Object.assign(new Error('not_found'), { status: 404 });
        return snap(id);
      },
      siteThings: (site) => [...pos.keys()].filter((id) => (sites.get(id) ?? 'jezero') === site).map(snap),
      getTerrainPatch(site, cx, cz, half = 16) {
        patches.push({ site, cx, cz, half });
        return { origin: [cx, cz], half_extent_m: half, grid: 2, step_m: 2 * half, heights: [0, 0, 0, 0], rocks: [] };
      },
      checkLandingSpot(site, owner, p) {
        return refuse?.(p) ? { ok: false, reason: 'blocked' } : { ok: true, reason: null };
      },
      settleBubbleCheckpoint({ entries }) {
        for (const e of entries) {
          if (e.pos && refuse?.(e.pos)) throw Object.assign(new Error('blocked'), { status: 409 });
        }
        ledger.push(entries);
        for (const e of entries) if (e.pos) pos.set(e.thingId, [...e.pos]);
        return {
          results: entries.map((e) => ({ thingId: e.thingId, thing: { site: 'jezero' }, spent_mJ: e.mJ, battery_mJ: 1_000_000_000 - e.mJ })),
          voxels: [],
        };
      },
      completePhysicsStep(id, { key }) { completed.push({ id, key }); },
      failPhysicsStep(id, reason, detail, { key }) { failed.push({ id, reason, detail, key }); },
    },
  };
  return { stage, pos, sites, ledger, patches, failed, completed };
}

function makeWorker(workerId = 'w1', arch = 'x86_64') {
  const rpcs = [];
  const held = [];
  const self = {
    rpcs,
    // While set, bubble_hibernate (hold) or bubble_open (holdOpen) replies wait for release().
    hold: false,
    holdOpen: false,
    release() { while (held.length) held.shift()(); },
    opens: () => rpcs.filter((m) => m.type === 'bubble_open'),
    adapter: {
      onPose() {},
      onCheckpoint() {},
      rpc(msg) {
        rpcs.push(msg);
        if (msg.type === 'bubble_open') {
          const reply = {
            type: 'bubble_opened', bubble_id: msg.bubble_id, worker_id: workerId, arch,
            model_hash: 'sha256:m', terrain_patch_hash: 'sha256:t', initial_state_hash: 'sha256:s0',
            machines: msg.machines.map((m) => m.id), parked: (msg.parked ?? []).map((p) => p.id),
          };
          return self.holdOpen ? new Promise((resolve) => held.push(() => resolve(reply))) : reply;
        }
        if (msg.type === 'bubble_hibernate') {
          const reply = { type: 'bubble_hibernate', bubble_id: msg.bubble_id, ok: true, snapshot: { arch } };
          return self.hold ? new Promise((resolve) => held.push(() => resolve(reply))) : reply;
        }
        return { ok: true, type: `${msg.type}_ack` };
      },
      attachControl() { return { send() {}, close() {} }; },
      close() {},
    },
  };
  return self;
}

/** Receipts on each bubble run's own chain (a rebuilt bubble starts a new one). */
function makeTicker(bridge, clock) {
  const chains = new WeakMap();
  return function tick(machineIds, posOf, extra = {}) {
    const bubble = bridge.getBubbleForMachine(machineIds[0]);
    const c = chains.get(bubble) ?? { n: 0, t: clock.now };
    chains.set(bubble, c);
    clock.now += 1000;
    const msg = {
      type: 'bubble_checkpoint', bubble_id: bubble.bubble_id, arch: bubble.arch, model_hash: 'sha256:m',
      tick_start: c.n * 50, tick_end: (c.n + 1) * 50, t_start_ms: c.t, t_end_ms: clock.now,
      initial_state_hash: `sha256:${bubble.chain_id}:${c.n}`, final_state_hash: `sha256:${bubble.chain_id}:${c.n + 1}`,
      voxel_edits: [],
      machines: machineIds.map((id) => {
        const p = posOf(id);
        return {
          id, elec_draw_mJ: 1000, waste_heat_mJ: 100, root_pos: [p[0], 0.6, p[1]], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ...(extra[id] ?? {}),
        };
      }),
    };
    c.n += 1;
    c.t = clock.now;
    return bridge.handleCheckpoint(msg);
  };
}

const once = (bridge, name) => new Promise((resolve) => bridge.events.once(name, resolve));

test('clusterByRadius groups by single linkage, and a parked footprint comes from the world model', () => {
  const groups = clusterByRadius([
    { id: 'a', pos: [0, 0] }, { id: 'b', pos: [15, 0] }, { id: 'c', pos: [30, 0] }, { id: 'd', pos: [100, 0] },
  ], 18);
  assert.deepEqual(groups.map((g) => g.map((p) => p.id)), [['a', 'b', 'c'], ['d']]);
  const box = parkedFootprint({ physical_radius_m: 1.5, width_m: 1.6, com: [0, 0.6, 0] });
  assert.equal(box.length, 3);
  assert.ok(Math.abs(Math.hypot(box[0], box[2]) / 2 - 1.5) < 1e-9, 'the box spans the physical radius');
  assert.equal(box[1], 1.2);
  assert.equal(parkedFootprint({}), null);
  assert.equal(parkedProxy({ id: 'x', pos: [Number.NaN, 0], size: [1, 1, 1] }), null);
  assert.ok(BUBBLE_CLUSTERING.split_radius_m > BUBBLE_CLUSTERING.merge_radius_m, 'hysteresis band');
});

test('machines waking within the merge radius share one bubble; nearby parked vehicles go in as proxies', async (t) => {
  const { stage, patches } = makeClusterStage({ a: [0, 0], b: [10, 0], c: [20, 5], far: [300, 0] });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });

  const ba = await bridge.wakeMachine('a');
  const first = w.opens().at(-1);
  assert.deepEqual(first.machines.map((m) => m.id), ['a']);
  // b stands 10 m away on a's patch: a static box at its pose with its footprint. c (20 m) is off the 16 m patch.
  assert.deepEqual(first.parked.map((p) => p.id), ['b']);
  assert.deepEqual(first.parked[0].pos, [10, 0]);
  assert.equal(first.parked[0].size.length, 3);
  assert.deepEqual(ba.parked, ['b']);

  const merged = once(bridge, 'bubble_merged');
  const bb = await bridge.wakeMachine('b');
  const ev = await merged;
  assert.equal(bb.bubble_id, ba.bubble_id, 'b joined a\'s bubble');
  assert.equal(bridge.getBubbleForMachine('a'), bridge.getBubbleForMachine('b'));
  assert.deepEqual(ev.joined, ['b']);
  const reopen = w.opens().at(-1);
  assert.deepEqual(reopen.machines.map((m) => m.id).sort(), ['a', 'b']);
  assert.deepEqual(reopen.center, [5, 0], 'centred on the pair');
  assert.equal(patches.at(-1).half, BUBBLE_CLUSTERING.multi_patch_half_m, 'a shared bubble gets the wide patch');
  // Neither member is its own proxy; c is now on the wider patch; far is not.
  assert.deepEqual(reopen.parked.map((p) => p.id), ['c']);
  assert.ok(w.rpcs.findIndex((m) => m.type === 'bubble_hibernate') < w.rpcs.indexOf(reopen), 'hibernated, then rebuilt together');
  const status = bridge.status('jezero');
  assert.equal(status.bubbles.length, 1);
  assert.deepEqual(status.bubbles[0].machines.map((m) => m.id).sort(), ['a', 'b']);

  // A machine far away gets its own bubble.
  const bf = await bridge.wakeMachine('far');
  assert.notEqual(bf.bubble_id, ba.bubble_id);
});

test('running bubbles merge when their machines drive within the merge radius, and split only after the dwell', async (t) => {
  const clock = { now: EPOCH };
  // d starts 30 m off, in its own bubble's patch (a 16 m half-extent around it).
  const { stage, pos } = makeClusterStage({ a: [0, 0], d: [30, 0] });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const tick = makeTicker(bridge, clock);
  // Each receipt, then whatever it set going (a merge, a recenter, a split) runs.
  const tickF = async (...args) => {
    const r = tick(...args);
    await flush(12);
    return r;
  };
  const at = (p) => () => p;

  // Both hand-driven, in their own bubbles.
  await bridge.setControlMode('a', 'manual_drive');
  await bridge.setControlMode('d', 'manual_drive');
  const ba = bridge.getBubbleForMachine('a'), bd = bridge.getBubbleForMachine('d');
  assert.notEqual(ba.bubble_id, bd.bubble_id);

  // d drives to 22 m: still apart. Then to 15 m: inside the merge radius, the bubbles merge.
  assert.equal((await tickF(['d'], at([22, 0]))).ok, true);
  assert.notEqual(bridge.getBubbleForMachine('a').bubble_id, bridge.getBubbleForMachine('d').bubble_id);
  const merged = once(bridge, 'bubble_merged');
  assert.equal((await tickF(['d'], at([15, 0]))).ok, true);
  const ev = await merged;
  await flush();
  const shared = bridge.getBubbleForMachine('a');
  assert.equal(bridge.getBubbleForMachine('d'), shared);
  assert.deepEqual([...shared.machines].sort(), ['a', 'd']);
  assert.equal(ev.absorbed.length, 1);
  assert.equal(bridge.status('jezero').bubbles.length, 1, 'the absorbed bubble is gone');
  assert.equal(w.opens().at(-1).machines.length, 2);
  // Rebuilt from the world: d at the pose its last receipt settled.
  assert.deepEqual(w.opens().at(-1).machines.find((m) => m.id === 'd').pos, [15, 0]);

  // Apart by 40 m (past split, short of hard split): nothing for the dwell's length.
  const opensBefore = w.opens().length;
  const split = [];
  bridge.events.on('bubble_split', (e) => split.push(e));
  const pair = (dx) => (id) => (id === 'a' ? [0, 0] : [dx, 0]);
  for (let i = 0; i < 5; i++) assert.equal((await tickF(['a', 'd'], pair(40))).ok, true);
  assert.equal(split.length, 0, 'no split inside the dwell');
  // Back inside the band: the dwell starts over.
  assert.equal((await tickF(['a', 'd'], pair(30))).ok, true);
  for (let i = 0; i < 8; i++) assert.equal((await tickF(['a', 'd'], pair(40))).ok, true);
  assert.equal(split.length, 0, 'the dwell restarted when they came back together');
  // d at 40 m from a ran off the patch laid round where they merged: recentred, same members.
  assert.ok(w.opens().length >= opensBefore);
  assert.deepEqual([...bridge.getBubbleForMachine('a').machines].sort(), ['a', 'd']);
  for (let i = 0; i < 4; i++) await tickF(['a', 'd'], pair(40));
  assert.equal(split.length, 1, 'split after 10 s apart');
  assert.deepEqual(split[0].groups.map((g) => [...g].sort()), [['a'], ['d']]);
  // Both are driven, so each runs on in a bubble of its own.
  assert.notEqual(bridge.getBubbleForMachine('a').bubble_id, bridge.getBubbleForMachine('d').bubble_id);
  assert.equal(bridge.getBubbleForMachine('a').status, 'active');
  assert.equal(bridge.getBubbleForMachine('d').status, 'active');
  assert.deepEqual(pos.get('d'), [40, 0]);
});

test('a shared bubble splits at once when its machines are too far apart for its patch, and respects the size cap', async (t) => {
  const clock = { now: EPOCH };
  const { stage } = makeClusterStage({ a: [0, 0], b: [8, 0], c: [4, 6] });
  const bridge = createPhysicsBridge({
    stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now,
    clustering: { max_machines: 2 },
  });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const tick = makeTicker(bridge, clock);

  await bridge.setControlMode('a', 'manual_drive');
  await bridge.setControlMode('b', 'manual_drive');
  assert.equal(bridge.getBubbleForMachine('a'), bridge.getBubbleForMachine('b'));
  // Full at two: c gets its own bubble even though it is close.
  await bridge.setControlMode('c', 'manual_drive');
  assert.notEqual(bridge.getBubbleForMachine('c').bubble_id, bridge.getBubbleForMachine('a').bubble_id);
  // c's bubble shows a and b as nothing (they are live elsewhere, not parked).
  assert.deepEqual(w.opens().at(-1).parked ?? [], []);

  const split = once(bridge, 'bubble_split');
  tick(['a', 'b'], (id) => (id === 'a' ? [0, 0] : [55, 0]));
  const ev = await split;
  assert.equal(ev.groups.length, 2);
});

test('review: a wake while a split is under way waits for it, so no machine is opened twice', async (t) => {
  const clock = { now: EPOCH };
  const { stage } = makeClusterStage({ a: [0, 0], b: [8, 0] });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const tick = makeTicker(bridge, clock);
  await bridge.setControlMode('a', 'manual_drive');
  await bridge.setControlMode('b', 'manual_drive');
  assert.equal(bridge.getBubbleForMachine('a'), bridge.getBubbleForMachine('b'));
  // The split's reopenings wait on the worker; a wake for b starts in that gap.
  w.holdOpen = true;
  const split = once(bridge, 'bubble_split');
  tick(['a', 'b'], (id) => (id === 'a' ? [0, 0] : [55, 0]));
  await split;
  await flush();
  const wake = bridge.wakeMachine('b');
  await flush();
  w.holdOpen = false;
  for (let i = 0; i < 4; i++) { w.release(); await flush(); }
  const wb = await wake;
  await flush(12);
  assert.ok(wb.machines.includes('b'));
  const active = bridge.status('jezero').bubbles.filter((x) => x.status === 'active');
  const count = (id) => active.filter((x) => x.machines.some((m) => m.id === id)).length;
  assert.equal(count('b'), 1, 'b runs in exactly one bubble');
  assert.equal(count('a'), 1);
  assert.equal(w.opens().filter((o) => o.machines.some((m) => m.id === 'b')).length, 2, 'merged with a, then split off: never twice');
});

test('review: a machine that launches and lands while a merge waits keeps its destination binding', async (t) => {
  const { stage, sites } = makeClusterStage({ a: [0, 0], b: [10, 0] });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  await bridge.setControlMode('a', 'manual_drive');
  // b wakes beside a: a merge starts, and waits on a's hibernation.
  w.hold = true;
  const merging = bridge.wakeMachine('b');
  await flush();
  // b launches, lands at Korolev and wakes there, all while the merge waits.
  await bridge.detachMachine('b');
  sites.set('b', 'korolev');
  w.hold = false;
  const dest = await bridge.wakeMachine('b');
  assert.equal(dest.site, 'korolev');
  w.release();
  await assert.rejects(merging, (err) => err.code === 'detached');
  await flush(12);
  assert.equal(bridge.getBubbleForMachine('b')?.bubble_id, dest.bubble_id, 'b stays bound at its destination');
  assert.deepEqual(bridge.getBubbleForMachine('a').machines, ['a']);
  assert.ok(!w.opens().some((o) => o.site === 'jezero' && o.machines.some((m) => m.id === 'b') && o.machines.length > 1),
    'b is never opened at the old site with a');
});

test('review: a convoy strung out machine to machine never merges past what one patch holds', async (t) => {
  const { stage } = makeClusterStage({ c0: [0, 0], c1: [17, 0], c2: [34, 0], c3: [51, 0], c4: [68, 0] });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  for (const id of ['c0', 'c1', 'c2', 'c3', 'c4']) await bridge.setControlMode(id, 'manual_drive');
  await flush(12);
  const room = BUBBLE_CLUSTERING.multi_patch_half_m - 4;
  for (const b of bridge.status('jezero').bubbles.filter((x) => x.status === 'active')) {
    const xs = b.machines.map((m) => stage.v3.getMachineSnapshot(m.id).state.pos[0]);
    const cx = xs.reduce((a, x) => a + x, 0) / xs.length;
    assert.ok(xs.every((x) => Math.abs(x - cx) <= room), `bubble ${b.bubble_id} spans ${xs}`);
  }
  assert.ok(bridge.status('jezero').bubbles.filter((x) => x.status === 'active').length >= 2);
});

test('review: a hand-driven machine refused three times without progress is left parked, until its driver acts', async (t) => {
  const clock = { now: EPOCH };
  const refuse = (p) => Math.hypot(p[0] - 8, p[1]) < 2;
  const { stage } = makeClusterStage({ a: [0, 0] }, { refuse });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const tick = makeTicker(bridge, clock);
  await bridge.setControlMode('a', 'manual_drive');
  for (let i = 0; i < 3; i++) {
    tick(['a'], () => [8.5, 0]);
    await flush(12);
  }
  const st = bridge.blockedState('a');
  assert.equal(st.blocked, true);
  assert.equal(st.attempts, 3);
  await flush(12);
  assert.equal(bridge.getBubbleForMachine('a').status, 'hibernated', 'not rebuilt again');
  const opens = w.opens().length;
  bridge.sweepStalledBubbles(clock.now + 60_000);
  await flush();
  assert.equal(w.opens().length, opens);
  // The driver steers again: the mark is lifted and the machine wakes.
  await bridge.setControlMode('a', 'manual_drive', { manual: { throttle: -1 } });
  assert.equal(bridge.blockedState('a'), null);
  assert.equal(bridge.getBubbleForMachine('a').status, 'active');
});

test('a refused pose is nudged back, retried round the blocker once, then fails the step blocked with context', async (t) => {
  const clock = { now: EPOCH };
  // A blocker: no machine may stand within 2 m of (8, 0).
  const refuse = (p) => Math.hypot(p[0] - 8, p[1]) < 2;
  const { stage, pos, failed, ledger } = makeClusterStage({ a: [0, 0], wall: [8, 0] }, { refuse });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const tick = makeTicker(bridge, clock);
  const blocked = [];
  bridge.events.on('machine_blocked', (e) => blocked.push(e));

  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k1', siteId: 'jezero', action: 'go_to', legs: [{ pos: [16, 0], dig: false }] });
  await flush();
  assert.equal(bridge.programStep('a').status, 'active');
  // The world proxy: `wall` is a parked vehicle on a's patch.
  assert.deepEqual(w.opens().at(-1).parked.map((p) => p.id), ['wall']);

  // 1st refusal: the worker put a inside the blocker. It settles at the farthest pose the world takes.
  const opened1 = w.opens().length;
  const r1 = tick(['a'], () => [8.5, 0]);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.nudged, ['a']);
  const nudgedTo = ledger.at(-1)[0].pos;
  assert.ok(nudgedTo[0] > 5.8 && nudgedTo[0] < 6.6 && !refuse(nudgedTo), `nudged to ${nudgedTo}`);
  assert.deepEqual(pos.get('a'), nudgedTo);
  assert.equal(ledger.at(-1)[0].mJ, 1000, 'its energy is charged');
  await flush();
  assert.equal(w.opens().length, opened1 + 1, 'rebuilt from the world straight away, not after a 30 s hold');
  assert.equal(bridge.getBubbleForMachine('a').status, 'active');
  assert.deepEqual(w.opens().at(-1).machines[0].pos, nudgedTo);
  assert.equal(blocked.at(-1).phase, 'recovering');
  assert.equal(blocked.at(-1).attempts, 1);
  assert.equal(blocked.at(-1).blocker.id, 'wall');

  // 2nd, no progress: a side step round the blocker is put before the leg.
  tick(['a'], () => [8.5, 0]);
  await flush();
  const legs = bridge.programStep('a').legs;
  assert.equal(legs.length, 3);
  assert.equal(legs[0].detour, true);
  assert.ok(!refuse(legs[0].pos) && !refuse(legs[1].pos));
  assert.deepEqual(legs[2].pos, [16, 0]);
  const ctrl = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.deepEqual(ctrl.waypoint, legs[0].pos, 'the worker is sent to the side step');

  // 3rd, still no progress: the step fails `blocked` with where it stood and what was in the way.
  tick(['a'], () => [8.2, 0.5]);
  await flush();
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason, 'blocked');
  assert.equal(failed[0].key, 'k1');
  assert.equal(failed[0].detail.attempts, 3);
  assert.equal(failed[0].detail.refusal, 'blocked');
  assert.equal(failed[0].detail.blocker.id, 'wall');
  assert.deepEqual(failed[0].detail.target, [16, 0]);
  assert.equal(bridge.programStep('a'), null);
  const state = bridge.blockedState('a');
  assert.equal(state.blocked, true);
  assert.equal(state.reason, 'blocked');
  assert.equal(blocked.at(-1).phase, 'blocked');
  // No more loops: the world asking again for the same step, or a sweep, does not wake it.
  const opens = w.opens().length;
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k1', siteId: 'jezero', action: 'go_to', legs: [{ pos: [16, 0], dig: false }] });
  bridge.sweepStalledBubbles(clock.now + 120_000);
  await flush();
  assert.equal(w.opens().length, opens);
  // A new step starts clean.
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k2', siteId: 'jezero', action: 'go_to', legs: [{ pos: [0, 10], dig: false }] });
  await flush();
  assert.equal(bridge.blockedState('a'), null);
  assert.equal(bridge.programStep('a').status, 'active');
});

test('a nudged settle that meets a busy world (503) is retried, and still pins, counts and rebuilds', async (t) => {
  const clock = { now: EPOCH };
  const refuse = (p) => Math.hypot(p[0] - 8, p[1]) < 2;
  const { stage, ledger } = makeClusterStage({ a: [0, 0], wall: [8, 0] }, { refuse });
  const settle = stage.v3.settleBubbleCheckpoint;
  let busy = 0;
  stage.v3.settleBubbleCheckpoint = (args) => {
    // The refused pose is checked first (409); the nudged retry then finds the world busy once.
    if (busy > 0 && !args.entries.some((e) => e.pos && refuse(e.pos))) {
      busy -= 1;
      throw Object.assign(new Error('overloaded'), { status: 503 });
    }
    return settle(args);
  };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const tick = makeTicker(bridge, clock);
  const blocked = [];
  bridge.events.on('machine_blocked', (e) => blocked.push(e));
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k1', siteId: 'jezero', action: 'go_to', legs: [{ pos: [16, 0], dig: false }] });
  await flush();
  const bid = bridge.getBubbleForMachine('a').bubble_id;
  busy = 1;
  const opens = w.opens().length;
  const r = tick(['a'], () => [8.5, 0]);
  assert.equal(r.deferred, true);
  assert.equal(blocked.length, 0, 'nothing counted before it settles');
  assert.equal(bridge.pendingSettleCount(bid), 1);
  bridge.retryPendingSettles(bid);
  assert.equal(bridge.pendingSettleCount(bid), 0, 'settled on the retry');
  assert.ok(!refuse(ledger.at(-1)[0].pos), 'settled at the nudged pose');
  await flush();
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].attempts, 1);
  assert.equal(w.opens().length, opens + 1, 'rebuilt from the world');
});

test('a bubble left hibernated under a running program step is woken by the sweep, backing off while wakes fail', async (t) => {
  const clock = { now: EPOCH };
  const { stage } = makeClusterStage({ a: [0, 0] });
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now });
  t.after(() => bridge.close());
  const w = makeWorker();
  let down = false;
  const rpc = w.adapter.rpc;
  w.adapter.rpc = (msg) => {
    if (down && msg.type === 'bubble_open') throw new Error('worker_busy');
    return rpc(msg);
  };
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });

  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k1', siteId: 'jezero', action: 'go_to', legs: [{ pos: [10, 0], dig: false }] });
  await flush();
  const b = bridge.getBubbleForMachine('a');
  assert.equal(b.status, 'active');
  // Hibernated under the step (a settle backlog, a rebuild that failed): the step still holds.
  await bridge.hibernateBubble(b.bubble_id);
  assert.equal(bridge.programStep('a').status, 'active');
  assert.deepEqual(bridge.sweepStalledBubbles(clock.now), ['a']);
  await flush();
  assert.equal(bridge.getBubbleForMachine('a').status, 'active', 'woken without a control-mode poke');
  assert.deepEqual(bridge.sweepStalledBubbles(clock.now), [], 'nothing to do while it runs');

  // Wakes that fail back off: 2 s, then 4 s, ...
  await bridge.hibernateBubble(b.bubble_id);
  down = true;
  clock.now += 10_000;
  assert.deepEqual(bridge.sweepStalledBubbles(clock.now), ['a']);
  await flush();
  assert.equal(bridge.programStep('a').status, 'pending');
  assert.deepEqual(bridge.sweepStalledBubbles(clock.now + 1000), [], 'inside the back-off');
  clock.now += 4500;
  assert.deepEqual(bridge.sweepStalledBubbles(clock.now), ['a']);
  await flush();
  down = false;
  clock.now += 9000;
  assert.deepEqual(bridge.sweepStalledBubbles(clock.now), ['a']);
  await flush();
  assert.equal(bridge.getBubbleForMachine('a').status, 'active');
  assert.equal(bridge.programStep('a').status, 'active');
});

// ---------------------------------------------------------------------------------------
// The same refusal path against the real world: its blockers, its program, its books.

function adf1Rover() {
  const wheel = (id) => ({
    id, solids: [{ id: 'rim_' + id, material: 'aluminum', cad: { op: 'cylinder', radius: 0.35, height: 0.24, rot: [90, 0, 0] } }],
  });
  const drive = { mode: 'velocity', power_w: 2500, damping: 400, max_effort: 900 };
  const corners = { wheel_fl: [0.75, -0.72], wheel_fr: [0.75, 0.72], wheel_rl: [-0.75, -0.72], wheel_rr: [-0.75, 0.72] };
  return {
    format: 'adf/1', name: 'Cluster Rover', kind: 'vehicle',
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

test('real world: a rover driven into a vault is refused, recovers, then its step stops blocked with clean books', async (t) => {
  const h = await harness(t, { start: EPOCH });
  const dir = h.dir;
  const bank = h.design('battery-bank.json');
  h.close();
  const clock = { now: EPOCH };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
    mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(),
    meter: runtime.meter, owed: runtime.bankFloor, timers: runtime.timers, socket: runtime.socket, lessor: runtime.lessor,
    delivery: runtime.delivery, energyDelivery: runtime.energyDelivery, ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  const books = makeBooks(store.econ, world);
  const alice = store.createPlayer('ALICE', makeKey().keyHash);
  const rover = makeDesign(adf1Rover());
  store.transaction(() => store.putDesign(alice.id, rover, true));
  world.land.grant(alice, 'jezero', { pos: [30, 5], side_m: 100 });
  t.after(() => { world.close(); store.close(); });
  const at = async (to) => {
    clock.now = Math.max(clock.now, to);
    while (world.runTurn()) await yieldTurn();
  };

  world.add([
    make('rover-a', alice, rover, { pos: [10, 10], time: clock.now }),
    // A vault in the way, and another rover parked beside the road.
    make('vault', alice, bank, { kind: 'placement', pos: [15, 10], time: clock.now }),
    make('rover-b', alice, rover, { pos: [12, 16], time: clock.now }),
  ], clock.now);
  const bridge = createPhysicsBridge({ stage: world, store, env: {}, idleTimeoutMs: 0, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  attachPhysicsBridge(world, bridge);
  t.after(() => closeOrch2(world));
  const blocked = [];
  bridge.events.on('machine_blocked', (e) => blocked.push(e));

  world.program(alice, 'rover-a', [{ kind: 'go_to', pos: [18, 10] }]);
  await at(EPOCH + 1000);
  await flush();
  assert.equal(bridge.programStep('rover-a')?.status, 'active');
  // rover-b is parked on rover-a's patch: it stands in the bubble as a box.
  const open = w.opens().at(-1);
  assert.deepEqual(open.machines.map((m) => m.id), ['rover-a']);
  const proxy = open.parked.find((p) => p.id === 'rover-b');
  assert.ok(proxy, 'rover-b is a parked proxy');
  assert.deepEqual(proxy.pos, [12, 16]);
  assert.ok(!open.parked.some((p) => p.id === 'vault'), 'placements are not vehicles');
  assert.ok(proxy.size[0] > 1.5 && proxy.size[2] > 1 && proxy.size[1] >= 0.8, `footprint ${proxy.size}`);

  const tick = makeTicker(bridge, clock);
  for (let i = 0; i < 3; i++) {
    const r = tick(['rover-a'], () => [15, 10]);
    assert.equal(r.ok, true, `refusal ${i + 1} still settles: ${JSON.stringify(r)}`);
    await at(clock.now);
    await flush();
  }
  await at(clock.now + 100);
  await flush();
  const got = world.get('rover-a');
  assert.equal(got.thing.status, 'stopped');
  assert.equal(got.thing.reason, 'blocked');
  assert.equal(got.thing.detail.refusal, 'blocked');
  assert.equal(got.thing.detail.attempts, 3);
  assert.equal(got.thing.detail.blocker.id, 'vault');
  assert.ok(got.state.pos[0] >= 10 && got.state.pos[0] < 15, `stopped short of the vault at ${got.state.pos}`);
  assert.deepEqual(world.get('rover-b').state.pos, [12, 16]);
  assert.equal(blocked.at(-1).phase, 'blocked');
  assert.equal(bridge.blockedState('rover-a').blocked, true);
  const check = books.check();
  assert.deepEqual(check.violations, []);
  assert.equal(check.sites.jezero.verdict, 'clean');
});

test('live MuJoCo: two rovers that wake near each other share one bubble with a parked proxy, and collide head-on', {
  skip: existsSync(PYTHON) ? false : `no MuJoCo Python at ${PYTHON} (set ADF_TEST_PYTHON)`,
}, async (t) => {
  const { stage, patches } = makeClusterStage({ a: [-5, 0], b: [5, 0], parked: [0, 9] });
  // A flat 33 x 33 patch, so the worker builds a real heightfield.
  stage.v3.getTerrainPatch = (site, cx, cz, half = 16) => {
    patches.push({ cx, cz, half });
    return { origin: [cx, cz], half_extent_m: half, grid: 33, step_m: (2 * half) / 32, heights: new Array(33 * 33).fill(0), rocks: [] };
  };
  const base = stage.v3.getMachineSnapshot;
  stage.v3.getMachineSnapshot = (id) => {
    const snap = base(id);
    return { ...snap, state: { ...snap.state, heading: id === 'b' ? 180 : 0 } };
  };
  const child = spawn(PYTHON, [path.join(REPO_ROOT, 'physics-worker', 'server.py'), '--host', '127.0.0.1', '--port', '0', '--token', 'cl-tok'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } });
  const info = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`worker startup timeout: ${buf}`)), 15000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) { clearTimeout(timer); resolve(JSON.parse(buf.slice(0, nl))); }
    });
    child.stderr.on('data', (chunk) => { buf += chunk.toString('utf8'); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`worker exited (${code}): ${buf}`)); });
  });
  const bridge = createPhysicsBridge({
    stage, env: { ADF_PHYSICS_TOKEN: 'cl-tok', ADF_PHYSICS_WORKERS: `ws://127.0.0.1:${info.port}/worker` },
    idleTimeoutMs: 0, wakeSweepMs: 0,
  });
  t.after(() => bridge.close());
  await new Promise((resolve, reject) => {
    if (bridge.status().workers.some((w) => w.status === 'online')) return resolve();
    const timer = setTimeout(() => reject(new Error('worker_hello timeout')), 8000);
    bridge.events.once('worker_online', () => { clearTimeout(timer); resolve(); });
  });
  const opened = [];
  bridge.events.on('bubble_opened', (b) => opened.push({ id: b.bubble_id, machines: [...b.machines], parked: [...b.parked] }));

  await bridge.wakeMachine('a', { paceRealtime: false });
  await bridge.wakeMachine('b');
  const shared = bridge.getBubbleForMachine('a');
  assert.equal(bridge.getBubbleForMachine('b'), shared);
  assert.deepEqual([...shared.machines].sort(), ['a', 'b']);
  assert.deepEqual(opened.at(-1).parked, ['parked'], 'the worker built the parked proxy');
  assert.equal(patches.at(-1).half, BUBBLE_CLUSTERING.multi_patch_half_m);

  // Drive them at each other, arms up, and watch the settled receipts.
  const track = [];
  bridge.events.on('checkpoint', ({ receipt: r }) => {
    const byId = Object.fromEntries(r.machines.map((m) => [m.id, m.root_pos]));
    if (byId.a && byId.b) track.push([byId.a[0], byId.b[0]]);
  });
  const manual = { throttle: 1, steer: 0, arm_pitch: 1.1, scoop_pitch: 0 };
  await bridge.setControlMode('a', 'manual_drive', { manual });
  await bridge.setControlMode('b', 'manual_drive', { manual });
  const deadline = Date.now() + 60_000;
  while (track.length < 14 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(track.length >= 14, `got ${track.length} receipts`);
  for (const [xa, xb] of track) assert.ok(xa < xb, `passed through: a=${xa} b=${xb}`);
  const [startA, startB] = track[0], [endA, endB] = track.at(-1);
  assert.ok(endA - startA > 1 && startB - endB > 1, 'both drove forward');
  assert.ok(endB - endA > 2.5 && endB - endA < 6, `they met and stopped each other: gap ${endB - endA}`);
  const [pa, pb] = track.at(-3);
  assert.ok(Math.abs(endA - pa) < 0.3 && Math.abs(endB - pb) < 0.3, 'pressed together, not still moving');
});
