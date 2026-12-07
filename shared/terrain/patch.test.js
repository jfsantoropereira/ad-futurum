// The physics patch: the 0.25 m heightfield, the stones as bodies, and the smooth
// meshes of dug ground, from nothing but a site's terrain interface.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoxelWorld } from '../voxels.js';
import { loadTerrainModel } from './node.js';
import { extractPhysicsTerrainPatch, MAX_PATCH_GRID } from './patch.js';
import { stoneCentreY, stoneRadius, TIERS } from './stones.js';

const mm = (v) => Math.round(v * 1000) / 1000;

test('heights: 129 x 129 on the 0.25 m lattice for 16 m, 257 at most, the centre on a node', () => {
  const heightAt = (x, z) => 0.1 * x + 0.01 * z;
  const p = extractPhysicsTerrainPatch({ heightAt, cx: 1.1, cz: -2.3 });
  assert.equal(p.grid, 129);
  assert.equal(p.step_m, 0.25);
  assert.equal(p.half_extent_m, 16);
  assert.deepEqual(p.origin, [1, -2.25]);
  assert.equal(p.heights.length, 129 * 129);
  for (const [i, j] of [[0, 0], [128, 0], [0, 128], [64, 64], [17, 99]]) {
    const x = 1 - 16 + i * 0.25, z = -2.25 - 16 + j * 0.25;
    assert.equal(p.heights[j * 129 + i], mm(heightAt(x, z)), `node ${i},${j}`);
  }
  assert.deepEqual(p.rocks, []);
  assert.deepEqual(p.sdf_meshes, []);
  assert.deepEqual(p.sdf_masked_columns, []);
  assert.deepEqual(p.voxel_boxes, []);
  assert.deepEqual(p.edited_chunks, []);

  const wide = extractPhysicsTerrainPatch({ heightAt, cx: 0, cz: 0, halfExtentM: 32 });
  assert.equal(wide.grid, 257);
  assert.equal(wide.step_m, 0.25);
  const wider = extractPhysicsTerrainPatch({ heightAt, cx: 0, cz: 0, halfExtentM: 64 });
  assert.equal(wider.grid, MAX_PATCH_GRID);
  assert.equal(wider.step_m, 0.5);
  assert.equal(wider.half_extent_m, 64);
  assert.throws(() => extractPhysicsTerrainPatch({ heightAt, cx: NaN, cz: 0 }), TypeError);
  assert.throws(() => extractPhysicsTerrainPatch({ cx: 0, cz: 0 }), TypeError);
});

test('rocks: every size of stone over the patch down to 0.10 m, as drawn, nearest first', async () => {
  const model = await loadTerrainModel('jezero');
  const at = [0, 0];
  const p = extractPhysicsTerrainPatch({ siteId: 'jezero', heightAt: model.heightAt, stones: model.stones, cx: at[0], cz: at[1] });
  assert.equal(p.site, 'jezero');
  assert.ok(p.rocks.length > 5, `rocks: ${p.rocks.length}`);
  // The same stones the scatter gives, none under 0.10 m.
  const expected = [];
  for (let T = 0; T < TIERS.length; T++) {
    const S = TIERS[T].size;
    for (let tz = Math.floor(-30 / S); tz <= Math.floor(30 / S); tz++) for (let tx = Math.floor(-30 / S); tx <= Math.floor(30 / S); tx++) {
      for (const r of model.stones.scatter(T, tx, tz)) {
        if (stoneRadius(r) >= 0.1 && Math.abs(r.x) < 16 + r.sx && Math.abs(r.z) < 16 + r.sx) expected.push(r);
      }
    }
  }
  const small = expected.filter((r) => stoneRadius(r) < 0.2);
  assert.ok(small.length > 0, 'jezero has small stones here');
  for (const r of small) {
    assert.ok(p.rocks.some((k) => k.pos[0] === mm(r.x) && k.pos[2] === mm(r.z) && k.pos[1] === mm(stoneCentreY(r))), `stone at ${r.x}, ${r.z}`);
  }
  let last = -1;
  for (const k of p.rocks) {
    assert.equal(k.pos.length, 3);
    assert.ok(k.radii.every((v) => v > 0));
    assert.ok([0, 1, 2].includes(k.kind));
    assert.ok(k.material === 'rock' || k.material === 'ice');
    assert.ok(Number.isFinite(k.rot_rad) && Number.isFinite(k.tilt_rad));
    assert.equal(k.euler_xyz[0], k.tilt_rad);
    assert.equal(k.euler_xyz[1], k.rot_rad);
    assert.ok(Math.abs(k.euler_xyz[2] - k.tilt_rad / 2) < 1e-3);
    const d = Math.hypot(k.pos[0] - at[0], k.pos[2] - at[1]);
    assert.ok(d >= last - 1e-3, 'nearest first');
    last = d;
  }
  assert.equal(extractPhysicsTerrainPatch({ heightAt: model.heightAt, stones: model.stones, cx: 0, cz: 0, maxRocks: 3 }).rocks.length, 3);
  const big = extractPhysicsTerrainPatch({ heightAt: model.heightAt, stones: model.stones, cx: 0, cz: 0, minRockRadiusM: 0.5 }).rocks;
  assert.ok(big.length < p.rocks.length);
  // Ground that has moved everywhere (a metre dug off) has lost its small stones, as the client draws it.
  const dug = extractPhysicsTerrainPatch({ heightAt: (x, z) => model.heightAt(x, z) - 1, virginHeightAt: model.heightAt,
    stones: model.stones, cx: 0, cz: 0 }).rocks;
  assert.ok(dug.length < p.rocks.length);
  assert.ok(dug.every((k) => p.rocks.some((r) => r.pos[0] === k.pos[0] && r.pos[2] === k.pos[2] && r.radii[0] >= 2.4 * 0.85 - 1e-3)));
});

test('a pit: its columns are masked and meshed whole, faces wound towards the air', () => {
  // Rock keeps the cut as it is (regolith would slump into the pit).
  const voxels = createVoxelWorld({ heightAt: () => 0, materialAt: () => 'rock' });
  voxels.digRegion({ shape: 'box', min: [1, -2, 1], max: [3, 0, 3] });
  const p = extractPhysicsTerrainPatch({ heightAt: voxels.columnSurfaceY, voxels, cx: 2, cz: 2 });
  assert.equal(p.grid, 129);
  // The pit floor is in the heights too (the worker pushes it down where the meshes own collision).
  assert.ok(Math.abs(p.heights[64 * 129 + 64] + 2) < 0.15, `pit floor ${p.heights[64 * 129 + 64]}`);
  assert.ok(Math.abs(p.heights[0]) < 0.01);
  assert.ok(p.edited_chunks.length > 0);
  for (const c of p.edited_chunks) assert.deepEqual(c.max.map((v, k) => v - c.min[k]), [4, 4, 4]);
  assert.ok(p.sdf_meshes.length > 0);
  assert.ok(p.sdf_masked_columns.some(([cx, cz]) => cx === 0 && cz === 0));
  const masked = new Set(p.sdf_masked_columns.map(([cx, cz]) => `${cx},${cz}`));
  let flipped = 0, faces = 0;
  for (const m of p.sdf_meshes) {
    const [cx, cy, cz] = m.key.split(',').map(Number);
    assert.ok(masked.has(`${cx},${cz}`), 'a mesh only in a masked column');
    assert.deepEqual(m.origin, [cx * 4, cy * 4, cz * 4]);
    assert.equal(typeof m.material_hint, 'string');
    assert.equal(m.vertices.length % 3, 0);
    assert.equal(m.faces.length % 3, 0);
    const n = m.vertices.length / 3;
    assert.ok(m.faces.every((i) => Number.isInteger(i) && i >= 0 && i < n));
    for (let i = 0; i < n; i++) {
      assert.ok(m.vertices[3 * i] > -0.5 && m.vertices[3 * i] < 4.5 && m.vertices[3 * i + 2] > -0.5 && m.vertices[3 * i + 2] < 4.5, 'local to the origin');
    }
    const v = (i) => [m.origin[0] + m.vertices[3 * i], m.origin[1] + m.vertices[3 * i + 1], m.origin[2] + m.vertices[3 * i + 2]];
    for (let f = 0; f < m.faces.length; f += 3) {
      const a = v(m.faces[f]), b = v(m.faces[f + 1]), c = v(m.faces[f + 2]);
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const nrm = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      const len = Math.hypot(...nrm);
      if (!(len > 1e-9)) continue;
      const mid = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
      const g = voxels.sdfNormalAt(...mid);
      faces++;
      if ((nrm[0] * g[0] + nrm[1] * g[1] + nrm[2] * g[2]) / len < -0.2) flipped++;
    }
  }
  assert.ok(faces > 0);
  assert.ok(flipped <= faces * 0.02, `${flipped} of ${faces} faces wound into the ground`);

  // Under the cap a column goes whole or not at all.
  const capped = extractPhysicsTerrainPatch({ heightAt: voxels.columnSurfaceY, voxels, cx: 2, cz: 2, maxSdfChunks: 1 });
  assert.ok(capped.sdf_meshes.length <= 1);
  for (const m of capped.sdf_meshes) {
    const [cx, , cz] = m.key.split(',').map(Number);
    assert.ok(capped.sdf_masked_columns.some((c) => c[0] === cx && c[1] === cz));
  }
  // Far from the pit, nothing is meshed.
  const far = extractPhysicsTerrainPatch({ heightAt: voxels.columnSurfaceY, voxels, cx: 200, cz: 200 });
  assert.deepEqual(far.sdf_meshes, []);
  assert.deepEqual(far.sdf_masked_columns, []);
});

test('a tunnel under a roof: the roof and the floor are both in the meshes', () => {
  const voxels = createVoxelWorld({ heightAt: () => 0, materialAt: () => 'rock' });
  voxels.digRegion({ shape: 'box', min: [0.5, -3, 1], max: [3.5, -1.5, 3] });
  const p = extractPhysicsTerrainPatch({ heightAt: voxels.columnSurfaceY, voxels, cx: 2, cz: 2 });
  assert.ok(p.sdf_masked_columns.some(([cx, cz]) => cx === 0 && cz === 0));
  const ys = [];
  for (const m of p.sdf_meshes) {
    for (let i = 0; i < m.vertices.length; i += 3) {
      const x = m.origin[0] + m.vertices[i], z = m.origin[2] + m.vertices[i + 2];
      if (Math.abs(x - 2) < 0.3 && Math.abs(z - 2) < 0.3) ys.push(m.origin[1] + m.vertices[i + 1]);
    }
  }
  assert.ok(ys.some((y) => Math.abs(y + 1.5) < 0.2), 'the tunnel roof');
  assert.ok(ys.some((y) => Math.abs(y + 3) < 0.2), 'the tunnel floor');
  assert.ok(ys.some((y) => Math.abs(y) < 0.2), 'the ground above');
});
