// The shared height and material model: the same ground for the server and the browser.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { MATERIALS as ENGINE_MATERIALS } from '../sim/soil.js';
import { lattice, terrainProvider } from '../sim/terrain.js';
import { createTerrainModel, loadSite, MATERIALS, OBSTACLE_RADIUS_M, SURFACES, LAYOUT_FORMAT } from './index.js';
import { createWorks, FILL_SLOPE } from './works.js';
import { fileReader, loadTerrainModel } from './node.js';
import { sin, cos, atan, atan2, hypot, pow } from './math.js';
import { digest, probe, probeMath } from './probe.js';

const bits = (v) => { const b = new BigUint64Array(new Float64Array([v]).buffer)[0]; return b.toString(16).padStart(16, '0'); };
const fresh = async (site, opts) => createTerrainModel(site, await loadSite(site, fileReader(), opts));
// The shipped maps have no works. These are the works of the bases that stood there: roads, pads, cuts and heaps.
const layouts = fileReader(fileURLToPath(new URL('./fixtures', import.meta.url))), ground = fileReader();
const builtReader = (name) => (name.endsWith('-layout.json') ? layouts : ground)(name);
const freshBuilt = async (site) => createTerrainModel(site, await loadSite(site, builtReader));

// What this model answers to the fixed questions of probe.js, without a
// layout (so that moving the base does not move these). They change only when
// the ground itself changes: then bump MODEL_REV in index.js, put the new
// figures here, and re-base any server that stores works (docs/WORLD.md).
// tools/mars/equal.mjs checks that browsers give the same.
const PINNED = {
  math: '4b5b57528d2bd7973fd77976bcfbf689',
  jezero: '013b188c3334ba41f3b02334b0ceb619',
  korolev: 'b015203be6e18e1b8bade3377a88d6af',
};

test('math.js: fixed bits, within an ulp of the engine’s own functions', () => {
  assert.equal(digest({ m: probeMath() }), PINNED.math);
  // A few by hand: the nearest doubles to the true values.
  assert.equal(bits(sin(1)), '3feaed548f090cee');
  assert.equal(bits(cos(1)), '3fe14a280fb5068c');
  assert.equal(bits(atan2(1, 1)), '3fe921fb54442d18');
  assert.equal(bits(pow(2, 0.5)), '3ff6a09e667f3bcd');
  assert.equal(hypot(3, 4), 5);
  assert.equal(pow(0, 1.7), 0);
  assert.equal(pow(1, 2.6), 1);
  assert.equal(pow(0.25, 2), 0.0625);
  assert.equal(sin(0), 0);
  assert.ok(Number.isNaN(sin(1e9)), 'beyond the range the model uses there is no answer, rather than an engine’s');
  const f = new Float64Array(1), u = new BigInt64Array(f.buffer);
  const ulps = (a, b) => { f[0] = a; const x = u[0]; f[0] = b; const d = x - u[0]; return Number(d < 0n ? -d : d); };
  let s = 7;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < 20000; i++) {
    const a = (rnd() - 0.5) * 20000, b = (rnd() - 0.5) * 50, p = rnd(), e = 1 + 3 * rnd();
    assert.ok(ulps(sin(a), Math.sin(a)) <= 1 && ulps(cos(a), Math.cos(a)) <= 1, 'sin, cos ' + a);
    assert.ok(ulps(atan(b), Math.atan(b)) <= 1 && ulps(atan2(a, b), Math.atan2(a, b)) <= 1, 'atan ' + b);
    assert.ok(ulps(hypot(a, b), Math.hypot(a, b)) <= 1, 'hypot');
    assert.ok(ulps(pow(p, e), Math.pow(p, e)) <= 1, 'pow ' + p + ' ' + e);
  }
});

for (const site of ['jezero', 'korolev']) {
  test(site + ': the ground is pinned, and does not depend on the order it is asked in', { timeout: 120000 }, async () => {
    const a = await fresh(site, { layout: false });
    assert.equal(a.meta.problems, undefined);
    const first = probe(a);
    assert.equal(first.digest, PINNED[site], 'the ground has changed: see the note at PINNED');
    // A second model, asked other things first and the same things in another order, says the same.
    const b = await fresh(site, { layout: false });
    for (let i = 0; i < 3000; i++) b.heightAt(((i * 7919) % 30000) - 15000 + 0.25 * (i % 4), ((i * 104729) % 30000) - 15000);
    for (let i = 0; i < 300; i++) b.materialAt(((i * 4099) % 9000) - 4500, ((i * 8191) % 9000) - 4500);
    b.obstacles(-2200, -2200, 2200, 2200);   // more tiles than the model remembers (4,096)
    assert.equal(probe(b).digest, first.digest);
    assert.equal(b.version, a.version);
    assert.match(a.version, /^tm\d+-[0-9a-f]{32}$/);
  });

  test(site + ': one surface, whichever way it is read', { timeout: 120000 }, async () => {
    const model = await loadTerrainModel(site), provider = terrainProvider(model.provider()), grid = lattice(provider);
    assert.equal(provider.name, 'terrain-model');
    assert.equal(provider.version, model.version);
    assert.deepEqual(provider.bounds, [-40000, -40000, 40000, 40000]);
    for (const [cx, cz] of [[0, 0], [431.25, -212.5], [-2000, 3100], [model.field.cfg.buttes[0].x + 60, model.field.cfg.buttes[0].z]]) {
      const gx0 = Math.round(cx * 4), gz0 = Math.round(cz * 4);
      const heights = model.heights(gx0, gz0, 9, 7), kinds = model.materials(gx0, gz0, 9, 7);
      for (let j = 0; j < 7; j++) for (let i = 0; i < 9; i++) {
        const x = (gx0 + i) / 4, z = (gz0 + j) / 4, h = heights[j * 9 + i];
        // A node is a float: what the browser keeps in its lattice and its atlas.
        assert.equal(h, Math.fround(model.field.H(x, z, 0.25)));
        assert.equal(model.node(gx0 + i, gz0 + j), h);
        assert.equal(model.heightAt(x, z), h);
        assert.equal(grid.node(gx0 + i, gz0 + j), h);
        assert.equal(MATERIALS[kinds[j * 9 + i]], model.materialAt(x, z));
        assert.equal(grid.material(gx0 + i, gz0 + j), model.materialAt(x, z));
        // Off a node the material is the nearest node's.
        assert.equal(model.materialAt(x + 0.1, z - 0.12), model.materialAt(x, z));
      }
      // Between nodes: the triangle of the square's own diagonal, as the engine's ground interpolates.
      const a = model.node(gx0, gz0), b = model.node(gx0 + 1, gz0), c = model.node(gx0, gz0 + 1), d = model.node(gx0 + 1, gz0 + 1);
      const part = (v) => v / 0.25 - Math.floor(v / 0.25);
      let x = gx0 / 4 + 0.05, z = gz0 / 4 + 0.1;
      assert.equal(model.heightAt(x, z), a + part(x) * (b - a) + part(z) * (c - a));
      x = gx0 / 4 + 0.2; z = gz0 / 4 + 0.15;
      assert.equal(model.heightAt(x, z), d + (1 - part(x)) * (c - d) + (1 - part(z)) * (b - d));
    }
  });

  test(site + ': materials are the engine’s names and lie where the ground shows them', { timeout: 120000 }, async () => {
    const model = await loadTerrainModel(site), f = model.field;
    for (const name of MATERIALS) assert.ok(ENGINE_MATERIALS.includes(name), name);
    const seen = new Set();
    let s = 99;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < 6000; i++) {
      const r = 6000 * Math.sqrt(rnd()), a = rnd() * 6.2832, x = Math.round(Math.cos(a) * r * 4) / 4, z = Math.round(Math.sin(a) * r * 4) / 4;
      const m = model.materialAt(x, z);
      seen.add(m);
      // The ice is the dome, to its mapped edge, and nothing else.
      // (Worked ground has the material of the work, whatever lay there: the layout's own test looks at it.)
      if (model.surfaceAt(x, z) !== '') continue;
      assert.equal(m === 'ice', f.iceDist(x, z) > 0, `ice at ${x}, ${z}`);
      assert.ok(m !== 'graded' && m !== 'paved', 'graded and paved ground is worked ground');
      // Rock is what is painted as rock: the soil value the shader thresholds at 1.5.
      if (m !== 'ice') {
        const e = model.node(x * 4 + 1, z * 4), w = model.node(x * 4 - 1, z * 4), so = model.node(x * 4, z * 4 + 1), n = model.node(x * 4, z * 4 - 1);
        f.H(x, z, 0.25);
        const t = {};
        for (const k of Object.keys(f.tag)) t[k] = Math.fround(f.tag[k]);
        const soil = f.soilAt(x, z, atan(hypot((e - w) / 0.5, (so - n) / 0.5)) * 57.2958, t);
        assert.equal(m === 'rock', soil > 1.5, `rock at ${x}, ${z}`);
        if (m === 'dust') assert.ok(soil < 0.6);
      }
      if (m === 'ice_cemented') assert.ok(f.polar, 'only at the polar site');
    }
    const want = site === 'korolev' ? ['dust', 'loose', 'regolith', 'ice_cemented', 'rock', 'ice'] : ['dust', 'loose', 'regolith', 'rock'];
    for (const name of want) assert.ok(seen.has(name), site + ' has ' + name);
    if (site === 'jezero') assert.ok(!seen.has('ice') && !seen.has('ice_cemented'));
    // A cliff face of the first landmark is rock; the ground kept for building is soil a blade can cut.
    const b = f.cfg.buttes[0], fl = f.cfg.flats[0];
    let rock = 0, hard = 0;
    for (let k = 0; k < 400; k++) { const a = k * 0.0157, q = 0.72 * b.r; if (model.materialAt(b.x + Math.cos(a) * q * b.el, b.z + Math.sin(a) * q) === 'rock') rock++; }
    assert.ok(rock > 20, 'rock on the butte: ' + rock);
    for (let k = 0; k < 400; k++) { const m = model.materialAt(fl.x + ((k * 37) % 200) - 100, fl.z + ((k * 61) % 200) - 100); if (m === 'ice' || m === 'ice_cemented') hard++; }
    assert.equal(hard, 0, 'the ground kept for building can be dug');
  });

  test(site + ': stones a vehicle cannot cross, by box', { timeout: 120000 }, async () => {
    const model = await loadTerrainModel(site), b = model.field.cfg.buttes[0];
    const box = [b.x - 200, b.z - 200, b.x + 200, b.z + 200], all = model.obstacles(...box);
    assert.ok(all.length > 5, 'boulders lie under a cliff: ' + all.length);
    for (const r of all) {
      assert.ok(r.radius >= OBSTACLE_RADIUS_M && r.radius < 11);
      assert.ok(r.x + r.radius > box[0] && r.x - r.radius < box[2] && r.z + r.radius > box[1] && r.z - r.radius < box[3]);
      assert.ok(Math.abs(r.y - model.heightAt(r.x, r.z)) < 2 * r.radius + 1, 'it sits on the ground');
    }
    // A smaller box gives the stones of the larger one that reach into it, and the same objects again.
    const part = model.obstacles(b.x, b.z - 200, b.x + 200, b.z);
    assert.deepEqual(part, all.filter((r) => r.x + r.radius > b.x && r.z - r.radius < b.z));
    assert.ok(model.obstacles(...box, 0.5).length > all.length, 'smaller stones on request');
    assert.deepEqual(model.obstacles(...box), all);
    // None on worked ground, nor with any part of it over a work or a placement.
    const built = await freshBuilt(site), wb = built.works.box;
    let onBase = 0;
    for (const r of built.obstacles(wb[0], wb[1], wb[2], wb[3], 0.5)) {
      onBase++;
      assert.equal(built.surfaceAt(r.x, r.z), '', `a stone on worked ground at ${r.x}, ${r.z}`);
      assert.ok(!built.works.clear(r.x, r.z, r.radius), `a stone reaching onto the works at ${r.x}, ${r.z}`);
    }
    assert.ok(onBase > 0, 'stones lie between the works');
  });
}

for (const site of ['jezero', 'korolev']) {
  test(site + ': the layout’s works are ground, with their materials, and part of the version', { timeout: 120000 }, async () => {
    const bare = await fresh(site, { layout: false }), worked = await freshBuilt(site);
    const works = worked.layout.works;
    assert.ok(works.length > 20 && worked.works.count === works.length);
    assert.notEqual(bare.version, worked.version);
    const want = { floor: 'graded', plaza: 'graded', apron: 'graded', platform: 'graded', slab: 'paved', road: 'graded', avenue: 'graded', pit: 'graded', berm: 'loose', heap: 'loose', backfill: 'loose', fill: 'loose' };
    const seen = new Set();
    // Every plane: wherever it is the surface, the ground is the plane (or within a join of it, beside a later work).
    for (const w of works.filter((q) => q.t === 'plane')) {
      const [x0, z0, h0, gx, gz] = w.plane, a = w.poly[0], b = w.poly[1], d = w.poly[w.poly.length - 1];
      let on = 0, exact = 0;
      for (let v = 0.1; v < 1; v += 0.2) for (let u = 0.1; u < 1; u += 0.2) {
        const x = Math.round((a[0] + (b[0] - a[0]) * u + (d[0] - a[0]) * v) * 4) / 4, z = Math.round((a[1] + (b[1] - a[1]) * u + (d[1] - a[1]) * v) * 4) / 4;
        const surf = worked.surfaceAt(x, z);
        seen.add(surf);
        if (surf !== w.kind) continue;
        on++;
        assert.equal(worked.materialAt(x, z), want[surf], `${w.id} at ${x}, ${z}`);
        if (Math.abs(worked.heightAt(x, z) - (h0 + gx * (x - x0) + gz * (z - z0))) < 1e-4) exact++;
      }
      if (on) assert.ok(exact > 0, `${w.id}: nowhere on its plane`);
    }
    // Every road: on its line the ground is its profile.
    for (const w of works.filter((q) => q.t === 'road')) {
      let exact = 0;
      for (let i = 0; i + 1 < w.pts.length; i++) {
        const p = w.pts[i], q = w.pts[i + 1], x = (p[0] + q[0]) / 2, z = (p[1] + q[1]) / 2;
        worked.field.H(x, z, 0.25);
        const surf = SURFACES[worked.field.tag.wk];
        seen.add(surf);
        if (surf === w.kind && Math.abs(worked.field.H(x, z, 0.25) - (p[2] + q[2]) / 2) < 1e-6) exact++;
      }
      // (a short way onto a platform lies wholly within the joins of what it meets: nothing of it is the road alone)
      let len = 0;
      for (let i = 0; i + 1 < w.pts.length; i++) len += Math.hypot(w.pts[i + 1][0] - w.pts[i][0], w.pts[i + 1][1] - w.pts[i][1]);
      if (len >= 80) assert.ok(exact >= 1, `${w.id}: nowhere on its profile`);
    }
    for (const w of works.filter((q) => q.t === 'pit')) {
      const x = Math.round((w.poly[0][0] + w.poly[2][0]) * 2) / 4, z = Math.round((w.poly[0][1] + w.poly[2][1]) * 2) / 4, surf = worked.surfaceAt(x, z);
      seen.add(surf);
      if (surf !== 'pit' && surf !== 'quarry') continue;
      assert.ok(worked.heightAt(x, z) <= bare.heightAt(x, z) + 1e-6, `${w.id}: a pit is a cut`);
      if (!w.ramp) assert.ok(Math.abs(worked.heightAt(x, z) - Math.min(w.floor, bare.heightAt(x, z))) < 1e-4, `${w.id}: its floor`);
    }
    for (const w of works.filter((q) => q.t === 'heap')) {
      const c = w.cones[0], x = Math.round(c[0] * 4) / 4, z = Math.round(c[1] * 4) / 4;
      seen.add(worked.surfaceAt(x, z));
      assert.equal(worked.materialAt(x, z), 'loose');
      assert.ok(worked.heightAt(x, z) > bare.heightAt(x, z) - 3 && worked.field.tag.lift !== undefined);
    }
    for (const w of works.filter((q) => q.t === 'ring')) {
      // On the crest, away from the gap.
      const x = Math.round((w.c[0] - (w.gap ? w.gap[0] : 1) * w.r) * 4) / 4, z = Math.round((w.c[1] - (w.gap ? w.gap[1] : 0) * w.r) * 4) / 4;
      seen.add(worked.surfaceAt(x, z));
      // (Not always its whole height: where the plan's pit and ring overlap, the pit's wall takes the ring's inner side.)
      const h = worked.heightAt(x, z);
      assert.ok(h <= w.crest + 1e-6 && h > bare.heightAt(x, z) + 0.5 * w.h, `${w.id}: its crest stands ${(h - bare.heightAt(x, z)).toFixed(2)} m`);
      assert.equal(worked.materialAt(x, z), 'loose');
    }
    for (const k of ['floor', 'slab', 'road', 'avenue', 'pit', 'heap', 'berm']) assert.ok(seen.has(k), `${site} has ${k}`);
    // A pad laid in part: slab on the part done, graded bed on the rest.
    const bed = works.find((q) => q.id.endsWith('-bed'));
    if (bed) {
      const slab = works.find((q) => q.id === bed.id.slice(0, -4)), far = bed.poly.reduce((best, p) => (Math.min(...slab.poly.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1]))) > Math.min(...slab.poly.map((q) => Math.hypot(best[0] - q[0], best[1] - q[1]))) ? p : best));
      const mid = [(bed.poly[0][0] + bed.poly[2][0]) / 2, (bed.poly[0][1] + bed.poly[2][1]) / 2];
      assert.equal(worked.surfaceAt(far[0] + (mid[0] - far[0]) * 0.1, far[1] + (mid[1] - far[1]) * 0.1), 'apron');
      assert.equal(worked.materialAt(slab.poly[0][0] + (mid[0] - slab.poly[0][0]) * 0.1, slab.poly[0][1] + (mid[1] - slab.poly[0][1]) * 0.1), 'paved');
    }
    // Away from every work the two are the same ground, to the bit.
    const wb = worked.works.box;
    for (const [x, z] of [[wb[0] - 300.25, wb[1] - 100.5], [wb[2] + 250, wb[3] + 80.75], [9000.25, -7000.5]]) assert.equal(worked.heightAt(x, z), bare.heightAt(x, z));
    // One work moved by a millimetre is other ground.
    const data = await loadSite(site, builtReader);
    const moved = { ...data, layout: { ...data.layout, works: data.layout.works.map((q, i) => (i || !q.plane ? q : { ...q, plane: [q.plane[0], q.plane[1], q.plane[2] + 0.001, q.plane[3], q.plane[4]] })) } };
    assert.notEqual(createTerrainModel(site, moved).version, worked.version);
  });

  test(site + ': the works are continuous, and the grid they are found through changes nothing', { timeout: 120000 }, async () => {
    const worked = await freshBuilt(site), layout = worked.layout, H = worked.field.H;
    // The same works through grids of other cell sizes: the same ground, to the bit, on and round every work.
    const a = createWorks(layout), b = createWorks(layout, { cell: 41 }), c = createWorks(layout, { cell: 7 });
    const ta = {}, tb = {}, tc = {};
    let n = 0;
    for (const w of layout.works) {
      const pts = w.poly || w.pts || (w.c ? [w.c] : w.cones);
      for (const p of [pts[0], pts[pts.length >> 1], pts[pts.length - 1]]) for (let k = 0; k < 40; k++) {
        const an = k * 2.399963, r = 0.7 * k, x = p[0] + Math.cos(an) * r, z = p[1] + Math.sin(an) * r, h = 3 * Math.sin(x * 0.11) + 2 * Math.cos(z * 0.07) + (p[2] ?? 0);
        const ha = a.apply(x, z, 0.25, h, ta);
        assert.ok(Object.is(ha, b.apply(x, z, 0.25, h, tb)) && Object.is(ha, c.apply(x, z, 0.25, h, tc)), `${w.id}: the grid changed the ground at ${x}, ${z}`);
        assert.ok(ta.wk === tb.wk && ta.wk === tc.wk && a.clear(x, z, 1.5) === b.clear(x, z, 1.5) && a.clear(x, z, 0) === c.clear(x, z, 0));
        n++;
      }
    }
    assert.ok(n > 5000);
    // Across every work, a quarter metre at a time and two centimetres where the ground is not nearly level: no step. (A wall is at most the quarry's face, two in one; a step would be its whole height at once.)
    let worst = 0;
    for (const w of layout.works) {
      const pts = w.poly || w.pts || (w.c ? [w.c] : w.cones);
      for (const p of [pts[0], pts[pts.length - 1]]) for (let k = 0; k < 3; k++) {
        const an = k * 1.0472 + 0.2, dx = Math.cos(an), dz = Math.sin(an);
        const height = (s) => H(p[0] + dx * s + 0.13, p[1] + dz * s + 0.07, 0.25);
        for (let s = -24, from = height(s); s < 24; s += 0.25) {
          const to = height(s + 0.25);
          if (Math.abs(to - from) > 0.02) for (let i = 1, prev = from; i <= 13; i++) { const h = height(s + 0.25 * i / 13); worst = Math.max(worst, Math.abs(h - prev)); prev = h; }
          from = to;
        }
      }
    }
    assert.ok(worst > 0 && worst < 0.12, `a step of ${worst} m in 2 cm`);
    // A fill bank against open ground is no steeper than loose soil lies (looked for beside the first floor).
    assert.ok(FILL_SLOPE > 0.6 && FILL_SLOPE < 0.7);
  });
}

test('damaged data is named, never used silently', async () => {
  const good = fileReader();
  const cut = async (name) => { const r = await good(name); return name === 'jezero-detail.bin' ? { bytes: r.bytes.subarray(0, 1000) } : r; };
  const data = await loadSite('jezero', cut);
  assert.match(data.meta.problems.join(), /jezero-detail\.bin: 1000 bytes/);
  assert.equal(data.detail, null);
  const none = await loadSite('jezero', async () => ({ error: 'not found' }));
  assert.match(none.meta.problems.join(), /jezero\.json/);
  assert.equal(createTerrainModel('jezero', none).heightAt(0, 0), createTerrainModel('jezero', none).heightAt(0, 0));
  const enc = (o) => ({ bytes: new TextEncoder().encode(JSON.stringify(o)) });
  const bad = await loadSite('jezero', async (name) => (name === 'jezero-layout.json' ? enc({ format: 'adf-terrain-layout/1', pads: [] }) : good(name)));
  assert.match(bad.meta.problems.join(), /jezero-layout\.json: not adf-terrain-layout\/2/);
  assert.equal(bad.layout, null);
  // One work that is not what it should be is left out and named; the rest are still ground.
  const real = JSON.parse(new TextDecoder().decode((await good('jezero-layout.json')).bytes));
  const part = await loadSite('jezero', async (name) => (name === 'jezero-layout.json' ? enc({ ...real, works: [{ t: 'plane', id: 'broken', poly: [[0, 0]], plane: [0, 0, 0, 0, 0], reach: 3 }, ...real.works] }) : good(name)));
  assert.match(part.meta.problems.join(), /bad work broken/);
  assert.equal(part.layout.works.length, real.works.length);
  assert.equal(real.format, LAYOUT_FORMAT);
});
