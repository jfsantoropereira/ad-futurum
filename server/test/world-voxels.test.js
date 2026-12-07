// 3D voxel edits: the route, the store, the stream, the rules, and a re-based site.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { createGround } from '../../shared/ground.js';
import { createVoxelWorld, base64ToRle, CHUNK_SIZE, decodeChunkRLE, encodeChunkRLE, localIndex, quantizeSdf, VOXEL_MAT } from '../../shared/voxels.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { fixture } from './fixture.js';
import { EPOCH, exhibit, flat, forever, harness, make } from './world-fixture.js';

const SITE = '/api/sites/jezero/voxels';
const flatProvider = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
// Rock stands as cut: no slumping, so a pit and a tunnel keep their shapes.
const rockProvider = { ...flatProvider, materialAt: () => 'rock', name: 'flat-rock' };

// Every chunk of a voxels page, decoded, so single samples can be read back: AIR where the
// signed distance says air, else the material byte (0: the virgin material), 0 outside any chunk.
function decoded(chunks) {
  const map = new Map();
  for (const c of chunks) map.set(`${c.cx},${c.cy},${c.cz}`, c.b64 ? decodeChunkRLE(base64ToRle(c.b64)) : null);
  return (vx, vy, vz) => {
    const f = (v) => Math.floor(v / CHUNK_SIZE), l = (v) => v - f(v) * CHUNK_SIZE;
    const chunk = map.get(`${f(vx)},${f(vy)},${f(vz)}`);
    if (!chunk) return 0;
    const i = localIndex(l(vx), l(vy), l(vz));
    return chunk.sdf[i] >= 0 ? VOXEL_MAT.AIR : chunk.data[i];
  };
}
// Sample index (0.25 m lattice node) of a world coordinate in metres.
const v = (m) => Math.round(m / 0.25);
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
  const f = await fixture(t, { worldProviders: new Map([['jezero', rockProvider], ['korolev', rockProvider]]) });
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
  // A dig turns every 0.25 m node inside or on its shape to air (the top layer, y = 0, was
  // already the surface); a placement fills the nodes strictly inside, and the nodes of a face
  // that lies on solid ground so the two join (the stack's bottom on y = 0: 5 x 5 nodes; the
  // regolith's bottom on the concrete's top: the 3 x 3 nodes over solid concrete).
  assert.equal(results[0].removedCount, 17 * 24 * 17);
  assert.ok(Math.abs(results[0].volume_m3 - 4 * 6 * 4) < 4 * 6 * 4 * 0.1, String(results[0].volume_m3));
  assert.ok(results[0].materials.rock > 0, JSON.stringify(results[0].materials));
  assert.ok(results[1].removedCount > 0 && results[1].removedCount <= 25 * 9 * 9, String(results[1].removedCount));
  assert.equal(results[2].placedCount, 3 * 11 * 3 + 5 * 5);
  assert.equal(results[3].placedCount, 3 * 3 * 3 + 3 * 3);
  assert.ok(results[4].placedCount > 0 && results[4].placedCount < 9 * 9 * 9);
  for (const r of results) {
    assert.equal(r.ok, true);
    assert.ok(r.chunks.length > 0 && r.chunks.every((c) => c.rev === r.seq && typeof c.b64 === 'string'));
  }
  assert.ok(results.every((r, i) => i === 0 || r.seq > results[i - 1].seq));

  // What the page holds is what the same edits make on the same ground here.
  const page = await f.json(`${SITE}?x=3015&z=3015&radius_m=64`);
  assert.equal(page.terrain.name, 'flat-rock');
  assert.equal(page.radius_m, 64);
  const local = createVoxelWorld({ heightAt: () => 0, materialAt: () => 'rock' });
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
  assert.equal(at(v(3020.5), v(4.25), v(3020.5)), VOXEL_MAT.AIR, 'air above the stack');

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

  // Filling the pit back with its own ground leaves the virgin material byte there again.
  const fill = await post({ op: 'place', spec: { shape: 'box', min: [3010, -6, 3010], max: [3014, 0, 3014], material: 'rock' } });
  assert.ok(fill.placedCount > 0);
  const page2 = await f.json(`${SITE}?x=3015&z=3015&radius_m=64`);
  assert.equal(decoded(page2.chunks)(v(3012), v(-0.25), v(3012)), 0, 'the top layer of rock is the virgin sample again');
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
  // Within the span but more than 32768 samples (512 m3): refused, and nothing is left changed.
  assert.match((await post(box([0, -10, 0], [10, 0, 10]), 400)).reason, /at most 32768/);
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
  assert.equal(dev.world.editVoxels(bob, 'jezero', dig(1000, 1000)).removedCount, 5 * 4 * 5);
});

test('a dig’s slump stays on ground the digger may work, and the answer says how much ran', async (t) => {
  const setup = await harness(t);
  const ann = setup.player('ann');
  setup.plot(ann, [0, 0]);
  setup.close();
  const h = await harness(t, { dir: setup.dir, devPlacement: false });
  // A 4 m deep pit in loose regolith against the plot's east edge (x = 60): the soil would
  // run in from both sides, but east of the edge is nobody's ground.
  const dug = h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [55, -4, 0], max: [60, 0, 5] } });
  assert.ok(dug.slumped_m3 > 0, `slumped ${dug.slumped_m3}`);
  const page = JSON.parse(h.world.voxelsText('jezero', [58, 2], 32)).chunks;
  const chunks = new Map(page.map((c) => [`${c.cx},${c.cy},${c.cz}`, decodeChunkRLE(base64ToRle(c.b64))]));
  const q = (vx, vy, vz) => {
    const f = (v) => Math.floor(v / CHUNK_SIZE), l = (v) => v - f(v) * CHUNK_SIZE;
    const chunk = chunks.get(`${f(vx)},${f(vy)},${f(vz)}`);
    return chunk ? chunk.sdf[localIndex(l(vx), l(vy), l(vz))] : quantizeSdf(vy * 0.25);
  };
  // Past the brush's own 0.5 m band, everything east of the edge is the virgin ground.
  let changed = 0;
  for (let vx = 243; vx <= 260; vx++) for (let vz = -8; vz <= 28; vz++) for (let vy = -24; vy <= 4; vy++) {
    if (q(vx, vy, vz) !== quantizeSdf(vy * 0.25)) changed++;
  }
  assert.equal(changed, 0, 'samples changed on ground ann may not work');
  // West of the cut, on ann's own ground, the soil did run.
  let ran = 0;
  for (let vx = 200; vx < 219; vx++) for (let vz = 0; vz <= 20; vz++) for (let vy = -24; vy <= 4; vy++) {
    if (q(vx, vy, vz) !== quantizeSdf(vy * 0.25)) ran++;
  }
  assert.ok(ran > 0, 'the slump on ann’s side');
  // A rock cut does not slump: 0, not missing.
  const rock = await harness(t, { provider: { ...flat, materialAt: () => 'rock', version: 'rock' } });
  const cut = rock.world.editVoxels(rock.player('bo'), 'jezero', { op: 'dig', spec: { shape: 'box', min: [0, -2, 0], max: [2, 0, 2] } });
  assert.equal(cut.slumped_m3, 0);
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
  // The block's 0.5 m band of changed distance reaches over x = 0 and z = 0: four 4 m columns.
  assert.equal(first.length, 4);
  const cached = JSON.parse(h.world.voxelsText('jezero', [0, 0], 32)).chunks;
  assert.deepEqual(cached, first);
  // Digging the block out again: a signed distance field does not undo exactly (the cut leaves
  // its own distances), so chunks stay; what is read is what the dig sent, not the cached block.
  const dug = h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [0, 0, 0], max: [2, 2, 2] } });
  const after = JSON.parse(h.world.voxelsText('jezero', [0, 0], 32)).chunks;
  assert.notDeepEqual(after, first);
  for (const c of dug.chunks) assert.deepEqual(after.find((k) => k.cx === c.cx && k.cy === c.cy && k.cz === c.cz) ?? { ...c, b64: null }, c);
});


test('rows stored as 8 m v1 chunks are stored again as 4 m v2 chunks on a start, once, and corrupt rows go', async (t) => {
  const h = await harness(t);
  h.close();
  // Two legacy 8 m chunks (0.5 m voxels, version byte 1), side by side under the flat datum, each
  // with a 2 m deep pit in its top layers. The first pit crosses x = 4, so its 4 m split writes
  // the key (1, -1, 0) the second legacy row is stored under: every legacy row must be read first.
  const legacy = (x0, x1) => {
    const data = new Uint8Array(4096);
    for (let ly = 12; ly < 16; ly++) for (let lz = 2; lz < 6; lz++) for (let lx = x0; lx < x1; lx++) data[localIndex(lx, ly, lz)] = VOXEL_MAT.AIR;
    return encodeChunkRLE(data);
  };
  const first = legacy(6, 10), second = legacy(2, 6);
  assert.equal(first[0], 1);
  const file = path.join(h.dir, 'adf.db');
  const sql = new DatabaseSync(file);
  const insert = sql.prepare('INSERT INTO site_voxels VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('jezero', 0, -1, 0, 5, first);
  insert.run('jezero', 1, -1, 0, 6, second);
  insert.run('jezero', 40, -1, 40, 7, new Uint8Array([9, 1, 2, 3]));
  sql.close();
  const rows = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare("SELECT cx, cy, cz, rev, hex(data) AS hex FROM site_voxels WHERE site = 'jezero' ORDER BY cx, cy, cz").all().map((r) => ({ ...r })); }
    finally { db.close(); }
  };

  const warn = console.warn;
  console.warn = () => {};
  try { await h.open(); } finally { console.warn = warn; }
  const migrated = rows();
  assert.ok(migrated.length >= 2, JSON.stringify(migrated.map(({ hex, ...r }) => r)));
  assert.ok(migrated.every((r) => r.hex.startsWith('02')), 'every row is v2');
  assert.ok(!migrated.some((r) => r.cx === 40), 'the corrupt row is gone');
  // 4 m chunks of the two pits (x 3-5 and 9-11 m, z 1-3 m, y -2-0 m), revisions kept.
  assert.ok(migrated.some((r) => r.cx === 0 && r.cy === -1 && r.cz === 0 && r.rev === 5));
  assert.ok(migrated.some((r) => r.cx === 1 && r.cy === -1 && r.cz === 0 && r.rev === 5));
  assert.ok(migrated.some((r) => r.cx === 2 && r.cy === -1 && r.cz === 0 && r.rev === 6));
  assert.ok(migrated.every((r) => r.cx >= 0 && r.cx <= 3 && r.cz >= 0 && r.cz <= 1 && r.cy >= -2 && r.cy <= 0));
  // The world reads the pits where they were.
  const patch = h.world.v3.getTerrainPatch('jezero', 7, 2, 8);
  assert.equal(patch.grid, 65);
  const at = (x, z) => patch.heights[Math.round((z - (2 - 8)) / 0.25) * 65 + Math.round((x - (7 - 8)) / 0.25)];
  assert.ok(Math.abs(at(4, 2) + 2) < 0.35, `first pit ${at(4, 2)}`);
  assert.ok(Math.abs(at(10, 2) + 2) < 0.35, `second pit ${at(10, 2)}`);
  assert.ok(Math.abs(at(7, 2)) < 0.05, `between ${at(7, 2)}`);
  assert.ok(Math.abs(at(4, 6)) < 0.05, `beside ${at(4, 6)}`);
  const page = JSON.parse(h.world.voxelsText('jezero', [7, 2], 32)).chunks;
  assert.deepEqual(page.map(({ cx, cy, cz, rev }) => ({ cx, cy, cz, rev })), migrated.map(({ cx, cy, cz, rev }) => ({ cx, cy, cz, rev })));
  for (const c of page) assert.equal(base64ToRle(c.b64)[0], 2);

  // A second start changes nothing.
  h.close();
  await h.open();
  assert.deepEqual(rows(), migrated);
  assert.deepEqual(JSON.parse(h.world.voxelsText('jezero', [7, 2], 32)).chunks, page);
});

test('getTerrainPatch: 0.25 m heights, the stones of the site and the meshes of a dug pit', async (t) => {
  // A flat site with a few stones of every size the scatter makes, from the provider's own `stones`.
  const stones = {
    scatter(T, tx, tz) {
      if (tx !== 0 || tz !== 0) return [];
      const r = [0.12, 1, 4][T];
      return [{ x: 2 + 3 * T, z: 6, y: 0, rad: r, sx: r, sy: r * 0.8, sz: r, rot: 0.5, tilt: 0.1, kind: T === 2 ? 2 : T, col: 1, sink: 0.3, id: 0 },
        { x: 1, z: 1, y: 0, rad: 0.05, sx: 0.05, sy: 0.04, sz: 0.05, rot: 0, tilt: 0, kind: 0, col: 0, sink: 0.3, id: 1 }];
    },
  };
  // Rock, so the pit keeps its floor (regolith would slump into it).
  const h = await harness(t, { provider: { ...flat, materialAt: () => 'rock', version: 'rock-stones', stones } });
  const ann = h.player('ann');
  const patch0 = h.world.v3.getTerrainPatch('jezero', 4, 4);
  assert.equal(patch0.grid, 129);
  assert.equal(patch0.step_m, 0.25);
  assert.equal(patch0.heights.length, 129 * 129);
  assert.deepEqual(patch0.rocks.map((r) => r.pos[0]), [5, 2, 8], 'every size; none under 0.10 m; nearest first');
  assert.deepEqual(patch0.voxel_boxes, []);
  assert.deepEqual(patch0.sdf_meshes, []);
  h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [1, -2, 1], max: [3, 0, 3] } });
  const patch = h.world.v3.getTerrainPatch('jezero', 4, 4);
  assert.ok(patch.sdf_meshes.length > 0);
  assert.ok(patch.sdf_masked_columns.some(([cx, cz]) => cx === 0 && cz === 0));
  assert.ok(patch.edited_chunks.every((c) => c.max[0] - c.min[0] === 4));
  const centre = (x, z) => patch.heights[Math.round((z + 12) / 0.25) * 129 + Math.round((x + 12) / 0.25)];
  assert.ok(Math.abs(centre(2, 2) + 2) < 0.15, `pit floor ${centre(2, 2)}`);
  // The old 1 m grid still works for callers that ask for it.
  assert.equal(h.world.v3.getTerrainPatch('jezero', 11, 10, 2, 5).grid, 5);
});

test('migrated 8 m rows are laid on the ground the bites made, at 0.25 m, and the migration is quick', { timeout: 120000 }, async (t) => {
  const h = await harness(t, { areas: exhibit([-300, -300, -200, -200]) });
  const ann = h.player('ann'), digger = h.design('starter-digger.json');
  h.plot(ann, [0, 0]);
  h.add(make('dg', ann, digger, { pos: [-4, 20], program: forever([{ kind: 'dig', from: [0, 18], to: [4, 22], depth_m: 0.6, on_full: 'next' }, { kind: 'dump', pos: [0, 40] }]) }));
  const patch = () => h.world.v3.getTerrainPatch('jezero', 2, 28, 16);
  const flatPatch = (p) => p.heights.every((y) => Math.abs(y) < 0.02);
  for (let i = 0; i < 2000 && flatPatch(patch()); i++) await h.at(h.time + 10000);
  for (let i = 0; i < 30; i++) await h.at(h.time + 10000);
  const truth = patch();
  assert.ok(!flatPatch(truth), 'the digger has moved the ground');
  h.close();

  // The same ground as 0.5 m legacy voxels, the way v1 stored it: every voxel whose centre is
  // above the ground (as read at 0.25 m) is air, so surfaces sit on 0.5 m steps.
  const file = path.join(h.dir, 'adf.db');
  const sql = new DatabaseSync(file);
  sql.prepare("DELETE FROM site_voxels WHERE site = 'jezero'").run();
  const insert = sql.prepare('INSERT INTO site_voxels VALUES (?, ?, ?, ?, ?, ?)');
  const ground = (x, z) => truth.heights[Math.round((z - 12) / 0.25) * truth.grid + Math.round((x + 14) / 0.25)];
  let rows = 0;
  for (let cx = -2; cx <= 1; cx++) for (let cz = 1; cz <= 5; cz++) for (let cy = -1; cy <= 0; cy++) {
    const data = new Uint8Array(4096);
    let any = false;
    for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) {
      const x = cx * 8 + lx * 0.5 + 0.25, z = cz * 8 + lz * 0.5 + 0.25;
      if (x < -14 || x > 18 || z < 12 || z > 44) continue;
      const g = ground(x, z);
      for (let ly = 0; ly < 16; ly++) {
        const yc = cy * 8 + ly * 0.5 + 0.25;
        if (yc > g && yc < 0) { data[localIndex(lx, ly, lz)] = VOXEL_MAT.AIR; any = true; }
        if (yc < g && yc > 0) { data[localIndex(lx, ly, lz)] = VOXEL_MAT.LOOSE; any = true; }
      }
    }
    if (any) { insert.run('jezero', cx, cy, cz, 3, encodeChunkRLE(data)); rows++; }
  }
  sql.close();
  assert.ok(rows > 0);

  const warn = console.warn;
  console.warn = () => {};
  const t0 = performance.now();
  try { await h.open(); } finally { console.warn = warn; }
  const ms = performance.now() - t0;
  console.log(`# migration: ${rows} legacy rows in ${ms.toFixed(0)} ms (whole start), ${(rows / (ms / 1000)).toFixed(0)} rows/s`);
  const after = patch();
  let worst = 0;
  let where = null, off = 0;
  for (let i = 0; i < after.heights.length; i++) {
    const e = Math.abs(after.heights[i] - truth.heights[i]);
    if (e > 0.05) off++;
    if (e > worst) { worst = e; where = [-14 + (i % after.grid) * 0.25, 12 + Math.floor(i / after.grid) * 0.25, truth.heights[i], after.heights[i]]; }
  }
  assert.ok(worst < 0.06, `migrated surface off the ground by up to ${worst.toFixed(3)} m at ${JSON.stringify(where)}; ${off} nodes over 5 cm`);
  const db = new DatabaseSync(file, { readOnly: true });
  let storedRows;
  try { storedRows = db.prepare("SELECT cx, cy, cz, rev, data FROM site_voxels WHERE site = 'jezero'").all().map((r) => ({ ...r })); }
  finally { db.close(); }
  assert.ok(storedRows.length > 0);
  assert.ok(storedRows.every((r) => new Uint8Array(r.data)[0] === 2));

  // Every migrated or re-synced chunk rev must stay <= the site's sequence so later deltas are never dropped.
  const siteSeq = h.store.stage.sequence('jezero');
  assert.ok(siteSeq > 0, `site sequence: ${siteSeq}`);
  let maxStoredRev = 0;
  for (const r of storedRows) {
    assert.ok(r.rev <= siteSeq, `stored rev ${r.rev} at (${r.cx},${r.cy},${r.cz}) exceeds site sequence ${siteSeq}`);
    if (r.rev > maxStoredRev) maxStoredRev = r.rev;
  }
  const cachedPage = JSON.parse(h.world.voxelsText('jezero', [2, 28], 64)).chunks;
  assert.ok(cachedPage.length > 0 && cachedPage.every((c) => c.rev <= siteSeq), 'voxelCache revs stay <= site sequence');

  // A subsequent dig produces deltas with rev strictly higher than every stored migrated rev.
  const laterDig = h.world.editVoxels(ann, 'jezero', { op: 'dig', spec: { shape: 'box', min: [0, -1, 18], max: [2, 0, 20] } });
  assert.ok(laterDig.chunks.length > 0);
  assert.ok(laterDig.chunks.every((c) => c.rev === laterDig.seq && c.rev > maxStoredRev),
    `later dig delta revs ${JSON.stringify(laterDig.chunks.map((c) => c.rev))} must exceed max stored rev ${maxStoredRev}`);
});

test('after a restart on v2 chunks, digging a pre-restart spoil pile and refilling a pit keep voxels matched to ground', { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann');
  const digger = h.design('starter-digger.json', (raw) => {
    for (const p of raw.parts) {
      if (p.type === 'battery') p.size = [0.8, 0.3, 0.8];
      if (p.type === 'scoop') { p.width = 1.2; p.depth = 0.15; }
    }
  });
  const hauler = h.design('starter-digger.json', (raw) => {
    for (const p of raw.parts) {
      if (p.type === 'battery') p.size = [0.9, 0.35, 0.8];
      if (p.type === 'hopper') { p.size = [1.4, 1.0, 1.2]; p.pos = [-0.45, 1.32, 0]; }
      if (p.type === 'wheel') p.motor_w = 4000;
    }
  });
  h.plot(ann, [0, 0]);
  const cap = hauler.stats.perf.hopper_m3 * 0.95;
  const loaded = (id, pos, volume, program) => {
    const thing = make(id, ann, hauler, { pos, program });
    thing.state.soil = [0, Math.min(volume, cap)];
    return thing;
  };
  const readGround = () => {
    const g = createGround(() => 0);
    for (const tile of h.store.stage.tiles('jezero')) g.replace(tile);
    for (const { bites, ...legacy } of h.store.stage.bites('jezero')) {
      for (const bite of bites ?? [{ ...legacy, legacy: true }]) g.apply(bite);
    }
    return g;
  };
  const maxPointIn = (g, x0, z0, x1, z1) => {
    let hi = -Infinity, px = x0, pz = z0;
    for (let x = x0; x <= x1; x += 0.25) for (let z = z0; z <= z1; z += 0.25) {
      const h = g.heightAt(x, z);
      if (h > hi) { hi = h; px = x; pz = z; }
    }
    return { height: hi, x: px, z: pz };
  };
  const minPointIn = (g, x0, z0, x1, z1) => {
    let lo = Infinity, px = x0, pz = z0;
    for (let x = x0; x <= x1; x += 0.25) for (let z = z0; z <= z1; z += 0.25) {
      const h = g.heightAt(x, z);
      if (h < lo) { lo = h; px = x; pz = z; }
    }
    return { height: lo, x: px, z: pz };
  };

  // Phase 1 (before restart): dump a > 0.8 m spoil pile at [16, 2] and dig a pit in [0..3, 0..3].
  h.add(
    loaded('dp1', [11, 2], cap, [{ kind: 'dump', pos: [16, 2] }, { kind: 'go_to', pos: [6, 12] }]),
    loaded('dp2', [21, 2], cap, [{ kind: 'dump', pos: [16, 2] }, { kind: 'go_to', pos: [28, 12] }]),
    loaded('dp3', [16, -3], cap, [{ kind: 'dump', pos: [16, 2] }, { kind: 'go_to', pos: [16, -12] }]),
    make('dg1', ann, digger, {
      pos: [-3, 1.5],
      program: forever([{ kind: 'dig', from: [0, 0], to: [3, 3], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: [-10, 1.5] }]),
    }),
  );
  for (let i = 0; i < 400; i++) {
    await h.at(h.time + 30000);
    if (i % 5 === 0) {
      const g = readGround();
      if (maxPointIn(g, 13, -1, 19, 5).height > 0.8 && minPointIn(g, 0, 0, 3, 3).height < -0.3 &&
          h.status('dp1') === 'stopped/done' && h.status('dp2') === 'stopped/done' && h.status('dp3') === 'stopped/done') break;
    }
  }
  const beforeGround = readGround();
  const peak = maxPointIn(beforeGround, 13, -1, 19, 5), pit = minPointIn(beforeGround, 0, 0, 3, 3);
  assert.ok(peak.height > 0.8, `spoil pile built before restart: ${peak.height} (dp1=${h.status('dp1')}, dp2=${h.status('dp2')}, dp3=${h.status('dp3')})`);
  assert.ok(pit.height < -0.3, `pit dug before restart: ${pit.height} (dg1=${h.status('dg1')})`);

  // Drive dg1 clear of the pit, then restart on the same DATA_DIR (all stored chunks are v2, groundSeen must be seeded).
  h.world.program(ann, 'dg1', [{ kind: 'go_to', pos: [-12, 1.5] }]);
  for (let i = 0; i < 60 && h.status('dg1') !== 'stopped/done'; i++) await h.at(h.time + 30000);
  h.close();
  await h.open();

  // Phase 2 (after restart): dig the spoil pile peak down by > 0.5 m (leaving it above virgin)
  // and refill the pit back to virgin.
  h.add(
    make('dg2', ann, digger, { pos: [peak.x - 5, peak.z], program: [] }),
    loaded('rf1', [pit.x, -4], cap, [{ kind: 'dump', pos: [pit.x, pit.z] }, { kind: 'go_to', pos: [pit.x, -12] }]),
    loaded('rf2', [pit.x, 7], cap, [{ kind: 'dump', pos: [pit.x, pit.z] }, { kind: 'go_to', pos: [pit.x, 14] }]),
  );
  for (const [dx, targetH] of [[-2.5, 0], [-2.0, 0], [-1.5, 0], [-1.0, 0], [-0.5, 0.25], [0, 0.25]]) {
    h.world.program(ann, 'dg2', forever([
      { kind: 'dig', from: [peak.x + dx, peak.z], to: [peak.x + dx, peak.z], height_m: targetH, on_full: 'next' },
      { kind: 'dump', pos: [36, -6], radius_m: 12 },
    ]));
    for (let i = 0; i < 120; i++) {
      await h.at(h.time + 30000);
      if (h.status('dg2').startsWith('stopped/')) break;
    }
  }
  for (let i = 0; i < 120 && (h.status('rf1') !== 'stopped/done' || h.status('rf2') !== 'stopped/done'); i++) {
    await h.at(h.time + 30000);
  }
  const afterGround = readGround();
  const peakAfter = afterGround.heightAt(peak.x, peak.z);
  assert.ok(peakAfter < peak.height - 0.5, `spoil pile peak at [${peak.x}, ${peak.z}] lowered after restart: ${peak.height} -> ${peakAfter} (${h.status('dg2')})`);
  assert.ok(afterGround.heightAt(pit.x, pit.z) > -0.02, `pit at [${pit.x}, ${pit.z}] refilled after restart: ${pit.height} -> ${afterGround.heightAt(pit.x, pit.z)} (rf1=${h.status('rf1')}, rf2=${h.status('rf2')})`);

  // Confirm at least one pre-restart spoil column was lowered while remaining above virgin,
  // and at least one pre-restart pit column came back within MOVED_M (0.02 m) of virgin.
  let loweredPileAboveVirgin = 0, refilledToVirgin = 0;
  for (let x = 13; x <= 19; x += 0.25) for (let z = -1; z <= 5; z += 0.25) {
    const b = beforeGround.heightAt(x, z), a = afterGround.heightAt(x, z);
    if (b > 0.5 && a > 0.05 && b - a > 0.3) loweredPileAboveVirgin++;
  }
  for (let x = 0; x <= 3; x += 0.25) for (let z = 0; z <= 3; z += 0.25) {
    if (beforeGround.heightAt(x, z) < -0.1 && Math.abs(afterGround.heightAt(x, z)) <= 0.02) refilledToVirgin++;
  }
  assert.ok(loweredPileAboveVirgin > 0, 'at least one pre-restart spoil column lowered while remaining above virgin');
  assert.ok(refilledToVirgin > 0, 'at least one pre-restart pit column refilled within MOVED_M of virgin');

  // Verify both the server's live terrain patch and the exported voxel chunks match ground.heightAt within 0.06 m.
  const vox = createVoxelWorld(() => 0);
  vox.loadChunks(JSON.parse(h.world.voxelsText('jezero', [9, 2], 40)).chunks);
  const patch = h.world.v3.getTerrainPatch('jezero', 9, 2, 12);
  let worstVox = 0, worstPatch = 0, worstAt = null;
  for (let x = -2; x <= 20; x += 0.25) for (let z = -6; z <= 10; z += 0.25) {
    const gh = afterGround.heightAt(x, z);
    const vh = vox.columnSurfaceY(x, z);
    const ph = patch.heights[Math.round((z - (2 - 12)) / 0.25) * patch.grid + Math.round((x - (9 - 12)) / 0.25)];
    const ev = Math.abs(vh - gh), ep = Math.abs(ph - gh);
    if (ev > worstVox) { worstVox = ev; worstAt = [x, z, gh, vh, ph]; }
    if (ep > worstPatch) worstPatch = ep;
  }
  assert.ok(worstVox < 0.06, `voxel columnSurfaceY off ground by ${worstVox.toFixed(3)} m at ${JSON.stringify(worstAt)}`);
  assert.ok(worstPatch < 0.06, `terrain patch off ground by ${worstPatch.toFixed(3)} m`);
});

