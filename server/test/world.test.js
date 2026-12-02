import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { measureRange, missingBrowserRange } from '../../tools/rover/server-range.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import test from 'node:test';
import { createGround } from '../../shared/ground.js';
import { sunAtSite } from '../../shared/marstime.js';
import { driveRates, machineModel } from '../../shared/sim/model.js';
import { rangeHeight, rangeLanes } from '../../shared/sim/range-fixture.js';
import { makeKey } from '../auth.js';
import { makeDesign } from '../input.js';

// These tests drive machines as players do, which only the open mode allows.
process.env.ADF_WORLD = 'open';
import { openStore } from '../storage.js';
import { seedSeason0 } from '../season0.js';
import { makeWorld, newThing } from '../world.js';
import { fixture, root } from './fixture.js';
import { exhibit, forever } from './world-fixture.js';

// A tool reply's JSON: a refusal's data, or the text a reply is sent as.
const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

const EPOCH = 1800000000000;
const provider = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, version: 'test-flat' };
const providers = new Map([['jezero', provider], ['korolev', provider]]);
const fixtureDir = new URL('./fixtures/stageb/', import.meta.url);


async function temp(t) {
  const parent = process.env.DATA_DIR ?? path.join(root, 'data');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'adf-stageb-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function addDesign(store, owner, file) {
  const data = makeDesign(JSON.parse(readFileSync(path.join(root, 'content/season0', file))));
  store.transaction(() => store.putDesign(owner.id, data, true));
  return data;
}

async function harness(t, options = {}) {
  const dir = options.dir ?? await temp(t);
  let time = EPOCH, store, world;
  const close = () => {
    world?.close();
    store?.close();
    store = null;
  };
  const open = async (at = time) => {
    time = at;
    store = openStore(dir, 7);
    world = await makeWorld(store, options.providers ?? providers, {
      auto: false, now: () => time, onTurn: options.onTurn, ...(options.areas && { areas: options.areas }),
      seeds: options.seedsDir && seedSeason0(store, options.seedsDir),
    });
  };
  async function at(to = time) {
    assert.ok(to >= time);
    time = to;
    while (world.runTurn()) await yieldTurn();
  }
  t.after(close);
  await open();
  return {
    dir, open, close, at, setTime(value) { time = value; }, get time() { return time; }, get store() { return store; }, get world() { return world; },
  };
}

const make = (id, owner, design, fields = {}) => newThing({
  id, owner, design_id: design.id, name: id, site: 'jezero',
  pos: [0, 0], battery_Wh: design.stats.perf.battery_Wh, time: EPOCH, ...fields,
});
const actionAt = (kind, pos) => ({ kind, pos });
const near = (a, b, delta = 1e-8) => assert.ok(Math.abs(a - b) <= delta, a + ' ≈ ' + b);

function plot(world, owner, x, z, time) {
  world.landShips({ time, landings: [{
    ship_id: owner.id, site: 'jezero', owner, rect: [x - 60, z - 60, x + 60, z + 60], things: [],
  }] });
}

test('founder site imports a machine once and progress resumes with stable IDs', async (t) => {
  const seedsDir = await temp(t);
  const layout = JSON.parse(readFileSync(new URL('site-jezero.json', fixtureDir)));
  layout.machines[0].program[0].seconds = 1;
  await writeFile(path.join(seedsDir, 'site-jezero.json'), JSON.stringify(layout));
  for (const file of ['battery-bank.json', 'starter-digger.json']) {
    await copyFile(path.join(root, 'content/season0', file), path.join(seedsDir, file));
  }
  const h = await harness(t, { seedsDir });
  const id = 'season0-jezero-machine-digger';
  await h.at();
  const owner = h.store.ensureFounder();
  const before = h.world.get(id, owner);
  assert.equal(before.thing.owner.name, 'FOUNDER');
  assert.equal(before.thing.current.kind, 'wait');
  h.close();
  await h.open();
  await h.at(EPOCH + 5000);
  const after = h.world.get(id);
  assert.equal(after.thing.reason, 'done');
  assert.deepEqual(after.state.pos, [2, 0]);
  assert.equal(h.world.get('season0-jezero-key-bank').thing.kind, 'placement');
  assert.equal(h.world.list(owner).machines.length, 1);
});

test('HTTP and MCP share owner authorization, read state, command and stream', { timeout: 60000 }, async (t) => {
  const f = await fixture(t, { manual: true, worldProviders: providers });
  const directory = path.join(f.dir, 'data');
  await mkdir(directory);
  const store = openStore(directory, 7), key = makeKey();
  const owner = store.createPlayer('Mars pilot', key.keyHash);
  const design = addDesign(store, owner, 'starter-digger.json');
  const setup = await makeWorld(store, providers, { auto: false });
  plot(setup, owner, -8000, -8000, setup.time());
  setup.add([make('pilot-rover', owner, design, { pos: [0, 50] })]);
  setup.close();
  store.close();
  await f.start();
  const bob = await f.signup('Mars guest');
  const base = '/api/machines/pilot-rover';
  for (let attempts = 0; attempts < 100; attempts++) {
    const response = await f.request(base);
    if (response.status !== 503) break;
    await response.text();
    await delay(20);
  }
  const command = (token, body) => ({ method: 'POST', token, body });
  assert.deepEqual(await f.json(base + '/command', command(undefined, actionAt('go_to', [1, 50])), 401), { error: 'auth_required' });
  assert.deepEqual(await f.json(base + '/command', command(bob.token, actionAt('go_to', [1, 50])), 403), { error: 'not_owner' });
  assert.equal((await f.json('/api/machines', { token: key.token })).machines[0].thing.id, 'pilot-rover');
  assert.equal((await f.json('/api/machines', { token: bob.token })).machines.length, 0);
  assert.equal((await f.json(base)).program, undefined);
  assert.equal((await f.json('/api/sites/jezero/scan?x=0&z=50&count=1')).cells[0][1], 'regolith');
  assert.equal((await f.json('/api/sites/jezero/things?x=0&z=50&radius_m=1')).things[0].thing.id, 'pilot-rover');
  const snapshot = await f.json('/api/sites/jezero/snapshot');
  assert.ok(snapshot.things.some(({ id }) => id === 'pilot-rover'));
  const url = new URL(f.url() + '/mcp');
  const client = new Client({ name: 'stageb-tests', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + key.token } },
  }));
  t.after(() => client.close());
  const tool = (name, args = {}) => client.callTool({ name, arguments: args });
  const spectator = new Client({ name: 'spectator-tests', version: '0.0.0' });
  await spectator.connect(new StreamableHTTPClientTransport(url));
  t.after(() => spectator.close());
  const publicMachine = await spectator.callTool({ name: 'machine_get', arguments: { id: 'pilot-rover' } });
  assert.equal(data(publicMachine).thing.id, 'pilot-rover');
  const unauthorized = await spectator.callTool({ name: 'program_stop', arguments: { id: 'pilot-rover' } });
  assert.deepEqual(data(unauthorized), { error: 'auth_required' });
  const invalid = await tool('program_set', { id: 'pilot-rover', steps: [{ kind: 'eval' }] });
  assert.equal(invalid.isError, true);
  assert.equal(data(invalid).error, 'bad_program');
  assert.equal(data(invalid).field, 'steps[0].kind');
  const events = await f.request('/api/sites/jezero/events?x=0&z=50&radius_m=128&since=' + snapshot.seq, { headers: { Accept: 'text/event-stream' } });
  assert.equal(events.status, 200);
  const stream = events.body.getReader();
  t.after(() => stream.cancel().catch(() => {}));
  // Leave the program installed until the DELETE, even if the stream is slow.
  const steps = forever([{ kind: 'wait', seconds: 10 }]);
  const started = await tool('program_set', { id: 'pilot-rover', steps });
  assert.equal(data(started).thing.status, 'waiting');
  // (The founder's base is seeded over the first turns: its 800 things may still be arriving ahead of this change.)
  let text = '';
  while (!/event: change[^]*pilot-rover/.test(text)) {
    const { done, value } = await stream.read();
    assert.equal(done, false);
    text += Buffer.from(value).toString();
  }
  assert.match(text, /pilot-rover/);
  const get = await tool('machine_get', { id: 'pilot-rover' });
  assert.deepEqual(data(get).program, steps);
  await stream.cancel();
  const stopped = await f.json(base + '/program', { method: 'DELETE', token: key.token });
  assert.equal(stopped.thing.reason, 'cancelled');
  assert.equal((await f.json('/api/sites/jezero/changes?since=' + snapshot.seq)).reset, false);
});

test('zero-time loops stop with a short reason and store the program once', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), pup = addDesign(h.store, owner, 'starter-buggy.json');
  const program = [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 },
    steps: [{ kind: 'go_to', pos: [0, 0] }] }];
  h.world.add([make('idle', owner, pup, { program })]);
  const sql = new DatabaseSync(path.join(h.dir, 'adf.db'), { readOnly: true });
  t.after(() => sql.close());
  assert.deepEqual(JSON.parse(sql.prepare('SELECT json FROM thing_programs WHERE id = ?').get('idle').json), program);
  await h.at(EPOCH + 86400000);
  assert.equal(h.world.get('idle').thing.reason, 'idle_loop');
  assert.equal(h.store.stage.events('jezero', 0, 100).length, 2);
});

test('a mover crosses a base of forty placements and a parked machine', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), mule = addDesign(h.store, owner, 'hauler.json');
  const bank = addDesign(h.store, owner, 'battery-bank.json');
  h.world.add([make('mover', owner, mule, { pos: [0, 0] }), make('parked', owner, mule, { pos: [60, 0] }),
    ...Array.from({ length: 40 }, (_, i) => make('base-' + i, owner, bank, {
      kind: 'placement', pos: [22 + (i % 10) * 13, (Math.floor(i / 10) - 1.5) * 11],
    }))]);
  h.world.command(owner, 'mover', actionAt('go_to', [200, 0]));
  await h.at(EPOCH + 250000);
  assert.equal(h.world.get('mover').thing.reason, 'done');
  assert.deepEqual(h.world.get('mover').state.pos, [200, 0]);
});

test('terrain version mismatch refuses to start, with the stored edits preserved', async (t) => {
  const h = await harness(t);
  h.close();
  const store = openStore(h.dir, 7);
  try {
    await assert.rejects(makeWorld(store, new Map([['jezero', { ...provider, version: 'changed' }]]), { now: () => EPOCH }), {
      message: 'terrain_mismatch',
    });
  } finally { store.close(); }
  await h.open();
  assert.deepEqual(JSON.parse(h.world.snapshot('jezero')).terrain, { name: 'custom', version: 'test-flat', bounds: [-100000, -100000, 100000, 100000] });
});

test('a week offline freezes an active drive and shifts the remaining timeline', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), mule = addDesign(h.store, owner, 'hauler.json');
  h.world.add([make('week', owner, mule, { program: [actionAt('go_to', [200, 0])] })]);
  await h.at(EPOCH + 2000);
  const before = h.world.get('week');
  h.close();
  const reopen = h.time + 7 * 86400000;
  await h.open(reopen);
  assert.equal(h.world.get('week').thing.status, 'paused');
  assert.equal(h.world.get('week').thing.reason, 'link_down');
  assert.deepEqual(h.world.get('week').state.pos, before.state.pos);
  await h.at();
  const after = h.world.get('week');
  assert.deepEqual(after.state.pos, before.state.pos);
  assert.deepEqual(after.thing.gap, { from: before.time, to: reopen, reason: 'link_down' });
  await h.at(reopen + 200000);
  assert.deepEqual(h.world.get('week').state.pos, [200, 0]);
});

test('browser comparison: autonomous drive is slower and uses at least as much energy on the same range course', { timeout: 25000 }, async (t) => {
  const missing = await missingBrowserRange();
  if (missing) return t.skip('Browser terrain unavailable (' + missing + ')');
  for (const row of await measureRange()) {
    t.diagnostic(`${row.name} ${row.distance.toFixed(1)} m: ${row.browserS.toFixed(2)} / ${row.serverS.toFixed(2)} s, ${row.browserJm.toFixed(1)} / ${row.serverJm.toFixed(1)} J/m`);
    assert.ok(row.distance >= 20, row.name + ' travelled too little for comparison');
    assert.ok(row.serverS >= row.browserS, row.name + ' travel time');
    assert.ok(row.serverJm >= row.browserJm, row.name + ' drive energy');
  }
});

test('a busy shuttle stays under 2 MB per day and rotates its history over a month', { timeout: 100000 }, async (t) => {
  const h = await harness(t, { providers: new Map([['jezero', { ...provider }]]) });
  const owner = h.store.ensureFounder(), mule = addDesign(h.store, owner, 'hauler.json');
  const reactor = makeDesign({ format: 'adf/0', name: 'Shuttle power', kind: 'structure',
    parts: [{ type: 'reactor', power_w: 40000, pos: [0, 2, 0] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, reactor, true));
  const radius = reactor.stats.perf.reactor_keep_out_radius_m + 6;
  const home = [0, 0], end = [360, 0];
  const program = [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [
    actionAt('go_to', end), actionAt('go_to', home), { kind: 'charge', source: 'reactor' },
  ] }];
  const shuttle = make('shuttle', owner, mule, { program });
  shuttle.state.soil = [0, 0.5];
  h.world.add([make('reactor', owner, reactor, { kind: 'placement', pos: [-radius, 0] }), shuttle]);
  const dbFile = path.join(h.dir, 'adf.db');
  const day = 86400000;
  await h.at(EPOCH + day);
  const dailySeq = h.store.stage.sequence('jezero');
  assert.equal(h.world.get('shuttle').thing.status === 'stopped', false);
  h.close();
  const daily = (await stat(dbFile)).size;
  await h.open();
  await h.at(EPOCH + 30 * day);
  assert.equal(h.world.get('shuttle').thing.status === 'stopped', false);
  assert.ok(h.store.stage.sequence('jezero') > dailySeq * 25, 'the machine remained busy beyond the first day');
  assert.ok(h.store.stage.events('jezero', 0, 100).length <= 70);
  assert.equal(h.world.changes('jezero', dailySeq).reset, true);
  h.close();
  const month = (await stat(dbFile)).size;
  t.diagnostic(`retained SQLite storage per busy machine, day one ${daily} bytes, day thirty ${month} bytes`);
  assert.ok(daily < 2000000);
  assert.ok(month < 2000000 && month <= daily + 24 * 4096);
});

test('founder ID, command equipment and developer placement are enforced', async (t) => {
  const h = await harness(t);
  const founder = h.store.ensureFounder(), alice = h.store.createPlayer('No dish', 'no-dish');
  const rover = addDesign(h.store, alice, 'starter-digger.json'), bank = addDesign(h.store, founder, 'battery-bank.json');
  const raw = JSON.parse(rover.json);
  raw.name = 'Without a dish';
  raw.parts = raw.parts.filter(({ type }) => type !== 'starlink');
  const unlinked = makeDesign(raw);
  h.store.transaction(() => h.store.putDesign(alice.id, unlinked, false));
  h.world.add([make('receiver', alice, rover, { pos: [-8, 0], battery_Wh: 0 }),
    make('unlinked', alice, unlinked, { pos: [-20, 0] }),
    make('bank', { ...alice, name: 'FOUNDER' }, bank, { pos: [0, 0] })]);
  const bob = h.store.createPlayer('Power user', 'power-user');
  plot(h.world, alice, -8000, -8000, h.time);
  plot(h.world, bob, -7800, -8000, h.time);
  h.world.add([make('bob', bob, rover, { pos: [8, 0], battery_Wh: 0 })]);
  // The 'bank' here is a machine, so the charge is refused when it arrives (C6).
  assert.throws(() => h.world.command(bob, 'bob', { kind: 'charge', source: 'bank' }), { message: 'no_charge' });
  assert.throws(() => h.world.command(alice, 'unlinked', actionAt('go_to', [-25, 0])), { message: 'no_link' });
  assert.throws(() => h.world.place(alice, 'jezero', { design_id: rover.id, pos: [50, 10] }), { message: 'not_found' });
  const enabled = await makeWorld(h.store, providers, { devPlacement: true, now: () => EPOCH, auto: false });
  try {
    assert.throws(() => enabled.place(bob, 'jezero', { design_id: rover.id, pos: [50, 10] }), { message: 'not_found' });
    const placed = enabled.place(alice, 'jezero', { design_id: rover.id, pos: [50, 10] });
    assert.equal(placed.thing.owner.id, alice.id);
    assert.deepEqual(placed.state.pos, [50, 10]);
  } finally { enabled.close(); }
});

test('battery banks recharge in closed form and a solar charge waits through night', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), other = h.store.createPlayer('Solar owner', 'solar-owner');
  plot(h.world, other, -8000, -8000, h.time);
  const bank = addDesign(h.store, owner, 'battery-bank.json');
  const solar = addDesign(h.store, other, 'solar-array.json');
  const pup = addDesign(h.store, other, 'starter-buggy.json');
  const reactor = makeDesign({ format: 'adf/0', name: 'Bank supply', kind: 'structure',
    parts: [{ type: 'reactor', power_w: 1000, pos: [0, 1, 0] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, reactor, true));
  h.world.add([make('bank', owner, bank, { kind: 'placement', battery_Wh: 0 }),
    make('generator', owner, reactor, { kind: 'placement', pos: [-20, 0] }),
    make('solar', other, solar, { kind: 'placement', pos: [50, 0] }),
    make('pup', other, pup, { pos: [57, 0], battery_Wh: 0 })]);
  h.setTime(EPOCH + 3600000);
  near(h.world.get('bank').state.battery_Wh, 900);
  let night = h.time;
  while (sunAtSite(provider.lat, provider.lon, night).elevation > -5) night += 1800000;
  await h.at(night);
  h.world.command(other, 'pup', { kind: 'charge', source: 'solar' });
  await h.at(night + 25000);
  assert.equal(h.world.get('pup').thing.reason, 'solar_night');
  assert.equal(h.world.get('pup').state.battery_Wh, 0);
});

test('busy writers return overloaded and reads preserve the commanded state', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), pup = addDesign(h.store, owner, 'starter-buggy.json');
  h.world.add([make('pup', owner, pup)]);
  const backup = new DatabaseSync(path.join(h.dir, 'adf.db'));
  backup.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => h.world.command(owner, 'pup', actionAt('go_to', [10, 0])), { status: 503, message: 'overloaded' });
    assert.equal(h.world.get('pup').thing.status, 'idle');
  } finally {
    backup.exec('ROLLBACK');
    backup.close();
  }
  h.world.command(owner, 'pup', actionAt('go_to', [10, 0]));
  await h.at(EPOCH + 15000);
  assert.deepEqual(h.world.get('pup').state.pos, [10, 0]);
});

test('the world caps a forward clock jump and persists the observed clock anchor', async (t) => {
  const dir = await temp(t), store = openStore(dir, 7);
  let raw = EPOCH;
  const world = await makeWorld(store, providers, { now: () => raw });
  raw += 3600000;
  assert.equal(world.time(), EPOCH + 5000);
  raw += 1000;
  assert.equal(world.time(), EPOCH + 6250);
  world.close();
  const reopened = await makeWorld(store, providers, { now: () => raw });
  try {
    assert.equal(reopened.time(), EPOCH + 6250);
    for (let i = 0; i < 15000; i++) { raw += 1000; reopened.time(); }
    assert.equal(reopened.time(), raw);
  }
  finally { reopened.close(); store.close(); }
});

test('crossing movers pass through while parked footprints remain protected', async (t) => {
  const h = await harness(t);
  const a = h.store.ensureFounder(), b = h.store.createPlayer('Crossing pilot', 'crossing-pilot');
  const sprout = addDesign(h.store, a, 'starter-digger.json');
  plot(h.world, b, 20, 200, h.time);
  h.world.add([make('eastbound', a, sprout, { pos: [-10, 0], program: [actionAt('go_to', [10, 0])] }),
    make('northbound', b, sprout, { pos: [0, 10], program: [actionAt('go_to', [0, -10])] }),
    make('parked', a, sprout, { pos: [20, 200], battery_Wh: 0 }),
    make('digger', b, sprout, { pos: [12, 200] })]);
  await h.at(EPOCH + 25000);
  assert.deepEqual(h.world.get('eastbound').state.pos, [10, 0]);
  assert.deepEqual(h.world.get('northbound').state.pos, [0, -10]);
  const before = h.world.scan('jezero', [20, 200], 11, 1).cells;
  h.world.command(b, 'digger', { kind: 'dig', from: [16, 198], to: [17, 202], depth_m: 1.2 });
  await h.at(EPOCH + 60000);
  const after = h.world.scan('jezero', [20, 200], 11, 1).cells;
  assert.equal(after[60][0], before[60][0]);
  assert.deepEqual(h.world.get('parked').state.pos, [20, 200]);
});

test('legacy Stage B active programs and uncheckpointed bites migrate additively', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), rover = addDesign(h.store, owner, 'starter-digger.json');
  h.close();
  const sql = new DatabaseSync(path.join(h.dir, 'adf.db'));
  try {
    const old = make('legacy-rover', owner, rover, { pos: [20, 0], program: [actionAt('go_to', [25, 0])] });
    const shot = { ...old.state, pos: [22, 0], battery_Wh: old.state.battery_Wh - 0.5 };
    old.current = { kind: 'drive', t0: EPOCH, t1: EPOCH + 500, start: old.state, end: shot };
    old.next = null;
    old.due = old.current.t1;
    sql.prepare('INSERT INTO things VALUES (?, ?, ?, ?, ?, ?)').run(old.id, old.site, owner.id, rover.id, old.due, JSON.stringify(old));
    sql.prepare('INSERT INTO site_events (site, time, public_json, internal_json) VALUES (?, ?, ?, ?)')
      .run('jezero', EPOCH, '{"things":[]}', '{}');
    sql.prepare('INSERT INTO site_bites VALUES (?, 1, ?)').run('jezero', JSON.stringify({
      kind: 'dig', x: 0, z: 0, radius: 0.4, depth: 0.1, time: EPOCH, thing_id: old.id,
    }));
  } finally { sql.close(); }
  await h.open();
  await h.at(EPOCH + 550);
  assert.ok(h.world.scan('jezero', [0, 0], 1).cells[0][0] < 0);
  assert.deepEqual(h.world.get('legacy-rover', owner).program, [actionAt('go_to', [25, 0])]);
  h.close();
  await h.open();
  await h.at(EPOCH + 5000);
  assert.deepEqual(h.world.get('legacy-rover').state.pos, [25, 0]);
  assert.equal(h.world.get('legacy-rover').thing.reason, 'done');
});

test('a long lightweight rod does not protect the ground under its span', async (t) => {
  const h = await harness(t, { areas: exhibit([80, -40, 140, 40]) });
  const founder = h.store.ensureFounder(), griefer = h.store.createPlayer('Rod builder', 'rod-builder');
  const sprout = addDesign(h.store, founder, 'starter-digger.json');
  const boom = makeDesign({ format: 'adf/0', name: 'Rod rover', kind: 'vehicle', parts: [
    { type: 'box', size: [1, 0.2, 0.8], pos: [0, 0.5, 0], material: 'aluminum', shell: 0.002 },
    { type: 'wheel', radius: 0.3, width: 0.2, motor_w: 500, pos: [0.4, 0.3, 0.5], mirror: 'z' },
    { type: 'wheel', radius: 0.3, width: 0.2, motor_w: 500, pos: [-0.4, 0.3, 0.5], mirror: 'z' },
    { type: 'battery', chem: 'lfp', size: [0.3, 0.1, 0.3], pos: [0, 0.7, 0] },
    { type: 'box', size: [300, 0.01, 0.01], pos: [0, 0.61, 0], material: 'aluminum' },
  ] });
  h.store.transaction(() => h.store.putDesign(griefer.id, boom, true));
  h.world.add([make('boom', griefer, boom), make('quarry', founder, sprout, { pos: [100, 0],
    program: [{ kind: 'dig', from: [101.5, 0], to: [101.5, 0], depth_m: 0.03 }] })]);
  await h.at(EPOCH + 20000);
  assert.ok(h.world.get('quarry').state.load_m3 > 0);
  assert.deepEqual(h.world.get('boom').state.pos, [0, 0]);
});

test('a bad persisted program is quarantined while a healthy machine continues', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), mule = addDesign(h.store, owner, 'hauler.json');
  h.world.add([make('bad', owner, mule, { program: [{ kind: 'wait', seconds: 10 }] }),
    make('healthy', owner, mule, { pos: [0, 20], program: [actionAt('go_to', [20, 20])] })]);
  await h.at(EPOCH + 500);
  h.close();
  const db = new DatabaseSync(path.join(h.dir, 'adf.db'));
  db.prepare('UPDATE thing_programs SET json = ? WHERE id = ?').run('[{"kind":"move"}]', 'bad');
  db.close();
  await h.open(EPOCH + 1000);
  await h.at(EPOCH + 30000);
  assert.equal(h.world.get('bad', owner).program, null);
  assert.equal(h.world.get('bad').thing.reason, 'internal_error');
  assert.equal(h.world.get('healthy').thing.reason, 'done');
});

test('a long outage freezes bank generation and shifts its waiting receivers together', async (t) => {
  const h = await harness(t);
  const owner = h.store.ensureFounder(), bank = addDesign(h.store, owner, 'battery-bank.json');
  const mule = addDesign(h.store, owner, 'hauler.json');
  const reactor = makeDesign({ format: 'adf/0', name: 'Pause supply', kind: 'structure',
    parts: [{ type: 'reactor', power_w: 1000, pos: [0, 1, 0] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, reactor, true));
  h.world.add([make('bank', owner, bank, { kind: 'placement', battery_Wh: 100 }),
    make('supply', owner, reactor, { kind: 'placement', pos: [-40, 0] }),
    make('receiver', owner, mule, { pos: [5, 0], battery_Wh: 1, program: [{ kind: 'charge', source: 'bank' }] })]);
  await h.at(EPOCH + 4000);
  const before = h.world.get('bank').state.battery_Wh;
  const wait = h.world.get('receiver').thing.waiting;
  h.close();
  await h.open(EPOCH + 94000);
  near(h.world.get('bank').state.battery_Wh, before);
  await h.at();
  near(h.world.get('bank').state.battery_Wh, before);
  const resumed = h.world.get('receiver').thing.waiting;
  assert.equal(resumed.until - wait.until, 90000);
  assert.equal(resumed.since - wait.since, 90000);
});
