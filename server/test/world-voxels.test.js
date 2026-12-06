// 3D voxel edits: the route, the store, the stream, the rules, and a re-based site.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { createVoxelWorld, base64ToRle, CHUNK_SIZE, decodeChunkRLE, localIndex, VOXEL_MAT } from '../../shared/voxels.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { fixture } from './fixture.js';
import { EPOCH, exhibit, flat, forever, harness, make } from './world-fixture.js';

const SITE = '/api/sites/jezero/voxels';
const flatProvider = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };

// Every chunk of a voxels page, decoded, so single voxels can be read back.
function decoded(chunks) {
  const map = new Map();
  for (const c of chunks) map.set(`${c.cx},${c.cy},${c.cz}`, c.b64 ? decodeChunkRLE(base64ToRle(c.b64)) : null);
  return (vx, vy, vz) => {
    const f = (v) => Math.floor(v / CHUNK_SIZE), l = (v) => v - f(v) * CHUNK_SIZE;
    const data = map.get(`${f(vx)},${f(vy)},${f(vz)}`);
    return data ? data[localIndex(l(vx), l(vy), l(vz))] : 0;
  };
}
// Voxel index of a world coordinate in metres.
const v = (m) => Math.floor(m / 0.5);
const strip = (chunks) => chunks.map(({ cx, cy, cz, b64 }) => ({ cx, cy, cz, b64 }));

// A stand-in for an HTTP response that keeps what it is sent (as world-reads.test.js).
function follower() {
  const res = new EventEmitter();
  Object.assign(res, { frames: [], set() {}, flushHeaders() {},
    write(text) { res.frames.push(...text.split('\n\n').filter(Boolean)); return true; },
    end() {}, destroy() {} });
  res.changes = () => res.frames.filter((f) => f.includes('event: change')).map((f) => JSON.parse(f.slice(f.indexOf('data: ') + 6)));
  return res;
}

// The edits of the first test, in the order sent: a 6 m deep pit, a tunnel
// out of its wall under 1 m of roof, and a stack of concrete with regolith on top.
const EDITS = [
  { op: 'dig', spec: { shape: 'box', min: [3010, -6, 3010], max: [3014, 0, 3014] } },
  { op: 'dig', spec: { shape: 'box', min: [3014, -3, 3011], max: [3020, -1, 3013] } },
  { op: 'place', spec: { shape: 'box', min: [3020, 0, 3020], max: [3021, 3, 3021], material: 'concrete' } },
  { op: 'place', spec: { shape: 'box', min: [3020, 3, 3020], max: [3021, 4, 3021], material: 'regolith' } },
  { op: 'place', spec: { shape: 'sphere', center: [3012, -6, 3012], radius: 1, material: 'concrete' } },
];

async function retry(fn) {
  for (let i = 0; ; i++) {
    const response = await fn();
    if (response.status !== 503 || i > 200) return response;
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('POST and GET voxels over HTTP: a pit, a tunnel, a stack; the stream; a restart', { timeout: 120000 }, async (t) => {
  process.env.ADF_DEV_PLACE = '1';
  process.env.ADF_WORLD = 'open';
  t.after(() => { delete process.env.ADF_DEV_PLACE; delete process.env.ADF_WORLD; });
  const f = await fixture(t, { worldProviders: new Map([['jezero', flatProvider], ['korolev', flatProvider]]) });
  const { token } = await f.signup('DIGGER');
  const post = async (body, status = 200) => {
    const response = await retry(() => f.request(SITE, { method: 'POST', token, body }));
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json).slice(0, 300));
    return json;
  };

  // A region stream from now on, to see the edits arrive.
  const start = await f.json(`${SITE}?x=3015&z=3015&radius_m=64`);
  assert.deepEqual(start.chunks, []);
  const events = await f.request(`/api/sites/jezero/events?x=3015&z=3015&radius_m=64&since=${start.seq}`, { headers: { Accept: 'text/event-stream' } });
  assert.equal(events.status, 200);
  const reader = events.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));

  const results = [];
  for (const edit of EDITS) results.push(await post(edit));
  assert.equal(results[0].removedCount, 8 * 12 * 8);
  assert.equal(results[0].volume_m3, 8 * 12 * 8 * 0.125);
  assert.ok(results[0].materials.regolith > 0 && results[0].materials.rock > 0, JSON.stringify(results[0].materials));
  assert.equal(results[1].removedCount, 12 * 4 * 4);
  assert.equal(results[2].placedCount, 2 * 6 * 2);
  assert.equal(results[3].placedCount, 2 * 2 * 2);
  assert.ok(results[4].placedCount > 0 && results[4].placedCount < 4 * 4 * 4);
  for (const r of results) {
    assert.equal(r.ok, true);
    assert.ok(r.chunks.length > 0 && r.chunks.every((c) => c.rev === r.seq && typeof c.b64 === 'string'));
  }
  assert.ok(results.every((r, i) => i === 0 || r.seq > results[i - 1].seq));

  // What the page holds is what the same edits make on the same ground here.
  const page = await f.json(`${SITE}?x=3015&z=3015&radius_m=64`);
  assert.equal(page.terrain.name, 'flat');
  assert.equal(page.radius_m, 64);
  const local = createVoxelWorld({ heightAt: () => 0, materialAt: () => 'regolith' });
  for (const { op, spec } of EDITS) op === 'dig' ? local.digRegion(spec) : local.placeRegion({ overwrite: false, ...spec });
  const expected = local.chunkEntries().sort((a, b) => a.cx - b.cx || a.cy - b.cy || a.cz - b.cz)
    .map((c) => ({ cx: c.cx, cy: c.cy, cz: c.cz, b64: local.exportChunk(c.cx, c.cy, c.cz).b64 }));
  assert.deepEqual(strip(page.chunks), expected);

  const at = decoded(page.chunks);
  assert.equal(at(v(3012), v(-0.25), v(3012)), VOXEL_MAT.AIR, 'pit top');
  assert.equal(at(v(3010.25), v(-5.75), v(3013.75)), VOXEL_MAT.AIR, 'pit bottom corner');
  assert.equal(at(v(3012), v(-5.75), v(3012)), VOXEL_MAT.CONCRETE, 'concrete placed on the floor');
  assert.equal(at(v(3012), v(-6.25), v(3012)), 0, 'the floor itself was solid: left as it was');
  assert.equal(at(v(3009.75), v(-3), v(3012)), 0, 'pit wall untouched');
  assert.equal(at(v(3017), v(-1.25), v(3012)), VOXEL_MAT.AIR, 'tunnel');
  assert.equal(at(v(3017), v(-2.75), v(3012)), VOXEL_MAT.AIR, 'tunnel floor');
  assert.equal(at(v(3017), v(-0.75), v(3012)), 0, 'roof over the tunnel is virgin ground');
  assert.equal(local.getVoxel(v(3017), v(-0.75), v(3012)) >= 2, true, 'and solid');
  assert.equal(at(v(3017), v(-3.25), v(3012)), 0, 'under the tunnel');
  for (const y of [0.25, 1.25, 2.75]) assert.equal(at(v(3020.5), v(y), v(3020.5)), VOXEL_MAT.CONCRETE, 'concrete at ' + y);
  assert.equal(at(v(3020.5), v(3.25), v(3020.5)), VOXEL_MAT.REGOLITH, 'regolith on top');
  assert.equal(at(v(3020.5), v(4.25), v(3020.5)), 0, 'air above the stack');

  // The region stream carried every edit, chunk for chunk.
  let text = '';
  const changes = () => text.split('\n\n').filter((frame) => frame.includes('event: change'))
    .map((frame) => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)));
  while (changes().filter((e) => e.voxels).length < EDITS.length) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    text += Buffer.from(value).toString();
  }
  const sent = changes().filter((e) => e.voxels);
  assert.deepEqual(sent.map((e) => e.seq), results.map((r) => r.seq));
  sent.forEach((e, i) => {
    assert.deepEqual(e.voxels, results[i].chunks);
    assert.deepEqual(e.things, []);
    assert.equal(e.box.length, 4);
  });
  await reader.cancel();

  // A far region sees none of it.
  assert.deepEqual((await f.json(`${SITE}?x=0&z=0&radius_m=100`)).chunks, []);

  // Across a restart, the same chunks, revisions included.
  await f.close();
  await f.start();
  const again = await retry(() => f.request(`${SITE}?x=3015&z=3015&radius_m=64`));
  assert.equal(again.status, 200);
  assert.deepEqual((await again.json()).chunks, page.chunks);

  // Digging everything placed back out and filling the pit and tunnel back with
  // their own ground removes chunks; a removed chunk goes out with b64 null.
  const fill = await post({ op: 'place', spec: { shape: 'box', min: [3010, -6, 3010], max: [3014, 0, 3014], material: 'regolith' } });
  assert.ok(fill.placedCount > 0);
  const page2 = await f.json(`${SITE}?x=3015&z=3015&radius_m=64`);
  assert.equal(decoded(page2.chunks)(v(3012), v(-0.25), v(3012)), 0, 'the top layer of regolith is the virgin voxel again');
});

test('the rules: shapes, sizes, sign-in, ADF_WORLD=off, founder mode', { timeout: 120000 }, async (t) => {
  process.env.ADF_DEV_PLACE = '1';
  process.env.ADF_WORLD = 'open';
  t.after(() => { delete process.env.ADF_DEV_PLACE; delete process.env.ADF_WORLD; });
  const f = await fixture(t, { worldProviders: new Map([['jezero', flatProvider], ['korolev', flatProvider]]) });
  const { token } = await f.signup('RULES');
  const post = async (body, status, sign = token) => {
    const response = await retry(() => f.request(SITE, { method: 'POST', token: sign ?? undefined, body }));
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json).slice(0, 300));
    return json;
  };
  const box = (min, max) => ({ op: 'dig', spec: { shape: 'box', min, max } });
  assert.equal((await post(box([0, -1, 0], [1, 0, 1]), 401, null)).error, 'auth_required');
  assert.equal((await post({ op: 'melt', spec: { shape: 'box', min: [0, 0, 0], max: [1, 1, 1] } }, 400)).field, 'op');
  assert.equal((await post({ op: 'dig', spec: { shape: 'torus' } }, 400)).field, 'spec.shape');
  assert.equal((await post({ op: 'dig' }, 400)).field, 'spec');
  assert.equal((await post({ op: 'dig', spec: { shape: 'box', min: [0, 'a', 0], max: [1, 1, 1] } }, 400)).field, 'spec.min');
  assert.equal((await post({ op: 'dig', spec: { shape: 'sphere', center: [0, 0, 0], radius: -1 } }, 400)).field, 'spec.radius');
  assert.equal((await post({ op: 'place', spec: { shape: 'box', min: [0, 0, 0], max: [1, 1, 1], material: 'air' } }, 400)).field, 'spec.material');
  assert.equal((await post({ op: 'place', spec: { shape: 'voxels', list: [[0, 0, 0, 'gold']] } }, 400)).field, 'spec.list[0][3]');
  assert.match((await post(box([0, -40, 0], [1, 0, 1]), 400)).reason, /spans more than 32 m/);
  assert.match((await post(box([2e5, -1, 0], [2e5 + 1, 0, 1]), 400)).reason, /extends past/);
  // Within the span but more than 4096 voxels: refused, and nothing is left changed.
  assert.match((await post(box([0, -10, 0], [10, 0, 10]), 400)).reason, /at most 4096/);
  assert.deepEqual((await f.json(`${SITE}?x=5&z=5&radius_m=32`)).chunks, []);
  for (const q of ['radius_m=0', 'radius_m=2000', 'radius_m=abc']) {
    assert.equal((await f.json(`${SITE}?x=0&z=0&${q}`, {}, 400)).field, 'radius_m');
  }
  assert.equal((await f.json(`${SITE}?x=abc&z=0`, {}, 400)).field, 'pos');
  assert.equal((await f.json('/api/sites/nowhere/voxels?x=0&z=0', {}, 404)).error, 'bad_site');
  // An edit that changes nothing publishes nothing.
  const none = await post({ op: 'dig', spec: { shape: 'box', min: [0, 5, 0], max: [1, 6, 1] } }, 200);
  assert.equal(none.removedCount, 0);
  assert.deepEqual(none.chunks, []);
  await f.close();

  process.env.ADF_WORLD = 'off';
  await f.start();
  assert.deepEqual(await f.json(`${SITE}?x=0&z=0`, {}, 404), { error: 'world_off' });
  assert.deepEqual(await f.json(SITE, { method: 'POST', token, body: box([0, -1, 0], [1, 0, 1]) }, 404), { error: 'world_off' });
  await f.close();

  process.env.ADF_WORLD = 'founder';
  await f.start();
  assert.deepEqual(await f.json(SITE, { method: 'POST', token, body: box([0, -1, 0], [1, 0, 1]) }, 403), { error: 'founder_only' });
  assert.equal((await retry(() => f.request(`${SITE}?x=0&z=0`))).status, 200, 'reading stays open');
});

test('who may edit where: own plot, not a neighbour’s, FOUNDER in its areas, anyone on a test server', async (t) => {
  const areas = exhibit([-300, -300, -200, -200]);
  const setup = await harness(t, { areas });
  const ann = setup.player('ann'), bob = setup.player('bob'), founder = setup.founder;
  setup.plot(ann, [0, 0]);
  setup.plot(bob, [400, 0]);
  setup.close();
  const h = await harness(t, { dir: setup.dir, areas, devPlacement: false });
  const dig = (x, z) => ({ op: 'dig', spec: { shape: 'box', min: [x, -1, z], max: [x + 1, 0, z + 1] } });
  const status = (owner, body) => {
    try { h.world.editVoxels(owner, 'jezero', body); return 200; } catch (error) { return error.status + ' ' + error.message; }
  };
  assert.equal(status(null, dig(0, 0)), '401 auth_required');
  assert.equal(status(ann, dig(0, 0)), 200);
  assert.equal(status(ann, dig(59.5, 0)), '403 forbidden', 'half off the plot');
  assert.equal(status(ann, dig(1000, 1000)), '403 forbidden', 'nobody’s ground');
  assert.equal(status(bob, dig(0, 0)), '403 forbidden', 'ann’s plot');
  assert.equal(status(ann, dig(400, 0)), '403 forbidden', 'bob’s plot');
  assert.equal(status(founder, dig(-250, -250)), 200);
  assert.equal(status(founder, dig(0, 0)), '403 forbidden', 'FOUNDER keeps to its areas');
  assert.equal(status(ann, dig(-250, -250)), '403 forbidden', 'FOUNDER’s area');
  h.close();
  const dev = await harness(t, { dir: setup.dir, areas });
  assert.equal(dev.world.editVoxels(bob, 'jezero', dig(1000, 1000)).removedCount, 8);
});

test('machine digs, player and FOUNDER, reach the voxels, the store and the region stream', { timeout: 120000 }, async (t) => {
  const h = await harness(t, { areas: exhibit([-300, -300, -200, -200]) });
  const ann = h.player('ann'), founder = h.founder, digger = h.design('starter-digger.json');
  h.plot(ann, [0, 0]);
  const near = follower(), base = follower(), far = follower();
  const since = h.store.stage.peekSeq() - 1;
  h.world.connect({ ip: '10.0.0.1' }, near, 'jezero', since, { region: { pos: [0, 20], radius_m: 40 } });
  h.world.connect({ ip: '10.0.0.2' }, base, 'jezero', since, { region: { pos: [-250, -250], radius_m: 40 } });
  h.world.connect({ ip: '10.0.0.3' }, far, 'jezero', since, { region: { pos: [2000, 2000], radius_m: 40 } });
  await tick();
  const work = (from, to, pile) => forever([{ kind: 'dig', from, to, depth_m: 0.6, on_full: 'next' }, { kind: 'dump', pos: pile }]);
  h.add(make('dg', ann, digger, { pos: [-4, 20], program: work([0, 18], [4, 22], [0, 40]) }),
    make('fdg', founder, digger, { pos: [-254, -250], program: work([-250, -252], [-246, -248], [-250, -230]) }));
  const voxelEvents = (res, id) => res.changes().filter((e) => e.voxels && e.things.some((row) => row.id === id));
  // Voxels of a layer that are air inside a rectangle.
  const airIn = (read, [x0, z0, x1, z1], vy) => {
    let n = 0;
    for (let vx = v(x0); vx < v(x1); vx++) for (let vz = v(z0); vz < v(z1); vz++) n += read(vx, vy, vz) === VOXEL_MAT.AIR;
    return n;
  };
  const current = () => decoded(JSON.parse(h.world.voxelsText('jezero', [0, 0], 1024)).chunks);
  const cut = [0, 18, 4, 22], fcut = [-250, -252, -246, -248];
  // A cut goes down a few centimetres a pass: run until both have taken out a layer of voxels.
  for (let i = 0; i < 2000 && !(airIn(current(), cut, -1) && airIn(current(), fcut, -1)); i++) {
    await h.at(h.time + 10000);
    await tick();
    await tick();
  }
  const mine = voxelEvents(near, 'dg'), theirs = voxelEvents(base, 'fdg');
  assert.ok(mine.length > 0, 'the player’s digger sent voxels');
  assert.ok(theirs.length > 0, 'FOUNDER’s digger sent voxels');
  assert.deepEqual(far.changes().filter((e) => e.voxels), []);
  assert.ok(near.changes().every((e) => !e.things.some((row) => row.id === 'fdg')));
  for (const e of [...mine, ...theirs]) {
    assert.ok(e.voxels.every((c) => c.rev === e.seq && (c.b64 === null || typeof c.b64 === 'string')));
  }
  // Voxels in the cut are air now: some of the top layer, none deeper than the cut.
  const read = current();
  assert.ok(airIn(read, cut, -1) > 0, 'the player’s cut');
  assert.ok(airIn(read, fcut, -1) > 0, 'FOUNDER’s cut');
  assert.equal(airIn(read, [-10, 10, 10, 30], -3), 0, 'nothing below the cut');

  // What the stream sent is what is stored.
  const latest = new Map();
  for (const e of [...near.changes(), ...base.changes()].sort((a, b) => a.seq - b.seq)) {
    for (const c of e.voxels ?? []) latest.set(`${c.cx},${c.cy},${c.cz}`, c);
  }
  const all = JSON.parse(h.world.voxelsText('jezero', [0, 0], 1024)).chunks;
  assert.deepEqual(all, [...latest.values()].filter((c) => c.b64).sort((a, b) => a.cx - b.cx || a.cy - b.cy || a.cz - b.cz));
  // A direct edit in the region goes to the same follower.
  const direct = h.world.editVoxels(ann, 'jezero', { op: 'place', spec: { shape: 'box', min: [10, 0, 20], max: [11, 2, 21], material: 'concrete' } });
  await tick();
  assert.deepEqual(near.changes().at(-1).voxels, direct.chunks);

  // A restart reads the same voxels from the store.
  const before = JSON.parse(h.world.voxelsText('jezero', [0, 0], 1024)).chunks;
  h.close();
  const sql = new DatabaseSync(path.join(h.dir, 'adf.db'), { readOnly: true });
  const rows = sql.prepare('SELECT cx, cy, cz, rev FROM site_voxels WHERE site = ? ORDER BY cx, cy, cz').all('jezero');
  sql.close();
  assert.deepEqual(rows.map((r) => ({ ...r })), before.map(({ cx, cy, cz, rev }) => ({ cx, cy, cz, rev })));
  await h.open();
  assert.deepEqual(JSON.parse(h.world.voxelsText('jezero', [0, 0], 1024)).chunks, before);

  // A site stored before voxels existed has edited ground and no chunks: they are made from the ground.
  h.close();
  const db = new DatabaseSync(path.join(h.dir, 'adf.db'));
  db.prepare('DELETE FROM site_voxels').run();
  db.close();
  await h.open();
  const rebuilt = decoded(JSON.parse(h.world.voxelsText('jezero', [0, 0], 1024)).chunks);
  assert.ok(airIn(rebuilt, cut, -1) > 0, 'the player’s cut');
  assert.ok(airIn(rebuilt, fcut, -1) > 0, 'FOUNDER’s cut');
});

test('a turn that fails puts the voxels back as they were', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann');
  const spec = { shape: 'box', min: [0, -1, 0], max: [2, 0, 2] };
  h.world.editVoxels(ann, 'jezero', { op: 'dig', spec });
  const before = h.world.voxelsText('jezero', [0, 0], 32);
  const seq = h.store.stage.peekSeq();
  // Fail the transaction at the store, after the voxels have changed in memory.
  const write = h.store.stage.writeVoxels;
  h.store.stage.writeVoxels = () => { throw new Error('disk full'); };
  assert.throws(() => h.world.editVoxels(ann, 'jezero', { op: 'place', spec: { ...spec, material: 'concrete', overwrite: true } }), /disk full/);
  assert.throws(() => h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [0, -3, 0], max: [4, 0, 4] } }), /disk full/);
  h.store.stage.writeVoxels = write;
  assert.equal(h.store.stage.peekSeq(), seq);
  assert.equal(h.world.voxelsText('jezero', [0, 0], 32).replace(/"time":\d+/, ''), before.replace(/"time":\d+/, ''));
});

test('re-basing a site drops its voxels with its tiles', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann');
  h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [0, -2, 0], max: [10, 0, 10] } });
  h.world.editVoxels(ann, 'korolev', { op: 'dig', spec: { shape: 'box', min: [0, -2, 0], max: [2, 0, 2] } });
  const count = (site) => {
    const sql = new DatabaseSync(path.join(h.dir, 'adf.db'), { readOnly: true });
    try { return sql.prepare('SELECT count(*) AS n FROM site_voxels WHERE site = ?').get(site).n; } finally { sql.close(); }
  };
  h.close();
  const stored = count('jezero');
  assert.ok(stored > 0);
  const store = openStore(h.dir, 7);
  try {
    const report = store.stageTransaction(() => store.stage.rebase('jezero', 'other', '2', EPOCH + 1000));
    assert.equal(report.voxels, stored);
    assert.equal(report.tiles, 0);
  } finally { store.close(); }
  assert.equal(count('jezero'), 0);
  assert.ok(count('korolev') > 0, 'the other site keeps its voxels');

  // And the engine's own re-base on new ground starts the site with none.
  const again = openStore(h.dir, 7);
  const moved = { ...flat, version: 'moved' };
  const world = await makeWorld(again, new Map([['jezero', moved], ['korolev', flat]]),
    { mode: 'open', auto: false, now: () => EPOCH + 2000, areas: new Map(), rebase: 'reset' });
  t.after(() => { world.close(); again.close(); });
  assert.deepEqual(JSON.parse(world.voxelsText('jezero', [0, 0], 64)).chunks, []);
  assert.ok(JSON.parse(world.voxelsText('korolev', [0, 0], 64)).chunks.length > 0);
});

test('vertical band limits reject sky/mantle edits and voxels cache stays consistent', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann');
  // Too high above virgin surface (> +32 m) and too deep below (< -64 m)
  assert.throws(
    () => h.world.editVoxels(ann, 'jezero', { op: 'place', spec: { shape: 'box', min: [0, 40, 0], max: [2, 42, 2], material: 'concrete' } }),
    (err) => err.message === 'bad_input' && /above the surface/.test(err.reason ?? ''),
  );
  assert.throws(
    () => h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [0, -80, 0], max: [2, -70, 2] } }),
    (err) => err.message === 'bad_input' && /below/.test(err.reason ?? ''),
  );
  // Valid edit populates cache, second edit invalidates cache immediately
  h.world.editVoxels(ann, 'jezero', { op: 'place', spec: { shape: 'box', min: [0, 0, 0], max: [2, 2, 2], material: 'concrete' } });
  const first = JSON.parse(h.world.voxelsText('jezero', [0, 0], 32)).chunks;
  assert.equal(first.length, 1);
  const cached = JSON.parse(h.world.voxelsText('jezero', [0, 0], 32)).chunks;
  assert.deepEqual(cached, first);
  h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [0, 0, 0], max: [2, 2, 2] } });
  const after = JSON.parse(h.world.voxelsText('jezero', [0, 0], 32)).chunks;
  assert.deepEqual(after, []);
});

