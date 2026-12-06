// Tiered collision decomposition for `adf/1` links:
//   Tier 1: Analytical primitives (`box`, `cylinder`, `capsule`, `sphere`)
//   Tier 2: Constructive B-Rep sub-solid convex hulls (preserves open cavities at 1.0x volume)
//   Tier 3: `hullyeah-3d` Rust/WASM CoACD for complex non-convex B-Rep meshes
// Enforces `ADF1_LIMITS.max_hull_count` (<= 12) and `ADF1_LIMITS.max_hull_verts` (<= 32).

import { getHullyeah } from 'hullyeah-3d';
import { ADF1_LIMITS, eulerDegToQuatWxyz } from '../v3/contract.js';
import { eulerToMatrix } from '../design.js';
import { buildCadShape, collectConstructiveSubsolids, disposeCadObject, tessellateShape } from './kernel.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function mulQuatWxyz(a, b) {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

function applyMat3(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

/**
 * Unwrap nested `transform` ops and extract an analytical primitive descriptor if possible.
 */
function unwrapAnalyticalPrimitive(cad) {
  let pos = [0, 0, 0];
  let rotMat = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let quat = [1, 0, 0, 0];
  let cur = cad;

  const compose = (nodePos, nodeRot) => {
    const p = nodePos ?? [0, 0, 0];
    const rp = applyMat3(rotMat, p);
    pos = [pos[0] + rp[0], pos[1] + rp[1], pos[2] + rp[2]];
    if (nodeRot && (nodeRot[0] || nodeRot[1] || nodeRot[2])) {
      const m = eulerToMatrix(nodeRot);
      // rotMat = rotMat * m
      rotMat = [
        rotMat[0] * m[0] + rotMat[1] * m[3] + rotMat[2] * m[6],
        rotMat[0] * m[1] + rotMat[1] * m[4] + rotMat[2] * m[7],
        rotMat[0] * m[2] + rotMat[1] * m[5] + rotMat[2] * m[8],
        rotMat[3] * m[0] + rotMat[4] * m[3] + rotMat[5] * m[6],
        rotMat[3] * m[1] + rotMat[4] * m[4] + rotMat[5] * m[7],
        rotMat[3] * m[2] + rotMat[4] * m[5] + rotMat[5] * m[8],
        rotMat[6] * m[0] + rotMat[7] * m[3] + rotMat[8] * m[6],
        rotMat[6] * m[1] + rotMat[7] * m[4] + rotMat[8] * m[7],
        rotMat[6] * m[2] + rotMat[7] * m[5] + rotMat[8] * m[8],
      ];
      quat = mulQuatWxyz(quat, eulerDegToQuatWxyz(nodeRot));
    }
  };

  while (cur && cur.op === 'transform') {
    compose(cur.pos, cur.rot);
    cur = cur.target;
  }
  if (!cur) return null;
  compose(cur.pos, cur.rot);

  if (cur.op === 'box') {
    return { kind: 'box', pos, quat, size: [...cur.size] };
  }
  if (cur.op === 'sphere') {
    return { kind: 'sphere', pos, quat, radius: cur.radius };
  }
  if (cur.op === 'cylinder' && (cur.radius_top === undefined || Math.abs(cur.radius_top - cur.radius) < 1e-6)) {
    return { kind: 'cylinder', pos, quat, radius: cur.radius, height: cur.height };
  }
  if (cur.op === 'capsule') {
    return { kind: 'capsule', pos, quat, radius: cur.radius, height: Math.max(cur.height, 2 * cur.radius) };
  }
  return null;
}

function isLikelyNonConvexCad(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.op === 'boolean' && node.mode === 'cut') return true;
  if (node.op === 'shell' && Array.isArray(node.open_faces) && node.open_faces.length > 0) return true;
  if (node.op === 'boolean') {
    const bs = Array.isArray(node.b) ? node.b : [node.b];
    return isLikelyNonConvexCad(node.a) || bs.some(isLikelyNonConvexCad);
  }
  if (node.target) return isLikelyNonConvexCad(node.target);
  return false;
}

/**
 * Serialize one or more `{ vertices, triangles }` meshes to Wavefront OBJ text.
 */
function meshesToObj(meshes) {
  const lines = ['# adf1 collision input'];
  let vOffset = 1;
  for (const m of meshes) {
    const v = m.vertices;
    const t = m.triangles;
    for (let i = 0; i < v.length; i += 3) {
      lines.push(`v ${v[i]} ${v[i + 1]} ${v[i + 2]}`);
    }
    for (let i = 0; i < t.length; i += 3) {
      lines.push(`f ${t[i] + vOffset} ${t[i + 1] + vOffset} ${t[i + 2] + vOffset}`);
    }
    vOffset += v.length / 3;
  }
  return lines.join('\n') + '\n';
}

/**
 * Parse `UCX_*` convex hull meshes from `hullyeah-3d`'s USDA export.
 */
function parseHullyeahUsdaHulls(usdaText) {
  const hulls = [];
  const blockRe = /def Mesh "(UCX_[^"]+)"[\s\S]*?\{([\s\S]*?)\n\s*\}/g;
  let match;
  while ((match = blockRe.exec(usdaText)) !== null) {
    const body = match[2];
    const ptsMatch = /point3f\[\]\s+points\s*=\s*\[([\s\S]*?)\]/.exec(body);
    const idxMatch = /int\[\]\s+faceVertexIndices\s*=\s*\[([\s\S]*?)\]/.exec(body);
    if (!ptsMatch) continue;
    const vertices = [];
    const tupRe = /\(\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\)/g;
    let tm;
    while ((tm = tupRe.exec(ptsMatch[1])) !== null) {
      vertices.push([Number(tm[1]), Number(tm[2]), Number(tm[3])]);
    }
    const faces = [];
    if (idxMatch) {
      const nums = idxMatch[1].split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
      for (let i = 0; i + 2 < nums.length; i += 3) {
        faces.push([nums[i], nums[i + 1], nums[i + 2]]);
      }
    }
    if (vertices.length >= 4) {
      hulls.push({ kind: 'convex_hull', vertices, faces });
    }
  }
  return hulls;
}

/**
 * Fallback deterministic vertex-capped bounding hull (AABB 8-corner convex hull)
 * in case a degenerate mesh cannot be decomposed by CoACD.
 */
function aabbHullFromMeshes(meshes) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const m of meshes) {
    const v = m.vertices;
    for (let i = 0; i < v.length; i += 3) {
      if (v[i] < x0) x0 = v[i];
      if (v[i] > x1) x1 = v[i];
      if (v[i + 1] < y0) y0 = v[i + 1];
      if (v[i + 1] > y1) y1 = v[i + 1];
      if (v[i + 2] < z0) z0 = v[i + 2];
      if (v[i + 2] > z1) z1 = v[i + 2];
    }
  }
  if (!Number.isFinite(x0)) {
    x0 = y0 = z0 = -0.05;
    x1 = y1 = z1 = 0.05;
  }
  const vertices = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const faces = [
    [0, 3, 2], [0, 2, 1],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6],
    [3, 0, 4], [3, 4, 7],
  ];
  return { kind: 'convex_hull', vertices, faces };
}

/**
 * Enforce `<= maxVerts` on a convex hull by retaining maximally spread extreme points
 * if a hull ever exceeds the cap.
 */
function capHullVerts(hull, maxVerts) {
  if (hull.vertices.length <= maxVerts) return hull;
  const pts = hull.vertices;
  const chosen = [];
  const used = new Set();
  // Seed with 6 axis extrema
  const pickExtremum = (fn) => {
    let best = -1, bestVal = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      if (used.has(i)) continue;
      const val = fn(pts[i]);
      if (val > bestVal) { bestVal = val; best = i; }
    }
    if (best >= 0) { used.add(best); chosen.push(pts[best]); }
  };
  pickExtremum((p) => p[0]); pickExtremum((p) => -p[0]);
  pickExtremum((p) => p[1]); pickExtremum((p) => -p[1]);
  pickExtremum((p) => p[2]); pickExtremum((p) => -p[2]);
  // Farthest-point sampling for the remaining slots
  while (chosen.length < maxVerts && used.size < pts.length) {
    let best = -1, bestDist = -1;
    for (let i = 0; i < pts.length; i++) {
      if (used.has(i)) continue;
      let minD = Infinity;
      for (const c of chosen) {
        const dx = pts[i][0] - c[0], dy = pts[i][1] - c[1], dz = pts[i][2] - c[2];
        const d = dx * dx + dy * dy + dz * dz;
        if (d < minD) minD = d;
      }
      if (minD > bestDist) { bestDist = minD; best = i; }
    }
    if (best < 0) break;
    used.add(best);
    chosen.push(pts[best]);
  }
  return { kind: 'convex_hull', vertices: chosen, faces: [] };
}

/**
 * Run `hullyeah-3d` WASM CoACD decomposition on one or more meshes.
 */
export async function decomposeMeshesWithHullyeah(meshes, { maxHulls = ADF1_LIMITS.max_hull_count, maxVerts = ADF1_LIMITS.max_hull_verts } = {}) {
  const cappedHulls = Math.max(1, Math.min(ADF1_LIMITS.max_hull_count, maxHulls));
  const cappedVerts = Math.max(4, Math.min(ADF1_LIMITS.max_hull_verts, maxVerts));
  const objText = meshesToObj(meshes);
  const engine = await getHullyeah();
  const session = engine.createSession();
  try {
    const loadRes = session.loadMesh('part', 'obj', encoder.encode(objText));
    if (!loadRes.ok) return [aabbHullFromMeshes(meshes)];
    const evalRes = session.eval(`part = part | decompose(max_hulls=${cappedHulls}, max_verts=${cappedVerts})`);
    if (!evalRes.ok) return [aabbHullFromMeshes(meshes)];
    const usdaBytes = session.exportBytes('usda', { includeHulls: true });
    const hulls = parseHullyeahUsdaHulls(decoder.decode(usdaBytes));
    if (hulls.length === 0) return [aabbHullFromMeshes(meshes)];
    return hulls.slice(0, cappedHulls).map((h) => capHullVerts(h, cappedVerts));
  } finally {
    session.free();
  }
}

/**
 * Tiered collision decomposition for an `adf/1` link.
 * @param {object} oc - OCCT WASM module
 * @param {object} link - Resolved `adf/1` link object
 * @param {Array<{solid: object, mesh: {vertices: Float32Array, triangles: Uint32Array}, bbox: {min: number[], max: number[]}}>} builtSolids
 * @returns {Promise<Array<object>>}
 */
export async function buildLinkColliders(oc, link, builtSolids) {
  const cfg = link.collision ?? {};
  const mode = cfg.mode ?? 'auto';
  const maxHulls = Math.min(ADF1_LIMITS.max_hull_count, cfg.max_hulls ?? ADF1_LIMITS.max_hull_count);
  const maxVerts = Math.min(ADF1_LIMITS.max_hull_verts, cfg.max_verts ?? ADF1_LIMITS.max_hull_verts);

  // Tier 1: Analytical primitive(s)
  if (mode === 'primitive' || (mode === 'auto' && builtSolids.length === 1)) {
    const prims = [];
    let allAnalytical = true;
    for (const item of builtSolids) {
      const p = unwrapAnalyticalPrimitive(item.solid.cad);
      if (p) prims.push(p);
      else {
        allAnalytical = false;
        if (mode === 'primitive') {
          const { min, max } = item.bbox;
          prims.push({
            kind: 'box',
            pos: [0.5 * (min[0] + max[0]), 0.5 * (min[1] + max[1]), 0.5 * (min[2] + max[2])],
            quat: [1, 0, 0, 0],
            size: [
              Math.max(1e-3, max[0] - min[0]),
              Math.max(1e-3, max[1] - min[1]),
              Math.max(1e-3, max[2] - min[2]),
            ],
          });
        }
      }
    }
    if (mode === 'primitive' || allAnalytical) {
      return prims.slice(0, maxHulls);
    }
  }

  // Single convex hull mode
  if (mode === 'convex_hull') {
    const allMeshes = builtSolids.map((s) => s.mesh);
    return decomposeMeshesWithHullyeah(allMeshes, { maxHulls: 1, maxVerts });
  }

  // Tier 2: Constructive B-Rep sub-solid convex hulls
  const hasNonConvexSolid = builtSolids.some((s) => isLikelyNonConvexCad(s.solid.cad));
  if (mode === 'subsolids' || (mode === 'auto' && !hasNonConvexSolid)) {
    const colliders = [];
    for (const item of builtSolids) {
      if (colliders.length >= maxHulls) break;
      const prim = unwrapAnalyticalPrimitive(item.solid.cad);
      if (prim && mode === 'auto') {
        colliders.push(prim);
        continue;
      }
      const subNodes = collectConstructiveSubsolids(item.solid.cad);
      if (subNodes.length > 1 && colliders.length + subNodes.length <= maxHulls) {
        for (const subNode of subNodes) {
          if (colliders.length >= maxHulls) break;
          const subShape = buildCadShape(oc, subNode);
          try {
            const subMesh = tessellateShape(subShape, { tolerance: 0.03, angularTolerance: 0.45 });
            const [hull] = await decomposeMeshesWithHullyeah([subMesh], { maxHulls: 1, maxVerts });
            if (hull) colliders.push(hull);
          } finally {
            disposeCadObject(subShape);
          }
        }
      } else if (isLikelyNonConvexCad(item.solid.cad) && mode === 'subsolids') {
        const remaining = Math.max(1, maxHulls - colliders.length);
        const hulls = await decomposeMeshesWithHullyeah([item.mesh], { maxHulls: Math.min(4, remaining), maxVerts });
        colliders.push(...hulls);
      } else {
        const [hull] = await decomposeMeshesWithHullyeah([item.mesh], { maxHulls: 1, maxVerts });
        if (hull) colliders.push(hull);
      }
    }
    if (colliders.length > 0) return colliders.slice(0, maxHulls);
  }

  // Tier 3: `hullyeah-3d` Rust/WASM CoACD
  const allMeshes = builtSolids.map((s) => s.mesh);
  return decomposeMeshesWithHullyeah(allMeshes, { maxHulls, maxVerts });
}
