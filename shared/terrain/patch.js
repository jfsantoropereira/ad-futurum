// The ground a physics bubble collides with, cut out round a point: heights on
// the 0.25 m lattice, the stones as solid bodies, and smooth meshes where the
// ground has been dug or built in 3D. Depends only on a site's terrain
// interface ({ heightAt, virginHeightAt?, stones?, voxels? }, docs/V35_CONTRACT.md
// 1.1), so the proving ground and the live sites cut their patches the same way.
// All coordinates are ADF site metres, Y up.
import { CHUNK_WORLD_M, voxelIdToMaterialName } from '../voxels.js';
import { meshSdfChunk } from './sdf-mesher.js';
import { TIERS, stoneCentreY, stoneRadius } from './stones.js';

/** The largest heightfield a patch sends (a 64 m proving patch at 0.25 m). */
export const MAX_PATCH_GRID = 257;
// How far a stone's body can reach out of its tile, by size (stones.js: up to 1.1, 2.4, 9 m).
const TIER_REACH = [1.5, 3, 11];
// A stone drawn on ground that has since moved this far is gone (client rocks.js moved()).
const ROCK_MOVED_M = 0.04;
// A mesh closer than this to a chunk's edge in Y may still belong to the chunk next to it.
const SPAN_PAD_M = 0.5;

const mm = (v) => Math.round(v * 1000) / 1000;
const tenth = (v) => Math.round(v * 10000) / 10000;

/**
 * The half extents of a stone as client rocks.js draws it, about stoneCentreY. A stone or
 * boulder is an icosphere squashed to `squash` in Y with a flat bottom, narrower in Z; a slab
 * is a 2 x 1.2 x 1.5 box. So the collider is the shape that is seen, not the raw scale.
 */
function rockRadii(r) {
  if (r.kind === 2) return [r.sx, 0.6 * r.sy, 0.75 * r.sz];
  const squash = r.kind === 0 ? 0.72 : 0.8;
  // stoneCentreY sits 0.1 sy above the mesh origin; the drawn top is `squash` sy above it.
  return [r.sx, (squash - 0.1) * r.sy, 0.87 * r.sz];
}

/**
 * Cut the physics patch round (cx, cz).
 *
 * heightAt(x, z): the current surface (edits included). virginHeightAt(x, z), optional: the
 * ground the site was born with, so stones dug away or buried are left out as the client
 * does. stones: { scatter(T, tx, tz) } (shared/terrain/stones.js), optional. voxels: a
 * shared/voxels.js world, optional.
 *
 * The centre is put on the step's lattice so every height is a lattice node; `origin` is that
 * centre. Returns { site, origin, half_extent_m, grid, step_m, heights, rocks, sdf_meshes,
 * sdf_masked_columns, voxel_boxes: [], edited_chunks } (see docs/V35_CONTRACT.md 1.5).
 */
export function extractPhysicsTerrainPatch({
  siteId = null, heightAt, virginHeightAt = null, stones = null, voxels = null, cx, cz,
  halfExtentM = 16, stepM = 0.25, minRockRadiusM = 0.10, maxRocks = 256, maxSdfChunks = 32,
} = {}) {
  if (!Number.isFinite(cx) || !Number.isFinite(cz)) throw new TypeError('extractPhysicsTerrainPatch: cx and cz must be finite metres');
  const surfaceOf = typeof voxels?.columnSurfaceY === 'function' ? voxels.columnSurfaceY : null;
  const groundAt = typeof heightAt === 'function' ? heightAt
    : typeof voxels?.virginHeightAt === 'function' ? voxels.virginHeightAt : null;
  if (!groundAt) throw new TypeError('extractPhysicsTerrainPatch: heightAt(x, z) is required');
  const surface = (x, z) => {
    const h = surfaceOf ? surfaceOf(x, z) : groundAt(x, z);
    return Number.isFinite(h) ? h : groundAt(x, z);
  };

  let step = Number.isFinite(stepM) && stepM > 0 ? stepM : 0.25;
  const wantHalf = Number.isFinite(halfExtentM) && halfExtentM > 0 ? halfExtentM : 16;
  let n = Math.max(1, Math.round(wantHalf / step));
  // Wider than the largest grid: coarser steps, each twice the last, so nodes stay on the lattice.
  while (2 * n + 1 > MAX_PATCH_GRID) { step *= 2; n = Math.max(1, Math.round(wantHalf / step)); }
  const grid = 2 * n + 1, half = n * step;
  const ox = Math.round(cx / step) * step, oz = Math.round(cz / step) * step;
  const x0 = ox - half, z0 = oz - half, x1 = ox + half, z1 = oz + half;

  const heights = new Array(grid * grid);
  for (let j = 0; j < grid; j++) {
    const z = z0 + j * step;
    for (let i = 0; i < grid; i++) {
      const h = surface(x0 + i * step, z);
      heights[j * grid + i] = Number.isFinite(h) ? mm(h) : 0;
    }
  }

  const rocks = collectRocks({ stones, surface, virginHeightAt, ox, oz, x0, z0, x1, z1, minRockRadiusM, maxRocks });

  // The 4 m chunks that differ from the virgin ground, and the columns they stand in.
  const chunkM = CHUNK_WORLD_M;
  const edited = typeof voxels?.chunksInBox === 'function' ? voxels.chunksInBox(x0, z0, x1, z1).filter(Boolean) : [];
  const edited_chunks = edited.map((c) => ({
    cx: c.cx, cy: c.cy, cz: c.cz, rev: c.rev ?? 0,
    min: [c.cx * chunkM, c.cy * chunkM, c.cz * chunkM], max: [(c.cx + 1) * chunkM, (c.cy + 1) * chunkM, (c.cz + 1) * chunkM],
  }));
  const { sdf_meshes, sdf_masked_columns } = edited.length
    ? meshColumns({ voxels, edited, groundAt: typeof voxels.virginHeightAt === 'function' ? voxels.virginHeightAt : groundAt, surface, ox, oz, maxSdfChunks })
    : { sdf_meshes: [], sdf_masked_columns: [] };

  return {
    site: siteId, origin: [ox, oz], half_extent_m: half, grid, step_m: step, heights,
    rocks, sdf_meshes, sdf_masked_columns, voxel_boxes: [], edited_chunks,
  };
}

// Every stone of every size whose body reaches over the patch, as a solid body: nearest first.
function collectRocks({ stones, surface, virginHeightAt, ox, oz, x0, z0, x1, z1, minRockRadiusM, maxRocks }) {
  if (typeof stones?.scatter !== 'function' || !(maxRocks > 0)) return [];
  const minR = Number.isFinite(minRockRadiusM) ? minRockRadiusM : 0.10;
  const found = [];
  for (let T = 0; T < TIERS.length; T++) {
    const S = TIERS[T].size, reach = TIER_REACH[T] ?? 11;
    for (let tz = Math.floor((z0 - reach) / S); tz <= Math.floor((z1 + reach) / S); tz++) {
      for (let tx = Math.floor((x0 - reach) / S); tx <= Math.floor((x1 + reach) / S); tx++) {
        for (const r of stones.scatter(T, tx, tz)) {
          if (!(stoneRadius(r) >= minR)) continue;
          const radii = rockRadii(r), wide = Math.max(radii[0], radii[2]);
          if (r.x + wide <= x0 || r.x - wide >= x1 || r.z + wide <= z0 || r.z - wide >= z1) continue;
          found.push({ T, r, radii, d: Math.hypot(r.x - ox, r.z - oz) });
        }
      }
    }
  }
  found.sort((a, b) => a.d - b.d || a.T - b.T || a.r.x - b.r.x || a.r.z - b.r.z || a.r.id - b.r.id);
  const out = [];
  for (const { T, r, radii } of found) {
    if (out.length >= maxRocks) break;
    // Stones a scoop took away or a pile buried are gone, as the client hides them
    // (the big ones are only ever cleared by regrading, which scatters again).
    if (T < 2 && typeof virginHeightAt === 'function' && Math.abs(surface(r.x, r.z) - virginHeightAt(r.x, r.z)) > ROCK_MOVED_M) continue;
    out.push({
      pos: [mm(r.x), mm(stoneCentreY(r)), mm(r.z)], radii: radii.map(mm),
      rot_rad: tenth(r.rot), tilt_rad: tenth(r.tilt),
      // The orientation exactly as rocks.js draws it: THREE.Euler(tilt, rot, tilt / 2), order XYZ.
      euler_xyz: [tenth(r.tilt), tenth(r.rot), tenth(r.tilt * 0.5)],
      kind: r.kind, material: r.col >= 4 ? 'ice' : 'rock',
    });
  }
  return out;
}

// Smooth meshes for the edited columns, nearest column first. A column is either meshed whole
// (every chunk its surface passes through, edited or virgin) or left to the heightfield, so a
// masked column never has a hole where the cap ran out.
function meshColumns({ voxels, edited, groundAt, surface, ox, oz, maxSdfChunks }) {
  const chunkM = CHUNK_WORLD_M, cap = Number.isSafeInteger(maxSdfChunks) && maxSdfChunks > 0 ? maxSdfChunks : 0;
  const columns = new Map();
  for (const c of edited) {
    const key = `${c.cx},${c.cz}`;
    let col = columns.get(key);
    if (!col) columns.set(key, col = { cx: c.cx, cz: c.cz, minCy: c.cy, maxCy: c.cy });
    col.minCy = Math.min(col.minCy, c.cy);
    col.maxCy = Math.max(col.maxCy, c.cy);
  }
  const list = [...columns.values()].map((col) => ({
    ...col, d: Math.hypot((col.cx + 0.5) * chunkM - ox, (col.cz + 0.5) * chunkM - oz),
  })).sort((a, b) => a.d - b.d || a.cx - b.cx || a.cz - b.cz);
  // Skirts drop from a column's edge into the heightfield next door, so they depend on which
  // columns are kept. First pass: mesh each column with skirts against every candidate and keep
  // columns nearest first while they fit. Second pass: re-mesh the kept columns whose skirts
  // change now that some candidates are left to the heightfield.
  const skirtsFor = (col, set) => ({
    negX: !set.has(`${col.cx - 1},${col.cz}`), posX: !set.has(`${col.cx + 1},${col.cz}`),
    negZ: !set.has(`${col.cx},${col.cz - 1}`), posZ: !set.has(`${col.cx},${col.cz + 1}`),
  });
  const sameSkirts = (a, b) => a.negX === b.negX && a.posX === b.posX && a.negZ === b.negZ && a.posZ === b.posZ;
  const meshSpan = (col, cys, skirts) => {
    const out = [];
    for (const cy of cys) {
      const mesh = meshSdfChunk(voxels, col.cx, cy, col.cz, { skirts });
      if (mesh && !mesh.empty && mesh.indexCount > 0) out.push({ cy, mesh });
    }
    return out;
  };
  const candidates = new Set(list.map((c) => `${c.cx},${c.cz}`));
  const kept = [];
  let count = 0;
  for (const col of list) {
    if (count >= cap) break;
    // The span the surface can take in this column: the edited chunks (and the one under the
    // lowest, as the client meshes it, so a floor on a chunk boundary is never missing), and
    // wherever the virgin or current ground lies over the column's 4 m square.
    let lo = Infinity, hi = -Infinity;
    const steps = 4;
    for (let j = 0; j <= steps; j++) for (let i = 0; i <= steps; i++) {
      const x = col.cx * chunkM + (i / steps) * chunkM, z = col.cz * chunkM + (j / steps) * chunkM;
      for (const h of [groundAt(x, z), surface(x, z)]) if (Number.isFinite(h)) { lo = Math.min(lo, h); hi = Math.max(hi, h); }
    }
    const cy0 = Math.min(col.minCy - 1, Number.isFinite(lo) ? Math.floor((lo - SPAN_PAD_M) / chunkM) : col.minCy - 1);
    const cy1 = Math.max(col.maxCy, Number.isFinite(hi) ? Math.floor((hi + SPAN_PAD_M) / chunkM) : col.maxCy);
    const skirts = skirtsFor(col, candidates);
    const meshes = meshSpan(col, Array.from({ length: cy1 - cy0 + 1 }, (_, k) => cy0 + k), skirts);
    if (!meshes.length || count + meshes.length > cap) continue;
    kept.push({ col, skirts, meshes });
    count += meshes.length;
  }
  const keptSet = new Set(kept.map(({ col }) => `${col.cx},${col.cz}`));
  const sdf_meshes = [], sdf_masked_columns = [];
  for (const { col, skirts, meshes } of kept) {
    const final = skirtsFor(col, keptSet);
    // More skirts never empty a mesh, so the count still fits the cap.
    const out = sameSkirts(final, skirts) ? meshes : meshSpan(col, meshes.map((m) => m.cy), final);
    for (const { cy, mesh } of out) sdf_meshes.push(toPhysicsMesh(col.cx, cy, col.cz, mesh));
    sdf_masked_columns.push([col.cx, col.cz]);
  }
  return { sdf_meshes, sdf_masked_columns };
}

function toPhysicsMesh(cx, cy, cz, mesh) {
  const vertexCount = mesh.vertexCount ?? Math.floor(mesh.positions.length / 3);
  const vertices = new Array(vertexCount * 3);
  for (let i = 0; i < vertexCount * 3; i++) vertices[i] = tenth(mesh.positions[i]);
  const indexCount = mesh.indexCount ?? mesh.indices.length;
  const faces = Array.from(mesh.indices.subarray ? mesh.indices.subarray(0, indexCount) : mesh.indices.slice(0, indexCount));
  // The material most of the surface is made of: friction for the whole mesh.
  let hint = 'regolith';
  if (mesh.materials?.length) {
    const counts = new Map();
    let best = 0, bestId = -1;
    for (const id of mesh.materials) {
      const k = (counts.get(id) ?? 0) + 1;
      counts.set(id, k);
      if (id >= 2 && (k > best || k === best && id < bestId)) { best = k; bestId = id; }
    }
    if (bestId >= 2) hint = voxelIdToMaterialName(bestId);
  }
  const origin = Array.isArray(mesh.origin) || ArrayBuffer.isView(mesh.origin)
    ? [mesh.origin[0], mesh.origin[1], mesh.origin[2]] : [cx * CHUNK_WORLD_M, cy * CHUNK_WORLD_M, cz * CHUNK_WORLD_M];
  return { key: `${cx},${cy},${cz}`, origin, vertices, faces, material_hint: hint };
}
