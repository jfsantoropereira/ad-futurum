// Pure-JS binary glTF 2.0 (`.glb`) exporter for tessellated `adf/1` link meshes.
// Emits spec-compliant glTF 2.0 (Y-up, metres) with per-link scene nodes,
// PBR material colors, smooth/flat vertex normals, and 4-byte aligned BIN/JSON chunks.

import { MATERIALS } from '../materials.js';
import { computeForwardKinematics } from '../cad/kinematics.js';

const encoder = new TextEncoder();

function hexToLinearRgba(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return [0.55, 0.58, 0.62, 1];
  const n = parseInt(m[1], 16);
  const srgb = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return [toLinear(srgb[0]), toLinear(srgb[1]), toLinear(srgb[2]), 1];
}

function computeNormalsIfNeeded(vertices, normals, triangles) {
  if (normals && normals.length === vertices.length) {
    let valid = false;
    for (let i = 0; i < normals.length; i += 3) {
      if (normals[i] !== 0 || normals[i + 1] !== 0 || normals[i + 2] !== 0) {
        valid = true;
        break;
      }
    }
    if (valid) return normals instanceof Float32Array ? normals : new Float32Array(normals);
  }
  const out = new Float32Array(vertices.length);
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    const a = triangles[i] * 3, b = triangles[i + 1] * 3, c = triangles[i + 2] * 3;
    const ux = vertices[b] - vertices[a], uy = vertices[b + 1] - vertices[a + 1], uz = vertices[b + 2] - vertices[a + 2];
    const vx = vertices[c] - vertices[a], vy = vertices[c + 1] - vertices[a + 1], vz = vertices[c + 2] - vertices[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    out[a] += nx; out[a + 1] += ny; out[a + 2] += nz;
    out[b] += nx; out[b + 1] += ny; out[b + 2] += nz;
    out[c] += nx; out[c + 1] += ny; out[c + 2] += nz;
  }
  for (let i = 0; i < out.length; i += 3) {
    const len = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= len; out[i + 1] /= len; out[i + 2] /= len;
  }
  return out;
}

function pad4(n) {
  return (n + 3) & ~3;
}

function fallbackBoxMesh(bbox) {
  const [x0, y0, z0] = bbox?.min ?? [-0.1, -0.1, -0.1];
  const [x1, y1, z1] = bbox?.max ?? [0.1, 0.1, 0.1];
  const vertices = new Float32Array([
    x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
    x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
  ]);
  const triangles = new Uint32Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
  ]);
  return { vertices, normals: null, triangles, color: '#8a8f96' };
}

/**
 * Emit a binary glTF 2.0 (`.glb`) `Uint8Array` for an evaluated `adf/1` design.
 *
 * @param {object} resolved - Resolved `adf/1` design
 * @param {object} stats - Evaluated design stats
 * @param {object} [options] - `{ linkMeshes?, state?: 'deployed' | 'stowed' }`
 * @returns {Uint8Array}
 */
export function exportAdf1ToGlb(resolved, stats, options = {}) {
  const linkMeshes = options.linkMeshes ?? {};
  const poses = computeForwardKinematics(resolved, options.state ?? 'deployed');
  const physByLink = new Map((stats?.v3?.links_physics ?? []).map((p) => [p.id, p]));

  const binChunks = [];
  let binOffset = 0;
  const bufferViews = [];
  const accessors = [];
  const materials = [];
  const matIndexByColor = new Map();
  const meshes = [];
  const nodes = [];
  const rootChildren = [];

  const appendBufferView = (typedArray, target) => {
    const raw = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const alignedOffset = pad4(binOffset);
    if (alignedOffset > binOffset) {
      binChunks.push(new Uint8Array(alignedOffset - binOffset));
      binOffset = alignedOffset;
    }
    const viewIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: binOffset,
      byteLength: raw.byteLength,
      ...(target ? { target } : {}),
    });
    binChunks.push(raw);
    binOffset += raw.byteLength;
    return viewIndex;
  };

  const getMaterialIndex = (colorHex) => {
    const key = (colorHex || '#8a8f96').toLowerCase();
    if (matIndexByColor.has(key)) return matIndexByColor.get(key);
    const idx = materials.length;
    materials.push({
      name: `mat_${key.replace(/[^a-z0-9]/g, '')}`,
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgba(key),
        metallicFactor: 0.25,
        roughnessFactor: 0.55,
      },
    });
    matIndexByColor.set(key, idx);
    return idx;
  };

  for (const link of resolved.links) {
    let solids = linkMeshes[link.id];
    if (!Array.isArray(solids) || solids.length === 0) {
      const phys = physByLink.get(link.id);
      const color = link.solids?.[0]?.color ?? MATERIALS[link.solids?.[0]?.material]?.color ?? '#8a8f96';
      solids = [{ ...fallbackBoxMesh(phys?.bbox), color }];
    }

    const primitives = [];
    for (const s of solids) {
      if (!s?.vertices || s.vertices.length < 9 || !s?.triangles || s.triangles.length < 3) continue;
      const verts = s.vertices instanceof Float32Array ? s.vertices : new Float32Array(s.vertices);
      const tris = s.triangles instanceof Uint32Array ? s.triangles : new Uint32Array(s.triangles);
      const norms = computeNormalsIfNeeded(verts, s.normals, tris);

      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < verts.length; i += 3) {
        if (verts[i] < min[0]) min[0] = verts[i];
        if (verts[i] > max[0]) max[0] = verts[i];
        if (verts[i + 1] < min[1]) min[1] = verts[i + 1];
        if (verts[i + 1] > max[1]) max[1] = verts[i + 1];
        if (verts[i + 2] < min[2]) min[2] = verts[i + 2];
        if (verts[i + 2] > max[2]) max[2] = verts[i + 2];
      }

      const posView = appendBufferView(verts, 34962); // ARRAY_BUFFER
      const posAcc = accessors.length;
      accessors.push({
        bufferView: posView,
        componentType: 5126, // FLOAT
        count: verts.length / 3,
        type: 'VEC3',
        min,
        max,
      });

      const normView = appendBufferView(norms, 34962);
      const normAcc = accessors.length;
      accessors.push({
        bufferView: normView,
        componentType: 5126,
        count: norms.length / 3,
        type: 'VEC3',
      });

      const useU16 = (verts.length / 3) < 65535;
      const idxArr = useU16 ? new Uint16Array(tris) : tris;
      const idxView = appendBufferView(idxArr, 34963); // ELEMENT_ARRAY_BUFFER
      const idxAcc = accessors.length;
      accessors.push({
        bufferView: idxView,
        componentType: useU16 ? 5123 : 5125, // UNSIGNED_SHORT / UNSIGNED_INT
        count: idxArr.length,
        type: 'SCALAR',
      });

      const colorHex = s.color ?? MATERIALS[s.material]?.color ?? '#8a8f96';
      primitives.push({
        attributes: { POSITION: posAcc, NORMAL: normAcc },
        indices: idxAcc,
        material: getMaterialIndex(colorHex),
        mode: 4, // TRIANGLES
      });
    }

    if (primitives.length === 0) continue;
    const meshIdx = meshes.length;
    meshes.push({ name: link.id, primitives });

    const pose = poses.get(link.id) ?? { pos: [0, 0, 0], quat: [1, 0, 0, 0] };
    const [qw, qx, qy, qz] = pose.quat;
    const nodeIdx = nodes.length;
    nodes.push({
      name: link.id,
      mesh: meshIdx,
      translation: [pose.pos[0], pose.pos[1], pose.pos[2]],
      rotation: [qx, qy, qz, qw], // glTF 2.0 quaternion order is [x, y, z, w]
    });
    rootChildren.push(nodeIdx);
  }

  const rootNodeIdx = nodes.length;
  nodes.push({
    name: resolved.name || 'adf1_design',
    children: rootChildren,
  });

  const binByteLength = pad4(binOffset);
  if (binByteLength > binOffset) {
    binChunks.push(new Uint8Array(binByteLength - binOffset));
  }

  const gltf = {
    asset: { version: '2.0', generator: 'Ad Futurum V3 CAD Exporter' },
    scene: 0,
    scenes: [{ name: resolved.name || 'Scene', nodes: [rootNodeIdx] }],
    nodes,
    meshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binByteLength }],
  };

  const jsonRaw = encoder.encode(JSON.stringify(gltf));
  const jsonPaddedLen = pad4(jsonRaw.length);
  const jsonChunk = new Uint8Array(jsonPaddedLen);
  jsonChunk.set(jsonRaw, 0);
  jsonChunk.fill(0x20, jsonRaw.length); // Space padding for JSON chunk

  const totalLength = 12 + 8 + jsonPaddedLen + 8 + binByteLength;
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);

  // 12-byte GLB header
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);          // version 2
  view.setUint32(8, totalLength, true);

  // Chunk 0: JSON
  view.setUint32(12, jsonPaddedLen, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  out.set(jsonChunk, 20);

  // Chunk 1: BIN
  const binHeaderOffset = 20 + jsonPaddedLen;
  view.setUint32(binHeaderOffset, binByteLength, true);
  view.setUint32(binHeaderOffset + 4, 0x004e4942, true); // 'BIN\0'
  let cursor = binHeaderOffset + 8;
  for (const c of binChunks) {
    out.set(c, cursor);
    cursor += c.length;
  }

  return out;
}
