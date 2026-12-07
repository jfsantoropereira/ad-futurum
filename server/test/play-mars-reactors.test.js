// Public reactors on the Mars map: choosing <= 128 m /things queries that
// cover every public reactor on each site without redundant requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MAX_THINGS_RADIUS_M, reactorQueries } from '../../client/src/scenes/mars/reactorReads.js';
import { SITES } from '../input.js';
import { fixture, root } from './fixture.js';

const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
const providers = () => new Map([['jezero', flat], ['korolev', flat]]);
const readLanding = (site) => JSON.parse(readFileSync(path.join(root, `content/landing/${site}.json`), 'utf8'));

test('reactorQueries covers every public reactor of both sites within 128 m', () => {
  for (const site of SITES) {
    const positions = readLanding(site).public_reactors.positions;
    assert.equal(positions.length, 3, site);
    // The old single-midpoint query missed every reactor at Jezero (485-1982 m out). (Korolev's glacier-wall
    // reactors stand in an arc with the middle one near that midpoint: the coverage checks below are what count.)
    const cx = positions.reduce((s, p) => s + p.pos[0], 0) / positions.length;
    const cz = positions.reduce((s, p) => s + p.pos[1], 0) / positions.length;
    if (site === 'jezero') for (const { pos } of positions) {
      assert.ok(Math.hypot(pos[0] - cx, pos[1] - cz) > MAX_THINGS_RADIUS_M, `${site} reactor unexpectedly inside old midpoint circle`);
    }

    const queries = reactorQueries(positions);
    assert.equal(queries.length, 3, `${site}: expected one query per spread reactor`);
    for (const q of queries) {
      assert.ok(Number.isInteger(q.x) && Number.isInteger(q.z) && Number.isInteger(q.radius_m));
      assert.ok(q.radius_m > 0 && q.radius_m <= MAX_THINGS_RADIUS_M, `${site}: radius ${q.radius_m} exceeds cap`);
    }
    for (const { pos } of positions) {
      const covered = queries.some((q) => Math.hypot(pos[0] - q.x, pos[1] - q.z) <= q.radius_m);
      assert.ok(covered, `${site}: reactor at ${pos} not covered by queries`);
    }
  }
});

test('reactorQueries merges nearby reactors, preserves coverage for fractional coords, and orders by camera', () => {
  // Close pair (160 m apart) shares a single <= 128 m query; distant third gets its own.
  const pts = [[100.4, -200.6], [260.2, -200.3], [1500, 300]];
  const queries = reactorQueries(pts);
  assert.equal(queries.length, 2);
  for (const q of queries) assert.ok(q.radius_m <= MAX_THINGS_RADIUS_M);
  for (const [px, pz] of pts) {
    assert.ok(queries.some((q) => Math.hypot(px - q.x, pz - q.z) <= q.radius_m), `point ${[px, pz]} uncovered`);
  }

  // Camera ordering puts the nearest reactor query first.
  const ordered = reactorQueries(pts, { cam: { x: 1490, z: 310 } });
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0].x, 1500);
  assert.equal(ordered[0].z, 300);

  // Accepts /reactors rows, landing entries, or bare pairs; ignores malformed entries.
  assert.deepEqual(reactorQueries(null), []);
  assert.deepEqual(reactorQueries([]), []);
  assert.deepEqual(reactorQueries([null, {}, { pos: [NaN, 0] }, { pos: [10] }]), []);
  const mixed = reactorQueries([{ id: 'r1', pos: [10, 20] }, [500, 600]]);
  assert.equal(mixed.length, 2);
});

test('open world: reactorQueries fetches every public reactor from /api/sites/<site>/things', { timeout: 30000 }, async (t) => {
  const prev = process.env.ADF_WORLD;
  process.env.ADF_WORLD = 'open';
  t.after(() => { if (prev === undefined) delete process.env.ADF_WORLD; else process.env.ADF_WORLD = prev; });
  const server = await fixture(t, { worldProviders: providers(), env: { ...process.env, ADF_WORLD: 'open', ADF_LANDING: 'on' } });

  for (const site of SITES) {
    // Wait until the three seeded public reactors are present on the site.
    let listed;
    const until = Date.now() + 10000;
    do {
      listed = (await server.json(`/api/sites/${site}/reactors`)).reactors;
      if (listed.length === 3) break;
      await new Promise((r) => setTimeout(r, 50));
    } while (Date.now() < until);
    assert.equal(listed.length, 3, `${site}: expected 3 public reactors from /reactors`);

    const queries = reactorQueries(listed);
    assert.ok(queries.length >= 1 && queries.length <= listed.length);
    const seen = new Map();
    for (const q of queries) {
      const body = await server.json(`/api/sites/${site}/things?x=${q.x}&z=${q.z}&radius_m=${q.radius_m}`);
      for (const row of body.things) {
        if (row.thing.owner?.name === 'PUBLIC') seen.set(row.thing.id, row);
      }
    }
    assert.deepEqual([...seen.keys()].sort(), listed.map((r) => r.id).sort(), `${site}: all public reactors fetched via /things`);
    for (const r of listed) {
      const got = seen.get(r.id);
      assert.deepEqual(got.state.pos, r.pos, `${site}: ${r.id} position matches`);
      assert.equal(got.thing.design_id, r.design_id, `${site}: ${r.id} design matches`);
    }

    // Fallback path using static content/landing/<site>.json positions finds the same reactors.
    const fallbackQueries = reactorQueries(readLanding(site).public_reactors.positions);
    const fallbackSeen = new Set();
    for (const q of fallbackQueries) {
      const body = await server.json(`/api/sites/${site}/things?x=${q.x}&z=${q.z}&radius_m=${q.radius_m}`);
      for (const row of body.things) if (row.thing.owner?.name === 'PUBLIC') fallbackSeen.add(row.thing.id);
    }
    assert.deepEqual([...fallbackSeen].sort(), listed.map((r) => r.id).sort(), `${site}: landing-file fallback fetches all public reactors`);
  }
});
