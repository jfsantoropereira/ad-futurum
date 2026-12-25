// A physics worker that is cut off, killed or stops answering: its machines go on by themselves,
// none is ever run by two workers, and what the world is charged is what it was told of, once.
// Real sockets and a real world; the workers are stand-ins that keep the wire protocol, so that
// each loss can be staged at a chosen moment.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { createPhysicsBridge } from '../physics-bridge.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { addShipped, flat, make, temp } from './world-fixture.js';

const STEP = 40;

/** Every bubble any stand-in worker is running, to catch a machine run twice. */
class Fleet {
  running = new Map(); // machine -> Set of worker names
  twice = [];
  opening = 0; // bubbles asked for and not yet answered, over all workers
  most = 0;
  start(machine, worker) {
    const by = this.running.get(machine) ?? new Set();
    if (by.size) this.twice.push([machine, ...by, worker]);
    this.running.set(machine, by.add(worker));
  }
  stop(machine, worker) { this.running.get(machine)?.delete(worker); }
}

class StandIn {
  constructor(fleet, name, port = 0) { Object.assign(this, { fleet, name, port, life: 0, full: false, bubbles: new Map(), opens: 0, opening: 0, queue: Promise.resolve(), openMs: 0, mute: false, unread: null, stops: null, billed: new Map() }); }
  async listen() {
    this.id = `${this.name}-${++this.life}`;
    this.server = new WebSocketServer({ host: '127.0.0.1', port: this.port });
    await new Promise((resolve) => { this.server.once('listening', resolve); });
    this.port = this.server.address().port;
    this.server.on('connection', (ws, req) => {
      ws.on('error', () => {});
      ws.path = req.url;
      if (ws.path !== '/worker') return;
      ws.send(JSON.stringify({ type: 'worker_hello', worker_id: this.id, arch: 'x86_64', capacity: 24, active_bubbles: this.full ? 24 : this.bubbles.size }));
      // One request at a time, whichever connection it came by, as the real worker's event loop does.
      ws.on('message', (data) => {
        if (this.mute) return;
        const msg = JSON.parse(data);
        if (this.unread && msg.type === 'bubble_open') { this.unread.push(() => this.answer(ws, msg)); return; }
        if (msg.type === 'bubble_open') { this.opens++; this.opening++; this.fleet.most = Math.max(this.fleet.most, ++this.fleet.opening); }
        this.queue = this.queue.then(() => this.answer(ws, msg));
      });
    });
    this.timer = setInterval(() => this.step(), STEP);
  }
  get url() { return `ws://127.0.0.1:${this.port}/worker`; }
  send(path, msg) { if (!this.mute) for (const ws of this.server.clients) if (ws.path.startsWith(path)) ws.send(JSON.stringify(msg)); }
  async answer(ws, msg) {
    let reply = { ok: true };
    if (msg.type === 'bubble_open') {
      if (this.openMs) await sleep(this.openMs);
      this.opening--;
      this.fleet.opening--;
      reply = { type: 'bubble_opened', bubble_id: msg.bubble_id, arch: 'x86_64', model_hash: 'm', terrain_patch_hash: 't' };
      // One it already has is answered with as it is, stopped or not: so does the real worker.
      if (!this.bubbles.has(msg.bubble_id)) this.open(msg);
    } else if (msg.type === 'bubble_hibernate') {
      const b = this.bubbles.get(msg.bubble_id);
      reply = b ? { type: 'bubble_hibernate', ok: true, final_checkpoint: this.receipt(b), snapshot: null } : { type: 'bubble_hibernate', ok: false, reason: 'not_found' };
      if (b) this.drop(b);
    } else if (msg.type === 'machine_control_mode') reply = { type: 'machine_control_mode_ack', mode: msg.mode };
    const stop = msg.type === 'bubble_open' && this.stops;
    if (stop) this.stops = null;
    if (stop === 'before its answer') this.fail(msg.bubble_id);
    if (msg.req_id && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ...reply, req_id: msg.req_id }));
    if (stop === 'after its answer') this.fail(msg.bubble_id);
    if (stop === 'listening') this.mute = true;
  }
  open(msg) {
    for (const { id } of msg.machines) this.fleet.start(id, this.id);
    this.bubbles.set(msg.bubble_id, { id: msg.bubble_id, site: msg.site, tick: 0, t: msg.t_start_ms, hash: 0, at: new Map(msg.machines.map((m) => [m.id, [...m.pos]])) });
  }
  /** A bubble stops by itself. The worker says so, and keeps what is left of it until it is told to drop it. */
  fail(bid) {
    const b = this.bubbles.get(bid);
    b.dead = true;
    for (const id of b.at.keys()) this.fleet.stop(id, this.id);
    this.send('/worker', { type: 'bubble_error', bubble_id: bid, error: 'boom' });
  }
  drop(b) {
    this.bubbles.delete(b.id);
    for (const id of b.at.keys()) this.fleet.stop(id, this.id);
  }
  /** What a bubble did since its last receipt: each machine a little farther along, at 50 W. */
  receipt(b) {
    const t0 = b.t, t1 = Math.max(t0, Date.now()), hash = `${this.id}/${b.id}/${b.hash}`;
    b.t = t1;
    return { type: 'bubble_checkpoint', bubble_id: b.id, arch: 'x86_64', model_hash: 'm', tick_start: b.tick, tick_end: b.tick += 1, t_start_ms: t0, t_end_ms: t1,
      initial_state_hash: hash, final_state_hash: `${this.id}/${b.id}/${++b.hash}`, voxel_edits: [], ext: {},
      machines: [...b.at].map(([id, pos]) => {
        pos[0] += 0.01;
        const mJ = 50 * (t1 - t0);
        this.billed.set(id, (this.billed.get(id) ?? 0) + mJ);
        return { id, elec_draw_mJ: mJ, waste_heat_mJ: 0, root_pos: [pos[0], 0.5, pos[1]], root_quat: [1, 0, 0, 0], joint_q: [], status: 'ok', goal_reached: false, waypoint: null };
      }) };
  }
  step() {
    this.send('/worker', { type: 'worker_heartbeat', active_bubbles: this.full ? 24 : this.bubbles.size, capacity: 24 });
    for (const b of this.bubbles.values()) {
      if (b.dead) continue;
      this.send('/worker', this.receipt(b));
      this.send('/pose', { type: 'pose_frame', bubble_id: b.id, site: b.site, machines: [...b.at.keys()].map((id) => ({ id, links: [] })) });
    }
  }
  cut(path = '/') { for (const ws of this.server.clients) if (ws.path.startsWith(path)) ws.terminate(); }
  /** Out of reach, still running. */
  async unplug() { const { server } = this; this.cut(); await new Promise((resolve) => { server.close(resolve); }); }
  async kill() {
    clearInterval(this.timer);
    for (const b of [...this.bubbles.values()]) this.drop(b);
    await this.unplug();
  }
}

/** The books, audited now. (The check reads the clock twice and refuses if a millisecond went by in between.) */
function audit(books) {
  for (let i = 0; ; i++) {
    try { return books.check(); } catch (err) { if (!(err instanceof RangeError) || i === 20) throw err; }
  }
}

async function site(t, { workers = 1, machines = 1, near = false, ...options } = {}) {
  const dir = await temp(t), store = openStore(dir, 7), fleet = new Fleet(), m = makeMarketRuntime(store.econ);
  let patches = 0;
  const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), { mode: 'open', auto: false, now: () => Date.now(), devPlacement: true, areas: new Map(),
    meter: m.meter, owed: m.bankFloor, timers: m.timers, socket: m.socket, lessor: m.lessor, delivery: m.delivery, energyDelivery: m.energyDelivery, ownerChanged: m.ownerChanged });
  m.attach(world);
  const books = makeBooks(store.econ, world), design = addShipped(store, store.ensureFounder(), 'starter-buggy.json'), ids = [], owners = [];
  for (let i = 0; i < machines; i++) {
    const owner = store.createPlayer('P' + i, 'k' + i), id = 'rover-' + i;
    world.land.grant(owner, 'jezero', { pos: [0, 400 * i - 2000], side_m: 100 });
    world.add([make(id, owner, design, { pos: [0, 400 * i - 2000], time: Date.now() })], Date.now());
    world.program(owner, id, [{ kind: 'go_to', pos: [40, 400 * i - 2000] }]);
    ids.push(id);
    owners.push(owner);
  }
  // A second machine 12 m from the first, close enough to share its bubble, with nothing to do yet.
  if (near) world.add([make('near', owners[0], design, { pos: [0, -1988], time: Date.now() })], Date.now());
  audit(books);
  const { getTerrainPatch } = world.v3;
  world.v3.getTerrainPatch = (...args) => { patches++; return getTerrainPatch(...args); };
  const fleetOf = Array.from({ length: workers }, (_, i) => new StandIn(fleet, 'w' + i));
  const bridge = createPhysicsBridge({ stage: world, store, env: {}, wakeSweepMs: 50, heartbeatTimeoutMs: 600, workerReconnectBaseMs: 30, workerReconnectCapMs: 200, ...options });
  const turns = setInterval(() => { while (world.runTurn()); }, 25);
  const s = { world, store, bridge, fleet, ids, owners, books, workers: fleetOf, get patches() { return patches; },
    charged: (id) => store.econ.meterRows('jezero').filter((r) => r.kind === 'actuate' && r.thing_id === id).reduce((sum, r) => sum + r.mJ, 0),
    /** Waits until every machine has been charged for more work than it had when asked. */
    async working(within = 4000) {
      const from = new Map(ids.map((id) => [id, s.charged(id)])), end = Date.now() + within;
      while (ids.some((id) => s.charged(id) <= from.get(id))) { assert.ok(Date.now() < end, `not working: ${ids.filter((id) => s.charged(id) <= from.get(id))}`); await sleep(20); }
    },
    sound() {
      assert.deepEqual(fleet.twice, [], 'a machine run by two workers');
      for (const id of ids) {
        const made = fleetOf.reduce((sum, w) => sum + (w.billed.get(id) ?? 0), 0);
        assert.ok(s.charged(id) <= made, `${id} charged ${s.charged(id)} mJ, workers made ${made}`);
      }
      assert.deepEqual(audit(books).violations, []);
    } };
  t.after(async () => {
    clearInterval(turns);
    await bridge.close();
    for (const w of fleetOf) if (w.server) await w.kill().catch(() => {});
    world.close();
    store.close();
  });
  bridge.attachProgramDriver();
  return s;
}

async function started(t, options) {
  const s = await site(t, options);
  for (const w of s.workers) { await w.listen(); s.bridge.registerWorker({ url: w.url }); }
  await s.working();
  return s;
}

test('machines go on after every connection to their worker is cut, and nothing is charged twice', async (t) => {
  const s = await started(t), [w] = s.workers;
  w.cut();
  await s.working();
  await s.working();
  s.sound();
  assert.equal(w.bubbles.size, 1);
});

test('machines go on after their worker is killed and started again', async (t) => {
  const s = await started(t), [w] = s.workers;
  await w.kill();
  await sleep(150);
  await w.listen();
  await s.working();
  s.sound();
});

test('a worker out of reach keeps its machines, since it may still run them, and they go on when it is back', async (t) => {
  const s = await started(t, { workers: 2 }), lost = s.workers.find((w) => w.bubbles.size), other = s.workers.find((w) => w !== lost);
  await lost.unplug();
  await sleep(1500);
  assert.equal(lost.bubbles.size, 1, 'it runs on');
  assert.equal(other.opens, 0, 'and nobody else is given the machine');
  clearInterval(lost.timer);
  lost.life--; // the same process, so the same name
  await lost.listen();
  await s.working();
  assert.equal(lost.bubbles.size + other.bubbles.size, 1);
  s.sound();
});

test('a connection that stays open and says nothing is given up', async (t) => {
  const s = await started(t), [w] = s.workers;
  w.mute = true;
  const sockets = new Set(w.server.clients);
  while ([...sockets].some((ws) => ws.path === '/worker' && ws.readyState === ws.OPEN)) await sleep(10);
  w.mute = false;
  await s.working();
  s.sound();
});

test('ten cuts in a row leave one bubble, sound books and a machine at work', async (t) => {
  const s = await started(t), [w] = s.workers;
  for (let i = 0; i < 10; i++) { w.cut(); await sleep(30 + 37 * (i % 4)); }
  await s.working();
  await s.working();
  assert.equal(w.bubbles.size, 1);
  s.sound();
});

test('many workers back at once are given their machines a few at a time, evenly', async (t) => {
  const s = await started(t, { workers: 4, machines: 10 });
  for (const w of s.workers) await w.kill();
  await sleep(200);
  for (const w of s.workers) Object.assign(w, { opens: 0, openMs: 40 });
  s.fleet.most = 0;
  await Promise.all(s.workers.map((w) => w.listen()));
  await s.working(6000);
  assert.equal(s.workers.reduce((sum, w) => sum + w.opens, 0), 10, 'each machine is opened once');
  assert.ok(s.fleet.most <= 4, `${s.fleet.most} at a time`);
  assert.ok(Math.max(...s.workers.map((w) => w.bubbles.size)) <= 4, `spread: ${s.workers.map((w) => w.bubbles.size)}`);
  s.sound();
});

test('poses come back when only their connection is cut, and the bubble runs on', async (t) => {
  const s = await started(t), [w] = s.workers;
  let frames = 0;
  s.bridge.subscribeSitePoses('jezero', () => { frames++; });
  while (!frames) await sleep(10);
  const { opens } = w;
  w.cut('/pose');
  await sleep(60);
  frames = 0;
  const end = Date.now() + 3000;
  while (frames < 3) { assert.ok(Date.now() < end, 'no poses'); await sleep(10); }
  assert.equal(w.opens, opens);
  s.sound();
});

test('a receipt that goes missing does not stop a machine for good', async (t) => {
  const s = await started(t), [w] = s.workers, [b] = w.bubbles.values();
  w.receipt(b); // made, and never sent
  await sleep(3 * STEP);
  await s.working(5000);
  assert.equal(w.bubbles.size, 1);
  s.sound();
});

test('a bubble that stops by itself is started again', async (t) => {
  const s = await started(t), [w] = s.workers;
  w.fail([...w.bubbles.keys()][0]);
  await s.working(5000);
  s.sound();
});

for (const when of ['before its answer', 'after its answer']) {
  test(`a bubble that stops as it opens, ${when}, is started again`, async (t) => {
    const s = await started(t), [w] = s.workers;
    w.stops = when;
    w.cut();
    while (w.stops) await sleep(5);
    await s.working(6000);
    s.sound();
  });
}

test('an error that answers a request given up on leaves the bubble alone', async (t) => {
  const s = await started(t), [w] = s.workers, { opens } = w;
  w.send('/worker', { type: 'bubble_error', req_id: 'given-up-on', bubble_id: [...w.bubbles.keys()][0], error: 'machine not in active bubble' });
  await sleep(200);
  await s.working();
  assert.equal(w.opens, opens);
  s.sound();
});

for (const known of [true, false]) {
  test(`waking a lost machine leaves a running one near it alone (${known ? 'its bubble was running' : 'its bubble was still opening'})`, async (t) => {
    const s = known ? await started(t, { workers: 2, near: true }) : await site(t, { workers: 2, near: true });
    if (!known) {
      for (const w of s.workers) { w.openMs = 300; await w.listen(); s.bridge.registerWorker({ url: w.url }); }
      while (!s.workers.some((w) => w.opening)) await sleep(5);
    }
    const lost = s.workers.find((w) => known ? w.bubbles.size : w.opening), other = s.workers.find((w) => w !== lost);
    await lost.unplug();
    s.world.program(s.owners[0], 'near', [{ kind: 'go_to', pos: [40, -1988] }]);
    const earns = async () => { const from = s.charged('near'), end = Date.now() + 3000; while (s.charged('near') <= from) { assert.ok(Date.now() < end, 'the one near it has stopped'); await sleep(10); } };
    await earns();
    await assert.rejects(s.bridge.wakeMachine('rover-0'), /no_online_physics_worker/);
    await earns();
    assert.equal(other.opens, 1);
    clearInterval(lost.timer);
    lost.life--;
    await lost.listen();
    await s.working();
    await earns();
    s.sound();
  });
}

test('a machine given work beside one whose worker has just fallen silent does not wait for that worker', async (t) => {
  // Silent, but not yet noticed: the two are to share a bubble, and the silent worker never answers the request to stop.
  const s = await started(t, { workers: 2, near: true, heartbeatTimeoutMs: 1500 }), lost = s.workers.find((w) => w.bubbles.size);
  lost.mute = true;
  await sleep(50);
  s.world.program(s.owners[0], 'near', [{ kind: 'go_to', pos: [40, -1988] }]);
  const works = async (within) => { const from = s.charged('near'), end = Date.now() + within; while (s.charged('near') <= from) { assert.ok(Date.now() < end, 'it stands still'); await sleep(10); } };
  await works(12_000);
  assert.deepEqual(s.bridge.getBubbleForMachine('near').machines, ['near']);
  await works(3000);
  lost.mute = false;
  await s.working(12_000); // (the stand-in lost what it was asked while silent, and a request is given 8 s)
  await works(3000);
  s.sound();
});

test('a machine taken away while its bubble opens is not opened elsewhere until that bubble is known to have stopped', async (t) => {
  const s = await site(t, { workers: 2 });
  for (const w of s.workers) { Object.assign(w, { openMs: 200, stops: 'listening' }); await w.listen(); s.bridge.registerWorker({ url: w.url }); }
  while (!s.workers.some((w) => w.opening)) await sleep(5);
  const lost = s.workers.find((w) => w.opening), other = s.workers.find((w) => w !== lost);
  await s.bridge.detachMachine('rover-0');
  while (!lost.mute) await sleep(5);
  await sleep(50); // told to stop it, and never says that it has
  await lost.unplug();
  await assert.rejects(s.bridge.wakeMachine('rover-0'), /no_online_physics_worker/);
  assert.equal(other.opens, 0);
  s.sound();
});

test('an open that a worker reads long after it was given up on is stopped at its first receipt', async (t) => {
  const s = await site(t, { workers: 2 }), [late, other] = s.workers;
  late.unread = [];
  await late.listen();
  s.bridge.registerWorker({ url: late.url });
  while (!late.unread.length) await sleep(5);
  late.full = true; // so that the machine goes to the other one
  late.cut();
  await other.listen();
  s.bridge.registerWorker({ url: other.url });
  await s.working();
  assert.equal(other.bubbles.size, 1);
  for (const read of late.unread) await read();
  assert.equal(late.bubbles.size, 1);
  await sleep(5 * STEP);
  assert.equal(late.bubbles.size, 0);
  assert.equal(other.bubbles.size, 1);
  await s.working();
  assert.deepEqual(audit(s.books).violations, []);
});

test('with no worker up, no terrain is worked out for the machines that wait', async (t) => {
  const s = await site(t, { machines: 2 });
  await sleep(400);
  assert.equal(s.patches, 0);
});

// (Gone wrong, the bridge loops for ever. Here that ends in "Map maximum size exceeded" after some seconds: the test runner counts promises.)
test('the server closes though a machine waits for its worker and another worker says hello meanwhile', async (t) => {
  const s = await started(t), [lost] = s.workers, proving = new StandIn(s.fleet, 'proving'), late = new StandIn(s.fleet, 'late');
  s.workers.push(proving, late);
  await proving.listen();
  await s.bridge.registerWorker({ url: proving.url }).readyPromise;
  await s.bridge.openProvingBubble({ bubbleId: 'proving_closing01', design: { format: 'adf/1' } });
  assert.equal(proving.bubbles.size, 1);
  await lost.unplug();
  while (s.bridge.getBubbleForMachine('rover-0').status === 'active') await sleep(5);
  // Closing waits for the proving session's worker, which answers only once the late one has said hello.
  let answer;
  proving.queue = new Promise((resolve) => { answer = resolve; });
  await late.listen();
  s.bridge.registerWorker({ url: late.url });
  let closed = false;
  const hello = new Promise((resolve) => { s.bridge.events.on('worker_online', (w) => { if (w.worker_id === late.id) resolve(closed); }); });
  const closing = s.bridge.close().then(() => { closed = true; });
  assert.equal(await hello, false, 'the hello came while the server was closing');
  await sleep(20);
  answer();
  await closing;
  assert.equal(late.opens, 0);
  s.sound();
});
