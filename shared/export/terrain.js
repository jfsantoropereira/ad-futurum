// Pure-JS Mars terrain + `site_voxels` patch exporter for Isaac Sim (`.usda` / `.usdz`)
// and MuJoCo 4.1 (`.mjcf`), so robots can drop onto the exact Mars crater patch locally.

import { adfVecToZUp } from '../v3/contract.js';
import {
  VOXEL_M,
  CHUNK_SIZE,
  CHUNK_WORLD_M,
  LEGACY_VOXEL_M,
  LEGACY_CHUNK_WORLD_M,
  isSolidVoxel,
  voxelIdToMaterialName,
  decodeChunkRLE,
  base64ToRle,
} from '../voxels.js';
import { packUsdz } from './usd.js';

function fmt(n, digits = 5) {
  const v = Math.abs(n) < 1e-12 ? 0 : n;
  return Number(v.toFixed(digits)).toString();
}

function fmtTuple(arr, digits = 5) {
  return '(' + arr.map((n) => fmt(n, digits)).join(', ') + ')';
}

function escXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// USDA string literal body: backslash, quotes and line breaks escaped so a site name can
// never close the string or start a new statement.
function escUsdString(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function usdIdent(s, fallback = 'MarsTerrain') {
  const clean = String(s || fallback).replace(/[^A-Za-z0-9_]/g, '_');
  if (!clean) return fallback;
  return /^[0-9]/.test(clean) ? '_' + clean : clean;
}

/**
 * Decode voxel chunks (as returned by `stage.voxelsText` / `shared/voxels.js`)
 * into world-space ADF Y-up solid boxes clipped to `(center, radius_m)`.
 * v2 chunks (smooth 0.25 m SDF, 4 m): every solid sample that carries its own
 * material (placed blocks, fill, marks) becomes a 0.25 m box centred on the
 * sample; virgin ground is left to the heightfield. Legacy v1 chunks (0.5 m
 * material bytes, 8 m) give a 0.5 m box per solid byte, as before.
 * Merges contiguous X-runs within each (y, z) row to keep box counts compact.
 */
export function extractVoxelBoxesFromChunks(chunks, center = [0, 0], radius_m = 16, maxBoxes = 512) {
  if (!Array.isArray(chunks) || chunks.length === 0) return [];
  const [cx, cz] = center;
  const r2 = radius_m * radius_m;
  const boxes = [];

  for (const ch of chunks) {
    if (boxes.length >= maxBoxes) break;
    let decoded = null;
    try {
      if (ch.sdf && ch.data) decoded = { version: 2, sdf: ch.sdf, data: ch.data };
      else if (ch.data instanceof Uint8Array) decoded = { version: 1, data: ch.data };
      else if (typeof ch.rle === 'string') decoded = decodeChunkRLE(base64ToRle(ch.rle));
      else if (ch.rle instanceof Uint8Array) decoded = decodeChunkRLE(ch.rle);
      else if (typeof ch.b64 === 'string') decoded = decodeChunkRLE(base64ToRle(ch.b64));
    } catch {
      decoded = null;
    }
    if (!decoded || decoded.data.length !== CHUNK_SIZE ** 3) continue;
    const v2 = decoded.version === 2;
    if (v2 && decoded.sdf.length !== CHUNK_SIZE ** 3) continue;
    const cell = v2 ? VOXEL_M : LEGACY_VOXEL_M;
    const chunkM = v2 ? CHUNK_WORLD_M : LEGACY_CHUNK_WORLD_M;
    // v2 samples sit on lattice nodes, so their boxes are centred there; v1 voxels span [i, i + 1).
    const shift = v2 ? 0 : 0.5;
    const solidAt = v2
      ? (i) => decoded.sdf[i] < 0 && isSolidVoxel(decoded.data[i])
      : (i) => isSolidVoxel(decoded.data[i]);

    const baseX = ch.cx * chunkM;
    const baseY = ch.cy * chunkM;
    const baseZ = ch.cz * chunkM;

    for (let ly = 0; ly < CHUNK_SIZE && boxes.length < maxBoxes; ly++) {
      const wy = baseY + (ly + shift) * cell;
      for (let lz = 0; lz < CHUNK_SIZE && boxes.length < maxBoxes; lz++) {
        const wz = baseZ + (lz + shift) * cell;
        let runStart = -1;
        let runMat = 0;
        const flushRun = (lxEnd) => {
          if (runStart < 0) return;
          const runLen = lxEnd - runStart;
          const wx = baseX + (runStart + runLen * 0.5 - 0.5 + shift) * cell;
          const dx = wx - cx, dz = wz - cz;
          if (dx * dx + dz * dz <= r2) {
            boxes.push({
              pos: [wx, wy, wz],
              size: [runLen * cell, cell, cell],
              material: voxelIdToMaterialName(runMat),
            });
          }
          runStart = -1;
          runMat = 0;
        };

        for (let lx = 0; lx < CHUNK_SIZE; lx++) {
          const i = (ly << 8) | (lz << 4) | lx;
          if (solidAt(i)) {
            const id = decoded.data[i];
            if (runStart < 0) {
              runStart = lx;
              runMat = id;
            } else if (id !== runMat) {
              flushRun(lx);
              runStart = lx;
              runMat = id;
            }
          } else {
            flushRun(lx);
          }
        }
        flushRun(CHUNK_SIZE);
      }
    }
  }
  return boxes;
}

/**
 * Sample a local heightfield patch from a height callback `heightAt(x, z)` or
 * pre-sampled grid into the normalized patch structure used by terrain exporters.
 */
export function sampleTerrainPatch({
  site = 'jezero',
  center = [0, 0],
  radius_m = 16,
  spacing_m = 0.5,
  heightAt,
  voxels = [],
}) {
  if (typeof heightAt !== 'function') {
    throw new TypeError('sampleTerrainPatch: heightAt(x, z) function required');
  }
  const r = Math.max(1, Math.min(128, Number(radius_m) || 16));
  const spacing = Math.max(0.25, Math.min(4, Number(spacing_m) || 0.5));
  const halfSteps = Math.max(1, Math.min(64, Math.round(r / spacing)));
  const count = halfSteps * 2 + 1;
  const x0 = center[0] - halfSteps * spacing;
  const z0 = center[1] - halfSteps * spacing;
  const heights = new Float32Array(count * count);

  let minH = Infinity;
  let maxH = -Infinity;
  for (let j = 0; j < count; j++) {
    const z = z0 + j * spacing;
    for (let i = 0; i < count; i++) {
      const x = x0 + i * spacing;
      const h = Number(heightAt(x, z)) || 0;
      heights[j * count + i] = h;
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
    }
  }

  return {
    site,
    center: [center[0], center[1]],
    origin: [x0, z0],
    radius_m: halfSteps * spacing,
    spacing_m: spacing,
    count,
    heights,
    min_h: minH,
    max_h: maxH,
    voxels,
  };
}

/**
 * Export a local Mars terrain patch + solid `site_voxels` to OpenUSD `.usda` (Z-up).
 */
export function exportTerrainPatchToUsda(patch, options = {}) {
  const { site = 'jezero', origin, spacing_m, count, heights, voxels = [] } = patch;
  const gravityMag = options.gravityMagnitude ?? 3.721;
  const rootName = usdIdent(`MarsTerrain_${site}`, 'MarsTerrain');
  const [x0, z0] = origin;

  const pts = [];
  for (let j = 0; j < count; j++) {
    const z = z0 + j * spacing_m;
    for (let i = 0; i < count; i++) {
      const x = x0 + i * spacing_m;
      const y = heights[j * count + i];
      pts.push(fmtTuple(adfVecToZUp([x, y, z]), 4));
    }
  }

  // Upward-facing (+Z) triangle winding in Z-up frame
  const faceIndices = [];
  for (let j = 0; j < count - 1; j++) {
    for (let i = 0; i < count - 1; i++) {
      const p00 = j * count + i;
      const p10 = p00 + 1;
      const p01 = (j + 1) * count + i;
      const p11 = p01 + 1;
      faceIndices.push(p00, p01, p11, p00, p11, p10);
    }
  }
  const triCount = faceIndices.length / 3;
  const faceCounts = new Array(triCount).fill('3').join(', ');

  const lines = [
    '#usda 1.0',
    '(',
    `    defaultPrim = "${rootName}"`,
    `    doc = "Ad Futurum V3 Mars Terrain Patch (${escUsdString(site)})"`,
    '    metersPerUnit = 1.0',
    '    upAxis = "Z"',
    ')',
    '',
    'def PhysicsScene "PhysicsScene"',
    '{',
    '    vector3f physics:gravityDirection = (0, 0, -1)',
    `    float physics:gravityMagnitude = ${fmt(gravityMag, 4)}`,
    '}',
    '',
    `def Xform "${rootName}"`,
    '{',
    '    def Scope "Looks"',
    '    {',
    '        def Material "MarsRegolith"',
    '        {',
    `            token outputs:surface.connect = </${rootName}/Looks/MarsRegolith/PreviewSurface.outputs:surface>`,
    '            def Shader "PreviewSurface"',
    '            {',
    '                uniform token info:id = "UsdPreviewSurface"',
    '                color3f inputs:diffuseColor = (0.64, 0.36, 0.24)',
    '                float inputs:roughness = 0.92',
    '                token outputs:surface',
    '            }',
    '        }',
    '    }',
    '',
    '    def Mesh "TerrainPatch" (',
    '        prepend apiSchemas = ["PhysicsCollisionAPI", "PhysicsMeshCollisionAPI", "MaterialBindingAPI"]',
    '    )',
    '    {',
    `        rel material:binding = </${rootName}/Looks/MarsRegolith>`,
    '        uniform token physics:approximation = "none"',
    `        int[] faceVertexCounts = [${faceCounts}]`,
    `        int[] faceVertexIndices = [${faceIndices.join(', ')}]`,
    `        point3f[] points = [${pts.join(', ')}]`,
    '        uniform token subdivisionScheme = "none"',
    '    }',
  ];

  if (voxels.length > 0) {
    lines.push('', '    def Xform "Voxels"', '    {');
    for (let vi = 0; vi < voxels.length; vi++) {
      const vx = voxels[vi];
      const pZ = adfVecToZUp(vx.pos);
      const sZ = [vx.size[0], vx.size[2], vx.size[1]];
      lines.push(
        `        def Cube "Voxel_${vi}" (`,
        '            prepend apiSchemas = ["PhysicsCollisionAPI", "MaterialBindingAPI"]',
        '        )',
        '        {',
        `            rel material:binding = </${rootName}/Looks/MarsRegolith>`,
        '            double size = 1.0',
        `            double3 xformOp:translate = ${fmtTuple(pZ, 4)}`,
        `            float3 xformOp:scale = ${fmtTuple(sZ, 4)}`,
        '            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]',
        '        }',
      );
    }
    lines.push('    }');
  }

  lines.push('}', '');
  return lines.join('\n');
}

/**
 * Export a local Mars terrain patch to 64-byte-aligned `.usdz`.
 */
export function exportTerrainPatchToUsdz(patch, options = {}) {
  const usda = exportTerrainPatchToUsda(patch, options);
  const name = `mars_terrain_${usdIdent(patch.site, 'site').toLowerCase()}.usda`;
  return packUsdz([{ name, data: usda }]);
}

/**
 * Export a local Mars terrain patch + solid `site_voxels` to MuJoCo 4.1 MJCF XML (`<hfield>`).
 */
export function exportTerrainPatchToMjcf(patch, options = {}) {
  const { site = 'jezero', center, radius_m, count, heights, voxels = [] } = patch;
  const gravity = options.gravity ?? [0, 0, -3.721];
  const timestep = options.timestep ?? 0.004;

  let minH = Infinity;
  let maxH = -Infinity;
  for (let i = 0; i < heights.length; i++) {
    if (heights[i] < minH) minH = heights[i];
    if (heights[i] > maxH) maxH = heights[i];
  }
  if (!Number.isFinite(minH)) { minH = 0; maxH = 0; }
  const spanH = Math.max(0.01, maxH - minH);
  const baseDepth = 2.0;

  // MuJoCo hfield rows run along +Y_zup (-z_adf), so row r = 0 corresponds to j = count - 1
  const elev = new Array(count * count);
  for (let r = 0; r < count; r++) {
    const j = count - 1 - r;
    for (let c = 0; c < count; c++) {
      const h = heights[j * count + c];
      elev[r * count + c] = fmt((h - minH) / spanH, 5);
    }
  }

  const centerZ = adfVecToZUp([center[0], minH, center[1]]);
  const lines = [
    `<!-- Exported by Ad Futurum V3 (Mars Terrain Patch: ${escXml(site).replace(/-{2,}/g, '-')}) -->`,
    `<mujoco model="mars_terrain_${escXml(site)}">`,
    '  <compiler angle="radian" autolimits="true"/>',
    `  <option integrator="implicitfast" timestep="${fmt(timestep, 6)}" gravity="${gravity.map((g) => fmt(g, 4)).join(' ')}"/>`,
    '  <asset>',
    '    <material name="mars_regolith" rgba="0.64 0.36 0.24 1" specular="0.05" shininess="0.1"/>',
    `    <hfield name="terrain_hf" nrow="${count}" ncol="${count}" size="${fmt(radius_m, 4)} ${fmt(radius_m, 4)} ${fmt(spanH, 4)} ${fmt(baseDepth, 2)}" elevation="${elev.join(' ')}"/>`,
    '  </asset>',
    '  <worldbody>',
    `    <geom name="terrain_patch" type="hfield" hfield="terrain_hf" pos="${centerZ.map((v) => fmt(v, 4)).join(' ')}" material="mars_regolith" friction="0.85 0.02 0.002"/>`,
  ];

  for (let vi = 0; vi < voxels.length; vi++) {
    const vx = voxels[vi];
    const pZ = adfVecToZUp(vx.pos);
    const hsZ = [vx.size[0] / 2, vx.size[2] / 2, vx.size[1] / 2];
    lines.push(
      `    <geom name="voxel_${vi}" type="box" pos="${pZ.map((v) => fmt(v, 4)).join(' ')}" size="${hsZ.map((v) => fmt(v, 4)).join(' ')}" material="mars_regolith" friction="0.85 0.02 0.002"/>`,
    );
  }

  lines.push('  </worldbody>', '</mujoco>', '');
  return lines.join('\n');
}
