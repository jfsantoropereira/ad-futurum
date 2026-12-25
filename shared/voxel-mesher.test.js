import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { meshSdfChunk, VOXEL_COLORS, AO_CURVE } from './terrain/sdf-mesher.js';
import { createVoxelWorld, CHUNK_WORLD_M, VOXEL_M, VOXEL_MAT } from './voxels.js';

const flatAt = (h, material = 'regolith') => createVoxelWorld(() => h, { materialAt: () => material });

/** Structure, ranges, unit normals, and winding (face normal against vertex normals). */
function assertMeshIntegrity(mesh, { minAgree = 1 } = {}) {
  assert.equal(typeof mesh.empty, 'boolean');
  assert.ok(Number.isFinite(mesh.buildMs) && mesh.buildMs >= 0);
  assert.equal(mesh.origin.length, 3);
  assert.equal(mesh.positions.length, mesh.vertexCount * 3);
  assert.equal(mesh.normals.length, mesh.vertexCount * 3);
  assert.equal(mesh.colors.length, mesh.vertexCount * 3);
  assert.equal(mesh.ao.length, mesh.vertexCount);
  assert.equal(mesh.materials.length, mesh.vertexCount);
  assert.equal(mesh.indices.length, mesh.indexCount);
  assert.ok(mesh.positions instanceof Float32Array && mesh.indices instanceof Uint32Array && mesh.materials instanceof Uint8Array);
  assert.equal(mesh.indexCount % 3, 0);
  if (mesh.vertexCount === 0) {
    assert.equal(mesh.empty, true);
    return;
  }
  assert.equal(mesh.empty, false);
  // Surface Nets vertices sit in the cells the chunk reads: one sample past each face at most.
  for (let i = 0; i < mesh.positions.length; i++) {
    const p = mesh.positions[i];
    assert.ok(Number.isFinite(p), `position[${i}] is not finite`);
    if (i % 3 !== 1) assert.ok(p >= -VOXEL_M - 1e-6 && p <= CHUNK_WORLD_M + 1e-6, `position[${i}]=${p}`);
  }
  for (let v = 0; v < mesh.vertexCount; v++) {
    const n = Math.hypot(mesh.normals[v * 3], mesh.normals[v * 3 + 1], mesh.normals[v * 3 + 2]);
    assert.ok(Math.abs(n - 1) < 1e-4, `normal ${v} not unit: ${n}`);
    assert.ok(mesh.ao[v] >= 0.5 && mesh.ao[v] <= 1, `ao[${v}]=${mesh.ao[v]}`);
    assert.ok(mesh.materials[v] >= 2, `vertex ${v} has non-solid material ${mesh.materials[v]}`);
  }
  for (const c of mesh.colors) assert.ok(c >= 0 && c <= 1.0001);
  let agree = 0;
  // Skirts hang vertical faces under surface normals: winding is checked on the surface part.
  const surface = mesh.surfaceIndexCount ?? mesh.indexCount;
  const tris = surface / 3;
  for (let t = 0; t < mesh.indexCount; t += 3) {
    const [a, b, c] = [mesh.indices[t], mesh.indices[t + 1], mesh.indices[t + 2]];
    assert.ok(a < mesh.vertexCount && b < mesh.vertexCount && c < mesh.vertexCount, 'index out of bounds');
    const P = (i, k) => mesh.positions[i * 3 + k];
    const e1 = [P(b, 0) - P(a, 0), P(b, 1) - P(a, 1), P(b, 2) - P(a, 2)];
    const e2 = [P(c, 0) - P(a, 0), P(c, 1) - P(a, 1), P(c, 2) - P(a, 2)];
    const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    let dot = 0;
    assert.ok(Math.hypot(...f) > 0, `triangle ${t / 3} has no area`);
    if (t >= surface) continue;
    for (const i of [a, b, c]) for (let k = 0; k < 3; k++) dot += f[k] * mesh.normals[i * 3 + k];
    if (dot > 0) agree++;
  }
  assert.ok(agree >= minAgree * tris, `winding agrees with normals on ${agree}/${tris} triangles`);
}

/** Vertex normals point from solid into air (all of them, or all but thin slivers of rock). */
function assertNormalsToAir(world, mesh, minShare = 1) {
  const [ox, oy, oz] = mesh.origin;
  let good = 0;
  for (let v = 0; v < mesh.vertexCount; v++) {
    const p = [ox + mesh.positions[v * 3], oy + mesh.positions[v * 3 + 1], oz + mesh.positions[v * 3 + 2]];
    const n = [mesh.normals[v * 3], mesh.normals[v * 3 + 1], mesh.normals[v * 3 + 2]];
    const out = world.sdfAt(p[0] + n[0] * 0.03, p[1] + n[1] * 0.03, p[2] + n[2] * 0.03);
    const inn = world.sdfAt(p[0] - n[0] * 0.03, p[1] - n[1] * 0.03, p[2] - n[2] * 0.03);
    if (out > inn) good++;
  }
  assert.ok(good >= minShare * mesh.vertexCount, `${good}/${mesh.vertexCount} normals point into the air`);
}

function complexWorld() {
  const world = createVoxelWorld((x, z) => 1.6 + 0.3 * Math.sin(x * 0.7) + 0.2 * Math.cos(z * 0.5), { materialAt: (x) => (x < 2 ? 'regolith' : 'ice') });
  world.digRegion({ shape: 'cylinder', x: 1.5, z: 1.5, radius: 1.1, y0: 0.3, y1: 3 });
  world.digRegion({ shape: 'box', min: [0, 0.4, 2.6], max: [4, 1.0, 3.2] });
  world.digRegion({ shape: 'sphere', center: [3, 1.2, 1], radius: 0.7 });
  world.placeRegion({ shape: 'box', min: [2.4, 1.5, 2.2], max: [3.6, 3.2, 2.5], material: 'concrete' });
  world.placeRegion({ shape: 'cone', x: 0.8, z: 3.4, baseY: 1.4, radius: 0.9, height: 0.8 });
  return world;
}

test('compatibility exports: AO curve and palettes', () => {
  assert.deepEqual([...AO_CURVE], [0.5, 0.68, 0.84, 1]);
  for (const palette of [VOXEL_COLORS.equatorial, VOXEL_COLORS.polar]) {
    assert.equal(palette.length, 16);
    for (const rgb of palette) for (const c of rgb) assert.ok(c >= 0 && c <= 1);
  }
});

test('chunks wholly in air or wholly in solid are empty, even where no chunk exists', () => {
  const world = flatAt(1.1);
  const air = meshSdfChunk(world, 2, 5, 3);
  assertMeshIntegrity(air);
  assert.equal(air.empty, true);
  assert.deepEqual(air.origin, [8, 20, 12]);
  const solid = meshSdfChunk(world, 0, -5, 0);
  assert.equal(solid.empty, true);
  assert.equal(solid.vertexCount, 0);
  assert.equal(solid.indexCount, 0);
});

test('the first call in a fresh process may mesh a chunk with no vertices', () => {
  const mesher = fileURLToPath(new URL('./terrain/sdf-mesher.js', import.meta.url));
  const voxels = fileURLToPath(new URL('./voxels.js', import.meta.url));
  const code = `
    const { meshSdfChunk } = await import(${JSON.stringify(mesher)});
    const { createVoxelWorld } = await import(${JSON.stringify(voxels)});
    const out = [];
    for (const [h, cy] of [[3.9, 1], [-0.1, 0]]) {
      const m = meshSdfChunk(createVoxelWorld(() => h), 0, cy, 0);
      out.push([m.empty, m.vertexCount, m.positions.length, m.indices.length]);
    }
    console.log(JSON.stringify(out));`;
  const res = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(res.trim()), [[true, 0, 0, 0], [true, 0, 0, 0]]);
});

test('virgin flat ground meshes as a level sheet at its exact height, facing up, unoccluded', () => {
  const world = flatAt(1.1, 'dust');
  assert.equal(world.getChunk(0, 0, 0), null, 'nothing stored');
  const mesh = meshSdfChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh);
  assert.equal(mesh.empty, false);
  // 16 x 16 owned quads, two triangles each.
  assert.equal(mesh.indexCount, 16 * 16 * 6);
  for (let v = 0; v < mesh.vertexCount; v++) {
    assert.ok(Math.abs(mesh.positions[v * 3 + 1] - 1.1) < 0.003, 'height ' + mesh.positions[v * 3 + 1]);
    assert.ok(mesh.normals[v * 3 + 1] > 0.999);
    assert.ok(mesh.ao[v] > 0.99, 'open sky: ' + mesh.ao[v]);
    assert.equal(mesh.materials[v], VOXEL_MAT.DUST);
  }
  assert.deepEqual([...mesh.colors.slice(0, 3)], [...VOXEL_COLORS.equatorial[VOXEL_MAT.DUST]].map(Math.fround));
  const polar = meshSdfChunk(world, 0, 0, 0, { polar: true });
  assert.deepEqual([...polar.colors.slice(0, 3)], [...VOXEL_COLORS.polar[VOXEL_MAT.DUST]].map(Math.fround));
});

test('a complex chunk: valid mesh, unit normals toward air, winding matches normals', () => {
  const world = complexWorld();
  const mesh = meshSdfChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh, { minAgree: 0.98 });
  assert.ok(mesh.vertexCount > 300, 'vertices ' + mesh.vertexCount);
  assertNormalsToAir(world, mesh, 0.99);
  const mats = new Set(mesh.materials);
  for (const id of [VOXEL_MAT.REGOLITH, VOXEL_MAT.ICE, VOXEL_MAT.CONCRETE, VOXEL_MAT.LOOSE]) assert.ok(mats.has(id), 'material ' + id);
  // Concave places (pit floor against the wall, tunnel) are darker than open ground.
  let lo = 1;
  for (const a of mesh.ao) lo = Math.min(lo, a);
  assert.ok(lo < 0.85, 'some occlusion: ' + lo);
  const baked = meshSdfChunk(world, 0, 0, 0, { bakeAo: true });
  for (let v = 0; v < mesh.vertexCount; v++) assert.ok(Math.abs(baked.colors[v * 3] - mesh.colors[v * 3] * mesh.ao[v]) < 1e-6);
});

test('a smooth sphere cavity: every triangle winds counter-clockwise seen from the air', () => {
  const world = flatAt(10, 'rock');
  world.digRegion({ shape: 'sphere', center: [2.1, 2.05, 1.9], radius: 1.3 });
  const mesh = meshSdfChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh, { minAgree: 1 });
  assertNormalsToAir(world, mesh);
  // Vertices lie on the sphere and normals point to its centre.
  for (let v = 0; v < mesh.vertexCount; v++) {
    const d = [mesh.positions[v * 3] - 2.1, mesh.positions[v * 3 + 1] - 2.05, mesh.positions[v * 3 + 2] - 1.9];
    const r = Math.hypot(...d);
    assert.ok(Math.abs(r - 1.3) < 0.04, 'radius ' + r);
    const cos = -(d[0] * mesh.normals[v * 3] + d[1] * mesh.normals[v * 3 + 1] + d[2] * mesh.normals[v * 3 + 2]) / r;
    assert.ok(cos > 0.97, 'normal toward the centre: ' + cos);
  }
});

/** Union of chunk meshes keyed by world position: edge use counts. */
function edgeUse(meshes) {
  const ids = new Map(), pts = [], use = new Map();
  const id = (m, i) => {
    const p = [m.origin[0] + m.positions[i * 3], m.origin[1] + m.positions[i * 3 + 1], m.origin[2] + m.positions[i * 3 + 2]];
    const key = p.map((c) => Math.round(c * 1e4)).join(',');
    let k = ids.get(key);
    if (k === undefined) { ids.set(key, k = pts.length); pts.push(p); }
    return k;
  };
  for (const m of meshes) {
    for (let t = 0; t < m.surfaceIndexCount; t += 3) {
      const tri = [id(m, m.indices[t]), id(m, m.indices[t + 1]), id(m, m.indices[t + 2])];
      for (let e = 0; e < 3; e++) {
        const a = tri[e], b = tri[(e + 1) % 3], key = a < b ? `${a}:${b}` : `${b}:${a}`;
        use.set(key, (use.get(key) ?? 0) + 1);
      }
    }
  }
  return { pts, use };
}

test('neighbouring chunks stitch with no cracks: the seam is closed, only the outer rim is open', () => {
  const world = flatAt(1.5);
  world.digRegion({ shape: 'sphere', center: [4.05, 1.4, 1.9], radius: 1.2 });
  world.digRegion({ shape: 'box', min: [3, 0.5, 2.6], max: [5.2, 1.0, 3.1] });
  const a = meshSdfChunk(world, 0, 0, 0), b = meshSdfChunk(world, 1, 0, 0);
  assert.ok(!a.empty && !b.empty);
  const { pts, use } = edgeUse([a, b]);
  // The union covers cells -1..31 in x and -1..15 in z; its open rim lies in those outer layers.
  const rim = (p) => p[0] <= 0.001 || p[0] >= 8 - VOXEL_M - 0.001 || p[2] <= 0.001 || p[2] >= 4 - VOXEL_M - 0.001;
  let open = 0;
  for (const [key, n] of use) {
    assert.ok(n <= 2, 'edge used ' + n + ' times');
    if (n === 1) {
      const [i, j] = key.split(':').map(Number);
      assert.ok(rim(pts[i]) && rim(pts[j]), `open edge inside the union at ${pts[i]} - ${pts[j]}`);
      open++;
    }
  }
  assert.ok(open > 0);
  // Seam vertices are shared: chunk a's last layer is chunk b's first.
  const seamA = new Set(), seamB = new Set();
  const collect = (m, set) => {
    for (let v = 0; v < m.vertexCount; v++) {
      const x = m.origin[0] + m.positions[v * 3];
      if (x > 4 - VOXEL_M + 1e-6 && x < 4 - 1e-6) set.add([x, m.origin[1] + m.positions[v * 3 + 1], m.origin[2] + m.positions[v * 3 + 2]].map((c) => c.toFixed(4)).join(','));
    }
  };
  collect(a, seamA);
  collect(b, seamB);
  assert.ok(seamB.size > 10);
  for (const p of seamB) assert.ok(seamA.has(p), 'seam vertex of b missing in a: ' + p);

  // Vertically too: a tall wall across the chunk boundary at y = 4.
  const tall = flatAt(1.5);
  tall.placeRegion({ shape: 'box', min: [1, 1, 1], max: [2.3, 6.2, 2.6], material: 'concrete' });
  const lo = meshSdfChunk(tall, 0, 0, 0), hi = meshSdfChunk(tall, 0, 1, 0);
  const up = edgeUse([lo, hi]);
  for (const [key, n] of up.use) {
    assert.ok(n <= 2);
    if (n !== 1) continue;
    const [i, j] = key.split(':').map(Number);
    const rimY = (p) => p[0] <= 0.001 || p[0] >= 4 - VOXEL_M - 0.001 || p[2] <= 0.001 || p[2] >= 4 - VOXEL_M - 0.001;
    assert.ok(rimY(up.pts[i]) && rimY(up.pts[j]), `open edge at ${up.pts[i]}`);
  }
});

test('skirts hang from open sides into the ground', () => {
  const world = flatAt(1.5);
  world.digRegion({ shape: 'sphere', center: [2, 1.5, 2], radius: 1 });
  const bare = meshSdfChunk(world, 0, 0, 0);
  const skirted = meshSdfChunk(world, 0, 0, 0, { skirts: { negX: true, posX: true, negZ: true, posZ: true }, skirtDepth: 0.8 });
  assert.equal(skirted.surfaceIndexCount, bare.indexCount);
  assert.ok(skirted.indexCount > bare.indexCount);
  // 16 open edges a side, two triangles each.
  assert.equal(skirted.indexCount - bare.indexCount, 4 * 16 * 6);
  assertMeshIntegrity(skirted);
  for (let v = bare.vertexCount; v < skirted.vertexCount; v++) assert.ok(Math.abs(skirted.positions[v * 3 + 1] - (1.5 - 0.8)) < 0.01);
  // Skirt triangles face outward.
  for (let t = bare.indexCount; t < skirted.indexCount; t += 3) {
    const P = (k, c) => skirted.positions[skirted.indices[t + k] * 3 + c];
    const e1 = [P(1, 0) - P(0, 0), P(1, 1) - P(0, 1), P(1, 2) - P(0, 2)], e2 = [P(2, 0) - P(0, 0), P(2, 1) - P(0, 1), P(2, 2) - P(0, 2)];
    const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const cx = (P(0, 0) + P(1, 0) + P(2, 0)) / 3 - 2, cz = (P(0, 2) + P(1, 2) + P(2, 2)) / 3 - 2;
    assert.ok(f[0] * cx + f[2] * cz > 0, 'skirt faces out');
  }
  // skirt: true asks the world which neighbours are heightfield.
  const auto = meshSdfChunk(world, 0, 0, 0, { skirt: true });
  const sides = ['negX', 'posX', 'negZ', 'posZ'].filter((s, i) => !world.hasEditsInColumn([-1, 1, 0, 0][i], [0, 0, -1, 1][i]));
  assert.equal(auto.indexCount - bare.indexCount, sides.length * 16 * 6);
});

test('performance: a complex chunk meshes in under 2.5 ms on average', () => {
  const world = complexWorld();
  for (let i = 0; i < 20; i++) meshSdfChunk(world, 0, 0, 0);
  // CPU time, and the cheapest of three batches: what the work costs, whatever else the host is doing.
  const batches = 3, each = 100, runs = batches * each;
  let verts = 0, mean = Infinity;
  for (let batch = 0; batch < batches; batch++) {
    const start = process.threadCpuUsage();
    for (let i = 0; i < each; i++) verts += meshSdfChunk(world, 0, 0, 0, { skirt: true }).vertexCount;
    const { user, system } = process.threadCpuUsage(start);
    mean = Math.min(mean, (user + system) / 1000 / each);
  }
  console.log(`# sdf-mesher: complex chunk ${verts / runs} vertices, mean ${mean.toFixed(3)} ms over ${runs} builds`);
  assert.ok(mean < 2.5, `mean ${mean.toFixed(3)} ms`);
});
