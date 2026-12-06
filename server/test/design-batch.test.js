// Tests for GET /api/designs/batch, GET /api/sites/:site/landed,
// solar-panel terrain clearance in computeSeat(), and solar stanchions in makeKit().
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import * as THREE from 'three';
import { fixture } from './fixture.js';

const rootUrl = new URL('../../', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@shared/')) return next(rootUrl + specifier.replace('@shared/', 'shared/'), context);
    return next(specifier, context);
  },
});

const { computeSeat } = await import(rootUrl + 'client/src/scenes/mars/landed.js');
const { makeKit } = await import(rootUrl + 'client/src/scenes/mars/baseKits.js');

const boxDesign = (name, size = [1, 1, 1], material = 'aluminum') => ({
  format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size, material }],
});

const solarArrayDesign = (name = 'Solar Array') => ({
  format: 'adf/0',
  name,
  kind: 'structure',
  parts: [
    { type: 'solar_panel', size: [10, 10], pos: [-5.5, 0.02, -5.5], material: 'aluminum' },
    { type: 'solar_panel', size: [10, 10], pos: [5.5, 0.02, -5.5], material: 'aluminum' },
    { type: 'solar_panel', size: [10, 10], pos: [-5.5, 0.02, 5.5], material: 'aluminum' },
    { type: 'solar_panel', size: [10, 10], pos: [5.5, 0.02, 5.5], material: 'aluminum' },
  ],
});

test('GET /api/designs/batch: batching, deduplication, auth/visibility, caching and limits', async (t) => {
  const f = await fixture(t);
  const alice = await f.signup('Alice');
  const bob = await f.signup('Bob');
  const save = (token, design) => f.json('/api/designs', { method: 'POST', token, body: { design } });

  const pub1 = await save(alice.token, boxDesign('Public One', [1, 1, 1]));
  const pub2 = await save(bob.token, boxDesign('Public Two', [2, 1, 1]));
  const priv = await save(alice.token, boxDesign('Alice Private', [1, 2, 1]));
  await f.json(`/api/designs/${pub1.id}/publish`, { method: 'POST', token: alice.token });
  await f.json(`/api/designs/${pub2.id}/publish`, { method: 'POST', token: bob.token });

  // Empty / missing ids returns empty map.
  assert.deepEqual(await f.json('/api/designs/batch'), { designs: {} });
  assert.deepEqual(await f.json('/api/designs/batch?ids='), { designs: {} });

  // > 64 ids returns 400 batch_too_large.
  const tooMany = Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(12, '0')).join(',');
  assert.equal((await f.json(`/api/designs/batch?ids=${tooMany}`, {}, 400)).error, 'batch_too_large');

  // Repeated query param (?ids=a&ids=b) returns 400 bad_input.
  assert.equal((await f.json(`/api/designs/batch?ids=${pub1.id}&ids=${pub2.id}`, {}, 400)).error, 'bad_input');

  // Invalid bearer token returns 401.
  await f.json(`/api/designs/batch?ids=${pub1.id}`, { token: 'invalid-token' }, 401);

  // Anonymous caller: gets published designs, deduplicates repeats, ignores missing/malformed and private ids.
  const anonRes = await f.request(
    `/api/designs/batch?ids=${pub1.id},${pub2.id},${pub1.id},${priv.id},000000000000,not-an-id`,
  );
  assert.equal(anonRes.status, 200);
  assert.equal(anonRes.headers.get('cache-control'), 'private, max-age=60');
  assert.match(anonRes.headers.get('vary') ?? '', /Authorization/i);
  const anonBody = await anonRes.json();
  assert.deepEqual(Object.keys(anonBody.designs).sort(), [pub1.id, pub2.id].sort());

  // Record shape matches GET /api/designs/:id.
  const singlePub1 = await f.json(`/api/designs/${pub1.id}`);
  assert.deepEqual(anonBody.designs[pub1.id], singlePub1);

  // Authenticated owner sees their own private design alongside published ones, with no-store.
  const aliceRes = await f.request(`/api/designs/batch?ids=${pub1.id},${priv.id},ffffffffffff`, { token: alice.token });
  assert.equal(aliceRes.status, 200);
  assert.equal(aliceRes.headers.get('cache-control'), 'private, no-store');
  const aliceBody = await aliceRes.json();
  assert.deepEqual(Object.keys(aliceBody.designs).sort(), [pub1.id, priv.id].sort());
  const singlePriv = await f.json(`/api/designs/${priv.id}`, { token: alice.token });
  assert.deepEqual(aliceBody.designs[priv.id], singlePriv);

  // Other authenticated player cannot see Alice's private design, without failing the batch.
  const bobBody = await f.json(`/api/designs/batch?ids=${pub1.id},${priv.id},${pub2.id}`, { token: bob.token });
  assert.deepEqual(Object.keys(bobBody.designs).sort(), [pub1.id, pub2.id].sort());
  assert.equal(bobBody.designs[priv.id], undefined);
});

test('GET /api/sites/:site/landed returns 404 when world is off', async (t) => {
  const prev = process.env.ADF_WORLD;
  process.env.ADF_WORLD = 'off';
  t.after(() => { if (prev === undefined) delete process.env.ADF_WORLD; else process.env.ADF_WORLD = prev; });
  const f = await fixture(t);
  const body = await f.json('/api/sites/jezero/landed', {}, 404);
  assert.equal(body.error, 'world_off');
});

test('GET /api/sites/:site/landed returns cached, gzipped, ETag-validated non-FOUNDER things in open world', { timeout: 30000 }, async (t) => {
  const prev = process.env.ADF_WORLD;
  process.env.ADF_WORLD = 'open';
  t.after(() => { if (prev === undefined) delete process.env.ADF_WORLD; else process.env.ADF_WORLD = prev; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  const server = await fixture(t, { worldProviders: providers, env: { ...process.env, ADF_WORLD: 'open', ADF_LANDING: 'on' } });

  // Invalid site -> 400.
  await server.json('/api/sites/olympus/landed', {}, 400);

  // Wait for seeded public reactors on jezero.
  let reactors = [];
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    reactors = (await server.json('/api/sites/jezero/reactors')).reactors;
    if (reactors.length === 3) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(reactors.length, 3);

  // Wait past any initial empty cache window if needed, then fetch /landed.
  let landedRes, landedBody;
  const untilLanded = Date.now() + 6000;
  while (Date.now() < untilLanded) {
    landedRes = await server.request('/api/sites/jezero/landed', { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(landedRes.status, 200);
    landedBody = await landedRes.json();
    if (landedBody.things.length >= 3) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  assert.equal(landedBody.site, 'jezero');
  assert.equal(typeof landedBody.time, 'number');
  const etag = landedRes.headers.get('etag');
  assert.ok(etag, 'ETag header should be present');
  assert.equal(landedRes.headers.get('cache-control'), 'public, max-age=2');

  const ids = new Set(landedBody.things.map((r) => (r.thing ?? r).id));
  for (const r of reactors) assert.ok(ids.has(r.id), `expected public reactor ${r.id} in /landed`);
  for (const r of landedBody.things) {
    const row = r.thing ?? r;
    assert.notEqual(row.owner?.name, 'FOUNDER', 'FOUNDER things must be excluded from /landed');
  }

  // Conditional request with matching ETag returns 304.
  const notMod = await server.request('/api/sites/jezero/landed', { headers: { 'If-None-Match': etag } });
  assert.equal(notMod.status, 304);

  // Gzip support (Node fetch decompresses transparently, so verify raw bytes via http.get or Accept-Encoding).
  const gzRes = await server.request('/api/sites/jezero/landed', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gzRes.status, 200);
  const gzJson = await gzRes.json();
  assert.equal(gzJson.things.length, landedBody.things.length);
  // Also verify raw compressed wire response directly using node:http.
  const http = await import('node:http');
  const rawGz = await new Promise((resolve, reject) => {
    http.get(server.url() + '/api/sites/jezero/landed', { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, encoding: res.headers['content-encoding'], buf: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  assert.equal(rawGz.status, 200);
  assert.equal(rawGz.encoding, 'gzip');
  const decoded = JSON.parse(gunzipSync(rawGz.buf).toString('utf8'));
  assert.equal(decoded.site, 'jezero');
  assert.equal(decoded.things.length, landedBody.things.length);
});

test('computeSeat() guarantees >= 0.15 m clearance for 30 m x 30 m solar arrays across sloped & bumpy terrain', () => {
  const terrains = [
    {
      name: 'steep 10-degree slope (exceeds MAX_LEAN.building)',
      h: (wx, wz) => 12.0 + 0.18 * wx + 0.06 * wz,
    },
    {
      name: 'central ridge + sinusoidal bumps + slope',
      h: (wx, wz) => 5.0
        + 0.09 * wx - 0.07 * wz
        + 0.85 * Math.exp(-((wx - 20) ** 2 + (wz + 15) ** 2) / 18)
        + 0.35 * Math.sin(wx * 0.45) * Math.cos(wz * 0.45),
    },
    {
      name: 'sharp crater rim hump under uphill corner',
      h: (wx, wz) => -3.0 + 0.04 * wx + 1.4 * Math.exp(-((wx - 31) ** 2 + (wz + 4) ** 2) / 12),
    },
  ];
  const yaws = [0, 0.6, 1.2, Math.PI / 4, -0.95];
  const minYs = [0, -0.015, 0.5];
  const originX = 20, originZ = -15;
  const pt = new THREE.Vector3();
  const upVec = new THREE.Vector3();
  const maxTiltRad = Math.atan(Math.tan(5 * Math.PI / 180)) + 1e-4;

  for (const terrain of terrains) {
    for (const minY of minYs) {
      const box = new THREE.Box3(new THREE.Vector3(-15, minY, -15), new THREE.Vector3(15, minY + 0.03, 15));
      const d = { box, ship: false, machine: false, hasSolar: true };
      for (const yaw of yaws) {
        const { y, turn } = computeSeat(d, originX, originZ, yaw, terrain.h, new THREE.Quaternion());
        // Verify tilt never exceeds MAX_LEAN.building (5 deg).
        upVec.set(0, 1, 0).applyQuaternion(turn);
        const tilt = Math.acos(Math.min(1, Math.max(-1, upVec.y)));
        assert.ok(tilt <= maxTiltRad, `${terrain.name} yaw=${yaw}: tilt ${tilt} exceeds 5 deg`);

        // Verify dense 31x31 grid across full 30m x 30m footprint clears terrain by >= 0.15 m.
        let minClearance = Infinity;
        for (let ix = 0; ix <= 30; ix++) {
          const lx = -15 + ix;
          for (let iz = 0; iz <= 30; iz++) {
            const lz = -15 + iz;
            pt.set(lx, box.min.y, lz).applyQuaternion(turn);
            const wx = originX + pt.x;
            const wz = originZ + pt.z;
            const worldY = y + pt.y;
            const clearance = worldY - terrain.h(wx, wz);
            if (clearance < minClearance) minClearance = clearance;
          }
        }
        assert.ok(
          minClearance >= 0.15,
          `${terrain.name} (minY=${minY}, yaw=${yaw}): min clearance ${minClearance.toFixed(4)} m < 0.15 m`,
        );
      }
    }
  }
});

test('makeKit() with solarStanchions adds downward support posts without shifting kit.box.min.y', async () => {
  const design = solarArrayDesign();
  const noop = () => {};
  const plain = await makeKit(design, noop, { solarStanchions: false });
  const racked = await makeKit(design, noop, { solarStanchions: true });

  // Bounding box (used for terrain clearance) must remain identical.
  assert.ok(Math.abs(racked.box.min.y - plain.box.min.y) < 1e-5, 'kit.box.min.y must not be pulled down by stanchions');
  assert.ok(Math.abs(racked.box.max.y - plain.box.max.y) < 1e-5);

  // Rendered lit soup with stanchions must have vertices extending well below kit.box.min.y.
  const minVertexY = (soup) => {
    const pos = soup.pos;
    let m = Infinity;
    for (let i = 1; i < pos.length; i += 3) {
      if (pos[i] < m) m = pos[i];
    }
    return m;
  };
  const plainMinY = minVertexY(plain.lit);
  const rackedMinY = minVertexY(racked.lit);
  assert.ok(rackedMinY <= racked.box.min.y - 1.5, `expected stanchions extending >= 1.5 m below box.min.y (${racked.box.min.y}), got ${rackedMinY}`);
  assert.ok(rackedMinY < plainMinY - 1.5, `expected racked geometry (${rackedMinY}) deeper than plain (${plainMinY})`);
  assert.ok(racked.tris > plain.tris, 'expected stanchions to add triangles');
});
