// Verification suite for the Stage-1-powered Mars Proving Ground
// (shared/terrain/proving-ground.js, docs/V35_CONTRACT.md 1.1 & 3.1).
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import {
  PROVING_COURSE_VERSION,
  PROVING_GRAVITY_MS2,
  PROVING_BOUNDS,
  PROVING_ZONES,
  createProvingGroundSite,
  getProvingCourseSummary,
} from './proving-ground.js';
import { VOXEL_MAT } from '../voxels.js';
import { stoneRadius } from './stones.js';

// Slumping stops after 60 ms of real time, finished or not. The clock stands still here, so that every slope is finished.
beforeEach((t) => { t.mock.method(performance, 'now', () => 0); });

const DEG = 180 / Math.PI;

test('exports, summary, Stage 1 field interface, and determinism', () => {
  assert.equal(PROVING_COURSE_VERSION, 'pg-v35-1');
  assert.equal(PROVING_GRAVITY_MS2, 3.721);
  assert.deepEqual(PROVING_BOUNDS, {
    halfExtentM: 32,
    sizeM: 64,
    stepM: 0.25,
    grid: 257,
    minX: -32,
    maxX: 32,
    minZ: -32,
    maxZ: 32,
  });

  // Verify zone keys & required metadata fields.
  assert.equal(PROVING_ZONES.settle_pad.id, 'settle_pad');
  assert.equal(PROVING_ZONES.boulders_moguls.id, 'boulders_moguls');
  assert.equal(PROVING_ZONES.slopes_handling.ramp_15.slope_deg, 15);
  assert.equal(PROVING_ZONES.slopes_handling.ramp_25.slope_deg, 25);
  assert.equal(PROVING_ZONES.slopes_handling.turning_apron.id, 'turning_apron');
  assert.equal(PROVING_ZONES.dig_bank.regolith_bank.material, 'regolith');
  assert.equal(PROVING_ZONES.dig_bank.ice_bank.material, 'ice');

  const a = createProvingGroundSite();
  const b = createProvingGroundSite();

  assert.equal(a.siteId, 'proving_ground');
  assert.equal(a.courseVersion, PROVING_COURSE_VERSION);
  assert.equal(a.bounds, PROVING_BOUNDS);
  assert.equal(a.zones, PROVING_ZONES);

  // Stage-1 client field compatibility (client/src/scenes/mars/rocks.js).
  assert.equal(typeof a.field.H, 'function');
  assert.equal(typeof a.field.heightAt, 'function');
  assert.equal(a.field.polar, false);
  assert.deepEqual(a.field.cfg.wind, [0.8, 0.6]);
  assert.equal(a.field.H(15, 1.5), a.heightAt(15, 1.5));

  // Determinism across two independent site creations.
  assert.deepEqual(a.summary(), b.summary());
  assert.deepEqual(a.summary(), getProvingCourseSummary());
  assert.deepEqual(a.rocks, b.rocks);

  for (let z = -30; z <= 30; z += 3) {
    for (let x = -30; x <= 30; x += 3) {
      assert.equal(a.virginHeightAt(x, z), b.virginHeightAt(x, z), `virginHeightAt(${x},${z})`);
      assert.equal(a.heightAt(x, z), b.heightAt(x, z), `heightAt(${x},${z})`);
      assert.equal(a.materialAt(x, z), b.materialAt(x, z), `materialAt(${x},${z})`);
    }
  }

  const patchA = a.extractPatch();
  const patchB = b.extractPatch();
  assert.deepEqual(patchA, patchB);
});

test('extractPatch produces exact 257x257 0.25 m 64x64 m Stage 1 physics patch', () => {
  const site = createProvingGroundSite();
  const patch = site.extractPatch();

  assert.equal(patch.site, 'proving_ground');
  assert.deepEqual(patch.origin, [0, 0]);
  assert.equal(patch.half_extent_m, 32);
  assert.equal(patch.step_m, 0.25);
  assert.equal(patch.grid, 257);
  assert.equal(patch.heights.length, 257 * 257);
  assert.ok(patch.heights.every(Number.isFinite));
  assert.deepEqual(patch.voxel_boxes, []);
});

test('settle pad and handling apron are flat y = 0', () => {
  const site = createProvingGroundSite();

  // Settle pad: x in [-10, 8], z in [-10, 10]
  for (let z = -10; z <= 10; z += 1) {
    for (let x = -10; x <= 8; x += 1) {
      assert.ok(Math.abs(site.heightAt(x, z)) < 1e-4, `settle_pad (${x}, ${z}) = ${site.heightAt(x, z)}`);
      assert.equal(site.materialAt(x, z), 'regolith');
    }
  }
  assert.equal(site.heightAt(0, 0), 0);

  // Turning / handling apron: x in [-12, 12], z in [-28, -11]
  for (let z = -28; z <= -11; z += 1) {
    for (let x = -12; x <= 12; x += 1) {
      assert.ok(Math.abs(site.heightAt(x, z)) < 1e-4, `turning_apron (${x}, ${z}) = ${site.heightAt(x, z)}`);
    }
  }
});

test('boulders & moguls zone: cross-axle asymmetry, washboard ripples, and 10-30 cm rock colliders', () => {
  const site = createProvingGroundSite();
  const patch = site.extractPatch();

  // Cross-axle height asymmetry across the mogul field (x in [11.5, 21.5]).
  let maxAsym = 0;
  let asymCount = 0;
  for (let x = 11.5; x <= 21.5; x += 0.5) {
    const hL = site.heightAt(x, -1.5);
    const hR = site.heightAt(x, 1.5);
    const diff = Math.abs(hL - hR);
    if (diff > 0.05) asymCount++;
    if (diff > maxAsym) maxAsym = diff;
    // Opposite phase: hL and hR should be exact negatives at z = +-1.5.
    assert.ok(Math.abs(hL + hR) < 1e-6, `opposite phase at x=${x}: ${hL} vs ${hR}`);
  }
  assert.ok(asymCount >= 12, `expected cross-axle asymmetry across moguls, got ${asymCount}`);
  assert.ok(maxAsym > 0.28 && maxAsym <= 0.33, `expected ~0.32 m peak-to-peak asymmetry, got ${maxAsym}`);

  // Smooth edge taper back to 0 at mogul/washboard boundaries.
  assert.equal(site.heightAt(10, 1.5), 0);
  assert.equal(site.heightAt(23, 1.5), 0);
  assert.equal(site.heightAt(27.5, 0), 0);
  assert.equal(site.heightAt(16, -5), 0);
  assert.equal(site.heightAt(16, 5), 0);

  // Washboard ripples present in x in [23, 27.5].
  let washMin = Infinity, washMax = -Infinity;
  for (let x = 23.5; x <= 27.0; x += 0.1) {
    const y = site.heightAt(x, 0);
    if (y < washMin) washMin = y;
    if (y > washMax) washMax = y;
  }
  assert.ok(washMax > 0.045 && washMin < -0.045, `washboard range [${washMin}, ${washMax}]`);

  // Deterministic rock set: 28-40 rocks, 10-30 cm radius, clear of [7, 0] spawn by >= 2.0 m.
  assert.ok(site.rocks.length >= 28 && site.rocks.length <= 40, `rock count ${site.rocks.length}`);
  assert.equal(patch.rocks.length, site.rocks.length, 'every proving stone should appear in patch.rocks');

  let corridorRocks = 0;
  for (const r of site.rocks) {
    assert.ok(r.x >= 9.5 && r.x <= 26.5, `rock x=${r.x}`);
    assert.ok(r.z >= -7 && r.z <= 7, `rock z=${r.z}`);
    assert.ok(Math.abs(r.x) <= 30 && Math.abs(r.z) <= 30, 'inside [-30, 30]');
    assert.ok(Math.hypot(r.x - 7, r.z) >= 2.0, 'spawn [7, 0] clear within 2.0 m');
    assert.ok(r.rad >= 0.10 && r.rad <= 0.30, `rad ${r.rad}`);
    assert.ok(stoneRadius(r) >= 0.10 && stoneRadius(r) <= 0.30, `stoneRadius ${stoneRadius(r)}`);
    assert.equal(r.kind, 0);
    assert.ok(r.sink >= 0.10 && r.sink <= 0.35, `sink ${r.sink}`);
    const protrusion = (0.72 - r.sink) * r.sy;
    assert.ok(protrusion >= 0.10 && protrusion <= 0.30, `protrusion ${protrusion.toFixed(3)} m`);
    assert.ok(r.col >= 0 && r.col <= 3);
    if (Math.abs(r.z) <= 2.5) corridorRocks++;
  }
  assert.ok(corridorRocks >= 12, `corridor rocks ${corridorRocks}`);

  // Stage-1 stones.scatter contract: Tier 0 populated, Tiers 1 & 2 empty, shallow copies returned.
  assert.deepEqual(site.stones.scatter(1, 0, 0), []);
  assert.deepEqual(site.stones.scatter(2, 0, 0), []);
  const tileSample = site.stones.scatter(0, 0, 0);
  assert.ok(tileSample.length > 0);
  tileSample[0].hide = true;
  assert.equal(site.stones.scatter(0, 0, 0)[0].hide, undefined, 'scatter returns fresh copies');
  assert.ok(site.stones.obstacles(9, -7, 27, 7, 0.10).length === site.rocks.length);
  assert.equal(site.stones.obstacles(9, -7, 27, 7, 0.8).length, 0);
  site.stones.forget();

  // Verify patch.rocks collider schema.
  for (const k of patch.rocks) {
    assert.equal(k.pos.length, 3);
    assert.ok(k.pos.every(Number.isFinite));
    assert.equal(k.radii.length, 3);
    assert.ok(k.radii.every((v) => Number.isFinite(v) && v > 0.05 && v < 0.35));
    assert.equal(k.euler_xyz.length, 3);
    assert.ok(k.euler_xyz.every(Number.isFinite));
    assert.equal(k.kind, 0);
    assert.equal(k.material, 'rock');
  }
});

test('15 deg and 25 deg ramps reach exact target slopes, plateaus, and smooth side batters', () => {
  const site = createProvingGroundSite();
  const dx = 0.25;

  // 15 deg ramp: rises x from -12 to -22 (constant slope across [-21, -13]), flat plateau [-28, -23].
  for (let x = -21; x <= -13; x += 1) {
    const slope = (site.heightAt(x - dx, -6) - site.heightAt(x + dx, -6)) / (2 * dx);
    const deg = Math.atan(slope) * DEG;
    assert.ok(Math.abs(deg - 15) < 0.5, `ramp_15 slope at x=${x}: ${deg.toFixed(3)} deg`);
  }
  const expectedPlateau15 = 10 * Math.tan(15 * Math.PI / 180);
  for (let x = -28; x <= -23; x += 1) {
    const h = site.heightAt(x, -6);
    assert.ok(Math.abs(h - expectedPlateau15) < 0.02, `ramp_15 plateau at x=${x}: ${h}`);
  }
  assert.equal(site.materialAt(-18, -6), 'regolith');
  assert.equal(site.materialAt(-20, -10.2), 'rock');
  assert.equal(site.heightAt(-20, -11.0), 0);
  assert.equal(site.heightAt(-20, -0.5), 0);

  // 25 deg ramp: rises x from -12 to -20 (constant slope across [-19, -13]), flat plateau [-28, -21].
  for (let x = -19; x <= -13; x += 1) {
    const slope = (site.heightAt(x - dx, 6) - site.heightAt(x + dx, 6)) / (2 * dx);
    const deg = Math.atan(slope) * DEG;
    assert.ok(Math.abs(deg - 25) < 0.5, `ramp_25 slope at x=${x}: ${deg.toFixed(3)} deg`);
  }
  const expectedPlateau25 = 8 * Math.tan(25 * Math.PI / 180);
  for (let x = -28; x <= -21; x += 1) {
    const h = site.heightAt(x, 6);
    assert.ok(Math.abs(h - expectedPlateau25) < 0.02, `ramp_25 plateau at x=${x}: ${h}`);
  }
  assert.equal(site.materialAt(-16, 6), 'regolith');
  assert.equal(site.materialAt(-20, 1.5), 'rock');
  assert.equal(site.heightAt(-20, 0.5), 0);
  assert.equal(site.heightAt(-20, 11.5), 0);

  // Both ramp spawns start on flat y = 0.
  assert.equal(site.heightAt(-9, -6), 0);
  assert.equal(site.heightAt(-9, 6), 0);
  // Flat alley between the two ramps.
  assert.equal(site.heightAt(-20, 0), 0);
});

test('SDF dig banks: slumped ~35 deg regolith bank, steep cohesive ice cliff with 3D overhang, and valid outward SDF meshes', () => {
  const site = createProvingGroundSite();
  const patch = site.extractPatch();
  const stats = site.voxels.stats();

  // Compact edited SDF footprint well within Stage 1 & MuJoCo budgets.
  assert.ok(stats.columns >= 4 && stats.columns <= 6, `edited columns: ${stats.columns}`);
  assert.ok(stats.chunks >= 4 && stats.chunks <= 12, `edited chunks: ${stats.chunks}`);
  assert.ok(patch.sdf_meshes.length > 0 && patch.sdf_meshes.length <= 32, `sdf_meshes: ${patch.sdf_meshes.length}`);
  assert.ok(patch.sdf_masked_columns.length >= 4 && patch.sdf_masked_columns.length <= 6);

  // 1. Regolith bank: approaches flat at spawn [-4, 13], rises to ~1.6 m, front face slumped at ~25-42 deg.
  assert.equal(site.heightAt(-4, 13.0), 0);
  assert.equal(site.materialAt(-4, 18.0), 'regolith');
  let regPeak = 0;
  for (let z = 16.0; z <= 21.0; z += 0.25) {
    const h = site.heightAt(-4, z);
    if (h > regPeak) regPeak = h;
  }
  assert.ok(regPeak >= 1.35 && regPeak <= 1.85, `regolith bank peak ${regPeak}`);

  const frontSlopesDeg = [];
  for (let z = 17.0; z <= 18.5; z += 0.25) {
    const dz = 0.25;
    const dh = site.heightAt(-4, z + dz) - site.heightAt(-4, z);
    frontSlopesDeg.push(Math.atan(dh / dz) * DEG);
  }
  const meanRegSlope = frontSlopesDeg.reduce((a, b) => a + b, 0) / frontSlopesDeg.length;
  assert.ok(meanRegSlope >= 25 && meanRegSlope <= 42, `regolith bank mean slope ${meanRegSlope.toFixed(2)} deg`);
  for (const deg of frontSlopesDeg) {
    assert.ok(deg >= 25 && deg <= 42, `regolith bank step slope ${deg.toFixed(2)} deg`);
  }

  // 2. Ice cliff: cohesive ICE over ICE_CEMENTED base, steep cliff (> 60 deg), true 3D overhang (air under solid ice).
  assert.equal(site.heightAt(8, 13.0), 0);
  assert.equal(site.materialAt(8, 18.0), 'ice');
  const iceTop = site.heightAt(8, 18.0);
  assert.ok(iceTop >= 2.0 && iceTop <= 2.4, `ice cliff top ${iceTop}`);

  // Steep front cliff wall (> 60 deg): rises > 1.8 m across 0.5 m around z = 16.5.
  const iceWallRise = site.heightAt(8, 16.75) - site.heightAt(8, 16.25);
  const iceWallDeg = Math.atan(iceWallRise / 0.5) * DEG;
  assert.ok(iceWallDeg > 60, `ice cliff steepness ${iceWallDeg.toFixed(1)} deg`);

  // True 3D overhang via continuous voxels.sdfAt at x = 8, z = 16.75:
  // air underneath (y = 0.625), solid ice above (y = 1.625), air above top (y = 2.6).
  assert.ok(site.voxels.sdfAt(8.0, 0.625, 16.75) > 0.05, `expected air inside undercut, got ${site.voxels.sdfAt(8.0, 0.625, 16.75)}`);
  assert.ok(site.voxels.sdfAt(8.0, 1.625, 16.75) < -0.05, `expected solid ice overhang roof, got ${site.voxels.sdfAt(8.0, 1.625, 16.75)}`);
  assert.ok(site.voxels.sdfAt(8.0, 2.6, 16.75) > 0.05, `expected air above ice cliff, got ${site.voxels.sdfAt(8.0, 2.6, 16.75)}`);
  // Material verification: ICE_CEMENTED base inside cliff, ICE upper wall.
  assert.equal(site.voxels.getVoxel(32, 2, 72), VOXEL_MAT.ICE_CEMENTED); // (8, 0.5, 18)
  assert.equal(site.voxels.getVoxel(32, 6, 72), VOXEL_MAT.ICE);          // (8, 1.5, 18)

  // 3. Every SDF mesh in patch.sdf_meshes has valid indices and outward-facing triangles.
  const masked = new Set(patch.sdf_masked_columns.map(([cx, cz]) => `${cx},${cz}`));
  let totalFaces = 0;
  let flippedFaces = 0;
  const materialHints = new Set();

  for (const m of patch.sdf_meshes) {
    const [cx, cy, cz] = m.key.split(',').map(Number);
    assert.ok(masked.has(`${cx},${cz}`), `mesh ${m.key} must belong to masked column`);
    assert.deepEqual(m.origin, [cx * 4, cy * 4, cz * 4]);
    assert.equal(m.vertices.length % 3, 0);
    assert.equal(m.faces.length % 3, 0);
    assert.ok(m.faces.length > 0);
    materialHints.add(m.material_hint);

    const nv = m.vertices.length / 3;
    const vAt = (i) => [
      m.origin[0] + m.vertices[3 * i],
      m.origin[1] + m.vertices[3 * i + 1],
      m.origin[2] + m.vertices[3 * i + 2],
    ];
    for (let f = 0; f < m.faces.length; f += 3) {
      const i0 = m.faces[f], i1 = m.faces[f + 1], i2 = m.faces[f + 2];
      assert.ok(Number.isInteger(i0) && i0 >= 0 && i0 < nv);
      assert.ok(Number.isInteger(i1) && i1 >= 0 && i1 < nv);
      assert.ok(Number.isInteger(i2) && i2 >= 0 && i2 < nv);
      const a = vAt(i0), b = vAt(i1), c = vAt(i2);
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const nrm = [
        u[1] * w[2] - u[2] * w[1],
        u[2] * w[0] - u[0] * w[2],
        u[0] * w[1] - u[1] * w[0],
      ];
      const len = Math.hypot(nrm[0], nrm[1], nrm[2]);
      if (!(len > 1e-9)) continue;
      // Ignore vertical seam skirts hanging below the surface (their vertices sit below y = -0.1).
      const midY = (a[1] + b[1] + c[1]) / 3;
      if (midY < -0.1) continue;
      const mid = [(a[0] + b[0] + c[0]) / 3, midY, (a[2] + b[2] + c[2]) / 3];
      const g = site.voxels.sdfNormalAt(mid[0], mid[1], mid[2]);
      totalFaces++;
      if ((nrm[0] * g[0] + nrm[1] * g[1] + nrm[2] * g[2]) / len < -0.2) flippedFaces++;
    }
  }
  assert.ok(totalFaces > 500, `expected rich SDF surface triangles, got ${totalFaces}`);
  assert.ok(flippedFaces <= totalFaces * 0.02, `${flippedFaces} of ${totalFaces} faces wound inward`);
  assert.ok(materialHints.has('ice'), 'ice cliff mesh must carry ice material_hint');
  assert.ok(materialHints.has('loose') || materialHints.has('regolith'), 'regolith bank mesh must carry regolith/loose material_hint');
});
