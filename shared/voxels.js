// Sparse smooth 3D terrain edits over the continuous ground of a site.
//
// The terrain provider (and shared/ground.js on top of it) is a heightfield:
// it cannot hold a tunnel, an overhang or a wall. This layer can. It stores a
// signed distance field (SDF) on the same 0.25 m lattice as ground.js and the
// terrain mesher: sample (vx, vy, vz) sits at world (vx, vy, vz) * 0.25 m.
// 16x16x16 samples make a 4 m chunk (a quarter of a ground.js tile). Each
// sample holds the distance to the surface, quantised to an Int8 over a band
// of +-0.5 m (negative is solid), and a material byte (0 = what the virgin
// ground has there). Only chunks that differ from the virgin field exist, so
// untouched ground costs nothing.
//
// Wire format v2 carries the SDF and the materials. Version 1 chunks (0.5 m
// material voxels in 8 m chunks, still in live databases) load by conversion.
import { biteBounds, CELL_M, TILE_CELLS, GRADED, PAVED } from './ground.js';

export const VOXEL_M = 0.25;
export const CHUNK_SIZE = 16;
export const CHUNK_VOLUME = CHUNK_SIZE ** 3;
export const CHUNK_WORLD_M = CHUNK_SIZE * VOXEL_M;
export const SDF_BAND_M = 0.5;
export const SDF_SCALE = 127;
export const LEGACY_VOXEL_M = 0.5;
export const LEGACY_CHUNK_WORLD_M = 8;
export const VOXEL_MAT = Object.freeze({
  UNSET: 0, AIR: 1, DUST: 2, LOOSE: 3, REGOLITH: 4, ROCK: 5, ICE: 6, ICE_CEMENTED: 7,
  GRADED: 8, PAVED: 9, ORE_IRON: 10, ORE_SILICA: 11, ORE_SULFUR: 12, CONCRETE: 13,
});
const M = VOXEL_M;
const SAMPLE_VOLUME_M3 = M ** 3;
const Q_PER_M = SDF_SCALE / SDF_BAND_M;
const NAMES = ['unset', 'air', 'dust', 'loose', 'regolith', 'rock', 'ice', 'ice_cemented',
  'graded', 'paved', 'ore_iron', 'ore_silica', 'ore_sulfur', 'concrete'];
const IDS = Object.fromEntries(NAMES.map((name, id) => [name, id]));
// A surface counts as moved when it is this far from where it was (ground.js MARK_M).
const MOVED_M = 0.02;
// ground.js lays dumps at 34 degrees; loose soil disturbed by a 3D cut settles at 35.
const TAN_REPOSE = Math.tan(34 * Math.PI / 180);
export const TAN_SLUMP = Math.tan(35 * Math.PI / 180);
// Materials ground.js bites lay down or leave: a later bite may take them away again.
const GROUND_MADE = new Set([VOXEL_MAT.DUST, VOXEL_MAT.LOOSE, VOXEL_MAT.GRADED, VOXEL_MAT.PAVED]);
const LOOSE_SET = new Set([VOXEL_MAT.DUST, VOXEL_MAT.LOOSE, VOXEL_MAT.REGOLITH, VOXEL_MAT.GRADED]);
// Single-sample writes put the surface half a sample from the sample.
const HALF_Q = Math.round(M / 2 * Q_PER_M);
// Bounds on one slump pass, so a dig costs milliseconds whatever its shape.
const SLUMP_TILE = 160; // lattice columns a side (40 m)
const SLUMP_MAX_PASSES = 400;
const SLUMP_TILE_BUDGET_MS = 60;
const SLUMP_MAX_MARGIN_M = 6;

export const isSolidVoxel = (id) => id >= 2;
export const isLooseVoxel = (id) => LOOSE_SET.has(id);

export function quantizeSdf(d) {
  if (!(d === d)) return SDF_SCALE;
  const q = Math.round(d * Q_PER_M);
  return q < -SDF_SCALE ? -SDF_SCALE : q > SDF_SCALE ? SDF_SCALE : q + 0;
}
export const dequantizeSdf = (q) => q / Q_PER_M;
// How much of a sample's 0.25 m cell is solid, read from its distance.
const occupancy = (q) => {
  const o = 0.5 - q / (Q_PER_M * M);
  return o <= 0 ? 0 : o >= 1 ? 1 : o;
};

export function materialNameToVoxelId(name) {
  if (typeof name === 'number') return name;
  if (name === undefined || name === null || name === '') return VOXEL_MAT.UNSET;
  const id = IDS[String(name).toLowerCase()];
  return id === undefined ? VOXEL_MAT.REGOLITH : id;
}

export const voxelIdToMaterialName = (id) => NAMES[id] ?? 'unknown';
export const localIndex = (lx, ly, lz) => (ly << 8) | (lz << 4) | lx;
export const chunkKey = (cx, cy, cz) => `${cx},${cy},${cz}`;
export const columnKey = (cx, cz) => `${cx},${cz}`;
export const worldToVoxel = (x, y, z) => [Math.floor(x / VOXEL_M), Math.floor(y / VOXEL_M), Math.floor(z / VOXEL_M)];
export const voxelToChunk = (vx, vy, vz) => [Math.floor(vx / CHUNK_SIZE), Math.floor(vy / CHUNK_SIZE), Math.floor(vz / CHUNK_SIZE)];

// ---- Wire format ------------------------------------------------------------
// v1 (legacy): byte 1, then [value, count] pairs (count 1..255) over 4096 material bytes.
// v2: byte 2, then [value, count] pairs over the 4096 SDF bytes (Int8 as unsigned),
// then pairs over the 4096 material bytes.
function writeRuns(src, out, n) {
  for (let i = 0; i < CHUNK_VOLUME;) {
    const value = src[i];
    let run = 1;
    while (run < 255 && i + run < CHUNK_VOLUME && src[i + run] === value) run++;
    out[n++] = value & 255;
    out[n++] = run;
    i += run;
  }
  return n;
}

function readRuns(bytes, start, out) {
  let n = 0, i = start;
  for (; i < bytes.length && n < CHUNK_VOLUME; i += 2) {
    if (i + 1 >= bytes.length) throw new Error('decodeChunkRLE: truncated run (odd payload length)');
    const value = bytes[i], run = bytes[i + 1];
    if (run < 1) throw new Error(`decodeChunkRLE: zero-length run at byte ${i}`);
    if (n + run > CHUNK_VOLUME) throw new Error(`decodeChunkRLE: runs overflow ${CHUNK_VOLUME} bytes`);
    out.fill(value, n, n + run);
    n += run;
  }
  if (n !== CHUNK_VOLUME) throw new Error(`decodeChunkRLE: decoded ${n} bytes, expected ${CHUNK_VOLUME}`);
  return i;
}

/**
 * encodeChunkRLE(chunk | { sdf, data }) -> v2 bytes.
 * encodeChunkRLE(Uint8Array(4096)) -> legacy v1 bytes (material only).
 */
export function encodeChunkRLE(src) {
  if (src && src.sdf && src.data) {
    if (src.sdf.length !== CHUNK_VOLUME || src.data.length !== CHUNK_VOLUME) {
      throw new Error(`encodeChunkRLE: expected ${CHUNK_VOLUME} samples, got ${src.sdf.length}/${src.data.length}`);
    }
    const out = new Uint8Array(1 + 4 * CHUNK_VOLUME);
    out[0] = 2;
    let n = writeRuns(src.sdf, out, 1);
    n = writeRuns(src.data, out, n);
    return out.slice(0, n);
  }
  if (!src || src.length !== CHUNK_VOLUME) throw new Error(`encodeChunkRLE: expected ${CHUNK_VOLUME} bytes, got ${src?.length}`);
  const out = new Uint8Array(1 + 2 * CHUNK_VOLUME);
  out[0] = 1;
  return out.slice(0, writeRuns(src, out, 1));
}

export const chunkPayloadVersion = (bytes) => bytes?.[0];

/**
 * -> { version: 2, sdf: Int8Array, data: Uint8Array } or
 *    { version: 1, data: Uint8Array } (legacy 0.5 m material bytes of an 8 m chunk).
 */
export function decodeChunkRLE(bytes) {
  if (!bytes || bytes.length < 1) throw new Error('decodeChunkRLE: empty input');
  const version = bytes[0];
  if (version === 1) {
    if ((bytes.length - 1) % 2) throw new Error('decodeChunkRLE: truncated run (odd payload length)');
    const data = new Uint8Array(CHUNK_VOLUME);
    readRuns(bytes, 1, data);
    return { version: 1, data };
  }
  if (version === 2) {
    if ((bytes.length - 1) % 2) throw new Error('decodeChunkRLE: truncated run (odd payload length)');
    const sdf = new Int8Array(CHUNK_VOLUME), data = new Uint8Array(CHUNK_VOLUME);
    const next = readRuns(bytes, 1, new Uint8Array(sdf.buffer));
    const end = readRuns(bytes, next, data);
    if (end !== bytes.length) throw new Error(`decodeChunkRLE: ${bytes.length - end} trailing bytes`);
    return { version: 2, sdf, data };
  }
  throw new Error(`decodeChunkRLE: unknown version byte ${version}`);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) B64_INDEX[B64.charCodeAt(i)] = i;

export function rleToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
      + (b === undefined ? '=' : B64[(n >> 6) & 63]) + (c === undefined ? '=' : B64[n & 63]);
  }
  return s;
}

export function base64ToRle(str) {
  if (typeof str !== 'string') throw new Error('base64ToRle: expected a string');
  const clean = str.replace(/\s+/g, '');
  if (clean.length % 4) throw new Error('base64ToRle: length is not a multiple of 4');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array(clean.length / 4 * 3 - pad);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const ch = clean.charCodeAt(i + k);
      const v = ch === 61 && i + k >= clean.length - pad ? 0 : (ch < 128 ? B64_INDEX[ch] : -1);
      if (v < 0) throw new Error(`base64ToRle: bad character at ${i + k}`);
      n = (n << 6) | v;
    }
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

// ---- Brushes ----------------------------------------------------------------
// Signed distance (metres, negative inside) of each shape a region can take,
// and the world box it can reach.
const segDist = (px, pz, x, z, x2, z2) => {
  const ax = x2 - x, az = z2 - z, len = ax * ax + az * az;
  const f = len ? Math.max(0, Math.min(1, ((px - x) * ax + (pz - z) * az) / len)) : 0;
  return Math.hypot(px - x - f * ax, pz - z - f * az);
};
const box2 = (a, b) => Math.hypot(Math.max(a, 0), Math.max(b, 0)) + Math.min(Math.max(a, b), 0);

function brushOf(spec) {
  const shape = spec?.shape;
  if (shape === 'box') {
    const x0 = Math.min(spec.min[0], spec.max[0]), x1 = Math.max(spec.min[0], spec.max[0]);
    const y0 = Math.min(spec.min[1], spec.max[1]), y1 = Math.max(spec.min[1], spec.max[1]);
    const z0 = Math.min(spec.min[2], spec.max[2]), z1 = Math.max(spec.min[2], spec.max[2]);
    return {
      box: [x0, y0, z0, x1, y1, z1],
      fn: (x, y, z) => {
        const qx = Math.max(x0 - x, x - x1), qy = Math.max(y0 - y, y - y1), qz = Math.max(z0 - z, z - z1);
        return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
      },
    };
  }
  if (shape === 'sphere') {
    const [cx, cy, cz] = spec.center, r = Math.max(0, spec.radius);
    return { box: [cx - r, cy - r, cz - r, cx + r, cy + r, cz + r], fn: (x, y, z) => Math.hypot(x - cx, y - cy, z - cz) - r };
  }
  if (shape === 'cylinder' || shape === 'strip') {
    const { x, z } = spec, r = Math.max(0, spec.radius);
    const x2 = shape === 'strip' ? spec.x2 ?? x : x, z2 = shape === 'strip' ? spec.z2 ?? z : z;
    const y0 = Math.min(spec.y0, spec.y1), y1 = Math.max(spec.y0, spec.y1);
    return {
      box: [Math.min(x, x2) - r, y0, Math.min(z, z2) - r, Math.max(x, x2) + r, y1, Math.max(z, z2) + r],
      fn: (px, py, pz) => box2(segDist(px, pz, x, z, x2, z2) - r, Math.max(y0 - py, py - y1)),
    };
  }
  if (shape === 'cone') {
    const { x, z, baseY } = spec, r = Math.max(0, spec.radius), h = Math.max(0, spec.height);
    const slant = Math.hypot(r, h) || 1;
    return {
      box: [x - r, baseY, z - r, x + r, baseY + h, z + r],
      fn: (px, py, pz) => {
        if (!(r > 0 && h > 0)) return Infinity;
        const d = Math.hypot(px - x, pz - z);
        const top = baseY + h * (1 - d / r);
        return Math.max((py - top) * r / slant, baseY - py);
      },
    };
  }
  throw new Error(`voxels: unknown shape ${shape}`);
}

// ---- The world --------------------------------------------------------------
const columnCacheKey = (vx, vz) => (vx + 1048576) * 2097152 + (vz + 1048576);

/**
 * `terrain` is { heightAt(x, z), materialAt?(x, z), virginHeightAt?(x, z) } or
 * a height function of (x, z) (then `options.materialAt` names the surface).
 * Pass the virgin surface: when terrain is a ground.js ground its
 * virginHeightAt is used, so its own bites are not counted twice.
 */
export function createVoxelWorld(terrain, options = {}) {
  const heightFn = typeof terrain === 'function' ? terrain
    : (terrain.virginHeightAt ? terrain.virginHeightAt.bind(terrain) : terrain.heightAt.bind(terrain));
  const materialFn = typeof terrain === 'function' ? options.materialAt
    : (terrain.baseMaterialAt?.bind(terrain) ?? terrain.materialAt?.bind(terrain) ?? options.materialAt);
  const maxColumns = options.maxCachedColumns ?? 16384;

  const columnCache = new Map();
  // Ground height each lattice column was last synced to, where it differs from virgin.
  const groundSeen = new Map();
  const chunks = new Map();
  const columns = new Map();
  const listeners = new Set();
  let revision = 0;
  // Bumped whenever a chunk appears or goes, so the one-chunk lookup cache stays true.
  let stamp = 0;

  const virginHeightAt = (x, z) => heightFn(x, z);

  function virginColumn(vx, vz) {
    const key = columnCacheKey(vx, vz);
    let col = columnCache.get(key);
    if (col) return col;
    const wx = vx * M, wz = vz * M;
    const surface = materialFn ? (materialFn(wx, wz) ?? 'regolith') : 'regolith';
    col = { h: heightFn(wx, wz), mat: surface };
    col.top = materialNameToVoxelId(surface);
    if (!isSolidVoxel(col.top)) col.top = VOXEL_MAT.REGOLITH;
    col.sub = surface === 'ice' ? VOXEL_MAT.ICE : surface === 'ice_cemented' ? VOXEL_MAT.ICE_CEMENTED
      : surface === 'rock' ? VOXEL_MAT.ROCK : VOXEL_MAT.REGOLITH;
    col.deep = surface === 'ice' ? VOXEL_MAT.ICE : VOXEL_MAT.ROCK;
    // Plain FIFO bound: meshing sweeps columns in order, so the oldest is the coldest.
    if (columnCache.size >= maxColumns) columnCache.delete(columnCache.keys().next().value);
    columnCache.set(key, col);
    return col;
  }

  const layerMaterial = (col, y) => {
    const d = col.h - y;
    return d < 0.5 ? col.top : d < 2 ? col.sub : col.deep;
  };
  const virginQ = (vx, vy, vz) => quantizeSdf(vy * M - virginColumn(vx, vz).h);
  const virginSdf = (vx, vy, vz) => dequantizeSdf(virginQ(vx, vy, vz));
  const virginMaterial = (vx, vy, vz) => layerMaterial(virginColumn(vx, vz), vy * M);

  let cCx = NaN, cCy = NaN, cCz = NaN, cChunk = null, cStamp = -1;
  function chunkAt(cx, cy, cz) {
    if (cx === cCx && cy === cCy && cz === cCz && cStamp === stamp) return cChunk;
    cCx = cx; cCy = cy; cCz = cz; cStamp = stamp;
    return (cChunk = chunks.get(chunkKey(cx, cy, cz)) ?? null);
  }
  const idx = (vx, vy, vz) => ((vy & 15) << 8) | ((vz & 15) << 4) | (vx & 15);

  function sampleQ(vx, vy, vz) {
    const chunk = chunkAt(vx >> 4, vy >> 4, vz >> 4);
    return chunk ? chunk.sdf[idx(vx, vy, vz)] : virginQ(vx, vy, vz);
  }
  function dataAt(vx, vy, vz) {
    const chunk = chunkAt(vx >> 4, vy >> 4, vz >> 4);
    return chunk ? chunk.data[idx(vx, vy, vz)] : 0;
  }
  const sampleSdf = (vx, vy, vz) => dequantizeSdf(sampleQ(vx, vy, vz));
  const sampleMaterial = (vx, vy, vz) => dataAt(vx, vy, vz) || virginMaterial(vx, vy, vz);

  function virginVoxel(vx, vy, vz) {
    return virginQ(vx, vy, vz) < 0 ? virginMaterial(vx, vy, vz) : VOXEL_MAT.AIR;
  }
  function getVoxel(vx, vy, vz) {
    return sampleQ(vx, vy, vz) < 0 ? sampleMaterial(vx, vy, vz) : VOXEL_MAT.AIR;
  }
  /** What an edit has made of a sample (AIR for a dug one), or 0 where it is as the terrain says. */
  function getOverride(vx, vy, vz) {
    const chunk = chunkAt(vx >> 4, vy >> 4, vz >> 4);
    if (!chunk) return 0;
    const i = idx(vx, vy, vz), q = chunk.sdf[i], d = chunk.data[i];
    if (d) return q < 0 ? d : VOXEL_MAT.AIR;
    return (q < 0) === (virginQ(vx, vy, vz) < 0) ? 0 : getVoxel(vx, vy, vz);
  }

  function indexChunk(chunk) {
    const ck = columnKey(chunk.cx, chunk.cz);
    let set = columns.get(ck);
    if (!set) columns.set(ck, set = new Set());
    set.add(chunk.cy);
  }

  function dropChunk(chunk) {
    chunks.delete(chunk.key);
    stamp++;
    const ck = columnKey(chunk.cx, chunk.cz), set = columns.get(ck);
    if (set) {
      set.delete(chunk.cy);
      if (!set.size) columns.delete(ck);
    }
  }

  function virginChunkSdf(cx, cy, cz, out = new Int8Array(CHUNK_VOLUME)) {
    for (let lz = 0; lz < CHUNK_SIZE; lz++) for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const h = virginColumn(cx * CHUNK_SIZE + lx, cz * CHUNK_SIZE + lz).h;
      for (let ly = 0; ly < CHUNK_SIZE; ly++) out[(ly << 8) | (lz << 4) | lx] = quantizeSdf((cy * CHUNK_SIZE + ly) * M - h);
    }
    return out;
  }

  function newChunk(cx, cy, cz) {
    const key = chunkKey(cx, cy, cz);
    const chunk = { cx, cy, cz, key, rev: 0, sdf: virginChunkSdf(cx, cy, cz), data: new Uint8Array(CHUNK_VOLUME), editCount: 0 };
    chunks.set(key, chunk);
    indexChunk(chunk);
    stamp++;
    return chunk;
  }

  // A batch gathers the chunks and the sample box one operation touched, so
  // listeners (the mesher) hear about it once.
  const newBatch = () => ({ touched: new Set(), lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity] });
  const batchBounds = (b) => (b.touched.size ? [b.lo[0] * M, b.lo[1] * M, b.lo[2] * M, b.hi[0] * M, b.hi[1] * M, b.hi[2] * M] : null);
  function grow(batch, key, x0, y0, z0, x1, y1, z1) {
    batch.touched.add(key);
    if (x0 < batch.lo[0]) batch.lo[0] = x0;
    if (y0 < batch.lo[1]) batch.lo[1] = y0;
    if (z0 < batch.lo[2]) batch.lo[2] = z0;
    if (x1 > batch.hi[0]) batch.hi[0] = x1;
    if (y1 > batch.hi[1]) batch.hi[1] = y1;
    if (z1 > batch.hi[2]) batch.hi[2] = z1;
  }

  /** Set one sample's quantised distance and material byte. Returns whether it changed. */
  function write(vx, vy, vz, q, d, batch) {
    const cx = vx >> 4, cy = vy >> 4, cz = vz >> 4, i = idx(vx, vy, vz);
    let chunk = chunkAt(cx, cy, cz);
    const vq = virginQ(vx, vy, vz);
    const pq = chunk ? chunk.sdf[i] : vq, pd = chunk ? chunk.data[i] : 0;
    if (pq === q && pd === d) return false;
    if (!chunk) chunk = newChunk(cx, cy, cz);
    const was = pq !== vq || pd !== 0, now = q !== vq || d !== 0;
    chunk.sdf[i] = q;
    chunk.data[i] = d;
    chunk.editCount += now - was;
    chunk.rev = ++revision;
    if (batch) grow(batch, chunk.key, vx, vy, vz, vx, vy, vz);
    if (chunk.editCount === 0) dropChunk(chunk);
    return true;
  }

  function emit(batch) {
    if (!batch.touched.size) return;
    const touched = [...batch.touched], bounds = batchBounds(batch);
    for (const fn of listeners) fn(touched, bounds);
  }

  // ---- Single samples ---------------------------------------------------------
  function setSample(vx, vy, vz, id, batch) {
    const cur = sampleQ(vx, vy, vz), vq = virginQ(vx, vy, vz);
    let q, d;
    if (id === VOXEL_MAT.UNSET) { q = vq; d = 0; }
    else if (!isSolidVoxel(id)) { q = vq >= 0 ? vq : Math.max(cur, HALF_Q); d = 0; }
    else if (vq < 0 && id === virginMaterial(vx, vy, vz)) { q = vq; d = 0; }
    else { q = cur < 0 ? cur : vq < 0 ? vq : -HALF_Q; d = id; }
    return write(vx, vy, vz, q, d, batch);
  }

  function setVoxel(vx, vy, vz, matId) {
    const batch = newBatch(), id = materialNameToVoxelId(matId);
    const prev = getVoxel(vx, vy, vz);
    const changed = setSample(vx, vy, vz, id, batch);
    emit(batch);
    const cx = vx >> 4, cy = vy >> 4, cz = vz >> 4;
    return { changed, cx, cy, cz, key: chunkKey(cx, cy, cz), prev, next: getVoxel(vx, vy, vz) };
  }

  function digVoxel(vx, vy, vz) {
    const current = getVoxel(vx, vy, vz);
    if (!isSolidVoxel(current)) return { removed: false, material: voxelIdToMaterialName(current), volume_m3: 0, chunkKey: null };
    const before = occupancy(sampleQ(vx, vy, vz));
    const batch = newBatch();
    setSample(vx, vy, vz, VOXEL_MAT.AIR, batch);
    emit(batch);
    const volume = Math.max(0, before - occupancy(sampleQ(vx, vy, vz))) * SAMPLE_VOLUME_M3;
    return { removed: true, material: voxelIdToMaterialName(current), volume_m3: volume, chunkKey: chunkKey(vx >> 4, vy >> 4, vz >> 4) };
  }

  function placeVoxel(vx, vy, vz, matId = VOXEL_MAT.REGOLITH, { overwrite = false } = {}) {
    const id = materialNameToVoxelId(matId);
    const current = getVoxel(vx, vy, vz);
    if (!isSolidVoxel(id) || (!overwrite && isSolidVoxel(current)) || current === id) {
      return { placed: false, material: voxelIdToMaterialName(id), volume_m3: 0, chunkKey: null };
    }
    const before = occupancy(sampleQ(vx, vy, vz));
    const batch = newBatch();
    setSample(vx, vy, vz, id, batch);
    emit(batch);
    const volume = Math.max(0, occupancy(sampleQ(vx, vy, vz)) - before) * SAMPLE_VOLUME_M3;
    return { placed: true, material: voxelIdToMaterialName(id), volume_m3: volume, chunkKey: chunkKey(vx >> 4, vy >> 4, vz >> 4) };
  }

  // ---- Regions: smooth CSG ------------------------------------------------------
  // visit(vx, vy, vz, brushQ, material?) for every sample the brush can change.
  // A `voxels` list is a union of 0.25 m cubes centred on the listed samples.
  const CUBE_Q = [];
  for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const out = Math.hypot(Math.max(Math.abs(dx) * M - M / 2, 0), Math.max(Math.abs(dy) * M - M / 2, 0), Math.max(Math.abs(dz) * M - M / 2, 0));
    CUBE_Q.push([dx, dy, dz, quantizeSdf(out > 0 ? out : -M / 2)]);
  }

  function forBrush(spec, visit) {
    if (spec?.shape === 'voxels') {
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (const entry of spec.list ?? []) {
        const [vx, vy, vz] = entry;
        for (const [dx, dy, dz, q] of CUBE_Q) visit(vx + dx, vy + dy, vz + dz, q, entry[3]);
        box[0] = Math.min(box[0], (vx - 1) * M); box[1] = Math.min(box[1], (vy - 1) * M); box[2] = Math.min(box[2], (vz - 1) * M);
        box[3] = Math.max(box[3], (vx + 1) * M); box[4] = Math.max(box[4], (vy + 1) * M); box[5] = Math.max(box[5], (vz + 1) * M);
      }
      return box;
    }
    const { box, fn } = brushOf(spec);
    const x0 = Math.ceil((box[0] - SDF_BAND_M) / M), x1 = Math.floor((box[3] + SDF_BAND_M) / M);
    const y0 = Math.ceil((box[1] - SDF_BAND_M) / M), y1 = Math.floor((box[4] + SDF_BAND_M) / M);
    const z0 = Math.ceil((box[2] - SDF_BAND_M) / M), z1 = Math.floor((box[5] + SDF_BAND_M) / M);
    for (let vz = z0; vz <= z1; vz++) for (let vy = y0; vy <= y1; vy++) for (let vx = x0; vx <= x1; vx++) {
      const b = fn(vx * M, vy * M, vz * M);
      if (b >= SDF_BAND_M) continue;
      visit(vx, vy, vz, quantizeSdf(b), undefined, fn);
    }
    return box;
  }

  /**
   * options.mayChange(x0, z0, x1, z1) -> boolean: whether the slump may change
   * the lattice columns in that world rect (land rights). The cut itself is the caller's to check.
   */
  function digRegion(spec, options = {}) {
    const batch = newBatch(), materials = {};
    let removedCount = 0, volume = 0;
    const box = forBrush(spec, (vx, vy, vz, bq) => {
      const cur = sampleQ(vx, vy, vz), nq = Math.max(cur, -bq);
      if (nq === cur) return;
      const taken = (occupancy(cur) - occupancy(nq)) * SAMPLE_VOLUME_M3;
      if (taken > 0) {
        const name = voxelIdToMaterialName(sampleMaterial(vx, vy, vz));
        materials[name] = (materials[name] ?? 0) + taken;
        volume += taken;
      }
      if (cur < 0 && nq >= 0) removedCount++;
      write(vx, vy, vz, nq, nq >= 0 ? 0 : dataAt(vx, vy, vz), batch);
    });
    let slumped = null;
    // Only a cut through loose soil can set it moving; rock and ice stand as cut.
    const looseCut = Object.keys(materials).some((name) => LOOSE_SET.has(IDS[name]));
    if (looseCut && spec.slump !== false) {
      const margin = Math.min(SLUMP_MAX_MARGIN_M, (box[4] - box[1]) / TAN_SLUMP * 0.75 + 0.5);
      slumped = slump(box[0] - margin, box[2] - margin, box[3] + margin, box[5] + margin, box[1] - SDF_BAND_M, box[4] + SDF_BAND_M, batch, options.mayChange);
    }
    emit(batch);
    return {
      removedCount, volume_m3: volume, materials, touchedChunks: [...batch.touched], bounds: batchBounds(batch),
      ...(slumped && slumped.moved_m3 > 0 && { slumped_m3: slumped.moved_m3 }),
    };
  }

  function faceToFace(vx, vy, vz, fn) {
    const x = vx * M, y = vy * M, z = vz * M, e = M / 2;
    const bx = fn(x + e, y, z) - fn(x - e, y, z), by = fn(x, y + e, z) - fn(x, y - e, z), bz = fn(x, y, z + e) - fn(x, y, z - e);
    const gx = sampleQ(vx + 1, vy, vz) - sampleQ(vx - 1, vy, vz), gy = sampleQ(vx, vy + 1, vz) - sampleQ(vx, vy - 1, vz);
    const gz = sampleQ(vx, vy, vz + 1) - sampleQ(vx, vy, vz - 1);
    return bx * gx + by * gy + bz * gz < 0;
  }

  function placeRegion(spec) {
    const batch = newBatch(), overwrite = spec.overwrite ?? false;
    const fallback = materialNameToVoxelId(spec.material ?? VOXEL_MAT.LOOSE);
    let placedCount = 0, volume = 0;
    forBrush(spec, (vx, vy, vz, bq, own, fn) => {
      const id = own === undefined ? fallback : materialNameToVoxelId(own);
      if (!isSolidVoxel(id)) return;
      const cur = sampleQ(vx, vy, vz), curD = dataAt(vx, vy, vz);
      let nq = Math.min(cur, bq);
      // Where the brush meets the ground face to face (both exactly 0, solids
      // on opposite sides) the sample is inside the union; min alone would
      // leave a sheet of air there.
      if (cur === 0 && bq === 0 && fn && faceToFace(vx, vy, vz, fn)) nq = -HALF_Q;
      let nd = curD;
      if (nq < 0 && (cur >= 0 || (overwrite && bq < 0))) {
        // Below the virgin surface its own material needs no byte.
        nd = virginQ(vx, vy, vz) < 0 && id === virginMaterial(vx, vy, vz) ? 0 : id;
      }
      if (nq === cur && nd === curD) return;
      if (cur >= 0 && nq < 0) placedCount++;
      else if (cur < 0 && nd !== curD) placedCount++;
      volume += Math.max(0, occupancy(nq) - occupancy(cur)) * SAMPLE_VOLUME_M3;
      write(vx, vy, vz, nq, nd, batch);
    });
    emit(batch);
    return { placedCount, volume_m3: volume, touchedChunks: [...batch.touched], bounds: batchBounds(batch) };
  }

  // ---- Columns ------------------------------------------------------------------
  function chunkColumnRange(cx, cz) {
    const set = columns.get(columnKey(cx, cz));
    if (!set) return null;
    let lo = Infinity, hi = -Infinity;
    for (const cy of set) { if (cy < lo) lo = cy; if (cy > hi) hi = cy; }
    return [lo, hi];
  }

  /** Scan range [bottom, top] of samples that can hold a surface in lattice column (vx, vz). */
  function scanRange(vx, vz) {
    const h = virginColumn(vx, vz).h;
    let top = Math.ceil((h + SDF_BAND_M) / M) + 1, bottom = Math.floor((h - SDF_BAND_M) / M) - 1;
    const range = chunkColumnRange(vx >> 4, vz >> 4);
    if (range) {
      top = Math.max(top, (range[1] + 1) * CHUNK_SIZE);
      bottom = Math.min(bottom, range[0] * CHUNK_SIZE - 1);
    }
    return [bottom, top];
  }

  /** Top of the solid at (x, z): the highest solid-to-air zero crossing, or the virgin height where nothing has been changed. */
  function columnSurfaceY(x, z) {
    const fx = x / M, fz = z / M, ix = Math.floor(fx), iz = Math.floor(fz), tx = fx - ix, tz = fz - iz;
    let edited = false;
    for (let k = 0; k < 4; k++) if (columns.has(columnKey((ix + (k & 1)) >> 4, (iz + (k >> 1)) >> 4))) edited = true;
    if (!edited) return virginHeightAt(x, z);
    const w = [(1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz];
    let top = -Infinity, bottom = Infinity;
    for (let k = 0; k < 4; k++) {
      if (!w[k]) continue;
      const [b, t] = scanRange(ix + (k & 1), iz + (k >> 1));
      if (t > top) top = t;
      if (b < bottom) bottom = b;
    }
    const s = (vy) => {
      let v = 0;
      for (let k = 0; k < 4; k++) if (w[k]) v += w[k] * sampleQ(ix + (k & 1), vy, iz + (k >> 1));
      return v;
    };
    let above = s(top);
    for (let vy = top - 1; vy >= bottom; vy--) {
      const v = s(vy);
      if (v < 0 && above >= 0) return (vy + -v / (above - v)) * M;
      above = v;
    }
    return bottom * M;
  }

  /** Material at the top of the solid at (x, z). */
  function surfaceMaterialAt(x, z) {
    const vx = Math.round(x / M), vz = Math.round(z / M);
    const [bottom, top] = scanRange(vx, vz);
    for (let vy = top; vy >= bottom; vy--) if (sampleQ(vx, vy, vz) < 0) return sampleMaterial(vx, vy, vz);
    return virginMaterial(vx, Math.floor(virginColumn(vx, vz).h / M), vz);
  }

  // ---- Slumping -----------------------------------------------------------------
  // Loose soil cut steeper than its angle of repose runs down until it is not,
  // and a loose roof over a void falls into it. Heights move between lattice
  // columns of equal area, so the volume stays. Each column can give its loose
  // layer, down to the cohesive solid under it (rock, ice, concrete) or to the
  // floor of a void its roof fell into; spoil that lands on rock is loose and
  // moves on. Slopes the virgin ground already had are left as they were (they
  // stood before the dig). Columns `mayChange` refuses neither give nor take.
  // Large regions run in overlapping tiles so the cost per tile stays bounded.
  function slump(x0, z0, x1, z1, yLo, yHi, batch, mayChange) {
    const ix0 = Math.floor(x0 / M), iz0 = Math.floor(z0 / M), ix1 = Math.ceil(x1 / M), iz1 = Math.ceil(z1 / M);
    const allowed = mayChange ? columnRights(mayChange) : null;
    if (ix1 - ix0 + 1 <= SLUMP_TILE && iz1 - iz0 + 1 <= SLUMP_TILE) return slumpTile(ix0, iz0, ix1, iz1, yLo, yHi, batch, allowed);
    let moved = 0;
    // Two sweeps, the second shifted by half a tile, so no tile edge stays a wall.
    for (const shift of [0, SLUMP_TILE >> 1]) {
      for (let tz = iz0 - shift; tz <= iz1; tz += SLUMP_TILE - 8) {
        for (let tx = ix0 - shift; tx <= ix1; tx += SLUMP_TILE - 8) {
          const a = Math.max(ix0, tx), b = Math.max(iz0, tz);
          const c = Math.min(ix1, tx + SLUMP_TILE - 1), d = Math.min(iz1, tz + SLUMP_TILE - 1);
          if (c - a < 2 || d - b < 2) continue;
          moved += slumpTile(a, b, c, d, yLo, yHi, batch, allowed).moved_m3;
        }
      }
    }
    return { moved_m3: moved };
  }

  // mayChange(x0, z0, x1, z1) per 1 m block of lattice columns, and per column
  // only in blocks it refuses as a whole (a plot edge running through them).
  function columnRights(mayChange) {
    const blocks = new Map(), cols = new Map();
    return (vx, vz) => {
      const bx = Math.floor(vx / 4), bz = Math.floor(vz / 4), bk = columnCacheKey(bx, bz);
      let ok = blocks.get(bk);
      if (ok === undefined) {
        ok = !!mayChange(bx * 4 * M - M / 2, bz * 4 * M - M / 2, (bx * 4 + 4) * M - M / 2, (bz * 4 + 4) * M - M / 2);
        blocks.set(bk, ok);
      }
      if (ok) return true;
      const ck = columnCacheKey(vx, vz);
      let one = cols.get(ck);
      if (one === undefined) cols.set(ck, one = !!mayChange(vx * M - M / 2, vz * M - M / 2, vx * M + M / 2, vz * M + M / 2));
      return one;
    };
  }

  function slumpTile(ix0, iz0, ix1, iz1, yLo, yHi, batch, allowed) {
    const nx = ix1 - ix0 + 1, nz = iz1 - iz0 + 1, n = nx * nz;
    if (n <= 0) return { moved_m3: 0 };
    const h = new Float64Array(n), h0 = new Float64Array(n), vh = new Float64Array(n), floor = new Float64Array(n);
    const gapTop = new Int32Array(n), gapBottom = new Int32Array(n);
    // 0 held, 1 cohesive top, 2 loose top, 3 loose roof fell into a void
    const state = new Uint8Array(n);
    const vyLo = Math.floor(yLo / M) - 2, vyHi = Math.ceil(yHi / M) + 2;
    let anyLoose = false;
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const c = j * nx + i, vx = ix0 + i, vz = iz0 + j;
      gapTop[c] = gapBottom[c] = -2147483648;
      if (allowed && !allowed(vx, vz)) continue;
      vh[c] = virginColumn(vx, vz).h;
      const [bottom, top] = scanRange(vx, vz);
      const start = Math.max(top, vyHi), stop = Math.min(bottom, vyLo);
      let above = sampleQ(vx, start, vz), vyTop = NaN;
      for (let vy = start - 1; vy >= stop; vy--) {
        const q = sampleQ(vx, vy, vz);
        if (q < 0 && above >= 0) { vyTop = vy; h[c] = (vy + -q / (above - q)) * M; break; }
        above = q;
      }
      if (vyTop !== vyTop) continue;
      h0[c] = h[c];
      state[c] = 1;
      floor[c] = h[c];
      if (!LOOSE_SET.has(sampleMaterial(vx, vyTop, vz))) continue;
      // Down through the loose layer to cohesive ground or to a void.
      let vy = vyTop - 1;
      while (vy >= stop && sampleQ(vx, vy, vz) < 0 && LOOSE_SET.has(sampleMaterial(vx, vy, vz))) vy--;
      state[c] = 2;
      anyLoose = true;
      if (vy < stop) { floor[c] = stop * M; continue; }
      if (sampleQ(vx, vy, vz) < 0) { floor[c] = Math.min(h[c], (vy + 0.5) * M); continue; }
      // A void under a loose roof: the roof falls in.
      const gTop = vy;
      while (vy >= stop && sampleQ(vx, vy, vz) >= 0) vy--;
      gapTop[c] = gTop;
      if (vy < stop) { floor[c] = h[c]; continue; } // no floor within reach: leave it
      gapBottom[c] = vy + 1;
      h[c] -= (gTop - vy) * M;
      floor[c] = Math.min(h[c], (vy + 0.5) * M);
      state[c] = 3;
    }
    if (!anyLoose) return { moved_m3: 0 };
    const DI = [1, 0, 1, -1], DJ = [0, 1, 1, 1], DROP = [TAN_SLUMP * M, TAN_SLUMP * M, TAN_SLUMP * M * Math.SQRT2, TAN_SLUMP * M * Math.SQRT2];
    const deadline = performance.now() + SLUMP_TILE_BUDGET_MS;
    const relax = (c, i, j, k) => {
      const ii = i + DI[k], jj = j + DJ[k];
      if (ii < 0 || ii >= nx || jj >= nz) return 0;
      const o = jj * nx + ii;
      if (!state[o]) return 0;
      const a = h[c] >= h[o] ? c : o, b = a === c ? o : c;
      const excess = h[a] - h[b] - Math.max(DROP[k], vh[a] - vh[b]);
      if (excess <= 1e-3) return 0;
      const m = Math.min(excess / 2, h[a] - floor[a]);
      if (m <= 0) return 0;
      h[a] -= m;
      h[b] += m;
      return m;
    };
    // Sweeps alternate direction so soil travels as fast uphill in index as down.
    for (let pass = 0; pass < SLUMP_MAX_PASSES; pass++) {
      let moved = 0;
      if (pass & 1) {
        for (let j = nz - 1; j >= 0; j--) for (let i = nx - 1; i >= 0; i--) {
          const c = j * nx + i;
          if (state[c]) for (let k = 0; k < 4; k++) moved += relax(c, i, j, k);
        }
      } else {
        for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
          const c = j * nx + i;
          if (state[c]) for (let k = 0; k < 4; k++) moved += relax(c, i, j, k);
        }
      }
      if (moved < 1e-4 || ((pass & 15) === 15 && performance.now() > deadline)) break;
    }
    // Write the columns back.
    let movedVolume = 0;
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const c = j * nx + i, vx = ix0 + i, vz = iz0 + j;
      const collapsed = state[c] === 3;
      if (!state[c] || (!collapsed && Math.abs(h[c] - h0[c]) < 2e-3)) continue;
      movedVolume += Math.max(0, h0[c] - h[c]) * M * M;
      const newH = h[c], lowering = newH < h0[c];
      // Columns gaining spoil only add solid above h0 so a thin roof's tunnel ceiling stays intact.
      let lo = !collapsed && !lowering ? Math.floor(h0[c] / M) : Math.floor((Math.min(newH, h0[c]) - SDF_BAND_M) / M);
      const hi = Math.ceil((Math.max(newH, h0[c]) + SDF_BAND_M) / M);
      if (collapsed) lo = Math.min(lo, gapBottom[c]);
      else if (gapTop[c] > -2147483648 && lo <= gapTop[c]) lo = gapTop[c] + 1;
      for (let vy = lo; vy <= hi; vy++) {
        const cur = sampleQ(vx, vy, vz), d = dataAt(vx, vy, vz), target = quantizeSdf(vy * M - newH);
        let nq;
        // Loose columns are heightfields now; a cohesive column that only took spoil keeps its own shape below.
        if (state[c] >= 2 || (target < 0) !== (cur < 0)) nq = target;
        else if (target >= 0) nq = Math.min(cur, target);
        else nq = lowering ? Math.max(cur, target) : Math.min(cur, target);
        const nd = nq >= 0 ? 0 : cur >= 0 ? VOXEL_MAT.LOOSE : d;
        write(vx, vy, vz, nq, nd, batch);
      }
    }
    return { moved_m3: movedVolume };
  }

  // ---- Keeping step with ground.js --------------------------------------------
  // The ground owns the band of samples around the surface it describes: from
  // half a metre under the lower of its surface and the virgin one to half a
  // metre over the higher. In that band the field follows its surface. Work
  // outside the band (deep mines, tunnels) and things other than soil
  // standing on the surface (walls, concrete) are left alone.
  const isForeign = (q, d) => q < 0 && d !== 0 && !GROUND_MADE.has(d);
  function nearForeign(vx, vy, vz) {
    return isForeign(sampleQ(vx + 1, vy, vz), dataAt(vx + 1, vy, vz)) || isForeign(sampleQ(vx - 1, vy, vz), dataAt(vx - 1, vy, vz))
      || isForeign(sampleQ(vx, vy + 1, vz), dataAt(vx, vy + 1, vz)) || isForeign(sampleQ(vx, vy - 1, vz), dataAt(vx, vy - 1, vz))
      || isForeign(sampleQ(vx, vy, vz + 1), dataAt(vx, vy, vz + 1)) || isForeign(sampleQ(vx, vy, vz - 1), dataAt(vx, vy, vz - 1));
  }

  /** Surface height and top solid sample in lattice column (vx, vz), or null if untouched or no crossing. */
  function columnTop(vx, vz) {
    if (!columns.has(columnKey(vx >> 4, vz >> 4))) return null;
    const [bottom, top] = scanRange(vx, vz);
    let above = sampleQ(vx, top, vz);
    for (let vy = top - 1; vy >= bottom; vy--) {
      const q = sampleQ(vx, vy, vz);
      if (q < 0 && above >= 0) return { y: (vy + -q / (above - q)) * M, vy };
      above = q;
    }
    return null;
  }

  function syncColumn(vx, vz, ground, batch, counts) {
    const x = vx * M, z = vz * M, ck = columnCacheKey(vx, vz);
    const groundH = ground.heightAt(x, z);
    const virginH = ground.virginHeightAt ? ground.virginHeightAt(x, z) : virginColumn(vx, vz).h;
    const cell = ground.layersAt?.(x, z);
    const moved = Math.abs(groundH - virginH) > MOVED_M;
    // Where this world last saw the ground (undefined: never moved here).
    let prev = groundSeen.get(ck);
    if (prev === undefined) {
      if (!moved && !cell?.[4]) {
        // Without groundSeen (e.g. loaded chunks not seeded), a refilled pit or cleared pile
        // still carries a ground cell while the voxel surface differs from virgin.
        if (!cell) return;
        const top = columnTop(vx, vz);
        if (!top || Math.abs(top.y - virginH) <= MOVED_M || isForeign(sampleQ(vx, top.vy, vz), dataAt(vx, top.vy, vz))) return;
        prev = top.y;
      } else if (moved) {
        // Without groundSeen, fall back to a pre-existing ground-made surface so lowering a
        // spoil pile clears its top and filling a pit reaches its floor without touching 3D pits.
        const top = columnTop(vx, vz);
        if (top && !isForeign(sampleQ(vx, top.vy, vz), dataAt(vx, top.vy, vz))) {
          if (top.y > Math.max(virginH, groundH) + MOVED_M) prev = top.y;
          else if (top.y < groundH - MOVED_M && (groundH > virginH || (cell && (cell[1] > 1e-8 || (cell[2] ?? 0) > 1e-8)))) prev = top.y;
        }
      }
    }
    // Under MOVED_M the ground counts as virgin, so a column reads the same whichever sync reaches it first.
    const newH = moved ? groundH : virginH;
    if (moved) groundSeen.set(ck, newH);
    else groundSeen.delete(ck);
    const reach = prev ?? virginH;
    // Solid above anything the ground has ever reached here was put there, not dumped:
    // a wall of loose soil or a graded block belongs to whoever placed it.
    const placedAbove = Math.max(reach, virginH, newH) + M;
    const fill = cell && cell[1] > (cell[2] ?? 0) && cell[1] > 1e-8 ? VOXEL_MAT.DUST : VOXEL_MAT.LOOSE;
    const mark = cell?.[4] && Math.abs(cell[0] - cell[3]) <= MOVED_M
      ? (cell[4] === PAVED ? VOXEL_MAT.PAVED : cell[4] === GRADED ? VOXEL_MAT.GRADED : 0) : 0;
    const lo = Math.floor((Math.min(newH, virginH, reach) - SDF_BAND_M) / M);
    const hi = Math.ceil((Math.max(newH, virginH, reach) + SDF_BAND_M) / M);
    // An open void right under the band (a shaft dug in 3D) stays open where the ground did not move.
    const deepVoid = sampleQ(vx, lo - 1, vz) >= 0;
    let markVy = Math.ceil(newH / M) - 1;
    if (quantizeSdf(markVy * M - newH) >= 0) markVy--;
    if (!(deepVoid && !moved)) {
      for (let vy = lo; vy <= hi; vy++) {
        const y = vy * M, cur = sampleQ(vx, vy, vz), d = dataAt(vx, vy, vz);
        if (isForeign(cur, d) || (cur < 0 && y > placedAbove)) continue;
        const target = quantizeSdf(y - newH);
        let nq, nd;
        if (target >= 0) {
          nq = cur >= 0 && nearForeign(vx, vy, vz) ? Math.min(cur, target) : target;
          nd = 0;
        } else {
          nq = cur < 0 && deepVoid ? Math.max(cur, target) : target;
          nd = vy === markVy && mark ? mark : y <= virginH ? 0 : GROUND_MADE.has(d) ? d : fill;
        }
        if (cur < 0 && nq >= 0) counts.removed++;
        else if (cur >= 0 && nq < 0) counts.placed++;
        write(vx, vy, vz, nq, nd, batch);
      }
    }
    if (mark) {
      let vy = markVy;
      if (sampleQ(vx, vy, vz) >= 0 && sampleQ(vx, vy - 1, vz) < 0) vy--;
      const q = sampleQ(vx, vy, vz);
      if (q < 0 && dataAt(vx, vy, vz) !== mark && !isForeign(q, dataAt(vx, vy, vz))) write(vx, vy, vz, q, mark, batch);
    }
  }

  function syncArea(x0, z0, x1, z1, ground, batch, counts) {
    for (let vz = Math.floor(z0 / M); vz <= Math.ceil(z1 / M); vz++)
      for (let vx = Math.floor(x0 / M); vx <= Math.ceil(x1 / M); vx++) syncColumn(vx, vz, ground, batch, counts);
  }

  function syncBounds(x0, z0, x1, z1, groundRef) {
    const batch = newBatch(), counts = { removed: 0, placed: 0 };
    syncArea(Math.min(x0, x1), Math.min(z0, z1), Math.max(x0, x1), Math.max(z0, z1), groundRef, batch, counts);
    emit(batch);
    return { touchedChunks: [...batch.touched], bounds: batchBounds(batch), removedCount: counts.removed, placedCount: counts.placed };
  }

  function boundsOfBite(bite) {
    try {
      const b = biteBounds(bite);
      if (b.every(Number.isFinite)) return b;
    } catch { /* a bite without soil or spread: fall back to its own reach */ }
    const m = (bite.radius ?? 1) + (bite.depth ?? 0) / TAN_REPOSE + 0.75;
    const x2 = bite.x2 ?? bite.x, z2 = bite.z2 ?? bite.z;
    return [Math.min(bite.x, x2) - m, Math.min(bite.z, z2) - m, Math.max(bite.x, x2) + m, Math.max(bite.z, z2) + m];
  }

  /** The highest solid sample at or under height y in lattice column (vx, vz). */
  function topSolidSample(vx, vz, y) {
    let vy = Math.ceil(y / M);
    for (let k = 0; k < 8 && sampleQ(vx, vy, vz) >= 0; k++) vy--;
    return vy;
  }

  // Without the ground to read, a bite is drawn from its own numbers.
  function approximateBite(bite, batch, counts) {
    const x2 = bite.x2 ?? bite.x, z2 = bite.z2 ?? bite.z;
    if (bite.kind === 'dump') {
      const soil = Array.isArray(bite.soil) ? bite.soil : [0, Number(bite.soil ?? bite.volume ?? 0)];
      const volume = soil[0] + soil[1];
      if (!(volume > 0)) return;
      const r = Math.max(M, Math.cbrt(3 * volume / (Math.PI * TAN_REPOSE)));
      const id = soil[0] > soil[1] ? VOXEL_MAT.DUST : VOXEL_MAT.LOOSE;
      for (let vz = Math.ceil((bite.z - r) / M); vz <= Math.floor((bite.z + r) / M); vz++)
        for (let vx = Math.ceil((bite.x - r) / M); vx <= Math.floor((bite.x + r) / M); vx++) {
          const d = Math.hypot(vx * M - bite.x, vz * M - bite.z);
          if (d > r) continue;
          const base = columnSurfaceY(vx * M, vz * M), top = base + (r - d) * TAN_REPOSE;
          for (let vy = Math.floor((base - SDF_BAND_M) / M); vy <= Math.ceil((top + SDF_BAND_M) / M); vy++) {
            const cur = sampleQ(vx, vy, vz), nq = Math.min(cur, quantizeSdf(vy * M - top));
            if (nq === cur) continue;
            if (cur >= 0 && nq < 0) counts.placed++;
            write(vx, vy, vz, nq, cur >= 0 && nq < 0 ? id : dataAt(vx, vy, vz), batch);
          }
        }
      return;
    }
    const r = Math.max(bite.radius ?? 1, M * 0.75);
    const bx0 = Math.min(bite.x, x2) - r, bz0 = Math.min(bite.z, z2) - r, bx1 = Math.max(bite.x, x2) + r, bz1 = Math.max(bite.z, z2) + r;
    let yMin = Infinity, yMax = -Infinity;
    for (let vz = Math.ceil(bz0 / M); vz <= Math.floor(bz1 / M); vz++)
      for (let vx = Math.ceil(bx0 / M); vx <= Math.floor(bx1 / M); vx++) {
        const d = segDist(vx * M, vz * M, bite.x, bite.z, x2, z2);
        if (d >= r) continue;
        const surface = columnSurfaceY(vx * M, vz * M);
        if (bite.kind === 'dig') {
          const floorY = Math.max(surface - (bite.depth ?? 0) * (1 - (d / r) ** 2), bite.height_m ?? -Infinity);
          yMin = Math.min(yMin, floorY);
          yMax = Math.max(yMax, surface);
          for (let vy = Math.floor((floorY - SDF_BAND_M) / M); vy <= Math.ceil((surface + SDF_BAND_M) / M); vy++) {
            const cur = sampleQ(vx, vy, vz), nq = Math.max(cur, quantizeSdf(vy * M - floorY));
            if (nq === cur) continue;
            if (cur < 0 && nq >= 0) counts.removed++;
            write(vx, vy, vz, nq, nq >= 0 ? 0 : dataAt(vx, vy, vz), batch);
          }
        } else if (bite.kind === 'grade' || bite.kind === 'pave') {
          const vy = topSolidSample(vx, vz, surface);
          const mark = bite.kind === 'pave' ? VOXEL_MAT.PAVED : VOXEL_MAT.GRADED;
          const q = sampleQ(vx, vy, vz);
          if (q < 0 && dataAt(vx, vy, vz) !== mark) write(vx, vy, vz, q, mark, batch);
        }
      }
    if (bite.kind === 'dig' && yMin < yMax) {
      const margin = Math.min(SLUMP_MAX_MARGIN_M, (yMax - yMin) / TAN_SLUMP * 0.75 + 0.5);
      slump(bx0 - margin, bz0 - margin, bx1 + margin, bz1 + margin, yMin - SDF_BAND_M, yMax + SDF_BAND_M, batch);
    }
  }

  function applyBite(bite, groundRef = null) {
    const batch = newBatch(), counts = { removed: 0, placed: 0 };
    if (groundRef) {
      const [x0, z0, x1, z1] = boundsOfBite(bite);
      syncArea(x0, z0, x1, z1, groundRef, batch, counts);
    } else approximateBite(bite, batch, counts);
    emit(batch);
    return { touchedChunks: [...batch.touched], bounds: batchBounds(batch), removedCount: counts.removed, placedCount: counts.placed };
  }

  function syncFromGroundTiles(tiles, groundRef) {
    const batch = newBatch(), counts = { removed: 0, placed: 0 }, tileM = TILE_CELLS * CELL_M;
    for (const tile of tiles ?? []) {
      // Nodes on a tile's far edge belong to the next tile but shape this one's columns.
      const x0 = tile.tx * tileM - M, z0 = tile.tz * tileM - M;
      syncArea(x0, z0, x0 + tileM + 2 * M, z0 + tileM + 2 * M, groundRef, batch, counts);
    }
    emit(batch);
    return { touchedChunks: [...batch.touched], bounds: batchBounds(batch), removedCount: counts.removed, placedCount: counts.placed };
  }

  /** Record groundSeen for every lattice column of `tiles` whose ground differs from virgin by > MOVED_M, without touching chunks. */
  function seedGroundSeen(tiles, groundRef) {
    if (!groundRef) return 0;
    let count = 0;
    for (const tile of tiles ?? []) {
      const vx0 = tile.tx * TILE_CELLS, vz0 = tile.tz * TILE_CELLS;
      const vx1 = vx0 + TILE_CELLS - 1, vz1 = vz0 + TILE_CELLS - 1;
      for (let vz = vz0; vz <= vz1; vz++) for (let vx = vx0; vx <= vx1; vx++) {
        const x = vx * M, z = vz * M, ck = columnCacheKey(vx, vz);
        if (groundRef.layersAt) {
          const cell = groundRef.layersAt(x, z);
          if (!cell || Math.abs(cell[0]) <= MOVED_M) { groundSeen.delete(ck); continue; }
          groundSeen.set(ck, groundRef.heightAt(x, z));
          count++;
        } else {
          const groundH = groundRef.heightAt(x, z);
          const virginH = groundRef.virginHeightAt ? groundRef.virginHeightAt(x, z) : virginColumn(vx, vz).h;
          if (Math.abs(groundH - virginH) > MOVED_M) { groundSeen.set(ck, groundH); count++; }
          else groundSeen.delete(ck);
        }
      }
    }
    return count;
  }

  function snapshotGroundSeen(x0, z0, x1, z1) {
    const vx0 = Math.floor(Math.min(x0, x1) / M), vx1 = Math.ceil(Math.max(x0, x1) / M);
    const vz0 = Math.floor(Math.min(z0, z1) / M), vz1 = Math.ceil(Math.max(z0, z1) / M);
    const entries = new Map();
    if (groundSeen.size) {
      if ((vx1 - vx0 + 1) * (vz1 - vz0 + 1) <= groundSeen.size) {
        for (let vz = vz0; vz <= vz1; vz++) for (let vx = vx0; vx <= vx1; vx++) {
          const ck = columnCacheKey(vx, vz), h = groundSeen.get(ck);
          if (h !== undefined) entries.set(ck, h);
        }
      } else {
        for (const [ck, h] of groundSeen) {
          const vz = (ck % 2097152) - 1048576, vx = Math.floor(ck / 2097152) - 1048576;
          if (vx >= vx0 && vx <= vx1 && vz >= vz0 && vz <= vz1) entries.set(ck, h);
        }
      }
    }
    return { vx0, vz0, vx1, vz1, entries };
  }

  function restoreGroundSeen(snap) {
    if (!snap) return;
    const { vx0, vz0, vx1, vz1, entries } = snap;
    if (groundSeen.size) {
      if ((vx1 - vx0 + 1) * (vz1 - vz0 + 1) <= groundSeen.size) {
        for (let vz = vz0; vz <= vz1; vz++) for (let vx = vx0; vx <= vx1; vx++) {
          const ck = columnCacheKey(vx, vz);
          if (!entries.has(ck)) groundSeen.delete(ck);
        }
      } else {
        for (const ck of groundSeen.keys()) {
          const vz = (ck % 2097152) - 1048576, vx = Math.floor(ck / 2097152) - 1048576;
          if (vx >= vx0 && vx <= vx1 && vz >= vz0 && vz <= vz1 && !entries.has(ck)) groundSeen.delete(ck);
        }
      }
    }
    for (const [ck, h] of entries) groundSeen.set(ck, h);
  }

  // ---- Continuous queries -------------------------------------------------------
  /** Trilinear signed distance in metres (negative in solid). */
  function sdfAt(wx, wy, wz) {
    const fx = wx / M, fy = wy / M, fz = wz / M;
    const ix = Math.floor(fx), iy = Math.floor(fy), iz = Math.floor(fz);
    const tx = fx - ix, ty = fy - iy, tz = fz - iz;
    const c000 = sampleQ(ix, iy, iz), c100 = sampleQ(ix + 1, iy, iz), c010 = sampleQ(ix, iy + 1, iz), c110 = sampleQ(ix + 1, iy + 1, iz);
    const c001 = sampleQ(ix, iy, iz + 1), c101 = sampleQ(ix + 1, iy, iz + 1), c011 = sampleQ(ix, iy + 1, iz + 1), c111 = sampleQ(ix + 1, iy + 1, iz + 1);
    const x00 = c000 + (c100 - c000) * tx, x10 = c010 + (c110 - c010) * tx;
    const x01 = c001 + (c101 - c001) * tx, x11 = c011 + (c111 - c011) * tx;
    const y0 = x00 + (x10 - x00) * ty, y1 = x01 + (x11 - x01) * ty;
    return dequantizeSdf(y0 + (y1 - y0) * tz);
  }

  /** Unit gradient of sdfAt: points from solid into air. */
  function sdfNormalAt(wx, wy, wz) {
    const e = M;
    const nx = sdfAt(wx + e, wy, wz) - sdfAt(wx - e, wy, wz);
    const ny = sdfAt(wx, wy + e, wz) - sdfAt(wx, wy - e, wz);
    const nz = sdfAt(wx, wy, wz + e) - sdfAt(wx, wy, wz - e);
    const len = Math.hypot(nx, ny, nz);
    return len > 1e-9 ? [nx / len, ny / len, nz / len] : [0, 1, 0];
  }

  /**
   * Fill a block of samples (x fastest, then y, then z) with quantised SDF and
   * material ids (the solid's material at every sample, virgin or edited).
   * The mesher reads chunks through this so a chunk costs one map lookup per neighbour.
   */
  function fillBlock(vx0, vy0, vz0, nx, ny, nz, outQ, outMat) {
    const cx0 = vx0 >> 4, cy0 = vy0 >> 4, cz0 = vz0 >> 4;
    const cnx = ((vx0 + nx - 1) >> 4) - cx0 + 1, cny = ((vy0 + ny - 1) >> 4) - cy0 + 1, cnz = ((vz0 + nz - 1) >> 4) - cz0 + 1;
    const grid = new Array(cnx * cny * cnz);
    for (let k = 0; k < cnz; k++) for (let j = 0; j < cny; j++) for (let i = 0; i < cnx; i++) {
      grid[(k * cny + j) * cnx + i] = chunks.get(chunkKey(cx0 + i, cy0 + j, cz0 + k)) ?? null;
    }
    for (let z = 0; z < nz; z++) {
      const vz = vz0 + z, gk = (vz >> 4) - cz0, lz = (vz & 15) << 4;
      for (let x = 0; x < nx; x++) {
        const vx = vx0 + x, gi = (vx >> 4) - cx0, lx = vx & 15;
        const col = virginColumn(vx, vz), h = col.h;
        let o = x + nx * ny * z;
        for (let y = 0; y < ny; y++, o += nx) {
          const vy = vy0 + y, wy = vy * M;
          const chunk = grid[(gk * cny + (vy >> 4) - cy0) * cnx + gi];
          let q, d = 0;
          if (chunk) {
            const i = ((vy & 15) << 8) | lz | lx;
            q = chunk.sdf[i];
            d = chunk.data[i];
          } else q = quantizeSdf(wy - h);
          outQ[o] = q;
          if (outMat) {
            if (d) outMat[o] = d;
            else {
              const depth = h - wy;
              outMat[o] = depth < 0.5 ? col.top : depth < 2 ? col.sub : col.deep;
            }
          }
        }
      }
    }
  }

  // ---- Reading and storing chunks ---------------------------------------------
  const getChunk = (cx, cy, cz) => chunks.get(chunkKey(cx, cy, cz)) ?? null;
  const hasEditsInColumn = (cx, cz) => columns.has(columnKey(cx, cz));

  function chunksInBox(x0, z0, x1, z1) {
    const out = [];
    const cx0 = Math.floor(Math.min(x0, x1) / CHUNK_WORLD_M), cx1 = Math.floor(Math.max(x0, x1) / CHUNK_WORLD_M);
    const cz0 = Math.floor(Math.min(z0, z1) / CHUNK_WORLD_M), cz1 = Math.floor(Math.max(z0, z1) / CHUNK_WORLD_M);
    if ((cx1 - cx0 + 1) * (cz1 - cz0 + 1) > columns.size) {
      for (const chunk of chunks.values()) if (chunk.cx >= cx0 && chunk.cx <= cx1 && chunk.cz >= cz0 && chunk.cz <= cz1) out.push(chunk);
      return out;
    }
    for (let cz = cz0; cz <= cz1; cz++) for (let cx = cx0; cx <= cx1; cx++) {
      const set = columns.get(columnKey(cx, cz));
      if (set) for (const cy of set) out.push(chunks.get(chunkKey(cx, cy, cz)));
    }
    return out;
  }

  function activeColumns() {
    const out = [];
    for (const [key, set] of columns) {
      const [cx, cz] = key.split(',').map(Number);
      out.push({ cx, cz, minCy: Math.min(...set), maxCy: Math.max(...set) });
    }
    return out;
  }

  function exportChunk(cx, cy, cz) {
    const chunk = getChunk(cx, cy, cz);
    if (!chunk) return null;
    return { cx, cy, cz, rev: chunk.rev, b64: rleToBase64(encodeChunkRLE(chunk)) };
  }

  function touchWholeChunk(batch, key, cx, cy, cz) {
    grow(batch, key, cx * CHUNK_SIZE, cy * CHUNK_SIZE, cz * CHUNK_SIZE,
      cx * CHUNK_SIZE + CHUNK_SIZE - 1, cy * CHUNK_SIZE + CHUNK_SIZE - 1, cz * CHUNK_SIZE + CHUNK_SIZE - 1);
  }

  function loadRaw(cx, cy, cz, sdf, data, rev, batch) {
    const key = chunkKey(cx, cy, cz);
    let editCount = 0;
    if (sdf) {
      const virgin = virginChunkSdf(cx, cy, cz);
      for (let i = 0; i < CHUNK_VOLUME; i++) if (sdf[i] !== virgin[i] || data[i] !== 0) editCount++;
    }
    const old = chunks.get(key);
    if (old) dropChunk(old);
    let chunk = null;
    if (editCount) {
      const r = Number.isFinite(rev) ? rev : ++revision;
      if (r > revision) revision = r;
      chunk = { cx, cy, cz, key, rev: r, sdf, data, editCount };
      chunks.set(key, chunk);
      indexChunk(chunk);
      stamp++;
    }
    if (old || editCount) touchWholeChunk(batch, key, cx, cy, cz);
    return chunk;
  }

  // A v1 chunk: 0.5 m material bytes of the 8 m chunk (lcx, lcy, lcz); 0 is
  // virgin, 1 air, anything else a solid. Each byte covers 2x2x2 samples. The
  // distance near an edit is read from the nearest sample of the other kind;
  // away from edits the virgin field stands.
  const LEGACY_OFFSETS = [];
  for (let dz = -2; dz <= 2; dz++) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    if (dx || dy || dz) LEGACY_OFFSETS.push([dx, dy, dz, Math.hypot(dx, dy, dz) * M]);
  }
  LEGACY_OFFSETS.sort((a, b) => a[3] - b[3]);

  function loadLegacy(lcx, lcy, lcz, bytes, rev, batch) {
    const S = 2 * CHUNK_SIZE, bx = lcx * S, by = lcy * S, bz = lcz * S;
    const byteAt = (sx, sy, sz) => (sx < 0 || sy < 0 || sz < 0 || sx >= S || sy >= S || sz >= S ? 0
      : bytes[localIndex(sx >> 1, sy >> 1, sz >> 1)]);
    // Legacy voxels within one of an edited one.
    const near = new Uint8Array(CHUNK_VOLUME);
    let any = false;
    for (let i = 0; i < CHUNK_VOLUME; i++) {
      if (!bytes[i]) continue;
      any = true;
      const lx = i & 15, lz = (i >> 4) & 15, ly = i >> 8;
      for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const x = lx + dx, y = ly + dy, z = lz + dz;
        if (x >= 0 && y >= 0 && z >= 0 && x < 16 && y < 16 && z < 16) near[localIndex(x, y, z)] = 1;
      }
    }
    const solidAt = (sx, sy, sz) => {
      const b = byteAt(sx, sy, sz);
      return b === 0 ? virginQ(bx + sx, by + sy, bz + sz) < 0 : b >= 2;
    };
    const out = [];
    for (let k = 0; k < 2; k++) for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      const cx = 2 * lcx + i, cy = 2 * lcy + j, cz = 2 * lcz + k;
      if (!any) { loadRaw(cx, cy, cz, null, null, rev, batch); continue; }
      const sdf = virginChunkSdf(cx, cy, cz), data = new Uint8Array(CHUNK_VOLUME);
      for (let ly = 0; ly < CHUNK_SIZE; ly++) for (let lz = 0; lz < CHUNK_SIZE; lz++) for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const sx = i * CHUNK_SIZE + lx, sy = j * CHUNK_SIZE + ly, sz = k * CHUNK_SIZE + lz;
        if (!near[localIndex(sx >> 1, sy >> 1, sz >> 1)]) continue;
        const o = localIndex(lx, ly, lz), b = byteAt(sx, sy, sz), solid = solidAt(sx, sy, sz);
        let dist = SDF_BAND_M;
        for (const [dx, dy, dz, len] of LEGACY_OFFSETS) {
          if (solidAt(sx + dx, sy + dy, sz + dz) !== solid) { dist = Math.min(SDF_BAND_M, len - M / 2); break; }
        }
        let q = quantizeSdf(solid ? -dist : dist);
        if (solid && q === 0) q = -1;
        if (b === 0) q = solid ? Math.max(q, sdf[o]) : Math.min(q, sdf[o]);
        sdf[o] = q;
        data[o] = b >= 2 && !(virginQ(bx + sx, by + sy, bz + sz) < 0 && b === virginMaterial(bx + sx, by + sy, bz + sz)) ? b : 0;
      }
      const chunk = loadRaw(cx, cy, cz, sdf, data, rev, batch);
      if (chunk) out.push(chunk);
    }
    return out;
  }

  function loadChunkInto(payload, batch) {
    const { cx, cy, cz } = payload;
    let decoded = null;
    if (payload.sdf && payload.data) {
      decoded = { version: 2, sdf: Int8Array.from(payload.sdf), data: Uint8Array.from(payload.data) };
    } else if (payload.data) decoded = { version: 1, data: Uint8Array.from(payload.data) };
    else if (payload.rle) decoded = decodeChunkRLE(payload.rle instanceof Uint8Array ? payload.rle : Uint8Array.from(payload.rle));
    else if (payload.b64) decoded = decodeChunkRLE(base64ToRle(payload.b64));
    if (decoded) {
      for (const name of ['sdf', 'data']) {
        if (decoded[name] && decoded[name].length !== CHUNK_VOLUME) throw new Error(`loadChunk: chunk ${chunkKey(cx, cy, cz)} holds ${decoded[name].length} bytes`);
      }
    }
    if (decoded?.version === 1) return loadLegacy(cx, cy, cz, decoded.data, payload.rev, batch);
    return loadRaw(cx, cy, cz, decoded?.sdf ?? null, decoded?.data ?? null, payload.rev, batch);
  }

  /** v2 (or raw sdf + data): the 4 m chunk or null. v1: an array of the 4 m chunks it became. */
  function loadChunk(payload) {
    const batch = newBatch();
    const res = loadChunkInto(payload, batch);
    emit(batch);
    return res;
  }

  function loadChunks(payloads) {
    const batch = newBatch();
    let loaded = 0;
    for (const payload of payloads ?? []) {
      loadChunkInto(payload, batch);
      loaded++;
    }
    emit(batch);
    return loaded;
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function clear() {
    const batch = newBatch();
    for (const chunk of chunks.values()) touchWholeChunk(batch, chunk.key, chunk.cx, chunk.cy, chunk.cz);
    chunks.clear();
    columns.clear();
    groundSeen.clear();
    stamp++;
    emit(batch);
  }

  function stats() {
    let editedVoxels = 0;
    for (const chunk of chunks.values()) editedVoxels += chunk.editCount;
    return { chunks: chunks.size, columns: columns.size, editedVoxels, bytes: chunks.size * CHUNK_VOLUME * 2, cachedColumns: columnCache.size, revision };
  }

  return {
    virginHeightAt, virginVoxel, virginSdf, virginMaterial, getOverride, getVoxel, setVoxel, digVoxel, placeVoxel,
    sampleSdf, sampleMaterial, sdfAt, sdfNormalAt, surfaceMaterialAt, fillBlock,
    digRegion, placeRegion, applyBite, syncBounds, syncFromGroundTiles, seedGroundSeen, snapshotGroundSeen, restoreGroundSeen,
    getChunk, chunkEntries: () => [...chunks.values()], chunksInBox, exportChunk, loadChunk, loadChunks,
    hasEditsInColumn, activeColumns, columnSurfaceY, onChange, clear, stats,
  };
}

/** Fast conservative upper bound on the number of 0.25 m samples inside a shape spec. */
export function estimateShapeVoxels(spec) {
  if (!spec || typeof spec !== 'object') return Infinity;
  const count = (lo, hi) => Math.max(0, Math.floor(hi / VOXEL_M) - Math.ceil(lo / VOXEL_M) + 1);
  switch (spec.shape) {
    case 'voxels':
      return Array.isArray(spec.list) ? spec.list.length : 0;
    case 'box': {
      const [x0, y0, z0] = spec.min, [x1, y1, z1] = spec.max;
      return count(Math.min(x0, x1), Math.max(x0, x1))
        * count(Math.min(y0, y1), Math.max(y0, y1))
        * count(Math.min(z0, z1), Math.max(z0, z1));
    }
    case 'sphere': {
      const r = Math.max(0, spec.radius);
      const side = Math.ceil((2 * r) / VOXEL_M) + 1;
      return Math.ceil((Math.PI / 6) * side * side * side + side * side);
    }
    case 'cylinder':
    case 'strip': {
      const r = Math.max(0, spec.radius);
      const x2 = spec.shape === 'strip' ? (spec.x2 ?? spec.x) : spec.x;
      const z2 = spec.shape === 'strip' ? (spec.z2 ?? spec.z) : spec.z;
      const len = Math.hypot(x2 - spec.x, z2 - spec.z);
      const ny = count(Math.min(spec.y0, spec.y1), Math.max(spec.y0, spec.y1));
      const area = (Math.PI * r * r + 2 * r * len) / (VOXEL_M * VOXEL_M);
      const perim = (2 * Math.PI * r + 2 * len) / VOXEL_M;
      return Math.ceil((area + perim + 4) * ny);
    }
    case 'cone': {
      const r = Math.max(0, spec.radius), h = Math.max(0, spec.height);
      const ny = count(spec.baseY, spec.baseY + h);
      const disk = (Math.PI * r * r) / (VOXEL_M * VOXEL_M) + (2 * Math.PI * r) / VOXEL_M + 4;
      return Math.ceil(disk * ny);
    }
    default:
      return Infinity;
  }
}
