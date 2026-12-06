import test from 'node:test';
import assert from 'node:assert/strict';
import { meshChunk, VOXEL_COLORS, AO_CURVE } from '../client/src/scenes/mars/voxelMesher.js';

const MAT = {
  UNSET: 0,
  AIR: 1,
  DUST: 2,
  LOOSE: 3,
  REGOLITH: 4,
  ROCK: 5,
  ICE: 6,
  ICE_CEMENTED: 7,
  GRADED: 8,
  PAVED: 9,
  ORE_IRON: 10,
  ORE_SILICA: 11,
  ORE_SULFUR: 12,
  CONCRETE: 13,
};

/**
 * Lightweight in-memory mock voxelWorld (decoupled from shared/voxels.js).
 */
function createMockWorld({ defaultFn = () => MAT.AIR, activeColumns = null } = {}) {
  const overrides = new Map();
  const key = (vx, vy, vz) => `${vx},${vy},${vz}`;

  return {
    set(vx, vy, vz, mat) {
      overrides.set(key(vx, vy, vz), mat);
    },
    fill(x0, y0, z0, x1, y1, z1, mat) {
      for (let z = z0; z <= z1; z++) {
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            overrides.set(key(x, y, z), mat);
          }
        }
      }
    },
    getVoxel(vx, vy, vz) {
      const v = overrides.get(key(vx, vy, vz));
      return v !== undefined ? v : defaultFn(vx, vy, vz);
    },
    hasEditsInColumn(cx, cz) {
      if (!activeColumns) return true;
      return activeColumns.has(`${cx},${cz}`);
    },
  };
}

/**
 * Verifies mesh structural invariants, bounds, finite numbers, index types,
 * and strict CCW outward winding for EVERY triangle in right-handed Y-up space.
 */
function assertMeshIntegrity(mesh, { chunkSize = 16, voxelSize = 0.5 } = {}) {
  const maxPos = chunkSize * voxelSize;
  assert.equal(typeof mesh.empty, 'boolean');
  assert.equal(typeof mesh.buildMs, 'number');
  assert.ok(Number.isFinite(mesh.buildMs) && mesh.buildMs >= 0);
  assert.equal(mesh.origin.length, 3);
  for (const c of mesh.origin) assert.ok(Number.isFinite(c));

  assert.equal(mesh.vertexCount, mesh.quadCount * 4);
  assert.equal(mesh.indexCount, mesh.quadCount * 6);
  assert.equal(mesh.positions.length, mesh.vertexCount * 3);
  assert.equal(mesh.normals.length, mesh.vertexCount * 3);
  assert.equal(mesh.colors.length, mesh.vertexCount * 3);
  assert.equal(mesh.ao.length, mesh.vertexCount);
  assert.equal(mesh.materials.length, mesh.vertexCount);
  assert.equal(mesh.indices.length, mesh.indexCount);

  if (mesh.vertexCount <= 65535) {
    assert.ok(mesh.indices instanceof Uint16Array, 'expected Uint16Array indices for <= 65535 vertices');
  } else {
    assert.ok(mesh.indices instanceof Uint32Array, 'expected Uint32Array indices for > 65535 vertices');
  }

  if (mesh.vertexCount === 0) {
    assert.equal(mesh.empty, true);
    return;
  }
  assert.equal(mesh.empty, false);

  for (let i = 0; i < mesh.positions.length; i++) {
    const p = mesh.positions[i];
    assert.ok(Number.isFinite(p), `position[${i}] is not finite: ${p}`);
    assert.ok(p >= -1e-6 && p <= maxPos + 1e-6, `position[${i}]=${p} outside [0, ${maxPos}]`);
  }

  for (let i = 0; i < mesh.normals.length; i++) {
    const n = mesh.normals[i];
    assert.ok(Number.isFinite(n), `normal[${i}] is not finite`);
  }

  for (let i = 0; i < mesh.colors.length; i++) {
    const c = mesh.colors[i];
    assert.ok(Number.isFinite(c) && c >= 0 && c <= 1.0001, `color[${i}]=${c} out of [0,1]`);
  }

  for (let i = 0; i < mesh.ao.length; i++) {
    const a = mesh.ao[i];
    assert.ok(Number.isFinite(a) && a >= 0.49 && a <= 1.0001, `ao[${i}]=${a} out of range`);
  }

  for (let i = 0; i < mesh.materials.length; i++) {
    assert.ok(mesh.materials[i] >= 2, `vertex ${i} has non-solid material ${mesh.materials[i]}`);
  }

  // Verify EVERY triangle index bound & CCW outward winding: dot(cross(p1-p0, p2-p0), normal) > 0
  for (let t = 0; t < mesh.indexCount; t += 3) {
    const i0 = mesh.indices[t];
    const i1 = mesh.indices[t + 1];
    const i2 = mesh.indices[t + 2];
    assert.ok(i0 < mesh.vertexCount && i1 < mesh.vertexCount && i2 < mesh.vertexCount, 'index out of bounds');

    const p0x = mesh.positions[i0 * 3];
    const p0y = mesh.positions[i0 * 3 + 1];
    const p0z = mesh.positions[i0 * 3 + 2];
    const p1x = mesh.positions[i1 * 3];
    const p1y = mesh.positions[i1 * 3 + 1];
    const p1z = mesh.positions[i1 * 3 + 2];
    const p2x = mesh.positions[i2 * 3];
    const p2y = mesh.positions[i2 * 3 + 1];
    const p2z = mesh.positions[i2 * 3 + 2];

    const e1x = p1x - p0x;
    const e1y = p1y - p0y;
    const e1z = p1z - p0z;
    const e2x = p2x - p0x;
    const e2y = p2y - p0y;
    const e2z = p2z - p0z;

    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;

    const nx = mesh.normals[i0 * 3];
    const ny = mesh.normals[i0 * 3 + 1];
    const nz = mesh.normals[i0 * 3 + 2];

    // All 3 vertices of a flat voxel triangle share the same unit normal
    assert.equal(mesh.normals[i1 * 3], nx);
    assert.equal(mesh.normals[i1 * 3 + 1], ny);
    assert.equal(mesh.normals[i1 * 3 + 2], nz);
    assert.equal(mesh.normals[i2 * 3], nx);
    assert.equal(mesh.normals[i2 * 3 + 1], ny);
    assert.equal(mesh.normals[i2 * 3 + 2], nz);

    const nLenSq = nx * nx + ny * ny + nz * nz;
    assert.ok(Math.abs(nLenSq - 1) < 1e-6, `non-unit normal (${nx},${ny},${nz})`);

    const dot = cx * nx + cy * ny + cz * nz;
    assert.ok(
      dot > 0,
      `triangle ${t / 3} failed CCW winding: dot=${dot}, normal=(${nx},${ny},${nz}), cross=(${cx},${cy},${cz})`
    );
  }
}

test('1. Empty air chunk returns empty: true with zero vertices and indices', () => {
  const world = createMockWorld({ defaultFn: () => MAT.AIR });
  const mesh = meshChunk(world, 2, -1, 3);

  assertMeshIntegrity(mesh);
  assert.equal(mesh.empty, true);
  assert.equal(mesh.vertexCount, 0);
  assert.equal(mesh.indexCount, 0);
  assert.equal(mesh.quadCount, 0);
  assert.deepEqual(mesh.origin, [16, -8, 24]);
});

test('2. Solid interior cube surrounded by solid culls all hidden interior faces', () => {
  const world = createMockWorld({ defaultFn: () => MAT.ROCK });
  const mesh = meshChunk(world, 0, 0, 0);

  assertMeshIntegrity(mesh);
  assert.equal(mesh.empty, true);
  assert.equal(mesh.vertexCount, 0);
  assert.equal(mesh.indexCount, 0);
  assert.equal(mesh.quadCount, 0);
});

test('3. Single isolated voxel emits 6 quads, 24 verts, 36 indices with all 6 normals & CCW winding', () => {
  const world = createMockWorld({ defaultFn: () => MAT.AIR });
  world.set(5, 6, 7, MAT.REGOLITH);

  const mesh = meshChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh);

  assert.equal(mesh.quadCount, 6);
  assert.equal(mesh.vertexCount, 24);
  assert.equal(mesh.indexCount, 36);

  // Collect all 6 unique face normals
  const normalsSeen = new Set();
  for (let q = 0; q < mesh.quadCount; q++) {
    const b = q * 4 * 3;
    normalsSeen.add(`${mesh.normals[b]},${mesh.normals[b + 1]},${mesh.normals[b + 2]}`);
  }
  assert.deepEqual(
    normalsSeen,
    new Set(['1,0,0', '-1,0,0', '0,1,0', '0,-1,0', '0,0,1', '0,0,-1'])
  );

  // All 24 vertices are fully open (AO = 1.0) and have REGOLITH material & color
  const expectedRgb = VOXEL_COLORS.equatorial[MAT.REGOLITH];
  for (let v = 0; v < mesh.vertexCount; v++) {
    assert.equal(mesh.ao[v], 1.0);
    assert.equal(mesh.materials[v], MAT.REGOLITH);
    assert.ok(Math.abs(mesh.colors[v * 3] - expectedRgb[0]) < 1e-5);
    assert.ok(Math.abs(mesh.colors[v * 3 + 1] - expectedRgb[1]) < 1e-5);
    assert.ok(Math.abs(mesh.colors[v * 3 + 2] - expectedRgb[2]) < 1e-5);
  }
});

test('4. Greedy merging compresses a 16x16 flat slab top face into 1 quad (2 tris)', () => {
  // Flat slab: y <= 7 solid REGOLITH everywhere across adjacent columns, y >= 8 air
  const world = createMockWorld({
    defaultFn: (_vx, vy, _vz) => (vy <= 7 ? MAT.REGOLITH : MAT.AIR),
  });
  const mesh = meshChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh);

  // Because adjacent chunks share the exact same y<=7 terrain, ONLY the top +Y face is exposed!
  // All 256 top voxels share material + full AO (1.0) -> merges into 1 single quad (2 tris)!
  assert.equal(mesh.quadCount, 1);
  assert.equal(mesh.vertexCount, 4);
  assert.equal(mesh.indexCount, 6);
  assert.equal(mesh.normals[0], 0);
  assert.equal(mesh.normals[1], 1);
  assert.equal(mesh.normals[2], 0);

  // Verify the single quad spans the entire 8m x 8m chunk at y = 4.0m
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let v = 0; v < 4; v++) {
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    assert.equal(y, 4.0);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  assert.equal(minX, 0);
  assert.equal(maxX, 8);
  assert.equal(minZ, 0);
  assert.equal(maxZ, 8);
});

test('5. Step / L-corner AO darkens concave inner corner (< 1.0) vs exposed convex corner (1.0)', () => {
  // Floor at y <= 4; L-shaped step wall at y = 5 for (x >= 8 || z >= 8)
  const world = createMockWorld({
    defaultFn: (vx, vy, vz) => {
      if (vy <= 4) return MAT.DUST;
      if (vy === 5 && (vx >= 8 || vz >= 8)) return MAT.ROCK;
      return MAT.AIR;
    },
  });

  const mesh = meshChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh);

  // Inspect vertices on the +Y floor face at y = 2.5m (top of vy = 4)
  // Inner concave corner is at (x = 4.0m, y = 2.5m, z = 4.0m) -> both sides occluded -> AO_CURVE[0] = 0.50
  // Exposed corner at (x = 3.5m, y = 2.5m, z = 3.5m) -> fully open -> AO_CURVE[3] = 1.0
  let innerCornerAo = null;
  let exposedFloorAo = null;
  let wallBaseAo = null;

  for (let v = 0; v < mesh.vertexCount; v++) {
    const ny = mesh.normals[v * 3 + 1];
    if (ny !== 1) continue;
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    if (Math.abs(y - 2.5) > 1e-5) continue;

    if (Math.abs(x - 4.0) < 1e-5 && Math.abs(z - 4.0) < 1e-5) {
      innerCornerAo = mesh.ao[v];
      // Verify color is AO-modulated
      const rgb = VOXEL_COLORS.equatorial[MAT.DUST];
      assert.ok(Math.abs(mesh.colors[v * 3] - rgb[0] * innerCornerAo) < 1e-5);
    } else if (Math.abs(x - 3.5) < 1e-5 && Math.abs(z - 3.5) < 1e-5) {
      exposedFloorAo = mesh.ao[v];
    } else if (Math.abs(x - 4.0) < 1e-5 && Math.abs(z - 0.0) < 1e-5) {
      // Straight wall-base strip (z = 0..3.5m) merges greedily into one quad with endpoint at z = 0.0
      wallBaseAo = mesh.ao[v];
    }
  }

  assert.equal(innerCornerAo, Math.fround(AO_CURVE[0]), 'concave L-corner should have AO_CURVE[0] (0.50)');
  assert.equal(wallBaseAo, Math.fround(AO_CURVE[1]), 'straight wall base should have AO_CURVE[1] (0.68)');
  assert.equal(exposedFloorAo, Math.fround(AO_CURVE[3]), 'exposed open floor vertex should have AO_CURVE[3] (1.0)');
  assert.ok(innerCornerAo < wallBaseAo && wallBaseAo < exposedFloorAo);

  // Also verify anisotropy-free diagonal flip on the concave corner quad (at x in [3.5, 4.0], z in [3.5, 4.0]):
  // Corners: (3.5,3.5)=1.0, (3.5,4.0)=0.68, (4.0,4.0)=0.50, (4.0,3.5)=0.68 -> ao0+ao2 = 3+0=3 > ao1+ao3 = 1+1=2
  // Wait: let's check both diagonal orientations directly on isolated single-corner occlusion quads!
  const diagWorld = createMockWorld({ defaultFn: (_x, y, _z) => (y <= 4 ? MAT.DUST : MAT.AIR) });
  // Single block at (6, 5, 6) occludes ONLY 1 corner of (5, 4, 5) (+Y face: u=Z, v=X -> ao2 at x=6, z=6 is 2, others 3)
  // AND occludes ONLY 1 corner of (5, 4, 7) (ao3 at x=6, z=7 is 2, others 3) -> tests both diagonal branches!
  diagWorld.set(6, 5, 6, MAT.ROCK);
  const diagMesh = meshChunk(diagWorld, 0, 0, 0);
  assertMeshIntegrity(diagMesh);
  let sawDiag02 = false;
  let sawDiag13 = false;
  for (let q = 0; q < diagMesh.quadCount; q++) {
    const v0 = q * 4;
    const iBase = q * 6;
    const t0 = [diagMesh.indices[iBase], diagMesh.indices[iBase + 1], diagMesh.indices[iBase + 2]];
    const t1 = [diagMesh.indices[iBase + 3], diagMesh.indices[iBase + 4], diagMesh.indices[iBase + 5]];
    // Diagonal 0-2 shares vertices v0 and v0+2 across both triangles; diagonal 1-3 shares v0+1 and v0+3
    const shared = t0.filter((idx) => t1.includes(idx)).map((idx) => idx - v0).sort();
    if (shared[0] === 0 && shared[1] === 2) sawDiag02 = true;
    if (shared[0] === 1 && shared[1] === 3) sawDiag13 = true;
  }
  assert.ok(sawDiag02 && sawDiag13, 'mesher must emit both AO anisotropy-free diagonal orientations');
});

test('6. Overhang / tunnel mesh emits ceiling faces with normal (0, -1, 0) and verified CCW winding', () => {
  // Solid rock mass with a carved tunnel running along X from x=2..13, y=5..7, z=6..9
  const world = createMockWorld({ defaultFn: () => MAT.ROCK });
  world.fill(2, 5, 6, 13, 7, 9, MAT.AIR);

  const mesh = meshChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh);

  let ceilingQuads = 0;
  let floorQuads = 0;
  for (let q = 0; q < mesh.quadCount; q++) {
    const b = q * 4 * 3;
    const ny = mesh.normals[b + 1];
    if (ny === -1) {
      ceilingQuads++;
      // Ceiling sits at bottom of vy=8, i.e., y = 4.0m
      assert.equal(mesh.positions[b + 1], 4.0);
    } else if (ny === 1) {
      floorQuads++;
      // Floor sits at top of vy=4, i.e., y = 2.5m
      assert.equal(mesh.positions[b + 1], 2.5);
    }
  }

  assert.ok(ceilingQuads > 0, 'tunnel must emit -Y ceiling quads');
  assert.ok(floorQuads > 0, 'tunnel must emit +Y floor quads');
});

test('7. Column boundary skirt emits top-2-layer vertical faces against inactive heightfield columns', () => {
  // Flat terrain: y <= 10 solid REGOLITH, y >= 11 air.
  // Column (0, 0) is active; (-1, 0) is INACTIVE (heightfield); (+1, 0), (0, -1), (0, +1) are active.
  const activeColumns = new Set(['0,0', '1,0', '0,-1', '0,1']);
  const world = createMockWorld({
    defaultFn: (_vx, vy, _vz) => (vy <= 10 ? MAT.REGOLITH : MAT.AIR),
    activeColumns,
  });

  const meshWithSkirt = meshChunk(world, 0, 0, 0, { includeColumnBoundarySkirt: true });
  assertMeshIntegrity(meshWithSkirt);

  // Expect -X skirt faces at x = 0 covering y in [4.5m, 5.5m] (vy = 9 and vy = 10 -> top 2 solid layers!)
  let negXMinY = Infinity;
  let negXMaxY = -Infinity;
  let negXQuads = 0;
  let posXQuads = 0;

  for (let q = 0; q < meshWithSkirt.quadCount; q++) {
    const b = q * 4 * 3;
    const nx = meshWithSkirt.normals[b];
    if (nx === -1) {
      negXQuads++;
      for (let k = 0; k < 4; k++) {
        assert.equal(meshWithSkirt.positions[b + k * 3], 0);
        const y = meshWithSkirt.positions[b + k * 3 + 1];
        negXMinY = Math.min(negXMinY, y);
        negXMaxY = Math.max(negXMaxY, y);
      }
    } else if (nx === 1) {
      posXQuads++;
    }
  }

  assert.ok(negXQuads > 0, 'inactive -X column seam should emit skirt quads');
  assert.equal(posXQuads, 0, 'active +X column seam should not emit skirt quads');
  assert.equal(negXMinY, 4.5, 'skirt bottom should be bottom of 2nd solid layer (vy=9 -> 4.5m)');
  assert.equal(negXMaxY, 5.5, 'skirt top should be top of 1st solid layer (vy=10 -> 5.5m)');

  // Verify disabling skirt suppresses the -X seam faces completely
  const meshNoSkirt = meshChunk(world, 0, 0, 0, { includeColumnBoundarySkirt: false });
  assertMeshIntegrity(meshNoSkirt);
  assert.equal(meshNoSkirt.quadCount, 1, 'without skirt, only the single flat +Y top quad should remain');

  // Verify cross-chunk top-rim skirt case: surface is at vy = 16 (chunk cy=1), so vy = 15 (top voxel of cy=0)
  // has 1 solid above (vy=16) and air 2 above (vy=17) -> must still emit skirt at vy = 15!
  const rimWorld = createMockWorld({
    defaultFn: (_vx, vy, _vz) => (vy <= 16 ? MAT.REGOLITH : MAT.AIR),
    activeColumns,
  });
  const rimMesh = meshChunk(rimWorld, 0, 0, 0, { includeColumnBoundarySkirt: true });
  assertMeshIntegrity(rimMesh);
  assert.ok(rimMesh.quadCount > 0, 'top rim vy=15 with air at vy=17 must emit skirt face');
  for (let q = 0; q < rimMesh.quadCount; q++) {
    const b = q * 4 * 3;
    assert.equal(rimMesh.normals[b], -1);
    for (let k = 0; k < 4; k++) {
      const y = rimMesh.positions[b + k * 3 + 1];
      assert.ok(y >= 7.5 && y <= 8.0, `expected top-rim skirt in [7.5, 8.0], got ${y}`);
    }
  }
});

test('8. Palette contract, AO_CURVE, negative chunk coords, and all solid materials', () => {
  assert.deepEqual([...AO_CURVE], [0.50, 0.68, 0.84, 1.0]);

  for (const mode of ['equatorial', 'polar']) {
    const table = VOXEL_COLORS[mode];
    assert.equal(table.length, 16);
    for (let i = 0; i < 16; i++) {
      assert.equal(table[i].length, 3);
      for (let c = 0; c < 3; c++) {
        assert.ok(table[i][c] >= 0 && table[i][c] <= 1);
      }
    }
    // Crisp visual distinction between DUST, LOOSE, REGOLITH, ROCK, ICE, ICE_CEMENTED, GRADED, PAVED
    const keyMats = [MAT.DUST, MAT.LOOSE, MAT.REGOLITH, MAT.ROCK, MAT.ICE, MAT.ICE_CEMENTED, MAT.GRADED, MAT.PAVED];
    for (let i = 0; i < keyMats.length; i++) {
      for (let j = i + 1; j < keyMats.length; j++) {
        const a = table[keyMats[i]];
        const b = table[keyMats[j]];
        const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        assert.ok(dist > 0.05, `${mode} materials ${keyMats[i]} and ${keyMats[j]} too close: dist=${dist}`);
      }
    }
  }

  // Place all 12 solid materials in a negative-coord chunk and mesh in both equatorial & polar modes
  const world = createMockWorld({ defaultFn: () => MAT.AIR });
  const bx = -2 * 16;
  const by = -1 * 16;
  const bz = -3 * 16;
  for (let m = MAT.DUST; m <= MAT.CONCRETE; m++) {
    world.set(bx + (m - 2), by + 4, bz + 4, m);
    // Add asymmetric neighbor voxel to force both AO diagonal flip orientations across faces
    if (m % 2 === 0) world.set(bx + (m - 2), by + 5, bz + 5, MAT.ROCK);
  }

  const eq = meshChunk(world, -2, -1, -3, { polar: false });
  const po = meshChunk(world, -2, -1, -3, { polar: true });
  assertMeshIntegrity(eq);
  assertMeshIntegrity(po);
  assert.deepEqual(eq.origin, [-16, -8, -24]);
  assert.equal(eq.vertexCount, po.vertexCount);
  assert.equal(eq.indexCount, po.indexCount);
});

test('9. Performance microbenchmark: complex carved pit + overhang + terraced steps < 3.0 ms mean', () => {
  // Pre-bake a realistic, complex 18x18x18 Mars excavation chunk into a flat Uint8Array
  // (fast O(1) getVoxel mimicking chunk array lookup in shared/voxels.js)
  const P = 18;
  const grid = new Uint8Array(P * P * P);
  const idx = (x, y, z) => (x + 1) + (y + 1) * P + (z + 1) * P * P;

  for (let z = -1; z <= 16; z++) {
    for (let y = -1; y <= 16; y++) {
      for (let x = -1; x <= 16; x++) {
        // Sloped Mars terrain with terraced excavation pit, overhang cave, spoil heap & ore veins
        const dx = x - 8;
        const dz = z - 8;
        const r = Math.hypot(dx, dz);
        let surfY = 11 + Math.floor(Math.sin(x * 0.35) + Math.cos(z * 0.35));

        // Terraced pit in the center
        if (r < 6.5) surfY -= 2;
        if (r < 4.5) surfY -= 2;
        if (r < 2.5) surfY -= 2;

        // Fresh loose spoil pile on one rim
        const spoilR = Math.hypot(x - 13, z - 3);
        const spoilH = spoilR < 3.5 ? Math.floor(3.5 - spoilR) : 0;

        let mat = MAT.AIR;
        if (y <= surfY) {
          if (y === surfY) mat = MAT.DUST;
          else if (y >= surfY - 2) mat = MAT.REGOLITH;
          else if ((x + y + z) % 7 === 0) mat = MAT.ORE_IRON;
          else mat = MAT.ROCK;
        } else if (spoilH > 0 && y <= surfY + spoilH) {
          mat = MAT.LOOSE;
        }

        // Carve an undercut overhang / horizontal adit into the pit wall
        if (x >= 1 && x <= 6 && y >= 5 && y <= 7 && z >= 6 && z <= 10) {
          mat = MAT.AIR;
        }

        grid[idx(x, y, z)] = mat;
      }
    }
  }

  const benchWorld = {
    getVoxel(vx, vy, vz) {
      if (vx < -1 || vx > 16 || vy < -1 || vy > 16 || vz < -1 || vz > 16) return MAT.AIR;
      return grid[(vx + 1) + (vy + 1) * P + (vz + 1) * P * P];
    },
    hasEditsInColumn(cx, cz) {
      // Leave (-1, 0) inactive to benchmark boundary skirt cost too
      return !(cx === -1 && cz === 0);
    },
  };

  // Validate geometry once before timing
  const sample = meshChunk(benchWorld, 0, 0, 0);
  assertMeshIntegrity(sample);
  assert.ok(sample.quadCount > 50, `expected complex geometry, got ${sample.quadCount} quads`);

  // Warmup V8 JIT
  for (let i = 0; i < 20; i++) {
    meshChunk(benchWorld, 0, 0, 0);
  }

  // Timed runs (50 iterations)
  const RUNS = 50;
  const times = new Float64Array(RUNS);
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    meshChunk(benchWorld, 0, 0, 0);
    times[i] = performance.now() - t0;
  }

  const sorted = Array.from(times).sort((a, b) => a - b);
  const meanMs = sorted.reduce((acc, v) => acc + v, 0) / RUNS;
  const p95Ms = sorted[Math.min(RUNS - 1, Math.floor(RUNS * 0.95))];

  console.log(
    `[voxelMesher bench] quads=${sample.quadCount} verts=${sample.vertexCount} tris=${sample.indexCount / 3} ` +
    `mean=${meanMs.toFixed(3)}ms p95=${p95Ms.toFixed(3)}ms (50 runs)`
  );

  assert.ok(meanMs < 3.0, `mean chunk mesh time ${meanMs.toFixed(3)}ms exceeded 3.0ms budget`);
});

test('10. Pit carved flush to chunk boundary emits inward-facing pit wall from inactive neighbor', () => {
  // Chunk (0, 0, 0) is completely hollowed out to AIR (pit carved flush to x=0, z=0),
  // while inactive neighbor column (-1, 0) is still solid ROCK up to vy=11.
  const world = createMockWorld({
    defaultFn: (vx, vy, vz) => {
      if (vx >= 0 && vx < 16 && vz >= 0 && vz < 16) return MAT.AIR;
      return vy <= 11 ? MAT.ROCK : MAT.AIR;
    },
    activeColumns: new Set(['0,0']),
  });

  const mesh = meshChunk(world, 0, 0, 0);
  assertMeshIntegrity(mesh);
  assert.equal(mesh.empty, false, 'pit wall facing into empty carved chunk must be emitted');

  // Verify there is an inward +X face at x = 0.0 (from neighbor x = -1)
  let foundInwardWall = false;
  for (let q = 0; q < mesh.quadCount; q++) {
    const b = q * 4 * 3;
    if (mesh.normals[b] === 1 && mesh.normals[b + 1] === 0 && mesh.normals[b + 2] === 0 && mesh.positions[b] === 0) {
      foundInwardWall = true;
      break;
    }
  }
  assert.equal(foundInwardWall, true, 'expected inward-facing +X pit wall at x = 0');
});

