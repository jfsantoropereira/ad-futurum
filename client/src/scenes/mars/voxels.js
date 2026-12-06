// WebGL cel-shaded voxel chunk renderer for Ad Futurum's Mars terrain.
//
// Renders sparse 8 m x 8 m x 8 m (16^3 of 0.5 m) edited voxel chunks using the
// pure-JS greedy mesher (voxelMesher.js), and maintains a 256 x 256 GPU mask
// texture so the continuous heightfield in terrain.js discards exact 8 m
// columns once their full vertical voxel span is meshed — giving zero holes,
// zero z-fighting, and atomic LOD hand-off at VOXEL_LOD_M.
import * as THREE from 'three';
import { CHUNK_WORLD_M, chunkKey, columnKey } from '../../../../shared/voxels.js';
import { meshChunk } from './voxelMesher.js';
import { SKY_GLSL } from './sky.js';
import { LAMP_GLSL, LAMP_REACH } from './worked.js';

const MASK_SIZE = 256;
const MASK_HALF = MASK_SIZE >> 1;
const MASK_RECENTER_M = 256;
const MAX_PER_FRAME = 4;

const QUALITY = {
  full: { maxChunks: 512, lodDistance: 520 },
  phone: { maxChunks: 256, lodDistance: 360 },
};

function makeFallbackRamp() {
  const v = [0.36, 0.36, 0.36, 0.4, 0.56, 0.7, 0.85, 1.0];
  const data = new Uint8Array(v.length * 4);
  v.forEach((x, i) => data.set([x * 255, x * 255, x * 255, 255], i * 4));
  const tex = new THREE.DataTexture(data, v.length, 1, THREE.RGBAFormat);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

function parseChunkKey(key) {
  const i1 = key.indexOf(',');
  const i2 = key.indexOf(',', i1 + 1);
  return [
    Number(key.slice(0, i1)),
    Number(key.slice(i1 + 1, i2)),
    Number(key.slice(i2 + 1)),
  ];
}

/**
 * Creates the WebGL voxel chunk renderer bound to a `createVoxelWorld` instance.
 */
export function createVoxelRenderer({
  voxelWorld,
  polar = false,
  skyUniforms = null,
  quality = 'full',
  terrainUniforms = null,
  terrainRamp = null,
}) {
  let Q = QUALITY[quality] ? QUALITY[quality] : QUALITY.full;
  let disposed = false;
  let frame = 0;

  const group = new THREE.Group();
  group.name = 'voxels';

  // chunkKey -> { mesh, cx, cy, cz, colKey, tris, lastUsed }
  const meshes = new Map();
  // chunkKey strings waiting to be meshed
  const dirty = new Set();
  // chunkKey strings built for the currently active column spans (even if empty)
  const builtKeys = new Set();
  // columnKey -> { cx, cz, minCy, maxCy }
  const activeColSpans = new Map();
  // columnKey strings whose full vertical span has been meshed and is ready to mask terrain
  const readyColumns = new Set();
  // Cached virgin surface vertical chunk span per columnKey: { minCy, maxCy }
  const surfaceSpanCache = new Map();

  // ---- GPU active-column mask texture (256 x 256 -> 2048 m x 2048 m window) ----
  const maskData = new Uint8Array(MASK_SIZE * MASK_SIZE);
  const maskTexture = new THREE.DataTexture(
    maskData,
    MASK_SIZE,
    MASK_SIZE,
    THREE.RedFormat,
    THREE.UnsignedByteType,
  );
  maskTexture.minFilter = THREE.NearestFilter;
  maskTexture.magFilter = THREE.NearestFilter;
  maskTexture.wrapS = THREE.ClampToEdgeWrapping;
  maskTexture.wrapT = THREE.ClampToEdgeWrapping;
  maskTexture.generateMipmaps = false;
  maskTexture.flipY = false;
  maskTexture.needsUpdate = true;

  const maskOrigin = new THREE.Vector2(-MASK_HALF, -MASK_HALF);
  let maskInitialized = false;
  let maskDirty = false;

  const maskUniforms = {
    tVoxMask: { value: maskTexture },
    uVoxMaskOrigin: { value: maskOrigin },
    uVoxLod: { value: 0.0 },
  };

  // ---- Shared uniforms with terrain.js ----
  const sharedUniforms = {
    uLamps: terrainUniforms?.uLamps ?? { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, -1e6, 0, 0)) },
    uWork: terrainUniforms?.uWork ?? { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, -1e6, 0, 0)) },
    uLampOn: terrainUniforms?.uLampOn ?? { value: 0 },
    uCam: terrainUniforms?.uCam ?? { value: new THREE.Vector3() },
    uSurf: terrainUniforms?.uSurf ?? { value: new THREE.Vector4(0, 0, 1, 0) },
  };

  const ownedRamp = terrainRamp ? null : makeFallbackRamp();
  const rampTex = terrainRamp || ownedRamp;

  // ---- Cel-shaded Mars voxel material ----
  function makeMaterial(rig) {
    const material = new THREE.MeshToonMaterial({
      color: '#ffffff',
      vertexColors: true,
      gradientMap: rampTex,
    });
    material.defines = {};
    if (polar) material.defines.ADF_POLAR = '';
    material.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, sharedUniforms, skyUniforms || {});
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
          attribute float aAo;
          attribute float aMat;
          varying vec3 vShade;
          varying vec3 vWorldNormal;
          varying float vAo;
          varying float vMatId;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vShade = (modelMatrix * vec4(transformed, 1.0)).xyz;
          vWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
          vAo = aAo;
          vMatId = aMat;`);

      const useSkyFog = !rig && !!skyUniforms;
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          ${useSkyFog ? SKY_GLSL : ''}
          uniform vec4 uLamps[8]; uniform vec4 uWork[4]; uniform float uLampOn; uniform vec3 uCam; uniform vec4 uSurf;
          #define LAMP_REACH ${LAMP_REACH.toFixed(1)}
          ${LAMP_GLSL}
          varying vec3 vShade;
          varying vec3 vWorldNormal;
          varying float vAo;
          varying float vMatId;

          float voxHash(vec2 p) {
            vec3 p3 = fract(vec3(p.xyx) * 0.1031);
            p3 += dot(p3, p3.yzx + 33.33);
            return fract((p3.x + p3.y) * p3.z);
          }
          float voxNoise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            f = f * f * (3.0 - 2.0 * f);
            float a = voxHash(i);
            float b = voxHash(i + vec2(1.0, 0.0));
            float c = voxHash(i + vec2(0.0, 1.0));
            float d = voxHash(i + vec2(1.0, 1.0));
            return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
          }`)
        .replace('#include <color_fragment>', `#include <color_fragment>
          {
            // Note: vertex colors from voxelMesher already include baked AO_CURVE [0.50..1.0].
            // Avoid double-multiplying vAo luminance; use it for subtle cool shadow tinting only.
            vec3 wn = normalize(vWorldNormal);
            float wall = 1.0 - smoothstep(0.45, 0.72, abs(wn.y));
            float topFace = smoothstep(0.65, 0.9, wn.y);
            float matId = floor(vMatId + 0.5);

            // Subtle horizontal Mars rock strata on vertical/steep cut walls
            float bedWarp = sin(vShade.x * 0.17 + vShade.z * 0.13) * 0.35 + sin(vShade.x * 0.41 - vShade.z * 0.37) * 0.14;
            float strataCoord = (vShade.y + bedWarp) * 2.2;
            float strataBand = voxNoise(vec2(strataCoord, floor(strataCoord * 0.5) * 3.7 + 1.3));
            float strataStep = step(0.58, strataBand) - step(strataBand, 0.30);
            float isNatural = step(1.5, matId) * step(matId, 7.5);
            diffuseColor.rgb *= 1.0 + wall * isNatural * strataStep * 0.10;

            // Tactile world-space grain on greedy-merged slabs so excavations & tops feel rocky
            float macroN = voxNoise(vShade.xz * 0.35 + vec2(11.3, 4.7));
            float fineN = voxNoise(vShade.xz * 2.1 + vShade.y * 1.7);
            float grain = (step(0.54, macroN) - 0.5) * 0.07 + (fineN - 0.5) * 0.05;
            diffuseColor.rgb *= 1.0 + grain * mix(0.85, 1.0, topFace);

            // Crisp 0.5 m voxel bevel emphasis near camera (fades smoothly to zero with distance)
            float camDist = length(vShade - uCam);
            float edgeFade = 1.0 - smoothstep(18.0, 75.0, camDist);
            if (edgeFade > 0.01) {
              vec3 cellF = abs(fract(vShade * 2.0) - 0.5);
              vec3 tang = 1.0 - abs(wn);
              float edgeDist = max(max(cellF.x * tang.x, cellF.y * tang.y), cellF.z * tang.z);
              float bevel = smoothstep(0.42, 0.495, edgeDist);
              diffuseColor.rgb *= 1.0 - bevel * 0.07 * edgeFade;
            }

            // Subtle cool Mars crevice tint from vertex AO
            float occ = 1.0 - smoothstep(0.50, 0.98, vAo);
            diffuseColor.rgb *= mix(vec3(1.0), vec3(0.92, 0.94, 1.03), occ * 0.65);

            // Night cooling matching terrain.js / surface.js: evaluate tone curve on
            // un-AO'd luminance so concave corners and vertical cut walls stay readable at night.
            float unAo = 1.0 / max(vAo, 0.45);
            float lum = dot(diffuseColor.rgb * unAo, vec3(0.3, 0.59, 0.11));
            vec3 nightCol = vec3(0.5, 0.63, 1.0) * clamp(0.25 + 1.15 * (0.56 + (lum - 0.56) * 1.9), 0.28, 1.45);
            nightCol *= mix(0.72, 1.0, smoothstep(0.50, 1.0, vAo));
            diffuseColor.rgb = mix(diffuseColor.rgb, nightCol, uSurf.x * 0.82);
          }`)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          {
            // At night the moon/starlight fills nearly vertically from above; give steep cut walls
            // a slight upward normal lift so excavations remain legible instead of turning pitch black.
            vec3 wn = normalize(vWorldNormal);
            float wallN = 1.0 - smoothstep(0.45, 0.72, abs(wn.y));
            if (wallN > 0.01 && uSurf.x > 0.01) {
              vec3 lifted = normalize(wn + vec3(0.0, 0.32 * wallN * uSurf.x, 0.0));
              normal = normalize(mat3(viewMatrix) * lifted);
            }
          }`)
        .replace('#include <opaque_fragment>', `
          {
            float lamp = 0.0;
            if (uLampOn > 0.0) {
              for (int i = 0; i < 8; i++) {
                vec4 lp = uLamps[i];
                if (lp.w <= 0.0) continue;
                vec3 dl = vShade - lp.xyz;
                float lr = length(dl.xz);
                if (lr < LAMP_REACH * lp.w) lamp += adfLampLight(lr, lp.w) * min(1.0, 36.0 / max(36.0, dl.y * dl.y));
              }
              for (int i = 0; i < 4; i++) {
                vec4 lp = uWork[i];
                if (lp.w <= 0.0) continue;
                float lr = length(vShade.xz - lp.xz);
                if (lr < LAMP_REACH * lp.w) lamp += adfLampLight(lr, lp.w);
              }
              lamp = min(lamp, 1.0);
            }
            outgoingLight += mix(diffuseColor.rgb, vec3(0.86, 0.6, 0.42), uSurf.x * 0.8) * vec3(1.0, 0.72, 0.42) * lamp * uLampOn;
            #ifdef ADF_POLAR
            if (abs(vMatId - 6.0) < 0.5) {
              float li = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
              vec3 cold = li * mix(vec3(0.7, 0.86, 1.2), vec3(0.95, 1.0, 1.06), clamp(li * 1.25, 0.0, 1.0));
              cold = max(cold, diffuseColor.rgb * vec3(0.4, 0.5, 0.74) * (1.0 - uSurf.x));
              outgoingLight = mix(outgoingLight, cold, 0.88);
            }
            #endif
            ${rig ? 'outgoingLight = adfHaze(outgoingLight, vShade);' : ''}
          }
          #include <opaque_fragment>`);

      if (rig) {
        rig.patch(sh, { kind: 'ground', world: 'vShade', haze: false });
        return;
      }
      if (useSkyFog) {
        sh.fragmentShader = sh.fragmentShader.replace('#include <fog_fragment>', `
          #ifdef USE_FOG
          {
            vec3 vd = normalize(vShade - uCam);
            vd.y = max(vd.y, 0.0);
            float fd = uFogDensity * vFogDepth;
            gl_FragColor.rgb = mix(gl_FragColor.rgb, skyColor(normalize(vd)), 1.0 - exp(-fd * fd));
          }
          #endif`);
      }
    };
    material.customProgramCacheKey = () => `adf-mars-voxels-1-${rig ? 'lit' : 'plain'}-${polar ? 'p' : 'e'}-${skyUniforms ? 'sky' : 'nosky'}`;
    return material;
  }

  let litRig = null;
  let activeMaterial = makeMaterial(null);

  // ---- Surface-column vertical span invariant ----
  // Sample 9 points (4 corners, 4 edge midpoints, center) of the 8 m x 8 m column
  // so sloped ground and boundary skirts are always covered even for deep underground edits.
  function surfaceChunkSpan(cx, cz) {
    const ck = columnKey(cx, cz);
    let cached = surfaceSpanCache.get(ck);
    if (cached) return cached;
    const x0 = cx * CHUNK_WORLD_M;
    const z0 = cz * CHUNK_WORLD_M;
    let hMin = Infinity;
    let hMax = -Infinity;
    for (let dz = 0; dz < 3; dz++) {
      const wz = z0 + (dz === 0 ? 0.25 : dz === 1 ? 4.0 : 7.75);
      for (let dx = 0; dx < 3; dx++) {
        const wx = x0 + (dx === 0 ? 0.25 : dx === 1 ? 4.0 : 7.75);
        const h = voxelWorld.virginHeightAt(wx, wz);
        if (h < hMin) hMin = h;
        if (h > hMax) hMax = h;
      }
    }
    cached = {
      minCy: Math.floor((hMin - 1.5) / CHUNK_WORLD_M),
      maxCy: Math.floor((hMax + 0.5) / CHUNK_WORLD_M),
    };
    if (surfaceSpanCache.size >= 8192) {
      surfaceSpanCache.delete(surfaceSpanCache.keys().next().value);
    }
    surfaceSpanCache.set(ck, cached);
    return cached;
  }

  function removeMesh(key) {
    const entry = meshes.get(key);
    if (!entry) return;
    group.remove(entry.mesh);
    entry.mesh.geometry.dispose();
    meshes.delete(key);
  }

  function removeColumnMeshes(ck) {
    const span = activeColSpans.get(ck);
    if (span) {
      for (let cy = span.minCy; cy <= span.maxCy; cy++) {
        const key = chunkKey(span.cx, cy, span.cz);
        removeMesh(key);
        dirty.delete(key);
        builtKeys.delete(key);
      }
    }
    if (readyColumns.delete(ck)) maskDirty = true;
    activeColSpans.delete(ck);
  }

  function markColumnSpanDirty(cx, cz) {
    const span = activeColSpans.get(columnKey(cx, cz));
    if (!span) return;
    for (let cy = span.minCy; cy <= span.maxCy; cy++) {
      dirty.add(chunkKey(cx, cy, cz));
    }
  }

  function markChunkIfActive(cx, cy, cz) {
    const span = activeColSpans.get(columnKey(cx, cz));
    if (!span) return;
    if (cy >= span.minCy && cy <= span.maxCy) {
      dirty.add(chunkKey(cx, cy, cz));
    }
  }

  /** Synchronize activeColSpans against voxelWorld.activeColumns() and queue dirty chunks. */
  function handleWorldChange(touchedKeys) {
    if (disposed) return;

    const currentCols = new Map();
    for (const col of voxelWorld.activeColumns()) {
      currentCols.set(columnKey(col.cx, col.cz), col);
    }

    const neighborRefreshCols = new Set();

    // 1. Remove any columns that are no longer active
    for (const [ck, oldSpan] of [...activeColSpans.entries()]) {
      if (!currentCols.has(ck)) {
        removeColumnMeshes(ck);
        // Active horizontal neighbors now need boundary skirts on the vacated side
        neighborRefreshCols.add(columnKey(oldSpan.cx - 1, oldSpan.cz));
        neighborRefreshCols.add(columnKey(oldSpan.cx + 1, oldSpan.cz));
        neighborRefreshCols.add(columnKey(oldSpan.cx, oldSpan.cz - 1));
        neighborRefreshCols.add(columnKey(oldSpan.cx, oldSpan.cz + 1));
      }
    }

    // 2. Add/update active columns with full [min(edited, surface) .. max(edited, surface)] span
    for (const [ck, col] of currentCols) {
      const surf = surfaceChunkSpan(col.cx, col.cz);
      const minCy = Math.min(col.minCy, surf.minCy);
      const maxCy = Math.max(col.maxCy, surf.maxCy);
      const prev = activeColSpans.get(ck);
      if (!prev) {
        activeColSpans.set(ck, { cx: col.cx, cz: col.cz, minCy, maxCy });
        for (let cy = minCy; cy <= maxCy; cy++) {
          dirty.add(chunkKey(col.cx, cy, col.cz));
        }
        // Horizontal neighbors no longer need boundary skirts against this column
        neighborRefreshCols.add(columnKey(col.cx - 1, col.cz));
        neighborRefreshCols.add(columnKey(col.cx + 1, col.cz));
        neighborRefreshCols.add(columnKey(col.cx, col.cz - 1));
        neighborRefreshCols.add(columnKey(col.cx, col.cz + 1));
      } else if (prev.minCy !== minCy || prev.maxCy !== maxCy) {
        // Dispose any chunks outside the shrunk span
        for (let cy = prev.minCy; cy < minCy; cy++) {
          const k = chunkKey(col.cx, cy, col.cz);
          removeMesh(k);
          dirty.delete(k);
          builtKeys.delete(k);
        }
        for (let cy = maxCy + 1; cy <= prev.maxCy; cy++) {
          const k = chunkKey(col.cx, cy, col.cz);
          removeMesh(k);
          dirty.delete(k);
          builtKeys.delete(k);
        }
        // Queue newly expanded vertical range
        for (let cy = minCy; cy <= maxCy; cy++) {
          const k = chunkKey(col.cx, cy, col.cz);
          if (!builtKeys.has(k)) dirty.add(k);
        }
        prev.minCy = minCy;
        prev.maxCy = maxCy;
      }
    }

    // 3. Mark touched chunks, their face & diagonal horizontal neighbors (for corner AO), and vertical spans
    const touchedCols = new Set();
    if (touchedKeys) {
      for (const key of touchedKeys) {
        const [cx, cy, cz] = parseChunkKey(key);
        const ck = columnKey(cx, cz);
        touchedCols.add(ck);
        markChunkIfActive(cx, cy, cz);
        markChunkIfActive(cx - 1, cy, cz);
        markChunkIfActive(cx + 1, cy, cz);
        markChunkIfActive(cx, cy - 1, cz);
        markChunkIfActive(cx, cy + 1, cz);
        markChunkIfActive(cx, cy, cz - 1);
        markChunkIfActive(cx, cy, cz + 1);
        markChunkIfActive(cx - 1, cy, cz - 1);
        markChunkIfActive(cx + 1, cy, cz - 1);
        markChunkIfActive(cx - 1, cy, cz + 1);
        markChunkIfActive(cx + 1, cy, cz + 1);
      }
    }

    for (const ck of touchedCols) {
      const span = activeColSpans.get(ck);
      if (span) markColumnSpanDirty(span.cx, span.cz);
    }
    for (const ck of neighborRefreshCols) {
      const span = activeColSpans.get(ck);
      if (span) markColumnSpanDirty(span.cx, span.cz);
    }
  }

  const unsubscribe = voxelWorld.onChange(handleWorldChange);
  // Pick up any chunks already present in voxelWorld at construction time
  if (voxelWorld.activeColumns().length > 0) {
    handleWorldChange(null);
  }

  // ---- Stats tracking ----
  let lastBuildMs = 0;
  let buildMsSum = 0;
  let buildCount = 0;
  let visDrawCalls = 0;
  let visTris = 0;

  function checkColumnReady(ck) {
    if (readyColumns.has(ck)) return;
    const span = activeColSpans.get(ck);
    if (!span) return;
    for (let cy = span.minCy; cy <= span.maxCy; cy++) {
      const k = chunkKey(span.cx, cy, span.cz);
      if (dirty.has(k) || !builtKeys.has(k)) return;
    }
    readyColumns.add(ck);
    maskDirty = true;
  }

  function buildChunk(key) {
    dirty.delete(key);
    const [cx, cy, cz] = parseChunkKey(key);
    const ck = columnKey(cx, cz);
    const span = activeColSpans.get(ck);
    if (!span || cy < span.minCy || cy > span.maxCy) {
      removeMesh(key);
      builtKeys.delete(key);
      return 0;
    }

    const res = meshChunk(voxelWorld, cx, cy, cz, {
      polar,
      includeColumnBoundarySkirt: true,
    });
    lastBuildMs = res.buildMs;
    buildMsSum += res.buildMs;
    buildCount++;
    builtKeys.add(key);

    if (res.empty) {
      removeMesh(key);
    } else {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(res.positions, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(res.normals, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(res.colors, 3));
      geo.setAttribute('aAo', new THREE.BufferAttribute(res.ao, 1));
      geo.setAttribute('aMat', new THREE.BufferAttribute(res.materials, 1, false));
      geo.setIndex(new THREE.BufferAttribute(res.indices, 1));
      geo.computeBoundingBox();
      geo.computeBoundingSphere();

      const tris = res.indexCount / 3;
      const existing = meshes.get(key);
      if (existing) {
        existing.mesh.geometry.dispose();
        existing.mesh.geometry = geo;
        existing.tris = tris;
        existing.lastUsed = frame;
      } else {
        const mesh = new THREE.Mesh(geo, activeMaterial);
        mesh.name = `voxel:${key}`;
        mesh.position.set(res.origin[0], res.origin[1], res.origin[2]);
        mesh.frustumCulled = true;
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        group.add(mesh);
        meshes.set(key, { mesh, cx, cy, cz, colKey: ck, tris, lastUsed: frame });
      }
    }

    checkColumnReady(ck);
    return res.buildMs;
  }

  function evictIfNeeded(camX, camZ) {
    if (meshes.size <= Q.maxChunks) return;
    // Never evict columns inside the LOD + heal hysteresis radius (prevents rebuild thrashing).
    const safeR = Q.lodDistance + 32;
    const safeR2 = safeR * safeR;
    const colCandidates = [];
    for (const [ck, span] of activeColSpans) {
      const dx = span.cx * CHUNK_WORLD_M + 4 - camX;
      const dz = span.cz * CHUNK_WORLD_M + 4 - camZ;
      const d2 = dx * dx + dz * dz;
      if (d2 < safeR2) continue;
      let hasMesh = false;
      for (let cy = span.minCy; cy <= span.maxCy; cy++) {
        if (meshes.has(chunkKey(span.cx, cy, span.cz))) { hasMesh = true; break; }
      }
      if (hasMesh) colCandidates.push({ ck, span, d2 });
    }
    if (!colCandidates.length) return;
    // Evict farthest outside-LOD columns whole, keeping column mask & meshes atomic.
    colCandidates.sort((a, b) => b.d2 - a.d2);
    for (let i = 0; i < colCandidates.length && meshes.size > Q.maxChunks; i++) {
      const { ck, span } = colCandidates[i];
      for (let cy = span.minCy; cy <= span.maxCy; cy++) {
        const key = chunkKey(span.cx, cy, span.cz);
        removeMesh(key);
        dirty.delete(key);
        builtKeys.delete(key);
      }
      if (readyColumns.delete(ck)) maskDirty = true;
    }
  }

  function updateMask(camX, camZ) {
    const centerX = (maskOrigin.x + MASK_HALF) * CHUNK_WORLD_M;
    const centerZ = (maskOrigin.y + MASK_HALF) * CHUNK_WORLD_M;
    if (
      !maskInitialized ||
      Math.abs(camX - centerX) > MASK_RECENTER_M ||
      Math.abs(camZ - centerZ) > MASK_RECENTER_M
    ) {
      maskOrigin.set(
        Math.floor(camX / CHUNK_WORLD_M) - MASK_HALF,
        Math.floor(camZ / CHUNK_WORLD_M) - MASK_HALF,
      );
      maskInitialized = true;
      maskDirty = true;
    }

    if (maskDirty) {
      maskData.fill(0);
      const ox = maskOrigin.x;
      const oz = maskOrigin.y;
      for (const ck of readyColumns) {
        const span = activeColSpans.get(ck);
        if (!span) continue;
        const ix = span.cx - ox;
        const iz = span.cz - oz;
        if (ix >= 0 && ix < MASK_SIZE && iz >= 0 && iz < MASK_SIZE) {
          maskData[iz * MASK_SIZE + ix] = 255;
        }
      }
      maskTexture.needsUpdate = true;
      maskDirty = false;
    }

    maskUniforms.uVoxLod.value = readyColumns.size > 0 ? Q.lodDistance : 0.0;
  }

  function updateVisibility(camX, camZ) {
    const lod = Q.lodDistance;
    visDrawCalls = 0;
    visTris = 0;
    for (const entry of meshes.values()) {
      const dx = entry.cx * CHUNK_WORLD_M + 4 - camX;
      const dz = entry.cz * CHUNK_WORLD_M + 4 - camZ;
      const vis = readyColumns.has(entry.colKey) && Math.hypot(dx, dz) < lod;
      entry.mesh.visible = vis;
      if (vis) {
        entry.lastUsed = frame;
        visDrawCalls++;
        visTris += entry.tris;
      }
    }
  }

  /** Re-enqueue any active column within LOD range that was previously evicted by LRU. */
  function healEvictedNearCamera(camX, camZ) {
    if (!activeColSpans.size) return;
    const reach = Q.lodDistance + 16;
    for (const [ck, span] of activeColSpans) {
      if (readyColumns.has(ck)) continue;
      const dx = span.cx * CHUNK_WORLD_M + 4 - camX;
      const dz = span.cz * CHUNK_WORLD_M + 4 - camZ;
      if (Math.hypot(dx, dz) >= reach) continue;
      for (let cy = span.minCy; cy <= span.maxCy; cy++) {
        const k = chunkKey(span.cx, cy, span.cz);
        if (!builtKeys.has(k)) dirty.add(k);
      }
    }
  }

  function update(cameraPosition, _camera = null, budgetMs = 2.5) {
    if (disposed) return;
    frame++;
    const camX = cameraPosition?.x ?? 0;
    const camZ = cameraPosition?.z ?? 0;

    healEvictedNearCamera(camX, camZ);

    if (dirty.size > 0) {
      const t0 = performance.now();
      const sorted = [];
      for (const key of dirty) {
        const [cx, cy, cz] = parseChunkKey(key);
        const dx = cx * CHUNK_WORLD_M + 4 - camX;
        const dz = cz * CHUNK_WORLD_M + 4 - camZ;
        sorted.push({ key, d2: dx * dx + dz * dz, cy });
      }
      sorted.sort((a, b) => a.d2 - b.d2);

      let built = 0;
      for (let i = 0; i < sorted.length && built < MAX_PER_FRAME; i++) {
        if (built > 0 && performance.now() - t0 >= budgetMs) break;
        buildChunk(sorted[i].key);
        built++;
      }
    }

    evictIfNeeded(camX, camZ);
    updateVisibility(camX, camZ);
    updateMask(camX, camZ);
  }

  function rebuildAllNow(cameraPosition = null) {
    if (disposed) return;
    frame++;
    const camX = cameraPosition?.x ?? sharedUniforms.uCam.value.x ?? 0;
    const camZ = cameraPosition?.z ?? sharedUniforms.uCam.value.z ?? 0;
    for (const [ck, span] of activeColSpans) {
      if (readyColumns.has(ck)) continue;
      for (let cy = span.minCy; cy <= span.maxCy; cy++) {
        const k = chunkKey(span.cx, cy, span.cz);
        if (!builtKeys.has(k)) dirty.add(k);
      }
    }
    const keys = [...dirty];
    for (const key of keys) {
      buildChunk(key);
    }
    updateVisibility(camX, camZ);
    updateMask(camX, camZ);
  }

  function setLighting(rig) {
    if (disposed || rig === litRig) return;
    litRig = rig;
    const nextMat = makeMaterial(rig);
    for (const entry of meshes.values()) {
      entry.mesh.material = nextMat;
    }
    activeMaterial.dispose();
    activeMaterial = nextMat;
  }

  function setQuality(q) {
    if (disposed || !QUALITY[q]) return;
    Q = QUALITY[q];
    maskUniforms.uVoxLod.value = readyColumns.size > 0 ? Q.lodDistance : 0.0;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    for (const entry of meshes.values()) {
      group.remove(entry.mesh);
      entry.mesh.geometry.dispose();
    }
    meshes.clear();
    dirty.clear();
    builtKeys.clear();
    activeColSpans.clear();
    readyColumns.clear();
    surfaceSpanCache.clear();
    activeMaterial.dispose();
    maskTexture.dispose();
    ownedRamp?.dispose();
    maskUniforms.uVoxLod.value = 0.0;
  }

  return {
    group,
    maskUniforms,
    get lodDistance() { return Q.lodDistance; },
    get stats() {
      let totalTris = 0;
      for (const entry of meshes.values()) totalTris += entry.tris;
      return {
        chunks: voxelWorld.stats().chunks,
        meshes: meshes.size,
        tris: totalTris,
        visibleTris: visTris,
        drawCalls: visDrawCalls,
        lastBuildMs,
        avgBuildMs: buildCount ? buildMsSum / buildCount : 0,
        pending: dirty.size,
        activeColumns: activeColSpans.size,
        readyColumns: readyColumns.size,
      };
    },
    update,
    rebuildAllNow,
    setLighting,
    setQuality,
    dispose,
  };
}
