import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VOXEL_M, CHUNK_SIZE, CHUNK_VOLUME, CHUNK_WORLD_M, SDF_BAND_M, SDF_SCALE, LEGACY_VOXEL_M, LEGACY_CHUNK_WORLD_M,
  VOXEL_MAT, isSolidVoxel, isLooseVoxel, quantizeSdf, dequantizeSdf,
  materialNameToVoxelId, voxelIdToMaterialName, localIndex, chunkKey, columnKey,
  worldToVoxel, voxelToChunk, encodeChunkRLE, decodeChunkRLE, chunkPayloadVersion, rleToBase64, base64ToRle,
  createVoxelWorld, estimateShapeVoxels,
} from './voxels.js';
import { CELL_M, TILE_CELLS, createGround, GRADED, PAVED } from './ground.js';
import { lattice, terrainProvider, testTerrain } from './sim/terrain.js';

// Slumping stops after 60 ms of real time, finished or not. The clock stands still here, so that every slope is finished.
beforeEach((t) => { t.mock.method(performance, 'now', () => 0); });

const flat = () => createVoxelWorld((x, z) => 0);
const icy = (height = () => 0) => createVoxelWorld({ heightAt: height, materialAt: () => 'ice' });
const groundOf = (options) => createGround(lattice(terrainProvider(testTerrain(options))));
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} vs ${b} (tol ${tol})`);
const S = (m) => Math.round(m / VOXEL_M); // metres on the lattice to a sample index
/** The highest solid sample at or under height h in lattice column (vx, vz). */
function topSolid(world, vx, vz, h) {
  let vy = Math.ceil(h / VOXEL_M);
  while (!isSolidVoxel(world.getVoxel(vx, vy, vz))) vy--;
  return vy;
}

test('constants: 0.25 m samples on the ground.js lattice, 4 m chunks, a 0.5 m Int8 band', () => {
  assert.equal(VOXEL_M, 0.25);
  assert.equal(VOXEL_M, CELL_M);
  assert.equal(CHUNK_SIZE, 16);
  assert.equal(CHUNK_VOLUME, 4096);
  assert.equal(CHUNK_WORLD_M, 4);
  assert.equal(2 * CHUNK_WORLD_M, TILE_CELLS * CELL_M, 'two chunks span one ground tile');
  assert.equal(SDF_BAND_M, 0.5);
  assert.equal(SDF_SCALE, 127);
  assert.equal(LEGACY_VOXEL_M, 0.5);
  assert.equal(LEGACY_CHUNK_WORLD_M, 8);
  assert.ok(Object.isFrozen(VOXEL_MAT));
});

test('quantisation clamps to the band and rounds to 1/254 m', () => {
  assert.equal(quantizeSdf(0), 0);
  assert.equal(quantizeSdf(0.5), 127);
  assert.equal(quantizeSdf(3), 127);
  assert.equal(quantizeSdf(-0.5), -127);
  assert.equal(quantizeSdf(-40), -127);
  assert.equal(quantizeSdf(0.25), 64);
  assert.equal(quantizeSdf(-0.125), -32);
  assert.equal(quantizeSdf(-0.001), 0, 'within half a step of the surface is the surface');
  assert.equal(quantizeSdf(NaN), 127);
  assert.equal(quantizeSdf(-Infinity), -127);
  for (const d of [-0.37, -0.1, 0.02, 0.3]) near(dequantizeSdf(quantizeSdf(d)), d, 0.5 / 254 + 1e-12);
  assert.equal(dequantizeSdf(127), 0.5);
});

test('coordinate helpers', () => {
  assert.equal(localIndex(0, 0, 0), 0);
  assert.equal(localIndex(15, 15, 15), 4095);
  assert.equal(localIndex(1, 2, 3), (2 << 8) | (3 << 4) | 1);
  assert.equal(chunkKey(-1, 2, 3), '-1,2,3');
  assert.equal(columnKey(4, -5), '4,-5');
  assert.deepEqual(worldToVoxel(0.24, -0.01, 1.0), [0, -1, 4]);
  assert.deepEqual(voxelToChunk(15, 16, -1), [0, 1, -1]);
  assert.deepEqual(voxelToChunk(-16, -17, 0), [-1, -2, 0]);
});

test('material names and ids round trip', () => {
  const names = ['unset', 'air', 'dust', 'loose', 'regolith', 'rock', 'ice', 'ice_cemented', 'graded',
    'paved', 'ore_iron', 'ore_silica', 'ore_sulfur', 'concrete'];
  names.forEach((name, id) => {
    assert.equal(materialNameToVoxelId(name), id);
    assert.equal(voxelIdToMaterialName(id), name);
  });
  assert.equal(materialNameToVoxelId('basalt'), VOXEL_MAT.REGOLITH);
  assert.equal(materialNameToVoxelId(VOXEL_MAT.ROCK), VOXEL_MAT.ROCK);
  assert.equal(isSolidVoxel(VOXEL_MAT.UNSET), false);
  assert.equal(isSolidVoxel(VOXEL_MAT.AIR), false);
  assert.equal(isSolidVoxel(VOXEL_MAT.DUST), true);
  assert.equal(isSolidVoxel(VOXEL_MAT.CONCRETE), true);
  for (const id of [VOXEL_MAT.DUST, VOXEL_MAT.LOOSE, VOXEL_MAT.REGOLITH, VOXEL_MAT.GRADED]) assert.ok(isLooseVoxel(id));
  for (const id of [VOXEL_MAT.ICE, VOXEL_MAT.ICE_CEMENTED, VOXEL_MAT.ROCK, VOXEL_MAT.CONCRETE, VOXEL_MAT.PAVED, VOXEL_MAT.ORE_IRON]) {
    assert.ok(!isLooseVoxel(id));
  }
});

test('the virgin field follows the heightfield and the surface material in layers', () => {
  const world = createVoxelWorld({ heightAt: () => 1.1, materialAt: (x) => (x < 0 ? 'ice' : 'dust') });
  // Column at x = 0, surface dust at 1.1 m.
  assert.equal(world.virginVoxel(0, 5, 0), VOXEL_MAT.AIR); // 1.25
  assert.equal(world.virginVoxel(0, 4, 0), VOXEL_MAT.DUST); // 1.0, 0.1 down
  assert.equal(world.virginVoxel(0, 2, 0), VOXEL_MAT.REGOLITH); // 0.6 down
  assert.equal(world.virginVoxel(0, -3, 0), VOXEL_MAT.REGOLITH); // 1.85 down
  assert.equal(world.virginVoxel(0, -4, 0), VOXEL_MAT.ROCK); // 2.1 down
  assert.equal(world.virginVoxel(-1, 4, 0), VOXEL_MAT.ICE);
  assert.equal(world.virginVoxel(-1, -40, 0), VOXEL_MAT.ICE, 'ice stays ice all the way down');
  assert.equal(world.getVoxel(0, 4, 0), VOXEL_MAT.DUST);
  assert.equal(world.virginHeightAt(3, 3), 1.1);
  near(world.virginSdf(0, 4, 0), -0.1, 0.002);
  near(world.virginSdf(0, 5, 0), 0.15, 0.002);
  assert.equal(world.virginSdf(0, 40, 0), 0.5, 'clamped to the band');
  assert.equal(world.sampleSdf(0, 4, 0), world.virginSdf(0, 4, 0));
  assert.equal(world.sampleMaterial(0, -4, 0), VOXEL_MAT.ROCK);
  assert.equal(world.surfaceMaterialAt(0.3, 0.3), VOXEL_MAT.DUST);
  assert.equal(world.surfaceMaterialAt(-2, 0), VOXEL_MAT.ICE);
  // A function terrain with options.materialAt.
  const rocky = createVoxelWorld(() => 0, { materialAt: () => 'rock' });
  assert.equal(rocky.virginVoxel(0, -1, 0), VOXEL_MAT.ROCK);
  assert.equal(rocky.virginVoxel(0, -12, 0), VOXEL_MAT.ROCK);
});

test('sdfAt is trilinear and sub-sample accurate; sdfNormalAt points into the air', () => {
  const world = createVoxelWorld((x, z) => 0.3 + 0.2 * x);
  near(world.sdfAt(1.1, 0.9, 0.4), 0.9 - (0.3 + 0.22), 0.004);
  near(world.sdfAt(0.6, 0.5, 2.2), 0.5 - 0.42, 0.004);
  const n = world.sdfNormalAt(1.1, 0.52, 0.4);
  near(Math.hypot(...n), 1, 1e-9);
  // The vertical-distance field of a plane rising 0.2 per metre: gradient (-0.2, 1, 0).
  near(n[0], -0.2 / Math.hypot(0.2, 1), 0.01);
  near(n[1], 1 / Math.hypot(0.2, 1), 0.01);
  near(n[2], 0, 1e-6);
  // Into a dug cavity the normal points to its centre.
  const cave = flat();
  cave.digRegion({ shape: 'sphere', center: [10, -4, 10], radius: 1 });
  const wall = cave.sdfNormalAt(11, -4, 10);
  assert.ok(wall[0] < -0.95, 'cavity wall faces the cavity: ' + wall);
  near(cave.sdfAt(11, -4, 10), 0, 0.03);
  near(cave.sdfAt(10, -4, 10), 0.5, 1e-9);
});

test('columnSurfaceY finds the zero crossing between samples', () => {
  const world = createVoxelWorld((x, z) => 0.37 + 0.11 * Math.sin(x) + 0.05 * z);
  assert.equal(world.columnSurfaceY(1.3, 0.7), world.virginHeightAt(1.3, 0.7), 'no edits: the virgin height');
  // A far-away edit in the same chunk column makes the field the source.
  world.digVoxel(15, -20, 15);
  for (const [x, z] of [[0, 0], [1.3, 0.7], [0.25, 2.5], [3.1, 3.9]]) {
    near(world.columnSurfaceY(x, z), world.virginHeightAt(x, z), 0.01, `at ${x},${z}`);
  }
  // A flat pad cut to 0.13 m reads 0.13, not a sample height.
  const pad = flat();
  pad.digRegion({ shape: 'box', min: [-2, 0.13 - 3, -2], max: [6, 0.13 + 3, 6], slump: false });
  pad.placeRegion({ shape: 'box', min: [-2, -3, -2], max: [6, 0.13, 6], material: 'rock' });
  near(pad.columnSurfaceY(2, 2), 0.13, 0.005);
  near(pad.columnSurfaceY(2.1, 1.9), 0.13, 0.005);
});

test('an untouched world holds no chunks; edits make chunks and undoing them drops them', () => {
  const world = flat();
  for (let i = 0; i < 1000; i++) world.getVoxel(i, -i, i * 3);
  assert.deepEqual([world.stats().chunks, world.stats().columns, world.stats().editedVoxels], [0, 0, 0]);
  assert.equal(world.chunkEntries().length, 0);

  const r = world.setVoxel(3, -1, 3, VOXEL_MAT.AIR);
  assert.equal(r.changed, true);
  assert.equal(r.prev, VOXEL_MAT.REGOLITH);
  assert.equal(r.next, VOXEL_MAT.AIR);
  assert.equal(r.key, '0,-1,0');
  assert.equal(world.getOverride(3, -1, 3), VOXEL_MAT.AIR);
  assert.equal(world.getOverride(5, -1, 3), 0);
  assert.equal(world.stats().chunks, 1);
  assert.equal(world.hasEditsInColumn(0, 0), true);
  const chunk = world.getChunk(0, -1, 0);
  assert.ok(chunk.sdf instanceof Int8Array && chunk.data instanceof Uint8Array);
  assert.equal(chunk.key, '0,-1,0');
  const rev = chunk.rev;

  world.setVoxel(4, -1, 3, VOXEL_MAT.AIR);
  assert.ok(world.getChunk(0, -1, 0).rev > rev);
  assert.equal(world.getChunk(0, -1, 0).editCount, 2);
  assert.equal(world.setVoxel(4, -1, 3, VOXEL_MAT.AIR).changed, false, 'the same value again changes nothing');

  // Putting the virgin material back restores the virgin sample; the last one drops the chunk.
  world.setVoxel(3, -1, 3, VOXEL_MAT.REGOLITH);
  assert.equal(world.getOverride(3, -1, 3), 0);
  assert.equal(world.stats().chunks, 1);
  world.placeVoxel(4, -1, 3, 'regolith');
  assert.equal(world.stats().chunks, 0);
  assert.equal(world.hasEditsInColumn(0, 0), false);
  assert.deepEqual(world.activeColumns(), []);
});

test('digVoxel and placeVoxel work one 0.25 m sample at a time', () => {
  const world = flat();
  const dug = world.digVoxel(0, -1, 0);
  assert.deepEqual(dug, { removed: true, material: 'regolith', volume_m3: 0.015625, chunkKey: '0,-1,0' });
  assert.equal(world.digVoxel(0, -1, 0).removed, false);
  assert.equal(world.digVoxel(0, 5, 0).removed, false);

  const placed = world.placeVoxel(0, 1, 0, 'concrete');
  assert.equal(placed.placed, true);
  assert.equal(placed.material, 'concrete');
  assert.ok(placed.volume_m3 > 0.01);
  assert.equal(world.getVoxel(0, 1, 0), VOXEL_MAT.CONCRETE);
  // Solid ground is not overwritten unless asked.
  assert.equal(world.placeVoxel(0, -4, 0, VOXEL_MAT.ORE_IRON).placed, false);
  assert.equal(world.placeVoxel(0, -4, 0, VOXEL_MAT.ORE_IRON, { overwrite: true }).placed, true);
  assert.equal(world.getVoxel(0, -4, 0), VOXEL_MAT.ORE_IRON);
  // Air is not a thing one places.
  assert.equal(world.placeVoxel(0, 3, 0, VOXEL_MAT.AIR).placed, false);
});

test('a 1 m sphere dug below ground reports its volume and opens a smooth cavity', () => {
  const world = flat();
  const cave = world.digRegion({ shape: 'sphere', center: [10, -4, 10], radius: 1 });
  const exact = 4 / 3 * Math.PI;
  assert.ok(Math.abs(cave.volume_m3 - exact) / exact < 0.1, 'volume ' + cave.volume_m3);
  assert.ok(Math.abs(Object.values(cave.materials).reduce((a, b) => a + b, 0) - cave.volume_m3) < 1e-9);
  assert.ok(cave.materials.rock > 0.9 * cave.volume_m3, '4 m down is rock');
  assert.ok(cave.removedCount > 0.8 * exact / VOXEL_M ** 3 && cave.removedCount < 1.2 * exact / VOXEL_M ** 3, 'samples ' + cave.removedCount);
  assert.equal(cave.slumped_m3, undefined, 'rock does not slump');
  assert.equal(world.getVoxel(S(10), S(-4), S(10)), VOXEL_MAT.AIR);
  assert.equal(world.getVoxel(S(10), S(-2.75), S(10)), VOXEL_MAT.ROCK, 'roof');
  assert.equal(world.columnSurfaceY(10, 10), 0, 'the ground over it is untouched');
  assert.ok(cave.bounds[0] <= 9 && cave.bounds[3] >= 11);
  // Shape estimates count 0.25 m samples.
  assert.ok(estimateShapeVoxels({ shape: 'sphere', center: [0, 0, 0], radius: 1 }) >= cave.removedCount);
  assert.equal(estimateShapeVoxels({ shape: 'box', min: [0, 0, 0], max: [1, 1, 1] }), 125);
  assert.equal(estimateShapeVoxels({ shape: 'voxels', list: [[0, 0, 0], [1, 0, 0]] }), 2);
  assert.equal(estimateShapeVoxels(null), Infinity);
});

test('ice holds a deep pit with vertical walls', () => {
  const world = icy();
  const pit = world.digRegion({ shape: 'box', min: [0, -8, 0], max: [3, 0, 3] });
  near(pit.volume_m3, 72, 72 * 0.05, 'volume');
  assert.deepEqual(Object.keys(pit.materials), ['ice']);
  assert.equal(pit.slumped_m3, undefined);
  near(world.columnSurfaceY(1.5, 1.5), -8, 0.01, 'floor');
  near(world.columnSurfaceY(0.25, 1.5), -8, 0.01, 'floor at the wall foot');
  near(world.columnSurfaceY(-0.25, 1.5), 0, 0.01, 'the wall top a sample away');
  assert.equal(world.getVoxel(S(-0.25), S(-6), S(1.5)), VOXEL_MAT.ICE, 'the wall');
  assert.equal(world.getVoxel(S(0.25), S(-6), S(1.5)), VOXEL_MAT.AIR);
  assert.equal(world.columnSurfaceY(100, 100), 0);
});

test('ice keeps a tunnel under its roof and an undercut overhang', () => {
  const world = icy();
  // A tunnel 3 m down, 1 m high, running 10 m along x.
  const tunnel = world.digRegion({ shape: 'box', min: [0, -4, 0], max: [10, -3, 1] });
  near(tunnel.volume_m3, 10, 1);
  for (let vx = S(0.5); vx <= S(9.5); vx++) {
    assert.equal(world.getVoxel(vx, S(-3.5), S(0.5)), VOXEL_MAT.AIR);
    assert.equal(world.getVoxel(vx, S(-2.5), S(0.5)), VOXEL_MAT.ICE, 'roof stays');
    assert.equal(world.getVoxel(vx, S(-0.25), S(0.5)), VOXEL_MAT.ICE, 'surface stays');
    assert.equal(world.getVoxel(vx, S(-4.5), S(0.5)), VOXEL_MAT.ICE, 'floor stays');
  }
  // Solid above air above solid in one column; the surface is the ground's.
  near(world.columnSurfaceY(2, 0.5), 0, 0.005);
  assert.deepEqual([...new Set(world.activeColumns().map((c) => c.cx))].sort((a, b) => a - b), [-1, 0, 1, 2]);

  // An ice cliff with its foot carved out.
  const cliff = icy((x) => (x < 0 ? 6 : 0));
  cliff.digRegion({ shape: 'cylinder', x: -0.5, z: 0.25, radius: 1.2, y0: 0, y1: 2 });
  assert.equal(cliff.getVoxel(S(-1), S(1), S(0.25)), VOXEL_MAT.AIR, 'undercut');
  assert.equal(cliff.getVoxel(S(-1), S(4), S(0.25)), VOXEL_MAT.ICE, 'overhang above the undercut');
  near(cliff.columnSurfaceY(-1, 0.25), 6, 0.01);
  // A strip trench and a list of samples.
  const trench = cliff.digRegion({ shape: 'strip', x: 2, z: 2, x2: 6, z2: 2, radius: 0.5, y0: -1.5, y1: 0 });
  near(trench.volume_m3, 1.5 * (4 + Math.PI * 0.25), 1.2);
  assert.equal(cliff.digRegion({ shape: 'voxels', list: [[200, -1, 200], [200, -2, 200], [200, 4, 200]] }).removedCount, 2);
  assert.throws(() => cliff.digRegion({ shape: 'torus' }), /unknown shape/);
});

test('loose regolith slumps to about 35 degrees and keeps its volume nearby', () => {
  const world = flat();
  const pit = world.digRegion({ shape: 'cylinder', x: 0, z: 0, radius: 1, y0: -1.5, y1: 1 });
  near(pit.volume_m3, Math.PI * 1.5, 0.3);
  assert.ok(pit.slumped_m3 > 0.5, 'soil ran: ' + pit.slumped_m3);
  // The radial profile: no vertical wall left, the steepest stretch near the angle of repose.
  const profile = [];
  for (let x = 0; x <= 4; x += VOXEL_M) profile.push(world.columnSurfaceY(x, 0));
  let steepest = 0;
  for (let i = 1; i < profile.length; i++) steepest = Math.max(steepest, Math.atan2(profile[i] - profile[i - 1], VOXEL_M) * 180 / Math.PI);
  assert.ok(steepest > 27 && steepest < 43, `steepest ${steepest.toFixed(1)} deg: ${profile.map((h) => h.toFixed(2))}`);
  assert.ok(profile[0] < -0.8, 'still a pit: ' + profile[0]);
  assert.ok(profile[4] > -1.2, 'the old 1.5 m wall has run down: ' + profile[4]);
  // Volume: the dent in the surface is what was dug, give or take.
  let dent = 0;
  for (let x = -6; x <= 6; x += VOXEL_M) for (let z = -6; z <= 6; z += VOXEL_M) dent -= world.columnSurfaceY(x, z) * VOXEL_M * VOXEL_M;
  near(dent, pit.volume_m3, pit.volume_m3 * 0.1, 'dent');
  assert.equal(world.columnSurfaceY(9, 0), 0, 'beyond the slump nothing moved');

  // A tunnel with a loose roof falls in: no solid stands over air in its columns.
  const shallow = flat();
  shallow.digRegion({ shape: 'box', min: [0, -1.25, 0], max: [4, -0.75, 1] });
  for (let vx = S(0.5); vx <= S(3.5); vx++) {
    let seenAir = false, overhang = false;
    for (let vy = S(-2); vy <= S(0.5); vy++) {
      const solid = isSolidVoxel(shallow.getVoxel(vx, vy, S(0.5)));
      if (!solid) seenAir = true;
      else if (seenAir) overhang = true;
    }
    assert.ok(!overhang, 'loose roof collapsed at vx ' + vx);
  }
  assert.ok(shallow.columnSurfaceY(2, 0.5) < -0.1, 'the ground sank over it');
});

/** Surface heights along +x at z, skipping lattice columns that lie on the given wall planes. */
function profile(world, z, x0, x1, skip = []) {
  const out = [];
  for (let x = x0; x <= x1 + 1e-9; x += VOXEL_M) if (!skip.some((p) => Math.abs(p - x) < 1e-6)) out.push([x, world.columnSurfaceY(x, z)]);
  return out;
}
/** Every stretch steeper than 40 degrees must be a cohesive face (rock or ice under the upper edge). */
function assertRepose(world, z, points, label) {
  let steepest = 0;
  for (let i = 1; i < points.length; i++) {
    const [xa, ha] = points[i - 1], [xb, hb] = points[i];
    const deg = Math.atan2(Math.abs(hb - ha), xb - xa) * 180 / Math.PI;
    if (deg <= 40) { steepest = Math.max(steepest, deg); continue; }
    const [xu, hu] = ha > hb ? [xa, ha] : [xb, hb];
    const below = world.getVoxel(S(xu), Math.floor((hu - 0.3) / VOXEL_M), S(z));
    assert.ok(!isLooseVoxel(below), `${label}: ${deg.toFixed(1)} deg of loose ${voxelIdToMaterialName(below)} at x ${xu}: ${points.map((p) => p[1].toFixed(2))}`);
  }
  return steepest;
}

test('deep pits in regolith: loose soil runs on over the rock below, only rock stands steep', () => {
  // Rock begins 2 m down. A 3 m sphere and a 3 m deep box both cut into it.
  const sphere = flat();
  const s1 = sphere.digRegion({ shape: 'sphere', center: [100, 0, 100], radius: 3 });
  assert.ok(s1.slumped_m3 > 5);
  const sp = profile(sphere, 100, 94, 100);
  const st1 = assertRepose(sphere, 100, sp, 'sphere');
  assert.ok(st1 > 30, 'still a slope at repose: ' + st1);
  const box = flat();
  const b1 = box.digRegion({ shape: 'box', min: [97, -3, 97], max: [103, 0.5, 103] });
  assert.ok(b1.slumped_m3 > 10);
  // Columns exactly on the cut planes read the rock face itself; they are skipped.
  const bp = profile(box, 100, 92, 100, [97, 103]);
  assertRepose(box, 100, bp, 'box');
  near(box.columnSurfaceY(100, 100), -3, 0.05, 'the middle of the floor');
  // The 1 m step the old pass left against the rock wall is gone.
  assert.ok(box.columnSurfaceY(97.25, 100) > -2, 'spoil leans on the rock: ' + box.columnSurfaceY(97.25, 100));

  // Ice holds its walls even when deep.
  const ice = icy();
  ice.digRegion({ shape: 'box', min: [97, -3, 97], max: [103, 0.5, 103] });
  near(ice.columnSurfaceY(97.25, 100), -3, 0.01);
  near(ice.columnSurfaceY(96.75, 100), 0, 0.01);
});

test('wide digs always slump, region tiled where it is large', () => {
  const world = createVoxelWorld({ heightAt: () => 0, materialAt: () => 'loose' });
  const r = world.digRegion({ shape: 'box', min: [95, -4, 95], max: [105, 0.5, 105] });
  assert.ok(r.slumped_m3 > 50, 'slumped ' + r.slumped_m3);
  assertRepose(world, 100, profile(world, 100, 88, 100, [95, 105]), 'wide box');
  // A dig wider than one slump tile (40 m) still slumps all round, with no seam left standing.
  const big = createVoxelWorld({ heightAt: () => 0, materialAt: () => 'loose' });
  const rb = big.digRegion({ shape: 'box', min: [0, -1.5, 0], max: [50, 0.5, 50] });
  assert.ok(rb.slumped_m3 > 50, 'slumped ' + rb.slumped_m3);
  for (const z of [5, 25, 45]) assertRepose(big, z, profile(big, z, -4, 3, [0]), 'big box at z ' + z);
  for (const x of [5, 25, 45]) {
    const pts = [];
    for (let z = -4; z <= 3; z += VOXEL_M) if (Math.abs(z) > 1e-6) pts.push([z, big.columnSurfaceY(x, z)]);
    let steep = 0;
    for (let i = 1; i < pts.length; i++) steep = Math.max(steep, Math.atan2(Math.abs(pts[i][1] - pts[i - 1][1]), pts[i][0] - pts[i - 1][0]) * 180 / Math.PI);
    assert.ok(steep < 40, `big box side at x ${x}: ${steep.toFixed(1)} deg`);
  }
});

test('slumping stays off columns mayChange refuses', () => {
  const calls = [];
  const mayChange = (x0, z0, x1, z1) => {
    calls.push([x0, z0, x1, z1]);
    return x1 <= 1.5; // a neighbour's plot begins at x = 1.5 m
  };
  const world = flat();
  const r = world.digRegion({ shape: 'cylinder', x: 0, z: 0, radius: 1, y0: -1.5, y1: 1 }, { mayChange });
  assert.ok(r.slumped_m3 > 0.5);
  for (const [x0, z0, x1, z1] of calls) assert.ok(x1 > x0 && z1 > z0 && x1 - x0 <= 1 + 1e-9);
  assert.ok(calls.length < 2000, 'cached by block: ' + calls.length);
  for (let x = 1.5; x <= 6; x += VOXEL_M) for (const z of [-0.5, 0, 0.5]) assert.equal(world.columnSurfaceY(x, z), 0, `neighbour column ${x},${z}`);
  assert.ok(world.columnSurfaceY(-1.5, 0) < -0.1, 'own side ran down');
  assert.ok(world.columnSurfaceY(1.25, 0) > -1.5 && world.columnSurfaceY(1.25, 0) < 0, 'the own edge still slumped');
  // Without the option the neighbour's ground moves too.
  const free = flat();
  free.digRegion({ shape: 'cylinder', x: 0, z: 0, radius: 1, y0: -1.5, y1: 1 });
  assert.ok(free.columnSurfaceY(1.75, 0) < -0.05);
});

test('blocks, walls, arches and spoil cones are placed on the ground', () => {
  const world = flat();
  // A wall 4 m long, 0.5 m thick, 2 m high, standing on the surface.
  const wall = world.placeRegion({ shape: 'box', min: [0, 0, 0], max: [4, 2, 0.5], material: 'concrete' });
  near(wall.volume_m3, 4, 0.6);
  assert.ok(wall.placedCount >= 15 * 7);
  assert.equal(world.getVoxel(S(1), S(1), S(0.25)), VOXEL_MAT.CONCRETE);
  near(world.columnSurfaceY(1, 0.25), 2, 0.01);
  // An arch: a box carved through its foot. Concrete does not slump.
  world.digRegion({ shape: 'box', min: [1, 0, 0], max: [3, 1, 0.5] });
  assert.equal(world.getVoxel(S(2), S(0.5), S(0.25)), VOXEL_MAT.AIR);
  assert.equal(world.getVoxel(S(2), S(1.5), S(0.25)), VOXEL_MAT.CONCRETE, 'lintel stays');
  // Placing over the existing wall without overwrite does nothing.
  assert.equal(world.placeRegion({ shape: 'box', min: [0, 1.5, 0], max: [4, 2, 0.5], material: 'rock' }).placedCount, 0);
  assert.ok(world.placeRegion({ shape: 'box', min: [0, 1.5, 0], max: [4, 2, 0.5], material: 'rock', overwrite: true }).placedCount >= 15);
  assert.equal(world.getVoxel(S(1), S(1.75), S(0.25)), VOXEL_MAT.ROCK);
  // Stacked blocks of different materials.
  const stack = world.placeRegion({ shape: 'voxels', list: [[80, 0, 80, 'ore_iron'], [80, 1, 80, VOXEL_MAT.ORE_SULFUR], [80, 2, 80]] });
  assert.equal(stack.placedCount, 3);
  assert.equal(world.getVoxel(80, 2, 80), VOXEL_MAT.LOOSE, 'default material is loose');
  assert.equal(world.getVoxel(80, 1, 80), VOXEL_MAT.ORE_SULFUR);
  assert.equal(world.getVoxel(80, 0, 80), VOXEL_MAT.ORE_IRON);
  // A spoil cone: widest at the base, a point on top.
  const cone = world.placeRegion({ shape: 'cone', x: 40, z: 40, baseY: 0, radius: 3, height: 2 });
  near(cone.volume_m3, Math.PI * 9 * 2 / 3, 2);
  assert.equal(world.getVoxel(S(40), S(1), S(40)), VOXEL_MAT.LOOSE);
  assert.equal(world.getVoxel(S(42.75), S(1), S(40)), VOXEL_MAT.AIR);
  near(world.columnSurfaceY(40, 40), 2, 0.2);
  assert.ok(world.columnSurfaceY(41.5, 40) < world.columnSurfaceY(40.5, 40));
  // A sphere and a cylinder pillar.
  assert.ok(world.placeRegion({ shape: 'sphere', center: [60, 3, 60], radius: 1, material: 'concrete' }).volume_m3 > 3.5);
  const pillar = world.placeRegion({ shape: 'cylinder', x: 70, z: 70, radius: 0.2, y0: 0, y1: 3 });
  assert.ok(pillar.placedCount >= 11);
  assert.equal(world.getVoxel(S(70), S(2.5), S(70)), VOXEL_MAT.LOOSE);
});

test('wire v1 (legacy) and v2 round trip, compress, and reject corrupt input', () => {
  // v1: material bytes only.
  const empty = new Uint8Array(CHUNK_VOLUME);
  const rle = encodeChunkRLE(empty);
  assert.equal(rle[0], 1);
  assert.equal(chunkPayloadVersion(rle), 1);
  assert.equal(rle.length, 1 + 2 * Math.ceil(4096 / 255));
  assert.deepEqual(decodeChunkRLE(rle), { version: 1, data: empty });
  const data = new Uint8Array(CHUNK_VOLUME);
  for (let i = 0; i < 1000; i++) data[i] = VOXEL_MAT.AIR;
  for (let i = 2000; i < 2010; i++) data[i] = i % 3 + 2;
  data[4095] = VOXEL_MAT.CONCRETE;
  const packed = encodeChunkRLE(data);
  assert.ok(packed.length * 20 < CHUNK_VOLUME);
  assert.deepEqual(decodeChunkRLE(packed).data, data);
  const noisy = new Uint8Array(CHUNK_VOLUME).map((_, i) => i & 1);
  assert.equal(encodeChunkRLE(noisy).length, 1 + 2 * 4096);
  assert.deepEqual(decodeChunkRLE(encodeChunkRLE(noisy)).data, noisy);

  // v2: SDF then materials.
  const world = createVoxelWorld((x, z) => 1.3 + 0.1 * x);
  world.digRegion({ shape: 'sphere', center: [2, 1.3, 2], radius: 1.2 });
  world.placeRegion({ shape: 'box', min: [0.5, 1, 3], max: [3, 2.5, 3.5], material: 'concrete' });
  const chunk = world.getChunk(0, 0, 0);
  const v2 = encodeChunkRLE(chunk);
  assert.equal(chunkPayloadVersion(v2), 2);
  const back = decodeChunkRLE(v2);
  assert.equal(back.version, 2);
  assert.ok(back.sdf instanceof Int8Array && back.data instanceof Uint8Array);
  assert.deepEqual(back.sdf, chunk.sdf);
  assert.deepEqual(back.data, chunk.data);
  assert.ok(v2.length < 2 * CHUNK_VOLUME, 'a sloped edited chunk packs: ' + v2.length);
  assert.deepEqual(decodeChunkRLE(encodeChunkRLE({ sdf: chunk.sdf, data: chunk.data })).sdf, chunk.sdf);
  const flatChunk = { sdf: new Int8Array(CHUNK_VOLUME).map((_, i) => ((i >> 8) < 6 ? -127 : 127)), data: new Uint8Array(CHUNK_VOLUME) };
  assert.ok(encodeChunkRLE(flatChunk).length < 100, 'layered field packs into a few runs');

  for (const bytes of [packed, rle, v2, encodeChunkRLE(noisy), new Uint8Array([1, 2, 3]), new Uint8Array([1]), new Uint8Array([])]) {
    const b64 = rleToBase64(bytes);
    assert.match(b64, /^[A-Za-z0-9+/]*={0,2}$/);
    assert.deepEqual(base64ToRle(b64), bytes);
  }
  if (typeof Buffer !== 'undefined') assert.equal(rleToBase64(packed), Buffer.from(packed).toString('base64'));

  assert.throws(() => encodeChunkRLE(new Uint8Array(10)), /expected 4096/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([3, 0, 255])), /version/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, 0])), /truncated/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, 0, 0])), /zero-length/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, 0, 255])), /decoded 255/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, ...Array(34).fill(255)])), /overflow/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([2, 0, 255])), /decoded 255/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([...v2, 0, 1])), /trailing/);
  assert.throws(() => decodeChunkRLE(v2.slice(0, v2.length - 2)), /decoded/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([])), /empty/);
  assert.throws(() => base64ToRle('abc'), /multiple of 4/);
  assert.throws(() => base64ToRle('ab$='), /bad character/);
});

test('chunks export and load as v2, and an empty load deletes', () => {
  const world = flat();
  world.digRegion({ shape: 'box', min: [0.5, -1.5, 0.5], max: [3, 0, 3], slump: false });
  world.placeRegion({ shape: 'box', min: [1, -1.5, 1], max: [1.5, -1, 1.5], material: 'ore_iron' });
  const payload = world.exportChunk(0, -1, 0);
  assert.equal(typeof payload.b64, 'string');
  assert.equal(base64ToRle(payload.b64)[0], 2);
  assert.ok(payload.b64.length < 3000, 'a box edit is small on the wire: ' + payload.b64.length);
  assert.equal(world.exportChunk(5, 5, 5), null);

  const copy = flat();
  const seen = [];
  copy.onChange((touched) => seen.push(...touched));
  const loaded = copy.loadChunk(JSON.parse(JSON.stringify(payload)));
  assert.equal(loaded, copy.getChunk(0, -1, 0));
  assert.deepEqual(copy.getChunk(0, -1, 0).sdf, world.getChunk(0, -1, 0).sdf);
  assert.deepEqual(copy.getChunk(0, -1, 0).data, world.getChunk(0, -1, 0).data);
  assert.equal(copy.getChunk(0, -1, 0).editCount, world.getChunk(0, -1, 0).editCount);
  assert.equal(copy.getChunk(0, -1, 0).rev, payload.rev);
  assert.equal(copy.getVoxel(S(1.25), S(-1.25), S(1.25)), VOXEL_MAT.ORE_IRON);
  assert.deepEqual(seen, ['0,-1,0']);

  // Other payload forms.
  const raw = flat();
  raw.loadChunk({ cx: 0, cy: -1, cz: 0, rle: base64ToRle(payload.b64) });
  assert.deepEqual(raw.getChunk(0, -1, 0).sdf, world.getChunk(0, -1, 0).sdf);
  const src = world.getChunk(0, -1, 0);
  raw.loadChunk({ cx: 1, cy: -1, cz: 1, rev: 4, sdf: Array.from(src.sdf), data: Array.from(src.data) });
  assert.equal(raw.stats().chunks, 2);
  assert.equal(raw.getChunk(1, -1, 1).rev, 4);
  assert.deepEqual(raw.activeColumns().sort((a, b) => a.cx - b.cx), [{ cx: 0, cz: 0, minCy: -1, maxCy: -1 }, { cx: 1, cz: 1, minCy: -1, maxCy: -1 }]);

  // Empty payloads, or a field equal to the virgin one, delete.
  assert.equal(raw.loadChunk({ cx: 1, cy: -1, cz: 1 }), null);
  const virgin = flat();
  virgin.digVoxel(0, -1, 0);
  virgin.setVoxel(0, -1, 0, 'regolith');
  assert.equal(virgin.stats().chunks, 0);
  const virginField = Array.from(src.sdf, (_, i) => Math.round(virgin.virginSdf(i & 15, -16 + (i >> 8), (i >> 4) & 15) * 254));
  assert.equal(raw.loadChunk({ cx: 0, cy: -1, cz: 0, sdf: virginField, data: new Uint8Array(CHUNK_VOLUME) }), null);
  assert.equal(raw.stats().chunks, 0);
  assert.deepEqual(raw.activeColumns(), []);
  assert.throws(() => raw.loadChunk({ cx: 0, cy: 0, cz: 0, sdf: [1, 2], data: [1, 2] }), /holds 2 bytes/);
});

test('legacy v1 chunks (0.5 m, 8 m) load into the right 4 m chunks', () => {
  // Legacy chunk (0, -1, 0) spans x, z 0..8 m and y -8..0 m in 0.5 m voxels.
  const bytes = new Uint8Array(CHUNK_VOLUME);
  for (let ly = 12; ly < 16; ly++) for (let lz = 0; lz < 4; lz++) for (let lx = 0; lx < 4; lx++) bytes[localIndex(lx, ly, lz)] = VOXEL_MAT.AIR;
  bytes[localIndex(1, 11, 1)] = VOXEL_MAT.ORE_IRON; // y -2.5..-2, the pit floor
  bytes[localIndex(12, 15, 12)] = VOXEL_MAT.CONCRETE; // under the ground at x, z 6..6.5
  const b64 = rleToBase64(encodeChunkRLE(bytes));
  const world = flat();
  const seen = [];
  world.onChange((touched) => seen.push(touched));
  const loaded = world.loadChunk({ cx: 0, cy: -1, cz: 0, rev: 7, b64 });
  assert.ok(Array.isArray(loaded));
  assert.equal(seen.length, 1, 'one notification');
  for (const c of loaded) {
    assert.ok([0, 1].includes(c.cx) && [-2, -1].includes(c.cy) && [0, 1].includes(c.cz), 'inside the legacy chunk: ' + c.key);
    assert.equal(c.rev, 7);
  }
  assert.ok(loaded.some((c) => c.key === '0,-1,0'));
  assert.equal(world.getVoxel(S(1), S(-1), S(1)), VOXEL_MAT.AIR, 'the pit');
  assert.equal(world.getVoxel(S(0.75), S(-2.25), S(0.75)), VOXEL_MAT.ORE_IRON);
  assert.equal(world.getVoxel(S(3), S(-1), S(1)), VOXEL_MAT.REGOLITH, 'beside the pit');
  assert.equal(world.getVoxel(S(6.25), S(-0.25), S(6.25)), VOXEL_MAT.CONCRETE);
  near(world.columnSurfaceY(1, 1), -2, 0.2);
  near(world.columnSurfaceY(5, 5), 0, 0.01);
  // Raw legacy bytes load the same way.
  const raw = flat();
  assert.ok(Array.isArray(raw.loadChunk({ cx: 0, cy: -1, cz: 0, rev: 7, data: Array.from(bytes) })));
  assert.deepEqual(raw.chunkEntries().map((c) => c.key).sort(), world.chunkEntries().map((c) => c.key).sort());
  // An all-virgin v1 chunk clears what was there.
  assert.deepEqual(world.loadChunk({ cx: 0, cy: -1, cz: 0, b64: rleToBase64(encodeChunkRLE(new Uint8Array(CHUNK_VOLUME))) }), []);
  assert.equal(world.stats().chunks, 0);
  // Odd legacy content never throws.
  const odd = new Uint8Array(CHUNK_VOLUME).map((_, i) => (i * 7919) % 14);
  assert.doesNotThrow(() => flat().loadChunk({ cx: -3, cy: 2, cz: 5, b64: rleToBase64(encodeChunkRLE(odd)) }));
});

test('chunksInBox, activeColumns, onChange and clear', () => {
  const world = icy();
  const calls = [];
  const off = world.onChange((touched, bounds) => calls.push({ touched, bounds }));
  world.digRegion({ shape: 'box', min: [-3.5, -6, -3.5], max: [7.5, -1, 3.5] });
  assert.equal(calls.length, 1, 'one notification per region');
  const touched = new Set(calls[0].touched);
  assert.equal(touched.size, world.stats().chunks);
  const [x0, y0, z0, x1, y1, z1] = calls[0].bounds;
  assert.ok(x0 <= -3.5 && y0 <= -6 && z0 <= -3.5 && x1 >= 7.5 && y1 >= -1 && z1 >= 3.5);

  const cols = world.activeColumns().sort((a, b) => a.cx - b.cx || a.cz - b.cz);
  assert.deepEqual(cols.map((c) => [c.cx, c.cz]), [[-1, -1], [-1, 0], [0, -1], [0, 0], [1, -1], [1, 0]]);
  assert.deepEqual(cols[0], { cx: -1, cz: -1, minCy: -2, maxCy: -1 });
  assert.equal(world.chunksInBox(0, 0, 3.9, 3.9).length, 2);
  assert.equal(world.chunksInBox(-100, -100, 100, 100).length, world.stats().chunks);
  assert.equal(world.chunksInBox(100, 100, 200, 200).length, 0);
  assert.equal(world.chunksInBox(3.9, 3.9, 0, 0).length, 2, 'corner order does not matter');

  // No change, no call.
  world.digRegion({ shape: 'box', min: [-3.5, -6, -3.5], max: [7.5, -1, 3.5] });
  assert.equal(calls.length, 1);
  world.digVoxel(100, -1, 100);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].touched, ['6,-1,6']);

  world.clear();
  assert.equal(calls.length, 3);
  assert.equal(world.stats().chunks, 0);
  assert.equal(world.stats().columns, 0);
  off();
  world.digVoxel(0, -1, 0);
  assert.equal(calls.length, 3, 'unsubscribed');
});

test('the virgin column cache stays bounded', () => {
  const world = createVoxelWorld(() => 0, { maxCachedColumns: 100 });
  for (let i = 0; i < 1000; i++) world.getVoxel(i, 0, 0);
  assert.ok(world.stats().cachedColumns <= 100);
  assert.equal(world.getVoxel(3, -1, 0), VOXEL_MAT.REGOLITH);
});

// ---- ground.js bites -----------------------------------------------------------
test('applyBite carves what a ground dig took, deeper with each bite, and ground.js is unchanged', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  const before = ground.heightAt(5, 5);
  let last;
  for (let i = 0; i < 6; i++) {
    const bite = { kind: 'dig', x: 5, z: 5, radius: 1.5, depth: 0.35 };
    const result = ground.apply(bite);
    assert.ok(result.volume_m3 > 0);
    last = world.applyBite(bite, ground);
  }
  assert.equal(before, 0);
  const newH = ground.heightAt(5, 5);
  assert.ok(newH < -1.2, 'the pit is deep: ' + newH);
  assert.equal(ground.virginHeightAt(5, 5), 0);
  assert.ok(last.touchedChunks.length >= 1);

  // Every lattice column: samples above the ground surface are air, below solid.
  for (let vx = S(3); vx <= S(7); vx++) for (let vz = S(3); vz <= S(7); vz++) {
    const h = ground.heightAt(vx * VOXEL_M, vz * VOXEL_M);
    for (let vy = S(-2.5); vy <= S(0.5); vy++) {
      const y = vy * VOXEL_M;
      if (Math.abs(y - h) < 0.005) continue;
      assert.equal(isSolidVoxel(world.getVoxel(vx, vy, vz)), y < h, `sample ${vx},${vy},${vz} against ${h}`);
    }
  }
  near(world.columnSurfaceY(5, 5), newH, 0.01);
  near(world.columnSurfaceY(5.1, 4.9), ground.heightAt(5.1, 4.9), 0.03);
  assert.equal(world.hasEditsInColumn(5, 5), false, 'far away nothing changed');
});

test('applyBite fills what a ground dump raised with loose soil, and a fill back to virgin drops the edits', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  const bite = { kind: 'dump', x: 20, z: 20, soil: [0, 3] };
  ground.apply(bite);
  const result = world.applyBite(bite, ground);
  assert.ok(result.placedCount > 0);
  assert.equal(result.removedCount, 0);
  const crown = ground.heightAt(20, 20);
  assert.ok(crown > 0.6, 'a heap: ' + crown);
  assert.equal(world.getVoxel(S(20), S(0.25), S(20)), VOXEL_MAT.LOOSE);
  near(world.columnSurfaceY(20, 20), crown, 0.01);

  // Dust dumped makes dust.
  const dusty = { kind: 'dump', x: 60, z: 20, soil: [3, 0] };
  ground.apply(dusty);
  world.applyBite(dusty, ground);
  assert.equal(world.getVoxel(S(60), S(0.25), S(20)), VOXEL_MAT.DUST);

  // Dig then refill: the column comes back to virgin and the chunks go away.
  const g2 = groundOf();
  const w2 = createVoxelWorld(g2);
  const dig = { kind: 'dig', x: 100, z: 100, radius: 1, depth: 0.35 };
  g2.apply(dig);
  w2.applyBite(dig, g2);
  assert.ok(w2.stats().chunks > 0);
  w2.syncFromGroundTiles(g2.tileRefs(), groundOf());
  assert.equal(w2.stats().chunks, 0, 'restored to virgin');
  // The same for a dump.
  const g3 = groundOf();
  const w3 = createVoxelWorld(g3);
  g3.apply(bite);
  w3.applyBite(bite, g3);
  assert.ok(w3.stats().chunks > 0);
  w3.syncFromGroundTiles(g3.tileRefs(), groundOf());
  assert.equal(w3.stats().chunks, 0, 'dump taken back');
});

test('applyBite marks graded and paved surfaces', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  const pave = { kind: 'pave', rule: 2, x: 0, z: 0, x2: 4, z2: 0, radius: 2, thickness: 0.14 };
  ground.apply(pave);
  assert.equal(ground.materialAt(2, 0), 'paved');
  world.applyBite(pave, ground);
  const h = ground.heightAt(2, 0);
  assert.equal(world.getVoxel(S(2), topSolid(world, S(2), 0, h), 0), VOXEL_MAT.PAVED);
  assert.equal(ground.layersAt(2, 0)[4], PAVED);
  assert.equal(world.surfaceMaterialAt(2, 0), VOXEL_MAT.PAVED);
  // A second sync of a marked ground changes nothing.
  assert.equal(world.syncFromGroundTiles(ground.tileRefs(), ground).touchedChunks.length, 0);

  const bump = (x) => (x > 4 && x < 8 ? 0.15 : 0);
  const g2 = createGround(lattice(terrainProvider(testTerrain({ height: bump, version: 'bump-voxels' }))));
  const w2 = createVoxelWorld(g2);
  const grade = { kind: 'grade', rule: 2, x: 0, z: 0, x2: 12, z2: 0, radius: 1.5, depth: 0.08, plane: [0, 0, 0, 0, 0], tol: 0.03, carry: [0, 0], room: 3, spread_m: 2.75 };
  g2.apply(grade);
  w2.applyBite(grade, g2);
  let marked = 0;
  for (let vx = 0; vx < S(12); vx++) {
    const x = vx * VOXEL_M, cell = g2.layersAt(x, 0);
    if (cell?.[4] !== GRADED || Math.abs(cell[0] - cell[3]) > 0.02) continue;
    assert.equal(w2.getVoxel(vx, topSolid(w2, vx, 0, g2.heightAt(x, 0)), 0), VOXEL_MAT.GRADED);
    marked++;
  }
  assert.ok(marked > 0, 'some of the lane stands graded');
});

test('applyBite without the ground draws the bite from its own numbers', () => {
  const world = flat();
  const dig = world.applyBite({ kind: 'dig', x: 2, z: 2, x2: 6, z2: 2, radius: 1, depth: 1 });
  assert.ok(dig.removedCount > 0);
  assert.equal(world.getVoxel(S(4), S(-0.25), S(2)), VOXEL_MAT.AIR);
  assert.equal(world.getVoxel(S(4), S(-1.75), S(2)), VOXEL_MAT.REGOLITH, 'below the cut');

  const dump = world.applyBite({ kind: 'dump', x: 20, z: 20, soil: [0, 2] });
  assert.ok(dump.placedCount > 0);
  assert.equal(world.getVoxel(S(20), S(0.25), S(20)), VOXEL_MAT.LOOSE);

  const pave = world.applyBite({ kind: 'pave', x: 40, z: 0, x2: 44, z2: 0, radius: 1 });
  assert.equal(world.getVoxel(S(42), -1, 0), VOXEL_MAT.PAVED);
  assert.equal(pave.removedCount, 0);
  const grade = world.applyBite({ kind: 'grade', x: 60, z: 0, radius: 1 });
  assert.equal(world.getVoxel(S(60), -1, 0), VOXEL_MAT.GRADED);
  assert.ok(grade.touchedChunks.length >= 1);
});

test('syncFromGroundTiles rebuilds the field for saved digs', () => {
  const ground = groundOf();
  for (let i = 0; i < 3; i++) ground.apply({ kind: 'dig', x: 4, z: 4, radius: 1.5, depth: 0.35 });
  ground.apply({ kind: 'dump', x: 12, z: 4, soil: [0, 2] });
  const world = createVoxelWorld(ground);
  const calls = [];
  world.onChange((touched) => calls.push(touched));
  const r = world.syncFromGroundTiles(ground.tileRefs(), ground);
  assert.equal(calls.length, 1);
  assert.ok(r.removedCount > 0 && r.placedCount > 0);
  assert.equal(world.getVoxel(S(4), S(-0.25), S(4)), VOXEL_MAT.AIR);
  assert.equal(world.getVoxel(S(12), S(0.25), S(4)), VOXEL_MAT.LOOSE);
  near(world.columnSurfaceY(4, 4), ground.heightAt(4, 4), 0.01);
  // A second sync of the same ground changes nothing.
  const again = world.syncFromGroundTiles(ground.tileRefs(), ground);
  assert.deepEqual([again.removedCount, again.placedCount, again.touchedChunks.length], [0, 0, 0]);
});

test('ground sync leaves deep voxel work and walls alone', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  world.digRegion({ shape: 'box', min: [0, -10, 0], max: [4, -8, 4] });
  world.placeRegion({ shape: 'box', min: [6, 0, 0], max: [6.5, 2, 4], material: 'concrete' });
  const bite = { kind: 'dig', x: 3, z: 2, radius: 2, depth: 0.35 };
  ground.apply(bite);
  world.applyBite(bite, ground);
  assert.equal(world.getVoxel(S(2), S(-9), S(2)), VOXEL_MAT.AIR, 'chamber stays open');
  assert.equal(world.getVoxel(S(6.25), S(1), S(2)), VOXEL_MAT.CONCRETE, 'wall stands');
  assert.equal(world.getVoxel(S(6.25), S(0.25), S(2)), VOXEL_MAT.CONCRETE, 'wall foot stands');
  near(world.columnSurfaceY(6.25, 2), 2, 0.01);
});

test('ground sync keeps walls of loose or graded material and slump spoil it never laid', () => {
  for (const material of ['loose', 'graded', 'dust', 'paved', 'concrete']) {
    const ground = groundOf();
    const world = createVoxelWorld(ground);
    world.placeRegion({ shape: 'box', min: [5.5, -0.25, 5.5], max: [6.5, 2, 6.5], material });
    const bite = { kind: 'dig', rule: 2, x: 4, z: 6, radius: 1, depth: 0.2 };
    ground.apply(bite);
    world.applyBite(bite, ground);
    near(world.columnSurfaceY(6, 6), 2, 0.01, material + ' wall top');
    for (const y of [0.25, 1, 1.75]) assert.equal(world.getVoxel(S(6), S(y), S(6)), materialNameToVoxelId(material), `${material} wall at ${y}`);
  }
  // Spoil a slump left in a 3D pit survives a machine bite nearby.
  const ground = groundOf({ patches: [{ rect: [9, 9, 11, 11], material: 'regolith' }] });
  const world = createVoxelWorld(ground);
  world.digRegion({ shape: 'cylinder', x: 10, z: 10, radius: 1, y0: -1.5, y1: 1 });
  const before = world.columnSurfaceY(10, 10);
  assert.equal(world.getVoxel(S(10), S(before - 0.1), S(10)), VOXEL_MAT.LOOSE, 'spoil on the floor');
  const bite = { kind: 'dig', rule: 2, x: 14, z: 10, radius: 1, depth: 0.2 };
  ground.apply(bite);
  world.applyBite(bite, ground);
  near(world.columnSurfaceY(10, 10), before, 1e-9);
  assert.equal(world.getVoxel(S(10), S(before - 0.1), S(10)), VOXEL_MAT.LOOSE);
});

test('nearby ground sync preserves open deep pits and loadChunks batches notifications', () => {
  // The pit sits in rock (it holds its walls); the bite next to it is in regolith.
  const ground = groundOf({ patches: [{ rect: [-1, -1, 3, 3], material: 'rock' }] });
  const world = createVoxelWorld(ground);
  world.digRegion({ shape: 'box', min: [0, -4, 0], max: [2, 0, 2] });
  const bite = { kind: 'dig', x: 5, z: 1, radius: 1, depth: 0.3 };
  ground.apply(bite);
  world.syncBounds(0, 0, 7, 3, ground);
  assert.equal(world.getVoxel(S(1), S(-0.25), S(1)), VOXEL_MAT.AIR, 'deep pit top stays open');
  assert.equal(world.getVoxel(S(1), S(-3.75), S(1)), VOXEL_MAT.AIR, 'deep pit interior stays open');
  near(world.columnSurfaceY(1, 1), -4, 0.01);

  const copy = createVoxelWorld(ground);
  const payloads = world.chunksInBox(-8, -8, 16, 16).map((c) => world.exportChunk(c.cx, c.cy, c.cz));
  assert.ok(payloads.length >= 1);
  let calls = 0;
  copy.onChange(() => { calls++; });
  assert.equal(copy.loadChunks(payloads), payloads.length);
  assert.equal(calls, 1, 'loadChunks emits one batched onChange event');
  assert.equal(copy.getVoxel(S(1), S(-3.75), S(1)), VOXEL_MAT.AIR);
});

test('fresh world loaded from exported chunks clears a lowered spoil pile and restores groundSeen on rollback', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  // Build a > 1.0 m tall spoil pile at (20, 20).
  for (let i = 0; i < 4; i++) {
    const dump = { kind: 'dump', x: 20, z: 20, soil: [0, 3] };
    ground.apply(dump);
    world.applyBite(dump, ground);
  }
  const crown = ground.heightAt(20, 20);
  assert.ok(crown > 1.0, `tall spoil pile: ${crown}`);
  near(world.columnSurfaceY(20, 20), crown, 0.02);

  // Export all chunks into two fresh worlds: one seeded with seedGroundSeen, one unseeded.
  const payloads = world.chunkEntries().map((c) => world.exportChunk(c.cx, c.cy, c.cz));
  const seeded = createVoxelWorld(groundOf());
  seeded.loadChunks(payloads);
  let seedCalls = 0;
  seeded.onChange(() => { seedCalls++; });
  const seededCount = seeded.seedGroundSeen(ground.tileRefs(), ground);
  assert.ok(seededCount > 0);
  assert.equal(seedCalls, 0, 'seedGroundSeen does not touch chunks');

  const unseeded = createVoxelWorld(groundOf());
  unseeded.loadChunks(payloads);

  // Snapshot seeded chunks + groundSeen to verify rollback too.
  const snapChunks = seeded.chunkEntries().map((c) => ({ cx: c.cx, cy: c.cy, cz: c.cz, rev: c.rev, sdf: c.sdf.slice(), data: c.data.slice() }));
  const snapSeen = seeded.snapshotGroundSeen(12, 12, 28, 28);

  // Dig ~0.6 m off the spoil pile in two bites.
  const digs = [
    { kind: 'dig', x: 20, z: 20, radius: 1.5, depth: 0.35 },
    { kind: 'dig', x: 20, z: 20, radius: 1.5, depth: 0.35 },
  ];
  for (const dig of digs) ground.apply(dig);
  const afterH = ground.heightAt(20, 20);
  assert.ok(afterH > 0.2 && crown - afterH > 0.5, `dropped from ${crown} to ${afterH}`);

  // Sync both worlds in one step (like a multi-bite turn after restart).
  seeded.syncBounds(14, 14, 26, 26, ground);
  unseeded.syncBounds(14, 14, 26, 26, ground);

  for (const [label, w] of [['seeded', seeded], ['unseeded', unseeded]]) {
    for (let x = 18; x <= 22; x += VOXEL_M) for (let z = 18; z <= 22; z += VOXEL_M) {
      const gh = ground.heightAt(x, z);
      near(w.columnSurfaceY(x, z), gh, 0.02, `${label} surface at ${x},${z}`);
      for (let vy = Math.ceil((gh + 0.05) / VOXEL_M); vy <= Math.ceil((crown + 0.5) / VOXEL_M); vy++) {
        assert.equal(w.getVoxel(S(x), vy, S(z)), VOXEL_MAT.AIR, `${label} no floating slab at ${x},${vy * VOXEL_M},${z}`);
      }
    }
  }

  // Roll back seeded to before the digs, then restore all the way to virgin: chunks must drop cleanly.
  for (const c of seeded.chunkEntries()) if (!snapChunks.some((o) => o.cx === c.cx && o.cy === c.cy && o.cz === c.cz)) seeded.loadChunk({ cx: c.cx, cy: c.cy, cz: c.cz });
  for (const old of snapChunks) seeded.loadChunk(old);
  seeded.restoreGroundSeen(snapSeen);
  near(seeded.columnSurfaceY(20, 20), crown, 0.02);
  seeded.syncFromGroundTiles(ground.tileRefs(), groundOf());
  assert.equal(seeded.stats().chunks, 0, 'restored groundSeen lets a later virgin sync clear every chunk');
});

test('fresh world loaded from exported chunks refills a pre-restart pit back to virgin', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  for (let i = 0; i < 2; i++) {
    const dig = { kind: 'dig', x: 30, z: 30, radius: 1.5, depth: 0.35 };
    ground.apply(dig);
    world.applyBite(dig, ground);
  }
  const pitH = ground.heightAt(30, 30);
  assert.ok(pitH < -0.5, `pit depth: ${pitH}`);
  near(world.columnSurfaceY(30, 30), pitH, 0.02);

  const payloads = world.chunkEntries().map((c) => world.exportChunk(c.cx, c.cy, c.cz));
  const seeded = createVoxelWorld(groundOf());
  seeded.loadChunks(payloads);
  seeded.seedGroundSeen(ground.tileRefs(), ground);

  const seededVirgin = createVoxelWorld(groundOf());
  seededVirgin.loadChunks(payloads);
  seededVirgin.seedGroundSeen(ground.tileRefs(), ground);
  seededVirgin.syncFromGroundTiles(ground.tileRefs(), groundOf());
  assert.equal(seededVirgin.stats().chunks, 0, 'seeded pit synced to virgin drops all chunks');

  const unseeded = createVoxelWorld(groundOf());
  unseeded.loadChunks(payloads);

  // Refill the pit with dumped loose soil so its centre returns to virgin (within MOVED_M).
  let refilled = false;
  for (let i = 0; i < 30 && !refilled; i++) {
    ground.apply({ kind: 'dump', x: 30, z: 30, soil: [0, 0.25] });
    if (ground.heightAt(30, 30) >= -0.015) refilled = true;
  }
  assert.ok(Math.abs(ground.heightAt(30, 30)) <= 0.05, `pit refilled near virgin: ${ground.heightAt(30, 30)}`);

  // Find at least one pit column that came back within MOVED_M (0.02 m) of virgin.
  let virginAgain = [];
  for (let x = 28; x <= 32; x += VOXEL_M) for (let z = 28; z <= 32; z += VOXEL_M) {
    if (Math.abs(ground.heightAt(x, z)) <= 0.02 && world.columnSurfaceY(x, z) < -0.1) virginAgain.push([x, z]);
  }
  assert.ok(virginAgain.length > 0, 'at least one dug column returned within MOVED_M of virgin');

  seeded.syncBounds(24, 24, 36, 36, ground);
  unseeded.syncBounds(24, 24, 36, 36, ground);

  for (const [label, w] of [['seeded', seeded], ['unseeded', unseeded]]) {
    for (const [x, z] of virginAgain) {
      near(w.columnSurfaceY(x, z), ground.heightAt(x, z), 0.02, `${label} refilled column ${x},${z}`);
    }
    for (let x = 28; x <= 32; x += VOXEL_M) for (let z = 28; z <= 32; z += VOXEL_M) {
      near(w.columnSurfaceY(x, z), ground.heightAt(x, z), 0.02, `${label} pit area ${x},${z}`);
    }
  }
});

test('slump spoil landing on a thin cohesive roof does not overwrite the tunnel ceiling below', () => {
  for (const [roofLo, roofHi] of [[-0.5, 0], [-0.4, 0.1]]) {
    const world = flat();
    // Place a 0.5 m concrete roof at x in [0, 4], z in [-2, 2], with a 1.5 m high tunnel right underneath.
    world.digRegion({ shape: 'box', min: [0, roofLo - 1.5, -2], max: [4, roofHi, 2], slump: false });
    world.placeRegion({ shape: 'box', min: [0, roofLo, -2], max: [4, roofHi, 2], material: 'concrete', overwrite: true });
    // Build a steep 2 m loose-soil embankment immediately beside the roof at x in [-3, 0], then nick it to trigger slump.
    world.placeRegion({ shape: 'box', min: [-3, 0, -2], max: [0, 2, 2], material: 'loose' });
    const ceilingBefore = world.sdfAt(0.5, roofLo, 0);
    const belowBefore = world.sdfAt(0.5, roofLo - 0.25, 0);
    assert.equal(world.getVoxel(S(0.5), S(roofLo - 0.25), 0), VOXEL_MAT.AIR, 'tunnel below roof starts open');

    // A small cut at the toe of the loose bank sets it slumping over the concrete roof.
    const res = world.digRegion({ shape: 'box', min: [-0.25, 0, -0.5], max: [0, 0.25, 0.5] });
    assert.ok(res.slumped_m3 > 0, 'loose bank slumped');

    // Spoil landed on the concrete roof at x = 0.5, z = 0.
    const topAfter = world.columnSurfaceY(0.5, 0);
    assert.ok(topAfter > roofHi + 0.15, `spoil landed on roof (${roofLo}..${roofHi}): top=${topAfter}`);
    assert.equal(world.surfaceMaterialAt(0.5, 0), VOXEL_MAT.LOOSE, 'spoil on top is loose');

    // The tunnel ceiling and air immediately under the 0.5 m roof must stay completely intact.
    assert.equal(world.getVoxel(S(0.5), S(roofLo - 0.25), 0), VOXEL_MAT.AIR, 'tunnel air below roof stayed air');
    if (roofLo === -0.5) {
      assert.equal(world.getVoxel(S(0.5), S(-0.5), 0), VOXEL_MAT.AIR, 'ceiling sample at -0.5 stayed air');
      assert.equal(world.getVoxel(S(0.5), S(-0.25), 0), VOXEL_MAT.CONCRETE, 'concrete roof core stayed concrete');
    }
    near(world.sdfAt(0.5, roofLo, 0), ceilingBefore, 0.01, `tunnel ceiling SDF unchanged (${roofLo}..${roofHi})`);
    near(world.sdfAt(0.5, roofLo - 0.25, 0), belowBefore, 0.01, `tunnel interior SDF unchanged (${roofLo}..${roofHi})`);
  }
});

