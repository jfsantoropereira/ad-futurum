// V3.5 Stage 3: the proving ground on the server (docs/V35_CONTRACT.md 3.2).
//
// 1. The accounting guardrail, with an in-process worker adapter: a proving bubble's receipts
//    and edits reach only its session, never the world's settlement.
// 2. Live, with the real Python MuJoCo 4.1 worker (ADF_TEST_PYTHON, or the shared venv):
//    the course and vehicles routes, the unproved refusal on manifest_add, a rigid box that
//    fails, a rocker-bogie rover that passes (proof in SQLite, can_ship true, manifest_add loads
//    it), an edit that resets can_ship, adf/0 and non-vehicle adf/1 grandfathering, a live
//    session driven over the pose and ctrl sockets and torn down, and clean books.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import WebSocket from 'ws';
import { startServer } from '../index.js';
import { designContent, makeDesign } from '../input.js';
import { createPhysicsBridge } from '../physics-bridge.js';
import { auditEconomy } from '../econ/audit.js';
import { openStore } from '../storage.js';
import { PROVING_COURSE_VERSION } from '../../shared/terrain/proving-ground.js';
import { makeTestReadBudget, PASSWORD } from './fixture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PYTHON = process.env.ADF_TEST_PYTHON || '/srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python';
const LIVE_SKIP = existsSync(PYTHON) ? false : `no MuJoCo Python at ${PYTHON} (set ADF_TEST_PYTHON)`;
const TOKEN = 'proving-e2e-tok';

const wheel = (id, r = '$wr', w = '$ww') => ({
  id, solids: [{ id: 't_' + id, material: 'aluminum', cad: { op: 'shell', thickness: 0.015, target: { op: 'cylinder', radius: r, height: w, rot: [90, 0, 0] } } }],
});
const drive = (power_w = 1200) => ({ mode: 'velocity', power_w, max_effort: 140, damping: 50 });

// docs/DESIGN_FORMAT.md Template 1: a six-wheel rocker-bogie, the rockers coupled in opposition
// by an `equality` joint constraint. `rockerDamping` changes its content (an edit) and nothing else.
function suspendedRover(name = 'Proving Rocker', rockerDamping = 18) {
  const bar = (id, size, pos) => ({ id, solids: [{ id: id + '_bar', material: 'titanium', cad: { op: 'box', size, pos } }] });
  const sides = { l: -1, r: 1 };
  const wheels = { f: ['bogie', 0.45, -0.2, 0.2], m: ['bogie', -0.45, -0.2, 0.2], r: ['rocker', -0.95, -0.4, 0.2] };
  const names = Object.keys(wheels).flatMap((w) => Object.keys(sides).map((sd) => [w, sd]));
  return {
    format: 'adf/1', name, kind: 'vehicle', params: { wr: 0.35, ww: 0.24 },
    links: [
      { id: 'chassis', root: true, pos: [0, 0.85, 0], solids: [
        { id: 'hull', material: 'aluminum', cad: { op: 'shell', thickness: 0.006, target: { op: 'box', size: [1.6, 0.4, 1.0] } } },
      ] },
      ...Object.keys(sides).map((sd) => bar('rocker_' + sd, [1.5, 0.08, 0.08], [-0.2, -0.18, 0])),
      ...Object.keys(sides).map((sd) => bar('bogie_' + sd, [0.9, 0.07, 0.07], [0, -0.08, 0])),
      ...names.map(([w, sd]) => wheel(`w_${w}${sd}`)),
    ],
    joints: [
      ...Object.entries(sides).map(([sd, z]) => ({ id: 'rocker_' + sd, type: 'revolute', parent: 'chassis', child: 'rocker_' + sd,
        parent_pos: [0.1, -0.1, 0.6 * z], child_pos: [0, 0, 0], axis: [0, 0, 1], limits: [-20, 20], joint_damping: rockerDamping, armature: 0.25 })),
      ...Object.keys(sides).map((sd) => ({ id: 'bogie_' + sd, type: 'revolute', parent: 'rocker_' + sd, child: 'bogie_' + sd,
        parent_pos: [0.55, -0.2, 0], child_pos: [0, 0, 0], axis: [0, 0, 1], limits: [-25, 25], joint_damping: 12, armature: 0.15 })),
      ...names.map(([w, sd]) => {
        const [parent, x, y, dz] = wheels[w];
        return { id: `j_${w}${sd}`, type: 'continuous', parent: `${parent}_${sd}`, child: `w_${w}${sd}`, parent_pos: [x, y, dz * sides[sd]],
          child_pos: [0, 0, 0], axis: [0, 0, 1], joint_damping: 2, armature: 0.1, actuator: { mode: 'velocity', power_w: 900, max_effort: 180, damping: 60 } };
      }),
    ],
    equality: [{ type: 'joint', joint1: 'rocker_l', joint2: 'rocker_r', polycoef: [0, -1, 0, 0, 0] }],
    components: [
      ...names.map(([w, sd]) => ({ id: `wd_${w}${sd}`, type: 'wheel_drive', link: `w_${w}${sd}`, joint: `j_${w}${sd}`, radius: '$wr', width: '$ww', power_w: 900, friction: [0.85, 0.02, 0.015] })),
      { id: 'batt', type: 'battery', link: 'chassis', size: [0.8, 0.25, 0.6], chem: 'lfp' },
      { id: 'cpu', type: 'computer', link: 'chassis', size: [0.25, 0.15, 0.25], power_w: 40 },
      { id: 'dish', type: 'starlink', link: 'chassis', pos: [0, 0.25, 0] },
    ],
  };
}

// A rigid box on four wheels: no suspension joint, a hull that hangs low between them.
function rigidBox() {
  const corners = { fl: [0.75, -0.75], fr: [0.75, 0.75], rl: [-0.75, -0.75], rr: [-0.75, 0.75] };
  return {
    format: 'adf/1', name: 'Rigid Box', kind: 'vehicle', params: { wr: 0.22, ww: 0.2 },
    links: [
      { id: 'chassis', root: true, pos: [0, 0.4, 0], solids: [{ id: 'hull', material: 'steel', cad: { op: 'shell', thickness: 0.01, target: { op: 'box', size: [2.2, 0.5, 1.3] } } }] },
      ...Object.keys(corners).map((c) => wheel('w_' + c)),
    ],
    joints: Object.entries(corners).map(([c, [x, z]]) => ({
      id: 'j_' + c, type: 'continuous', parent: 'chassis', child: 'w_' + c, parent_pos: [x, -0.18, z], child_pos: [0, 0, 0], axis: [0, 0, 1], actuator: drive(400),
    })),
    components: [
      ...Object.keys(corners).map((c) => ({ id: 'wd_' + c, type: 'wheel_drive', link: 'w_' + c, joint: 'j_' + c, radius: '$wr', width: '$ww', power_w: 400 })),
      { id: 'batt', type: 'battery', link: 'chassis', size: [0.8, 0.25, 0.6], chem: 'lfp' },
      { id: 'cpu', type: 'computer', link: 'chassis', size: [0.25, 0.15, 0.25], power_w: 40 },
      { id: 'dish', type: 'starlink', link: 'chassis', pos: [0, 0.3, 0] },
    ],
  };
}

const ADF1_STRUCTURE = {
  format: 'adf/1', name: 'Proving Solar Mast', kind: 'structure',
  links: [{ id: 'base', root: true, pos: [0, 0.15, 0], solids: [{ id: 'pad', material: 'aluminum', cad: { op: 'box', size: [1.4, 0.3, 1.4] } }] }],
  joints: [],
  components: [
    { id: 'batt', type: 'battery', link: 'base', pos: [0, 0.3, 0], size: [0.6, 0.3, 0.6], chem: 'lfp' },
    { id: 'pv', type: 'solar_panel', link: 'base', pos: [0, 0.6, 0], size: [1.2, 1.2], tech: 'silicon' },
    { id: 'cpu', type: 'computer', link: 'base', pos: [0.45, 0.25, 0], size: [0.2, 0.1, 0.2] },
    { id: 'dish', type: 'starlink', link: 'base', pos: [0.45, 0.4, 0] },
  ],
};

const ADF1_FLYER = {
  format: 'adf/1', name: 'Proving Hopper', kind: 'flyer',
  links: [{ id: 'body', root: true, pos: [0, 1.5, 0], solids: [
    { id: 'shell', material: 'aluminum', cad: { op: 'shell', thickness: 0.006, target: { op: 'cylinder', radius: 0.75, height: 1.8 } } },
  ] }],
  joints: [],
  components: [
    { id: 'eng', type: 'thruster', link: 'body', pos: [0, -0.95, 0], thrust_n: 18000, isp_s: 350 },
    { id: 'lox', type: 'tank', link: 'body', pos: [0, 0.35, 0], radius: 0.5, height: 1.2, fluid: 'oxygen', material: 'aluminum', prop_mass_kg: 700 },
    { id: 'ch4', type: 'tank', link: 'body', pos: [0, -0.35, 0], radius: 0.45, height: 1.0, fluid: 'methane', material: 'aluminum', prop_mass_kg: 200 },
    { id: 'leg1', type: 'landing_leg', link: 'body', pos: [0.7, -1.1, 0], height: 0.9, radius: 0.05, material: 'titanium' },
    { id: 'leg2', type: 'landing_leg', link: 'body', pos: [-0.35, -1.1, 0.6], height: 0.9, radius: 0.05, material: 'titanium' },
    { id: 'leg3', type: 'landing_leg', link: 'body', pos: [-0.35, -1.1, -0.6], height: 0.9, radius: 0.05, material: 'titanium' },
    { id: 'batt', type: 'battery', link: 'body', size: [0.3, 0.25, 0.3], chem: 'lfp' },
    { id: 'cpu', type: 'computer', link: 'body', size: [0.2, 0.15, 0.2], power_w: 35 },
    { id: 'dish', type: 'starlink', link: 'body', pos: [0, 0.95, 0] },
  ],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function scratchDir(t) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-proving-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function spawnWorker(t) {
  const child = spawn(PYTHON, [path.join(REPO_ROOT, 'physics-worker', 'server.py'),
    '--host', '127.0.0.1', '--port', '0', '--token', TOKEN], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  // Its own process group, ended whole: a worker's pool processes must not outlive the test
  // (and hold its pipes open).
  t.after(() => {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
    child.stdout.destroy();
    child.stderr.destroy();
  });
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Python worker startup timeout: ' + buf)), 20000);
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

function waitFor(check, ms, what) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = setInterval(async () => {
      let value;
      try { value = await check(); } catch (err) { clearInterval(poll); reject(err); return; }
      if (value) {
        clearInterval(poll);
        resolve(value);
      } else if (Date.now() - start > ms) {
        clearInterval(poll);
        reject(new Error(`timed out waiting for ${what}`));
      }
    }, 50);
  });
}

/** One live server with a real worker; `call` is an MCP client of a fresh account. */
async function liveServer(t) {
  const worker = await spawnWorker(t);
  const dir = await scratchDir(t);
  const prev = { ADF_WORLD: process.env.ADF_WORLD, ADF_THERMAL_AUTO: process.env.ADF_THERMAL_AUTO };
  process.env.ADF_WORLD = 'open';
  process.env.ADF_THERMAL_AUTO = 'korolev';
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const env = { ...process.env, ADF_PHYSICS_TOKEN: TOKEN, ADF_PHYSICS_WORKERS: `ws://127.0.0.1:${worker.port}/worker` };
  const srv = await startServer({ root: REPO_ROOT, port: 0, dev: false, dataDir: path.join(dir, 'data'), env, rateScale: 1, readBudget: makeTestReadBudget() });
  t.after(() => srv.close());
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
  const signup = await http('/api/auth/signup', { method: 'POST', body: { name: 'PROVER', password: PASSWORD } });
  assert.equal(signup.status, 201, JSON.stringify(signup.body));
  const token = signup.body.token;
  const client = new Client({ name: 'v3-proving-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  t.after(() => client.close());
  const raw = (name, args = {}) => client.callTool({ name, arguments: args });
  const call = async (name, args = {}) => {
    const res = await raw(name, args);
    assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent ?? JSON.parse(res.content[0].text);
  };
  return { srv, base, http, token, call, raw, worker };
}

function openSocket(url) {
  const ws = new WebSocket(url);
  const frames = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    try { frames.push(JSON.parse(data.toString('utf8'))); } catch { /* not ours */ }
  });
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('upgrade ' + res.statusCode), { status: res.statusCode })));
  });
  const closed = new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  return { ws, frames, opened, closed };
}

async function upgradeStatus(url) {
  const { opened, ws } = openSocket(url);
  try {
    await opened;
    ws.close();
    return 101;
  } catch (err) {
    return err.status ?? 0;
  }
}

// ---------------------------------------------------------------------------
// 1. The accounting guardrail (no worker process needed)
// ---------------------------------------------------------------------------

test('proving bubble receipts reach only their session: never settleBubbleCheckpoint, meter, voxels or things', async (t) => {
  const settled = [];
  const stage = {
    enabled: true,
    v3: {
      settleBubbleCheckpoint: (x) => { settled.push(x); return { results: [] }; },
      settleMachineDraw: (x) => { settled.push(x); return {}; },
    },
  };
  const rpcs = [];
  let checkpointCb = null;
  const adapter = {
    rpc: (msg) => {
      rpcs.push(msg);
      if (msg.type === 'bubble_open') return { type: 'bubble_opened', bubble_id: msg.bubble_id, arch: 'x86_64', model_hash: 'm' };
      if (msg.type === 'bubble_hibernate') {
        return { type: 'bubble_hibernate', ok: true, final_checkpoint: { type: 'bubble_checkpoint', bubble_id: msg.bubble_id, arch: 'x86_64', machines: [] } };
      }
      if (msg.type === 'proving_run') return { type: 'proving_result', passed: true, course_version: msg.course_version, wall_ms: 5, summary: {}, checks: {}, replay: { frames: [] }, failures: [] };
      return { type: 'ack' };
    },
    onCheckpoint: (fn) => { checkpointCb = fn; },
    close: () => {},
  };
  const bridge = createPhysicsBridge({ stage, env: {}, idleTimeoutMs: 0 });
  t.after(() => bridge.close());
  bridge.registerWorker({ worker_id: 'w1', arch: 'x86_64', capacity: 4, adapter });

  const receipts = [];
  const bid = 'proving_guardrail01';
  await bridge.openProvingBubble({
    bubbleId: bid, design: suspendedRover(), terrain: { kind: 'flat' }, onCheckpoint: (r) => receipts.push(r),
  });
  const open = rpcs.find((m) => m.type === 'bubble_open');
  assert.equal(open.site, bid, 'the bubble id is its pose site');
  assert.equal(open.machines[0].id, bid);
  assert.equal(open.machines[0].control_mode, 'manual_drive');
  assert.equal(bridge.provingBubbles.size, 1);
  assert.equal(bridge.status().bubbles.length, 0, 'proving bubbles are not Mars bubbles');

  const receipt = {
    type: 'bubble_checkpoint', bubble_id: bid, arch: 'x86_64', seq: 1, t_start_ms: 0, t_end_ms: 1000,
    machines: [{ id: bid, elec_draw_mJ: 123456, waste_heat_mJ: 50, root_pos: [1, 0.5, 0], root_quat: [1, 0, 0, 0] }],
    voxel_edits: [{ op: 'dig', spec: { shape: 'box', min: [27, -0.5, -2], max: [27.5, 0, -1.5] }, machine_id: bid }],
  };
  // From the adapter (the worker's checkpoint stream) and straight in, both.
  checkpointCb(receipt);
  const res = bridge.handleCheckpoint({ ...receipt, seq: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.proving, true);
  assert.equal(receipts.length, 2);
  assert.equal(receipts[0].voxel_edits.length, 1);
  assert.deepEqual(settled, [], 'nothing was settled to the world');

  // A sent event fans out to the bubble's pose subscribers only.
  const seen = [], mars = [];
  const unsub = bridge.subscribeSitePoses(bid, (f) => seen.push(f));
  const unsubMars = bridge.subscribeSitePoses('jezero', (f) => mars.push(f));
  assert.equal(bridge.broadcastProvingEvent(bid, { type: 'proving_sdf_edit', chunks: [] }), 1);
  assert.equal(seen[0].type, 'proving_sdf_edit');
  assert.equal(mars.length, 0);

  // Control is JSON only and goes to the worker as a manual_drive command.
  const handle = bridge.attachProvingControl(bid);
  assert.throws(() => handle.sendControlFrame(new Uint8Array(88)), /proving_json_only/);
  handle.sendJson({ manual: { throttle: 0.5 } });
  await waitFor(() => rpcs.some((m) => m.type === 'machine_control_mode' && m.manual?.throttle === 0.5), 1000, 'manual command');

  await bridge.closeProvingBubble(bid, 'test_done');
  assert.equal(bridge.provingBubbles.size, 0);
  assert.equal(seen.at(-1).type, 'proving_closed');
  assert.equal(handle.closed, true);
  // A late receipt for the closed bubble is refused, and still not settled.
  assert.equal(bridge.handleCheckpoint({ ...receipt, seq: 3 }).error, 'proving_bubble_closed');
  assert.deepEqual(settled, []);
  unsub();
  unsubMars();

  // Headless runs go through the same worker and touch nothing either.
  const run = await bridge.runProving({ course_version: PROVING_COURSE_VERSION });
  assert.equal(run.passed, true);
  assert.deepEqual(settled, []);
});

test('design_proofs: saved by content and course, latest first, passing ids listed', async (t) => {
  const dir = await scratchDir(t);
  const store = openStore(dir, 7);
  t.after(() => store.close());
  const hash = 'a'.repeat(64), id = 'aaaaaaaaaaaa';
  assert.equal(store.getDesignProof(id), null);
  assert.equal(store.hasPassingDesignProof(id, PROVING_COURSE_VERSION), false);
  store.saveDesignProof({ design_id: id, content_hash: hash, course_version: PROVING_COURSE_VERSION, passed: false, metrics: { failures: ['x'] }, replay: { frames: [1] }, proved_at: '2026-12-07T00:00:00.000Z', wall_ms: 12 });
  assert.equal(store.hasPassingDesignProof(id, PROVING_COURSE_VERSION), false);
  store.saveDesignProof({ design_id: id, content_hash: hash, course_version: PROVING_COURSE_VERSION, passed: true, metrics: { ok: 1 }, replay: { frames: [1, 2] }, proved_at: '2026-12-07T00:00:01.000Z', wall_ms: 9 });
  assert.equal(store.hasPassingDesignProof(id, PROVING_COURSE_VERSION), true);
  assert.equal(store.hasPassingDesignProof(hash, PROVING_COURSE_VERSION), true);
  assert.equal(store.hasPassingDesignProof(id, 'pg-older'), false);
  const proof = store.getDesignProof(hash, PROVING_COURSE_VERSION);
  assert.equal(proof.passed, true);
  assert.deepEqual(proof.replay.frames, [1, 2]);
  assert.deepEqual(proof.metrics, { ok: 1 });
  assert.deepEqual([...store.listProvedDesignIds(PROVING_COURSE_VERSION)], [id]);
});

// ---------------------------------------------------------------------------
// 2. Live, with the real MuJoCo worker
// ---------------------------------------------------------------------------

test('proving ground end to end: course, gate, rigid failure, suspended pass, edit reset, grandfathering, live session, clean books', {
  skip: LIVE_SKIP, timeout: 240_000,
}, async (t) => {
  const { srv, base, http, token, call, raw } = await liveServer(t);
  const bridge = (await import('../v3/orch2-physics.js')).getPhysicsBridge(srv.world);
  await waitFor(() => bridge.status().workers.some((w) => w.status === 'online'), 15_000, 'worker_hello');

  // The course.
  const course = await http('/api/v3/proving/course');
  assert.equal(course.status, 200);
  assert.equal(course.body.course_version, PROVING_COURSE_VERSION);
  assert.ok(course.body.zones.settle_pad && course.body.zones.boulders_moguls && course.body.zones.slopes_handling && course.body.zones.dig_bank);
  const catalog = await call('catalog');
  assert.equal(catalog.adf1.proving_course_version, PROVING_COURSE_VERSION);
  assert.deepEqual(catalog.adf1.proving_required_for, ['vehicle']);
  assert.equal(catalog.adf1.proving_tool, 'design_prove');

  // A new adf/1 vehicle validates and saves, but cannot ship until proved.
  const scout = suspendedRover();
  const validated = await call('design_validate', { design: scout });
  assert.equal(validated.ok, true);
  assert.equal(validated.can_ship, false);
  assert.equal(validated.cannot_ship.code, 'unproved_vehicle');
  const saved = await call('design_save', { design: scout });
  assert.equal(saved.can_ship, false);
  assert.equal(saved.cannot_ship.code, 'unproved_vehicle');
  const id = saved.id;

  let vehicles = await http('/api/v3/proving/vehicles', { token });
  assert.equal(vehicles.status, 200);
  let row = vehicles.body.vehicles.find((v) => v.id === id);
  assert.ok(row, 'own adf/1 vehicle listed');
  assert.deepEqual([row.proved, row.can_ship, row.owner.name], [false, false, 'PROVER']);
  // The founder's seeded Season 0 adf/1 vehicles are listed and pre-proved on startup.
  const founderVehicles = vehicles.body.vehicles.filter((v) => v.owner.name === 'FOUNDER');
  assert.equal(founderVehicles.length, 5);
  assert.ok(founderVehicles.every((v) => v.proved === true && v.can_ship === true));

  const refused = await raw('manifest_add', { design_id: id, count: 1 });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /^unproved_vehicle: design_id: adf\/1 vehicle requires a passing proving ground run \(pg-v35-1\); run design_prove before manifest_add/);
  assert.match(refused.content[0].text, /Run design_prove/);
  const refusedHttp = await http('/api/manifest/items', { method: 'POST', token, body: { design_id: id, qty: 1 } });
  assert.equal(refusedHttp.status, 409);
  assert.equal(refusedHttp.body.error, 'unproved_vehicle');

  // A rigid box fails the course: stored, and still cannot ship.
  const rigid = await call('design_prove', { design: rigidBox() });
  assert.equal(rigid.passed, false, JSON.stringify(rigid.checks));
  assert.equal(rigid.can_ship, false);
  assert.ok(rigid.failures.length > 0, 'a failing run says why');
  assert.equal(srv.store.getDesignProof(rigid.design_id, PROVING_COURSE_VERSION).passed, false);

  // The suspended rover passes: proof in SQLite, can_ship true at once, manifest_add loads it.
  const proved = await call('design_prove', { id });
  assert.equal(proved.passed, true, JSON.stringify({ checks: proved.checks, failures: proved.failures }));
  assert.equal(proved.can_ship, true);
  assert.equal(proved.design_id, id);
  assert.match(proved.content_hash, /^[a-f0-9]{64}$/);
  assert.ok(proved.content_hash.startsWith(id));
  assert.equal(proved.course_version, PROVING_COURSE_VERSION);
  for (const zone of ['settle', 'boulders_moguls', 'slopes_handling', 'dig_bank']) assert.ok(zone in proved.checks, 'checks name ' + zone);
  assert.ok(proved.replay_frames > 0, 'a replay was recorded');
  assert.equal(proved.replay?.frames, undefined, 'MCP text omits the frames');
  assert.equal(proved.proof_url, '/api/v3/proving/proof/' + id);
  assert.match(proved.previews.iso, new RegExp(`/render\\.html\\?id=${id}&view=iso$`));
  assert.ok(proved.wall_ms > 0);
  const stored = srv.store.getDesignProof(id, PROVING_COURSE_VERSION);
  assert.equal(stored.passed, true);
  assert.equal(stored.content_hash, proved.content_hash);
  assert.ok(Array.isArray(stored.replay.frames) && stored.replay.frames.length === proved.replay_frames);
  const proof = await http(`/api/v3/proving/proof/${id}`, { token });
  assert.equal(proof.status, 200);
  assert.equal(proof.body.passed, true);
  assert.equal(proof.body.current, true);

  assert.equal((await call('design_get', { id })).can_ship, true);
  vehicles = await http('/api/v3/proving/vehicles', { token });
  row = vehicles.body.vehicles.find((v) => v.id === id);
  assert.deepEqual([row.proved, row.can_ship], [true, true]);
  const added = await call('manifest_add', { design_id: id, count: 1, ship: 1 });
  assert.equal(added.placements_count, 1);

  // An edit saved under the same name is a new id and content hash: can_ship is false again.
  const edited = await call('design_save', { design: suspendedRover('Proving Rocker', 20) });
  assert.notEqual(edited.id, id);
  assert.equal(edited.can_ship, false);
  assert.equal(edited.cannot_ship.code, 'unproved_vehicle');
  const editedAdd = await raw('manifest_add', { design_id: edited.id, count: 1, ship: 1 });
  assert.equal(editedAdd.isError, true);
  assert.match(editedAdd.content[0].text, /^unproved_vehicle/);
  // The proved version aboard is untouched.
  assert.equal((await call('design_get', { id })).can_ship, true);
  assert.deepEqual((await call('manifest_get', { ship: 1 })).items.map((it) => [it.design_id, it.qty]), [[id, 1]]);

  // Grandfathering: a pre-existing SQLite adf/0 vehicle, and adf/1 structures and flyers, need no proof.
  const legacyRover = {
    format: 'adf/0', name: 'Grandfathered Rigid Rover', kind: 'vehicle',
    parts: [
      { type: 'box', material: 'aluminum', size: [1.6, 0.3, 1.0], pos: [0, 0.45, 0] },
      { type: 'battery', chem: 'nmc', size: [0.6, 0.25, 0.6], pos: [0, 0.72, 0] },
      { type: 'motor', power_w: 1500, size: [0.3, 0.2, 0.25], pos: [0.5, 0.7, 0] },
      { type: 'computer', size: [0.2, 0.1, 0.2], pos: [-0.4, 0.65, 0] },
      { type: 'starlink', pos: [-0.4, 0.76, 0] },
      { type: 'wheel', material: 'aluminum', radius: 0.25, width: 0.16, pos: [0.55, 0.25, 0.62], mirror: 'z' },
      { type: 'wheel', material: 'aluminum', radius: 0.25, width: 0.16, pos: [-0.55, 0.25, 0.62], mirror: 'z' },
    ],
  };
  const legacyEntry = makeDesign(legacyRover, designContent(legacyRover));
  const founder = srv.store.ensureFounder();
  srv.store.transaction(() => srv.store.putDesign(founder.id, legacyEntry, true));
  assert.equal(srv.store.designJson(legacyEntry.id).includes('"format":"adf/1"'), false);
  assert.equal((await call('manifest_add', { design_id: legacyEntry.id, count: 1, ship: 2 })).placements_count, 1);
  const structure = await call('design_save', { design: ADF1_STRUCTURE });
  assert.equal(structure.can_ship, true, JSON.stringify(structure.cannot_ship));
  assert.equal((await call('manifest_add', { design_id: structure.id, count: 1, ship: 3 })).placements_count, 1);
  const flyer = await call('design_save', { design: ADF1_FLYER });
  assert.equal(flyer.can_ship, true, JSON.stringify(flyer.cannot_ship));
  const notVehicle = await raw('design_prove', { id: structure.id });
  assert.equal(notVehicle.isError, true);
  assert.match(notVehicle.content[0].text, /^bad_input/);

  // A live session: spawn, drive over the ctrl socket, watch poses, tear down.
  assert.equal(await upgradeStatus(`${base.replace('http', 'ws')}/ws/v3/poses/proving_doesnotexist`), 404);
  assert.equal(await upgradeStatus(`${base.replace('http', 'ws')}/ws/v3/ctrl/proving_doesnotexist`), 404);
  assert.equal(await upgradeStatus(`${base.replace('http', 'ws')}/ws/v3/ctrl/some-mars-machine`), 404, 'ctrl alias is for proving bubbles only');
  assert.equal(await upgradeStatus(`${base.replace('http', 'ws')}/ws/v3/control/some-mars-machine`), 401, 'Mars control keeps its auth');
  const session = await http('/api/v3/proving/session', { method: 'POST', token, body: { id } });
  assert.equal(session.status, 201, JSON.stringify(session.body));
  const bid = session.body.bubble_id;
  assert.match(bid, /^proving_[a-f0-9]{24}$/);
  assert.equal(session.body.ws_pose_path, '/ws/v3/poses/' + bid);
  const wsBase = base.replace('http', 'ws');
  const poses = openSocket(wsBase + session.body.ws_pose_path);
  await poses.opened;
  const firstPose = await waitFor(() => poses.frames.find((f) => f.type === 'pose_frame' && f.site === bid), 10_000, 'proving pose frame');
  assert.equal(firstPose.machines[0].id, bid);
  const start = firstPose.machines[0].links[0];
  // A spectator (no token) can drive it with the bubble id.
  const ctrl = openSocket(wsBase + session.body.ws_ctrl_path);
  await ctrl.opened;
  const sendDrive = () => ctrl.ws.send(JSON.stringify({ manual: { throttle: 1, steer: 0 } }));
  sendDrive();
  const driveTimer = setInterval(sendDrive, 200);
  t.after(() => clearInterval(driveTimer));
  const moved = await waitFor(() => {
    const last = poses.frames.filter((f) => f.type === 'pose_frame').at(-1);
    const p = last?.machines?.[0]?.links?.[0];
    return p && Math.hypot(p[0] - start[0], p[2] - start[2]) > 0.3 ? p : null;
  }, 20_000, 'the rover to move under manual drive');
  assert.ok(moved);
  clearInterval(driveTimer);
  ctrl.ws.send(JSON.stringify({ machine_id: 'someone-else', manual: { throttle: 0 } }));
  assert.equal((await http('/api/v3/proving/session/' + bid, { method: 'DELETE' })).status, 200);
  const [poseClosed, ctrlClosed] = await Promise.all([poses.closed, ctrl.closed]);
  assert.equal(poseClosed.reason, 'proving_closed');
  assert.ok(ctrlClosed.code >= 1000);
  assert.equal(bridge.provingBubbles.size, 0);
  assert.equal((await http('/api/v3/proving/session/' + bid, { method: 'DELETE' })).status, 404);

  // Nothing of the proving ground reached the world, and the books are clean.
  assert.equal(srv.world.v3?.getMachineSnapshot ? (() => { try { srv.world.v3.getMachineSnapshot(bid); return true; } catch { return false; } })() : false, false);
  const violations = auditEconomy({ econ: srv.store.econ, world: srv.world, sites: ['jezero', 'korolev'] });
  assert.equal(violations.length, 0, JSON.stringify([...violations]));
});
