// Surface Nets mesher for the smooth 0.25 m terrain SDF (shared/voxels.js).
// Pure JS: no DOM, no three. The browser draws its output and the physics
// patch builds collision meshes from it, so both see the same surface.
//
// A chunk owns the sample edges whose low end lies in it. Every quad sits on
// such an edge and joins the four cells around it, so a chunk reads one
// sample beyond itself on each side to build them, and a few more for
// normals and occlusion. Neighbouring chunks compute the vertices they share
// from the same samples, so the seams close exactly.
import { VOXEL_M, CHUNK_SIZE, CHUNK_WORLD_M, VOXEL_MAT, SDF_BAND_M, SDF_SCALE } from '../voxels.js';

const M = VOXEL_M;
const N = CHUNK_SIZE;
const PAD = 3; // samples read below the chunk on each axis (and PAD - 1 + 1 above)
const B = N + 2 * PAD; // block side: samples [-3, 18]
const B2 = B * B;
const B3 = B2 * B;
const C = N + 1; // cells [-1, 15]
const Q_TO_M = SDF_BAND_M / SDF_SCALE;
const AO_STEP_SAMPLES = 0.8; // 0.2 m between occlusion probes along the normal

/** Occlusion multipliers by open neighbours (kept for callers of the old mesher). */
export const AO_CURVE = Object.freeze([0.50, 0.68, 0.84, 1.0]);

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function hexRgb(hex) {
  return Object.freeze([srgbToLinear(((hex >> 16) & 255) / 255), srgbToLinear(((hex >> 8) & 255) / 255), srgbToLinear((hex & 255) / 255)]);
}

/**
 * Material colours in linear sRGB, indexed by VOXEL_MAT id, for equatorial
 * sites and for the polar palette (terrain.js ADF_POLAR).
 */
export const VOXEL_COLORS = Object.freeze({
  equatorial: Object.freeze([
    Object.freeze([0, 0, 0]), Object.freeze([0, 0, 0]),
    hexRgb(0xe2ad7d), hexRgb(0xa44624), hexRgb(0xc98155), hexRgb(0x7c5141), hexRgb(0xd8edf6), hexRgb(0x8b959e),
    hexRgb(0x9b8373), hexRgb(0x4a494c), hexRgb(0x7a2e22), hexRgb(0xdfd0b8), hexRgb(0xd8b343), hexRgb(0xb8b2a8),
    hexRgb(0xc98155), hexRgb(0xc98155),
  ]),
  polar: Object.freeze([
    Object.freeze([0, 0, 0]), Object.freeze([0, 0, 0]),
    hexRgb(0xd7a685), hexRgb(0x964a32), hexRgb(0xb98466), hexRgb(0x765044), hexRgb(0xdcf0f8), hexRgb(0x8090a0),
    hexRgb(0x8f7d73), hexRgb(0x45464a), hexRgb(0x732e26), hexRgb(0xd6ccbe), hexRgb(0xccb04c), hexRgb(0xb0b0ad),
    hexRgb(0xb98466), hexRgb(0xb98466),
  ]),
});

// ---- Scratch, reused across calls (the mesher is synchronous) ---------------
const Q = new Int8Array(B3);
const MAT = new Uint8Array(B3);
const VIDX = new Int32Array(C * C * C);
const CORNER = [0, 1, B, 1 + B, B2, 1 + B2, B + B2, 1 + B + B2];
const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];

let cap = 0;
let POS, NRM, COL, AO, VMAT, IDX, icap = 0;
function ensureVerts(n) {
  if (n <= cap) return;
  const next = Math.max(n, cap * 2, 1024);
  const grow = (old, Type, k) => { const a = new Type(next * k); if (old) a.set(old.subarray(0, cap * k)); return a; };
  POS = grow(POS, Float32Array, 3);
  NRM = grow(NRM, Float32Array, 3);
  COL = grow(COL, Float32Array, 3);
  AO = grow(AO, Float32Array, 1);
  VMAT = grow(VMAT, Uint8Array, 1);
  cap = next;
}
function ensureIdx(n) {
  if (n <= icap) return;
  const next = Math.max(n, icap * 2, 4096);
  const a = new Uint32Array(next);
  if (IDX) a.set(IDX.subarray(0, icap));
  IDX = a;
  icap = next;
}

// Allocate up front: a chunk can reference no vertex and still read these.
ensureVerts(1024);
ensureIdx(4096);

const bi = (x, y, z) => (x + PAD) + B * ((y + PAD) + B * (z + PAD));

function fillFallback(world, vx0, vy0, vz0) {
  const sdfOf = typeof world.sampleSdf === 'function'
    ? (x, y, z) => Math.max(-SDF_SCALE, Math.min(SDF_SCALE, Math.round(world.sampleSdf(x, y, z) / Q_TO_M)))
    : (x, y, z) => (world.getVoxel(x, y, z) >= 2 ? -32 : 32);
  const matOf = typeof world.sampleMaterial === 'function' ? (x, y, z) => world.sampleMaterial(x, y, z)
    : (x, y, z) => world.getVoxel(x, y, z);
  let o = 0;
  for (let z = 0; z < B; z++) for (let y = 0; y < B; y++) for (let x = 0; x < B; x++, o++) {
    Q[o] = sdfOf(vx0 + x, vy0 + y, vz0 + z);
    MAT[o] = matOf(vx0 + x, vy0 + y, vz0 + z);
  }
}

// Trilinear quantised SDF at fractional block coordinates (clamped to the block).
function triQ(px, py, pz) {
  const lim = B - 1.0001;
  px = px < 0 ? 0 : px > lim ? lim : px;
  py = py < 0 ? 0 : py > lim ? lim : py;
  pz = pz < 0 ? 0 : pz > lim ? lim : pz;
  const ix = px | 0, iy = py | 0, iz = pz | 0, tx = px - ix, ty = py - iy, tz = pz - iz;
  const o = ix + B * (iy + B * iz);
  const c000 = Q[o], c100 = Q[o + 1], c010 = Q[o + B], c110 = Q[o + 1 + B];
  const c001 = Q[o + B2], c101 = Q[o + 1 + B2], c011 = Q[o + B + B2], c111 = Q[o + 1 + B + B2];
  const x00 = c000 + (c100 - c000) * tx, x10 = c010 + (c110 - c010) * tx;
  const x01 = c001 + (c101 - c001) * tx, x11 = c011 + (c111 - c011) * tx;
  const y0 = x00 + (x10 - x00) * ty, y1 = x01 + (x11 - x01) * ty;
  return y0 + (y1 - y0) * tz;
}

/**
 * Mesh chunk (cx, cy, cz) of a voxel world. Works for chunks that do not
 * exist (the virgin field). Positions are local to `origin` (the chunk's min
 * corner), ADF Y-up metres; triangles wind counter-clockwise seen from the air.
 * opts: { polar, bakeAo, skirts: { negX, posX, negZ, posZ }, skirt: true (use
 * world.hasEditsInColumn), skirtDepth = 1 }.
 */
export function meshSdfChunk(world, cx, cy, cz, opts = {}) {
  const t0 = performance.now();
  const vx0 = cx * N - PAD, vy0 = cy * N - PAD, vz0 = cz * N - PAD;
  const origin = [cx * CHUNK_WORLD_M, cy * CHUNK_WORLD_M, cz * CHUNK_WORLD_M];
  if (typeof world.fillBlock === 'function') world.fillBlock(vx0, vy0, vz0, B, B, B, Q, MAT);
  else fillFallback(world, vx0, vy0, vz0);

  // Nothing to do unless both signs occur among the samples the cells read.
  let neg = false, pos = false;
  for (let z = -1; z <= N && !(neg && pos); z++) for (let y = -1; y <= N; y++) {
    let o = bi(-1, y, z);
    for (let x = -1; x <= N; x++, o++) { if (Q[o] < 0) neg = true; else pos = true; }
    if (neg && pos) break;
  }
  if (!(neg && pos)) return emptyMesh(origin, t0);

  const palette = opts.polar ? VOXEL_COLORS.polar : VOXEL_COLORS.equatorial;
  const bakeAo = !!opts.bakeAo;
  VIDX.fill(-1);
  let nv = 0, ni = 0;

  function vertex(x, y, z) {
    const ci = (x + 1) + C * ((y + 1) + C * (z + 1));
    const have = VIDX[ci];
    if (have >= 0) return have;
    const base = bi(x, y, z);
    // Average of the edge crossings in the cell.
    let sx = 0, sy = 0, sz = 0, count = 0;
    for (let e = 0; e < 12; e++) {
      const a = EDGES[e][0], b = EDGES[e][1];
      const qa = Q[base + CORNER[a]], qb = Q[base + CORNER[b]];
      if ((qa < 0) === (qb < 0)) continue;
      const t = qa / (qa - qb);
      const ax = a & 1, ay = (a >> 1) & 1, az = a >> 2;
      sx += ax + ((b & 1) - ax) * t;
      sy += ay + (((b >> 1) & 1) - ay) * t;
      sz += az + ((b >> 2) - az) * t;
      count++;
    }
    const fx = sx / count, fy = sy / count, fz = sz / count;
    // Normal: trilinear blend of the central-difference gradients at the corners.
    let gx = 0, gy = 0, gz = 0;
    for (let k = 0; k < 8; k++) {
      const s = base + CORNER[k];
      const w = ((k & 1) ? fx : 1 - fx) * (((k >> 1) & 1) ? fy : 1 - fy) * ((k >> 2) ? fz : 1 - fz);
      gx += w * (Q[s + 1] - Q[s - 1]);
      gy += w * (Q[s + B] - Q[s - B]);
      gz += w * (Q[s + B2] - Q[s - B2]);
    }
    let len = Math.hypot(gx, gy, gz);
    if (len < 1e-6) { gx = 0; gy = 1; gz = 0; len = 1; }
    gx /= len; gy /= len; gz /= len;
    // Occlusion: how much solid lies within reach along the normal.
    const bx = x + PAD + fx, by = y + PAD + fy, bz = z + PAD + fz;
    let occl = 0;
    for (let k = 1; k <= 2; k++) {
      const reach = k * AO_STEP_SAMPLES;
      const d = triQ(bx + gx * reach, by + gy * reach, bz + gz * reach) * Q_TO_M;
      const want = reach * M;
      const f = (want - (d > 0 ? d : 0)) / want;
      occl += 0.5 * (f < 0 ? 0 : f > 1 ? 1 : f);
    }
    const ao = 1 - 0.5 * occl;
    // Material of the nearest solid corner.
    let best = Infinity, mat = VOXEL_MAT.REGOLITH;
    for (let k = 0; k < 8; k++) {
      const s = base + CORNER[k];
      if (Q[s] >= 0) continue;
      const dx = (k & 1) - fx, dy = ((k >> 1) & 1) - fy, dz = (k >> 2) - fz;
      const dd = dx * dx + dy * dy + dz * dz;
      if (dd < best) { best = dd; mat = MAT[s]; }
    }
    if (mat < 2) mat = VOXEL_MAT.REGOLITH;
    ensureVerts(nv + 1);
    const o3 = nv * 3;
    POS[o3] = (x + fx) * M; POS[o3 + 1] = (y + fy) * M; POS[o3 + 2] = (z + fz) * M;
    NRM[o3] = gx; NRM[o3 + 1] = gy; NRM[o3 + 2] = gz;
    const rgb = palette[mat] ?? palette[VOXEL_MAT.REGOLITH], shade = bakeAo ? ao : 1;
    COL[o3] = rgb[0] * shade; COL[o3 + 1] = rgb[1] * shade; COL[o3 + 2] = rgb[2] * shade;
    AO[nv] = ao;
    VMAT[nv] = mat;
    VIDX[ci] = nv;
    return nv++;
  }

  // Two triangles per quad, split along the shorter diagonal. A triangle with
  // two vertices on one point (cells meeting at a sample exactly on the
  // surface) has no area and is left out.
  function tri(a, b, c) {
    if (same(a, b) || same(b, c) || same(a, c)) return;
    IDX[ni++] = a; IDX[ni++] = b; IDX[ni++] = c;
  }
  function quad(v00, v10, v11, v01, flip) {
    ensureIdx(ni + 6);
    if (dist2(v00, v11) <= dist2(v10, v01)) {
      if (!flip) { tri(v00, v10, v11); tri(v00, v11, v01); } else { tri(v00, v11, v10); tri(v00, v01, v11); }
    } else if (!flip) { tri(v00, v10, v01); tri(v10, v11, v01); } else { tri(v00, v01, v10); tri(v10, v01, v11); }
  }

  // Quads on every owned edge that crosses the surface.
  for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) {
    let s = bi(0, y, z);
    for (let x = 0; x < N; x++, s++) {
      const q0 = Q[s], solid = q0 < 0;
      if (solid !== (Q[s + 1] < 0)) {
        quad(vertex(x, y - 1, z - 1), vertex(x, y, z - 1), vertex(x, y, z), vertex(x, y - 1, z), !solid);
      }
      if (solid !== (Q[s + B] < 0)) {
        quad(vertex(x - 1, y, z - 1), vertex(x - 1, y, z), vertex(x, y, z), vertex(x, y, z - 1), !solid);
      }
      if (solid !== (Q[s + B2] < 0)) {
        quad(vertex(x - 1, y - 1, z), vertex(x, y - 1, z), vertex(x, y, z), vertex(x - 1, y, z), !solid);
      }
    }
  }
  const surfaceIndexCount = ni;

  // Skirts: where the next column is drawn by the heightfield, hang a curtain
  // from the mesh's open edge down into the ground so no gap shows.
  let skirts = opts.skirts;
  if (!skirts && opts.skirt && typeof world.hasEditsInColumn === 'function') {
    skirts = {
      negX: !world.hasEditsInColumn(cx - 1, cz), posX: !world.hasEditsInColumn(cx + 1, cz),
      negZ: !world.hasEditsInColumn(cx, cz - 1), posZ: !world.hasEditsInColumn(cx, cz + 1),
    };
  }
  if (skirts && ni > 0) {
    const depth = opts.skirtDepth ?? 1;
    const drop = new Map();
    const lower = (v) => {
      let d = drop.get(v);
      if (d !== undefined) return d;
      ensureVerts(nv + 1);
      const s3 = v * 3, o3 = nv * 3;
      POS[o3] = POS[s3]; POS[o3 + 1] = POS[s3 + 1] - depth; POS[o3 + 2] = POS[s3 + 2];
      NRM[o3] = NRM[s3]; NRM[o3 + 1] = NRM[s3 + 1]; NRM[o3 + 2] = NRM[s3 + 2];
      COL[o3] = COL[s3]; COL[o3 + 1] = COL[s3 + 1]; COL[o3 + 2] = COL[s3 + 2];
      AO[nv] = AO[v];
      VMAT[nv] = VMAT[v];
      drop.set(v, nv);
      return nv++;
    };
    const curtain = (a, b, ox, oz) => {
      if (a === b) return;
      const ex = POS[b * 3] - POS[a * 3], ez = POS[b * 3 + 2] - POS[a * 3 + 2];
      // Face normal of (a, b, b') is (e x down); it must point outward (ox, oz).
      if (-ez * ox + ex * oz < 0) { const t = a; a = b; b = t; }
      const a2 = lower(a), b2 = lower(b);
      ensureIdx(ni + 6);
      IDX[ni++] = a; IDX[ni++] = b2; IDX[ni++] = b;
      IDX[ni++] = a; IDX[ni++] = a2; IDX[ni++] = b2;
    };
    // The open edge on a side joins the cells of layer L = P - 1 around each
    // crossing edge lying in the sample plane P.
    const sideX = (P, ox) => {
      const L = P - 1;
      for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) {
        const s = bi(P, y, z), solid = Q[s] < 0;
        if (solid !== (Q[s + B] < 0)) curtain(vertex(L, y, z - 1), vertex(L, y, z), ox, 0);
        if (solid !== (Q[s + B2] < 0)) curtain(vertex(L, y - 1, z), vertex(L, y, z), ox, 0);
      }
    };
    const sideZ = (P, oz) => {
      const L = P - 1;
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const s = bi(x, y, P), solid = Q[s] < 0;
        if (solid !== (Q[s + 1] < 0)) curtain(vertex(x, y - 1, L), vertex(x, y, L), 0, oz);
        if (solid !== (Q[s + B] < 0)) curtain(vertex(x - 1, y, L), vertex(x, y, L), 0, oz);
      }
    };
    if (skirts.negX) sideX(0, -1);
    if (skirts.posX) sideX(N, 1);
    if (skirts.negZ) sideZ(0, -1);
    if (skirts.posZ) sideZ(N, 1);
  }

  return {
    empty: ni === 0,
    origin,
    positions: POS.slice(0, nv * 3),
    normals: NRM.slice(0, nv * 3),
    colors: COL.slice(0, nv * 3),
    ao: AO.slice(0, nv),
    materials: VMAT.slice(0, nv),
    indices: IDX.slice(0, ni),
    indexCount: ni,
    vertexCount: nv,
    surfaceIndexCount,
    buildMs: performance.now() - t0,
  };

  function same(a, b) {
    return a === b || dist2(a, b) < 1e-12;
  }
  function dist2(a, b) {
    const dx = POS[a * 3] - POS[b * 3], dy = POS[a * 3 + 1] - POS[b * 3 + 1], dz = POS[a * 3 + 2] - POS[b * 3 + 2];
    return dx * dx + dy * dy + dz * dz;
  }
}

function emptyMesh(origin, t0) {
  return {
    empty: true, origin,
    positions: new Float32Array(0), normals: new Float32Array(0), colors: new Float32Array(0),
    ao: new Float32Array(0), materials: new Uint8Array(0), indices: new Uint32Array(0),
    indexCount: 0, vertexCount: 0, surfaceIndexCount: 0, buildMs: performance.now() - t0,
  };
}

