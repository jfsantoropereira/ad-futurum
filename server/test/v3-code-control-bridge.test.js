// Track E in the bridge, with an in-process stub worker: code control keeps its bubble up on the
// worker's word (not the wall clock), follows the worker when a program or an actuation ends,
// ignores receipts out of sequence, ends on a change of owner, stops a program held in a
// hibernated snapshot, keeps a world step from clobbering an upload in flight, drops a write
// that a launch overtook, and re-arms the program across a rebuild.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createPhysicsBridge } from '../physics-bridge.js';

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await yieldTurn();
};

const PROGRAM = {
  format: 'adf-ctrl/1', initial: 'go',
  states: { go: { outputs: { throttle: 0.5 }, transitions: [{ when: 't_s > 5', to: 'done' }] }, done: { terminal: true } },
};

function makeStage() {
  const owner = { id: 'p1' };
  const pos = new Map([['a', [0, 0]]]);
  const snap = (id) => ({
    thing: { id, kind: 'machine', owner: { id: owner.id }, site: 'jezero' },
    state: { pos: [...pos.get(id)], heading: 0 }, siteId: 'jezero', spec: { battery_Wh: 1000 }, battery_mJ: 1_000_000_000,
  });
  const stage = {
    enabled: true,
    v3: {
      getMachineSnapshot(id) {
        if (!pos.has(id)) throw Object.assign(new Error('not_found'), { status: 404 });
        return snap(id);
      },
      siteThings: () => [...pos.keys()].map(snap),
      settleBubbleCheckpoint({ entries }) {
        for (const e of entries) if (e.pos) pos.set(e.thingId, [...e.pos]);
        return { results: entries.map((e) => ({ thingId: e.thingId, thing: { site: 'jezero' }, spent_mJ: e.mJ, battery_mJ: 1e9 - e.mJ })), voxels: [] };
      },
      completePhysicsStep() {},
      failPhysicsStep() {},
    },
  };
  return { stage, owner, pos };
}

function makeWorker() {
  const rpcs = [];
  const held = new Map();
  const self = {
    rpcs,
    holdTypes: new Set(),
    release(type) { for (const fn of held.get(type) ?? []) fn(); held.delete(type); },
    snapshot: null,
    adapter: {
      onPose() {},
      onCheckpoint() {},
      rpc(msg) {
        rpcs.push(msg);
        let reply;
        if (msg.type === 'bubble_open') {
          reply = { type: 'bubble_opened', bubble_id: msg.bubble_id, arch: 'x86_64', model_hash: 'sha256:m', initial_state_hash: 'sha256:s0',
            machines: msg.machines.map((m) => m.id) };
        } else if (msg.type === 'bubble_hibernate') {
          reply = { type: 'bubble_hibernate', bubble_id: msg.bubble_id, ok: true, snapshot: self.snapshot ?? { arch: 'x86_64' } };
        } else if (msg.type === 'machine_actuate') {
          reply = { type: 'machine_actuate_ack', ok: true, control_mode: 'manual_drive',
            actuate: { active: true, duration_s: msg.cmd.duration_s, cmd: { throttle: msg.cmd.throttle }, dampers: {} } };
        } else if (msg.type === 'machine_control_program') {
          reply = msg.action === 'set'
            ? { type: 'machine_control_program_ack', ok: true, control_mode: 'program', program: { state: 'go', tick: 0, active: true } }
            : { type: 'machine_control_program_ack', ok: true, control_mode: 'brake_hold', program: { state: 'go', active: false, stopped_reason: 'stopped' } };
        } else {
          reply = { ok: true, type: `${msg.type}_ack` };
        }
        if (self.holdTypes.has(msg.type)) {
          return new Promise((resolve) => {
            const list = held.get(msg.type) ?? [];
            list.push(() => resolve(reply));
            held.set(msg.type, list);
          });
        }
        return reply;
      },
      attachControl() { return { send() {}, close() {} }; },
      close() {},
    },
  };
  return self;
}

function setup(t) {
  const { stage, owner, pos } = makeStage();
  const clock = { now: 1_800_000_000_000 };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  let n = 0;
  const chainOf = new WeakMap();
  const receipt = (ext, { replay = false } = {}) => {
    const bubble = bridge.getBubbleForMachine('a');
    const c = chainOf.get(bubble) ?? { n: 0, t: clock.now };
    chainOf.set(bubble, c);
    if (replay) c.n -= 1;
    else clock.now += 1000;
    n += 1;
    const msg = {
      type: 'bubble_checkpoint', bubble_id: bubble.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: c.n * 50, tick_end: (c.n + 1) * 50, t_start_ms: c.t, t_end_ms: replay ? c.t : clock.now,
      initial_state_hash: `sha256:${bubble.chain_id}:${c.n}`, final_state_hash: `sha256:${bubble.chain_id}:${c.n + 1}`,
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 1000, waste_heat_mJ: 10, root_pos: [pos.get('a')[0], 0.6, pos.get('a')[1]], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 10, ...ext } }],
    };
    c.n += 1;
    c.t = clock.now;
    return bridge.handleCheckpoint(msg);
  };
  return { bridge, w, clock, owner, receipt };
}

test('a timed actuation keeps its bubble up on the worker\'s word, then the bridge follows it to brake_hold and parks', async (t) => {
  const { bridge, clock, receipt } = setup(t);
  const ended = [];
  bridge.events.on('code_control_ended', (e) => ended.push(e));
  const res = await bridge.actuateMachine('a', { throttle: 0.5, duration_s: 0.05 });
  assert.equal(res.control_mode, 'manual_drive');
  const bubble = bridge.getBubbleForMachine('a');
  clock.now += 10_000; // wall time passes; the simulation has not run the 50 ms yet
  assert.equal(bridge.codeDriven('a'), true);
  await bridge.sweepIdleBubbles(clock.now + 3_600_000);
  assert.equal(bubble.status, 'active', 'not parked on wall time');
  receipt({ control_mode: 'manual_drive', actuate: { active: true, remaining_ms: 20 } });
  assert.equal(bridge.getControlMode('a'), 'manual_drive');
  receipt({ control_mode: 'brake_hold', actuate: { active: false, remaining_ms: 0 } });
  assert.equal(bridge.getControlMode('a'), 'brake_hold');
  assert.equal(bridge.codeDriven('a'), false);
  assert.deepEqual(ended.map((e) => e.reason), ['actuate_expired']);
  await flush();
  await new Promise((r) => setTimeout(r, 5));
  await flush();
  assert.equal(bubble.status, 'hibernated', 'parked once control ended');
});

test('a receipt out of sequence does not end a running program', async (t) => {
  const { bridge, receipt } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  assert.equal(receipt({ control_mode: 'program', program: { state: 'go', tick: 50, active: true } }).ok, true);
  const dup = receipt({ control_mode: 'brake_hold', program: { state: 'done', active: false, stopped_reason: 'terminal:done' } }, { replay: true });
  assert.equal(dup.ok, false);
  assert.equal(dup.error, 'sequence_violation');
  assert.equal(bridge.getControlMode('a'), 'program');
  assert.equal(bridge.codeDriven('a'), true);
});

test('a change of owner ends the previous owner\'s code control', async (t) => {
  const { bridge, w, owner, receipt } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM, { owner: 'p1' });
  receipt({ control_mode: 'program', program: { state: 'go', tick: 50, active: true } });
  assert.equal(bridge.codeDriven('a'), true);
  owner.id = 'p2';
  receipt({ control_mode: 'program', program: { state: 'go', tick: 100, active: true } });
  await flush();
  assert.equal(bridge.codeDriven('a'), false);
  const last = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.equal(last.mode, 'brake_hold', 'the worker is told to hold');
  assert.equal(bridge.getControlMode('a'), 'brake_hold');
});

test('stopping a program while its bubble is hibernated stops it in the snapshot the bubble reopens from', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'program', program: { format: 'adf-ctrl/1', source: PROGRAM, state: 'go', active: true }, program_cmd: { throttle: 0.5 } }] };
  const bubble = bridge.getBubbleForMachine('a');
  await bridge.hibernateBubble(bubble.bubble_id);
  const stopped = await bridge.stopMachineControlProgram('a');
  assert.equal(stopped.control_mode, 'brake_hold');
  assert.equal(bridge.codeDriven('a'), false);
  await bridge.wakeMachine('a');
  const open = w.rpcs.filter((m) => m.type === 'bubble_open').at(-1);
  const sm = open.snapshot.machines[0];
  assert.equal(sm.control_mode, 'brake_hold');
  assert.equal(sm.program.active, false);
  assert.deepEqual(sm.program_cmd, {});
  assert.equal(open.machines[0].control, undefined, 'nothing re-armed');
});

test('a world step dispatched while an upload waits on the worker keeps the program mode', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.wakeMachine('a');
  w.holdTypes.add('machine_control_program');
  const upload = bridge.setMachineControlProgram('a', PROGRAM);
  await flush();
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k1', siteId: 'jezero', action: 'go_to', targetPos: [10, 0] });
  await flush();
  const modeMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.equal(modeMsg.mode, 'program', 'queued behind the upload with the mode it is about to get');
  w.release('machine_control_program');
  await upload;
  assert.equal(bridge.getControlMode('a'), 'program');
});

test('an upload a launch overtook is dropped', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.wakeMachine('a');
  w.holdTypes.add('machine_control_program');
  const upload = bridge.setMachineControlProgram('a', PROGRAM);
  await flush();
  await bridge.detachMachine('a');
  w.release('machine_control_program');
  await assert.rejects(upload, (err) => err.code === 'detached');
  assert.notEqual(bridge.getControlMode('a'), 'program');
  assert.equal(bridge.codeDriven('a'), false);
});

test('a rebuilt bubble re-arms the program where the last receipt left it, and dampers', async (t) => {
  const { bridge, w, receipt } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  receipt({ control_mode: 'program', dampers: { d1: 80 }, program: { state: 'go', tick: 40, state_tick: 40, vars: {}, active: true } });
  const bubble = bridge.getBubbleForMachine('a');
  bubble.resync = true;
  await bridge.hibernateBubble(bubble.bubble_id);
  await bridge.wakeMachine('a');
  const open = w.rpcs.filter((m) => m.type === 'bubble_open').at(-1);
  assert.equal(open.snapshot, undefined, 'rebuilt from the world');
  const ctl = open.machines[0].control;
  assert.equal(open.machines[0].control_mode, 'program');
  assert.deepEqual(ctl.program.source, PROGRAM);
  assert.equal(ctl.program.tick, 40);
  assert.equal(ctl.program.active, true);
  assert.deepEqual(ctl.dampers, { d1: 80 });
  assert.equal(open.machines[0].battery_capacity_mJ, 3_600_000_000);
});

test('stopping a hibernated program resets the checkpoint chain so the mutated snapshot settles after wake', async (t) => {
  const { bridge, w, clock, receipt } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  const first = receipt({ control_mode: 'program', program: { state: 'go', tick: 50, active: true } });
  assert.equal(first.ok, true);
  w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'program', program: { format: 'adf-ctrl/1', source: PROGRAM, state: 'go', active: true }, program_cmd: { throttle: 0.5 } }] };
  const before = bridge.getBubbleForMachine('a');
  const oldChainId = before.chain_id;
  await bridge.hibernateBubble(before.bubble_id);
  await bridge.stopMachineControlProgram('a');
  await bridge.wakeMachine('a');
  const after = bridge.getBubbleForMachine('a');
  assert.notEqual(after.chain_id, oldChainId, 'mutating a hibernated snapshot rotates chain_id on wake');
  clock.now += 1000;
  // Resumed checkpoint carries a brand-new initial_state_hash (computed from the stopped snapshot)
  const resumed = bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: after.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 50, tick_end: 100, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:mutated-stopped-snapshot', final_state_hash: 'sha256:mutated-after-1',
    voxel_edits: [],
    machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 1, control_mode: 'brake_hold' } }],
  });
  assert.equal(resumed.ok, true, `expected resumed checkpoint to settle cleanly, got ${JSON.stringify(resumed)}`);
});

test('sweepStalledBubbles re-waking an unbound code-driven machine after a failed split emits bubble_error with null bubble_id instead of crashing', async (t) => {
  const clock = { now: 1_800_000_000_000 };
  const owner = { id: 'p1' };
  const pos = new Map([['a', [0, 0]], ['b', [5, 0]]]);
  const snap = (id) => ({
    thing: { id, kind: 'machine', owner: { id: owner.id }, site: 'jezero' },
    state: { pos: [...pos.get(id)], heading: 0 }, siteId: 'jezero', spec: { battery_Wh: 1000 }, battery_mJ: 1_000_000_000,
  });
  const stage = {
    enabled: true,
    v3: {
      getMachineSnapshot: (id) => snap(id),
      siteThings: () => [...pos.keys()].map(snap),
      settleBubbleCheckpoint({ entries }) {
        for (const e of entries) if (e.pos) pos.set(e.thingId, [...e.pos]);
        return { results: entries.map((e) => ({ thingId: e.thingId, thing: { site: 'jezero' }, spent_mJ: e.mJ, battery_mJ: 1e9 - e.mJ })), voxels: [] };
      },
      completePhysicsStep() {},
      failPhysicsStep() {},
    },
  };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  await bridge.setMachineControlProgram('a', PROGRAM);
  await bridge.setMachineControlProgram('b', PROGRAM);
  const shared = bridge.getBubbleForMachine('a');
  assert.equal(bridge.getBubbleForMachine('b'), shared, 'a and b share one bubble');
  const errors = [];
  bridge.events.on('bubble_error', (e) => errors.push(e));
  // Fail bubble_open during split and subsequent sweep re-wake
  const origRpc = w.adapter.rpc;
  let failOpen = true;
  w.adapter.rpc = (msg) => {
    if (failOpen && msg.type === 'bubble_open') return Promise.reject(new Error('worker_capacity_exceeded'));
    return origRpc(msg);
  };
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandled);
  try {
    clock.now += 1000;
    // Separate a and b by 60 m (> hard_split_m) -> triggers immediate splitBubble where split_open fails
    const ck = bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: shared.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:s0', final_state_hash: 'sha256:s1',
      voxel_edits: [],
      machines: [
        { id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 1, control_mode: 'program', program: { state: 'go', tick: 50, active: true } } },
        { id: 'b', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [60, 0.6, 0], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 1, control_mode: 'program', program: { state: 'go', tick: 50, active: true } } },
      ],
    });
    assert.equal(ck.ok, true);
    await flush(16);
    // Split left the split-off machine unbound while still code-driven
    const unboundId = bridge.getBubbleForMachine('b') === null ? 'b' : 'a';
    assert.equal(bridge.getBubbleForMachine(unboundId), null);
    assert.equal(bridge.codeDriven(unboundId), true);
    const woken = bridge.sweepStalledBubbles(clock.now + 10_000);
    assert.ok(woken.includes(unboundId));
    await flush(12);
  } finally {
    failOpen = false;
    process.off('unhandledRejection', onUnhandled);
  }
  assert.equal(unhandled, null, `must not produce unhandledRejection: ${unhandled}`);
  assert.ok(errors.some((e) => e.bubble_id === null && /rewake_failed/.test(e.error)),
    `expected bubble_error with bubble_id=null, got ${JSON.stringify(errors)}`);
});

test('a world step dispatched while actuateMachine waits on the worker keeps manual_drive mode', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.wakeMachine('a');
  w.holdTypes.add('machine_actuate');
  const act = bridge.actuateMachine('a', { throttle: 0.4, duration_s: 2 });
  await flush();
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k2', siteId: 'jezero', action: 'go_to', targetPos: [10, 0] });
  await flush();
  const modeMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.equal(modeMsg.mode, 'manual_drive', 'queued behind actuateMachine with manual_drive mode');
  w.release('machine_actuate');
  await act;
  assert.equal(bridge.getControlMode('a'), 'manual_drive');
});

test('actuateMachine overrides stale program mode on goal dispatch, while damper-only leaves program mode alone', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  assert.equal(bridge.getControlMode('a'), 'program');

  // 1. Damper-only actuateMachine must NOT advertise manual_drive while waiting on the worker.
  w.holdTypes.add('machine_actuate');
  const dampOnly = bridge.actuateMachine('a', { dampers: { d_front: 40 } });
  await flush();
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-damp', siteId: 'jezero', action: 'go_to', targetPos: [5, 0] });
  await flush();
  const modeDuringDamper = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.equal(modeDuringDamper.mode, 'program', 'damper-only write preserves program mode');
  w.release('machine_actuate');
  await dampOnly;

  // 2. Motion actuateMachine transitioning out of program mode must select manual_drive on goal dispatch.
  await bridge.setMachineControlProgram('a', PROGRAM);
  assert.equal(bridge.getControlMode('a'), 'program');
  w.holdTypes.add('machine_actuate');
  const drive = bridge.actuateMachine('a', { throttle: 0.5, duration_s: 2 });
  await flush();
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-drive', siteId: 'jezero', action: 'go_to', targetPos: [12, 0] });
  await flush();
  const modeDuringDrive = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.equal(modeDuringDrive.mode, 'manual_drive', 'motion actuate overrides stale program mode');
  w.release('machine_actuate');
  await drive;
});

test('stopMachineControlProgram during an in-flight hibernate strips the arriving snapshot and resets chain', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  const b0 = bridge.getBubbleForMachine('a');
  w.snapshot = {
    arch: 'x86_64',
    machines: [{ id: 'a', control_mode: 'program', program: { active: true, state: 'go', tick: 20 }, program_cmd: { throttle: 0.5 } }],
  };
  w.holdTypes.add('bubble_hibernate');
  const hibP = bridge.hibernateBubble(b0.bubble_id);
  await flush();
  // Stop arrives while bubble_hibernate RPC is still in flight (snapshot not yet received).
  const stopped = await bridge.stopMachineControlProgram('a');
  assert.equal(stopped.control_mode, 'brake_hold');
  // Release hibernate: arriving snapshot must be stripped and chain_reset set.
  w.release('bubble_hibernate');
  await hibP;
  assert.equal(b0.snapshot.machines[0].program.active, false);
  assert.equal(b0.snapshot.machines[0].control_mode, 'brake_hold');
  assert.equal(b0.chain_reset, true);
  // Waking opens with the stopped snapshot on a fresh chain.
  const b1 = await bridge.wakeMachine('a');
  assert.notEqual(b1.chain_id, b0.chain_id);
  const openMsg = w.rpcs.filter((m) => m.type === 'bubble_open').at(-1);
  assert.equal(openMsg.snapshot.machines[0].control_mode, 'brake_hold');
  assert.equal(openMsg.snapshot.machines[0].program.active, false);
});

test('a 503-queued receipt from a superseded chain never rolls back a newer chain pose', async (t) => {
  const { stage, pos } = makeStage();
  let overload = false;
  const settles = [];
  const origSettle = stage.v3.settleBubbleCheckpoint;
  stage.v3.settleBubbleCheckpoint = (arg) => {
    if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
    settles.push(arg);
    return origSettle(arg);
  };
  const clock = { now: 1_800_000_000_000 };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  await bridge.setMachineControlProgram('a', PROGRAM);
  const b0 = bridge.getBubbleForMachine('a');
  // Queue a receipt at x=1 behind a 503 on chain 0.
  overload = true;
  clock.now += 1000;
  const deferred = bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:c0:0', final_state_hash: 'sha256:c0:1',
    voxel_edits: [],
    machines: [{ id: 'a', elec_draw_mJ: 1234, waste_heat_mJ: 10, root_pos: [1, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 10 } }],
  });
  assert.equal(deferred.deferred, true);

  // Hibernate, stop hibernated program (chain_reset=true), and reopen directly while old receipt is still queued.
  w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'program', program: { active: true, state: 'go' }, program_cmd: {} }] };
  await bridge.hibernateBubble(b0.bubble_id);
  await bridge.stopMachineControlProgram('a');
  const b1 = await bridge.openBubble({ bubbleId: b0.bubble_id, site: 'jezero', arch: b0.arch });
  assert.notEqual(b1.chain_id, b0.chain_id);

  // World recovers; new chain settles pose x=2.
  overload = false;
  clock.now += 1000;
  const rNew = bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: b1.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:c1:0', final_state_hash: 'sha256:c1:1',
    voxel_edits: [],
    machines: [{ id: 'a', elec_draw_mJ: 2000, waste_heat_mJ: 10, root_pos: [2, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 10 } }],
  });
  assert.equal(rNew.ok, true);
  assert.deepEqual(pos.get('a'), [2, 0]);

  // Now retry the old chain's queued receipt: it still bills energy (1234 mJ),
  // but NEVER rolls the machine back from x=2 to x=1!
  bridge.retryPendingSettles(b0.bubble_id);
  assert.deepEqual(pos.get('a'), [2, 0], 'superseded chain retry must not overwrite newer chain pose');
  assert.equal(settles.at(-1).entries[0].mJ, 1234, 'superseded chain retry still bills energy');
  assert.equal(settles.at(-1).entries[0].pos, undefined, 'superseded chain retry omits pose');
  assert.deepEqual(b1.machine_states.get('a').root_pos, [2, 0.6, 0], 'superseded chain retry must not clobber machine_states');
});

test('a 503-queued receipt commits pose, payload, and voxel edits after a normal same-chain hibernate and wake', async (t) => {
  const { stage, pos } = makeStage();
  let overload = false;
  const settles = [];
  const origSettle = stage.v3.settleBubbleCheckpoint;
  stage.v3.settleBubbleCheckpoint = (arg) => {
    if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
    settles.push(arg);
    return origSettle(arg);
  };
  const clock = { now: 1_800_000_000_000 };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  await bridge.wakeMachine('a');
  const b0 = bridge.getBubbleForMachine('a');

  overload = true;
  clock.now += 1000;
  const deferred = bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:s0', final_state_hash: 'sha256:s1',
    voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0.8, -0.5, -0.2], max: [1.2, 0.1, 0.2] } }],
    machines: [{ id: 'a', elec_draw_mJ: 1234, waste_heat_mJ: 10, root_pos: [1, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 12.5 }, ext: { battery_mJ: 1e9, power_w: 10 } }],
  });
  assert.equal(deferred.deferred, true);

  // Normal hibernate + wake from snapshot keeps the SAME chain_id while creating a new bubble object.
  w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'brake_hold', payload_soil_kg: 12.5 }] };
  await bridge.hibernateBubble(b0.bubble_id);
  const b1 = await bridge.wakeMachine('a');
  assert.notEqual(b1, b0);
  assert.equal(b1.chain_id, b0.chain_id);

  overload = false;
  bridge.retryPendingSettles(b0.bubble_id);
  assert.deepEqual(pos.get('a'), [1, 0], 'same-chain retry commits pose');
  assert.equal(settles.at(-1).entries[0].payload.soil_kg, 12.5, 'same-chain retry commits payload');
  assert.equal(settles.at(-1).voxelEdits.length, 1, 'same-chain retry commits voxel edits');
  assert.deepEqual(b1.machine_states.get('a').root_pos, [1, 0.6, 0], 'same-chain retry updates reopened bubble machine_states');

  // Re-submitting the just-settled receipt must be rejected by the preserved chain cursor (no double-billing).
  const settleCountBefore = settles.length;
  const dup = bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: b1.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:s0', final_state_hash: 'sha256:s1',
    voxel_edits: [],
    machines: [{ id: 'a', elec_draw_mJ: 1234, waste_heat_mJ: 10, root_pos: [1, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 12.5 }, ext: { battery_mJ: 1e9, power_w: 10 } }],
  });
  assert.equal(dup.ok, false, 'duplicate receipt after same-chain retry must be rejected');
  assert.equal(settles.length, settleCountBefore, 'duplicate receipt must never double-bill energy');
});

test('a 503-queued receipt from an old bubble cannot roll back a hibernated replacement bubble', async (t) => {
  const { stage, pos } = makeStage();
  let overload = false;
  const settles = [];
  const origSettle = stage.v3.settleBubbleCheckpoint;
  stage.v3.settleBubbleCheckpoint = (arg) => {
    if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
    settles.push(arg);
    return origSettle(arg);
  };
  const clock = { now: 1_800_000_000_000 };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const b0 = await bridge.openBubble({ bubbleId: 'b-old', site: 'jezero', machines: [{ id: 'a' }] });

  overload = true;
  clock.now += 1000;
  const deferred = bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:o0', final_state_hash: 'sha256:o1',
    voxel_edits: [],
    machines: [{ id: 'a', elec_draw_mJ: 777, waste_heat_mJ: 10, root_pos: [1, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 10 } }],
  });
  assert.equal(deferred.deferred, true);

  // Machine moves to a replacement bubble, settles x=2, and then hibernates.
  await bridge.hibernateBubble(b0.bubble_id);
  const bNew = await bridge.openBubble({ bubbleId: 'b-new', site: 'jezero', machines: [{ id: 'a' }] });
  overload = false;
  clock.now += 1000;
  bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: bNew.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:n0', final_state_hash: 'sha256:n1',
    voxel_edits: [],
    machines: [{ id: 'a', elec_draw_mJ: 999, waste_heat_mJ: 10, root_pos: [2, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 10 } }],
  });
  assert.deepEqual(pos.get('a'), [2, 0]);
  await bridge.hibernateBubble(bNew.bubble_id);
  assert.equal(bNew.status, 'hibernated');

  // Retrying b0 after bNew parked must still settle energy-only and NEVER roll x=2 back to x=1.
  bridge.retryPendingSettles(b0.bubble_id);
  assert.deepEqual(pos.get('a'), [2, 0], 'old bubble retry must not roll back hibernated replacement bubble');
  assert.equal(settles.at(-1).entries[0].mJ, 777);
  assert.equal(settles.at(-1).entries[0].pos, undefined);
});

test('world soil cap syncs payload_soil_delta_kg to active worker without bloating machine_states with flight_state', async (t) => {
  const { stage } = makeStage();
  stage.v3.settleBubbleCheckpoint = ({ entries }) => ({
    results: entries.map((e) => ({
      thingId: e.thingId,
      thing: { site: 'jezero', state: { v3_payload: { soil_kg: 232.5664, flight_state: { tanks: { lox_kg: 100 } } } } },
      spent_mJ: e.mJ,
      battery_mJ: 1e9 - e.mJ,
    })),
    voxels: [],
  });
  const clock = { now: 1_800_000_000_000 };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  const b = await bridge.wakeMachine('a');
  clock.now += 1000;
  const r = bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:s0', final_state_hash: 'sha256:s1',
    voxel_edits: [],
    machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 273.2591 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
  });
  assert.equal(r.ok, true);
  await flush();
  assert.deepEqual(b.machine_states.get('a').payload, { soil_kg: 232.5664 }, 'stores only capped soil_kg without flight_state bloat');
  const syncRpc = w.rpcs.filter((m) => m.type === 'bubble_machine_update').at(-1);
  assert.ok(syncRpc, 'sent bubble_machine_update to sync clipped soil');
  assert.equal(syncRpc.payload_soil_delta_kg, -40.6927);
});

test('setMachineDamping outliving actuateMachine clears pendingMode cleanly (without intervening program upload)', async (t) => {
  const { bridge, w, receipt } = setup(t);
  await bridge.wakeMachine('a');
  w.holdTypes.add('machine_set_damping');
  const damp1 = bridge.setMachineDamping('a', { d1: 50 });
  const act = bridge.actuateMachine('a', { throttle: 0.5, duration_s: 2 });
  await act;
  // Release damping after actuateMachine finished; pendingMode must clear once pending hits 0.
  w.release('machine_set_damping');
  await damp1;
  // Expire the actuation so the machine returns to brake_hold without touching pendingMode.
  receipt({ control_mode: 'brake_hold', actuate: { active: false, remaining_ms: 0 } });
  assert.equal(bridge.getControlMode('a'), 'brake_hold');

  // Hold a new damping write and dispatch a world step: mode must be stock_firmware, NOT stale manual_drive.
  w.holdTypes.add('machine_set_damping');
  const damp2 = bridge.setMachineDamping('a', { d1: 60 });
  await flush();
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-damp-clear', siteId: 'jezero', action: 'go_to', targetPos: [8, 0] });
  await flush();
  const modeMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.equal(modeMsg.mode, 'stock_firmware', 'stale manual_drive pendingMode must not leak into later damping write');
  w.release('machine_set_damping');
  await damp2;
});

test('final_checkpoint after stopMachineControlProgram during in-flight hibernate preserves stopped_reason', async (t) => {
  const { bridge, w, clock } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  const b0 = bridge.getBubbleForMachine('a');
  const origRpc = w.adapter.rpc;
  w.adapter.rpc = (msg) => {
    if (msg.type === 'bubble_hibernate') {
      const reply = {
        type: 'bubble_hibernate',
        bubble_id: msg.bubble_id,
        ok: true,
        snapshot: { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'program', program: { active: true, state: 'go', tick: 20 }, program_cmd: {} }] },
        final_checkpoint: {
          type: 'bubble_checkpoint', bubble_id: msg.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
          tick_start: 0, tick_end: 20, t_start_ms: clock.now, t_end_ms: clock.now + 400,
          initial_state_hash: 'sha256:s0', final_state_hash: 'sha256:s1',
          voxel_edits: [],
          machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
            joint_q: [0], status: 'ok', payload: { soil_kg: 0 },
            ext: { battery_mJ: 1e9, power_w: 1, control_mode: 'program', program: { active: true, state: 'go', tick: 20, stopped_reason: null } } }],
        },
      };
      if (w.holdTypes.has('bubble_hibernate')) {
        return new Promise((resolve) => {
          w._releaseHib = () => resolve(reply);
        });
      }
      return reply;
    }
    return origRpc(msg);
  };
  w.holdTypes.add('bubble_hibernate');
  const hibP = bridge.hibernateBubble(b0.bubble_id);
  await flush();
  await bridge.stopMachineControlProgram('a');
  w._releaseHib();
  await hibP;
  const tele = await bridge.getMachineTelemetry('a');
  assert.equal(tele.program.active, false);
  assert.equal(tele.program.stopped_reason, 'stopped');
});

test('dispatchProgramGoal passes preserve_code_control and honors worker effective mode when racing a rejected actuate', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.setMachineControlProgram('a', PROGRAM);
  const origRpc = w.adapter.rpc;
  w.adapter.rpc = (msg) => {
    if (msg.type === 'machine_actuate') return Promise.reject(new Error('joint_targets.bogus: no actuated joint with this id'));
    if (msg.type === 'machine_control_mode') {
      w.rpcs.push(msg);
      return { type: 'machine_control_mode_ack', ok: true, mode: msg.preserve_code_control ? 'program' : msg.mode };
    }
    return origRpc(msg);
  };
  const actP = bridge.actuateMachine('a', { joint_targets: { bogus: 1 }, duration_s: 2 });
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-rej', siteId: 'jezero', action: 'go_to', targetPos: [9, 0] });
  await assert.rejects(actP, /bogus/);
  await flush();
  const modeMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
  assert.equal(modeMsg.preserve_code_control, true);
  assert.equal(modeMsg.speculative_mode, true);
  assert.equal(bridge.getControlMode('a'), 'program', 'bridge keeps program mode returned by worker');
  assert.equal(bridge.codeDriven('a'), true, 'running program remains intact after rejected actuate');
});

test('queued soil-cap receipts never double-subtract on active worker, parked snapshot, or in-flight hibernate', async (t) => {
  // 1. Active worker with 3 queued receipts behind a 503: 10->8, 12->10, 12->10 sends ONE delta (-2), not three!
  {
    const { stage } = makeStage();
    let overload = true;
    const caps = [8, 10, 10, 13];
    let idx = 0;
    stage.v3.settleBubbleCheckpoint = ({ entries }) => {
      if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
      const capped = caps[idx++] ?? 13;
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: capped } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: [],
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');
    for (const [k, soil] of [[0, 10], [1, 12], [2, 12]]) {
      clock.now += 1000;
      const r = bridge.handleCheckpoint({
        type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
        tick_start: k * 50, tick_end: (k + 1) * 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
        initial_state_hash: `sha256:s${k}`, final_state_hash: `sha256:s${k + 1}`,
        voxel_edits: [],
        machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: soil }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
      });
      assert.equal(r.deferred, true);
    }
    overload = false;
    bridge.retryPendingSettles(b.bubble_id);
    await flush();
    const deltas = w.rpcs.filter((m) => m.type === 'bubble_machine_update').map((m) => m.payload_soil_delta_kg);
    assert.deepEqual(deltas, [-2], 'backlog of 3 capped receipts emits exactly one -2 delta');

    // Once worker echoes soil_adjust_kg: -2 and reports 15 kg against a 13 kg cap, a fresh -2 delta is sent.
    clock.now += 1000;
    const r4 = bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 150, tick_end: 200, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:s3', final_state_hash: 'sha256:s4',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 15 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: -2 } }],
    });
    assert.equal(r4.ok, true);
    await flush();
    const deltasAfter = w.rpcs.filter((m) => m.type === 'bubble_machine_update').map((m) => m.payload_soil_delta_kg);
    assert.deepEqual(deltasAfter, [-2, -2], 'subsequent clip after worker ack emits fresh delta');
  }

  // 2. Parked snapshot + in-flight hibernate: queued receipts adjust arriving snapshot exactly once.
  {
    const { stage } = makeStage();
    let overload = true;
    const caps = [8, 10];
    let idx = 0;
    stage.v3.settleBubbleCheckpoint = ({ entries }) => {
      if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
      const capped = caps[idx++] ?? 10;
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: capped } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: [],
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');
    for (const [k, soil] of [[0, 10], [1, 12]]) {
      clock.now += 1000;
      bridge.handleCheckpoint({
        type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
        tick_start: k * 50, tick_end: (k + 1) * 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
        initial_state_hash: `sha256:h${k}`, final_state_hash: `sha256:h${k + 1}`,
        voxel_edits: [],
        machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: soil }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
      });
    }
    w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'brake_hold', payload_soil_kg: 12, soil_adjust_kg: 0 }] };
    w.holdTypes.add('bubble_hibernate');
    const hibP = bridge.hibernateBubble(b.bubble_id);
    await flush();
    // Drain both queued receipts WHILE bubble_hibernate RPC is still in flight (snapshot not arrived yet).
    overload = false;
    bridge.retryPendingSettles(b.bubble_id);
    w.release('bubble_hibernate');
    await hibP;
    assert.equal(b.snapshot.machines[0].payload_soil_kg, 10, 'in-flight hibernate applies soil delta once (12 -> 10, not 8)');
    assert.equal(b.snapshot.machines[0].soil_adjust_kg, -2);
    assert.equal(b.chain_reset, true);
  }
});

test('a 409-refused same-chain retry marks the reopened live bubble for resync and rebuilds it', async (t) => {
  const { stage } = makeStage();
  let mode = '503';
  const origSettle = stage.v3.settleBubbleCheckpoint;
  stage.v3.settleBubbleCheckpoint = (arg) => {
    if (mode === '503') throw Object.assign(new Error('overloaded'), { status: 503 });
    if (mode === '409' && arg.voxelEdits.length > 0) throw Object.assign(new Error('voxel_forbidden'), { status: 409 });
    return origSettle(arg);
  };
  const clock = { now: 1_800_000_000_000 };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
  t.after(() => bridge.close());
  const w = makeWorker();
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
  await bridge.setMachineControlProgram('a', PROGRAM);
  const b0 = bridge.getBubbleForMachine('a');
  clock.now += 1000;
  bridge.handleCheckpoint({
    type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
    tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
    initial_state_hash: 'sha256:r0', final_state_hash: 'sha256:r1',
    voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0.8, -0.5, -0.2], max: [1.2, 0.1, 0.2] } }],
    machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [1, 0.6, 0], root_quat: [1, 0, 0, 0],
      joint_q: [0], status: 'ok', payload: { soil_kg: 5 }, ext: { battery_mJ: 1e9, power_w: 1 } }],
  });
  w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'program', program: { active: true, state: 'go' }, program_cmd: {} }] };
  await bridge.hibernateBubble(b0.bubble_id);
  const b1 = await bridge.wakeMachine('a');
  assert.equal(b1.chain_id, b0.chain_id);
  assert.notEqual(b1, b0);

  mode = '409';
  bridge.retryPendingSettles(b0.bubble_id);
  await flush(12);
  assert.equal(b1.resync, true, 'reopened live bubble is marked resync');
  assert.equal(b1.diverged, true, 'reopened live bubble is marked diverged');
  const b2 = bridge.getBubbleForMachine('a');
  assert.notEqual(b2.chain_id, b1.chain_id, 'refused live bubble was rebuilt onto a fresh chain from the world');
});

test('clearWorkerGoal passes preserve_code_control and stale post-detach controlWrite leaves new pendingMode intact', async (t) => {
  // 1. clearWorkerGoal sends preserve_code_control: true so stopping a world step never cancels an in-flight upload
  {
    const { bridge, w } = setup(t);
    await bridge.wakeMachine('a');
    bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-stop', siteId: 'jezero', action: 'go_to', targetPos: [10, 0] });
    await flush();
    w.holdTypes.add('machine_control_program');
    const upload = bridge.setMachineControlProgram('a', PROGRAM);
    await flush();
    bridge.handleProgramNote({ type: 'stop', machineId: 'a', key: 'k-stop', reason: 'cancelled' });
    await flush();
    const clearMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode' && m.waypoint === null).at(-1);
    assert.ok(clearMsg, 'sent clearWorkerGoal RPC');
    assert.equal(clearMsg.preserve_code_control, true);
    w.release('machine_control_program');
    await upload;
  }

  // 2. Stale post-detach controlWrite finally does not decrement or clear a replacement generation's pendingMode
  {
    const { bridge, w } = setup(t);
    await bridge.wakeMachine('a');
    w.holdTypes.add('machine_set_damping');
    const staleDamp = bridge.setMachineDamping('a', { d1: 40 });
    await flush();
    await bridge.detachMachine('a');
    await bridge.wakeMachine('a');
    w.holdTypes.add('machine_actuate');
    const newAct = bridge.actuateMachine('a', { throttle: 0.5, duration_s: 2 });
    await flush();
    // Release stale gen-0 damping while gen-1 actuate is still pending.
    w.release('machine_set_damping');
    await assert.rejects(staleDamp, (err) => err.code === 'detached');
    bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-gen1', siteId: 'jezero', action: 'go_to', targetPos: [6, 0] });
    await flush();
    const modeMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode').at(-1);
    assert.equal(modeMsg.mode, 'manual_drive', 'gen-1 pendingMode survives stale gen-0 write completion');
    w.release('machine_actuate');
    await newAct;
  }
});

test('dispatchProgramGoal marks manual_drive speculative without live control handles so an expired actuation never hangs a step', async (t) => {
  const { bridge, w } = setup(t);
  await bridge.actuateMachine('a', { throttle: 0.5, duration_s: 1 });
  // Actuation settled (pending === 0) and bridge still thinks actuateActive('a') is true,
  // while no live control handle is steering 'a'. If the worker already reverted to brake_hold
  // before the next 1 Hz receipt, speculative_mode lets it fall back to stock_firmware.
  bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-after-act', siteId: 'jezero', action: 'go_to', targetPos: [8, 0] });
  await flush();
  const modeMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode' && m.waypoint).at(-1);
  assert.ok(modeMsg, 'dispatched program goal mode RPC');
  assert.equal(modeMsg.mode, 'manual_drive');
  assert.equal(modeMsg.preserve_code_control, true);
  assert.equal(modeMsg.speculative_mode, true, 'timed actuation without live control handle is flagged speculative');

  // Stopping the goal with stale manual_drive also flags speculative_mode so the worker never re-enters idle manual_drive.
  bridge.handleProgramNote({ type: 'stop', machineId: 'a', key: 'k-after-act', reason: 'done' });
  await flush();
  const clearMsg = w.rpcs.filter((m) => m.type === 'machine_control_mode' && m.waypoint === null).at(-1);
  assert.ok(clearMsg);
  assert.equal(clearMsg.speculative_mode, true);
});

test('queued soil deltas and 409 refusals arriving during parked snapshot or in-flight bubble_open stay consistent', async (t) => {
  // 1. Parked snapshot (already captured before drain): queued receipts adjust snapshot once.
  {
    const { stage } = makeStage();
    let overload = true;
    stage.v3.settleBubbleCheckpoint = ({ entries }) => {
      if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: 10 } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: [],
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');
    for (const k of [0, 1]) {
      clock.now += 1000;
      bridge.handleCheckpoint({
        type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
        tick_start: k * 50, tick_end: (k + 1) * 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
        initial_state_hash: `sha256:p${k}`, final_state_hash: `sha256:p${k + 1}`,
        voxel_edits: [],
        machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: 12 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
      });
    }
    w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'brake_hold', payload_soil_kg: 12, soil_adjust_kg: 0 }] };
    await bridge.hibernateBubble(b.bubble_id);
    overload = false;
    bridge.retryPendingSettles(b.bubble_id);
    assert.equal(b.snapshot.machines[0].payload_soil_kg, 10, 'parked snapshot applies delta once (12 -> 10, not 8)');
    assert.equal(b.snapshot.machines[0].soil_adjust_kg, -2);
    assert.equal(b.chain_reset, true);
  }

  // 2. Queued soil delta + last_t_ms advance while bubble_open is in flight: delta is forwarded to reopened worker.
  {
    const { stage } = makeStage();
    let overload = true;
    stage.v3.settleBubbleCheckpoint = ({ entries }) => {
      if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: 10 } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: [],
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b0 = await bridge.wakeMachine('a');
    clock.now += 1000;
    const retryEndMs = clock.now;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: retryEndMs - 1000, t_end_ms: retryEndMs,
      initial_state_hash: 'sha256:o0', final_state_hash: 'sha256:o1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 12 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'brake_hold', payload_soil_kg: 12, soil_adjust_kg: 0 }] };
    await bridge.hibernateBubble(b0.bubble_id);

    // Hold bubble_open so the queued receipt settles mid-open.
    w.holdTypes.add('bubble_open');
    const wakeP = bridge.wakeMachine('a');
    await flush();
    overload = false;
    bridge.retryPendingSettles(b0.bubble_id);
    w.release('bubble_open');
    const b1 = await wakeP;
    await flush();
    const updates = w.rpcs.filter((m) => m.type === 'bubble_machine_update');
    assert.deepEqual(updates.map((m) => m.payload_soil_delta_kg), [-2], 'soil delta buffered during open is delivered to reopened worker');
    assert.equal(b1.last_t_ms, retryEndMs, 'reopened bubble preserves last_t_ms advanced during open');
    assert.equal(b1.chain_id, b0.chain_id, 'chain did not rotate prematurely while opening');
  }

  // 3. 409 refusal arriving while bubble_open is in flight immediately parks the stale restored bubble.
  {
    const { stage, pos } = makeStage();
    let mode = '503';
    const origSettle = stage.v3.settleBubbleCheckpoint;
    stage.v3.settleBubbleCheckpoint = (arg) => {
      if (mode === '503') throw Object.assign(new Error('overloaded'), { status: 503 });
      if (mode === '409' && arg.voxelEdits.length > 0) throw Object.assign(new Error('voxel_forbidden'), { status: 409 });
      return origSettle(arg);
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b0 = await bridge.wakeMachine('a');
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:f0', final_state_hash: 'sha256:f1',
      voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0.8, -0.5, -0.2], max: [1.2, 0.1, 0.2] } }],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [5, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 5 }, ext: { battery_mJ: 1e9, power_w: 1 } }],
    });
    w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'brake_hold', payload_soil_kg: 5, soil_adjust_kg: 0 }] };
    await bridge.hibernateBubble(b0.bubble_id);

    w.holdTypes.add('bubble_open');
    const wakeP = bridge.wakeMachine('a');
    await flush();
    mode = '409';
    bridge.retryPendingSettles(b0.bubble_id);
    w.release('bubble_open');
    const b1 = await wakeP;
    await flush();
    assert.equal(b1.status, 'hibernated', 'stale restored bubble was immediately hibernated after mid-open 409');
    assert.equal(b1.resync, true);
    assert.equal(b1.diverged, true);
    assert.equal(b1.snapshot, null, 'stale snapshot discarded so next wake rebuilds from world');
    assert.deepEqual(pos.get('a'), [0, 0], 'refused pose was never committed');
  }
});

test('in-flight soil corrections net out before strict settle and roll back if bubble_machine_update RPC fails', async (t) => {
  // 1. Subsequent dig before worker acks -10 sends adjusted payload (1 kg, not raw 11 kg) to settleBubbleCheckpoint.
  {
    const { stage } = makeStage();
    const seenPayloads = [];
    let worldSoil = 0;
    stage.v3.settleBubbleCheckpoint = ({ entries, voxelEdits }) => {
      for (const e of entries) seenPayloads.push(e.payload?.soil_kg);
      const maxGain = voxelEdits.length > 0 ? 3.5 : 0;
      const incoming = entries[0]?.payload?.soil_kg ?? worldSoil;
      worldSoil = Math.min(incoming, worldSoil + maxGain);
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: worldSoil } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: voxelEdits,
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');

    // R1: worker reports 10 kg with no voxel edit -> capped to 0, -10 in flight.
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:s0', final_state_hash: 'sha256:s1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 10 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    assert.equal(worldSoil, 0);

    // R2: worker digs 1 kg (raw 11 kg) before applying -10 (ext.soil_adjust_kg still 0), voxel allows up to +3.5 kg.
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 50, tick_end: 100, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:s1', final_state_hash: 'sha256:s2',
      voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0, -0.2, 0], max: [0.2, 0, 0.2] } }],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 11 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    assert.deepEqual(seenPayloads, [10, 1], 'R2 nets out -10 in-flight correction before strict settle');
    assert.equal(worldSoil, 1, 'world credits 1 kg instead of inflating to 3.5 kg');
  }

  // 2. Rejected bubble_machine_update RPC rolls back soil_adjust_sent so the next receipt retries the correction.
  {
    const { stage } = makeStage();
    stage.v3.settleBubbleCheckpoint = ({ entries }) => ({
      results: entries.map((e) => ({
        thingId: e.thingId,
        thing: { site: 'jezero', state: { v3_payload: { soil_kg: 0 } } },
        spent_mJ: e.mJ,
        battery_mJ: 1e9 - e.mJ,
      })),
      voxels: [],
    });
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    let failFirstUpdate = true;
    const origRpc = w.adapter.rpc.bind(w.adapter);
    w.adapter.rpc = (msg) => {
      if (msg.type === 'bubble_machine_update' && failFirstUpdate) {
        failFirstUpdate = false;
        w.rpcs.push(msg);
        return Promise.reject(new Error('rpc_rejected'));
      }
      return origRpc(msg);
    };
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');
    for (const k of [0, 1]) {
      clock.now += 1000;
      bridge.handleCheckpoint({
        type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
        tick_start: k * 50, tick_end: (k + 1) * 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
        initial_state_hash: `sha256:r${k}`, final_state_hash: `sha256:r${k + 1}`,
        voxel_edits: [],
        machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: 10 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
      });
      await flush();
    }
    const sent = w.rpcs.filter((m) => m.type === 'bubble_machine_update').map((m) => m.payload_soil_delta_kg);
    assert.deepEqual(sent, [-10, -10], 'failed RPC rolls back soil_adjust_sent so the next receipt retries -10');
  }
});

test('driven mid-open 409 rebuilds directly to an active chain, failed open preserves snapshot delta, and RPC failures keep soil accounting exact', async (t) => {
  // 1. Driven machine hitting a 409 refusal during bubble_open directly rebuilds onto a fresh active chain.
  {
    const { stage, pos } = makeStage();
    let mode = '503';
    const origSettle = stage.v3.settleBubbleCheckpoint;
    stage.v3.settleBubbleCheckpoint = (arg) => {
      if (mode === '503') throw Object.assign(new Error('overloaded'), { status: 503 });
      if (mode === '409' && arg.voxelEdits.length > 0) throw Object.assign(new Error('voxel_forbidden'), { status: 409 });
      return origSettle(arg);
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    await bridge.setMachineControlProgram('a', PROGRAM);
    const b0 = bridge.getBubbleForMachine('a');
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:d0', final_state_hash: 'sha256:d1',
      voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0.8, -0.5, -0.2], max: [1.2, 0.1, 0.2] } }],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [5, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 5 }, ext: { battery_mJ: 1e9, power_w: 1 } }],
    });
    w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'program', program: { active: true, state: 'go' }, program_cmd: {}, payload_soil_kg: 5, soil_adjust_kg: 0 }] };
    await bridge.hibernateBubble(b0.bubble_id);

    w.holdTypes.add('bubble_open');
    const wakeP = bridge.wakeMachine('a');
    await flush();
    mode = '409';
    bridge.retryPendingSettles(b0.bubble_id);
    // Unhold bubble_open so the recursive rebuild opens immediately too.
    w.holdTypes.delete('bubble_open');
    w.release('bubble_open');
    const rebuilt = await wakeP;
    await flush();
    const opens = w.rpcs.filter((m) => m.type === 'bubble_open');
    assert.equal(opens.length, 3, 'initial open + stale restore + direct world rebuild = 3 opens');
    assert.equal(opens[2].snapshot, undefined, 'direct rebuild starts fresh from world without stale snapshot');
    assert.equal(rebuilt.status, 'active', 'waking caller receives live active rebuilt bubble');
    assert.notEqual(rebuilt.chain_id, b0.chain_id, 'rebuilt bubble is on a fresh chain');
    assert.deepEqual(pos.get('a'), [0, 0], 'refused pose was never committed');
  }

  // 2. Rejected update RPC followed by a 1 kg dig with generous voxel allowance still nets out -10 kg in strict settle.
  {
    const { stage } = makeStage();
    const seenPayloads = [];
    let worldSoil = 0;
    stage.v3.settleBubbleCheckpoint = ({ entries, voxelEdits }) => {
      for (const e of entries) seenPayloads.push(e.payload?.soil_kg);
      const maxGain = voxelEdits.length > 0 ? 15 : 0;
      const incoming = entries[0]?.payload?.soil_kg ?? worldSoil;
      worldSoil = Math.min(incoming, worldSoil + maxGain);
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: worldSoil } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: voxelEdits,
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    let rejectFirst = true;
    const origRpc = w.adapter.rpc.bind(w.adapter);
    w.adapter.rpc = (msg) => {
      if (msg.type === 'bubble_machine_update' && rejectFirst) {
        rejectFirst = false;
        w.rpcs.push(msg);
        return Promise.reject(new Error('rpc_rejected'));
      }
      return origRpc(msg);
    };
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');

    // R1: 10 kg clipped to 0, -10 update RPC rejects.
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:u0', final_state_hash: 'sha256:u1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 10 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    await flush();

    // R2: 1 kg real dig (raw 11 kg, ext.soil_adjust_kg still 0), voxel allows +15 kg -> must settle 1 kg (not 11 kg) and retry -10.
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 50, tick_end: 100, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:u1', final_state_hash: 'sha256:u2',
      voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0, -0.2, 0], max: [0.3, 0, 0.3] } }],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 11 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    await flush();
    assert.deepEqual(seenPayloads, [10, 1], 'strict settle retains -10 offset even after update RPC rejection');
    assert.equal(worldSoil, 1, 'world credits only the 1 kg real dig');
    assert.deepEqual(w.rpcs.filter((m) => m.type === 'bubble_machine_update').map((m) => m.payload_soil_delta_kg), [-10, -10]);
  }

  // 3. Timed-out-but-applied update RPC self-heals on next receipt echoing soil_adjust_kg: -10 (never double-subtracts).
  {
    const { stage } = makeStage();
    let worldSoil = 0;
    stage.v3.settleBubbleCheckpoint = ({ entries, voxelEdits }) => {
      const maxGain = voxelEdits.length > 0 ? 5 : 0;
      const incoming = entries[0]?.payload?.soil_kg ?? worldSoil;
      worldSoil = Math.min(incoming, worldSoil + maxGain);
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: worldSoil } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: voxelEdits,
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    let timeoutFirst = true;
    const origRpc = w.adapter.rpc.bind(w.adapter);
    w.adapter.rpc = (msg) => {
      if (msg.type === 'bubble_machine_update' && timeoutFirst) {
        timeoutFirst = false;
        w.rpcs.push(msg);
        return Promise.reject(new Error('rpc_timeout'));
      }
      return origRpc(msg);
    };
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');

    // R1: 10 kg clipped -> -10 RPC times out after actually landing on worker.
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:t0', final_state_hash: 'sha256:t1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 10 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    await flush();

    // R2 & R3: worker already applied -10 and dug 1 kg (payload 1 kg, ext.soil_adjust_kg: -10).
    for (const k of [1, 2]) {
      clock.now += 1000;
      bridge.handleCheckpoint({
        type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
        tick_start: k * 50, tick_end: (k + 1) * 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
        initial_state_hash: `sha256:t${k}`, final_state_hash: `sha256:t${k + 1}`,
        voxel_edits: k === 1 ? [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0, -0.2, 0], max: [0.2, 0, 0.2] } }] : [],
        machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
          joint_q: [0], status: 'ok', payload: { soil_kg: 1 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: -10 } }],
      });
      await flush();
    }
    assert.equal(worldSoil, 1, 'legitimate 1 kg dig survives timed-out-but-applied update RPC');
    assert.deepEqual(
      w.rpcs.filter((m) => m.type === 'bubble_machine_update').map((m) => m.payload_soil_delta_kg),
      [-10],
      'echoed soil_adjust_kg: -10 self-heals soil_adjust_sent so no duplicate -10 is ever sent',
    );
  }

  // 4. Failed bubble_open applies buffered soil delta back onto parked snapshot; clearWorkerGoal syncs worker reply.mode.
  {
    const { stage } = makeStage();
    let overload = true;
    stage.v3.settleBubbleCheckpoint = ({ entries }) => {
      if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: 10 } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: [],
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    let rejectNextOpen = false;
    const origRpc = w.adapter.rpc.bind(w.adapter);
    w.adapter.rpc = (msg) => {
      if (msg.type === 'bubble_open' && rejectNextOpen) {
        rejectNextOpen = false;
        w.rpcs.push(msg);
        return new Promise((_, reject) => {
          const list = w.heldOpenRejects ?? [];
          list.push(() => reject(new Error('open_failed')));
          w.heldOpenRejects = list;
        });
      }
      if (msg.type === 'machine_control_mode' && msg.speculative_mode && msg.waypoint === null) {
        w.rpcs.push(msg);
        return { ok: true, type: 'machine_control_mode_ack', mode: 'stock_firmware' };
      }
      return origRpc(msg);
    };
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b0 = await bridge.wakeMachine('a');
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:e0', final_state_hash: 'sha256:e1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 12 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    w.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'brake_hold', payload_soil_kg: 12, soil_adjust_kg: 0 }] };
    await bridge.hibernateBubble(b0.bubble_id);

    rejectNextOpen = true;
    const failedWake = bridge.wakeMachine('a');
    await flush();
    overload = false;
    bridge.retryPendingSettles(b0.bubble_id);
    w.heldOpenRejects.shift()();
    await assert.rejects(failedWake, /open_failed/);
    assert.equal(b0.snapshot.machines[0].payload_soil_kg, 10, 'failed open applies buffered delta to parked snapshot');
    assert.equal(b0.snapshot.machines[0].soil_adjust_kg, -2);

    // Also verify clearWorkerGoal adopts worker fallback mode and clears stale actuate state.
    await bridge.actuateMachine('a', { throttle: 0.4, duration_s: 1 });
    bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-clr', siteId: 'jezero', action: 'go_to', targetPos: [5, 0] });
    await flush();
    bridge.handleProgramNote({ type: 'stop', machineId: 'a', key: 'k-clr', reason: 'done' });
    await flush();
    const curBubble = bridge.getBubbleForMachine('a');
    assert.equal(curBubble.machine_specs[0].control_mode, 'stock_firmware', 'clearWorkerGoal syncs validated reply.mode onto machine_spec');
  }
});

test('R7 fixes: idempotent soil_adjust_target_kg across ambiguous timeout+503, live fresh-open soil base, cross-worker 409 handle drop, and clearWorkerGoal guards', async (t) => {
  // 1. Ambiguous timeout on an update that landed on the worker + pre-update 503 receipt
  //    resends idempotent soil_adjust_target_kg without double-subtracting legitimate soil.
  {
    const { stage } = makeStage();
    let worldSoil = 0;
    let overload = false;
    stage.v3.settleBubbleCheckpoint = ({ entries, voxelEdits }) => {
      if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
      const maxGain = voxelEdits.length > 0 ? 5 : 0;
      const incoming = entries[0]?.payload?.soil_kg ?? worldSoil;
      worldSoil = Math.min(incoming, worldSoil + maxGain);
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: worldSoil } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: voxelEdits,
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    let workerSoil = 10;
    let workerAdj = 0;
    let timeoutFirst = true;
    const origRpc = w.adapter.rpc.bind(w.adapter);
    w.adapter.rpc = (msg) => {
      if (msg.type === 'bubble_machine_update') {
        w.rpcs.push(msg);
        if (Number.isFinite(msg.soil_adjust_target_kg) && msg.soil_adjust_target_kg < workerAdj - 1e-9) {
          const delta = msg.soil_adjust_target_kg - workerAdj;
          workerSoil = Math.max(0, workerSoil + delta);
          workerAdj = msg.soil_adjust_target_kg;
        }
        if (timeoutFirst) {
          timeoutFirst = false;
          return Promise.reject(new Error('rpc_timeout'));
        }
        return { ok: true, type: 'bubble_machine_update_ack' };
      }
      return origRpc(msg);
    };
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b = await bridge.wakeMachine('a');

    // R1: clips 10 -> 0; update lands on worker (workerSoil -> 0, workerAdj -> -10) but ack times out.
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:a0', final_state_hash: 'sha256:a1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 10 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    await flush();
    assert.equal(workerSoil, 0);
    assert.equal(workerAdj, -10);

    // R2: pre-update receipt (soil_adjust_kg: 0, soil_kg: 10) arrives behind a 503 and then retries.
    overload = true;
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 50, tick_end: 100, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:a1', final_state_hash: 'sha256:a2',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 10 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    await flush();
    overload = false;
    bridge.retryPendingSettles(b.bubble_id);
    await flush();

    // Bridge retried with absolute target -10, which was an idempotent no-op on the worker.
    const updates = w.rpcs.filter((m) => m.type === 'bubble_machine_update');
    assert.deepEqual(updates.map((m) => m.soil_adjust_target_kg), [-10, -10]);
    assert.equal(workerSoil, 0);
    assert.equal(workerAdj, -10);

    // R3: worker digs 1 kg legitimately and reports payload 1 kg with soil_adjust_kg: -10.
    workerSoil += 1;
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 100, tick_end: 150, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:a2', final_state_hash: 'sha256:a3',
      voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0, -0.2, 0], max: [0.2, 0, 0.2] } }],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: workerSoil }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: workerAdj } }],
    });
    await flush();
    assert.equal(worldSoil, 1, 'legitimate 1 kg dig is preserved after timeout+503 idempotent retry');
  }

  // 2. Fresh bubble_open reads live world committed soil after a mid-open queued dig settles.
  {
    const { stage } = makeStage();
    let worldSoil = 10;
    let overload = true;
    const origSnap = stage.v3.getMachineSnapshot.bind(stage.v3);
    stage.v3.getMachineSnapshot = (id) => {
      const s = origSnap(id);
      return { ...s, thing: { ...s.thing, state: { v3_payload: { soil_kg: worldSoil } } } };
    };
    const seenPayloads = [];
    stage.v3.settleBubbleCheckpoint = ({ entries }) => {
      if (overload) throw Object.assign(new Error('overloaded'), { status: 503 });
      const incoming = entries[0]?.payload?.soil_kg ?? worldSoil;
      seenPayloads.push(incoming);
      worldSoil = incoming;
      return {
        results: entries.map((e) => ({
          thingId: e.thingId,
          thing: { site: 'jezero', state: { v3_payload: { soil_kg: worldSoil } } },
          spent_mJ: e.mJ,
          battery_mJ: 1e9 - e.mJ,
        })),
        voxels: [],
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });
    const b0 = await bridge.wakeMachine('a');

    // Queue a +5 kg dig behind a 503, then hibernate with no snapshot (resync/fresh open next).
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:f0', final_state_hash: 'sha256:f1',
      voxel_edits: [{ op: 'dig', machine_id: 'a', spec: { shape: 'box', min: [0, -0.2, 0], max: [0.2, 0, 0.2] } }],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 5 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    await flush();
    await bridge.hibernateBubble(b0.bubble_id);
    b0.snapshot = null; // Force a fresh non-restored bubble_open.

    // Hold the fresh bubble_open while the 503-queued +5 kg dig settles (worldSoil: 10 -> 15).
    w.holdTypes.add('bubble_open');
    const wakeP = bridge.wakeMachine('a');
    await flush();
    overload = false;
    bridge.retryPendingSettles(b0.bubble_id);
    await flush();
    assert.equal(worldSoil, 15);
    w.holdTypes.delete('bubble_open');
    w.release('bubble_open');
    const b1 = await wakeP;

    assert.equal(b1.soil_base.get('a'), 15, 'fresh bubble_open picks up live committed soil after mid-open dig');
    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b1.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:n0', final_state_hash: 'sha256:n1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [0, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 1, soil_adjust_kg: 0 } }],
    });
    await flush();
    assert.equal(worldSoil, 15, 'subsequent receipt on fresh bubble never shrinks soil back to stale 10 kg');
    assert.deepEqual(seenPayloads, [15, 15]);
  }

  // 3. Mid-open 409 when worker changes w1 -> w2 -> w2 terminates stale control handle on w1.
  {
    const { stage } = makeStage();
    let mode = '503';
    stage.v3.settleBubbleCheckpoint = ({ entries }) => {
      if (mode === '503') throw Object.assign(new Error('overloaded'), { status: 503 });
      if (mode === '409') throw Object.assign(new Error('refused'), { status: 409, reason: 'obstacle' });
      return {
        results: entries.map((e) => ({ thingId: e.thingId, thing: { site: 'jezero' }, spent_mJ: e.mJ, battery_mJ: 1e9 - e.mJ })),
        voxels: [],
      };
    };
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 0 });
    t.after(() => bridge.close());
    const w1 = makeWorker();
    const w2 = makeWorker();
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w1.adapter });
    const b0 = await bridge.wakeMachine('a');
    let handleClosedReason = null;
    const h1 = await bridge.attachControlClient('a', () => {}, { onClose: (r) => { handleClosedReason = r; } });
    assert.equal(bridge.activeControlHandles('a'), 1);

    clock.now += 1000;
    bridge.handleCheckpoint({
      type: 'bubble_checkpoint', bubble_id: b0.bubble_id, arch: 'x86_64', model_hash: 'sha256:m',
      tick_start: 0, tick_end: 50, t_start_ms: clock.now - 1000, t_end_ms: clock.now,
      initial_state_hash: 'sha256:w0', final_state_hash: 'sha256:w1',
      voxel_edits: [],
      machines: [{ id: 'a', elec_draw_mJ: 100, waste_heat_mJ: 5, root_pos: [2, 0.6, 0], root_quat: [1, 0, 0, 0],
        joint_q: [0], status: 'ok', payload: { soil_kg: 0 }, ext: { battery_mJ: 1e9, power_w: 1 } }],
    });
    w1.snapshot = { arch: 'x86_64', machines: [{ id: 'a', control_mode: 'external_ws', payload_soil_kg: 0, soil_adjust_kg: 0 }] };
    await bridge.hibernateBubble(b0.bubble_id);

    // Move machine wake to w2 by unregistering w1 (keep h1 open to simulate a live handle on w1).
    bridge.registerWorker({ worker_id: 'w2', arch: 'x86_64', capacity: 8, adapter: w2.adapter });
    w2.holdTypes.add('bubble_open');
    // Force pickWorker to choose w2 by saturating w1's capacity via a second bubble or preferWorkerId.
    const wakeP = bridge.openBubble({ bubbleId: b0.bubble_id, site: 'jezero', arch: 'x86_64', preferWorkerId: 'w2' });
    await flush();
    // 409 refusal hits during restored open on w2; keep machine driven with a program goal so immediate rebuild runs on w2.
    bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k-w2', siteId: 'jezero', action: 'go_to', targetPos: [6, 0] });
    mode = '409';
    bridge.retryPendingSettles(b0.bubble_id);
    await flush();
    mode = 'ok';
    w2.holdTypes.delete('bubble_open');
    w2.release('bubble_open');
    const rebuilt = await wakeP;

    assert.equal(rebuilt.status, 'active');
    assert.equal(rebuilt.worker_id, 'w2');
    assert.equal(h1.closed, true, 'stale control handle on w1 is terminated across w1 -> w2 -> w2 rebuild');
    assert.equal(handleClosedReason, 'bubble_moved');
    assert.equal(bridge.activeControlHandles('a'), 0);
  }

  // 4. clearWorkerGoal ignores delayed replies after bubble replacement, ignores invalid modes,
  //    clears stale ctl.actuate on valid fallback, and schedules parkSoon.
  {
    const { stage } = makeStage();
    const clock = { now: 1_800_000_000_000 };
    const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 60_000, wakeSweepMs: 0, now: () => clock.now, programIdleGraceMs: 15 });
    t.after(() => bridge.close());
    const w = makeWorker();
    let clearReplyMode = 'stock_firmware';
    let holdClear = true;
    const heldClears = [];
    const origRpc = w.adapter.rpc.bind(w.adapter);
    w.adapter.rpc = (msg) => {
      if (msg.type === 'machine_control_mode' && msg.waypoint === null) {
        w.rpcs.push(msg);
        const reply = { ok: true, type: 'machine_control_mode_ack', mode: clearReplyMode };
        if (holdClear) return new Promise((resolve) => { heldClears.push(() => resolve(reply)); });
        return reply;
      }
      return origRpc(msg);
    };
    bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 8, adapter: w.adapter });

    // (a) Delayed reply from old bubble b1 must not mutate replacement bubble b2.
    await bridge.actuateMachine('a', { throttle: 0.3, duration_s: 1 });
    bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k1', siteId: 'jezero', action: 'go_to', targetPos: [4, 0] });
    await flush();
    const b1 = bridge.getBubbleForMachine('a');
    bridge.handleProgramNote({ type: 'stop', machineId: 'a', key: 'k1', reason: 'done' });
    await flush();
    assert.equal(heldClears.length, 1);

    await bridge.hibernateBubble(b1.bubble_id);
    const b2 = await bridge.wakeMachine('a');
    assert.notEqual(b2, b1);
    assert.equal(b2.machine_specs[0].control_mode, 'manual_drive');
    heldClears.shift()(); // Old b1 reply finally resolves with stock_firmware
    await flush();
    assert.equal(b2.machine_specs[0].control_mode, 'manual_drive', 'delayed clearWorkerGoal reply from old bubble never mutates replacement bubble');

    // (b) Invalid reply.mode is ignored.
    holdClear = false;
    clearReplyMode = 'not_a_real_mode';
    bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k2', siteId: 'jezero', action: 'go_to', targetPos: [5, 0] });
    await flush();
    bridge.handleProgramNote({ type: 'stop', machineId: 'a', key: 'k2', reason: 'done' });
    await flush();
    assert.equal(b2.machine_specs[0].control_mode, 'manual_drive', 'invalid reply.mode is ignored');

    // (c) Valid fallback to stock_firmware clears ctl.actuate and triggers parkSoon.
    clearReplyMode = 'stock_firmware';
    bridge.handleProgramNote({ type: 'start', machineId: 'a', key: 'k3', siteId: 'jezero', action: 'go_to', targetPos: [6, 0] });
    await flush();
    bridge.handleProgramNote({ type: 'stop', machineId: 'a', key: 'k3', reason: 'done' });
    await flush();
    assert.equal(b2.machine_specs[0].control_mode, 'stock_firmware');
    await new Promise((r) => setTimeout(r, 40));
    await flush();
    assert.equal(b2.status, 'hibernated', 'falling back from manual_drive to stock_firmware parks the idle bubble');
  }
});
