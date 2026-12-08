// Mars site terrain: real elevation data, procedural detail below it,
// level of detail, and a diggable ground.
//
// Site frame: origin at the site centre, +X east, +Y up, +Z south, metres.
//
//   const terrain = await createTerrain(siteId, { renderer, progress, camera, quality })
//   terrain.group                          add to the scene
//   terrain.size                           edge length of the playable square, m
//   terrain.heightAt(x, z)                 ground height, includes digging
//   terrain.normalAt(x, z, target?)        THREE.Vector3
//   terrain.materialAt(x, z)               what lies at the surface, in the engine's names (shared/sim/soil.js):
//                                          'dust' | 'loose' | 'regolith' | 'ice_cemented' | 'rock' | 'ice' | 'graded' | 'paved'
//   terrain.dig(x, z, radius, depth)       lowers the ground inside the disc by up
//                                          to depth; returns { volume_m3, material, soil }
//   terrain.dump(x, z, volume_m3)          adds a cone at the angle of repose; returns what did not fit (m3)
//   Both are bites of shared/ground.js, the engine's own ground: one rule for the
//   server's machines and this test range (see "dig layer" below).
//   terrain.clearDig()                     puts back everything dug and dumped (the test range calls it on leaving)
//   terrain.kept(x, z), terrain.keptAt     the founder's ground: dig() and dump() refuse there (result.refused; dump returns it all)
//   terrain.sampleGrid(cx, cz, n, cell, out?)  Float32Array(n*n) heights, row-major
//                                          [iz*n+ix], covering a square centred on
//                                          (cx,cz); for physics colliders
//   terrain.onChange(fn(minX, minZ, maxX, maxZ))   called after dig/dump
//   terrain.update(cameraPosition, dt, camera?, focus?)   level of detail, call every frame
//   terrain.dispose()
//
// Additions (terrain agent):
//   terrain.meta                           site metadata (lat, lon, crater, data sources)
//   terrain.cell                           dig and collision resolution, 0.25 m
//   terrain.reposeDeg                      angle of repose used for piles, degrees
//   terrain.heightApprox(x, z)             cheap height without the dig layer or
//                                          sub-metre detail; for cameras, far away
//   terrain.setLamps([{ x, y, z, range }], on 0..1)   warm pools of lamp light on the ground (max 8)
//   terrain.setWorkLights([{ x, z, range }])          the same for lights that move: a machine's work lights (max 4)
//   terrain.setPads([{ x, z, rot, hx, hz, margin, y }])  grade flat ground under buildings
//   terrain.warm(camera)                   build what the first view needs (await once)
//   terrain.stats                          { nodes, built, verts, pending, rocks, lag, ... } for debugging
//
// Round 2 additions:
//   terrain.rocksNear(x, z, r)             every size, pebble to house: [{ x, y, z, radius }]
//   terrain.flats                          [{ x, z, hx, hz }] ground kept clear and gentle for building
//   terrain.features                       named landmarks: [{ name, x, z, r, h }]
//   terrain.iceDistance(x, z)              metres inside the Korolev ice (+) or outside it (-)
//   terrain.setQuality('full' | 'phone')   also the `quality` option; default follows the pointer type
//   terrain.quality
//
// Round 3 additions:
//   terrain.model                          the shared height and material model (shared/terrain):
//                                          what the server's machines stand on. model.materialAt
//                                          gives the engine's material names, model.obstacles the
//                                          stones its route planner steers round, model.version
//                                          the string a server snapshot carries as terrain.version
//   terrain.layout                         the site's layout (graded pads), or null
//
// The height model itself is shared/terrain/field.js: the same function, to the
// bit, in the browser and on the server. This file draws it and keeps the fast
// paths (the lattice tiles behind heightAt, the patches, the atlas) and the dig
// layer; every height here is a sample of that function plus the dig layer.
// heightAt() without digging is model.heightAt().
// The worked ground of the base (graded floors, roads, slabs, pits, banks,
// heaps, trenches) is part of that model: it comes with the site's data
// (mars/{site}-layout.json, written by tools/mars/layout.mjs from the site
// file), so the server's machines stand on the same floors and know a road
// from open ground. It is drawn here as ground, in the one draw call, and
// painted from a plan baked from the same works (worked.js): no overlay.
// setPads() is kept for callers that still make it and does nothing.
// Nothing is kept back round the site's origin: the first bases stood there
// and are gone. The Korolev ice cliff stands back from what the layout lists.
//   terrain.plan                           the baked plan (tiles, lamps), or null
//   ?overlay=0 in the address              hides the base scene's own ground paint and earthworks,
//                                          to see this ground alone (a switch for checking, not a feature)
//
// Level of detail. The ground is a quadtree of 32x32 cell patches drawn in one
// instanced call. A patch holds its own heights and, copied bit for bit from
// its parent, the parent's. Between the two it morphs by distance, and as it
// morphs its odd vertices slide onto the even ones, so a fully morphed patch
// IS the parent's mesh: same vertices, same triangles. The distance is a
// function of the ground position alone (never of the height, which differs
// between levels), and the ranges are chosen so that wherever a patch of one
// level meets the next level up, the finer one is fully morphed and the
// coarser one has not begun. Edges therefore share vertices exactly: no
// cracks, no T-junctions, no skirts. A parent can draw any quarter of itself,
// so a child is only built where its detail shows. When building falls behind
// the camera the whole picture is drawn as if a little further away (`lag`),
// and the lag is paid back smoothly as patches arrive: nothing ever switches
// in one frame. Near the camera or the vehicle the cell is 0.25 m and the
// drawn triangles are exactly the ones heightAt() interpolates.
// The painting is in surface.js, the stones in rocks.js.
import * as THREE from 'three';
import { SKY_GLSL } from './sky.js';
import { SURFACE_PARS, SURFACE_MAIN, surfaceTextures, prepareSurface, setSurfaceQuality } from './surface.js';
import { createRocks } from './rocks.js';
import { bakePlan, LAMP_GLSL, LAMP_REACH } from './worked.js';
import { createTerrainModel, loadSite, fetchReader } from '../../../../shared/terrain/index.js';
import { smooth, clamp } from '../../../../shared/terrain/field.js';
import { atan, hypot } from '../../../../shared/terrain/math.js';
import { createGround, MAX_BITE_RADIUS_M, MAX_BITE_DEPTH_M, MAX_BITE_VOLUME_M3, REPOSE_DEG as GROUND_REPOSE_DEG } from '../../../../shared/ground.js';
import { lattice } from '../../../../shared/sim/terrain.js';
import { createVoxelWorld, CHUNK_WORLD_M, CHUNK_VOLUME, decodeChunkRLE, base64ToRle } from '../../../../shared/voxels.js';
import { createVoxelRenderer, VOX_MASK_GLSL } from './voxels.js';

const LAT = 0.25;                 // finest cell, m
const N = 32;                     // cells per patch edge
const S = N + 3;                  // atlas slot edge: N+1 vertices plus a 1-texel border
const PN = N / 2 + 3;             // parent vertices under a patch, with one ring beyond: 19
const ATLAS = 1024;
const PER_ROW = Math.floor(ATLAS / S);
const SLOTS = PER_ROW * PER_ROW;
const MAX_INST = 2400;             // (the pins round edited ground can add several hundred level-0 quarters)
const REPOSE_DEG = GROUND_REPOSE_DEG;   // loose soil at rest: the engine's figure (shared/ground.js)
const MORPH_END = 0.96;           // a patch has become its parent at this share of its range
const LEDGE_CELL = 12;            // ledges (24 m and under) are in the mesh below this cell size

// What a phone gets and what a desktop gets. range: a patch of size s is used
// out to range * s metres. work: milliseconds per frame for building patches
// and scattering stones, together, while the camera moves (more when the frames
// are long anyway, and after a cut or at rest: see update()). nodes: patches
// kept. lite: the lighter paint.
const QUALITY = {
  full: { range: 2.8, work: 2.2, nodes: 700, tiles: 500, lite: false, aniso: 4 },
  phone: { range: 2.4, work: 2.2, nodes: 520, tiles: 320, lite: true, aniso: 2 },
};
const autoQuality = () => (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches ? 'phone' : 'full');

// Same banded light as toon(), with the bands spread over the lit side so that
// gentle ground still reads under a high sun.
let ramp = null;
function terrainRamp() {
  if (ramp) return ramp;
  const v = [0.36, 0.36, 0.36, 0.4, 0.56, 0.7, 0.85, 1.0];
  const data = new Uint8Array(v.length * 4);
  v.forEach((x, i) => data.set([x * 255, x * 255, x * 255, 255], i * 4));
  ramp = new THREE.DataTexture(data, v.length, 1, THREE.RGBAFormat);
  ramp.minFilter = ramp.magFilter = THREE.NearestFilter;
  ramp.needsUpdate = true;
  return ramp;
}

// ---------------------------------------------------------------------------

/**
 * opts.breathe: an async function. With it the set-up hands the frame back
 * between its steps (and the pattern tile is made in slices), for a site that
 * is being got ready behind another scene.
 */
export async function createTerrain(siteId, opts = {}) {
  const renderer = opts.renderer;
  // opts.layout = false: the ground before grading (tools/mars/layout.mjs measures the pads on it).
  const data = await loadSite(siteId, fetchReader(`${import.meta.env?.BASE_URL || '/'}mars/`), { layout: opts.layout });
  opts.progress?.(0.15);
  if (opts.breathe) { await opts.breathe(); if (renderer) await prepareSurface(opts.breathe); }
  const model = createTerrainModel(siteId, data);
  const field = model.field;
  if (opts.breathe) await opts.breathe();
  // The plan of the base for the painter: where its worked ground lies and the lamp light on it.
  const plan = opts.plan === false ? null : await bakePlan(model, { breathe: opts.breathe });
  const { H, iceAt, soilAt, slopeDeg, tag } = field;
  const meta = { ...data.meta, origin_elevation: field.E0 };
  let quality = QUALITY[opts.quality] ? opts.quality : autoQuality(), Q = QUALITY[quality];

  // Patch levels: level L has cell LAT * 2^L and edge N * cell.
  let top = 0;
  while (N * LAT * 2 ** top * 2 < Math.max(meta.extent_m || 50000, 50000) * 1.1) top++;
  const sizeOf = (L) => N * LAT * 2 ** L;
  // A patch of level L is its parent beyond full[L]; it starts to morph at
  // morphFrom * range. morphFrom is as low as the stitching allows: the level
  // above must not have begun to morph anywhere this level is drawn, and this
  // level is drawn in quarters that each begin inside full[L], so at most the
  // diagonal of a quarter beyond it (see draw()).
  const full = new Float64Array(top + 1);
  let morphFrom = 0.78;
  // Round the vehicle the ground is the lattice itself, untouched by any morph, out to CONTACT metres on every quality.
  const CONTACT = 18;
  let focusFree = 0;
  const lodU = { value: new THREE.Vector3() };
  const pinOff = { value: 0 };
  function setLod() {
    morphFrom = (MORPH_END * 1.004 + Math.SQRT1_2 / Q.range) / 2 + 0.01;
    for (let L = 0; L <= top; L++) full[L] = MORPH_END * Q.range * sizeOf(L) * 1.004;
    focusFree = Math.max(0, CONTACT - morphFrom * Q.range * sizeOf(0));
    // Inside a pin box the ground counts as this far away: just short of where level 0 starts to
    // morph. The box is level 0 unmorphed; past it the levels coarsen as soon as stitching allows.
    pinOff.value = Math.max(0, morphFrom * Q.range * sizeOf(0) - 0.5);
    lodU.value.set(Q.range * N, morphFrom, MORPH_END);
  }
  setLod();

  // ---- lattice tiles (0.25 m) back heightAt; same values as level-0 patches.
  const tiles = new Map();
  let tileClock = 0, lastTileKey = NaN, lastTile = null;
  const tkey = (tx, tz) => (tx + 32768) * 65536 + (tz + 32768);
  function trimTiles() {
    if (tiles.size <= Q.tiles) return;
    const old = [...tiles.entries()].sort((a, b) => a[1].used - b[1].used).slice(0, tiles.size - Math.floor(Q.tiles * 0.75));
    for (const [kk] of old) tiles.delete(kk);
    lastTileKey = NaN;
  }
  function tile(tx, tz) {
    const k = tkey(tx, tz);
    if (k === lastTileKey) { lastTile.used = ++tileClock; return lastTile; }
    let t = tiles.get(k);
    if (!t) {
      t = { h: new Float32Array(33 * 33), used: 0 };
      const x0 = tx * 32 * LAT, z0 = tz * 32 * LAT;
      for (let j = 0; j <= 32; j++) for (let i = 0; i <= 32; i++) t.h[j * 33 + i] = H(x0 + i * LAT, z0 + j * LAT, LAT);
      tiles.set(k, t);
      trimTiles();
    }
    t.used = ++tileClock;
    lastTileKey = k; lastTile = t;
    return t;
  }
  const baseNode = (gx, gz) => { const t = tile(gx >> 5, gz >> 5); return t.h[(gz & 31) * 33 + (gx & 31)]; };

  // ---- dig layer. The rule is the engine's: a private instance of
  // shared/ground.js on this terrain's own lattice and the shared model's
  // materials, so a bite here does what the same bite does on the server
  // (soil by layer, each material standing at its own face, rock, ice and
  // slab not cut, a tipped load as a cone at repose, the engine's limits on a
  // bite). It belongs to this terrain and to whoever is digging on it: the test
  // range clears it on the way out (clearDig), so a pit dug there is never
  // part of the site as others see it.
  // What is kept here is only a copy of its height changes in dense 32x32
  // tiles, for the fast paths that draw (compose) and answer heightAt.
  const dig = new Map();
  // Beside it, the top surface of edited voxel columns (shared/voxels.js columnSurfaceY), as a
  // height change from the virgin ground, node by node (NaN where the column has no edits).
  // Where it is set it wins: the heightfield then has the SDF's surface, so where the SDF
  // mesh hands an edited column back to the heightfield (beyond its LOD) a pit stays a pit.
  const sdfDig = new Map();
  let lastDigKey = NaN, lastDig = null, lastSdf = null;
  const hasDelta = () => dig.size > 0 || sdfDig.size > 0;
  function delta(gx, gz) {
    const k = tkey(gx >> 5, gz >> 5);
    if (k !== lastDigKey) { lastDigKey = k; lastDig = dig.get(k) || null; lastSdf = sdfDig.get(k) || null; }
    const o = (gz & 31) * 32 + (gx & 31);
    if (lastSdf) { const v = lastSdf[o]; if (v === v) return v; }
    return lastDig ? lastDig[o] : 0;
  }
  function digTile(gx, gz) {
    const k = tkey(gx >> 5, gz >> 5);
    let t = dig.get(k);
    if (!t) { t = new Float32Array(32 * 32); dig.set(k, t); lastDigKey = NaN; }
    return t;
  }

  function heightAt(x, z) {
    const gx = x / LAT, gz = z / LAT, ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
    const t = tile(ix >> 5, iz >> 5), lx = ix & 31, lz = iz & 31, o = lz * 33 + lx;
    let h00 = t.h[o], h10 = t.h[o + 1], h01 = t.h[o + 33], h11 = t.h[o + 34];
    if (hasDelta()) { h00 += delta(ix, iz); h10 += delta(ix + 1, iz); h01 += delta(ix, iz + 1); h11 += delta(ix + 1, iz + 1); }
    // Same diagonal as the drawn triangles: (i+1, j) to (i, j+1).
    if (fx + fz <= 1) return h00 + fx * (h10 - h00) + fz * (h01 - h00);
    return h11 + (1 - fx) * (h01 - h11) + (1 - fz) * (h10 - h11);
  }
  /**
   * heightAt() for a point here and there (where a building is to stand): the
   * same value, from the lattice nodes round the point, without laying the whole
   * 8 m tile they are in.
   */
  function heightOnce(x, z) {
    const gx = x / LAT, gz = z / LAT, ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
    if (tiles.has(tkey(ix >> 5, iz >> 5))) return heightAt(x, z);
    // (Rounded as the tiles store them, so the two agree to the last bit.)
    const node = (i, j) => Math.fround(H(i * LAT, j * LAT, LAT)) + (hasDelta() ? delta(i, j) : 0);
    if (fx + fz <= 1) { const h00 = node(ix, iz); return h00 + fx * (node(ix + 1, iz) - h00) + fz * (node(ix, iz + 1) - h00); }
    const h11 = node(ix + 1, iz + 1);
    return h11 + (1 - fx) * (node(ix, iz + 1) - h11) + (1 - fz) * (node(ix + 1, iz) - h11);
  }
  function normalAt(x, z, target = new THREE.Vector3()) {
    const e = LAT;
    return target.set(heightAt(x - e, z) - heightAt(x + e, z), 2 * e, heightAt(x, z - e) - heightAt(x, z + e)).normalize();
  }
  const heightApprox = (x, z) => H(x, z, 4);
  const held = { rock: 0, talus: 0, rim: 0, fill: 0, crev: 0, apron: 0, fall: 0, bare: 0, idist: 0, rockN: NaN, maskN: NaN };

  const rocks = createRocks({ field, stones: model.stones, heightAt, skyUniforms: opts.skyUniforms, quality });

  // ---- patches and the atlas
  // One texel per vertex: R this patch's height, G the parent's surface there, B and A
  // the paint (soil, drift, ice, fresh) for this level and, at even vertices, the parent's.
  const atlas = new THREE.DataTexture(new Float32Array(ATLAS * ATLAS * 4), ATLAS, ATLAS, THREE.RGBAFormat, THREE.FloatType);
  atlas.minFilter = atlas.magFilter = THREE.NearestFilter; atlas.generateMipmaps = false; atlas.needsUpdate = true;
  const stage = new THREE.DataTexture(new Float32Array(S * S * 4), S, S, THREE.RGBAFormat, THREE.FloatType);
  const stagePos = new THREE.Vector2(), stageBox = new THREE.Box2();
  const freeSlots = []; for (let i = SLOTS - 1; i >= 0; i--) freeSlots.push(i);
  const nodes = new Map();                    // key -> built patch
  const nkey = (L, ix, iz) => (L * 65536 + ix + 32768) * 65536 + iz + 32768;
  const tops = [];
  let frame = 0;
  const stats = { nodes: 0, built: 0, uploads: 0, verts: 0, tris: 0, pending: 0, rocks: 0, lag: 0, kept: 0, tiles: 0, workMs: 0 };

  const SS = S * S;
  const tRock = new Float32Array(SS), tTal = new Float32Array(SS), tRim = new Float32Array(SS), tFill = new Float32Array(SS), tCrev = new Float32Array(SS),
    tApron = new Float32Array(SS), tFall = new Float32Array(SS), tBare = new Float32Array(SS), tId = new Float32Array(SS), tRockN = new Float32Array(SS), tMaskN = new Float32Array(SS),
    tLift = new Float32Array(SS), tWork = new Uint8Array(SS);
  const SURF_FILL = 13, SURF_CUT = 14;          // shared/terrain/works.js SURFACES
  const PG = new Float64Array(PN * PN);
  const q8 = (v) => Math.round(clamp(v, 0, 2) * 127.5), q4 = (v) => Math.round(clamp(v, 0, 1) * 15);

  // A patch is built in slices, a few rows a frame, so that no frame waits for one.
  let job = null;
  function startJob(L, ix, iz, parent, k) {
    const c = LAT * 2 ** L, step = 2 ** L;
    const n = { L, ix, iz, key: nkey(L, ix, iz), x0: ix * N * c, z0: iz * N * c, size: N * c, cell: c, step, gx0: ix * N * step, gz0: iz * N * step,
      slot: -1, seen: frame, hmin: 0, hmax: 0, parent, k, kids: [null, null, null, null], nk: 0,
      bf: new Float32Array(SS), pc: parent ? new Float32Array(PN * PN) : null, pa: new Uint32Array(SS), pb: new Uint16Array(SS),
      // Worked ground: moved earth (0..8, painted as fresh soil) and, times 16, whether the plan of the base is near.
      wk: plan ? new Uint8Array(SS) : null };
    if (parent) parent.nk++;
    return { n, stage: 0, j: -1, lee: null };
  }
  function dropJob() { if (job?.n.parent) job.n.parent.nk--; job = null; }
  /** Works on a patch until it is done (true) or the deadline passes (false). */
  function stepJob(jb, deadline, strict = false) {
    const n = jb.n, c = n.cell;
    const minRows = strict ? 1 : 3;
    let rows = 0;
    if (strict && performance.now() > deadline) return false;
    if (jb.stage === 0 && jb.j === -1 && c < LEDGE_CELL) {
      // Ledges need the steepness of the ground under the patch: lay those tiles first, one at a time.
      while (!field.steepReady(n.x0 - 2 * c, n.z0 - 2 * c, n.x0 + n.size + 2 * c, n.z0 + n.size + 2 * c)) if (performance.now() > deadline) return false;
    }
    if (jb.stage === 0) {
      for (; jb.j <= N + 1; jb.j++) {
        if (rows >= minRows && performance.now() > deadline) return false;
        rows++;
        const z = n.z0 + jb.j * c, row = (jb.j + 1) * S + 1;
        for (let i = -1; i <= N + 1; i++) {
          const o = row + i;
          n.bf[o] = H(n.x0 + i * c, z, c);
          tRock[o] = tag.rock; tTal[o] = tag.talus; tRim[o] = tag.rim; tFill[o] = tag.fill; tCrev[o] = tag.crev; tApron[o] = tag.apron; tFall[o] = tag.fall; tBare[o] = tag.bare;
          tId[o] = tag.idist; tRockN[o] = tag.rockN; tMaskN[o] = tag.maskN;
          tWork[o] = tag.wk; tLift[o] = tag.lift;
        }
      }
      jb.stage = 1; jb.j = 0; jb.leeReady = false;
      if (strict && performance.now() > deadline) return false;
    }
    if (jb.stage === 1) {
      if (!jb.leeReady) {
        // Dust banks up down the wind from the larger stones. Only worth it where the grid can show it.
        jb.lee = c <= 2 ? rocks.big(n.x0 - 60, n.z0 - 60, n.x0 + n.size + 60, n.z0 + n.size + 60, Math.max(0.5, c * 1.2), []) : null;
        jb.leeReady = true;
        if (strict && performance.now() > deadline) return false;
      }
      const wx = field.cfg.wind[0], wz = field.cfg.wind[1], lee = jb.lee, bf = n.bf;
      // Whether any of the plan is near this patch at all: most patches are nowhere near the base.
      const planned = plan && plan.near(n.x0 + n.size / 2, n.z0 + n.size / 2, n.size / 2 + 2 * c);
      for (; jb.j <= N; jb.j++) {
        if (rows >= minRows && performance.now() > deadline) return false;
        rows++;
        const j = jb.j, z = n.z0 + j * c;
        for (let i = 0; i <= N; i++) {
          const o = (j + 1) * S + (i + 1), x = n.x0 + i * c;
          held.rock = tRock[o]; held.talus = tTal[o]; held.rim = tRim[o]; held.fill = tFill[o]; held.apron = tApron[o]; held.bare = tBare[o]; held.rockN = tRockN[o]; held.maskN = tMaskN[o];
          const iw = field.iceLook(x, z, c, tId[o]);
          const sx = (bf[o + 1] - bf[o - 1]) / (2 * c), sz = (bf[o + S] - bf[o - S]) / (2 * c);
          // (Worked ground is soil whatever its slope: a cut bank is not a cliff.)
          const worked = tWork[o] !== 0;
          const soil = iw > 0.99 || worked ? 1 : soilAt(x, z, atan(hypot(sx, sz)) * 57.2958, held);
          if (planned) {
            // A vertex says so when the plan lies within a cell and a half of it: every pixel that
            // could be on worked ground then has a corner that says so, at every level of detail.
            const moved = tWork[o] === SURF_FILL || tWork[o] === SURF_CUT ? Math.round(8 * smooth(0.03, 0.3, Math.abs(tLift[o]))) : 0;
            n.wk[o] = moved + (plan.near(x, z, 1.5 * c) ? 16 : 0);
          }
          let aux = iw > 0.5 ? Math.max(tCrev[o], tFall[o]) : tFill[o];
          if (lee) for (let k = 0; k < lee.length; k++) {
            const r = lee[k], dx = x - r.x, dz = z - r.z, u = dx * wx + dz * wz;
            if (u < -r.rad || u > 8 * r.rad) continue;
            const v = Math.abs(-dx * wz + dz * wx), wdt = r.rad * (1.15 - u / (8 * r.rad));
            if (v < wdt) aux = Math.max(aux, (1 - v / wdt) * (u < 0 ? 0.3 : 1) * 1.4);
          }
          n.pa[o] = q8(soil) + 65536 * q4(aux);
          n.pb[o] = Math.round(clamp(iw, 0, 1) * 255);
        }
      }
      jb.stage = 2;
      if (strict && performance.now() > deadline) return false;
    }
    // The parent's heights and paint under this patch, copied, not worked out again:
    // a fully morphed patch must be the parent to the last bit.
    const p = n.parent;
    if (p) {
      const qx = (n.k & 1) * (N / 2), qz = (n.k >> 1) * (N / 2);
      for (let b = 0; b < PN; b++) for (let a = 0; a < PN; a++) n.pc[b * PN + a] = p.bf[(qz + b) * S + qx + a];
      for (let j = 0; j <= N; j += 2) for (let i = 0; i <= N; i += 2) {
        const o = (j + 1) * S + (i + 1), po = (qz + j / 2 + 1) * S + qx + i / 2 + 1, pa = p.pa[po];
        n.pa[o] += 256 * (pa & 255) + 1048576 * ((pa >> 16) & 15);
        n.pb[o] += 256 * (p.pb[po] & 255);
      }
    }
    n.slot = takeSlot();
    if (n.slot < 0) { dropJob(); return true; }          // nothing can be let go: the view stays a little coarser
    compose(n);
    nodes.set(n.key, n);
    if (p) p.kids[n.k] = n;
    if (n.L === 0) {
      // The same lattice heightAt() reads: hand it over instead of working it out twice.
      const k = tkey(n.ix, n.iz);
      if (!tiles.has(k)) {
        const t = { h: new Float32Array(33 * 33), used: ++tileClock };
        for (let j = 0; j <= 32; j++) t.h.set(n.bf.subarray((j + 1) * S + 1, (j + 1) * S + 34), j * 33);
        tiles.set(k, t);
        trimTiles();
      }
    }
    stats.built++;
    job = null;
    return true;
  }
  function buildNow(L, ix, iz, parent, k) {
    while (job) stepJob(job, Infinity);
    job = startJob(L, ix, iz, parent, k);
    const n = job.n;
    stepJob(job, Infinity);
    return n;
  }

  /** Adds the dig layer, lays the parent's surface under the patch, uploads (all of it, or the texels i0..i1 x j0..j1). */
  function compose(n, i0 = -1, j0 = -1, i1 = N + 1, j1 = N + 1) {
    const step = n.step, sd = stage.image.data, hasDig = hasDelta(), pc = n.pc, whole = i0 === -1 && j0 === -1 && i1 === N + 1 && j1 === N + 1;
    if (pc) {
      if (hasDig) for (let b = 0; b < PN; b++) for (let a = 0; a < PN; a++) PG[b * PN + a] = pc[b * PN + a] + delta(n.gx0 + (2 * a - 2) * step, n.gz0 + (2 * b - 2) * step);
      else PG.set(pc);
    }
    let lo = Infinity, hi = -Infinity;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const o = (j + 1) * S + (i + 1), p = o * 4;
      const d = hasDig ? delta(n.gx0 + i * step, n.gz0 + j * step) : 0;
      const F = n.bf[o] + d;
      let C = F;
      if (pc) {
        // Even vertices are the parent's own; the rest lie on the parent's triangles
        // (diagonal from (i+1, j) to (i, j+1)).
        const a = (i >> 1) + 1, b = (j >> 1) + 1, q = b * PN + a;
        if (i & 1) C = j & 1 ? 0.5 * (PG[q + 1] + PG[q + PN]) : 0.5 * (PG[q] + PG[q + 1]);
        else C = j & 1 ? 0.5 * (PG[q] + PG[q + PN]) : PG[q];
      }
      sd[p] = F; sd[p + 1] = C;
      // Freshly moved ground, 0..8, packed above the two ice weights.
      const wk = n.wk ? n.wk[o] : 0, fresh = d !== 0 ? Math.round(8 * smooth(0.03, 0.2, Math.abs(d))) : 0;
      sd[p + 2] = n.pb[o] + 65536 * Math.max(fresh, wk & 15) + 1048576 * (wk >> 4);
      sd[p + 3] = n.pa[o];
      if (i >= 0 && j >= 0 && i <= N && j <= N) { if (F < lo) lo = F; if (F > hi) hi = F; if (C < lo) lo = C; if (C > hi) hi = C; }
    }
    if (whole) { n.hmin = lo; n.hmax = hi; } else { n.hmin = Math.min(n.hmin, lo); n.hmax = Math.max(n.hmax, hi); }
    const sx = (n.slot % PER_ROW) * S, sy = Math.floor(n.slot / PER_ROW) * S;
    if (whole) { stagePos.set(sx, sy); renderer?.copyTextureToTexture(stage, atlas, null, stagePos); }
    else {
      stageBox.min.set(i0 + 1, j0 + 1); stageBox.max.set(i1 + 2, j1 + 2);
      stagePos.set(sx + i0 + 1, sy + j0 + 1);
      renderer?.copyTextureToTexture(stage, atlas, stageBox, stagePos);
    }
    stats.uploads++;
  }

  function drop(n) {
    nodes.delete(n.key);
    if (n.slot >= 0) freeSlots.push(n.slot);
    n.slot = -1;
    if (n.parent) { n.parent.kids[n.k] = null; n.parent.nk--; }
  }
  /** Lets go of patches nothing has asked for lately, oldest first. Only leaves: a parent outlives its children. */
  function evict(count) {
    const list = [];
    for (const n of nodes.values()) if (n.nk === 0 && n.L < top && n.seen < frame - 8) list.push(n);
    list.sort((a, b) => a.seen - b.seen);
    for (let i = 0; i < count && i < list.length; i++) drop(list[i]);
  }
  function takeSlot() {
    if (!freeSlots.length || nodes.size >= Q.nodes) evict(24);
    return freeSlots.length ? freeSlots.pop() : -1;
  }

  // ---- drawing: one instanced grid of 16 x 16 cells, a quarter of a patch, no skirts.
  // A patch is drawn in quarters; a sixteenth is the same grid folded to 8 x 8.
  const geo = new THREE.InstancedBufferGeometry();
  {
    const verts = [], index = [], G = N / 2;
    for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) verts.push(i, 0, j);
    const at = (i, j) => j * (G + 1) + i;
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const a = at(i, j), b = at(i + 1, j), c = at(i, j + 1), d = at(i + 1, j + 1);
      index.push(a, c, b, b, c, d);
    }
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setIndex(index);
  }
  // iNode: corner x, z, cell, atlas slot. iSub: first texel of the part drawn (x, z), the
  // fold (1 a quarter of the patch, 0.5 a sixteenth), 1 when there is a parent to morph to.
  const iNode = new THREE.InstancedBufferAttribute(new Float32Array(MAX_INST * 4), 4);
  const iSub = new THREE.InstancedBufferAttribute(new Float32Array(MAX_INST * 4), 4);
  iNode.setUsage(THREE.DynamicDrawUsage); iSub.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('iNode', iNode); geo.setAttribute('iSub', iSub);
  geo.instanceCount = 0;

  const lampU = { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, -1e6, 0, 0)) };
  const workU = { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, -1e6, 0, 0)) };
  const C = (hex) => ({ value: new THREE.Color(hex) });
  const tex = renderer ? surfaceTextures(field.column, siteId) : { pat: null, col: null, aniso: 1 };
  if (renderer) setSurfaceQuality(Q.aniso);
  // The palette. Flat tones only; the shader never blends between them over more than a pixel.
  const P = field.polar ? {
    uCDust: '#cf9a78', uCDustPale: '#e0b596', uCRegolith: '#b98466', uCDark: '#80594f', uCRock: '#8a5f4d', uCRockPale: '#b08a72', uCRockDark: '#5e4038',
    uCPebble: '#5a3d36', uCFresh: '#9a6a55', uCStrataPale: '#c29a82', uCStrataMid: '#95695a', uCStrataDark: '#6a4a44',
  } : {
    uCDust: '#dc9a6c', uCDustPale: '#eab788', uCRegolith: '#c98155', uCDark: '#93604e', uCRock: '#a5654a', uCRockPale: '#d6a57c', uCRockDark: '#6f4234',
    uCPebble: '#66402f', uCFresh: '#b0643f', uCStrataPale: '#e6bd92', uCStrataMid: '#c48a62', uCStrataDark: '#955c45',
  };
  const uniforms = {
    tAtlas: { value: atlas }, uCam: { value: new THREE.Vector3() },
    // The point the level of detail is measured from: x, z, height above the ground, and the lag.
    uEye: { value: new THREE.Vector4(0, 0, 10, 0) }, uFocus: { value: new THREE.Vector4(0, 0, 0, 1e9) }, uLod: lodU,
    uLamps: lampU, uWork: workU, uLampOn: { value: 0 },
    tPat: { value: tex.pat }, tCol: { value: tex.col },
    uCIce: C('#eef6f9'), uCIceBare: C('#c3dceb'), uCIceDeep: C('#6f9fc2'), uCIceDust: C('#b89a86'),
    uWind: { value: new THREE.Vector4(field.cfg.wind[0], field.cfg.wind[1], field.polar ? 1 : 0, Q.aniso) },
    uSurf: { value: new THREE.Vector4(0, field.phase, 1, 0) },
    uSunGround: { value: new THREE.Vector3(0.5, 0.3, 0.8) },
    uRegOff: { value: new THREE.Vector2(...(field.cfg.tone || [0, 0])) },
  };
  for (const k in P) uniforms[k] = C(P[k]);
  if (plan) Object.assign(uniforms, {
    tPlanI: { value: plan.index }, tPlanA: { value: plan.a }, tPlanB: { value: plan.b }, tPlanL: { value: plan.lamp },
    uPlan: { value: plan.grid }, uPlanTex: { value: plan.size }, uPlanAxis: { value: plan.axis },
    uCSinter: C(field.polar ? '#5f4c48' : '#6a5148'), uCGlass: C(field.polar ? '#4d3e3d' : '#57433e'),
  });
  // Stable virgin terrain reference so voxelWorld never goes stale across clearDig() / newGround().
  const voxelTerrainRef = {
    virginHeightAt: (x, z) => model.heightAt(x, z),
    heightAt: (x, z) => model.heightAt(x, z),
    baseMaterialAt: (x, z) => model.materialAt(x, z),
    materialAt: (x, z) => model.materialAt(x, z),
  };
  const voxelWorld = createVoxelWorld(voxelTerrainRef);
  /**
   * The paint the finest level of this heightfield gives the 0.25 m nodes of a
   * 4 m voxel column (both ends included), worked out as stepJob() does it:
   * virgin height, soil, ice and drift, rounded as the atlas stores them. The
   * SDF mesh paints its untouched surface from this, so it is this ground.
   */
  function paintColumn(cx, cz) {
    const c = LAT, n = Math.round(CHUNK_WORLD_M / c) + 1, E = n + 2, x0 = cx * CHUNK_WORLD_M, z0 = cz * CHUNK_WORLD_M;
    // (the steepness tiles the ledges need, laid a few at a time; H() lays any still missing itself)
    for (let i = 0; i < 16 && !field.steepReady(x0 - 2 * c, z0 - 2 * c, x0 + (n + 1) * c, z0 + (n + 1) * c); i++) { /* one tile a call */ }
    const hb = new Float64Array(E * E), held2 = new Float32Array(n * n * 12), wkd = new Uint8Array(n * n);
    for (let j = -1; j <= n; j++) for (let i = -1; i <= n; i++) {
      hb[(j + 1) * E + i + 1] = H(x0 + i * c, z0 + j * c, c);
      if (i < 0 || j < 0 || i >= n || j >= n) continue;
      const o = (j * n + i) * 12;
      held2[o] = tag.rock; held2[o + 1] = tag.talus; held2[o + 2] = tag.rim; held2[o + 3] = tag.fill; held2[o + 4] = tag.crev; held2[o + 5] = tag.apron;
      held2[o + 6] = tag.fall; held2[o + 7] = tag.bare; held2[o + 8] = tag.idist; held2[o + 9] = tag.rockN; held2[o + 10] = tag.maskN;
      wkd[j * n + i] = tag.wk !== 0 ? 1 : 0;
    }
    const out = { h: new Float32Array(n * n), soil: new Float32Array(n * n), ice: new Float32Array(n * n), aux: new Float32Array(n * n) };
    const wx = field.cfg.wind[0], wz = field.cfg.wind[1];
    const lee = rocks.big(x0 - 60, z0 - 60, x0 + CHUNK_WORLD_M + 60, z0 + CHUNK_WORLD_M + 60, Math.max(0.5, c * 1.2), []);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = x0 + i * c, z = z0 + j * c, b = (j + 1) * E + i + 1, o = (j * n + i) * 12;
      held.rock = held2[o]; held.talus = held2[o + 1]; held.rim = held2[o + 2]; held.fill = held2[o + 3]; held.apron = held2[o + 5]; held.bare = held2[o + 7];
      held.rockN = held2[o + 9]; held.maskN = held2[o + 10];
      const iw = field.iceLook(x, z, c, held2[o + 8]);
      const sx = (hb[b + 1] - hb[b - 1]) / (2 * c), sz = (hb[b + E] - hb[b - E]) / (2 * c);
      const soil = iw > 0.99 || wkd[j * n + i] ? 1 : soilAt(x, z, atan(hypot(sx, sz)) * 57.2958, held);
      let aux = iw > 0.5 ? Math.max(held2[o + 4], held2[o + 6]) : held2[o + 3];
      for (let k = 0; k < lee.length; k++) {
        const r = lee[k], dx = x - r.x, dz = z - r.z, u = dx * wx + dz * wz;
        if (u < -r.rad || u > 8 * r.rad) continue;
        const v = Math.abs(-dx * wz + dz * wx), wdt = r.rad * (1.15 - u / (8 * r.rad));
        if (v < wdt) aux = Math.max(aux, (1 - v / wdt) * (u < 0 ? 0.3 : 1) * 1.4);
      }
      const q = j * n + i;
      out.h[q] = Math.fround(hb[b]);
      out.soil[q] = q8(soil) / 127.5;
      out.ice[q] = Math.round(clamp(iw, 0, 1) * 255) / 255;
      out.aux[q] = q4(aux) / 15;
    }
    return out;
  }
  /**
   * The ground a seam of the SDF mesh must meet. band < 0 (or none): this heightfield at level 0,
   * dig layer included (heightAt). band = L: the highest of the surfaces of levels L - 1 .. L + 1
   * there (each the triangles of its own lattice, dig layer included), since ground at that distance
   * is drawn by one of them or a morph between two. Node heights are kept for the next call.
   */
  const seamNodes = new Map();
  const SEAM_TOP_LEVEL = 8;
  function seamGround(x, z, band) {
    let h = heightAt(x, z);
    if (!(band >= 0)) return h;
    if (seamNodes.size > 20000) seamNodes.clear();
    // (No waiting on the ledges' steepness tiles here: H() lays the few a node needs itself, and
    // only levels finer than LEDGE_CELL read them. Very coarse levels stand too far off to matter.)
    for (let lv = Math.max(1, band - 1); lv <= Math.min(top, band + 1, SEAM_TOP_LEVEL); lv++) {
      const st = 2 ** lv, c = LAT * st;
      const node = (i, j) => {
        const k = `${lv},${i},${j}`;
        let v = seamNodes.get(k);
        if (v === undefined) { v = Math.fround(H(i * c, j * c, c)); seamNodes.set(k, v); }
        return v + (hasDelta() ? delta(i * st, j * st) : 0);
      };
      const gx = x / c, gz = z / c, ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
      let v;
      if (fx + fz <= 1) { const h00 = node(ix, iz); v = h00 + fx * (node(ix + 1, iz) - h00) + fz * (node(ix, iz + 1) - h00); }
      else { const h11 = node(ix + 1, iz + 1); v = h11 + (1 - fx) * (node(ix, iz + 1) - h11) + (1 - fz) * (node(ix + 1, iz) - h11); }
      if (v > h) h = v;
    }
    return h;
  }
  const voxelRenderer = createVoxelRenderer({
    voxelWorld,
    polar: field.polar,
    skyUniforms: opts.skyUniforms || null,
    quality,
    terrainUniforms: uniforms,
    terrainRamp: terrainRamp(),
    paintColumn,
    groundAt: seamGround,
    lodLevelAt: (d) => { for (let L = 0; L <= top; L++) if (d < full[L]) return L; return top; },
  });
  Object.assign(uniforms, voxelRenderer.maskUniforms);
  // Boxes round the edited ground the SDF mesh draws (voxelRenderer.pins): the ground
  // inside them is level 0, unmorphed, so the two share the 0.25 m lattice at their edges.
  const MAX_PINS = 6;
  const pinU = { value: Array.from({ length: MAX_PINS }, () => new THREE.Vector4(1e9, 1e9, 0, 0)) };
  uniforms.uPins = pinU;
  uniforms.uPinOff = pinOff;
  let pinBoxes = [], pinsSeen = -1;
  // rig: a lighting rig from gfx/light.js. With one, the light, shadows and haze
  // come from the shared model; without, the ground is lit by the scene's lights.
  // reads: paint the number of texture reads instead of the ground (for measuring).
  const makeMaterial = (rig, reads = false) => {
    const lite = Q.lite;
    const material = new THREE.MeshToonMaterial({ color: '#ffffff', gradientMap: terrainRamp() });
    material.defines = {};
    if (field.polar) material.defines.ADF_POLAR = '';
    if (plan) material.defines.ADF_PLAN = '';
    if (lite) material.defines.ADF_LITE = '';
    if (reads) material.defines.ADF_READS = '';
    material.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, uniforms, opts.skyUniforms || {});
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
          attribute vec4 iNode; attribute vec4 iSub;
          uniform sampler2D tAtlas; uniform vec4 uEye, uFocus; uniform vec3 uLod; uniform vec4 uPins[${MAX_PINS}]; uniform float uPinOff;
          varying vec3 vShade; varying vec3 vNrm; varying vec4 vMat;
          #ifdef ADF_PLAN
          varying float vWk;
          #endif
          // How far a point of the ground counts as being: from the eye (plus the lag), or from the vehicle.
          // It depends on x and z alone, so every patch gets the same answer at a shared vertex.
          // Edited ground the SDF mesh draws counts as being right under the vehicle (pins: centre, half size).
          float lodDist(vec2 p) {
            float d = min(length(vec3(p - uEye.xy, uEye.z)) + uEye.w, max(length(p - uFocus.xy) - uFocus.z, 0.0) + uFocus.w);
            for (int i = 0; i < ${MAX_PINS}; i++) d = min(d, length(max(abs(p - uPins[i].xy) - uPins[i].zw, 0.0)) + uPinOff);
            return d;
          }
          // Paint packed in a texel: soil, ice, fresh, drift; c = 0 this level's, 1 the parent's.
          vec4 matOf(vec4 s, float c) {
            float bq = s.b; bq -= floor(bq / 1048576.0) * 1048576.0;
            float fq = floor(bq / 65536.0); bq -= fq * 65536.0;
            float iC = floor(bq / 256.0), iF = bq - iC * 256.0;
            float aq = s.a, xq = floor(aq / 65536.0); aq -= xq * 65536.0;
            float sC = floor(aq / 256.0), sFn = aq - sC * 256.0, xC = floor(xq / 16.0), xF = xq - xC * 16.0;
            return vec4(mix(sFn, sC, c) / 127.5, mix(iF, iC, c) / 255.0, fq / 8.0, mix(xF, xC, c) / 15.0);
          }`)
        .replace('#include <beginnormal_vertex>', `
          // The part of the patch this instance draws: a quarter, or a sixteenth (the grid folded to half its cells).
          vec2 gv = floor(position.xz * iSub.z) + iSub.xy;
          float cell = iNode.z;
          // Odd vertices slide onto the even one before them as the patch turns into its parent.
          vec2 gt = gv - mod(gv, 2.0);
          vec2 pF = iNode.xy + gv * cell, pT = iNode.xy + gt * cell;
          float lodR = uLod.x * cell, lodA = uLod.y * lodR, lodW = (uLod.z - uLod.y) * lodR;
          float mT = clamp((lodDist(pT) - lodA) / lodW, 0.0, 1.0) * iSub.w;
          // An even vertex is its own target; an odd one goes all the way to where its target is now.
          float k = gv == gt ? 1.0 : clamp((lodDist(pF) - lodA) / lodW, 0.0, 1.0) * iSub.w;
          float slot = iNode.w;
          ivec2 org = ivec2(int(mod(slot, ${PER_ROW}.0)) * ${S} + 1, int(floor(slot / ${PER_ROW}.0)) * ${S} + 1);
          ivec2 tF = org + ivec2(gv), tT = org + ivec2(gt);
          vec4 sF = texelFetch(tAtlas, tF, 0), sT = texelFetch(tAtlas, tT, 0);
          vec2 dO = vec2(0.0), dT = vec2(0.0);
          if (k > 0.0) {
            vec2 a = vec2(0.0), b = vec2(0.0);
            if (mT < 1.0) a = vec2(texelFetch(tAtlas, tT - ivec2(1, 0), 0).r - texelFetch(tAtlas, tT + ivec2(1, 0), 0).r, texelFetch(tAtlas, tT - ivec2(0, 1), 0).r - texelFetch(tAtlas, tT + ivec2(0, 1), 0).r);
            if (mT > 0.0) b = vec2(texelFetch(tAtlas, tT - ivec2(1, 0), 0).g - texelFetch(tAtlas, tT + ivec2(1, 0), 0).g, texelFetch(tAtlas, tT - ivec2(0, 1), 0).g - texelFetch(tAtlas, tT + ivec2(0, 1), 0).g);
            dT = mix(a, b, mT);
          }
          if (k < 1.0) dO = vec2(texelFetch(tAtlas, tF - ivec2(1, 0), 0).r - texelFetch(tAtlas, tF + ivec2(1, 0), 0).r, texelFetch(tAtlas, tF - ivec2(0, 1), 0).r - texelFetch(tAtlas, tF + ivec2(0, 1), 0).r);
          vec2 dH = mix(dO, dT, k);
          vec3 objectNormal = normalize(vec3(dH.x, 2.0 * cell, dH.y));
          float top = mix(sF.r, mix(sT.r, sT.g, mT), k);
          vec2 wp = mix(pF, pT, k);
          // Soil, drift and ice are stored for this level and for the parent's, and
          // blend with the heights: nothing changes colour when a patch changes level.
          vMat = mix(matOf(sF, 0.0), mix(matOf(sT, 0.0), matOf(sT, 1.0), mT), k);
          #ifdef ADF_PLAN
          vWk = max(floor(sF.b / 1048576.0), floor(sT.b / 1048576.0));
          #endif
          vNrm = objectNormal;
          vShade = vec3(wp.x, top, wp.y);`)
        .replace('#include <begin_vertex>', 'vec3 transformed = vShade;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          ${rig ? '' : SKY_GLSL}
          uniform vec4 uLamps[8]; uniform vec4 uWork[4]; uniform float uLampOn; uniform vec3 uCam;
          ${VOX_MASK_GLSL}
          #define LAMP_REACH ${LAMP_REACH.toFixed(1)}
          ${LAMP_GLSL}
          ${SURFACE_PARS}`)
        .replace('#include <color_fragment>', `
          // Columns the SDF mesh draws (voxels.js): the same test, the other way round, there.
          if (adfVoxOwned(adfVoxColumn(vShade.xz)) > 0.5) discard;
          ${SURFACE_MAIN}
          diffuseColor.rgb *= gCol;`)
        .replace('#include <normal_fragment_maps>', `
          // Relief is painted into the normal: the lighting bands it like any other slope.
          normal = normalize(mat3(viewMatrix) * normalize(normalize(vNrm) + gTilt));`)
        .replace('#include <opaque_fragment>', `
          {
            // Warm pools of lamp light, falling off softly: a lit street is one band of light, not a row of discs.
            float lamp = 0.0;
            if (uLampOn > 0.0) {
              for (int i = 0; i < 8; i++) {
                vec4 lp = uLamps[i];
                if (lp.w <= 0.0) continue;
                vec3 dl = vShade - lp.xyz;
                float lr = length(dl.xz);
                if (lr < LAMP_REACH * lp.w) lamp += adfLampLight(lr, lp.w) * min(1.0, 36.0 / max(36.0, dl.y * dl.y));
              }
              // Worked ground is lit by every lamp of the base, from the plan (the pools above are among them).
              lamp = max(lamp, gLampMap);
              // A machine's work lights fall on whatever ground it is working.
              for (int i = 0; i < 4; i++) {
                vec4 lp = uWork[i];
                if (lp.w <= 0.0) continue;
                float lr = length(vShade.xz - lp.xz);
                if (lr < LAMP_REACH * lp.w) lamp += adfLampLight(lr, lp.w);
              }
              lamp = min(lamp, 1.0);
            }
            // gCol is already cooled for the night; lamps light the day colours.
            outgoingLight += mix(diffuseColor.rgb, vec3(0.86, 0.6, 0.42), uSurf.x * 0.8) * vec3(1.0, 0.72, 0.42) * lamp * uLampOn;
            #ifdef ADF_POLAR
            {
              // Ice stays cold whatever colour the sun is: keep the brightness, take the hue from
              // the ice. In shade it still glows a little with the light that passes through it.
              float li = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
              vec3 cold = li * mix(vec3(0.7, 0.86, 1.2), vec3(0.95, 1.0, 1.06), clamp(li * 1.25, 0.0, 1.0));
              cold = max(cold, gIceCol * vec3(0.4, 0.5, 0.74) * (1.0 - uSurf.x));
              outgoingLight = mix(outgoingLight, cold, gIce * 0.88);
            }
            #endif
            ${rig ? 'outgoingLight = adfHaze(outgoingLight, vShade);' : ''}
          }
          #include <opaque_fragment>`);
      if (reads) sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>', '#include <dithering_fragment>\n gl_FragColor = vec4(gReads / 16.0, 1.0, 0.0, 1.0);');
      if (rig) { rig.patch(sh, { kind: 'ground', world: 'vShade', haze: false }); return; }
      if (reads) return;                 // drawn alone, in a scene with no fog
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <fog_fragment>', `
          {
            vec3 vd = normalize(vShade - uCam);
            vd.y = max(vd.y, 0.0);
            float fd = uFogDensity * vFogDepth;
            gl_FragColor.rgb = mix(gl_FragColor.rgb, skyColor(normalize(vd)), 1.0 - exp(-fd * fd));
          }`);
    };
    material.customProgramCacheKey = () => `adf-mars-ground-6-${rig ? 'lit' : 'plain'}-${field.polar ? 'p' : 'e'}-${lite ? 'lite' : 'full'}${plan ? '-plan' : ''}${reads ? '-reads' : ''}`;
    return material;
  };
  let material = makeMaterial(null);
  let litRig = null, litMaterial = null;
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.name = 'terrain';
  const group = new THREE.Group();
  group.add(mesh, rocks.group, voxelRenderer.group);

  // ---- selection
  const frustum = new THREE.Frustum(), projView = new THREE.Matrix4();
  const box = new THREE.Box3();
  const camRef = opts.camera || null;
  const eye = { x: 0, z: 0, h: 10, ref: 0, set: false };       // where detail is measured from
  const foc = { x: 0, z: 0, on: false };
  const view = { x: 0, y: 0, z: 0, fx: 0, fy: 0, fz: -1, cone: 4, on: false };
  const lastCam = new THREE.Vector3(1e9, 0, 0);
  let lag = 0, lagNeed = 0, missing = 0, missingNear = 0, snap = true, culling = false, firstView = false;
  const want = [];                 // patches to build: { n: parent, k, pri }

  function eyeDist(x0, z0, s) {
    const dx = Math.max(x0 - eye.x, 0, eye.x - x0 - s), dz = Math.max(z0 - eye.z, 0, eye.z - z0 - s);
    return Math.sqrt(dx * dx + dz * dz + eye.h * eye.h);
  }
  function focDist(x0, z0, s) {
    if (!foc.on) return Infinity;
    const dx = Math.max(x0 - foc.x, 0, foc.x - x0 - s), dz = Math.max(z0 - foc.z, 0, foc.z - z0 - s);
    return Math.max(0, Math.sqrt(dx * dx + dz * dz) - focusFree);
  }
  /** Distance from the square (x0, z0, s) to the nearest pin box: what lodDist() gives there, at least. */
  function pinDist(x0, z0, s) {
    let d = Infinity;
    for (let i = 0; i < pinBoxes.length; i++) {
      const b = pinBoxes[i];
      const dx = Math.max(b[0] - (x0 + s), 0, x0 - b[2]), dz = Math.max(b[1] - (z0 + s), 0, z0 - b[3]);
      const e = Math.sqrt(dx * dx + dz * dz) + pinOff.value;
      if (e < d) d = e;
    }
    return d;
  }
  /** 1 for ground that is or may be in view, falling to 0 over the next 25 degrees outside it. */
  function viewWeight(cx, cy, cz, rad) {
    if (!view.on) return 1;
    const vx = cx - view.x, vy = cy - view.y, vz = cz - view.z, d = Math.hypot(vx, vy, vz);
    if (d <= rad) return 1;
    const ang = Math.acos(clamp((vx * view.fx + vy * view.fy + vz * view.fz) / d, -1, 1)) - Math.asin(rad / d) - view.cone;
    return ang <= 0 ? 1 : 1 - smooth(0, 0.45, ang);
  }
  /** What the view needs at no lag: marks it as in use and lists what is not built yet. */
  function scan(n) {
    n.seen = frame;
    if (n.L === 0) return;
    const T = full[n.L - 1], hs = n.size * 0.5;
    for (let k = 0; k < 4; k++) {
      const x0 = n.x0 + (k & 1) * hs, z0 = n.z0 + (k >> 1) * hs;
      const dE = eyeDist(x0, z0, hs), dV = focDist(x0, z0, hs), dF = Math.min(dV, pinDist(x0, z0, hs));
      if (dE >= T && dF >= T) continue;            // the parent's quarter will do
      const kid = n.kids[k];
      if (kid) { scan(kid); continue; }
      const near = dF < T;
      const w = near ? 1 : viewWeight(x0 + hs * 0.5, (n.hmin + n.hmax) * 0.5, z0 + hs * 0.5, hs * 0.75 + (n.hmax - n.hmin) * 0.5 + 4);
      const req = T - dE;
      if (!near && req * w > lagNeed) lagNeed = req * w;
      if (near || w > 0) missing++;
      if (dV < T) missingNear++;
      if (job && job.n.parent === n && job.n.k === k) continue;
      // For a first view (warm) the order is by what holds the whole picture back
      // most: the patch whose absence sets the lag. Otherwise what is in view first.
      want.push({ n, k, pri: near ? 1e12 : firstView ? req * w : (w >= 1 ? 1e6 : 0) + req * (0.05 + w) });
    }
  }
  let inst = 0;
  function emit(n, ox, oz, fold) {
    if (inst >= MAX_INST) return;
    const a = iNode.array, b = iSub.array, o = inst * 4;
    a[o] = n.x0; a[o + 1] = n.z0; a[o + 2] = n.cell; a[o + 3] = n.slot;
    b[o] = ox; b[o + 1] = oz; b[o + 2] = fold; b[o + 3] = n.pc ? 1 : 0;
    inst++;
  }
  function inView(x0, z0, s, lo, hi) {
    if (!culling) return true;
    const pad = s * 0.02 + 2;
    box.min.set(x0, lo - pad, z0); box.max.set(x0 + s, hi + pad, z0 + s);
    return frustum.intersectsBox(box);
  }
  /**
   * Draws a patch at the present lag, quarter by quarter. A quarter beyond the
   * patch's own range needs nothing the parent does not hold: the parent draws it
   * (a sixteenth of itself). A quarter beyond the children's range the patch draws.
   * Anything nearer goes to the child. So the ground a level draws never reaches
   * further past its range than the diagonal of a quarter, which is what lets the
   * morph take a third of the range instead of a sixth.
   */
  function draw(n) {
    if (!inView(n.x0, n.z0, n.size, n.hmin, n.hmax)) return;
    const p = n.parent, hs = n.size * 0.5, T1 = full[n.L], T0 = n.L > 0 ? full[n.L - 1] : -1, H2 = N / 2, H4 = N / 4;
    let own = 0, up = 0;
    for (let k = 0; k < 4; k++) {
      const x0 = n.x0 + (k & 1) * hs, z0 = n.z0 + (k >> 1) * hs;
      const d = Math.min(eyeDist(x0, z0, hs) + lag, focDist(x0, z0, hs), pinDist(x0, z0, hs));
      if (p && d >= T1) { up |= 1 << k; continue; }
      const kid = n.L > 0 ? n.kids[k] : null;
      if (!kid || d >= T0) own |= 1 << k; else draw(kid);
    }
    for (let k = 0; k < 4; k++) {
      if (!((own | up) & (1 << k)) || !inView(n.x0 + (k & 1) * hs, n.z0 + (k >> 1) * hs, hs, n.hmin, n.hmax)) continue;
      if (own & (1 << k)) emit(n, (k & 1) * H2, (k >> 1) * H2, 1);
      else emit(p, (n.k & 1) * H2 + (k & 1) * H4, (n.k >> 1) * H2 + (k >> 1) * H4, 0.5);
    }
  }

  /**
   * The frame's allowance, shared: a quarter of it to scattering stones (so that a
   * camera that never rests still gets its stones), the rest to building patches,
   * most wanted first; what the patches leave goes to the stones.
   */
  function work(deadline, budget, skipRocks = false, strict = false) {
    if (!skipRocks && rocks.pending) rocks.work(Math.min(deadline, performance.now() + budget * 0.25));
    if (strict && performance.now() > deadline) return;
    if (job && !stepJob(job, deadline, strict)) return;
    if (want.length) {
      want.sort((a, b) => b.pri - a.pri);
      for (let i = 0; i < want.length; i++) {
        if (performance.now() > deadline) return;
        const w = want[i], p = w.n;
        if (p.kids[w.k] || p.slot < 0) continue;
        job = startJob(p.L - 1, p.ix * 2 + (w.k & 1), p.iz * 2 + (w.k >> 1), p, w.k);
        if (!stepJob(job, deadline, strict)) return;
      }
    }
    if (!skipRocks) rocks.work(deadline);
  }

  // ---- digging
  const listeners = new Set();
  const dirty = [];
  function changed(x0, z0, x1, z1) {
    dirty.push([x0, z0, x1, z1]);
    for (const fn of listeners) fn(x0, z0, x1, z1);
  }
  // The engine's ground reads this terrain's lattice and the model's materials (kept by node once asked).
  const groundSource = { node: (gx, gz) => baseNode(gx, gz), material: lattice({ heightAt: () => 0, materialAt: model.materialAt }).material };
  let ground = null;
  function newGround() {
    ground = createGround(groundSource);
    // After every bite: copy the height changes it made into the dense tiles, then tell the drawing and the listeners.
    ground.onChange((x0, z0, x1, z1) => {
      const gx0 = Math.round(x0 / LAT), gz0 = Math.round(z0 / LAT), gx1 = Math.round(x1 / LAT), gz1 = Math.round(z1 / LAT);
      for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
        const d = ground.layersAt(gx * LAT, gz * LAT)?.[0] ?? 0;
        if (d !== delta(gx, gz)) digTile(gx, gz)[(gz & 31) * 32 + (gx & 31)] = d;
      }
      changed(x0, z0, x1, z1);
    });
  }
  newGround();
  const materialAt = (x, z) => ground.materialAt(x, z);
  // The founder's ground is not the test range's to change. dig() and dump() are the range's (the
  // engine's own bites go through ground.apply): a bite is refused where anything the base has made
  // (a road, a floor, a slab, a pad, a bank, a pit, a heap) or anything it has placed lies within
  // KEEP_M, or within what the bite could disturb: the pit it deepens slumps wider with every bite.
  const KEEP_M = 8, TAN_REPOSE = Math.tan(GROUND_REPOSE_DEG * Math.PI / 180);
  let keptAt = 0;
  function kept(x, z, reach) {
    const works = model.works;
    if (!works?.count) return false;
    if (!works.clear(x, z, KEEP_M - 1) && !(works.keep(x, z) < Math.max(KEEP_M, reach) + 3)) return false;
    keptAt = performance.now();
    return true;
  }
  const authoritativeVoxelCols = new Set();
  const serverChunkRevs = new Map();
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  /**
   * Whether a chunk payload is the legacy v1 form (0.5 m material bytes of an 8 m chunk,
   * cx/cy/cz in 8 m chunks): version byte 1, or raw `data` without `sdf`.
   */
  function legacyPayload(c) {
    if (c.sdf) return false;
    if (typeof c.b64 === 'string' && c.b64.length >= 2) return ((B64.indexOf(c.b64[0]) << 2) | (B64.indexOf(c.b64[1]) >> 4)) === 1;
    if (c.rle && c.rle.length) return c.rle[0] === 1;
    return !!c.data;
  }
  /** The 4 m voxel columns a chunk payload writes. */
  function payloadColumns(c, legacy) {
    if (!legacy) return [`${c.cx},${c.cz}`];
    const out = [];
    for (let k = 0; k < 2; k++) for (let i = 0; i < 2; i++) out.push(`${2 * c.cx + i},${2 * c.cz + k}`);
    return out;
  }
  /** Whether a chunk payload decodes (a malformed one is left out before anything is loaded). */
  function payloadOk(c) {
    try {
      if (c.sdf || c.data) {
        if (c.sdf && c.sdf.length !== CHUNK_VOLUME) return false;
        return !c.data || c.data.length === CHUNK_VOLUME;
      }
      let dec = null;
      if (c.rle) dec = decodeChunkRLE(c.rle instanceof Uint8Array ? c.rle : Uint8Array.from(c.rle));
      else if (typeof c.b64 === 'string') dec = decodeChunkRLE(base64ToRle(c.b64));
      else return true;                                // no field: drops the chunk
      return !!dec && (!dec.sdf || dec.sdf.length === CHUNK_VOLUME) && (!dec.data || dec.data.length === CHUNK_VOLUME);
    } catch {
      return false;
    }
  }
  function applyVoxelChunks(chunks, options = {}) {
    const list = Array.isArray(chunks) ? chunks : [];
    const { replaceBox = null, forceReplace = false } = options || {};
    if (!list.length && !replaceBox) return;
    const toLoad = [];
    const incomingKeys = new Set();
    const touchedCols = new Set();
    for (const c of list) {
      if (!c || !Number.isFinite(c.cx) || !Number.isFinite(c.cy) || !Number.isFinite(c.cz)) continue;
      const legacy = legacyPayload(c);
      // (revisions of legacy chunks are kept under their own keys: their coordinates are 8 m chunks)
      const k = `${legacy ? 'v1:' : ''}${c.cx},${c.cy},${c.cz}`;
      if (legacy) for (let j = 0; j < 2; j++) for (let kk = 0; kk < 2; kk++) for (let i = 0; i < 2; i++) incomingKeys.add(`${2 * c.cx + i},${2 * c.cy + j},${2 * c.cz + kk}`);
      else incomingKeys.add(k);
      // A resync after a gap (forceReplace) takes the server's chunk whatever revision was held:
      // the server may have been reset, and a stale chunk kept here would never be replaced.
      const heldRev = serverChunkRevs.get(k);
      if (!forceReplace && Number.isFinite(c.rev) && heldRev !== undefined && c.rev < heldRev) continue;
      if (!payloadOk(c)) continue;
      toLoad.push({ c, k, legacy });
    }
    if (Array.isArray(replaceBox) && replaceBox.length === 4) {
      const existing = voxelWorld.chunksInBox(replaceBox[0], replaceBox[1], replaceBox[2], replaceBox[3]);
      for (const ch of existing) {
        if (incomingKeys.has(ch.key)) continue;
        // (a payload with no field drops the chunk)
        toLoad.push({ c: { cx: ch.cx, cy: ch.cy, cz: ch.cz }, k: ch.key, legacy: false, drop: true });
        if (forceReplace) serverChunkRevs.delete(ch.key);
      }
    }
    if (!toLoad.length) return;
    let failed = null;
    try {
      voxelWorld.loadChunks(toLoad.map((t) => t.c));
    } catch {
      // Part of the batch may have gone in without its change being told: load what loads one by
      // one, then tell the drawing and the mirror about every column the batch named.
      failed = new Set();
      for (const t of toLoad) {
        try { voxelWorld.loadChunk(t.c); } catch { failed.add(t); }
      }
    }
    for (const t of toLoad) {
      const { c, k, legacy, drop } = t;
      for (const ck of payloadColumns(c, legacy)) touchedCols.add(ck);
      if (failed?.has(t)) continue;
      if (!drop && Number.isFinite(c.rev)) serverChunkRevs.set(k, c.rev);
      else if (legacy || !voxelWorld.getChunk(c.cx, c.cy, c.cz)) serverChunkRevs.delete(k);
    }
    for (const ck of touchedCols) {
      const [cx, cz] = ck.split(',').map(Number);
      if (voxelWorld.hasEditsInColumn(cx, cz)) authoritativeVoxelCols.add(ck);
      else authoritativeVoxelCols.delete(ck);
    }
    if (failed) {
      const cols = [...touchedCols].map((ck) => ck.split(',').map(Number));
      voxelRenderer.refreshColumns(cols);
      mirrorColumns(cols);
    }
  }
  /**
   * Copies the top surface of the given voxel columns ([[cx, cz], ...], 4 m) into sdfDig,
   * then redraws them. A column without edits goes back to the dig layer.
   */
  const CPC = Math.round(CHUNK_WORLD_M / LAT);
  function mirrorColumns(list) {
    if (!list.length) return;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    const seen = new Set();
    for (const [cx, cz] of list) {
      const edited = voxelWorld.hasEditsInColumn(cx, cz);
      const gx0 = cx * CPC, gz0 = cz * CPC;
      for (let j = 0; j < CPC; j++) for (let i = 0; i < CPC; i++) {
        const gx = gx0 + i, gz = gz0 + j, k = tkey(gx >> 5, gz >> 5), o = (gz & 31) * 32 + (gx & 31);
        let t = sdfDig.get(k);
        if (!edited) { if (t) { t[o] = NaN; seen.add(k); } continue; }
        if (!t) { t = new Float32Array(32 * 32).fill(NaN); sdfDig.set(k, t); }
        const y = voxelWorld.columnSurfaceY(gx * LAT, gz * LAT);
        let d = Number.isFinite(y) ? y - model.heightAt(gx * LAT, gz * LAT) : NaN;
        // (the field is stored to half a centimetre: untouched ground is untouched)
        if (Math.abs(d) < 0.006) d = 0;
        t[o] = d;
      }
      x0 = Math.min(x0, cx * CHUNK_WORLD_M); z0 = Math.min(z0, cz * CHUNK_WORLD_M);
      x1 = Math.max(x1, (cx + 1) * CHUNK_WORLD_M); z1 = Math.max(z1, (cz + 1) * CHUNK_WORLD_M);
    }
    for (const k of seen) { const t = sdfDig.get(k); if (t && t.every((v) => v !== v)) sdfDig.delete(k); }
    lastDigKey = NaN; lastDig = null; lastSdf = null;
    changed(x0 - LAT, z0 - LAT, x1 + LAT, z1 + LAT);
  }
  voxelWorld.onChange((touchedKeys) => {
    const list = [], cols = new Set();
    const add = (cx, cz) => { const ck = `${cx},${cz}`; if (!cols.has(ck)) { cols.add(ck); list.push([cx, cz]); } };
    if (touchedKeys) for (const key of touchedKeys) { const [cx, , cz] = String(key).split(',').map(Number); if (Number.isFinite(cx) && Number.isFinite(cz)) add(cx, cz); }
    else for (const c of voxelWorld.activeColumns()) add(c.cx, c.cz);
    mirrorColumns(list);
  });
  function syncVoxelBite(bite) {
    if (!bite) return;
    voxelWorld.applyBite(bite, ground);
  }
  /** Keys of the voxel columns in the square (x0, z0, w). */
  function tileColumns(x0, z0, w) {
    const out = [], c0 = Math.floor(x0 / CHUNK_WORLD_M + 1e-6), r0 = Math.floor(z0 / CHUNK_WORLD_M + 1e-6), n = Math.max(1, Math.round(w / CHUNK_WORLD_M));
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) out.push(`${c0 + i},${r0 + j}`);
    return out;
  }
  function dropVoxelColumns(cols) {
    if (!Array.isArray(cols) || !cols.length) return;
    const clears = [];
    for (const col of cols) {
      if (!col) continue;
      // [{ cx, cz }] voxel columns, or [{ tx, tz }] the engine's 8 m ground tiles (machines.js).
      const tile = col.cx === undefined && col.tx !== undefined;
      const a = tile ? col.tx : col.cx, b = tile ? col.tz : col.cz, w = tile ? 32 * LAT : CHUNK_WORLD_M;
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      for (const ck of tileColumns(a * w, b * w, w)) authoritativeVoxelCols.delete(ck);
      const list = voxelWorld.chunksInBox(a * w, b * w, (a + 1) * w - 0.01, (b + 1) * w - 0.01);
      for (const ch of list) {
        serverChunkRevs.delete(ch.key);
        clears.push({ cx: ch.cx, cy: ch.cy, cz: ch.cz });
      }
    }
    if (clears.length) voxelWorld.loadChunks(clears);
  }

  function digAt(x, z, radius, depth) {
    // The engine's limits on one bite (shared/ground.js): its planner never asks for more, so neither does the range.
    radius = Math.min(Math.max(radius, LAT * 0.75), MAX_BITE_RADIUS_M); depth = Math.min(Math.max(0, depth), MAX_BITE_DEPTH_M);
    const material = ground.materialAt(x, z);
    if (!(depth > 0)) return { volume_m3: 0, material, soil: [0, 0] };
    // (how far this bite's slump can run: the engine's own figure, shared/ground.js spread())
    const dug = Math.max(0, model.heightAt(x, z) - heightAt(x, z));
    if (kept(x, z, radius + (depth + dug) / TAN_REPOSE + 0.75)) return { volume_m3: 0, material, soil: [0, 0], refused: 'kept' };
    const bite = { kind: 'dig', rule: 2, x, z, radius, depth, cap_m3: MAX_BITE_VOLUME_M3 };
    const edit = ground.apply(bite);
    if (edit.volume_m3 > 0) voxelWorld.applyBite(bite, ground);
    return { volume_m3: edit.volume_m3, material, soil: edit.soil };
  }
  /** Tips soil at (x, z). Returns the volume that found no room (the cone may not pass the rim of its window). */
  function dumpAt(x, z, volume) {
    if (!(volume > 0)) return 0;
    // (a cone at repose, and the run of it down what is already piled there)
    if (kept(x, z, 2 * Math.cbrt(3 * volume / (Math.PI * TAN_REPOSE)) + Math.max(0, heightAt(x, z) - model.heightAt(x, z)) / TAN_REPOSE + 2)) return volume;
    let left = volume;
    // A load too big for one cone goes down as several, each beside the last.
    for (let k = 0; k < 6 && left > 1e-9; k++) {
      const a = k * 2.399963, r = k ? 0.9 * Math.sqrt(k) : 0;
      const bite = { kind: 'dump', rule: 2, x: x + Math.cos(a) * r, z: z + Math.sin(a) * r, soil: [0, left] };
      const edit = ground.apply(bite);
      if (edit.volume_m3 > 0) voxelWorld.applyBite(bite, ground);
      left -= edit.volume_m3;
    }
    return Math.max(0, left);
  }
  function applyDirty() {
    if (!dirty.length) return;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const d of dirty) { x0 = Math.min(x0, d[0]); z0 = Math.min(z0, d[1]); x1 = Math.max(x1, d[2]); z1 = Math.max(z1, d[3]); }
    dirty.length = 0;
    // Only the texels the change reaches are worked out and uploaded again: a pit
    // touches one vertex of a distant patch and that patch costs one vertex.
    for (const n of nodes.values()) {
      const c = n.cell;
      const i0 = Math.max(-1, Math.floor((x0 - n.x0) / c) - 2), i1 = Math.min(N + 1, Math.ceil((x1 - n.x0) / c) + 2);
      const j0 = Math.max(-1, Math.floor((z0 - n.z0) / c) - 2), j1 = Math.min(N + 1, Math.ceil((z1 - n.z0) / c) + 2);
      if (i0 > i1 || j0 > j1) continue;
      compose(n, i0, j0, i1, j1);
    }
    rocks.moved(x0, z0, x1, z1);
  }

  /**
   * The server's ground. `tiles` are stored tiles in the wire form of docs/WORLD.md ("Tiles"):
   * each replaces this terrain's copy of that tile, in the engine's ground and in what is drawn.
   * The bites of plans still running are the caller's to apply, at their times, with
   * terrain.ground.apply(bite): the same rule on the same lattice as the server's, and it is
   * drawn as any digging here is. clearDig() puts the site's own ground back.
   */
  function setTiles(tiles) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    const w = 32 * LAT;
    const syncTiles = [];
    for (const t of tiles) {
      ground.replace(t);
      const d = digTile(t.tx * 32, t.tz * 32);
      d.fill(0);
      for (let i = 0; i < t.cells.length; i += 3) d[t.cells[i]] = t.cells[i + 1];
      x0 = Math.min(x0, t.tx * w); z0 = Math.min(z0, t.tz * w); x1 = Math.max(x1, t.tx * w + w); z1 = Math.max(z1, t.tz * w + w);
      // (a ground tile is 8 m, a voxel column 4 m: the server's chunks for any of its columns are the truth there)
      if (!tileColumns(t.tx * w, t.tz * w, w).some((ck) => authoritativeVoxelCols.has(ck))) syncTiles.push(t);
    }
    if (syncTiles.length) voxelWorld.syncFromGroundTiles(syncTiles, ground);
    if (x1 > x0) changed(x0 - 1, z0 - 1, x1 + 1, z1 + 1);
  }

  /** Puts back the site's own ground in the given tiles ([{ tx, tz }], the engine's 8 m tiles) and leaves the rest as it is. */
  function dropTiles(tiles) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    const w = 32 * LAT;
    for (const t of tiles) {
      if (!dig.delete(tkey(t.tx, t.tz))) continue;
      ground.replace({ tx: t.tx, tz: t.tz, cells: [] });
      x0 = Math.min(x0, t.tx * w); z0 = Math.min(z0, t.tz * w); x1 = Math.max(x1, t.tx * w + w); z1 = Math.max(z1, t.tz * w + w);
    }
    lastDigKey = NaN; lastDig = null; lastSdf = null;
    if (x1 > x0) changed(x0 - 1, z0 - 1, x1 + 1, z1 + 1);
  }

  /** Puts back all ground that was dug or piled, and the stones that went with it. */
  function clearDig() {
    authoritativeVoxelCols.clear();
    serverChunkRevs.clear();
    if (voxelWorld.stats().chunks > 0) voxelWorld.clear();
    if (sdfDig.size) {
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      const w = 32 * LAT;
      for (const k of sdfDig.keys()) {
        const tx = Math.floor(k / 65536) - 32768, tz = (k % 65536) - 32768;
        x0 = Math.min(x0, tx * w); z0 = Math.min(z0, tz * w); x1 = Math.max(x1, tx * w + w); z1 = Math.max(z1, tz * w + w);
      }
      sdfDig.clear(); lastDigKey = NaN; lastSdf = null;
      changed(x0 - 1, z0 - 1, x1 + 1, z1 + 1);
    }
    if (!dig.size) return;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    const w = 32 * LAT;
    for (const k of dig.keys()) {
      const tx = Math.floor(k / 65536) - 32768, tz = (k % 65536) - 32768;
      x0 = Math.min(x0, tx * w); z0 = Math.min(z0, tz * w); x1 = Math.max(x1, tx * w + w); z1 = Math.max(z1, tz * w + w);
    }
    dig.clear(); lastDigKey = NaN; lastDig = null; lastSdf = null;
    newGround();
    rocks.restore();
    changed(x0 - 1, z0 - 1, x1 + 1, z1 + 1);
  }

  /** Drops every patch and builds the four that cover the site. */
  function resetNodes() {
    dropJob();
    nodes.clear(); tops.length = 0;
    freeSlots.length = 0; for (let i = SLOTS - 1; i >= 0; i--) freeSlots.push(i);
    for (let iz = -1; iz <= 0; iz++) for (let ix = -1; ix <= 0; ix++) tops.push(buildNow(top, ix, iz, null, 0));
    snap = true;
  }

  // ?overlay=0: the base scene still lays its own paint and earth over the ground until it is reworked.
  // For looking at this ground alone they are hidden from here, by the role the base gives its meshes.
  const noOverlay = typeof location !== 'undefined' && /[?&]overlay=0\b/.test(`${location.search}${location.hash}`);
  function hideOverlay() {
    let top = group;
    while (top.parent) top = top.parent;
    top.traverse((o) => { if (o.isMesh && (o.userData.role === 'paint' || o.userData.role === 'earth')) o.visible = false; });
  }

  // ---- per frame
  const LAG_RATE = 1.2;            // share of the lag paid back per second
  function update(cameraPosition, dt = 0, camera = camRef, focus = null, budget = 0, updateOpts = null) {
    const t0 = performance.now();
    frame++;
    if (!tops.length) resetNodes();
    uniforms.uCam.value.copy(cameraPosition);
    // Detail is measured from the camera's place on the map and its height above the ground there.
    const moved = lastCam.distanceTo(cameraPosition), ground = heightApprox(cameraPosition.x, cameraPosition.z);
    lastCam.copy(cameraPosition);
    const airborne = !!updateOpts?.airborne;
    const fastAirborne = !firstView && airborne;
    if (!eye.set || !(dt > 0)) {
      snap = !airborne;
      eye.ref = ground;
      eye.set = true;
    } else if (!fastAirborne && moved > 25 + 1.5 * eye.h) {
      snap = true;
      eye.ref = ground;
    } else {
      const lim = (fastAirborne ? 6 : 2) * dt * (eye.h + 2);
      eye.ref += clamp(ground - eye.ref, -lim, lim);
      if (fastAirborne) snap = false;
    }
    eye.x = cameraPosition.x; eye.z = cameraPosition.z; eye.h = Math.max(0.5, cameraPosition.y - eye.ref);
    // The full contact surface stays beneath the vehicle even when the chase camera zooms out.
    if (focus) { foc.x = focus.x; foc.z = focus.z; foc.on = true; uniforms.uFocus.value.set(focus.x, focus.z, focusFree, 0); }
    else { foc.on = false; uniforms.uFocus.value.set(0, 0, 0, 1e9); }
    // The SDF mesh first: the ground it draws is pinned at level 0 before the patches are chosen.
    voxelRenderer.update(cameraPosition, camera);
    if (voxelRenderer.pinsVersion !== pinsSeen) {
      pinsSeen = voxelRenderer.pinsVersion;
      pinBoxes = voxelRenderer.pins.slice(0, MAX_PINS);
      pinU.value.forEach((v, i) => {
        const b = pinBoxes[i];
        if (b) v.set((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, (b[2] - b[0]) / 2, (b[3] - b[1]) / 2); else v.set(1e9, 1e9, 0, 0);
      });
    }
    applyDirty();
    culling = !!camera; view.on = culling;
    if (camera) {
      camera.updateMatrixWorld();
      projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projView);
      const e = camera.matrixWorld.elements;
      view.x = e[12]; view.y = e[13]; view.z = e[14]; view.fx = -e[8]; view.fy = -e[9]; view.fz = -e[10];
      view.cone = Math.atan(Math.tan((camera.fov || 60) * Math.PI / 360) * Math.hypot(1, camera.aspect || 1)) + 0.03;
    }
    lagNeed = 0; missing = 0; missingNear = 0; want.length = 0;
    for (const n of tops) scan(n);
    if (snap) { lag = lagNeed; if (!missing) snap = false; }
    else lag = Math.max(lagNeed, lag - Math.min(dt, 0.1) * LAG_RATE * Math.max(lag, eye.h, 2));
    uniforms.uEye.value.set(eye.x, eye.z, eye.h, lag);
    inst = 0;
    for (const n of tops) draw(n);
    geo.instanceCount = inst;
    iNode.needsUpdate = true; iSub.needsUpdate = true;
    iNode.clearUpdateRanges(); iSub.clearUpdateRanges();
    iNode.addUpdateRange(0, inst * 4); iSub.addUpdateRange(0, inst * 4);
    // The surface shader's view of the sun and the hour, from the sky's uniforms.
    const su = opts.skyUniforms;
    if (su?.uSunDir) { const d = su.uSunDir.value; uniforms.uSunGround.value.set(d.x, d.z, Math.max(0, d.y)); }
    if (su?.uNight) uniforms.uSurf.value.x = su.uNight.value;
    // The allowance. Moving: Q.work, or an eighth of the frame where frames are long
    // anyway. After a cut, or at rest with the picture still coarse, nobody is watching
    // for a dropped frame and the detail is wanted now: three times that.
    // During fast airborne EDL flyover, cap strictly to <= 2.5 ms and never escalate to 30 ms snap stalls.
    if (!(budget > 0)) {
      if (fastAirborne) {
        budget = Math.min(1.6, Q.work);
      } else {
        budget = Math.max(Q.work, Math.min(dt, 0.1) * 125);
        if (snap || (missing && moved < 0.002 * (eye.h + 5))) budget = Math.min(30, budget * 3);
      }
    }
    const skipRocks = !firstView && airborne && eye.h > 70;
    const t1 = performance.now();
    if (!skipRocks) rocks.update(cameraPosition, eye.h, firstView);
    const t2 = performance.now();
    work(t0 + budget, budget, skipRocks, fastAirborne);
    if (noOverlay && frame % 20 === 1) hideOverlay();
    stats.nodes = inst; stats.verts = inst * (N / 2 + 1) * (N / 2 + 1); stats.tris = inst * N * N / 2;
    stats.pending = missing + (job ? 1 : 0) + (lag > lagNeed + 0.02 * eye.h + 0.25 ? 1 : 0) + rocks.pending;
    stats.lag = lag; stats.kept = nodes.size; stats.tiles = tiles.size; stats.rocks = rocks.count; stats.samples = field.calls; stats.near = missingNear; stats.stonesNear = rocks.pendingNear;
    // Where the frame's time went: choosing patches, redrawing the stone lists, building.
    stats.workMs = performance.now() - t0; stats.selectMs = t1 - t0; stats.stonesMs = t2 - t1;
  }

  /**
   * Builds what the first view needs, reporting progress.
   *   first    stop as soon as the picture is close: what is still missing would
   *            only draw the ground as if the camera stood three quarters of its
   *            height further off (plus 10 m), the vehicle's own ground is whole
   *            and the nearest stones lie. The rest is built over the following
   *            frames inside update()'s allowance, and the picture sharpens
   *            smoothly as it arrives (the lag is paid back, nothing switches).
   *   slice    milliseconds of building between two breaths (a number or a
   *            function, so the caller can hurry a warm-up that has become urgent)
   *   breathe  how to hand the frame back in between (default: a zero timeout)
   * Resolves true when it ran to its end, false when isCurrent() said stop.
   */
  async function warm(camera, { progress, focus, isCurrent = () => true, first = false, slice = 40, breathe = null } = {}) {
    eye.set = false;
    let done = false;
    if (!tops.length && breathe) {
      // The four patches that cover the site, a few rows at a time (update() would build them in one go).
      dropJob();
      nodes.clear();
      freeSlots.length = 0; for (let i = SLOTS - 1; i >= 0; i--) freeSlots.push(i);
      const made = [];
      for (let iz = -1; iz <= 0; iz++) for (let ix = -1; ix <= 0; ix++) {
        const jb = job = startJob(top, ix, iz, null, 0);
        while (!stepJob(jb, performance.now() + Math.min(typeof slice === 'function' ? slice() : slice, 8))) {
          await breathe();
          if (!isCurrent() || job !== jb) return false;
        }
        made.push(jb.n);
      }
      if (!tops.length) { tops.push(...made); snap = true; }
    }
    for (let s = 0; s < 4000 && !done; s++) {
      const ms = typeof slice === 'function' ? slice() : slice, end = performance.now() + ms;
      // A first view chooses again every few milliseconds: each patch built shows which of its quarters is wanted next.
      do {
        firstView = first;
        update(camera.position, 0, camera, focus, first ? Math.min(ms, 5) : ms);
        firstView = false;
        done = first ? lagNeed <= 0.75 * eye.h + 10 && !missingNear && !rocks.pendingNear : !stats.pending;
      } while (first && !done && performance.now() < end);
      if (done) break;
      progress?.(0.2 + 0.75 * Math.min(1, s / 25));
      await (breathe ? breathe() : new Promise((r) => setTimeout(r, 0)));
      if (!isCurrent()) return false;
    }
    // From here on what is missing arrives a little a frame: let the lag run down smoothly, not in steps.
    if (first && missing) { snap = false; lag = Math.max(lag, lagNeed); }
    return true;
  }

  function applyMaterials() {
    material.dispose(); litMaterial?.dispose();
    material = makeMaterial(null);
    litMaterial = litRig ? makeMaterial(litRig) : null;
    mesh.material = litMaterial || material;
  }

  return {
    group, meta, cell: LAT, reposeDeg: REPOSE_DEG, stats, _field: field, _uniforms: uniforms,
    model, layout: model.layout, plan,
    voxels: voxelWorld, voxelRenderer,
    /** For checking: the paint the SDF mesh gets for a column, and what a built level-0 patch holds at a node. */
    _paintColumn: paintColumn,
    _patchPaint(gx, gz) {
      const n = nodes.get(nkey(0, Math.floor(gx / N), Math.floor(gz / N)));
      if (!n) return null;
      const o = ((gz - n.gz0) + 1) * S + (gx - n.gx0) + 1, pa = n.pa[o];
      return { h: n.bf[o], soil: (pa & 255) / 127.5, aux: ((pa >> 16) & 15) / 15, ice: (n.pb[o] & 255) / 255 };
    },
    get voxelStats() { return voxelRenderer.stats; },
    size: Math.round(2 * Math.min(field.dataLim, 40000)),
    heightAt, heightOnce, normalAt, materialAt, heightApprox, rocksNear: rocks.near,
    /** The engine's ground this terrain digs with (shared/ground.js): layers, marks, bites. Replaced by clearDig(). */
    get ground() { return ground; },
    flats: field.cfg.flats.map((f) => ({ x: f.x, z: f.z, hx: f.hx, hz: f.hz })),
    features: field.cfg.buttes.map((b) => ({ name: b.name, x: b.x, z: b.z, r: b.r, h: b.h })),
    iceDistance: field.iceDist,
    dig: digAt, dump: dumpAt, clearDig, setTiles, dropTiles,
    applyVoxelChunks, syncVoxelBite, dropVoxelColumns,
    /** When dig() or dump() last refused because the place is the founder's (performance.now()), 0 if never. */
    get keptAt() { return keptAt; },
    /** Whether (x, z) is ground the range may not dig or tip on. */
    kept: (x, z) => { const works = model.works; return !!works?.count && (works.clear(x, z, KEEP_M - 1) || works.keep(x, z) < KEEP_M + 3); },
    sampleGrid(cx, cz, m, c, out = new Float32Array(m * m)) {
      const half = ((m - 1) * c) / 2;
      for (let iz = 0; iz < m; iz++) for (let ix = 0; ix < m; ix++) out[iz * m + ix] = heightAt(cx - half + ix * c, cz - half + iz * c);
      return out;
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** Net volume of all dig/dump changes, m^3. Zero when everything dug was dumped. */
    _digVolume() { let v = 0; for (const t of dig.values()) for (let i = 0; i < t.length; i++) v += t[i]; return v * LAT * LAT; },
    /**
     * Kept for callers written when the base graded its own pads. The ground under a base is the
     * layout's now (mars/{site}-layout.json), the same for the server: this does nothing and says so.
     */
    setPads() { return false; },
    setLamps(list, on) {
      lampU.value.forEach((v, i) => { const l = list[i]; if (l) v.set(l.x, l.y, l.z, l.range); else v.set(0, -1e6, 0, 0); });
      uniforms.uLampOn.value = on;
    },
    /** The work lights of machines near the camera: up to four pools [{ x, z, range }] that move with them. */
    setWorkLights(list) {
      workU.value.forEach((v, i) => { const l = list[i]; if (l) v.set(l.x, 0, l.z, l.range); else if (v.w) v.set(0, -1e6, 0, 0); });
    },
    update, warm,
    /** Ground height as drawn on a grid of the given cell size (no dig layer); for the light bake. */
    groundAt: (x, z, cell) => H(x, z, cell),
    /** Draw the ground and rocks with a lighting rig (gfx/light.js), or null for the old lighting. */
    setLighting(rig) {
      if (rig === litRig) return;
      litRig = rig;
      rocks.setLighting(rig);
      voxelRenderer.setLighting(rig);
      applyMaterials();
    },
    get quality() { return quality; },
    /** 'full' or 'phone': how far each level of detail reaches, how much is painted and how many stones are drawn. */
    setQuality(q) {
      if (!QUALITY[q] || q === quality) return;
      quality = q; Q = QUALITY[q];
      setLod();
      uniforms.uWind.value.w = Q.aniso;
      if (renderer) setSurfaceQuality(Q.aniso);
      rocks.setQuality(q);
      voxelRenderer.setQuality(q);
      applyMaterials();
      trimTiles();
      snap = true;
    },
    /**
     * For measuring: draws the ground alone with each pixel showing how many texture
     * reads it made. Returns the mean over the ground's pixels and their share of the screen.
     */
    countReads(camera = camRef) {
      const size = renderer.getDrawingBufferSize(new THREE.Vector2()), w = size.x, h = size.y;
      const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, colorSpace: THREE.NoColorSpace });
      const m = makeMaterial(null, true), keep = mesh.material, prev = renderer.getRenderTarget(), rv = rocks.group.visible, vv = voxelRenderer.group.visible, parent = group.parent;
      mesh.material = m; rocks.group.visible = false; voxelRenderer.group.visible = false;
      const sc = new THREE.Scene();
      sc.add(group);
      renderer.setRenderTarget(rt); renderer.clear(true, true, true);
      renderer.render(sc, camera);
      const px = new Uint8Array(w * h * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, w, h, px);
      renderer.setRenderTarget(prev);
      if (parent) parent.add(group); else sc.remove(group);
      mesh.material = keep; rocks.group.visible = rv; voxelRenderer.group.visible = vv; m.dispose(); rt.dispose();
      let sum = 0, n = 0, max = 0;
      const hist = new Array(17).fill(0);
      for (let i = 0; i < px.length; i += 4) if (px[i + 1] > 128) { const r = Math.round(px[i] / 255 * 16); sum += r; n++; if (r > max) max = r; hist[r]++; }
      return { reads: n ? sum / n : 0, share: n / (w * h), screen: sum / (w * h), max, pixels: [w, h], hist };
    },
    dispose() {
      dropJob();
      litMaterial?.dispose();
      geo.dispose(); material.dispose(); atlas.dispose(); stage.dispose(); rocks.dispose(); voxelRenderer.dispose(); plan?.dispose();
      nodes.clear(); tops.length = 0; tiles.clear(); listeners.clear();
    },
  };
}
