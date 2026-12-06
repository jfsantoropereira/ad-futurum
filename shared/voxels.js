// Sparse 3D voxel edits over the continuous terrain of a site.
//
// The terrain provider (and shared/ground.js on top of it) is a heightfield:
// it cannot hold a tunnel, an overhang or a wall. This layer can. A voxel is a
// 0.5 m cube; 16x16x16 voxels make an 8 m chunk, the same footprint as a
// ground.js tile (32 nodes of 0.25 m). Only chunks that differ from the virgin
// ground exist: a chunk byte of 0 means "as the terrain says", anything else
// is the material that is there now. A chunk whose every byte is back to 0 is
// dropped, so untouched ground costs nothing.
import { biteBounds, GRADED, PAVED } from './ground.js';

export const VOXEL_M = 0.5;
export const CHUNK_SIZE = 16;
export const CHUNK_VOLUME = CHUNK_SIZE ** 3;
export const CHUNK_WORLD_M = CHUNK_SIZE * VOXEL_M;
export const VOXEL_MAT = Object.freeze({
  UNSET: 0, AIR: 1, DUST: 2, LOOSE: 3, REGOLITH: 4, ROCK: 5, ICE: 6, ICE_CEMENTED: 7,
  GRADED: 8, PAVED: 9, ORE_IRON: 10, ORE_SILICA: 11, ORE_SULFUR: 12, CONCRETE: 13,
});
const VOXEL_VOLUME_M3 = VOXEL_M ** 3;
const NAMES = ['unset', 'air', 'dust', 'loose', 'regolith', 'rock', 'ice', 'ice_cemented',
  'graded', 'paved', 'ore_iron', 'ore_silica', 'ore_sulfur', 'concrete'];
const IDS = Object.fromEntries(NAMES.map((name, id) => [name, id]));
// A surface counts as moved when it is this far from where it was (ground.js MARK_M).
const MOVED_M = 0.02;
const TAN_REPOSE = Math.tan(34 * Math.PI / 180);
// Materials ground.js bites lay down or leave: a later bite may take them away again.
const GROUND_MADE = new Set([VOXEL_MAT.DUST, VOXEL_MAT.LOOSE, VOXEL_MAT.GRADED, VOXEL_MAT.PAVED]);

export const isSolidVoxel = (id) => id >= 2;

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
// Version byte 1, then [value, count] pairs, count 1..255, covering all 4096 bytes.
export function encodeChunkRLE(data) {
  if (!data || data.length !== CHUNK_VOLUME) throw new Error(`encodeChunkRLE: expected ${CHUNK_VOLUME} bytes, got ${data?.length}`);
  const out = new Uint8Array(1 + 2 * CHUNK_VOLUME);
  out[0] = 1;
  let n = 1;
  for (let i = 0; i < CHUNK_VOLUME;) {
    const value = data[i];
    let run = 1;
    while (run < 255 && i + run < CHUNK_VOLUME && data[i + run] === value) run++;
    out[n++] = value;
    out[n++] = run;
    i += run;
  }
  return out.slice(0, n);
}

export function decodeChunkRLE(bytes, out = new Uint8Array(CHUNK_VOLUME)) {
  if (!bytes || bytes.length < 1) throw new Error('decodeChunkRLE: empty input');
  if (bytes[0] !== 1) throw new Error(`decodeChunkRLE: unknown version byte ${bytes[0]}`);
  if ((bytes.length - 1) % 2) throw new Error('decodeChunkRLE: truncated run (odd payload length)');
  if (out.length !== CHUNK_VOLUME) throw new Error(`decodeChunkRLE: output must hold ${CHUNK_VOLUME} bytes`);
  let n = 0;
  for (let i = 1; i < bytes.length; i += 2) {
    const value = bytes[i], run = bytes[i + 1];
    if (run < 1) throw new Error(`decodeChunkRLE: zero-length run at byte ${i}`);
    if (n + run > CHUNK_VOLUME) throw new Error(`decodeChunkRLE: runs overflow ${CHUNK_VOLUME} bytes`);
    out.fill(value, n, n + run);
    n += run;
  }
  if (n !== CHUNK_VOLUME) throw new Error(`decodeChunkRLE: decoded ${n} bytes, expected ${CHUNK_VOLUME}`);
  return out;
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
  const chunks = new Map();
  const columns = new Map();
  const listeners = new Set();
  let revision = 0;

  const virginHeightAt = (x, z) => heightFn(x, z);

  function virginColumn(vx, vz) {
    const key = columnCacheKey(vx, vz);
    let col = columnCache.get(key);
    if (col) return col;
    const wx = (vx + 0.5) * VOXEL_M, wz = (vz + 0.5) * VOXEL_M;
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

  function virginVoxel(vx, vy, vz) {
    const col = virginColumn(vx, vz);
    const d = col.h - (vy + 0.5) * VOXEL_M;
    if (d < 0) return VOXEL_MAT.AIR;
    if (d < 0.5) return col.top;
    if (d < 2) return col.sub;
    return col.deep;
  }

  const chunkOf = (vx, vy, vz) => chunks.get(chunkKey(Math.floor(vx / CHUNK_SIZE), Math.floor(vy / CHUNK_SIZE), Math.floor(vz / CHUNK_SIZE)));
  const indexOf = (vx, vy, vz) => localIndex(vx - Math.floor(vx / CHUNK_SIZE) * CHUNK_SIZE,
    vy - Math.floor(vy / CHUNK_SIZE) * CHUNK_SIZE, vz - Math.floor(vz / CHUNK_SIZE) * CHUNK_SIZE);

  function getOverride(vx, vy, vz) {
    const chunk = chunkOf(vx, vy, vz);
    return chunk ? chunk.data[indexOf(vx, vy, vz)] : 0;
  }

  function getVoxel(vx, vy, vz) {
    const o = getOverride(vx, vy, vz);
    return o !== 0 ? o : virginVoxel(vx, vy, vz);
  }

  function indexChunk(chunk) {
    const ck = columnKey(chunk.cx, chunk.cz);
    let set = columns.get(ck);
    if (!set) columns.set(ck, set = new Set());
    set.add(chunk.cy);
  }

  function dropChunk(chunk) {
    chunks.delete(chunk.key);
    const ck = columnKey(chunk.cx, chunk.cz), set = columns.get(ck);
    if (set) {
      set.delete(chunk.cy);
      if (!set.size) columns.delete(ck);
    }
  }

  // A batch gathers the chunks and the voxel box one operation touched, so
  // listeners (the mesher) hear about it once.
  const newBatch = () => ({ touched: new Set(), lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity] });
  const batchBounds = (b) => (b.touched.size ? [b.lo[0] * VOXEL_M, b.lo[1] * VOXEL_M, b.lo[2] * VOXEL_M,
    (b.hi[0] + 1) * VOXEL_M, (b.hi[1] + 1) * VOXEL_M, (b.hi[2] + 1) * VOXEL_M] : null);

  function write(vx, vy, vz, matId, batch) {
    const virgin = virginVoxel(vx, vy, vz);
    const target = matId === virgin ? 0 : matId;
    const cx = Math.floor(vx / CHUNK_SIZE), cy = Math.floor(vy / CHUNK_SIZE), cz = Math.floor(vz / CHUNK_SIZE);
    const key = chunkKey(cx, cy, cz);
    let chunk = chunks.get(key);
    const i = indexOf(vx, vy, vz);
    const prevOverride = chunk ? chunk.data[i] : 0;
    const prev = prevOverride || virgin;
    const next = target || virgin;
    if (prevOverride === target) return { changed: false, cx, cy, cz, key, prev, next };
    if (!chunk) {
      chunk = { cx, cy, cz, key, rev: 0, data: new Uint8Array(CHUNK_VOLUME), editCount: 0 };
      chunks.set(key, chunk);
      indexChunk(chunk);
    }
    chunk.data[i] = target;
    chunk.editCount += (target !== 0) - (prevOverride !== 0);
    chunk.rev = ++revision;
    if (chunk.editCount === 0) dropChunk(chunk);
    if (batch) {
      batch.touched.add(key);
      const p = [vx, vy, vz];
      for (let k = 0; k < 3; k++) {
        if (p[k] < batch.lo[k]) batch.lo[k] = p[k];
        if (p[k] > batch.hi[k]) batch.hi[k] = p[k];
      }
    }
    return { changed: true, cx, cy, cz, key, prev, next };
  }

  function emit(batch) {
    if (!batch.touched.size) return;
    const touched = [...batch.touched], bounds = batchBounds(batch);
    for (const fn of listeners) fn(touched, bounds);
  }

  function setVoxel(vx, vy, vz, matId) {
    const batch = newBatch();
    const result = write(vx, vy, vz, materialNameToVoxelId(matId), batch);
    emit(batch);
    return result;
  }

  function digVoxel(vx, vy, vz) {
    const current = getVoxel(vx, vy, vz);
    if (!isSolidVoxel(current)) return { removed: false, material: voxelIdToMaterialName(current), volume_m3: 0, chunkKey: null };
    const batch = newBatch();
    const r = write(vx, vy, vz, VOXEL_MAT.AIR, batch);
    emit(batch);
    return { removed: true, material: voxelIdToMaterialName(current), volume_m3: VOXEL_VOLUME_M3, chunkKey: r.key };
  }

  function placeVoxel(vx, vy, vz, matId = VOXEL_MAT.REGOLITH, { overwrite = false } = {}) {
    const id = materialNameToVoxelId(matId);
    const current = getVoxel(vx, vy, vz);
    if (!isSolidVoxel(id) || (!overwrite && isSolidVoxel(current)) || current === id) {
      return { placed: false, material: voxelIdToMaterialName(id), volume_m3: 0, chunkKey: null };
    }
    const batch = newBatch();
    const r = write(vx, vy, vz, id, batch);
    emit(batch);
    return { placed: true, material: voxelIdToMaterialName(id), volume_m3: VOXEL_VOLUME_M3, chunkKey: r.key };
  }

  // ---- Shapes: every voxel whose centre lies inside --------------------------
  // `+ 0` turns -0 into 0 so bounds compare cleanly.
  const vlo = (v) => Math.ceil(v / VOXEL_M - 0.5) + 0;
  const vhi = (v) => Math.floor(v / VOXEL_M - 0.5) + 0;
  const centre = (v) => (v + 0.5) * VOXEL_M;
  const segDist = (px, pz, x, z, x2, z2) => {
    const ax = x2 - x, az = z2 - z, len = ax * ax + az * az;
    const f = len ? Math.max(0, Math.min(1, ((px - x) * ax + (pz - z) * az) / len)) : 0;
    return Math.hypot(px - x - f * ax, pz - z - f * az);
  };

  function forShape(spec, visit) {
    const shape = spec.shape;
    if (shape === 'voxels') {
      for (const entry of spec.list ?? []) visit(entry[0], entry[1], entry[2], entry[3]);
      return;
    }
    if (shape === 'box') {
      const [x0, y0, z0] = spec.min, [x1, y1, z1] = spec.max;
      for (let vy = vlo(Math.min(y0, y1)); vy <= vhi(Math.max(y0, y1)); vy++)
        for (let vz = vlo(Math.min(z0, z1)); vz <= vhi(Math.max(z0, z1)); vz++)
          for (let vx = vlo(Math.min(x0, x1)); vx <= vhi(Math.max(x0, x1)); vx++) visit(vx, vy, vz);
      return;
    }
    if (shape === 'sphere') {
      const [x, y, z] = spec.center, r = spec.radius, r2 = r * r;
      for (let vy = vlo(y - r); vy <= vhi(y + r); vy++)
        for (let vz = vlo(z - r); vz <= vhi(z + r); vz++)
          for (let vx = vlo(x - r); vx <= vhi(x + r); vx++) {
            const dx = centre(vx) - x, dy = centre(vy) - y, dz = centre(vz) - z;
            if (dx * dx + dy * dy + dz * dz <= r2) visit(vx, vy, vz);
          }
      return;
    }
    if (shape === 'cylinder' || shape === 'strip') {
      const { x, z, radius: r } = spec;
      const x2 = shape === 'strip' ? spec.x2 ?? x : x, z2 = shape === 'strip' ? spec.z2 ?? z : z;
      const y0 = Math.min(spec.y0, spec.y1), y1 = Math.max(spec.y0, spec.y1);
      for (let vz = vlo(Math.min(z, z2) - r); vz <= vhi(Math.max(z, z2) + r); vz++)
        for (let vx = vlo(Math.min(x, x2) - r); vx <= vhi(Math.max(x, x2) + r); vx++) {
          if (segDist(centre(vx), centre(vz), x, z, x2, z2) > r) continue;
          for (let vy = vlo(y0); vy <= vhi(y1); vy++) visit(vx, vy, vz);
        }
      return;
    }
    if (shape === 'cone') {
      const { x, z, baseY, radius: r, height } = spec;
      for (let vz = vlo(z - r); vz <= vhi(z + r); vz++)
        for (let vx = vlo(x - r); vx <= vhi(x + r); vx++) {
          const d = Math.hypot(centre(vx) - x, centre(vz) - z);
          if (d > r) continue;
          const top = baseY + height * (1 - d / r);
          for (let vy = vlo(baseY); vy <= vhi(top); vy++) visit(vx, vy, vz);
        }
      return;
    }
    throw new Error(`voxels: unknown shape ${shape}`);
  }

  function digRegion(spec) {
    const batch = newBatch(), materials = {};
    let removedCount = 0;
    forShape(spec, (vx, vy, vz) => {
      const current = getVoxel(vx, vy, vz);
      if (!isSolidVoxel(current)) return;
      write(vx, vy, vz, VOXEL_MAT.AIR, batch);
      removedCount++;
      const name = voxelIdToMaterialName(current);
      materials[name] = (materials[name] ?? 0) + VOXEL_VOLUME_M3;
    });
    emit(batch);
    return { removedCount, volume_m3: removedCount * VOXEL_VOLUME_M3, materials, touchedChunks: [...batch.touched], bounds: batchBounds(batch) };
  }

  function placeRegion(spec) {
    const batch = newBatch(), overwrite = spec.overwrite ?? false;
    const fallback = materialNameToVoxelId(spec.material ?? VOXEL_MAT.LOOSE);
    let placedCount = 0;
    forShape(spec, (vx, vy, vz, own) => {
      const id = own === undefined ? fallback : materialNameToVoxelId(own);
      if (!isSolidVoxel(id)) return;
      const current = getVoxel(vx, vy, vz);
      if (current === id || (!overwrite && isSolidVoxel(current))) return;
      write(vx, vy, vz, id, batch);
      placedCount++;
    });
    emit(batch);
    return { placedCount, volume_m3: placedCount * VOXEL_VOLUME_M3, touchedChunks: [...batch.touched], bounds: batchBounds(batch) };
  }

  // ---- Keeping step with ground.js --------------------------------------------
  // The ground owns the band of voxels around the surface it describes: from a
  // voxel under the lower of its surface and the virgin one to a voxel over the
  // higher. Below newH that band is solid, above it air. Voxel work outside the
  // band (deep mines, tunnels) and things other than soil standing above the
  // surface (walls, concrete) are left alone.
  function syncColumn(vx, vz, ground, batch, counts) {
    const wx = centre(vx), wz = centre(vz);
    const newH = ground.heightAt(wx, wz);
    const virginH = ground.virginHeightAt ? ground.virginHeightAt(wx, wz) : virginColumn(vx, vz).h;
    const cell = ground.layersAt?.(wx, wz);
    const moved = Math.abs(newH - virginH) > MOVED_M;
    const cx = Math.floor(vx / CHUNK_SIZE), cz = Math.floor(vz / CHUNK_SIZE);
    if (!moved && !cell?.[4] && !columns.has(columnKey(cx, cz))) return;
    const fill = cell && cell[1] > (cell[2] ?? 0) && cell[1] > 1e-8 ? VOXEL_MAT.DUST : VOXEL_MAT.LOOSE;
    const vy0 = vhi(Math.min(newH, virginH) - VOXEL_M), vy1 = vhi(Math.max(newH, virginH) + VOXEL_M);
    // If ground height did not move and there is an open void immediately below the
    // surface band (e.g. a deep POST-dug shaft), leave the column's 3D opening intact.
    const deepVoid = !moved && !isSolidVoxel(getVoxel(vx, vy0 - 1, vz));
    if (!deepVoid) {
      for (let vy = vy0; vy <= vy1; vy++) {
        const wy = centre(vy), current = getVoxel(vx, vy, vz);
        if (wy > newH) {
          if (!isSolidVoxel(current)) continue;
          const virgin = virginVoxel(vx, vy, vz);
          const ours = getOverride(vx, vy, vz) === 0 ? isSolidVoxel(virgin) : GROUND_MADE.has(current);
          if (!ours || wy > virginH + VOXEL_M && !GROUND_MADE.has(current)) continue;
          write(vx, vy, vz, VOXEL_MAT.AIR, batch);
          counts.removed++;
        } else if (!isSolidVoxel(current)) {
          const virgin = virginVoxel(vx, vy, vz);
          write(vx, vy, vz, wy <= virginH && isSolidVoxel(virgin) ? virgin : fill, batch);
          counts.placed++;
        }
      }
    }
    if (cell?.[4] && Math.abs(cell[0] - cell[3]) <= MOVED_M) {
      const mark = cell[4] === PAVED ? VOXEL_MAT.PAVED : cell[4] === GRADED ? VOXEL_MAT.GRADED : 0;
      if (mark) {
        const vy = Math.floor((newH - 1e-4) / VOXEL_M);
        if (getVoxel(vx, vy, vz) !== mark) {
          if (!isSolidVoxel(getVoxel(vx, vy, vz))) counts.placed++;
          write(vx, vy, vz, mark, batch);
        }
      }
    }
  }

  function syncArea(x0, z0, x1, z1, ground, batch, counts) {
    for (let vz = Math.floor(z0 / VOXEL_M); vz <= Math.floor(z1 / VOXEL_M); vz++)
      for (let vx = Math.floor(x0 / VOXEL_M); vx <= Math.floor(x1 / VOXEL_M); vx++) syncColumn(vx, vz, ground, batch, counts);
  }

  function syncBounds(x0, z0, x1, z1, groundRef) {
    const batch = newBatch(), counts = { removed: 0, placed: 0 };
    syncArea(x0, z0, x1, z1, groundRef, batch, counts);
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

  // Without the ground to read, a bite is drawn from its own numbers.
  function approximateBite(bite, batch, counts) {
    const x2 = bite.x2 ?? bite.x, z2 = bite.z2 ?? bite.z;
    if (bite.kind === 'dump') {
      const soil = Array.isArray(bite.soil) ? bite.soil : [0, Number(bite.soil ?? bite.volume ?? 0)];
      const volume = soil[0] + soil[1];
      if (!(volume > 0)) return;
      const r = Math.max(VOXEL_M, Math.cbrt(3 * volume / (Math.PI * TAN_REPOSE)));
      const id = soil[0] > soil[1] ? VOXEL_MAT.DUST : VOXEL_MAT.LOOSE;
      for (let vz = vlo(bite.z - r); vz <= vhi(bite.z + r); vz++)
        for (let vx = vlo(bite.x - r); vx <= vhi(bite.x + r); vx++) {
          const d = Math.hypot(centre(vx) - bite.x, centre(vz) - bite.z);
          if (d > r) continue;
          const base = columnSurfaceY(centre(vx), centre(vz)), top = base + (r - d) * TAN_REPOSE;
          for (let vy = vlo(base); vy <= vhi(top); vy++) {
            if (isSolidVoxel(getVoxel(vx, vy, vz))) continue;
            write(vx, vy, vz, id, batch);
            counts.placed++;
          }
        }
      return;
    }
    const r = Math.max(bite.radius ?? 1, VOXEL_M * 0.75);
    for (let vz = vlo(Math.min(bite.z, z2) - r); vz <= vhi(Math.max(bite.z, z2) + r); vz++)
      for (let vx = vlo(Math.min(bite.x, x2) - r); vx <= vhi(Math.max(bite.x, x2) + r); vx++) {
        const d = segDist(centre(vx), centre(vz), bite.x, bite.z, x2, z2);
        if (d >= r) continue;
        const surface = columnSurfaceY(centre(vx), centre(vz));
        if (bite.kind === 'dig') {
          const floor = Math.max(surface - (bite.depth ?? 0) * (1 - (d / r) ** 2), bite.height_m ?? -Infinity);
          for (let vy = vlo(floor); vy <= vhi(surface); vy++) {
            if (!isSolidVoxel(getVoxel(vx, vy, vz))) continue;
            write(vx, vy, vz, VOXEL_MAT.AIR, batch);
            counts.removed++;
          }
        } else if (bite.kind === 'grade' || bite.kind === 'pave') {
          const vy = Math.floor((surface - 1e-4) / VOXEL_M);
          const mark = bite.kind === 'pave' ? VOXEL_MAT.PAVED : VOXEL_MAT.GRADED;
          if (getVoxel(vx, vy, vz) === mark) continue;
          if (!isSolidVoxel(getVoxel(vx, vy, vz))) counts.placed++;
          write(vx, vy, vz, mark, batch);
        }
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
    const batch = newBatch(), counts = { removed: 0, placed: 0 };
    for (const tile of tiles ?? []) {
      // Nodes on a tile's far edge belong to the next tile but shape this one's columns.
      const x0 = tile.tx * CHUNK_WORLD_M - VOXEL_M, z0 = tile.tz * CHUNK_WORLD_M - VOXEL_M;
      syncArea(x0, z0, x0 + CHUNK_WORLD_M + 2 * VOXEL_M, z0 + CHUNK_WORLD_M + 2 * VOXEL_M, groundRef, batch, counts);
    }
    emit(batch);
    return { touchedChunks: [...batch.touched], bounds: batchBounds(batch), removedCount: counts.removed, placedCount: counts.placed };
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

  /** Top of the highest solid voxel at (x, z), or the virgin height where nothing has been changed. */
  function columnSurfaceY(x, z) {
    const vx = Math.floor(x / VOXEL_M), vz = Math.floor(z / VOXEL_M);
    const set = columns.get(columnKey(Math.floor(vx / CHUNK_SIZE), Math.floor(vz / CHUNK_SIZE)));
    if (!set) return virginHeightAt(x, z);
    const h = virginColumn(vx, vz).h;
    const top = Math.max((Math.max(...set) + 1) * CHUNK_SIZE - 1, Math.floor(h / VOXEL_M) + 1);
    const bottom = Math.min(Math.min(...set) * CHUNK_SIZE, Math.floor(h / VOXEL_M)) - 1;
    for (let vy = top; vy >= bottom; vy--) {
      if (!isSolidVoxel(getVoxel(vx, vy, vz))) continue;
      return getOverride(vx, vy, vz) === 0 ? Math.min((vy + 1) * VOXEL_M, virginHeightAt(x, z)) : (vy + 1) * VOXEL_M;
    }
    return bottom * VOXEL_M;
  }

  function exportChunk(cx, cy, cz) {
    const chunk = getChunk(cx, cy, cz);
    if (!chunk) return null;
    return { cx, cy, cz, rev: chunk.rev, b64: rleToBase64(encodeChunkRLE(chunk.data)) };
  }

  function loadChunkInto(payload, batch) {
    const { cx, cy, cz } = payload;
    const key = chunkKey(cx, cy, cz);
    let data = null;
    if (payload.data) data = Uint8Array.from(payload.data);
    else if (payload.rle) data = decodeChunkRLE(payload.rle instanceof Uint8Array ? payload.rle : Uint8Array.from(payload.rle));
    else if (payload.b64) data = decodeChunkRLE(base64ToRle(payload.b64));
    if (data && data.length !== CHUNK_VOLUME) throw new Error(`loadChunk: chunk ${key} holds ${data.length} bytes`);
    let editCount = 0;
    if (data) for (let i = 0; i < CHUNK_VOLUME; i++) if (data[i]) editCount++;
    const old = chunks.get(key);
    if (old) dropChunk(old);
    if (editCount) {
      const rev = Number.isFinite(payload.rev) ? payload.rev : ++revision;
      if (rev > revision) revision = rev;
      const chunk = { cx, cy, cz, key, rev, data, editCount };
      chunks.set(key, chunk);
      indexChunk(chunk);
    }
    if (old || editCount) {
      batch.touched.add(key);
      const lo = [cx * CHUNK_SIZE, cy * CHUNK_SIZE, cz * CHUNK_SIZE];
      for (let k = 0; k < 3; k++) {
        batch.lo[k] = Math.min(batch.lo[k], lo[k]);
        batch.hi[k] = Math.max(batch.hi[k], lo[k] + CHUNK_SIZE - 1);
      }
    }
    return editCount ? chunks.get(key) : null;
  }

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
    for (const chunk of chunks.values()) {
      batch.touched.add(chunk.key);
      const lo = [chunk.cx * CHUNK_SIZE, chunk.cy * CHUNK_SIZE, chunk.cz * CHUNK_SIZE];
      for (let k = 0; k < 3; k++) {
        batch.lo[k] = Math.min(batch.lo[k], lo[k]);
        batch.hi[k] = Math.max(batch.hi[k], lo[k] + CHUNK_SIZE - 1);
      }
    }
    chunks.clear();
    columns.clear();
    emit(batch);
  }

  function stats() {
    let editedVoxels = 0;
    for (const chunk of chunks.values()) editedVoxels += chunk.editCount;
    return { chunks: chunks.size, columns: columns.size, editedVoxels, bytes: chunks.size * CHUNK_VOLUME, cachedColumns: columnCache.size, revision };
  }

  return {
    virginHeightAt, virginVoxel, getOverride, getVoxel, setVoxel, digVoxel, placeVoxel,
    digRegion, placeRegion, applyBite, syncBounds, syncFromGroundTiles,
    getChunk, chunkEntries: () => [...chunks.values()], chunksInBox, exportChunk, loadChunk, loadChunks,
    hasEditsInColumn, activeColumns, columnSurfaceY, onChange, clear, stats,
  };
}

/** Fast conservative upper bound on the number of voxels a shape spec will visit. */
export function estimateShapeVoxels(spec) {
  if (!spec || typeof spec !== 'object') return Infinity;
  const count = (lo, hi) => Math.max(0, Math.floor(hi / VOXEL_M - 0.5) - Math.ceil(lo / VOXEL_M - 0.5) + 1);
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
