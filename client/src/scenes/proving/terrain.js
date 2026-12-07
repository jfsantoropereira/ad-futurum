// Mars Proving Ground terrain renderer: 100% Stage 1 Mars visual parity.
// Reuses surface.js shaders/textures, voxels.js smooth 0.25 m Surface Nets SDF
// renderer, rocks.js cel-shaded instanced boulders, and gfx/light.js MARS_AC rig
// over the deterministic 64 m x 64 m proving course from shared/terrain/proving-ground.js.
import * as THREE from 'three';
import { createProvingGroundSite, PROVING_BOUNDS, PROVING_ZONES } from '../../../../shared/terrain/proving-ground.js';
import { CHUNK_WORLD_M, VOXEL_M } from '../../../../shared/voxels.js';
import { SURFACE_PARS, SURFACE_MAIN, surfaceTextures, makeColumn, setSurfaceQuality } from '../mars/surface.js';
import { createVoxelRenderer, VOX_MASK_GLSL } from '../mars/voxels.js';
import { createRocks } from '../mars/rocks.js';
import { SKY_GLSL } from '../mars/sky.js';
import { LAMP_GLSL, LAMP_REACH } from '../mars/worked.js';
import { PALETTE } from '../../gfx/toon.js';

const GRID_STEP = 0.25;
const GRID_CELLS = 256; // 64 m / 0.25 m -> 257 x 257 samples
const HALF_EXTENT = 32;
const PAINT_NODES = Math.round(CHUNK_WORLD_M / GRID_STEP) + 1; // 17

const QUALITY = {
  full: { lite: false, aniso: 4 },
  phone: { lite: true, aniso: 2 },
};
const autoQuality = () => (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches ? 'phone' : 'full');

const smooth = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Same 8-step cel-shaded terrain ramp as mars/terrain.js.
let sharedRamp = null;
function terrainRamp() {
  if (sharedRamp) return sharedRamp;
  const v = [0.36, 0.36, 0.36, 0.4, 0.56, 0.7, 0.85, 1.0];
  const data = new Uint8Array(v.length * 4);
  v.forEach((x, i) => data.set([x * 255, x * 255, x * 255, 255], i * 4));
  sharedRamp = new THREE.DataTexture(data, v.length, 1, THREE.RGBAFormat);
  sharedRamp.minFilter = sharedRamp.magFilter = THREE.NearestFilter;
  sharedRamp.needsUpdate = true;
  return sharedRamp;
}

/** Map a shared/terrain material name to surface.js vertex attributes [soil, ice, fresh, aux]. */
function materialToSurfaceAttrs(name, slope) {
  const key = typeof name === 'string' ? name.toLowerCase() : 'regolith';
  switch (key) {
    case 'ice': return [1.0, 1.0, 0.0, 0.16];
    case 'ice_cemented': return [1.15, 0.25, 0.0, 0.05];
    case 'rock': return [1.9, 0.0, 0.0, 0.0];
    case 'dust': return [0.3, 0.0, 0.0, 0.22];
    case 'loose': return [0.95, 0.0, 0.35, 0.0];
    case 'graded': return [1.0, 0.0, 0.2, 0.0];
    case 'paved': return [1.65, 0.0, 0.0, 0.0];
    default: return [slope > 0.42 ? 1.55 : 1.0, 0.0, 0.0, 0.0];
  }
}

/** Gentle surrounding Mars desert relief beyond the 64 m proving track so the horizon feels like Mars. */
function desertRelief(x, z) {
  const d = Math.max(Math.abs(x) - HALF_EXTENT, Math.abs(z) - HALF_EXTENT, 0);
  if (d <= 0) return 0;
  const near = smooth(0, 36, d);
  const far = smooth(90, 950, d);
  const swells =
    Math.sin(x * 0.017 + z * 0.011) * 1.15 +
    Math.cos(x * 0.009 - z * 0.015 + 0.8) * 1.4 +
    Math.sin((x + z) * 0.0045) * 2.2;
  const ridges =
    (Math.sin(x * 0.0024 + 0.5) * Math.cos(z * 0.0021 - 0.3) * 24 +
     Math.sin((x * 0.6 - z * 0.8) * 0.0038 + 1.2) * 14 +
     Math.max(0, Math.sin(x * 0.0014 - z * 0.0018 + 2.1)) * 34);
  return near * swells + far * ridges;
}

/** Build the exact 257x257 (0.25 m) proving track heightfield geometry over [-32, 32]^2. */
function buildTrackGeometry(site, bounds) {
  const minX = bounds?.minX ?? -HALF_EXTENT;
  const minZ = bounds?.minZ ?? -HALF_EXTENT;
  const nx = GRID_CELLS + 1;
  const nz = GRID_CELLS + 1;
  const count = nx * nz;
  const pos = new Float32Array(count * 3);
  const nrm = new Float32Array(count * 3);
  const mat = new Float32Array(count * 4);

  const hGrid = new Float32Array(count);
  for (let j = 0; j < nz; j++) {
    const z = minZ + j * GRID_STEP;
    for (let i = 0; i < nx; i++) {
      const x = minX + i * GRID_STEP;
      const idx = j * nx + i;
      const y = site.virginHeightAt(x, z);
      hGrid[idx] = y;
      pos[idx * 3] = x;
      pos[idx * 3 + 1] = y;
      pos[idx * 3 + 2] = z;
    }
  }

  for (let j = 0; j < nz; j++) {
    const z = minZ + j * GRID_STEP;
    for (let i = 0; i < nx; i++) {
      const x = minX + i * GRID_STEP;
      const idx = j * nx + i;
      const hL = i > 0 ? hGrid[idx - 1] : site.virginHeightAt(x - GRID_STEP, z);
      const hR = i < nx - 1 ? hGrid[idx + 1] : site.virginHeightAt(x + GRID_STEP, z);
      const hD = j > 0 ? hGrid[idx - nx] : site.virginHeightAt(x, z - GRID_STEP);
      const hU = j < nz - 1 ? hGrid[idx + nx] : site.virginHeightAt(x, z + GRID_STEP);
      const dx = (hR - hL) / (2 * GRID_STEP);
      const dz = (hU - hD) / (2 * GRID_STEP);
      const len = Math.hypot(dx, 1, dz);
      nrm[idx * 3] = -dx / len;
      nrm[idx * 3 + 1] = 1 / len;
      nrm[idx * 3 + 2] = -dz / len;

      const slope = Math.hypot(dx, dz);
      const mName = site.materialAt ? site.materialAt(x, z) : 'regolith';
      const [soil, ice, fresh, aux] = materialToSurfaceAttrs(mName, slope);
      mat[idx * 4] = soil;
      mat[idx * 4 + 1] = ice;
      mat[idx * 4 + 2] = fresh;
      mat[idx * 4 + 3] = aux;
    }
  }

  // Exact same diagonal as mars/terrain.js & mars/voxels.js: (i+1, j) to (i, j+1).
  const indices = new Uint32Array(GRID_CELLS * GRID_CELLS * 6);
  let p = 0;
  for (let j = 0; j < GRID_CELLS; j++) {
    for (let i = 0; i < GRID_CELLS; i++) {
      const a = j * nx + i;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      indices[p++] = a; indices[p++] = c; indices[p++] = b;
      indices[p++] = b; indices[p++] = c; indices[p++] = d;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('aMat', new THREE.BufferAttribute(mat, 4));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Seamless Mars desert skirt extending from the [-32, 32] track perimeter out to ~2.5 km.
 * Inner ring matches every 0.25 m track perimeter vertex so there is zero gap or seam.
 */
function buildDesertSkirtGeometry(site) {
  const rings = [32, 33.5, 36.5, 42, 54, 78, 120, 200, 350, 640, 1200, 2500];
  const perSide = GRID_CELLS; // 256 segments per side -> exact 0.25 m match on ring 0
  const ringPts = perSide * 4;
  const numRings = rings.length;
  const totalVerts = numRings * ringPts;

  const pos = new Float32Array(totalVerts * 3);
  const nrm = new Float32Array(totalVerts * 3);
  const mat = new Float32Array(totalVerts * 4);

  const outerHeight = (x, z) => {
    const cx = Math.max(-HALF_EXTENT, Math.min(HALF_EXTENT, x));
    const cz = Math.max(-HALF_EXTENT, Math.min(HALF_EXTENT, z));
    return site.virginHeightAt(cx, cz) + desertRelief(x, z);
  };

  for (let r = 0; r < numRings; r++) {
    const half = rings[r];
    const eps = r === 0 ? GRID_STEP : Math.max(0.5, (half - rings[r - 1]) * 0.25);
    for (let s = 0; s < ringPts; s++) {
      const side = Math.floor(s / perSide);
      const t = (s % perSide) / perSide;
      const u = -half + t * (2 * half);
      let x = 0, z = 0;
      if (side === 0) { x = u; z = -half; }
      else if (side === 1) { x = half; z = u; }
      else if (side === 2) { x = -u; z = half; }
      else { x = -half; z = -u; }

      const y = outerHeight(x, z);
      const dx = (outerHeight(x + eps, z) - outerHeight(x - eps, z)) / (2 * eps);
      const dz = (outerHeight(x, z + eps) - outerHeight(x, z - eps)) / (2 * eps);
      const len = Math.hypot(dx, 1, dz);
      const idx = r * ringPts + s;
      pos[idx * 3] = x; pos[idx * 3 + 1] = y; pos[idx * 3 + 2] = z;
      nrm[idx * 3] = -dx / len; nrm[idx * 3 + 1] = 1 / len; nrm[idx * 3 + 2] = -dz / len;

      const slope = Math.hypot(dx, dz);
      const soil = slope > 0.35 ? 1.7 : (0.85 + 0.25 * Math.sin(x * 0.02 + z * 0.03));
      mat[idx * 4] = soil;
      mat[idx * 4 + 1] = 0.0;
      mat[idx * 4 + 2] = 0.0;
      mat[idx * 4 + 3] = 0.0;
    }
  }

  const indices = new Uint32Array((numRings - 1) * ringPts * 6);
  let p = 0;
  for (let r = 0; r < numRings - 1; r++) {
    const row0 = r * ringPts;
    const row1 = (r + 1) * ringPts;
    for (let s = 0; s < ringPts; s++) {
      const sn = (s + 1) % ringPts;
      const a = row0 + s;
      const b = row0 + sn;
      const c = row1 + s;
      const d = row1 + sn;
      indices[p++] = a; indices[p++] = b; indices[p++] = c;
      indices[p++] = b; indices[p++] = d; indices[p++] = c;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('aMat', new THREE.BufferAttribute(mat, 4));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingSphere();
  return geo;
}

/** Normalize zone definitions (flat or nested) from site.zones / PROVING_ZONES into uniform descriptors. */
export function normalizeZones(rawZones) {
  const list = [];

  function visit(node, fallbackId) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `zone_${i}`));
      return;
    }
    const isLeaf = Array.isArray(node.spawn) || Array.isArray(node.center) || Array.isArray(node.bounds) || (node.bounds && typeof node.bounds === 'object');
    if (!isLeaf) {
      for (const [k, v] of Object.entries(node)) {
        if (v && typeof v === 'object') visit(v, k);
      }
      return;
    }
    const b = node.bounds || node.rect || node;
    let minX = null, maxX = null, minZ = null, maxZ = null;
    if (Array.isArray(b) && b.length >= 4 && b.every(Number.isFinite)) {
      [minX, minZ, maxX, maxZ] = b;
    } else if (b && typeof b === 'object') {
      minX = Number.isFinite(b.minX) ? b.minX : (Array.isArray(b.min) ? b.min[0] : (Number.isFinite(b.x0) ? b.x0 : null));
      maxX = Number.isFinite(b.maxX) ? b.maxX : (Array.isArray(b.max) ? b.max[0] : (Number.isFinite(b.x1) ? b.x1 : null));
      minZ = Number.isFinite(b.minZ) ? b.minZ : (Array.isArray(b.min) ? b.min[1] : (Number.isFinite(b.z0) ? b.z0 : null));
      maxZ = Number.isFinite(b.maxZ) ? b.maxZ : (Array.isArray(b.max) ? b.max[1] : (Number.isFinite(b.z1) ? b.z1 : null));
    }
    const spawn = Array.isArray(node.spawn)
      ? [node.spawn[0], node.spawn.length === 3 ? node.spawn[2] : node.spawn[1]]
      : Array.isArray(node.center)
        ? [node.center[0], node.center.length === 3 ? node.center[2] : node.center[1]]
        : (minX !== null && maxX !== null && minZ !== null && maxZ !== null)
          ? [(minX + maxX) * 0.5, (minZ + maxZ) * 0.5]
          : [0, 0];
    const heading = Number.isFinite(node.heading)
      ? node.heading
      : (Number.isFinite(node.heading_deg) ? node.heading_deg * Math.PI / 180 : 0);
    list.push({
      id: String(node.id || fallbackId || `zone_${list.length}`),
      name: String(node.name || node.label || fallbackId || ''),
      bounds: (minX !== null && maxX !== null && minZ !== null && maxZ !== null)
        ? { minX, maxX, minZ, maxZ }
        : null,
      spawn,
      heading,
    });
  }

  visit(rawZones, null);
  return list;
}

/**
 * Subtle in-world Mars survey markers: ground-hugging perimeter hairlines and
 * low survey stakes marking the 64 m course and each proving zone.
 */
function buildSurveyMarkers(site, zones) {
  const group = new THREE.Group();
  group.name = 'proving-markers';

  const linePts = [];
  const stakePositions = [];
  const lift = 0.035;

  function addPolyline(pts) {
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, z0] = pts[i];
      const [x1, z1] = pts[i + 1];
      const segs = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 1.5));
      for (let s = 0; s < segs; s++) {
        const t0 = s / segs, t1 = (s + 1) / segs;
        const ax = x0 + (x1 - x0) * t0, az = z0 + (z1 - z0) * t0;
        const bx = x0 + (x1 - x0) * t1, bz = z0 + (z1 - z0) * t1;
        linePts.push(ax, site.virginHeightAt(ax, az) + lift, az);
        linePts.push(bx, site.virginHeightAt(bx, bz) + lift, bz);
      }
    }
  }

  function addRect(minX, minZ, maxX, maxZ, withStakes = true) {
    addPolyline([
      [minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ], [minX, minZ],
    ]);
    if (withStakes) {
      stakePositions.push([minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ]);
    }
  }

  // Outer 64 m proving range hairline perimeter (dashed corner ticks via border)
  addRect(-HALF_EXTENT + 0.5, -HALF_EXTENT + 0.5, HALF_EXTENT - 0.5, HALF_EXTENT - 0.5, true);

  // Subtle zone boundaries and spawn crosshairs
  const seenStake = new Set();
  for (const z of zones) {
    if (z.bounds) {
      addRect(z.bounds.minX, z.bounds.minZ, z.bounds.maxX, z.bounds.maxZ, true);
    }
    const [sx, sz] = z.spawn;
    const arm = 1.1;
    addPolyline([[sx - arm, sz], [sx + arm, sz]]);
    addPolyline([[sx, sz - arm], [sx, sz + arm]]);
  }

  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(linePts, 3));
  const lineMat = new THREE.LineBasicMaterial({
    color: PALETTE.ink,
    transparent: true,
    opacity: 0.34,
  });
  const lines = new THREE.LineSegments(lineGeo, lineMat);
  lines.raycast = () => {};
  lines.renderOrder = -1;
  group.add(lines);

  // Deduplicate stake positions so shared corners only get one post
  const uniqueStakes = [];
  for (const [x, z] of stakePositions) {
    const key = `${Math.round(x * 2)},${Math.round(z * 2)}`;
    if (seenStake.has(key)) continue;
    seenStake.add(key);
    uniqueStakes.push([x, z]);
  }

  if (uniqueStakes.length > 0) {
    const postGeo = new THREE.CylinderGeometry(0.022, 0.026, 0.58, 6);
    const capGeo = new THREE.CylinderGeometry(0.027, 0.027, 0.09, 6);
    const postMat = new THREE.MeshToonMaterial({ color: '#d8d3ca' });
    const capMat = new THREE.MeshToonMaterial({ color: PALETTE.accent });

    const posts = new THREE.InstancedMesh(postGeo, postMat, uniqueStakes.length);
    const caps = new THREE.InstancedMesh(capGeo, capMat, uniqueStakes.length);
    const m4 = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scl = new THREE.Vector3(1, 1, 1);

    uniqueStakes.forEach(([x, z], i) => {
      const y = site.virginHeightAt(x, z);
      m4.compose(pos.set(x, y + 0.27, z), quat, scl);
      posts.setMatrixAt(i, m4);
      m4.compose(pos.set(x, y + 0.53, z), quat, scl);
      caps.setMatrixAt(i, m4);
    });
    posts.instanceMatrix.needsUpdate = true;
    caps.instanceMatrix.needsUpdate = true;
    posts.raycast = () => {};
    caps.raycast = () => {};
    group.add(posts, caps);
  }

  return group;
}

/**
 * Creates the Stage-1-parity Mars Proving Ground terrain, SDF dig banks,
 * 3D boulders, and survey markers.
 */
export function createProvingTerrain({ renderer, skyUniforms, quality: optQuality } = {}) {
  const site = createProvingGroundSite();
  const bounds = site.bounds || PROVING_BOUNDS || { minX: -HALF_EXTENT, maxX: HALF_EXTENT, minZ: -HALF_EXTENT, maxZ: HALF_EXTENT };
  const zones = normalizeZones(site.zones || PROVING_ZONES);
  const quality = QUALITY[optQuality] ? optQuality : autoQuality();
  const Q = QUALITY[quality];

  // Stage 1 surface textures (shared Mars noise/pebble/plate pattern + strata column)
  const rockColumn = site.field?.column || makeColumn(1976);
  const tex = renderer ? surfaceTextures(rockColumn, 'proving-ground') : { pat: null, col: null, aniso: 1 };
  if (renderer) setSurfaceQuality(Q.aniso);

  const wind = site.field?.cfg?.wind || [0.85, 0.52];
  const phase = Number.isFinite(site.field?.phase) ? site.field.phase : 12.4;
  const C = (hex) => ({ value: new THREE.Color(hex) });
  const lampU = { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, -1e6, 0, 0)) };
  const workU = { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, -1e6, 0, 0)) };

  // Rich Mars regolith palette + Korolev glacier ice palette so both dig banks read unmistakably.
  const palette = {
    uCDust: '#dc9a6c', uCDustPale: '#eab788', uCRegolith: '#c98155', uCDark: '#93604e',
    uCRock: '#a5654a', uCRockPale: '#d6a57c', uCRockDark: '#6f4234',
    uCPebble: '#66402f', uCFresh: '#b0643f',
    uCStrataPale: '#e6bd92', uCStrataMid: '#c48a62', uCStrataDark: '#955c45',
  };

  const uniforms = {
    uCam: { value: new THREE.Vector3() },
    uLamps: lampU,
    uWork: workU,
    uLampOn: { value: 0 },
    tPat: { value: tex.pat },
    tCol: { value: tex.col },
    uCIce: C('#eef6f9'),
    uCIceBare: C('#c3dceb'),
    uCIceDeep: C('#6f9fc2'),
    uCIceDust: C('#b89a86'),
    uWind: { value: new THREE.Vector4(wind[0], wind[1], 0, Q.aniso) },
    uSurf: { value: new THREE.Vector4(0, phase, 1, 0) },
    uSunGround: { value: new THREE.Vector3(0.5, 0.3, 0.62) },
    uRegOff: { value: new THREE.Vector2(0.18, 0.42) },
  };
  for (const k in palette) uniforms[k] = C(palette[k]);

  // Paint callback for Stage 1 createVoxelRenderer so SDF columns inherit exact virgin surface paint.
  function paintColumn(cx, cz) {
    const n = PAINT_NODES;
    const h = new Float32Array(n * n);
    const soil = new Float32Array(n * n);
    const ice = new Float32Array(n * n);
    const aux = new Float32Array(n * n);
    const x0 = cx * CHUNK_WORLD_M;
    const z0 = cz * CHUNK_WORLD_M;
    for (let j = 0; j < n; j++) {
      const z = z0 + j * GRID_STEP;
      for (let i = 0; i < n; i++) {
        const x = x0 + i * GRID_STEP;
        const q = j * n + i;
        h[q] = site.virginHeightAt(x, z);
        const mName = site.materialAt ? site.materialAt(x, z) : 'regolith';
        const [sVal, iVal, , aVal] = materialToSurfaceAttrs(mName, 0);
        soil[q] = sVal;
        ice[q] = iVal;
        aux[q] = aVal;
      }
    }
    return { h, soil, ice, aux };
  }

  // Snapshot initial SDF dig bank chunks so RESET restores clean proving banks instantly.
  const initialChunks = typeof site.voxels?.chunkEntries === 'function'
    ? site.voxels.chunkEntries().map((c) => site.voxels.exportChunk(c.cx, c.cy, c.cz))
    : [];

  // Stage 1 smooth 0.25 m Surface Nets SDF renderer for regolith + polar ice dig banks.
  const voxelRenderer = createVoxelRenderer({
    voxelWorld: site.voxels,
    polar: true,
    skyUniforms,
    quality,
    terrainUniforms: uniforms,
    terrainRamp: terrainRamp(),
    paintColumn,
    groundAt: (x, z) => site.virginHeightAt(x, z),
    lodLevelAt: () => -1,
  });
  Object.assign(uniforms, voxelRenderer.maskUniforms);

  // Stage 1 3D cel-shaded boulders from site.stones (10-30 cm boulder colliders).
  const rockField = {
    polar: Boolean(site.field?.polar),
    cfg: { wind, tone: [0.18, 0.42] },
    ...(site.field || {}),
  };
  if (!rockField.cfg) rockField.cfg = { wind };
  if (!rockField.cfg.wind) rockField.cfg.wind = wind;

  const rocks = createRocks({
    field: rockField,
    stones: site.stones,
    heightAt: site.heightAt,
    skyUniforms,
    quality,
  });

  // Ground material: exact Stage 1 surface.js toon shader + VOX_MASK_GLSL + rig.patch('ground').
  function makeGroundMaterial(rig) {
    const material = new THREE.MeshToonMaterial({ color: '#ffffff', gradientMap: terrainRamp() });
    material.defines = { ADF_POLAR: '' };
    if (Q.lite) material.defines.ADF_LITE = '';
    material.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, uniforms, skyUniforms || {});
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
          attribute vec4 aMat;
          varying vec3 vShade; varying vec3 vNrm; varying vec4 vMat;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vShade = (modelMatrix * vec4(transformed, 1.0)).xyz;
          vNrm = normalize(mat3(modelMatrix) * objectNormal);
          vMat = aMat;`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          ${rig ? '' : SKY_GLSL}
          uniform vec4 uLamps[8]; uniform vec4 uWork[4]; uniform float uLampOn; uniform vec3 uCam;
          ${VOX_MASK_GLSL}
          #define LAMP_REACH ${LAMP_REACH.toFixed(1)}
          ${LAMP_GLSL}
          ${SURFACE_PARS}`)
        .replace('#include <color_fragment>', `
          if (adfVoxOwned(adfVoxColumn(vShade.xz)) > 0.5) discard;
          ${SURFACE_MAIN}
          diffuseColor.rgb *= gCol;`)
        .replace('#include <normal_fragment_maps>', `
          normal = normalize(mat3(viewMatrix) * normalize(normalize(vNrm) + gTilt));`)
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
            {
              float li = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
              vec3 cold = li * mix(vec3(0.7, 0.86, 1.2), vec3(0.95, 1.0, 1.06), clamp(li * 1.25, 0.0, 1.0));
              cold = max(cold, gIceCol * vec3(0.4, 0.5, 0.74) * (1.0 - uSurf.x));
              outgoingLight = mix(outgoingLight, cold, gIce * 0.88);
            }
            #endif
            ${rig ? 'outgoingLight = adfHaze(outgoingLight, vShade);' : ''}
          }
          #include <opaque_fragment>`);
      if (rig) {
        rig.patch(sh, { kind: 'ground', world: 'vShade', haze: false });
        return;
      }
      if (skyUniforms) {
        sh.fragmentShader = sh.fragmentShader.replace('#include <fog_fragment>', `
          {
            vec3 vd = normalize(vShade - uCam);
            vd.y = max(vd.y, 0.0);
            float fd = uFogDensity * vFogDepth;
            gl_FragColor.rgb = mix(gl_FragColor.rgb, skyColor(normalize(vd)), 1.0 - exp(-fd * fd));
          }`);
      }
    };
    material.customProgramCacheKey = () => `adf-proving-ground-1-${rig ? 'lit' : 'plain'}-${Q.lite ? 'lite' : 'full'}`;
    return material;
  }

  let litRig = null;
  let markersUndo = null;
  let groundMaterial = makeGroundMaterial(null);

  const trackGeo = buildTrackGeometry(site, bounds);
  const skirtGeo = buildDesertSkirtGeometry(site);
  const trackMesh = new THREE.Mesh(trackGeo, groundMaterial);
  trackMesh.name = 'proving-track';
  trackMesh.receiveShadow = true;
  trackMesh.renderOrder = -2;

  const skirtMesh = new THREE.Mesh(skirtGeo, groundMaterial);
  skirtMesh.name = 'proving-skirt';
  skirtMesh.receiveShadow = true;
  skirtMesh.renderOrder = -2;

  const markersGroup = buildSurveyMarkers(site, zones);

  const group = new THREE.Group();
  group.name = 'proving-terrain';
  group.add(trackMesh, skirtMesh, rocks.group, voxelRenderer.group, markersGroup);

  function setLighting(rig) {
    if (rig === litRig) return;
    if (markersUndo) {
      markersUndo(true);
      markersUndo = null;
    }
    litRig = rig;
    const nextMat = makeGroundMaterial(rig);
    trackMesh.material = nextMat;
    skirtMesh.material = nextMat;
    groundMaterial.dispose();
    groundMaterial = nextMat;

    rocks.setLighting(rig);
    voxelRenderer.setLighting(rig);
    if (rig) markersUndo = rig.adopt(markersGroup, { cast: true });
  }

  function warm(camPos) {
    const p = camPos || new THREE.Vector3(0, 8, 16);
    uniforms.uCam.value.copy(p);
    // Mesh all initial SDF dig bank chunks immediately so frame 1 is complete.
    voxelRenderer.rebuildAllNow(p);
    // Scatter all proving boulders immediately.
    const camH = Math.max(2, p.y - site.heightAt(p.x, p.z));
    rocks.update(p, camH);
    if (rocks.pending) {
      rocks.work(Infinity);
      rocks.update(p, camH);
    }
  }

  function update(camPos, sunDir) {
    if (camPos) uniforms.uCam.value.copy(camPos);
    if (sunDir) {
      uniforms.uSunGround.value.set(sunDir.x, sunDir.z, sunDir.y);
    }
    if (skyUniforms?.uNight) {
      uniforms.uSurf.value.x = skyUniforms.uNight.value;
    }
    voxelRenderer.update(camPos || uniforms.uCam.value, null, 3.0);
    if (camPos) {
      const camH = Math.max(1, camPos.y - site.heightAt(camPos.x, camPos.z));
      rocks.update(camPos, camH);
      if (rocks.pending) {
        rocks.work(performance.now() + 3.0);
        rocks.update(camPos, camH);
      }
    }
  }

  /** Apply a live SDF edit received from `/ws/v3/poses/proving_<id>` (`proving_sdf_edit`). */
  function applyEdit(payload) {
    if (!payload || typeof payload !== 'object' || !site.voxels) return false;
    try {
      if (Array.isArray(payload.chunks) && payload.chunks.length > 0) {
        site.voxels.loadChunks(payload.chunks);
        voxelRenderer.update(uniforms.uCam.value, null, 8.0);
        litRig?.invalidate(true);
        return true;
      }
      const edit = payload.edit ?? payload;
      if (!edit || typeof edit !== 'object') return false;
      const op = String(edit.op || 'dig').toLowerCase();
      const spec = { ...edit };
      if (!spec.shape) {
        if (Array.isArray(spec.min) && Array.isArray(spec.max)) spec.shape = 'box';
        else if (Array.isArray(spec.list)) spec.shape = 'voxels';
        else spec.shape = 'sphere';
      }
      if (spec.shape === 'sphere' && Array.isArray(spec.center)) {
        spec.center = [Number(spec.center[0]) || 0, Number(spec.center[1]) || 0, Number(spec.center[2]) || 0];
        spec.radius = Math.max(VOXEL_M * 0.75, Number(spec.radius) || 0.45);
      }
      if (op === 'place' || op === 'union' || op === 'dump') {
        site.voxels.placeRegion(spec);
      } else {
        site.voxels.digRegion(spec);
      }
      voxelRenderer.update(uniforms.uCam.value, null, 8.0);
      litRig?.invalidate(true);
      return true;
    } catch {
      return false;
    }
  }

  /** Restore the proving ground SDF dig banks to their virgin test-course state. */
  function resetVoxels(camPos) {
    if (!site.voxels) return;
    site.voxels.clear();
    if (initialChunks.length > 0) site.voxels.loadChunks(initialChunks);
    voxelRenderer.rebuildAllNow(camPos || uniforms.uCam.value);
    litRig?.invalidate(true);
  }

  function heightAt(x, z) {
    const d = Math.max(Math.abs(x) - HALF_EXTENT, Math.abs(z) - HALF_EXTENT, 0);
    if (d <= 0) return site.heightAt(x, z);
    const cx = Math.max(-HALF_EXTENT, Math.min(HALF_EXTENT, x));
    const cz = Math.max(-HALF_EXTENT, Math.min(HALF_EXTENT, z));
    return site.virginHeightAt(cx, cz) + desertRelief(x, z);
  }

  function dispose() {
    if (markersUndo) {
      markersUndo(true);
      markersUndo = null;
    }
    markersGroup.traverse((obj) => {
      if (obj.isInstancedMesh) obj.dispose();
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
    trackGeo.dispose();
    skirtGeo.dispose();
    groundMaterial.dispose();
    rocks.dispose();
    voxelRenderer.dispose();
  }

  return {
    site,
    bounds,
    zones,
    group,
    voxelRenderer,
    rocks,
    heightAt,
    virginHeightAt: site.virginHeightAt,
    materialAt: site.materialAt,
    setLighting,
    warm,
    update,
    applyEdit,
    resetVoxels,
    dispose,
  };
}
