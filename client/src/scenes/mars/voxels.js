// Edited ground, drawn from the smooth 0.25 m signed-distance field of
// shared/voxels.js. Each 4 m chunk is cut into triangles by the shared Surface
// Nets mesher (shared/terrain/sdf-mesher.js, through voxelMesher.js) and
// painted with the very fragment code the heightfield uses (surface.js), with
// the heightfield's own per-node paint (soil, ice, drift) handed over by
// terrain.js, so a pit's untouched rim is the ground next to it, pixel for
// pixel, and only the cut itself shows its material.
//
// Ownership is per 4 m column. A 512 x 512 mask texture (one texel per column,
// a 2048 m window that recentres on the camera) says which columns the SDF
// mesh draws; within lodDistance of the camera the heightfield discards those
// columns and the SDF mesh discards every other one (adfVoxOwned(), shared by
// both shaders, so the two are exact complements). Beyond lodDistance the
// heightfield draws everything, with the SDF top surface copied into its dig
// layer by terrain.js. A column is only handed to the SDF mesh once every
// chunk of its vertical span (the virgin surface span plus every edited chunk,
// existing or not) is meshed, and only where terrain.js holds the heightfield
// round it at L = 0 (the `pins`), so the edges the two share are the same
// 0.25 m lattice.
//
// Draw calls: chunk meshes are merged per 16 m block (4 x 4 columns).
import * as THREE from 'three';
import { CHUNK_WORLD_M, CHUNK_SIZE, VOXEL_M, SDF_BAND_M, SDF_SCALE, quantizeSdf, chunkKey, columnKey } from '../../../../shared/voxels.js';
import { meshChunk, VOXEL_COLORS } from './voxelMesher.js';
import { SKY_GLSL } from './sky.js';
import { SURFACE_PARS, SURFACE_MAIN, COL_M, COL_UNITS } from './surface.js';
import { LAMP_GLSL, LAMP_REACH } from './worked.js';

export const MASK_SIZE = 512;
const MASK_HALF = MASK_SIZE >> 1;
// The window is 2048 m; recentre well before the LOD circle reaches its edge.
const MASK_RECENTER_M = 512;
const BLOCK = 4;                       // columns per block edge
const NODES = 17;                      // paint nodes per column edge (0.25 m, both ends)
const MAX_PER_FRAME = 8;
// Columns this far past lodDistance are meshed ahead, so the hand-off
// at the LOD circle finds the SDF mesh and the L = 0 ground already there.
const AHEAD_M = 24;
// Meshes of columns further than this past lodDistance are let go.
const KEEP_M = 96;

// lodDistance: how far the SDF mesh draws edited ground (beyond it, the heightfield with the SDF's
// top surface). pins: how many boxes of edited ground the heightfield keeps at level 0, nearest
// first; each costs it the box plus about 22 m round it (its morph range) in 4 m quarters, so
// they are few. pinSpan: the largest box, m.
// pinNear: pins only round shown columns within this distance of the camera (m, 3D). On gentle
// ground that is about where the heightfield is level 0 anyway, so a pin changes nothing that shows;
// further off the seams are fitted to the drawn ground and the skirts close the rest. pinNearSteep:
// the same for a column on a cliff, where a coarser level stands metres off the fine one and only
// a pin keeps the two faces together (and where the ground has no ripples for a pin to change).
const STEEP_RELIEF_M = 3;
const QUALITY = {
  full: { lodDistance: 200, pins: 3, pinSpan: 48, pinNear: 16, pinNearSteep: 60, lite: false },
  phone: { lodDistance: 120, pins: 2, pinSpan: 40, pinNear: 14, pinNearSteep: 45, lite: true },
};

/**
 * GLSL: 1 where the SDF mesh owns the column `col` (integer column index), 0
 * where the heightfield does. Needs uCam declared before it. terrain.js and
 * this file both use it, so ownership never overlaps and never leaves a gap.
 */
export const VOX_MASK_GLSL = /* glsl */ `
uniform sampler2D tVoxMask; uniform vec2 uVoxMaskOrigin; uniform float uVoxLod;
// The column a ground point belongs to. A chunk's Surface Nets mesh runs from the
// vertex of the cell before its first sample to that of its last cell, so the
// line between two columns is half a cell (0.125 m) before the chunk boundary.
vec2 adfVoxColumn(vec2 xz) { return floor((xz + ${(0.125).toFixed(3)}) / ${CHUNK_WORLD_M.toFixed(2)}); }
float adfVoxOwned(vec2 col) {
  if (!(uVoxLod > 0.0)) return 0.0;
  if (length((col + 0.5) * ${CHUNK_WORLD_M.toFixed(2)} - uCam.xz) >= uVoxLod) return 0.0;
  vec2 idx = col - uVoxMaskOrigin;
  if (idx.x < 0.0 || idx.y < 0.0 || idx.x >= ${MASK_SIZE}.0 || idx.y >= ${MASK_SIZE}.0) return 0.0;
  return step(0.5, texture2D(tVoxMask, (idx + 0.5) / ${MASK_SIZE}.0).r);
}
`;

// VOXEL_MAT ids (shared/voxels.js): 2 DUST, 3 LOOSE, 4 REGOLITH, 5 ROCK, 6 ICE,
// 7 ICE_CEMENTED, 8 GRADED, 9 PAVED, 10-12 ORE_*, 13 CONCRETE.
// What a cut face of each material is painted as, in surface.js's terms:
// soil (0 dust .. 1 regolith .. 2 rock), ice (0..1), fresh (at least).
const MAT_PAINT = [
  [1, 0, 0], [1, 0, 0],
  [0.15, 0, 0.3],   // DUST
  [1, 0, 1],        // LOOSE: spoil
  [1, 0, 0],        // REGOLITH
  [2, 0, 0],        // ROCK
  [1, 1, 0],        // ICE
  [1.1, 0, 0],      // ICE_CEMENTED
  [1, 0, 0.5],      // GRADED
  [1.6, 0, 0],      // PAVED
  [1, 0, 0.6], [1, 0, 0.6], [1, 0, 0.6],   // ORE_*
  [1.6, 0, 0],      // CONCRETE
  [1, 0, 0], [1, 0, 0],
];
// How far skirts hang below the mesh's open edge: enough for the step between the
// heightfield's triangles and the SDF's on a cliff face (a 0.125 m misfit at 80 degrees is 0.7 m).
const SKIRT_DEPTH_M = 1.5;
// A shown column keeps its pin this far past lodDistance (no flicker on the line), m.
const PIN_HOLD_M = 8;
// How far the SDF mesh reaches past the column line onto heightfield ground, m.
const SEAM_OVERLAP = 0.04;
// Made things and ores keep their own colour over the paint (ids from here up).
const TINT_FROM = 9;

const smooth = (a, b, x) => { let t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };

function parseKey(key) {
  const i1 = key.indexOf(',');
  const i2 = key.indexOf(',', i1 + 1);
  if (i2 < 0) return [Number(key.slice(0, i1)), Number(key.slice(i1 + 1))];
  return [Number(key.slice(0, i1)), Number(key.slice(i1 + 1, i2)), Number(key.slice(i2 + 1))];
}

/**
 * The virgin paint of a column when terrain.js cannot give it (tests, tools):
 * regolith everywhere, heights from the world.
 */
function fallbackPaint(voxelWorld) {
  return (cx, cz) => {
    const n = NODES * NODES, h = new Float32Array(n), soil = new Float32Array(n).fill(1), ice = new Float32Array(n), aux = new Float32Array(n);
    for (let j = 0; j < NODES; j++) for (let i = 0; i < NODES; i++) h[j * NODES + i] = voxelWorld.virginHeightAt(cx * CHUNK_WORLD_M + i * 0.25, cz * CHUNK_WORLD_M + j * 0.25);
    return { h, soil, ice, aux };
  };
}

/**
 * Creates the renderer for the edited ground of a `createVoxelWorld` instance.
 *   paintColumn(cx, cz) -> { h, soil, ice, aux }: Float32Array(17 * 17) each, the
 *   heightfield's virgin height and paint at the column's 0.25 m nodes
 *   (rows +Z, columns +X, both ends included). terrain.js supplies it.
 *   groundAt(x, z, band?) -> the heightfield's height as drawn (dig layer included): what a seam
 *   meets. With band >= 0: the highest of the level surfaces the heightfield may morph between
 *   round level `band`. lodLevelAt(distance) -> that level for ground this far from the eye.
 */
export function createVoxelRenderer({
  voxelWorld,
  polar = false,
  skyUniforms = null,
  quality = 'full',
  terrainUniforms = null,
  terrainRamp = null,
  paintColumn = null,
  groundAt = null,
  lodLevelAt = null,
}) {
  let Q = QUALITY[quality] || QUALITY.full;
  let disposed = false;
  let frame = 0;
  const paintOf = paintColumn || fallbackPaint(voxelWorld);
  const groundOf = groundAt || ((x, z) => voxelWorld.virginHeightAt(x, z));
  // Which level of detail the heightfield gives ground this far from the eye (terrain.js), or null.
  const levelOf = lodLevelAt || (() => -1);
  const lastCam = { x: 0, y: 0, z: 0 };
  /** -1 where the ground round the column is pinned at level 0, else the heightfield's level there. */
  function bandFor(c) {
    const d3 = Math.hypot(colDist(c, lastCam.x, lastCam.z), lastCam.y - c.h);
    if (pinned.has(c.key)) return -1;
    return levelOf(d3);
  }

  const group = new THREE.Group();
  group.name = 'voxels';

  // columnKey -> { cx, cz, minCy, maxCy }: every column with edits, and its full vertical span.
  const cols = new Map();
  // chunkKey -> derived mesh arrays (or EMPTY). Stale entries stay until re-meshed so nothing blinks.
  const chunkRes = new Map();
  const EMPTY = { empty: true };
  const dirty = new Set();              // chunk keys waiting to be (re)meshed
  const failed = new Set();             // chunk keys the mesher threw on, until they change
  // blockKey -> { bx, bz, mesh, cols: Set(columnKey) drawn by its geometry, dirty }
  const blocks = new Map();
  const surfaceSpanCache = new Map();
  const paintCache = new Map();

  // ---- mask texture
  const maskData = new Uint8Array(MASK_SIZE * MASK_SIZE);
  const maskTexture = new THREE.DataTexture(maskData, MASK_SIZE, MASK_SIZE, THREE.RedFormat, THREE.UnsignedByteType);
  maskTexture.minFilter = maskTexture.magFilter = THREE.NearestFilter;
  maskTexture.wrapS = maskTexture.wrapT = THREE.ClampToEdgeWrapping;
  maskTexture.generateMipmaps = false;
  maskTexture.flipY = false;
  maskTexture.needsUpdate = true;
  const maskOrigin = new THREE.Vector2(-MASK_HALF, -MASK_HALF);
  let maskInitialized = false;
  let maskDirty = false;
  let shown = new Set();               // columns the mask hands to the SDF mesh
  let expected = new Set();            // columns it is to draw (in reach, not failing): skirts face the rest
  const maskUniforms = {
    tVoxMask: { value: maskTexture },
    uVoxMaskOrigin: { value: maskOrigin },
    uVoxLod: { value: 0.0 },
  };
  // Boxes [x0, z0, x1, z1] (m) round the shown columns, one chunk ring included:
  // terrain.js keeps its ground at L = 0, unmorphed, inside them.
  let pins = [];
  let pinsVersion = 0;

  const sharedUniforms = terrainUniforms || {
    uLamps: { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, -1e6, 0, 0)) },
    uWork: { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, -1e6, 0, 0)) },
    uLampOn: { value: 0 },
    uCam: { value: new THREE.Vector3() },
    uSurf: { value: new THREE.Vector4(0, 0, 1, 0) },
  };
  const palette = VOXEL_COLORS[polar ? 'polar' : 'equatorial'];

  let ownedRamp = null;
  function rampTexture() {
    if (terrainRamp) return terrainRamp;
    if (ownedRamp) return ownedRamp;
    const v = [0.36, 0.36, 0.36, 0.4, 0.56, 0.7, 0.85, 1.0];
    const data = new Uint8Array(v.length * 4);
    v.forEach((x, i) => data.set([x * 255, x * 255, x * 255, 255], i * 4));
    ownedRamp = new THREE.DataTexture(data, v.length, 1, THREE.RGBAFormat);
    ownedRamp.minFilter = ownedRamp.magFilter = THREE.NearestFilter;
    ownedRamp.needsUpdate = true;
    return ownedRamp;
  }

  // ---- material: the heightfield's own paint and light (terrain.js makeMaterial), on a free mesh.
  function makeMaterial(rig) {
    const lite = Q.lite;
    const material = new THREE.MeshToonMaterial({ color: '#ffffff', gradientMap: rampTexture() });
    // Where the SDF mesh laps a few centimetres over the heightfield at a seam, it wins the depth
    // test instead of fighting it (a dotted line where the two differ, on a cliff).
    material.polygonOffset = true; material.polygonOffsetFactor = -1; material.polygonOffsetUnits = -2;
    material.defines = {};
    if (polar) material.defines.ADF_POLAR = '';
    if (lite) material.defines.ADF_LITE = '';
    material.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, sharedUniforms, maskUniforms, skyUniforms || {});
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
          attribute vec4 aPaint; attribute vec2 aCol; attribute vec2 aMatW; attribute vec3 aTint; attribute float aAo;
          varying vec3 vShade; varying vec3 vNrm; varying vec4 vMat;
          varying vec2 vCol; varying vec2 vMatW; varying vec3 vTint; varying float vAo;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vShade = (modelMatrix * vec4(transformed, 1.0)).xyz;
          vNrm = normalize(mat3(modelMatrix) * objectNormal);
          vMat = aPaint; vCol = aCol; vMatW = aMatW; vTint = aTint; vAo = aAo;`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          ${rig ? '' : SKY_GLSL}
          uniform vec4 uLamps[8]; uniform vec4 uWork[4]; uniform float uLampOn; uniform vec3 uCam;
          ${VOX_MASK_GLSL}
          #define LAMP_REACH ${LAMP_REACH.toFixed(1)}
          ${LAMP_GLSL}
          ${SURFACE_PARS}
          varying vec2 vCol; varying vec2 vMatW; varying vec3 vTint; varying float vAo;`)
        .replace('#include <color_fragment>', `
          // Drawn only where the heightfield is not (the same test, the other way round).
          vec2 ownCol = floor(vCol + 0.5);
          if (adfVoxOwned(ownCol) < 0.5) discard;
          {
            // Nor past the column's edge onto heightfield ground (skirts hang on that edge and stay).
            vec2 at = adfVoxColumn(vShade.xz + clamp((ownCol + 0.5) * ${CHUNK_WORLD_M.toFixed(2)} - 0.125 - vShade.xz, -${(SEAM_OVERLAP + 0.02).toFixed(2)}, ${(SEAM_OVERLAP + 0.02).toFixed(2)}));
            if (vMatW.y < 1.5 && any(notEqual(at, ownCol)) && adfVoxOwned(at) < 0.5) discard;
          }
          ${SURFACE_MAIN}
          {
            // A cut wall shows the beds it was cut through, in level bands by world height: the
            // column of layers the cliffs are painted from (tCol, bedShift), read as surface.js reads
            // it. On a wall that stands straight up the ground's patterns, read across the ground,
            // only run down it in streaks; the beds go over them.
            float cutK = fract(vMatW.y);
            // (A hard edge, one pixel soft, like every other edge of the paint.)
            float wallK = gStep(0.5, cutK) * (1.0 - gStep(0.55, abs(normalize(vNrm).y)));
            // (Every derivative before any branch, as surface.js does: inside one they are undefined.)
            float sy = (vShade.y + uSurf.y + bedShift(vShade.xz)) / ${COL_M.toFixed(1)};
            float lodC = log2(max(fwidth(sy) * 256.0, 1.0));
            float tb = sy * ${COL_UNITS * 3}.0, kb = 1.0 - smoothstep(0.25, 0.6, fwidth(tb));
            if (wallK > 0.0) {
              vec3 st;
              if (vMat.y > 0.5) {
                vec4 ib = COL(vec2(sy * 0.8 + 0.31, 0.625), lodC);
                st = ib.r < 0.15 ? uCIceDust : (ib.r < 0.7 ? uCIceBare : uCIce);
                st = mix(st, uCIceDeep, ib.b * 0.45);
                st *= 1.0 - 0.06 * step(0.5, fract(tb)) * kb;
              } else {
                vec4 beds = COL(vec2(sy, 0.125), lodC);
                st = beds.r < 0.36 ? uCStrataDark : (beds.r < 0.7 ? uCStrataMid : uCStrataPale);
                st *= 1.0 - 0.09 * step(0.5, fract(tb)) * kb;
                st = mix(st, uCStrataDark * 0.55, beds.b * 0.85);
              }
              float sl = dot(st, vec3(0.3, 0.59, 0.11));
              st = mix(st, vec3(0.5, 0.63, 1.0) * clamp(0.25 + 1.15 * (0.56 + (sl - 0.56) * 1.9), 0.2, 1.45), uSurf.x * 0.82);
              gCol = mix(gCol, st, 0.8 * wallK);
            }
          }
          {
            // Made things and ores keep their colour, cooled at night as the ground is. The colour
            // and its weight come per vertex, so a boundary blends between the two real materials.
            float tintK = clamp(vMatW.x, 0.0, 1.0);
            if (tintK > 0.0) {
              vec3 t = vTint;
              float tl = dot(t, vec3(0.3, 0.59, 0.11));
              t = mix(t, vec3(0.5, 0.63, 1.0) * clamp(0.25 + 1.15 * (0.56 + (tl - 0.56) * 1.9), 0.2, 1.45), uSurf.x * 0.82);
              gCol = mix(gCol, t, 0.85 * tintK);
            }
            // Deep creases (an undercut, the back of a tunnel) gather a little shade; open ground none.
            gCol *= mix(0.8, 1.0, smoothstep(0.35, 0.95, clamp(vAo, 0.0, 1.0)));
          }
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
      if (rig) { rig.patch(sh, { kind: 'ground', world: 'vShade', haze: false }); return; }
      if (skyUniforms) {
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
    material.customProgramCacheKey = () => `adf-mars-sdf-3-${rig ? 'lit' : 'plain'}-${polar ? 'p' : 'e'}-${lite ? 'lite' : 'full'}-${skyUniforms ? 'sky' : 'nosky'}`;
    return material;
  }

  let litRig = null;
  let activeMaterial = makeMaterial(null);

  // ---- spans
  /** Chunk rows the virgin surface of a 4 m column passes through (corners and middle sampled). */
  function surfaceSpan(cx, cz) {
    const ck = columnKey(cx, cz);
    let s = surfaceSpanCache.get(ck);
    if (s) return s;
    const x0 = cx * CHUNK_WORLD_M, z0 = cz * CHUNK_WORLD_M, half = CHUNK_WORLD_M / 2;
    let lo = Infinity, hi = -Infinity;
    for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
      const h = voxelWorld.virginHeightAt(x0 + i * half, z0 + j * half);
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
    // (the mesher's padding and skirts reach a little past the surface either way)
    s = { minCy: Math.floor((lo - 1.0) / CHUNK_WORLD_M), maxCy: Math.floor((hi + 0.5) / CHUNK_WORLD_M), h: (lo + hi) / 2, relief: hi - lo };
    if (surfaceSpanCache.size >= 8192) surfaceSpanCache.delete(surfaceSpanCache.keys().next().value);
    surfaceSpanCache.set(ck, s);
    return s;
  }

  function paintFor(cx, cz) {
    const ck = columnKey(cx, cz);
    let p = paintCache.get(ck);
    if (p) { paintCache.delete(ck); paintCache.set(ck, p); return p; }
    p = paintOf(cx, cz);
    if (paintCache.size >= 1024) paintCache.delete(paintCache.keys().next().value);
    paintCache.set(ck, p);
    return p;
  }

  const blockKeyOf = (cx, cz) => columnKey(Math.floor(cx / BLOCK), Math.floor(cz / BLOCK));
  function markBlock(cx, cz) {
    const bk = blockKeyOf(cx, cz);
    let b = blocks.get(bk);
    if (!b) { b = { bx: Math.floor(cx / BLOCK), bz: Math.floor(cz / BLOCK), mesh: null, cols: new Set(), dirty: true }; blocks.set(bk, b); }
    b.dirty = true;
  }

  /** A column's chunk keys, bottom up (kept on the column: no strings built every frame). */
  function setSpan(c, minCy, maxCy) {
    c.minCy = minCy; c.maxCy = maxCy;
    c.keys = [];
    for (let cy = minCy; cy <= maxCy; cy++) c.keys.push(chunkKey(c.cx, cy, c.cz));
  }
  function dirtyColumn(cx, cz) {
    const c = cols.get(columnKey(cx, cz));
    if (!c) return;
    for (const k of c.keys) { dirty.add(k); failed.delete(k); }
  }
  /** Sides (bits -x, +x, -z, +z) of the column that face ground the heightfield draws, given `sdf`. */
  function skirtMask(cx, cz, sdf) {
    return (sdf.has(columnKey(cx - 1, cz)) ? 0 : 1) | (sdf.has(columnKey(cx + 1, cz)) ? 0 : 2)
      | (sdf.has(columnKey(cx, cz - 1)) ? 0 : 4) | (sdf.has(columnKey(cx, cz + 1)) ? 0 : 8);
  }
  function dirtyChunk(cx, cy, cz) {
    const c = cols.get(columnKey(cx, cz));
    if (c && cy >= c.minCy && cy <= c.maxCy) { const k = chunkKey(cx, cy, cz); dirty.add(k); failed.delete(k); }
  }
  function dropChunk(key) {
    chunkRes.delete(key);
    dirty.delete(key);
    failed.delete(key);
  }

  /** Keeps `cols` equal to the world's edited columns (with their spans) and queues what must be meshed again. */
  function handleWorldChange(touchedKeys) {
    if (disposed) return;
    const now = new Map();
    for (const col of voxelWorld.activeColumns()) now.set(columnKey(col.cx, col.cz), col);
    const refresh = new Set();
    for (const [ck, old] of cols) {
      if (now.has(ck)) continue;
      for (const k of old.keys) dropChunk(k);
      cols.delete(ck);
      markBlock(old.cx, old.cz);
      // The neighbours now face the heightfield on that side: they need their skirts.
      refresh.add(columnKey(old.cx - 1, old.cz)); refresh.add(columnKey(old.cx + 1, old.cz));
      refresh.add(columnKey(old.cx, old.cz - 1)); refresh.add(columnKey(old.cx, old.cz + 1));
    }
    for (const [ck, col] of now) {
      const surf = surfaceSpan(col.cx, col.cz);
      // One row below the lowest edit: a cut down to a chunk's floor puts its face in the cell under it.
      const minCy = Math.min(col.minCy - 1, surf.minCy);
      const maxCy = Math.max(col.maxCy, surf.maxCy);
      const prev = cols.get(ck);
      if (!prev) {
        const c = { key: ck, cx: col.cx, cz: col.cz, h: surf.h, steep: surf.relief > STEEP_RELIEF_M };
        setSpan(c, minCy, maxCy);
        cols.set(ck, c);
        dirtyColumn(col.cx, col.cz);
        refresh.add(columnKey(col.cx - 1, col.cz)); refresh.add(columnKey(col.cx + 1, col.cz));
        refresh.add(columnKey(col.cx, col.cz - 1)); refresh.add(columnKey(col.cx, col.cz + 1));
        markBlock(col.cx, col.cz);
      } else if (prev.minCy !== minCy || prev.maxCy !== maxCy) {
        for (let cy = prev.minCy; cy <= prev.maxCy; cy++) if (cy < minCy || cy > maxCy) dropChunk(chunkKey(col.cx, cy, col.cz));
        setSpan(prev, minCy, maxCy);
        for (const k of prev.keys) if (!chunkRes.has(k)) dirty.add(k);
        markBlock(col.cx, col.cz);
      }
    }
    if (touchedKeys) {
      // A chunk's mesh reads one sample past each face (and its normals one more): the ring round it is stale too.
      for (const key of touchedKeys) {
        const [cx, cy, cz] = parseKey(key);
        for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) dirtyChunk(cx + dx, cy + dy, cz + dz);
      }
    } else {
      for (const c of cols.values()) dirtyColumn(c.cx, c.cz);
    }
    for (const ck of refresh) {
      const [cx, cz] = parseKey(ck);
      dirtyColumn(cx, cz);
    }
  }

  const unsubscribe = voxelWorld.onChange(handleWorldChange);
  if (voxelWorld.activeColumns().length > 0) handleWorldChange(null);

  // ---- meshing
  let lastBuildMs = 0, buildMsSum = 0, buildCount = 0;

  /**
   * Meshes one chunk and works out what the shader needs per vertex: the
   * heightfield's paint at that point, blended toward the material's own
   * paint as the face leaves the virgin surface, and "fresh" exactly as the
   * dig layer works it out (from the height moved), so the rim of a pit
   * matches the heightfield beside it.
   */
  let fullMsSum = 0, fullCount = 0;
  function buildChunk(key) {
    const tb = performance.now();
    const ms = buildChunkInner(key);
    fullMsSum += performance.now() - tb; fullCount++;
    return ms;
  }
  function buildChunkInner(key) {
    dirty.delete(key);
    const [cx, cy, cz] = parseKey(key);
    const col = cols.get(columnKey(cx, cz));
    if (!col || cy < col.minCy || cy > col.maxCy) { chunkRes.delete(key); return 0; }
    // The heightfield level band the seams are fitted to (-1: pinned, level 0 exactly).
    if (col.band === undefined) col.band = bandFor(col);
    const band = col.band;
    // Skirts on every side the heightfield draws: an unedited neighbour, or an edited one the SDF
    // mesh will not draw (out of reach, or failing). Judged against the columns the SDF mesh is to
    // draw, not the ones it draws this frame, so a patch being filled in is not meshed again and again.
    const mask = skirtMask(cx, cz, expected);
    col.skirts = mask;
    const skirts = { negX: !!(mask & 1), posX: !!(mask & 2), negZ: !!(mask & 4), posZ: !!(mask & 8) };
    let res;
    try {
      res = meshChunk(voxelWorld, cx, cy, cz, { polar, skirts, skirtDepth: SKIRT_DEPTH_M });
    } catch {
      // Not again every frame: it waits for its next change. Its column stays with the heightfield.
      failed.add(key);
      return 0;
    }
    const ms = Number.isFinite(res?.buildMs) ? res.buildMs : 0;
    lastBuildMs = ms; buildMsSum += ms; buildCount++;
    markBlock(cx, cz);
    if (!res || res.empty || !res.vertexCount || !res.indexCount) { chunkRes.set(key, EMPTY); return ms; }

    // Skirt triangles (after surfaceIndexCount) get their own copies of the vertices they share
    // with the surface, flagged, so the shader can let them stand on the column's edge; and they
    // are drawn from both sides, so a slit at the seam shows ground from inside the cut as well.
    let pos = res.positions, nrm = res.normals, mats = res.materials, ao = res.ao, indices = res.indices, n = res.vertexCount;
    const sic = Number.isFinite(res.surfaceIndexCount) ? res.surfaceIndexCount : res.indexCount;
    let skirtFrom = n, srcOf = null;
    if (sic < res.indexCount) {
      const map = new Map(), extra = [];
      indices = Uint32Array.from(res.indices);
      for (let i = sic; i < res.indexCount; i++) {
        const v = indices[i];
        let c = map.get(v);
        if (c === undefined) { c = n + extra.length; extra.push(v); map.set(v, c); }
        indices[i] = c;
      }
      // A curtain hung from the lip of an overhang would hang in the air under it: only edges of
      // ground that faces up at least a little get one.
      const lip = (c) => c >= n && res.normals[extra[c - n] * 3 + 1] < -0.1;
      const keep = [];
      for (let i = sic; i < res.indexCount; i += 3) if (!lip(indices[i]) && !lip(indices[i + 1]) && !lip(indices[i + 2])) keep.push(i);
      const both = new Uint32Array(sic + keep.length * 6);
      both.set(indices.subarray(0, sic));
      let o = sic;
      for (const i of keep) { both[o++] = indices[i]; both[o++] = indices[i + 1]; both[o++] = indices[i + 2]; }
      for (const i of keep) { both[o++] = indices[i]; both[o++] = indices[i + 2]; both[o++] = indices[i + 1]; }
      indices = both;
      const m = n + extra.length;
      const P2 = new Float32Array(m * 3), N2 = new Float32Array(m * 3), M2 = new Uint8Array(m), A2 = new Float32Array(m);
      P2.set(pos.subarray(0, n * 3)); N2.set(nrm.subarray(0, n * 3)); if (mats) M2.set(mats.subarray(0, n)); if (ao) A2.set(ao.subarray(0, n));
      extra.forEach((v, k) => {
        const t = (n + k) * 3;
        P2[t] = pos[v * 3]; P2[t + 1] = pos[v * 3 + 1]; P2[t + 2] = pos[v * 3 + 2];
        N2[t] = nrm[v * 3]; N2[t + 1] = nrm[v * 3 + 1]; N2[t + 2] = nrm[v * 3 + 2];
        M2[n + k] = mats ? mats[v] : 4; A2[n + k] = ao ? ao[v] : 1;
      });
      skirtFrom = n;
      srcOf = Int32Array.from(extra);
      pos = P2; nrm = N2; mats = M2; ao = A2; n = m;
    }
    const [ox, oy, oz] = res.origin;
    const paint = paintFor(cx, cz);
    const x0 = cx * CHUNK_WORLD_M, z0 = cz * CHUNK_WORLD_M;
    const aPaint = new Float32Array(n * 4), aMatW = new Float32Array(n * 2), aCol = new Float32Array(n * 2), aTint = new Float32Array(n * 3);
    // How far the field round each vertex has moved from the virgin ground (m): 0 on untouched
    // ground however steep (a cliff is not a cut), about the depth of the cut in a pit.
    const moved = movedField(cx, cy, cz);
    const dvs = new Float32Array(n);
    if (moved) for (let v = 0; v < skirtFrom; v++) dvs[v] = movedAt(moved, pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
    const onSurface = new Uint8Array(skirtFrom);
    for (let i = 0; i < sic; i++) onSurface[indices[i]] = 1;
    // Where each curtain foot hangs from (the mesher drops it straight down from a surface vertex).
    const footTop = new Map();
    if (skirtFrom < n) {
      const at = new Map(), key = (x, y, z) => `${Math.round(x * 512)},${Math.round(y * 512)},${Math.round(z * 512)}`;
      for (let v = 0; v < skirtFrom; v++) if (onSurface[v]) at.set(key(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]), v);
      for (let v = skirtFrom; v < n; v++) {
        const src = srcOf[v - skirtFrom];
        if (onSurface[src]) continue;
        const top = at.get(key(pos[src * 3], pos[src * 3 + 1] + SKIRT_DEPTH_M, pos[src * 3 + 2]));
        if (top !== undefined) footTop.set(v, top);
      }
    }

    // Untouched ground is put on the heightfield's own triangles. On gentle ground the two agree
    // to millimetres anyway; on a cliff the field (a vertical distance, clamped to its band) puts
    // the face up to half a cell off, which would show as a slit at a seam and a wobble in the paint.
    // On a side the heightfield draws, the outermost cell's vertices also go onto the line the
    // two share (half a cell inside the chunk edge: adfVoxColumn), a few centimetres past it, so
    // the two overlap by a sliver of the same ground instead of parting by a sub-pixel slit.
    const CW = CHUNK_WORLD_M, HALF = 0.125 + SEAM_OVERLAP, vh = (x, z) => voxelWorld.virginHeightAt(x, z);
    const seamX = (lx) => (skirts.negX && lx < 0 ? -HALF : skirts.posX && lx > CW - 0.25 ? CW - 0.25 + HALF : null);
    const seamZ = (lz) => (skirts.negZ && lz < 0 ? -HALF : skirts.posZ && lz > CW - 0.25 ? CW - 0.25 + HALF : null);
    const before = new Map();
    for (let v = 0; v < skirtFrom; v++) {
      if (!onSurface[v]) continue;
      const t = v * 3, sx = seamX(pos[t]), sz = seamZ(pos[t + 2]);
      if (sx !== null) pos[t] = sx;
      if (sz !== null) pos[t + 2] = sz;
      const seam = sx !== null || sz !== null;
      if (dvs[v] > 0.005 || (!seam && nrm[t + 1] > 0.8)) continue;
      before.set(v, [pos[t], pos[t + 1], pos[t + 2], nrm[t], nrm[t + 1], nrm[t + 2]]);
      // Newton steps along the heightfield's gradient (kept in the seam's plane at a seam).
      // (At a seam the target is the heightfield as drawn, which an edited neighbour's top surface
      // may have moved; inside, the virgin ground: a pile far above must not pull buried ground up.)
      const hf = seam ? groundOf : vh;
      let px = pos[t] + ox, py = pos[t + 1] + oy, pz = pos[t + 2] + oz, hx = 0, hz = 0, F = 1;
      for (let it = 0; it < 4; it++) {
        const e = 0.01, h = hf(px, pz);
        hx = (hf(px + e, pz) - hf(px - e, pz)) / (2 * e); hz = (hf(px, pz + e) - hf(px, pz - e)) / (2 * e);
        F = py - h;
        if (Math.abs(F) < 5e-4) break;
        const gx = sx !== null ? 0 : -hx, gz = sz !== null ? 0 : -hz, g2 = gx * gx + 1 + gz * gz;
        px -= F * gx / g2; py -= F / g2; pz -= F * gz / g2;
      }
      const shift = Math.hypot(px - ox - pos[t], py - oy - pos[t + 1], pz - oz - pos[t + 2]);
      if (Math.abs(F) > 0.01 || shift > 0.35) continue;
      if (seam && band >= 0) {
        // Not pinned: the heightfield here may be any level the camera's distance gives it, morphing.
        // The seam stands as high as the highest of those, so wherever the drawn ground is, it is at
        // or under the SDF edge, and the skirt closes the step down to it.
        // (Only on ground a rover could stand on, and a little: on a cliff the coarse levels stand
        // metres off the fine one, and a seam lifted that far is a fin; there the skirt does it.)
        const up = groundOf(px, pz, band) - groundOf(px, pz);
        if (up > 0 && nrm[t + 1] > 0.6) py += Math.min(up, 0.3) + 0.01;
      }
      pos[t] = px - ox; pos[t + 1] = py - oy; pos[t + 2] = pz - oz;
      if (nrm[t + 1] < 0.8) { const l = Math.hypot(hx, 1, hz); nrm[t] = -hx / l; nrm[t + 1] = 1 / l; nrm[t + 2] = -hz / l; }
    }
    // A vertex moved onto the heightfield must not turn a triangle over (a sliver facing away
    // shows as a dotted slit on a cliff): where one does, its corners go back to where they were.
    for (let pass = 0; pass < 3 && before.size; pass++) {
      let undone = 0;
      for (let i = 0; i < sic; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2];
        if (!before.has(a) && !before.has(b) && !before.has(c)) continue;
        const P = (v, k) => pos[v * 3 + k];
        const ex = P(b, 0) - P(a, 0), ey = P(b, 1) - P(a, 1), ez = P(b, 2) - P(a, 2);
        const fx = P(c, 0) - P(a, 0), fy = P(c, 1) - P(a, 1), fz = P(c, 2) - P(a, 2);
        const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
        // (the mesher's normals point into the air: compare with theirs, summed over the corners)
        const mx = nrm[a * 3] + nrm[b * 3] + nrm[c * 3], my = nrm[a * 3 + 1] + nrm[b * 3 + 1] + nrm[c * 3 + 1], mz = nrm[a * 3 + 2] + nrm[b * 3 + 2] + nrm[c * 3 + 2];
        if (nx * mx + ny * my + nz * mz > 0) continue;
        for (const v of [a, b, c]) {
          const o = before.get(v);
          if (!o) continue;
          const t = v * 3;
          pos[t] = o[0]; pos[t + 1] = o[1]; pos[t + 2] = o[2]; nrm[t] = o[3]; nrm[t + 1] = o[4]; nrm[t + 2] = o[5];
          before.delete(v); undone++;
        }
      }
      if (!undone) break;
    }
    // Skirt copies: the top of a curtain follows its surface vertex, the foot keeps its drop.
    for (let v = skirtFrom; v < n; v++) {
      const src = srcOf[v - skirtFrom], t = v * 3, st = src * 3;
      if (onSurface[src]) {
        pos[t] = pos[st]; pos[t + 1] = pos[st + 1]; pos[t + 2] = pos[st + 2];
        nrm[t] = nrm[st]; nrm[t + 1] = nrm[st + 1]; nrm[t + 2] = nrm[st + 2];
        dvs[v] = dvs[src];
      } else {
        const sx = seamX(pos[t]), sz = seamZ(pos[t + 2]);
        if (sx !== null) pos[t] = sx;
        if (sz !== null) pos[t + 2] = sz;
        // Hang it from where its top is now, and shorter the steeper the ground: on a cliff a
        // curtain a metre and a half long stands out of the face beside it as a thin line.
        const top = footTop.get(v);
        if (top !== undefined) {
          const tt = top * 3, ny = Math.max(0.15, Math.min(1, nrm[tt + 1]));
          pos[t] = pos[tt]; pos[t + 2] = pos[tt + 2]; pos[t + 1] = pos[tt + 1] - SKIRT_DEPTH_M * ny;
        }
        dvs[v] = 0.5;
      }
    }
    for (let v = 0; v < n; v++) {
      const x = pos[v * 3] + ox, y = pos[v * 3 + 1] + oy, z = pos[v * 3 + 2] + oz;
      // The column's nodes, the heightfield's triangles: diagonal (i+1, j) to (i, j+1).
      let gx = (x - x0) / 0.25, gz = (z - z0) / 0.25;
      gx = gx < 0 ? 0 : gx > NODES - 1 ? NODES - 1 : gx;
      gz = gz < 0 ? 0 : gz > NODES - 1 ? NODES - 1 : gz;
      let i = Math.floor(gx), j = Math.floor(gz);
      if (i > NODES - 2) i = NODES - 2;
      if (j > NODES - 2) j = NODES - 2;
      const fx = gx - i, fz = gz - j, o = j * NODES + i;
      let w00, w10, w01, w11;
      if (fx + fz <= 1) { w00 = 1 - fx - fz; w10 = fx; w01 = fz; w11 = 0; } else { w00 = 0; w10 = 1 - fz; w01 = 1 - fx; w11 = fx + fz - 1; }
      const lerp = (a) => a[o] * w00 + a[o + 1] * w10 + a[o + NODES] * w01 + a[o + NODES + 1] * w11;
      const dv = dvs[v];
      const m = mats ? mats[v] & 15 : 4;
      const mp = MAT_PAINT[m];
      // How much of this face is the material's own, not the ground's skin: none on the virgin surface.
      const k = smooth(0.12, 0.45, dv);
      aPaint[v * 4] = lerp(paint.soil) * (1 - k) + mp[0] * k;
      aPaint[v * 4 + 1] = lerp(paint.ice) * (1 - k) + mp[1] * k;
      // (Fresh is moved soil lying on the ground. A cut wall is not: fresh off, the surface paint
      // then shows its beds in horizontal bands by world height, as on any cliff.)
      aPaint[v * 4 + 2] = Math.max(smooth(0.03, 0.2, dv), mp[2] * k) * smooth(0.45, 0.8, nrm[v * 3 + 1]);
      aPaint[v * 4 + 3] = lerp(paint.aux) * (1 - k);
      // y: 2 on a skirt, plus how much of the face is cut (0..0.99): the shader beds cut walls.
      // x: how much of the material's own colour (made things, ores), y: 2 on a skirt, plus how much
      // of the face is cut (0..0.99): the shader beds cut walls.
      const tc = palette[m] || palette[4];
      aTint[v * 3] = tc[0]; aTint[v * 3 + 1] = tc[1]; aTint[v * 3 + 2] = tc[2];
      aMatW[v * 2] = m >= TINT_FROM ? 1 : 0; aMatW[v * 2 + 1] = (v >= skirtFrom ? 2 : 0) + Math.min(k, 0.99);
      aCol[v * 2] = cx; aCol[v * 2 + 1] = cz;
    }
    chunkRes.set(key, {
      cx, cy, cz, origin: [ox, oy, oz], n,
      positions: pos, normals: nrm, aPaint, aMatW, aCol, aTint,
      ao: ao && ao.length >= n ? ao : null,
      indices, indexCount: indices.length,
    });
    return ms;
  }

  // ---- how far the field has moved, per sample, round a chunk (null where nothing near it is edited)
  const PADDED = CHUNK_SIZE + 2;
  const qBlock = new Int8Array(PADDED * PADDED * PADDED);
  function movedField(cx, cy, cz) {
    let any = false;
    for (let dz = -1; dz <= 1 && !any; dz++) for (let dy = -1; dy <= 1 && !any; dy++) for (let dx = -1; dx <= 1 && !any; dx++) {
      if (voxelWorld.getChunk(cx + dx, cy + dy, cz + dz)) any = true;
    }
    if (!any || typeof voxelWorld.fillBlock !== 'function') return null;
    const vx0 = cx * CHUNK_SIZE - 1, vy0 = cy * CHUNK_SIZE - 1, vz0 = cz * CHUNK_SIZE - 1;
    voxelWorld.fillBlock(vx0, vy0, vz0, PADDED, PADDED, PADDED, qBlock, null);
    const out = new Float32Array(PADDED * PADDED * PADDED), toM = SDF_BAND_M / SDF_SCALE;
    for (let z = 0; z < PADDED; z++) for (let x = 0; x < PADDED; x++) {
      const h = voxelWorld.virginHeightAt((vx0 + x) * VOXEL_M, (vz0 + z) * VOXEL_M);
      for (let y = 0, o = x + PADDED * PADDED * z; y < PADDED; y++, o += PADDED) {
        out[o] = Math.abs(qBlock[o] - quantizeSdf((vy0 + y) * VOXEL_M - h)) * toM;
      }
    }
    return out;
  }
  /** The most any corner of the cell holding chunk-local point (lx, ly, lz) has moved. */
  function movedAt(f, lx, ly, lz) {
    const c = (u) => { let i = Math.floor(u / VOXEL_M) + 1; return i < 0 ? 0 : i > PADDED - 2 ? PADDED - 2 : i; };
    const i = c(lx), j = c(ly), k = c(lz);
    let m = 0;
    for (let d = 0; d < 8; d++) {
      const v = f[(i + (d & 1)) + PADDED * (j + ((d >> 1) & 1)) + PADDED * PADDED * (k + (d >> 2))];
      if (v > m) m = v;
    }
    return m;
  }

  /** Whether every chunk of the column's span has a mesh (stale is fine: it is being replaced). */
  function columnMeshed(c) {
    for (const k of c.keys) if (!chunkRes.has(k)) return false;
    return true;
  }
  function columnPending(c) {
    for (const k of c.keys) if (dirty.has(k)) return true;
    return false;
  }
  function columnFailed(c) {
    if (!failed.size) return false;
    for (const k of c.keys) if (failed.has(k)) return true;
    return false;
  }
  const colDist = (c, x, z) => Math.hypot((c.cx + 0.5) * CHUNK_WORLD_M - x, (c.cz + 0.5) * CHUNK_WORLD_M - z);

  /** Merges the meshed chunks of the block's wanted columns into one geometry. */
  function rebuildBlock(b, want) {
    let nv = 0, ni = 0;
    for (const ck of want) {
      for (const k of cols.get(ck).keys) {
        const r = chunkRes.get(k);
        if (r && r !== EMPTY) { nv += r.n; ni += r.indexCount; }
      }
    }
    b.cols = new Set(want);
    b.dirty = false;
    if (!nv) {
      if (b.mesh) { group.remove(b.mesh); b.mesh.geometry.dispose(); b.mesh = null; }
      return;
    }
    const bx0 = b.bx * BLOCK * CHUNK_WORLD_M, bz0 = b.bz * BLOCK * CHUNK_WORLD_M;
    const P = new Float32Array(nv * 3), Nn = new Float32Array(nv * 3), A = new Float32Array(nv * 4), M = new Float32Array(nv * 2),
      Cc = new Float32Array(nv * 2), O = new Float32Array(nv), I = new Uint32Array(ni), T = new Float32Array(nv * 3);
    let v0 = 0, i0 = 0, ymin = Infinity, ymax = -Infinity;
    for (const ck of want) {
      for (const k of cols.get(ck).keys) {
        const r = chunkRes.get(k);
        if (!r || r === EMPTY) continue;
        const dx = r.origin[0] - bx0, dy = r.origin[1], dz = r.origin[2] - bz0;
        for (let v = 0; v < r.n; v++) {
          const s = v * 3, t = (v0 + v) * 3;
          P[t] = r.positions[s] + dx; P[t + 1] = r.positions[s + 1] + dy; P[t + 2] = r.positions[s + 2] + dz;
          if (P[t + 1] < ymin) ymin = P[t + 1];
          if (P[t + 1] > ymax) ymax = P[t + 1];
        }
        Nn.set(r.normals.subarray(0, r.n * 3), v0 * 3);
        A.set(r.aPaint, v0 * 4); M.set(r.aMatW, v0 * 2); Cc.set(r.aCol, v0 * 2); T.set(r.aTint, v0 * 3);
        if (r.ao) O.set(r.ao.subarray(0, r.n), v0); else O.fill(1, v0, v0 + r.n);
        for (let i = 0; i < r.indexCount; i++) I[i0 + i] = r.indices[i] + v0;
        v0 += r.n; i0 += r.indexCount;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(P, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(Nn, 3));
    geo.setAttribute('aPaint', new THREE.BufferAttribute(A, 4));
    geo.setAttribute('aMatW', new THREE.BufferAttribute(M, 2));
    geo.setAttribute('aCol', new THREE.BufferAttribute(Cc, 2));
    geo.setAttribute('aAo', new THREE.BufferAttribute(O, 1));
    geo.setAttribute('aTint', new THREE.BufferAttribute(T, 3));
    geo.setIndex(new THREE.BufferAttribute(I, 1));
    const side = BLOCK * CHUNK_WORLD_M;
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(-1, ymin - 1, -1), new THREE.Vector3(side + 1, ymax + 1, side + 1));
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
    if (b.mesh) { b.mesh.geometry.dispose(); b.mesh.geometry = geo; } else {
      const mesh = new THREE.Mesh(geo, activeMaterial);
      mesh.name = `sdf:${b.bx},${b.bz}`;
      mesh.position.set(bx0, 0, bz0);
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
      b.mesh = mesh;
    }
    b.tris = ni / 3;
  }

  // ---- pins: boxes of shown columns, kept few and small (each is ground terrain.js must hold at L = 0)
  function makePins(list) {
    const boxes = [];
    for (const c of list) {
      const x0 = c.cx * CHUNK_WORLD_M, z0 = c.cz * CHUNK_WORLD_M, x1 = x0 + CHUNK_WORLD_M, z1 = z0 + CHUNK_WORLD_M;
      let best = null, bestArea = Infinity;
      for (const b of boxes) {
        const nx0 = Math.min(b[0], x0), nz0 = Math.min(b[1], z0), nx1 = Math.max(b[2], x1), nz1 = Math.max(b[3], z1);
        if (nx1 - nx0 > Q.pinSpan || nz1 - nz0 > Q.pinSpan) continue;
        const grow = (nx1 - nx0) * (nz1 - nz0) - (b[2] - b[0]) * (b[3] - b[1]);
        if (grow < bestArea) { bestArea = grow; best = b; }
      }
      if (best) {
        best[0] = Math.min(best[0], x0); best[1] = Math.min(best[1], z0); best[2] = Math.max(best[2], x1); best[3] = Math.max(best[3], z1);
        best.cols.push(c);
      } else if (boxes.length < Q.pins) {
        const b = [x0, z0, x1, z1]; b.cols = [c]; boxes.push(b);
      }
    }
    return boxes;
  }

  let pinKey = '';
  let pinned = new Set();
  let visDrawCalls = 0, visTris = 0;

  function update(cameraPosition, _camera = null, budgetMs = 2.5) {
    if (disposed) return;
    frame++;
    const camX = cameraPosition?.x ?? 0, camZ = cameraPosition?.z ?? 0, camY = cameraPosition?.y ?? 0;
    lastCam.x = camX; lastCam.y = camY; lastCam.z = camZ;
    if (!terrainUniforms) sharedUniforms.uCam.value.set(camX, camY, camZ);
    const lod = Q.lodDistance, reach = lod + AHEAD_M;

    // 1. columns wanted near the camera, nearest first; and those the SDF mesh is to draw
    const near = [];
    for (const c of cols.values()) {
      const d = colDist(c, camX, camZ);
      if (d < reach) near.push({ c, d });
    }
    near.sort((a, b) => a.d - b.d);
    const nextExpected = new Set();
    for (const { c, d } of near) if (d < lod + (shown.has(c.key) ? PIN_HOLD_M : 0) && !columnFailed(c)) nextExpected.add(c.key);
    if (nextExpected.size !== expected.size || [...nextExpected].some((k) => !expected.has(k))) {
      // Only neighbours whose skirts actually change are meshed again.
      const changed = [...nextExpected].filter((k) => !expected.has(k)).concat([...expected].filter((k) => !nextExpected.has(k)));
      expected = nextExpected;
      const seen = new Set();
      for (const ck of changed) {
        const [x, z] = parseKey(ck);
        for (const nk of [columnKey(x - 1, z), columnKey(x + 1, z), columnKey(x, z - 1), columnKey(x, z + 1)]) {
          if (seen.has(nk)) continue;
          seen.add(nk);
          const n = cols.get(nk);
          if (n && n.skirts !== undefined && skirtMask(n.cx, n.cz, expected) !== n.skirts) dirtyColumn(n.cx, n.cz);
        }
      }
    }

    // 2. mesh: stale chunks of columns already drawn first (a dig in view), then new columns, nearest first
    if (near.length) {
      const t0 = performance.now();
      let built = 0;
      for (let pass = 0; pass < 2 && built < MAX_PER_FRAME; pass++) {
        for (const { c } of near) {
          if (built >= MAX_PER_FRAME || (built > 0 && performance.now() - t0 >= budgetMs)) break;
          if ((pass === 0) !== shown.has(c.key)) continue;
          for (const k of c.keys) {
            if (built >= MAX_PER_FRAME || (built > 0 && performance.now() - t0 >= budgetMs)) break;
            if (failed.has(k) && !dirty.has(k)) continue;
            if (dirty.has(k) || !chunkRes.has(k)) { buildChunk(k); built++; }
          }
        }
      }
    }

    // 3. which columns each block should draw; a block waits until none of its columns is half re-meshed
    const wantByBlock = new Map(), waitBlock = new Set();
    for (const { c } of near) {
      const bk = blockKeyOf(c.cx, c.cz);
      // A block is not redrawn while one of its columns is half re-meshed, or is being meshed
      // again after its span grew (it would blink out to the heightfield for a frame).
      if (columnPending(c) || (!columnMeshed(c) && !columnFailed(c) && blocks.get(bk)?.cols.has(c.key))) waitBlock.add(bk);
      if (!columnMeshed(c)) continue;
      let w = wantByBlock.get(bk);
      if (!w) { w = []; wantByBlock.set(bk, w); }
      w.push(c);
    }
    for (const [bk, b] of blocks) {
      const w = wantByBlock.get(bk) || [];
      const same = !b.dirty && w.length === b.cols.size && w.every((c) => b.cols.has(c.key));
      if (same || waitBlock.has(bk)) continue;
      rebuildBlock(b, w.map((c) => c.key));
      if (!b.mesh && !b.cols.size) blocks.delete(bk);
    }
    for (const [bk, w] of wantByBlock) {
      if (blocks.has(bk) || waitBlock.has(bk)) continue;
      const [bx, bz] = parseKey(bk);
      const b = { bx, bz, mesh: null, cols: new Set(), dirty: true };
      blocks.set(bk, b);
      rebuildBlock(b, w.map((c) => c.key));
    }

    // 4. what the SDF mesh draws: every meshed column inside lodDistance (a column already shown
    // keeps it a few metres past, so it does not flicker on the line).
    // Pins: only round shown columns the camera is close to. There a level-0 seam must meet level-0
    // ground; further off the heightfield is left exactly as it would be (a pin makes the ground round
    // a dig finer than its distance asks, and that shows), and the skirts and the seam vertices fitted
    // to the drawn ground hide the centimetres between the SDF edge and a morphed neighbour.
    const drawn = [], close = [];
    for (const { c, d } of near) {
      const ck = c.key, b = blocks.get(blockKeyOf(c.cx, c.cz));
      if (!(b && b.cols.has(ck) && d < lod + (shown.has(ck) ? PIN_HOLD_M : 0))) continue;
      drawn.push(c);
      const d3 = Math.hypot(d, camY - c.h);
      if (d3 < (c.steep ? Q.pinNearSteep : Q.pinNear) + (pinned.has(ck) ? PIN_HOLD_M : 0)) close.push(c);
    }
    const boxes = makePins(close);
    const nextShown = new Set(drawn.map((c) => c.key));
    pinned = new Set();
    for (const b of boxes) for (const c of b.cols) pinned.add(c.key);
    // A column whose seams were fitted to another level band than its distance now gives is meshed
    // again; only one that has a seam (a side facing the heightfield): the band touches nothing else.
    for (const c of drawn) {
      const want = bandFor(c);
      if (c.band === want) continue;
      c.band = want;
      if (c.skirts) dirtyColumn(c.cx, c.cz);
    }
    const ring = CHUNK_WORLD_M;
    const nextPins = boxes.map((b) => [b[0] - ring, b[1] - ring, b[2] + ring, b[3] + ring]);
    const nk = nextPins.map((p) => p.join(',')).join(';');
    if (nk !== pinKey) { pinKey = nk; pins = nextPins; pinsVersion++; }
    if (nextShown.size !== shown.size || [...nextShown].some((k) => !shown.has(k))) { shown = nextShown; maskDirty = true; }

    // 5. let go of what is far behind
    if (frame % 30 === 0) {
      const far = lod + KEEP_M;
      for (const [k, r] of chunkRes) {
        const [cx, , cz] = parseKey(k);
        if (Math.hypot((cx + 0.5) * CHUNK_WORLD_M - camX, (cz + 0.5) * CHUNK_WORLD_M - camZ) > far) { chunkRes.delete(k); if (r) dirty.delete(k); }
      }
    }

    updateMask(camX, camZ);
    // visibility: a block with nothing inside the LOD circle is not drawn at all
    visDrawCalls = 0; visTris = 0;
    const half = BLOCK * CHUNK_WORLD_M * 0.5;
    for (const b of blocks.values()) {
      if (!b.mesh) continue;
      const d = Math.hypot((b.bx * BLOCK * CHUNK_WORLD_M + half) - camX, (b.bz * BLOCK * CHUNK_WORLD_M + half) - camZ);
      const vis = d - half * Math.SQRT2 < lod + PIN_HOLD_M && [...b.cols].some((k) => shown.has(k));
      b.mesh.visible = vis;
      if (vis) { visDrawCalls++; visTris += b.tris || 0; }
    }
  }

  function updateMask(camX, camZ) {
    const centerX = (maskOrigin.x + MASK_HALF) * CHUNK_WORLD_M;
    const centerZ = (maskOrigin.y + MASK_HALF) * CHUNK_WORLD_M;
    if (!maskInitialized || Math.abs(camX - centerX) > MASK_RECENTER_M || Math.abs(camZ - centerZ) > MASK_RECENTER_M) {
      maskOrigin.set(Math.floor(camX / CHUNK_WORLD_M) - MASK_HALF, Math.floor(camZ / CHUNK_WORLD_M) - MASK_HALF);
      maskInitialized = true;
      maskDirty = true;
    }
    if (maskDirty) {
      maskData.fill(0);
      for (const ck of shown) {
        const [cx, cz] = parseKey(ck);
        const ix = cx - maskOrigin.x, iz = cz - maskOrigin.y;
        if (ix >= 0 && ix < MASK_SIZE && iz >= 0 && iz < MASK_SIZE) maskData[iz * MASK_SIZE + ix] = 255;
      }
      maskTexture.needsUpdate = true;
      maskDirty = false;
    }
    // (The mask says which columns are the SDF mesh's; the distance in the shader only has to reach as
    // far as a shown column can be, lodDistance plus the hold, or the two would disagree past lodDistance.)
    maskUniforms.uVoxLod.value = shown.size > 0 ? Q.lodDistance + PIN_HOLD_M : 0.0;
  }

  /** Meshes everything near the camera now (tests, screenshots, a cut in the view). */
  function rebuildAllNow(cameraPosition = null) {
    if (disposed) return;
    const p = cameraPosition || sharedUniforms.uCam?.value || { x: 0, z: 0 };
    for (let i = 0; i < 1000; i++) {
      update(p, null, Infinity);
      const reach = Q.lodDistance + AHEAD_M;
      let left = false;
      for (const c of cols.values()) {
        if (colDist(c, p.x, p.z) >= reach) continue;
        for (const k of c.keys) { if (failed.has(k) && !dirty.has(k)) continue; if (dirty.has(k) || !chunkRes.has(k)) { left = true; break; } }
        if (left) break;
      }
      if (!left) { update(p, null, Infinity); break; }
    }
  }

  function setLighting(rig) {
    if (disposed || rig === litRig) return;
    litRig = rig;
    applyMaterial();
  }
  function applyMaterial() {
    const next = makeMaterial(litRig);
    for (const b of blocks.values()) if (b.mesh) b.mesh.material = next;
    activeMaterial.dispose();
    activeMaterial = next;
  }

  function setQuality(q) {
    if (disposed || !QUALITY[q] || QUALITY[q] === Q) return;
    const liteChanged = QUALITY[q].lite !== Q.lite;
    Q = QUALITY[q];
    maskUniforms.uVoxLod.value = shown.size > 0 ? Q.lodDistance + PIN_HOLD_M : 0.0;
    if (liteChanged) applyMaterial();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    for (const b of blocks.values()) if (b.mesh) { group.remove(b.mesh); b.mesh.geometry.dispose(); }
    blocks.clear(); chunkRes.clear(); dirty.clear(); cols.clear(); shown.clear(); expected.clear();
    surfaceSpanCache.clear(); paintCache.clear();
    activeMaterial.dispose();
    maskTexture.dispose();
    ownedRamp?.dispose();
    maskUniforms.uVoxLod.value = 0.0;
    pins = [];
  }

  return {
    group,
    maskUniforms,
    get lodDistance() { return Q.lodDistance; },
    /** Boxes [x0, z0, x1, z1] (m) where terrain.js must keep its ground at L = 0, unmorphed. */
    get pins() { return pins; },
    get pinsVersion() { return pinsVersion; },
    /** Whether the SDF mesh draws column (cx, cz) (inside the LOD circle). */
    owns: (cx, cz) => shown.has(columnKey(cx, cz)),
    get stats() {
      let tris = 0, meshes = 0;
      for (const b of blocks.values()) if (b.mesh) { meshes++; tris += b.tris || 0; }
      return {
        chunks: voxelWorld.stats().chunks,
        meshedChunks: chunkRes.size,
        meshes,
        tris,
        visibleTris: visTris,
        drawCalls: visDrawCalls,
        lastBuildMs,
        avgBuildMs: buildCount ? buildMsSum / buildCount : 0,
        // (meshing plus the paint, seams and the move field: what a chunk costs the frame)
        avgChunkMs: fullCount ? fullMsSum / fullCount : 0,
        pending: dirty.size,
        activeColumns: cols.size,
        readyColumns: shown.size,
        pins: pins.length,
      };
    },
    /**
     * Columns [[cx, cz], ...] whose chunks changed without the world telling (a load that failed
     * part-way): takes the world's columns again and meshes these anew.
     */
    refreshColumns(list) {
      if (disposed || !Array.isArray(list)) return;
      const spans = new Map(voxelWorld.activeColumns().map((c) => [columnKey(c.cx, c.cz), c]));
      const keys = [];
      for (const [cx, cz] of list) {
        const c = cols.get(columnKey(cx, cz)) || spans.get(columnKey(cx, cz));
        if (c) for (let cy = c.minCy; cy <= c.maxCy; cy++) keys.push(chunkKey(cx, cy, cz));
      }
      handleWorldChange(keys);
    },
    update,
    rebuildAllNow,
    setLighting,
    setQuality,
    dispose,
  };
}
