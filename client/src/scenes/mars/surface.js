// What the Mars ground is painted with: two small textures made here at load
// (no image files) and the fragment code that turns them into sand, gravel,
// bedrock, cliff strata and glacier ice.
//
// Everything is drawn in flat tones with hard edges, like the rest of the
// game. The edges come from thresholds on smooth fields, so they stay crisp
// when magnified; the fields are mip-mapped textures, so each scale of detail
// fades to its average before it can shimmer. Relief (ripples, pebbles, tilted
// rock plates, ledges) is not a colour: it bends the normal that the lighting
// rig bands, so it catches a low sun and goes flat at noon as real ground does.
//
//   tPat  512 x 512 RGBA8, repeating, mip-mapped. One tile, read at five scales:
//         R  soft noise           patch edges, warps
//         G  pebble height        cones on a jittered grid; a threshold gives discs
//         B  crack distance       0 on the line between two plates
//         A  plate id             one flat random value per plate
//         (plates are of unequal size: a cell of their grid holds one or two)
//   tCol  256 x 4 RGBA8: one column of layers per row, read by world height.
//         R tone, G hardness (hard layers stand out as ledges), B shade under a ledge
//         row 0 rock, row 1 ice
import * as THREE from 'three';

// The column of layers the cliffs are cut from is the height model's (the ledges
// are cut where these paint the hard beds): shared/terrain/strata.js.
import { COL_UNITS, COL_UNIT_M, COL_M, makeColumn, makeLedges, bedShift } from '../../../../shared/terrain/strata.js';
export { COL_UNITS, COL_UNIT_M, COL_M, makeColumn, makeLedges, bedShift };
// Worked ground (floors, roads, slabs, banks) is painted from the plan of the base: worked.js.
import { PLAN_PARS, PLAN_MAIN } from './worked.js';

export const PAT = 512;

function rng(seed) {
  let a = seed | 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** The pattern tile. About 60 ms on a desktop, a few hundred on a phone; made once. */
export function makePatternData(n = PAT) {
  const rows = patternRows(n);
  for (;;) { const step = rows.next(); if (step.done) return step.value; }
}
/** The same in pieces: hands back every few rows, returns the data. */
function* patternRows(n = PAT) {
  const data = new Uint8Array(n * n * 4);
  const rnd = rng(4242);
  // R: tileable value noise, five octaves.
  const OCT = [4, 8, 16, 32, 64], lat = OCT.map((p) => { const a = new Float32Array(p * p); for (let i = 0; i < a.length; i++) a[i] = rnd(); return a; });
  const fbm = new Float32Array(n * n);
  let lo = 1e9, hi = -1e9;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let v = 0, amp = 0.5;
    for (let k = 0; k < OCT.length; k++) {
      const p = OCT[k], g = lat[k], fx = x / n * p, fy = y / n * p, ix = Math.floor(fx), iy = Math.floor(fy);
      let tx = fx - ix, ty = fy - iy; tx = tx * tx * (3 - 2 * tx); ty = ty * ty * (3 - 2 * ty);
      const x1 = (ix + 1) % p, y1 = (iy + 1) % p;
      v += amp * ((g[iy * p + ix] * (1 - tx) + g[iy * p + x1] * tx) * (1 - ty) + (g[y1 * p + ix] * (1 - tx) + g[y1 * p + x1] * tx) * ty);
      amp *= 0.5;
    }
    fbm[y * n + x] = v; if (v < lo) lo = v; if (v > hi) hi = v;
    if (x === n - 1 && (y & 15) === 15) yield;
  }
  // G: pebbles, B/A: plates. Two jittered grids of points, wrapped at the tile edge.
  const PG = 20, CG = 9;
  const peb = new Float32Array(PG * PG * 6), pl = new Float32Array(CG * CG * 6);
  for (let i = 0; i < PG * PG; i++) {
    const has = rnd() < 0.62, big = rnd(), a = rnd() * 3.14, o = i * 6;
    peb[o] = ((i % PG) + 0.2 + 0.6 * rnd()) / PG; peb[o + 1] = (Math.floor(i / PG) + 0.2 + 0.6 * rnd()) / PG;
    peb[o + 2] = has ? (0.16 + 0.34 * big * big) / PG : 0;
    // Each pebble is a slightly stretched, turned disc so they do not read as dots from a stencil.
    peb[o + 3] = 0.75 + 0.5 * rnd(); peb[o + 4] = Math.cos(a); peb[o + 5] = Math.sin(a);
  }
  // Plates: every cell of the grid holds one, anywhere in it, and two in five hold a
  // second, so that small plates lie among big ones and the net does not read as a honeycomb.
  for (let i = 0; i < CG * CG; i++) {
    for (let k = 0; k < 2; k++) {
      const o = (i * 2 + k) * 3;
      pl[o] = ((i % CG) + 0.08 + 0.84 * rnd()) / CG; pl[o + 1] = (Math.floor(i / CG) + 0.08 + 0.84 * rnd()) / CG; pl[o + 2] = k === 0 || rnd() < 0.4 ? 0.02 + 0.98 * rnd() : -1;
    }
  }
  const span = 1 / (hi - lo);
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) / n, cj = Math.floor(v * PG), qj = Math.floor(v * CG);
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n, o = (y * n + x) * 4;
      data[o] = Math.round(255 * (fbm[y * n + x] - lo) * span);
      let h = 0;
      const ci = Math.floor(u * PG);
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = ci + di, jj = cj + dj, q = (((jj + PG) % PG) * PG + ((ii + PG) % PG)) * 6, r = peb[q + 2];
        if (r === 0) continue;
        const dx = u - peb[q] - (ii < 0 ? -1 : ii >= PG ? 1 : 0), dy = v - peb[q + 1] - (jj < 0 ? -1 : jj >= PG ? 1 : 0);
        const ex = (dx * peb[q + 4] + dy * peb[q + 5]) / peb[q + 3], ey = (-dx * peb[q + 5] + dy * peb[q + 4]) * peb[q + 3];
        const d2 = (ex * ex + ey * ey) / (r * r);
        if (d2 < 1 && 1 - d2 > h) h = 1 - d2;
      }
      data[o + 1] = Math.round(255 * h);
      let f1 = 1e9, f2 = 1e9, id = 0;
      const qi = Math.floor(u * CG);
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = qi + di, jj = qj + dj, wx = ii < 0 ? -1 : ii >= CG ? 1 : 0, wy = jj < 0 ? -1 : jj >= CG ? 1 : 0;
        for (let k = 0; k < 2; k++) {
          const q = ((((jj + CG) % CG) * CG + ((ii + CG) % CG)) * 2 + k) * 3;
          if (pl[q + 2] < 0) continue;
          const dx = u - pl[q] - wx, dy = v - pl[q + 1] - wy, d = dx * dx + dy * dy;
          if (d < f1) { f2 = f1; f1 = d; id = pl[q + 2]; } else if (d < f2) f2 = d;
        }
      }
      data[o + 2] = Math.round(255 * Math.min(1, (Math.sqrt(f2) - Math.sqrt(f1)) * CG * 1.3));
      data[o + 3] = Math.round(255 * id);
    }
    if ((y & 7) === 7) yield;
  }
  return data;
}

/**
 * Ice layers. Mostly thick pale beds; between them a thin bluer one, and now
 * and then a line of dust. A cliff of it shows three or four dark lines in
 * fifty metres, not a stack of stripes.
 */
function makeIceColumn(seed) {
  const rnd = rng(seed);
  const hard = new Float32Array(COL_UNITS), tone = new Float32Array(COL_UNITS);
  let i = 0;
  while (i < COL_UNITS) {
    const nw = 3 + Math.floor(rnd() * 6);
    const pale = 0.86 + 0.14 * rnd();
    for (let k = 0; k < nw && i < COL_UNITS; k++, i++) { hard[i] = 0.9; tone[i] = pale; }
    if (i >= COL_UNITS) break;
    if (rnd() < 0.3) { hard[i] = 0.2; tone[i] = 0.05; } else { hard[i] = 0.35; tone[i] = 0.42 + 0.18 * rnd(); }
    i++;
  }
  return { hard, tone };
}

// The beds' dip and swells, as shared/terrain/strata.js bedShift() has them: a painted bed sits on its own ledge.
const BED_GLSL = 'float bedShift(vec2 q) { return 0.016 * (0.6 * q.x - 0.8 * q.y) + 2.3 * sin(q.x / 37.0 + q.y / 61.0) + 1.5 * sin(q.x / 23.0 - q.y / 29.0 + 1.3); }';

const cache = new Map();
let patTex = null, patData = null, patJob = null;
/**
 * Makes the pattern tile ahead of time, a few milliseconds at a stretch, with
 * `breathe()` awaited in between. surfaceTextures() then finds it made.
 */
export async function prepareSurface(breathe, sliceMs = 5) {
  if (patTex || patData) return;
  if (!patJob) patJob = patternRows();
  const job = patJob;
  for (;;) {
    const end = performance.now() + sliceMs;
    do {
      if (patData || patTex || patJob !== job) return;
      const step = job.next();
      if (step.done) { patData = step.value; patJob = null; return; }
    } while (performance.now() < end);
    await breathe();
  }
}
/** The two textures. The pattern is shared by every site; the column is the site's own (key = site id). */
export function surfaceTextures(rockColumn, key) {
  if (cache.has(key)) return cache.get(key);
  if (!patTex) {
    // (Half made by prepareSurface() and wanted now: finish it here.)
    if (!patData && patJob) { for (;;) { const step = patJob.next(); if (step.done) { patData = step.value; break; } } patJob = null; }
    patTex = new THREE.DataTexture(patData || makePatternData(), PAT, PAT, THREE.RGBAFormat, THREE.UnsignedByteType);
    patData = null;
    patTex.wrapS = patTex.wrapT = THREE.RepeatWrapping;
    patTex.minFilter = THREE.LinearMipmapLinearFilter; patTex.magFilter = THREE.LinearFilter;
    patTex.generateMipmaps = true; patTex.colorSpace = THREE.NoColorSpace;
    patTex.anisotropy = 4;                 // setSurfaceQuality() lowers it on a phone
    patTex.needsUpdate = true;
  }
  const pat = patTex;

  const W = 256, rows = [rockColumn, makeIceColumn(77)], cd = new Uint8Array(W * 4 * 4);
  rows.forEach((c, r) => {
    for (let x = 0; x < W; x++) {
      const u = x / W * COL_UNITS, i = Math.floor(u), f = u - i, up = (i + 1) % COL_UNITS;
      // A dark line just under a hard layer that sits on a soft one: the ledge's own shade.
      const under = c.hard[up] - c.hard[i] > 0.4 && f > 0.55 ? 1 : 0;
      for (let rr = r * 2; rr < r * 2 + 2; rr++) { const o = (rr * W + x) * 4; cd[o] = 255 * c.tone[i]; cd[o + 1] = 255 * c.hard[i]; cd[o + 2] = 255 * under; cd[o + 3] = 255; }
    }
  });
  const col = new THREE.DataTexture(cd, W, 4, THREE.RGBAFormat, THREE.UnsignedByteType);
  col.wrapS = THREE.RepeatWrapping; col.wrapT = THREE.ClampToEdgeWrapping;
  col.minFilter = THREE.LinearMipmapLinearFilter; col.magFilter = THREE.LinearFilter;
  col.generateMipmaps = true; col.colorSpace = THREE.NoColorSpace; col.needsUpdate = true;
  const out = { pat, col, aniso: pat.anisotropy };
  cache.set(key, out);
  return out;
}

/** Taps along the long axis of a stretched pixel: 4 keeps the ground sharp toward the horizon, 2 is what a phone gets. */
export function setSurfaceQuality(aniso) {
  if (patTex && patTex.anisotropy !== aniso) { patTex.anisotropy = aniso; patTex.needsUpdate = true; }
}

// ---------------------------------------------------------------------------
// Fragment code. Reads: vShade (surface point), vNrm (world normal), vMat
// (soil 0 dust .. 1 regolith .. 2 rock, ice 0..1, fresh 0..1, aux 0..1).
// Leaves: vec3 gCol (the paint), vec3 gTilt (world-space bend for the normal).

export const SURFACE_PARS = /* glsl */ `
uniform sampler2D tPat; uniform sampler2D tCol;
uniform vec3 uCDust, uCDustPale, uCRegolith, uCDark, uCRock, uCRockPale, uCRockDark, uCPebble, uCFresh;
uniform vec3 uCStrataPale, uCStrataMid, uCStrataDark;
uniform vec3 uCIce, uCIceBare, uCIceDeep, uCIceDust;
uniform vec4 uWind;         // xy: wind direction on the ground, z: 1 at the polar site, w: texture anisotropy
uniform vec4 uSurf;         // x: night 0..1, y: strata phase (m), z: how strongly relief bends the normal
uniform vec2 uRegOff;       // where the site sits on the broad pattern: chosen so the building ground is not one dark sheet
uniform vec3 uSunGround;    // sun direction flattened on the ground (xz, length = cos elevation), z = sin elevation
varying vec3 vShade; varying vec3 vNrm; varying vec4 vMat;

float gStep(float edge, float v) { float w = fwidth(v) * 0.7 + 1e-4; return smoothstep(edge - w, edge + w, v); }
// A drawn line: 1 where v is within half of width (in v's units) of 0, one pixel soft.
float gLine(float v, float width) { float w = fwidth(v) * 0.7 + 1e-4; return 1.0 - smoothstep(width - w, width + w, v); }
vec2 gRot(vec2 p, float c, float s) { return vec2(p.x * c - p.y * s, p.x * s + p.y * c); }
${BED_GLSL}
// Every read is made with its own gradients, so it may sit inside a branch:
// far ground and flat ground skip the reads they have no use for.
#ifdef ADF_READS
float gReads = 0.0;
#define PAT(uv, gx, gy) (gReads += 1.0, textureGrad(tPat, uv, gx, gy))
#define COL(uv, lod) (gReads += 1.0, textureLod(tCol, uv, lod))
#else
#define PAT(uv, gx, gy) textureGrad(tPat, uv, gx, gy)
#define COL(uv, lod) textureLod(tCol, uv, lod)
#endif
#ifdef ADF_PLAN
${PLAN_PARS}
#endif
`;

// Reads per pixel: three always (the country, the wind, the 170 m scale), a
// fourth out to a few kilometres (the 20 m scale), then near the camera one
// for the pebbles and, off a phone, two more that put a shaded side on stones;
// one for the column of beds on a slope, one more for ice on a slope.
export const SURFACE_MAIN = /* glsl */ `
vec3 gCol; vec3 gTilt = vec3(0.0); float gIce = 0.0; vec3 gIceCol = vec3(0.0);
// How much of the pixel is worked ground (0 on natural ground), and the lamp light the plan holds for it.
float wCov = 0.0; float gLampMap = 0.0;
{
  vec3 P = vShade; vec2 p = P.xz;
  vec3 Ng = normalize(vNrm);
  float dist = distance(P, cameraPosition);
  // Metres per pixel as the textures see it: fade a scale out before its features go under a pixel.
  vec2 dpx = dFdx(p), dpy = dFdy(p);
  float l1 = length(dpx), l2 = length(dpy);
  float fp = max(max(l1, l2) / uWind.w, min(l1, l2));
  #define KEEP(size) (1.0 - smoothstep(0.35, 0.9, fp / (size)))
  // Relief bends the light in hard bands, and a band edge has no soft pixel of its own:
  // a wave must span a dozen pixels before it may throw shade, or it would sparkle.
  #define RELIEF(cyc) (1.0 - smoothstep(0.05, 0.14, cyc))
  float flat1 = smoothstep(0.62, 0.86, Ng.y);          // 1 on ground a rover can stand on
  float cliff = smoothstep(0.86, 0.66, Ng.y);          // 1 on faces steeper than about 45 degrees
  float bank = smoothstep(0.975, 0.9, Ng.y);           // 1 on anything steeper than about 25 degrees
  float soilV = vMat.x, iceV = vMat.y, fresh = vMat.z, aux = vMat.w;
  vec2 sunXZ = uSunGround.xy, sunN = normalize(sunXZ + vec2(1e-4, 0.0));
  float sunLow = 1.0 - uSunGround.z;
  float k4 = KEEP(4.0), k05 = KEEP(0.5);
  // The middle distance: where single stones are gone and the ground must still read as ground.
  float md = smoothstep(12.0, 50.0, dist);

  // The one tile at five scales, each turned so no two line up (3-4-5 and 5-12-13 turns).
  vec4 reg = PAT(gRot(p, 0.6, 0.8) / 4700.0 + uRegOff, gRot(dpx, 0.6, 0.8) / 4700.0, gRot(dpy, 0.6, 0.8) / 4700.0);
  vec2 wq = vec2(dot(p, uWind.xy), dot(p, vec2(-uWind.y, uWind.x)));
  // Streaks run down the wind, but the wind bends round the country: bend them with the broad noise.
  // (Only the soft noise is used at the two broad scales. The pebble channel is round cones: thresholds
  // on it at these scales drew rings a hundred metres across on the plain, which read as crater rims.)
  vec2 ws = wq + (reg.r - 0.44) * vec2(1100.0, -450.0);
  vec2 wgx = vec2(dot(dpx, uWind.xy), dot(dpx, vec2(-uWind.y, uWind.x))), wgy = vec2(dot(dpy, uWind.xy), dot(dpy, vec2(-uWind.y, uWind.x)));
  vec4 wnd = PAT(vec2(ws.x / 2300.0, ws.y / 540.0), wgx / vec2(2300.0, 540.0), wgy / vec2(2300.0, 540.0));
  vec4 mid = PAT(gRot(p, 0.3846, 0.9231) / 173.0, gRot(dpx, 0.3846, 0.9231) / 173.0, gRot(dpy, 0.3846, 0.9231) / 173.0);
  vec2 uvF = gRot(p, 0.8, -0.6) / 21.0, fgx = gRot(dpx, 0.8, -0.6) / 21.0, fgy = gRot(dpy, 0.8, -0.6) / 21.0;
  vec4 fin = vec4(0.5, 0.0, 1.0, 0.5);
  if (fp < 3.7) fin = PAT(uvF, fgx, fgy);
  float finR = 0.5 + (fin.r - 0.5) * k4;
  vec2 uvM = gRot(p, 0.9231, 0.3846) / 2.7, mgx = gRot(dpx, 0.9231, 0.3846) / 2.7, mgy = gRot(dpy, 0.9231, 0.3846) / 2.7;
  vec4 mic = vec4(0.5, 0.0, 1.0, 0.5);
  float micSun = 0.0, finSun = fin.g;
  if (fp < 0.06) {
    mic = PAT(uvM, mgx, mgy);
    #ifndef ADF_LITE
    // The pebble height a short way toward the sun: higher there means we are behind a stone.
    micSun = PAT(uvM + gRot(sunN, 0.9231, 0.3846) * (0.012 + 0.03 * sunLow) / 2.7, mgx, mgy).g;
    #endif
  }
  #ifndef ADF_LITE
  if (fp < 0.095) finSun = PAT(uvF + gRot(sunN, 0.8, -0.6) * (0.1 + 0.2 * sunLow) / 21.0, fgx, fgy).g;
  #endif

  // ---- which material
  float soil = soilV + (mid.r - 0.5) * 0.55 + (finR - 0.5) * 0.28;
  float kRock = gStep(1.5, soil);
  float kDust = 1.0 - gStep(0.6, soil);
  // Dark basaltic sand lies in sheets and in streaks drawn out down the wind.
  float sheet = reg.r * 0.8 + wnd.r * 0.34 + (mid.r - 0.5) * 0.2 + (finR - 0.5) * 0.05;
  float kDark = gStep(0.675, sheet) * (1.0 - kRock) * flat1;
  float kPale = (1.0 - gStep(0.365, sheet)) * (1.0 - kRock) * flat1;
  // Pale dust banked in the lee of rocks and craters (aux, off the ice).
  float drift = gStep(0.5, aux * (1.0 - iceV) + (finR - 0.5) * 0.3);
  vec3 loose = mix(uCRegolith, uCDust, kDust);
  loose = mix(loose, uCDustPale, max(kPale * 0.75, drift));
  loose = mix(loose, uCDark, kDark * (1.0 - drift));
  // A second and a third tone inside each sheet, stronger further off where they
  // stand in for the stones and ripples no longer drawn: no area is one flat fill.
  loose *= 1.0 - mix(0.055, 0.15, md) * gStep(0.56, mid.r * 0.6 + finR * 0.4);
  loose *= 1.0 + mix(0.05, 0.085, md) * gStep(0.6, wnd.r * 0.45 + reg.r * 0.6);
  // Gravel lag: stony patches a few metres across, a shade darker than the sand between them.
  float lag = gStep(0.56, finR * 0.55 + mid.r * 0.3 + (wnd.r - 0.3) * 0.25 + (soilV - 1.0) * 0.22) * (1.0 - 0.6 * kDust) * (1.0 - drift) * flat1 * k4;
  loose = mix(loose, uCDark * 1.06, lag * mix(0.16, 0.42, md));
  // Moved soil is darker and redder but still ground: it keeps its stones, and breaks into clods.
  loose = mix(loose, uCFresh, fresh * 0.78 * (1.0 - iceV));
  loose *= 1.0 + fresh * (0.1 * gStep(0.55, finR) - 0.13 * gStep(0.55, mic.r) * KEEP(0.06) - 0.2 * gLine(mic.b, 0.07) * KEEP(0.06));

  // ---- sand ripples: two sizes, straight from a wave, so they never tile.
  float sandy = (1.0 - kRock) * flat1 * (1.0 - iceV) * (1.0 - fresh);
  float warp = (mid.r - 0.5) * 7.0 + (finR - 0.5) * 1.6;
  {
    float L = 0.42, ph = wq.x / L + warp * 2.6, cyc = fwidth(ph);
    float k = (1.0 - smoothstep(0.16, 0.42, cyc)) * sandy * (0.45 + 0.55 * kDust + 0.3 * kDark);
    float f = fract(ph);
    // Long windward back, short lee face.
    // Fine ripples only tip into shade under a low sun; otherwise they are a drawn line.
    gTilt.xz -= uWind.xy * (f < 0.72 ? 0.42 : -1.1) * (0.1 + 0.2 * sunLow * sunLow) * k * RELIEF(cyc);
    loose *= 1.0 + k * (0.06 * (1.0 - smoothstep(0.05, 0.09, abs(f - 0.72))) - 0.1 * (1.0 - smoothstep(0.05, 0.09, abs(f - 0.93))));
  }
  {
    float L = 3.9, ph = wq.x / L + warp * 0.55 + 0.37, cyc = fwidth(ph);
    float k = (1.0 - smoothstep(0.16, 0.4, cyc)) * sandy * mix(0.25, 0.8, kDust) * smoothstep(0.3, 0.6, wnd.r + mid.r * 0.5);
    float f = fract(ph);
    // At the polar site the ground is a net of troughs; ripples that shaded only on the
    // far bank of each trough drew dotted tracks, so they are kept shallower there.
    gTilt.xz -= uWind.xy * (f < 0.7 ? 0.3 : -0.7) * (0.3 - 0.16 * uWind.z) * k * RELIEF(cyc);
    loose *= 1.0 + k * (1.0 + 0.7 * md) * (0.06 * (1.0 - smoothstep(0.025, 0.045, abs(f - 0.7))) - 0.07 * (1.0 - smoothstep(0.035, 0.065, abs(f - 0.9))));
  }

  {
    // Larger ripples, a dozen metres crest to crest: what a sand plain shows from a rise or from the air.
    float L = 11.0, ph = wq.x / L + warp * 0.2 + 0.11, cyc = fwidth(ph);
    float k = (1.0 - smoothstep(0.14, 0.36, cyc)) * sandy * smoothstep(14.0, 45.0, dist) * smoothstep(0.38, 0.62, mid.r * 0.5 + wnd.r * 0.45 + (reg.r - 0.3) * 0.6);
    float f = fract(ph);
    gTilt.xz -= uWind.xy * (f < 0.7 ? 0.28 : -0.65) * (0.06 + 0.2 * sunLow * sunLow) * (1.0 - 0.5 * uWind.z) * k * RELIEF(cyc);
    loose *= 1.0 + k * (0.08 * (1.0 - smoothstep(0.03, 0.05, abs(f - 0.7))) - 0.13 * (1.0 - smoothstep(0.05, 0.08, abs(f - 0.88))));
  }
  #ifdef ADF_POLAR
  // Frost polygons: the ground at this latitude cracks into a net of troughs.
  loose *= 1.0 - 0.16 * gLine(mid.b, 0.028) * k4 * flat1 * smoothstep(20.0, 70.0, dist);
  loose *= 1.0 + 0.045 * step(0.55, mid.a) * k4;
  #endif

  // ---- pebbles and gravel: dark stones with a lit side and a short shadow.
  float gravel = smoothstep(0.38, 0.62, mid.r * 0.7 + (reg.r - 0.35) * 0.4 + (soilV - 1.0) * 0.35 - kDust * 0.12 + kDark * 0.1 + fresh * 0.3);
  {
    float k = KEEP(0.035) * (1.0 - iceV * 0.9) * flat1 * (1.0 - 0.6 * kRock);
    float th = mix(0.86, 0.22, gravel);
    float stone = gStep(th + 0.02, mic.g);
    float tone = step(0.5, fract(mic.r * 7.0));
    loose = mix(loose, mix(uCPebble, uCRockPale * 0.92, tone * 0.55), stone * k * 0.9);
    #ifndef ADF_LITE
    gTilt.xz -= sunN * (max(micSun, th) - max(mic.g, th)) * 3.2 * k * KEEP(0.014);
    #endif
  }
  // Cobbles: the same tile nine times larger, only at a distance, where the real stones stop being drawn.
  {
    float k = KEEP(0.3) * smoothstep(22.0, 60.0, dist) * (1.0 - iceV) * flat1;
    float th = mix(0.9, 0.42, gravel) - 0.25 * kRock;
    loose = mix(loose, uCPebble, gStep(th + 0.02, fin.g) * k * 0.85);
    #ifndef ADF_LITE
    gTilt.xz -= sunN * (max(finSun, th) - max(fin.g, th)) * 2.4 * k * KEEP(0.1);
    #endif
  }
  // Boulder fields seen from further: a stipple, coming in as the cobbles go out.
  {
    float k = KEEP(2.5) * smoothstep(110.0, 300.0, dist) * (1.0 - iceV) * flat1;
    float th = mix(0.93, 0.5, gravel * (0.4 + 0.6 * step(1.0, soilV)));
    loose = mix(loose, uCPebble, gStep(th, mid.g) * k * 0.7);
  }

  // ---- bedrock: plates with their own tone and tilt, split by cracks.
  vec3 rock;
  {
    float kM = KEEP(0.06);
    // Three flat tones per plate; far away the big blocks take over from the small plates.
    float id = mix(mid.a, fin.a, k05);
    rock = id < 0.14 ? uCRockDark : (id < 0.7 ? uCRock : uCRockPale);
    float big = mid.a;
    rock = mix(rock, big < 0.5 ? uCRock : uCRockPale, 0.2 * k4);
    // Close to, a plate fills a hand's width of the screen: three tones that far
    // apart, each tilted its own way into a different band of light and ruled off
    // by a full-strength line, read as crazy paving, not as rock. Within a few
    // tens of metres the tones draw together, the tilt is halved and the joints
    // are thinner and browner; the fine joints (mic) carry the detail there.
    float close = 1.0 - smoothstep(22.0, 85.0, dist);
    rock = mix(rock, uCRock, 0.2 + 0.35 * close);
    vec2 tilt = (vec2(fract(id * 7.31), fract(id * 3.77)) - 0.5) * 0.2 * KEEP(0.2) * (1.0 - 0.55 * close) + (vec2(fract(big * 5.13), fract(big * 9.7)) - 0.5) * 0.09 * KEEP(1.6);
    float crack = max(gLine(fin.b, mix(0.055, 0.028, close)) * k05 * (1.0 - 0.45 * close), gLine(mid.b, 0.03) * k4 * 0.6 * (1.0 - 0.4 * close));
    crack = max(crack, gLine(mic.b, 0.05) * kM * 0.55);
    rock = mix(rock, uCRockDark * mix(0.62, 0.9, close), crack);
    // Dust lies in the joints and low plates.
    rock = mix(rock, uCDust, (1.0 - crack) * gStep(0.62, finR * 0.6 + mid.r * 0.4) * 0.5 * flat1);
    gTilt.xz += tilt * kRock * (1.0 - bank) * (1.0 - iceV);
  }

  // ---- cliffs: the column of layers, read by height. The beds dip and swell
  // with the country (the ledges are cut with the same shift), and wander a
  // little more on their own.
  float sy = (P.y + uSurf.y + bedShift(p)) / ${COL_M.toFixed(1)} + (mid.r - 0.5) * 0.012;
  float lodC = log2(max(fwidth(sy) * 256.0, 1.0));
  if (bank * (1.0 - iceV) > 0.0) {
    vec4 beds = COL(vec2(sy, 0.125), lodC);
    // Rock on any real slope shows its layers; loose ground has to be a cliff to.
    float kS = max(cliff, bank * kRock) * (1.0 - iceV);
    // A bed does not keep one tone for ever: along the face it thins, darkens and gives out.
    float tn = beds.r + (finR - 0.5) * 0.2 + (mid.a - 0.5) * 0.2 * k4;
    vec3 st = tn < 0.36 ? uCStrataDark : (tn < 0.7 ? uCStrataMid : uCStrataPale);
    // Thin bedding inside the thick layers, near enough to see it.
    float tb = sy * ${COL_UNITS * 3}.0 + finR * 0.4, kb = 1.0 - smoothstep(0.25, 0.6, fwidth(tb));
    st *= 1.0 - 0.07 * step(0.5, fract(tb)) * kb;
    st = mix(st, uCStrataDark * 0.55, beds.b * 0.85);
    // Joints. A plate of the tile stretches into a streak down a steep face; cut by the
    // bedding, each streak stops at a bed and starts again a little along, like laid blocks.
    float course = step(0.5, fract(tb * 0.5 + fin.a * 3.0));
    st = mix(st, uCStrataDark * 0.7, gLine(fin.b, 0.05) * k05 * 0.6 * cliff * mix(1.0, course, kb));
    // Close to, the blocks themselves: finer joints, and one block in three a shade apart.
    float kN = KEEP(0.06) * cliff;
    st = mix(st, uCStrataDark * 0.62, gLine(mic.b, 0.06) * kN * 0.55 * step(0.5, fract(tb + mic.a * 5.0)));
    st *= 1.0 - 0.07 * step(0.66, mic.a) * kN;
    // Dust and scree lie on the softer layers, and run down the gullies in chutes.
    float scree = gStep(0.55, finR * 0.5 + mid.r * 0.3 + (1.0 - beds.g) * 0.35);
    float chute = gLine(mid.b, 0.07) * k4 * gStep(0.5, wnd.r * 0.6 + reg.r * 0.5);
    st = mix(st, loose, (1.0 - cliff) * max(scree, chute) * 0.8);
    st = mix(st, mix(uCStrataMid, uCDust, 0.5), cliff * chute * 0.45);
    rock = mix(rock, st, kS);
    // Hard beds stand proud: their faces turn a little to the sky, soft ones away.
    gTilt.y += (beds.g - 0.45) * 0.5 * kS;
    kRock = max(kRock, kS);
  }
  vec3 c = mix(loose, rock, kRock * (1.0 - fresh * 0.8));

  #ifdef ADF_POLAR
  // ---- ice. Its edge is the edge materialAt() knows, wobbling well under a metre.
  float kIce = gStep(0.5, iceV + (finR - 0.5) * 0.08);
  if (kIce > 0.0) {
    float frost = gStep(0.5, reg.r * 0.45 + mid.r * 0.4 + wnd.r * 0.25);
    vec3 ic = mix(uCIceBare, uCIce, frost);
    // Wind-cut ridges on the snow.
    float ph = wq.x / 2.3 + warp * 0.8, cyc = fwidth(ph);
    float kR = (1.0 - smoothstep(0.16, 0.4, cyc)) * flat1;
    float f = fract(ph);
    gTilt.xz -= uWind.xy * (f < 0.75 ? 0.3 : -0.9) * (0.12 + 0.2 * sunLow) * kR * kIce * RELIEF(cyc);
    ic *= 1.0 - 0.06 * kR * (1.0 - smoothstep(0.05, 0.09, abs(f - 0.92)));
    // Cracks: the big polygons everywhere, a finer net where the ice is pulled apart behind the cliff.
    float cr = max(gLine(mid.b, 0.018) * k4 * (0.35 + 0.45 * aux), gLine(fin.b, 0.03) * k05 * aux * gStep(0.56, mid.r * 0.6 + reg.r * 0.4));
    ic = mix(ic, uCIceDeep, cr);
    if (bank > 0.0) {
      // The front. Not a wall of stripes: the ice has broken into blocks, each slipped a
      // little against the next, so the beds step and break from block to block; the
      // breaks between them show the blue of the inside; some blocks are freshly bare.
      float slip = (mid.a - 0.5) * 0.05 + (fin.a - 0.5) * 0.012 * k05;
      vec4 ib = COL(vec2(sy * 0.8 + 0.31 + slip, 0.625), lodC);
      vec3 il = ib.r < 0.15 ? uCIceDust : (ib.r < 0.7 ? uCIceBare : uCIce);
      il = mix(il, uCIceDeep, ib.b * 0.45);
      il = mix(il, uCIceBare, step(0.6, fract(mid.a * 3.7)) * 0.6 * k4);
      float brk = max(gLine(mid.b, 0.034) * k4, gLine(fin.b, 0.04) * k05 * 0.4);
      il = mix(il, uCIceDeep, brk * 0.8);
      // Dust washed down from the dirty layers.
      il = mix(il, uCIceDust, gStep(0.62, wnd.r * 0.6 + finR * 0.5) * 0.5 * k4);
      ic = mix(ic, il, bank);
      // Each block faces its own way a little, and takes the light on its own.
      gTilt.xz += (vec2(fract(mid.a * 7.31), fract(mid.a * 3.77)) - 0.5) * 0.55 * bank * kIce * k4;
      gTilt.y += (ib.g - 0.5) * 0.3 * bank * kIce;
    }
    c = mix(c, ic, kIce);
    gIce = kIce; gIceCol = ic;
  }
  #endif

  #ifdef ADF_PLAN
  // ---- worked ground, from the plan of the base. Natural ground never enters here (vWk is 0 there).
  ${PLAN_MAIN}
  // Worked ground is smooth: the ripples, pebbles and plates of the land it was made from are gone.
  gTilt *= 1.0 - 0.9 * wCov;
  gIce *= 1.0 - wCov;
  #endif

  // ---- night: under starlight the ground loses its orange and keeps its drawing.
  // The tones are pulled apart as they cool, or dust, sand and stone would all be one blue.
  float lum = dot(c, vec3(0.3, 0.59, 0.11));
  c = mix(c, vec3(0.5, 0.63, 1.0) * clamp(0.25 + 1.15 * (0.56 + (lum - 0.56) * 1.9), 0.2, 1.45), uSurf.x * 0.82);
  gCol = c;
  gTilt *= uSurf.z;
}
`;
