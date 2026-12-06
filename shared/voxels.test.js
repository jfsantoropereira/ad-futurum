import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VOXEL_M, CHUNK_SIZE, CHUNK_VOLUME, CHUNK_WORLD_M, VOXEL_MAT, isSolidVoxel,
  materialNameToVoxelId, voxelIdToMaterialName, localIndex, chunkKey, columnKey,
  worldToVoxel, voxelToChunk, encodeChunkRLE, decodeChunkRLE, rleToBase64, base64ToRle,
  createVoxelWorld,
} from './voxels.js';
import { CELL_M, TILE_CELLS, createGround, GRADED, PAVED } from './ground.js';
import { lattice, terrainProvider, testTerrain } from './sim/terrain.js';

const flat = () => createVoxelWorld((x, z) => 0);
const groundOf = (options) => createGround(lattice(terrainProvider(testTerrain(options))));

test('constants line up with ground.js tiles', () => {
  assert.equal(VOXEL_M, 0.5);
  assert.equal(CHUNK_SIZE, 16);
  assert.equal(CHUNK_VOLUME, 4096);
  assert.equal(CHUNK_WORLD_M, 8);
  assert.equal(VOXEL_M, 2 * CELL_M);
  assert.equal(CHUNK_WORLD_M, TILE_CELLS * CELL_M);
  assert.ok(Object.isFrozen(VOXEL_MAT));
});

test('coordinate helpers', () => {
  assert.equal(localIndex(0, 0, 0), 0);
  assert.equal(localIndex(15, 15, 15), 4095);
  assert.equal(localIndex(1, 2, 3), (2 << 8) | (3 << 4) | 1);
  assert.equal(chunkKey(-1, 2, 3), '-1,2,3');
  assert.equal(columnKey(4, -5), '4,-5');
  assert.deepEqual(worldToVoxel(0.49, -0.01, 1.0), [0, -1, 2]);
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
});

test('virgin voxels follow the heightfield and the surface material in layers', () => {
  const world = createVoxelWorld({ heightAt: () => 1.1, materialAt: (x) => (x < 0 ? 'ice' : 'dust') });
  // Column at x > 0, surface dust at 1.1 m.
  assert.equal(world.virginVoxel(0, 2, 0), VOXEL_MAT.AIR); // centre 1.25
  assert.equal(world.virginVoxel(0, 1, 0), VOXEL_MAT.DUST); // centre 0.75, 0.35 down
  assert.equal(world.virginVoxel(0, 0, 0), VOXEL_MAT.REGOLITH); // 0.85 down
  assert.equal(world.virginVoxel(0, -2, 0), VOXEL_MAT.REGOLITH); // 1.85 down
  assert.equal(world.virginVoxel(0, -3, 0), VOXEL_MAT.ROCK); // 2.35 down
  assert.equal(world.virginVoxel(-1, 1, 0), VOXEL_MAT.ICE);
  assert.equal(world.virginVoxel(-1, -10, 0), VOXEL_MAT.ICE);
  assert.equal(world.getVoxel(0, 1, 0), VOXEL_MAT.DUST);
  assert.equal(world.virginHeightAt(3, 3), 1.1);
  // A function terrain with options.materialAt.
  const rocky = createVoxelWorld(() => 0, { materialAt: () => 'rock' });
  assert.equal(rocky.virginVoxel(0, -1, 0), VOXEL_MAT.ROCK);
  assert.equal(rocky.virginVoxel(0, -3, 0), VOXEL_MAT.ROCK);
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
  assert.equal(world.stats().chunks, 1);
  assert.equal(world.hasEditsInColumn(0, 0), true);
  const rev = world.getChunk(0, -1, 0).rev;

  world.setVoxel(4, -1, 3, VOXEL_MAT.AIR);
  assert.ok(world.getChunk(0, -1, 0).rev > rev);
  assert.equal(world.getChunk(0, -1, 0).editCount, 2);
  // Setting the same value again changes nothing.
  assert.equal(world.setVoxel(4, -1, 3, VOXEL_MAT.AIR).changed, false);

  // Putting the virgin material back clears the override; the last one drops the chunk.
  world.setVoxel(3, -1, 3, VOXEL_MAT.REGOLITH);
  assert.equal(world.getOverride(3, -1, 3), 0);
  assert.equal(world.stats().chunks, 1);
  world.placeVoxel(4, -1, 3, 'regolith');
  assert.equal(world.stats().chunks, 0);
  assert.equal(world.hasEditsInColumn(0, 0), false);
  assert.deepEqual(world.activeColumns(), []);
});

test('digVoxel and placeVoxel', () => {
  const world = flat();
  const dug = world.digVoxel(0, -1, 0);
  assert.deepEqual(dug, { removed: true, material: 'regolith', volume_m3: 0.125, chunkKey: '0,-1,0' });
  assert.equal(world.digVoxel(0, -1, 0).removed, false);
  assert.equal(world.digVoxel(0, 5, 0).removed, false);

  const placed = world.placeVoxel(0, 0, 0, 'concrete');
  assert.equal(placed.placed, true);
  assert.equal(placed.material, 'concrete');
  assert.equal(world.getVoxel(0, 0, 0), VOXEL_MAT.CONCRETE);
  // Solid ground is not overwritten unless asked.
  assert.equal(world.placeVoxel(0, -2, 0, VOXEL_MAT.ORE_IRON).placed, false);
  assert.equal(world.placeVoxel(0, -2, 0, VOXEL_MAT.ORE_IRON, { overwrite: true }).placed, true);
  assert.equal(world.getVoxel(0, -2, 0), VOXEL_MAT.ORE_IRON);
  // Air is not a thing one places.
  assert.equal(world.placeVoxel(0, 3, 0, VOXEL_MAT.AIR).placed, false);
});

test('a deep pit goes far below 2 m and keeps its walls', () => {
  const world = flat();
  const pit = world.digRegion({ shape: 'box', min: [0, -8, 0], max: [3, 0, 3] });
  assert.equal(pit.removedCount, 6 * 16 * 6);
  assert.equal(pit.volume_m3, 3 * 8 * 3);
  assert.ok(pit.materials.rock > pit.materials.regolith, 'most of a deep pit is rock');
  assert.ok(Math.abs(Object.values(pit.materials).reduce((a, b) => a + b, 0) - pit.volume_m3) < 1e-9);
  assert.equal(world.getVoxel(2, -16, 2), VOXEL_MAT.AIR); // 7.75 m down
  assert.equal(world.getVoxel(2, -17, 2), VOXEL_MAT.ROCK); // the floor
  assert.equal(world.getVoxel(6, -10, 2), VOXEL_MAT.ROCK); // the wall
  assert.ok(Math.abs(world.columnSurfaceY(1, 1) + 8) < 1e-9, 'surface is the pit floor');
  assert.equal(world.columnSurfaceY(5, 5), 0, 'next to the pit (same chunk column) the surface stands');
  assert.equal(world.columnSurfaceY(100, 100), 0);
  assert.deepEqual(pit.touchedChunks.sort(), ['0,-1,0']);
  assert.deepEqual(pit.bounds, [0, -8, 0, 3, 0, 3]);
});

test('a tunnel under a roof and an undercut cliff leave the solid above in place', () => {
  const world = flat();
  // A tunnel 3 m down, 1 m high, running 10 m along x.
  const tunnel = world.digRegion({ shape: 'box', min: [0, -4, 0], max: [10, -3, 1] });
  assert.equal(tunnel.removedCount, 20 * 2 * 2);
  for (let vx = 0; vx < 20; vx++) {
    assert.equal(world.getVoxel(vx, -7, 0), VOXEL_MAT.AIR);
    assert.equal(world.getVoxel(vx, -8, 0), VOXEL_MAT.AIR);
    assert.ok(isSolidVoxel(world.getVoxel(vx, -6, 0)), 'roof stays');
    assert.ok(isSolidVoxel(world.getVoxel(vx, -1, 0)), 'surface stays');
    assert.ok(isSolidVoxel(world.getVoxel(vx, -9, 0)), 'floor stays');
  }
  // The surface over a tunnel is the ground's, not the tunnel's.
  assert.equal(world.columnSurfaceY(2, 0.25), 0);
  // The tunnel crosses into a second chunk column.
  assert.deepEqual(world.activeColumns().map((c) => c.cx).sort(), [0, 1]);

  // A cliff: a raised block with its foot carved out makes an overhang.
  const cliff = createVoxelWorld((x) => (x < 0 ? 6 : 0));
  cliff.digRegion({ shape: 'cylinder', x: -0.5, z: 0.25, radius: 1.2, y0: 0, y1: 2 });
  assert.equal(cliff.getVoxel(-1, 1, 0), VOXEL_MAT.AIR, 'undercut');
  assert.ok(isSolidVoxel(cliff.getVoxel(-1, 6, 0)), 'overhang above the undercut');
  // A strip trench and a sphere cavity.
  const trench = cliff.digRegion({ shape: 'strip', x: 2, z: 2, x2: 6, z2: 2, radius: 0.5, y0: -1.5, y1: 0 });
  assert.ok(trench.removedCount >= 8 * 2 * 3);
  const cave = cliff.digRegion({ shape: 'sphere', center: [20, -10, 20], radius: 2 });
  assert.ok(cave.removedCount > 200 && cave.removedCount < 300, 'sphere of 2 m: ' + cave.removedCount);
  assert.ok(isSolidVoxel(cliff.getVoxel(40, -1, 40)));
  // A list of voxels.
  assert.equal(cliff.digRegion({ shape: 'voxels', list: [[50, -1, 50], [50, -2, 50], [50, 4, 50]] }).removedCount, 2);
  assert.throws(() => cliff.digRegion({ shape: 'torus' }), /unknown shape/);
});

test('blocks, walls, arches and spoil cones are placed on the ground', () => {
  const world = flat();
  // A wall 4 m long, 0.5 m thick, 2 m high, standing on the surface.
  const wall = world.placeRegion({ shape: 'box', min: [0, 0, 0], max: [4, 2, 0.5], material: 'concrete' });
  assert.equal(wall.placedCount, 8 * 4 * 1);
  assert.equal(wall.volume_m3, 4);
  assert.equal(world.getVoxel(3, 3, 0), VOXEL_MAT.CONCRETE);
  assert.equal(world.columnSurfaceY(1, 0.25), 2);
  // An arch: a box with a hole through its foot.
  world.digRegion({ shape: 'box', min: [1, 0, 0], max: [3, 1, 0.5] });
  assert.equal(world.getVoxel(3, 0, 0), VOXEL_MAT.AIR);
  assert.equal(world.getVoxel(3, 3, 0), VOXEL_MAT.CONCRETE, 'lintel stays');
  // Placing over the existing wall without overwrite does nothing.
  assert.equal(world.placeRegion({ shape: 'box', min: [0, 1.5, 0], max: [4, 2, 0.5], material: 'rock' }).placedCount, 0);
  assert.equal(world.placeRegion({ shape: 'box', min: [0, 1.5, 0], max: [4, 2, 0.5], material: 'rock', overwrite: true }).placedCount, 8);
  // Stacked blocks of different materials.
  const stack = world.placeRegion({ shape: 'voxels', list: [[20, 0, 20, 'ore_iron'], [20, 1, 20, VOXEL_MAT.ORE_SULFUR], [20, 2, 20]] });
  assert.equal(stack.placedCount, 3);
  assert.equal(world.getVoxel(20, 2, 20), VOXEL_MAT.LOOSE, 'default material is loose');
  assert.equal(world.getVoxel(20, 1, 20), VOXEL_MAT.ORE_SULFUR);
  // A spoil cone: widest at the base, a point on top, nothing inside the ground.
  const cone = world.placeRegion({ shape: 'cone', x: 40, z: 40, baseY: 0, radius: 3, height: 2 });
  assert.ok(cone.placedCount > 20);
  assert.equal(world.getVoxel(80, 0, 80), VOXEL_MAT.LOOSE);
  assert.equal(world.getVoxel(85, 0, 80), VOXEL_MAT.AIR);
  assert.ok(Math.abs(world.columnSurfaceY(40.25, 40.25) - 2) < 0.51);
  assert.ok(world.columnSurfaceY(41.75, 40.25) < world.columnSurfaceY(40.25, 40.25));
  // A sphere and a cylinder pillar.
  assert.ok(world.placeRegion({ shape: 'sphere', center: [60, 3, 60], radius: 1, material: 'concrete' }).placedCount > 20);
  assert.equal(world.placeRegion({ shape: 'cylinder', x: 70.25, z: 70.25, radius: 0.2, y0: 0, y1: 3 }).placedCount, 6);
});

test('RLE and base64 round trip, compress, and reject corrupt input', () => {
  const empty = new Uint8Array(CHUNK_VOLUME);
  const rle = encodeChunkRLE(empty);
  assert.equal(rle[0], 1);
  assert.equal(rle.length, 1 + 2 * Math.ceil(4096 / 255));
  assert.deepEqual(decodeChunkRLE(rle), empty);

  const data = new Uint8Array(CHUNK_VOLUME);
  for (let i = 0; i < 1000; i++) data[i] = VOXEL_MAT.AIR;
  for (let i = 2000; i < 2010; i++) data[i] = i % 3 + 2;
  data[4095] = VOXEL_MAT.CONCRETE;
  const packed = encodeChunkRLE(data);
  assert.ok(packed.length * 20 < CHUNK_VOLUME, 'compresses a typical edit at least 20x: ' + packed.length);
  assert.deepEqual(decodeChunkRLE(packed), data);
  const out = new Uint8Array(CHUNK_VOLUME);
  assert.equal(decodeChunkRLE(packed, out), out);

  // Worst case: every byte different from the last.
  const noisy = new Uint8Array(CHUNK_VOLUME).map((_, i) => i & 1);
  assert.equal(encodeChunkRLE(noisy).length, 1 + 2 * 4096);
  assert.deepEqual(decodeChunkRLE(encodeChunkRLE(noisy)), noisy);

  for (const bytes of [packed, rle, encodeChunkRLE(noisy), new Uint8Array([1, 2, 3]), new Uint8Array([1]), new Uint8Array([])]) {
    const b64 = rleToBase64(bytes);
    assert.match(b64, /^[A-Za-z0-9+/]*={0,2}$/);
    assert.deepEqual(base64ToRle(b64), bytes);
  }
  // Agrees with the platform's base64 where there is one.
  if (typeof Buffer !== 'undefined') assert.equal(rleToBase64(packed), Buffer.from(packed).toString('base64'));

  assert.throws(() => encodeChunkRLE(new Uint8Array(10)), /expected 4096/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([2, 0, 255])), /version/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, 0])), /truncated/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, 0, 0])), /zero-length/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, 0, 255])), /decoded 255/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([1, ...Array(34).fill(255)])), /overflow/);
  assert.throws(() => decodeChunkRLE(new Uint8Array([])), /empty/);
  assert.throws(() => base64ToRle('abc'), /multiple of 4/);
  assert.throws(() => base64ToRle('ab$='), /bad character/);
});

test('chunks export and load, and an empty load deletes', () => {
  const world = flat();
  world.digRegion({ shape: 'box', min: [0, -3, 0], max: [8, 0, 8] });
  world.placeRegion({ shape: 'box', min: [0, -3, 0], max: [1, -2, 1], material: 'ore_iron' });
  const payload = world.exportChunk(0, -1, 0);
  assert.equal(typeof payload.b64, 'string');
  assert.ok(payload.b64.length < 200, 'a box edit is small on the wire: ' + payload.b64.length);
  assert.equal(world.exportChunk(5, 5, 5), null);

  const copy = flat();
  const seen = [];
  copy.onChange((touched) => seen.push(...touched));
  copy.loadChunk(JSON.parse(JSON.stringify(payload)));
  assert.deepEqual(copy.getChunk(0, -1, 0).data, world.getChunk(0, -1, 0).data);
  assert.equal(copy.getChunk(0, -1, 0).editCount, world.getChunk(0, -1, 0).editCount);
  assert.equal(copy.getChunk(0, -1, 0).rev, payload.rev);
  assert.equal(copy.getVoxel(1, -5, 1), VOXEL_MAT.ORE_IRON);
  assert.deepEqual(seen, ['0,-1,0']);

  // Other payload forms.
  const raw = flat();
  raw.loadChunk({ cx: 0, cy: -1, cz: 0, rle: base64ToRle(payload.b64) });
  assert.deepEqual(raw.getChunk(0, -1, 0).data, world.getChunk(0, -1, 0).data);
  raw.loadChunk({ cx: 1, cy: 0, cz: 1, rev: 4, data: Array.from(world.getChunk(0, -1, 0).data) });
  assert.equal(raw.stats().chunks, 2);
  assert.deepEqual(raw.activeColumns().sort((a, b) => a.cx - b.cx), [{ cx: 0, cz: 0, minCy: -1, maxCy: -1 }, { cx: 1, cz: 1, minCy: 0, maxCy: 0 }]);

  // Empty or all-zero payloads delete.
  raw.loadChunk({ cx: 1, cy: 0, cz: 1 });
  raw.loadChunk({ cx: 0, cy: -1, cz: 0, data: new Uint8Array(CHUNK_VOLUME) });
  assert.equal(raw.stats().chunks, 0);
  assert.deepEqual(raw.activeColumns(), []);
  assert.throws(() => raw.loadChunk({ cx: 0, cy: 0, cz: 0, data: [1, 2] }), /holds 2 bytes/);
});

test('chunksInBox, activeColumns, onChange and clear', () => {
  const world = flat();
  const calls = [];
  const off = world.onChange((touched, bounds) => calls.push({ touched, bounds }));
  world.digRegion({ shape: 'box', min: [-4, -12, -4], max: [12, 0, 4] });
  assert.equal(calls.length, 1, 'one notification per region');
  const touched = new Set(calls[0].touched);
  assert.equal(touched.size, 3 * 2 * 2);
  assert.deepEqual(calls[0].bounds, [-4, -12, -4, 12, 0, 4]);

  const cols = world.activeColumns().sort((a, b) => a.cx - b.cx || a.cz - b.cz);
  assert.equal(cols.length, 6);
  assert.deepEqual(cols[0], { cx: -1, cz: -1, minCy: -2, maxCy: -1 });

  assert.equal(world.chunksInBox(0, 0, 7.9, 7.9).length, 2);
  assert.equal(world.chunksInBox(-100, -100, 100, 100).length, 12);
  assert.equal(world.chunksInBox(100, 100, 200, 200).length, 0);
  assert.equal(world.chunksInBox(7.9, 7.9, 0, 0).length, 2, 'corner order does not matter');

  // No change, no call.
  world.digRegion({ shape: 'box', min: [-4, -12, -4], max: [12, 0, 4] });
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
const surfaceVoxel = (h) => Math.floor((h - 1e-4) / VOXEL_M);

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
  // ground.js still answers as before: a hole of about 2 m under virgin 0.
  assert.equal(before, 0);
  const newH = ground.heightAt(5.25, 5.25);
  assert.ok(newH < -1.2, 'the pit is deep: ' + newH);
  assert.equal(ground.virginHeightAt(5, 5), 0);
  assert.ok(last.touchedChunks.length >= 1);

  // Every column: voxels above the ground surface are air, the one below solid.
  for (let vx = 6; vx <= 13; vx++) for (let vz = 6; vz <= 13; vz++) {
    const h = ground.heightAt((vx + 0.5) * VOXEL_M, (vz + 0.5) * VOXEL_M);
    for (let vy = -6; vy <= 1; vy++) {
      const solid = isSolidVoxel(world.getVoxel(vx, vy, vz));
      assert.equal(solid, (vy + 0.5) * VOXEL_M <= h, `voxel ${vx},${vy},${vz} against ${h}`);
    }
  }
  assert.ok(Math.abs(world.columnSurfaceY(5.25, 5.25) - newH) <= VOXEL_M);
  // Far away nothing changed.
  assert.equal(world.hasEditsInColumn(5, 5), false);
});

test('applyBite fills what a ground dump raised with loose soil, and a fill back to virgin drops the edits', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  const bite = { kind: 'dump', x: 20, z: 20, soil: [0, 3] };
  ground.apply(bite);
  const result = world.applyBite(bite, ground);
  assert.ok(result.placedCount > 0);
  assert.equal(result.removedCount, 0);
  const crown = ground.heightAt(20.25, 20.25);
  assert.ok(crown > 0.6, 'a heap: ' + crown);
  assert.equal(world.getVoxel(40, 0, 40), VOXEL_MAT.LOOSE);
  assert.ok(Math.abs(world.columnSurfaceY(20.25, 20.25) - crown) <= VOXEL_M);

  // Dust dumped makes dust voxels.
  const dusty = { kind: 'dump', x: 60, z: 20, soil: [3, 0] };
  ground.apply(dusty);
  world.applyBite(dusty, ground);
  assert.equal(world.getVoxel(120, 0, 40), VOXEL_MAT.DUST);

  // Dig then refill: the column comes back to virgin and the chunk goes away.
  const g2 = groundOf();
  const w2 = createVoxelWorld(g2);
  const dig = { kind: 'dig', x: 100, z: 100, radius: 1, depth: 0.35 };
  g2.apply(dig);
  w2.applyBite(dig, g2);
  assert.ok(w2.stats().chunks > 0);
  // Put the ground back by reseeding it empty and syncing the old tiles' area.
  const g3 = groundOf();
  w2.syncFromGroundTiles(g2.tileRefs(), g3);
  assert.equal(w2.stats().chunks, 0, 'restored to virgin');
});

test('applyBite marks graded and paved surfaces', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  const pave = { kind: 'pave', rule: 2, x: 0, z: 0, x2: 4, z2: 0, radius: 2, thickness: 0.14 };
  ground.apply(pave);
  assert.equal(ground.materialAt(2, 0), 'paved');
  world.applyBite(pave, ground);
  const h = ground.heightAt(2.25, 0.25);
  assert.equal(world.getVoxel(4, surfaceVoxel(h), 0), VOXEL_MAT.PAVED);
  assert.equal(ground.layersAt(2.25, 0.25)[4], PAVED);

  const bump = (x) => (x > 4 && x < 8 ? 0.15 : 0);
  const g2 = createGround(lattice(terrainProvider(testTerrain({ height: bump, version: 'bump-voxels' }))));
  const w2 = createVoxelWorld(g2);
  const grade = { kind: 'grade', rule: 2, x: 0, z: 0, x2: 12, z2: 0, radius: 1.5, depth: 0.08, plane: [0, 0, 0, 0, 0], tol: 0.03, carry: [0, 0], room: 3, spread_m: 2.75 };
  g2.apply(grade);
  w2.applyBite(grade, g2);
  let marked = 0;
  for (let vx = 0; vx < 24; vx++) {
    const wx = (vx + 0.5) * VOXEL_M, cell = g2.layersAt(wx, 0.25);
    if (cell?.[4] !== GRADED || Math.abs(cell[0] - cell[3]) > 0.02) continue;
    assert.equal(w2.getVoxel(vx, surfaceVoxel(g2.heightAt(wx, 0.25)), 0), VOXEL_MAT.GRADED);
    marked++;
  }
  assert.ok(marked > 0, 'some of the lane stands graded');
});

test('applyBite without the ground draws the bite from its own numbers', () => {
  const world = flat();
  const dig = world.applyBite({ kind: 'dig', x: 2, z: 2, x2: 6, z2: 2, radius: 1, depth: 1 });
  assert.ok(dig.removedCount > 0);
  assert.equal(world.getVoxel(8, -1, 4), VOXEL_MAT.AIR);
  assert.equal(world.getVoxel(8, -3, 4), VOXEL_MAT.REGOLITH, 'below the cut');

  const dump = world.applyBite({ kind: 'dump', x: 20, z: 20, soil: [0, 2] });
  assert.ok(dump.placedCount > 0);
  assert.equal(world.getVoxel(40, 0, 40), VOXEL_MAT.LOOSE);

  const pave = world.applyBite({ kind: 'pave', x: 40, z: 0, x2: 44, z2: 0, radius: 1 });
  assert.equal(world.getVoxel(84, -1, 0), VOXEL_MAT.PAVED);
  assert.equal(pave.removedCount, 0);
  const grade = world.applyBite({ kind: 'grade', x: 60, z: 0, radius: 1 });
  assert.equal(world.getVoxel(120, -1, 0), VOXEL_MAT.GRADED);
  assert.ok(grade.touchedChunks.length >= 1);
});

test('syncFromGroundTiles rebuilds voxels for saved digs', () => {
  const ground = groundOf();
  for (let i = 0; i < 3; i++) ground.apply({ kind: 'dig', x: 4, z: 4, radius: 1.5, depth: 0.35 });
  ground.apply({ kind: 'dump', x: 12, z: 4, soil: [0, 2] });
  const world = createVoxelWorld(ground);
  const calls = [];
  world.onChange((touched) => calls.push(touched));
  const r = world.syncFromGroundTiles(ground.tileRefs(), ground);
  assert.equal(calls.length, 1);
  assert.ok(r.removedCount > 0 && r.placedCount > 0);
  assert.equal(world.getVoxel(8, -1, 8), VOXEL_MAT.AIR);
  assert.equal(world.getVoxel(24, 0, 8), VOXEL_MAT.LOOSE);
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
  assert.equal(world.getVoxel(2, -18, 2), VOXEL_MAT.AIR, 'chamber stays open');
  assert.equal(world.getVoxel(12, 2, 2), VOXEL_MAT.CONCRETE, 'wall stands');
  assert.equal(world.getVoxel(12, 0, 2), VOXEL_MAT.CONCRETE, 'wall foot stands');
});

test('nearby ground sync preserves open deep pits and loadChunks batches notifications', () => {
  const ground = groundOf();
  const world = createVoxelWorld(ground);
  // Open pit dug straight from the surface (y = 0 down to y = -4) via voxel API, untouched in ground.js.
  world.digRegion({ shape: 'box', min: [0, -4, 0], max: [2, 0, 2] });
  // Nearby ground bite whose bounding box overlaps the pit column without moving ground.js at (1, 1).
  const bite = { kind: 'dig', x: 5, z: 1, radius: 1, depth: 0.3 };
  ground.apply(bite);
  world.syncBounds(0, 0, 7, 3, ground);
  assert.equal(world.getVoxel(2, -1, 2), VOXEL_MAT.AIR, 'deep pit top stays open');
  assert.equal(world.getVoxel(2, -4, 2), VOXEL_MAT.AIR, 'deep pit interior stays open');

  // loadChunks batches multiple chunks into a single onChange emission.
  const copy = createVoxelWorld(ground);
  const payloads = world.chunksInBox(-8, -8, 16, 16).map((c) => world.exportChunk(c.cx, c.cy, c.cz));
  assert.ok(payloads.length >= 1);
  let calls = 0;
  copy.onChange(() => { calls++; });
  copy.loadChunks(payloads);
  assert.equal(calls, 1, 'loadChunks emits one batched onChange event');
  assert.equal(copy.getVoxel(2, -4, 2), VOXEL_MAT.AIR);
});

