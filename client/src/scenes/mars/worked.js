// The plan of a base as the ground's painter reads it: where the graded
// floors, roads, slabs, banks, heaps and trenches of the site's layout lie, and
// how much lamp light falls on them. Baked once from the shared height model's
// works (shared/terrain/works.js), so the paint is on exactly the ground the
// model grades and nothing is positioned here.
//
// Worked ground covers a few percent of a base that spans kilometres, so the
// plan is kept in tiles: a small index texture says, for each 64 m square of
// the base, which tile of an atlas holds it (or none). A tile is 32 x 32
// texels with a border of one, two metres a texel. What is stored are
// distances, not colours: metres inside each class of work, which stay sharp
// under linear filtering at any magnification (an edge is where the distance
// passes zero), so a kerb is as crisp at a rover's wheel as from the air.
//
//   tPlanI  index, RGBA8 nearest: tile column, tile row, 255 where there is one
//   tPlanA  RGBA16F linear: metres inside graded ground / a road (from its edge) /
//           what is laid or cut (platform, slab, pit floor) / earth (bank, heap, backfill)
//   tPlanB  RGBA8 nearest: road (half width in quarter metres, +128 for the avenue),
//           laid kind (1 platform, 2 slab, 3 pit, 4 quarry), earth kind (1 backfill,
//           2 bank, 3 spoil, 4 feed, 5 tailings), direction of the laid strips (0..255 = 0..90 deg)
//   tPlanL  R8 linear: lamp light, the square root of it (0..1): every lamp's
//           pool added up, each falling off softly with distance (lampLight below),
//           so a lit street is one band of light with a brighter place under each lamp
import * as THREE from 'three';
import { PAINT_REACH } from '../../../../shared/terrain/works.js';

export const PLAN_TILE_M = 64, PLAN_TEXELS = 32;

// How a lamp's light falls on the ground: brightest under the bulb, down to a
// tenth at about one and a half times its old hard radius (`range`), gone at
// LAMP_REACH times it. The same curve is in LAMP_GLSL, for the few pools the
// ground is given as uniforms (natural ground, a machine's work light).
export const LAMP_REACH = 2.6;
export function lampLight(r, range) {
  if (!(range > 0) || r >= LAMP_REACH * range) return 0;
  const a = r / (0.62 * range), e = r / (LAMP_REACH * range), fade = 1 - e * e * (3 - 2 * e);
  return 0.9 * fade / Math.pow(1 + a * a, 1.5);
}
export const LAMP_GLSL = /* glsl */ `
float adfLampLight(float r, float range) {
  float a = r / (0.62 * range), e = clamp(r / (${LAMP_REACH.toFixed(1)} * range), 0.0, 1.0);
  return 0.9 * (1.0 - e * e * (3.0 - 2.0 * e)) / pow(1.0 + a * a, 1.5);
}`;
const T = PLAN_TEXELS, SLOT = T + 2;

/**
 * model: the shared terrain model. heightAt: the ground (for the lamps' heights above it).
 * breathe: optional async function to hand the frame back between tiles.
 * Returns null when the site has no works.
 */
export async function bakePlan(model, { breathe = null, sliceMs = 6 } = {}) {
  const works = model.works;
  if (!works || !works.count) return null;
  const G = PLAN_TILE_M, s = G / T;
  const gx0 = Math.floor(works.box[0] / G), gz0 = Math.floor(works.box[1] / G), nx = Math.floor(works.box[2] / G) - gx0 + 1, nz = Math.floor(works.box[3] / G) - gz0 + 1;
  // Which squares hold anything. A tile's border reaches a texel into its neighbours, so the test is that much wider.
  const want = [];
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const x0 = (gx0 + i) * G, z0 = (gz0 + j) * G;
    if (works.occupied(x0 - s, z0 - s, x0 + G + s, z0 + G + s)) want.push(i, j);
  }
  const out = new Float32Array(8), tiles = [];
  let end = performance.now() + sliceMs;
  for (let k = 0; k < want.length; k += 2) {
    const i = want[k], j = want[k + 1], x0 = (gx0 + i) * G, z0 = (gz0 + j) * G;
    const a = new Float32Array(SLOT * SLOT * 4), b = new Uint8Array(SLOT * SLOT * 4);
    let any = false;
    for (let v = 0; v < SLOT; v++) for (let u = 0; u < SLOT; u++) {
      const o = (v * SLOT + u) * 4;
      if (works.paint(x0 + (u - 0.5) * s, z0 + (v - 0.5) * s, out)) any = true;
      a[o] = out[0]; a[o + 1] = out[1]; a[o + 2] = out[2]; a[o + 3] = out[3];
      b[o] = out[4]; b[o + 1] = out[5]; b[o + 2] = out[6]; b[o + 3] = Math.round(out[7] / (Math.PI / 2) * 255);
    }
    if (any) tiles.push({ i, j, a, b });
    if (breathe && performance.now() > end) { await breathe(); end = performance.now() + sliceMs; }
  }
  if (!tiles.length) return null;
  const cols = Math.min(255, Math.ceil(Math.sqrt(tiles.length))), rows = Math.ceil(tiles.length / cols), W = cols * SLOT, Hh = rows * SLOT;
  const index = new Uint8Array(nx * nz * 4), A = new Uint16Array(W * Hh * 4), B = new Uint8Array(W * Hh * 4), Lm = new Uint8Array(W * Hh);
  const half = THREE.DataUtils.toHalfFloat, far = half(-PAINT_REACH);
  A.fill(far);
  const slotOf = new Map();
  tiles.forEach((t, n) => {
    const sx = n % cols, sy = Math.floor(n / cols), q = (t.j * nx + t.i) * 4;
    index[q] = sx; index[q + 1] = sy; index[q + 2] = 255; index[q + 3] = 255;
    slotOf.set(t.j * nx + t.i, n);
    for (let v = 0; v < SLOT; v++) {
      const row = ((sy * SLOT + v) * W + sx * SLOT) * 4;
      for (let u = 0; u < SLOT * 4; u++) A[row + u] = half(Math.max(-PAINT_REACH, Math.min(60, t.a[v * SLOT * 4 + u])));
      B.set(t.b.subarray(v * SLOT * 4, (v + 1) * SLOT * 4), row);
    }
  });

  // Lamp light: each lamp into the texels its light reaches, added up.
  const lamps = model.layout?.lamps || [], sum = new Float32Array(W * Hh);
  for (const l of lamps) {
    const [lx, ly, lz, range] = l, up = ly - model.heightAt(lx, lz);
    if (!(range > up)) continue;
    // (A bulb high on a mast lights a wider, weaker pool: the same light over more ground.)
    const r = LAMP_REACH * range, weak = Math.min(1, 36 / Math.max(36, up * up));
    for (let tj = Math.floor((lz - r - s) / G) - gz0; tj <= Math.floor((lz + r + s) / G) - gz0; tj++) for (let ti = Math.floor((lx - r - s) / G) - gx0; ti <= Math.floor((lx + r + s) / G) - gx0; ti++) {
      if (ti < 0 || tj < 0 || ti >= nx || tj >= nz) continue;
      const n = slotOf.get(tj * nx + ti);
      if (n === undefined) continue;
      const sx = n % cols, sy = Math.floor(n / cols), x0 = (gx0 + ti) * G, z0 = (gz0 + tj) * G;
      const u0 = Math.max(0, Math.floor((lx - r - x0) / s + 0.5)), u1 = Math.min(SLOT - 1, Math.ceil((lx + r - x0) / s + 0.5));
      const v0 = Math.max(0, Math.floor((lz - r - z0) / s + 0.5)), v1 = Math.min(SLOT - 1, Math.ceil((lz + r - z0) / s + 0.5));
      for (let v = v0; v <= v1; v++) for (let u = u0; u <= u1; u++) {
        const dx = x0 + (u - 0.5) * s - lx, dz = z0 + (v - 0.5) * s - lz, k = weak * lampLight(Math.sqrt(dx * dx + dz * dz), range);
        if (k > 0) sum[(sy * SLOT + v) * W + sx * SLOT + u] += k;
      }
    }
  }
  for (let i = 0; i < sum.length; i++) Lm[i] = Math.round(255 * Math.sqrt(Math.min(1, sum[i])));

  const tex = (data, w, h, format, type, filter) => {
    const t = new THREE.DataTexture(data, w, h, format, type);
    t.minFilter = t.magFilter = filter; t.generateMipmaps = false; t.colorSpace = THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping; t.needsUpdate = true;
    return t;
  };
  const textures = {
    index: tex(index, nx, nz, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.NearestFilter),
    a: tex(A, W, Hh, THREE.RGBAFormat, THREE.HalfFloatType, THREE.LinearFilter),
    b: tex(B, W, Hh, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.NearestFilter),
    lamp: tex(Lm, W, Hh, THREE.RedFormat, THREE.UnsignedByteType, THREE.LinearFilter),
  };
  // The way the base lies: along its avenue (or its first road). Floors are trimmed in passes that way.
  const road = works.list.find((w) => w.t === 'road' && w.kind === 'avenue') || works.list.find((w) => w.t === 'road');
  let ax = 1, az = 0;
  if (road) { const p = road.pts[0], q = road.pts[road.pts.length - 1], l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1; ax = (q[0] - p[0]) / l; az = (q[1] - p[1]) / l; }
  return {
    ...textures, tiles: tiles.length, lamps: lamps.length, bytes: A.byteLength + B.byteLength + Lm.byteLength + index.byteLength,
    grid: new THREE.Vector4(gx0 * G, gz0 * G, 1 / G, T), size: new THREE.Vector4(1 / W, 1 / Hh, nx, nz), axis: new THREE.Vector2(ax, az),
    /** Whether any tile lies within r metres of (x, z): the ground's vertices carry it, so pixels away from the base never look. */
    near(x, z, r) {
      const i0 = Math.max(0, Math.floor((x - r) / G) - gx0), i1 = Math.min(nx - 1, Math.floor((x + r) / G) - gx0);
      const j0 = Math.max(0, Math.floor((z - r) / G) - gz0), j1 = Math.min(nz - 1, Math.floor((z + r) / G) - gz0);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (index[(j * nx + i) * 4 + 2]) return true;
      return false;
    },
    box: [gx0 * G, gz0 * G, (gx0 + nx) * G, (gz0 + nz) * G],
    dispose() { for (const t of Object.values(textures)) t.dispose(); },
  };
}

// ---------------------------------------------------------------------------
// The painter's side. PLAN_PARS goes with the surface's declarations, PLAN_MAIN
// inside its main block after the natural ground has its colour `c`. It reads p
// (ground position), fp (metres a pixel), mid and fin (the pattern at two
// scales), dist; it repaints c, sets wCov (how much of the pixel is worked
// ground) and gLampMap.
export const PLAN_PARS = /* glsl */ `
uniform sampler2D tPlanI; uniform sampler2D tPlanA; uniform sampler2D tPlanB; uniform sampler2D tPlanL;
uniform vec4 uPlan;       // x and z of the tile grid's corner, 1 / tile size, texels a tile
uniform vec4 uPlanTex;    // 1 / atlas width and height, tiles across and down
uniform vec2 uPlanAxis;   // the way the base lies
uniform vec3 uCSinter, uCGlass;
varying float vWk;
`;

export const PLAN_MAIN = /* glsl */ `
if (vWk > 0.0) {
  vec2 pq = (p - uPlan.xy) * uPlan.z;
  if (pq.x >= 0.0 && pq.y >= 0.0 && pq.x < uPlanTex.z && pq.y < uPlanTex.w) {
    vec4 slot = texelFetch(tPlanI, ivec2(pq), 0);
    if (slot.b > 0.5) {
      vec2 puv = (floor(slot.xy * 255.0 + 0.5) * (uPlan.w + 2.0) + 1.0 + fract(pq) * uPlan.w) * uPlanTex.xy;
      vec4 A = textureLod(tPlanA, puv, 0.0), B = floor(textureLod(tPlanB, puv, 0.0) * 255.0 + 0.5);
      #ifdef ADF_READS
      gReads += 3.0;
      #endif
      // An edge is a pixel soft, wherever it is seen from.
      float aa = max(fp, 0.01) * 0.75;
      #define INSIDE(d) smoothstep(-aa, aa, d)
      // A band along an edge: 1 from the edge to wide metres in. Far off it is kept a pixel wide while it can be.
      #define BAND(d, wide) (1.0 - smoothstep(-aa, aa, (d) - max(wide, min(fp * 0.9, 3.0 * (wide)))))
      vec2 along = vec2(dot(p, uPlanAxis), dot(p, vec2(-uPlanAxis.y, uPlanAxis.x)));
      float grain = mid.r * 0.6 + fin.r * 0.4, kNear = 1.0 - smoothstep(0.25, 0.7, fp);

      // ---- graded ground: compacted, a shade off the land round it, trimmed in passes six metres wide.
      float inG = INSIDE(A.r);
      if (inG > 0.0) {
        vec3 base = mix(uCDust, uCRegolith, 0.55), edge = mix(uCRegolith, uCDark, 0.35);
        float pass = step(0.5, fract(along.y / 12.0)) * (1.0 - smoothstep(0.6, 1.6, fp / 6.0));
        vec3 g = mix(base, edge, 0.03 + 0.16 * pass + 0.12 * gStep(0.55, grain));
        // The blade's overlap between passes, and wheel tracks wandering across them.
        g *= 1.0 - 0.07 * gLine(abs(fract(along.y / 6.0) - 0.5) * 6.0, 0.16) * kNear;
        float trk = abs(fract((along.y + 5.0 * (mid.r - 0.5)) / 7.3) - 0.5) * 7.3;
        g *= 1.0 - 0.09 * (gLine(abs(trk - 1.1), 0.2)) * step(0.45, wnd.r + fin.r * 0.3) * kNear;
        g = mix(g, uCPebble, 0.4 * gStep(0.74, mic.g) * KEEP(0.05));
        g = mix(g, edge, BAND(A.r, 1.1) * 0.5);
        c = mix(c, g, inG);
      }

      // ---- roads: unpaved streets. Compacted regolith with nothing painted on it. The two lanes the
      // machines keep (right of the crown by a quarter of the road's width, 2.4 m at most: the rule their
      // programs are written with) are beaten a tone darker and carry the ruts; dust lies on the crown and
      // the shoulders; the grader's windrow runs down an edge where no floor or other road meets it.
      float hw = mod(B.r, 128.0) * 0.25, ave = step(127.5, B.r);
      // (Far off a road is kept wide enough to be seen: the plan of the base is drawn with them.)
      float dR = A.g + clamp(0.75 * fp - hw, 0.0, 6.0);
      float inR = INSIDE(dR);
      // Where the road runs through open ground (not along a floor, a pad or a bank).
      float openV = (1.0 - INSIDE(A.r + 0.4)) * (1.0 - INSIDE(A.b + 0.4)) * (1.0 - step(0.5, B.b) * INSIDE(A.a + 0.4));
      if (inR > 0.0) {
        float ctr = hw - A.g;                       // metres from the middle of the road
        // (From the air the lanes are too fine to see: the whole road goes a tone down instead, and the plan still reads.)
        float kFar = smoothstep(0.35, 1.4, fp);
        vec3 road = mix(uCRegolith, uCDark, 0.38 + 0.2 * kFar), beaten = mix(uCRegolith, uCDark, 0.72), dusty = mix(uCRegolith, uCDust, 0.45);
        // (Nobody drives a ruled line: the lanes wander a hand's width or two along the road.)
        float wob = 0.8 * (mid.r - 0.5) + 0.3 * (fin.r - 0.5);
        float dl = abs(ctr - min(hw * 0.5, 2.4)) + 0.5 * wob;
        // Stretches where dust has settled since the last pass of the grader.
        // (long stretches, not patches: the broad pattern only)
        vec3 r = mix(road, dusty, 0.3 * (1.0 - kFar) * gStep(0.5, wnd.r * 0.8 + (mid.r - 0.5) * 0.12));
        float lane = 1.0 - smoothstep(1.3 - aa, 1.85 + aa, dl);
        r = mix(r, beaten, lane * (0.46 + 0.12 * gStep(0.45, mid.r * 0.6 + fin.r * 0.4)) * (1.0 - 0.6 * kFar));
        // The ruts: a pair to a lane, a machine's track apart, deeper in places.
        r *= 1.0 - 0.17 * gLine(abs(dl - 1.2), 0.24) * kNear * (0.4 + 0.6 * gStep(0.4, fin.r * 0.6 + mid.r * 0.4));
        // Close to: the stones rolled into the surface, and the cleats' marks across the ruts.
        r = mix(r, uCPebble, 0.45 * gStep(0.72, mic.g) * KEEP(0.05));
        r *= 1.0 - 0.05 * step(0.5, fract(dot(p, uPlanAxis) / 0.5)) * lane * KEEP(0.1) * gLine(abs(dl - 1.2), 0.3);
        // The windrow: what the blade left along the edge, loose and a shade paler, broken where machines cross.
        float row = (1.0 - smoothstep(-aa, aa, A.g - 0.45 - 0.25 * (fin.r - 0.5))) * KEEP(1.0) * openV * gStep(0.2, mid.r * 0.5 + fin.r * 0.5);
        r = mix(r, mix(uCRegolith, uCDustPale, 0.55), 0.5 * row);
        c = mix(c, r, inR);
      }
      // The drain: a shallow cut a stride outside the edge, where the road runs through open ground.
      if (hw > 0.0 && A.g < 0.0 && A.g > -2.4) {
        float vg = -A.g, out1 = (1.0 - inR) * openV * KEEP(0.9);
        c = mix(c, mix(uCRegolith, uCFresh, 0.4), 0.3 * (1.0 - smoothstep(0.2, 0.9, vg)) * out1);
        c = mix(c, mix(uCDark, uCFresh, 0.3), 0.6 * gLine(abs(vg - 1.25 + 0.3 * (mid.r - 0.5)), 0.3) * out1 * gStep(0.3, wnd.r * 0.5 + mid.r * 0.5));
      }

      // ---- what is laid or cut: platforms, sintered slabs, pit floors, the quarry floor.
      float inP = INSIDE(A.b);
      if (inP > 0.0) {
        float th = B.a * (1.5708 / 255.0), cs = cos(th), sn = sin(th);
        vec2 lp = vec2(p.x * cs - p.y * sn, p.x * sn + p.y * cs);
        vec3 k;
        if (B.g < 1.5) {
          // A platform: levelled and rolled hard, edged with a narrow cast kerb.
          k = mix(uCDark, uCRegolith, 0.3) * (1.0 + 0.05 * (gStep(0.5, grain) - 0.5));
          k = mix(k, mix(uCDustPale, vec3(0.92, 0.9, 0.86), 0.3), BAND(A.b, 0.35) * 0.85);
        } else if (B.g < 2.5) {
          // A sintered slab: laid in strips four metres wide, alternately a shade apart, jointed between and across.
          vec3 sA = uCSinter, sB = mix(uCSinter, uCGlass, 0.6);
          k = mix(sA, sB, step(0.5, fract(lp.x / 8.0)));
          k *= 1.0 + 0.06 * (step(0.6, fin.a) - 0.5) * kNear;
          float jx = abs(fract(lp.x / 4.0 + 0.5) - 0.5) * 4.0, jz = abs(fract(lp.y / 4.0 + 0.5) - 0.5) * 4.0;
          k = mix(k, uCGlass * 0.62, max(gLine(jx, 0.07), gLine(jz, 0.05) * 0.7) * (1.0 - smoothstep(0.1, 0.4, fp)));
          k = mix(k, uCGlass * 0.7, BAND(A.b, 0.35));
        } else if (B.g < 3.5) {
          // The floor of a reactor's pit: compacted, dark.
          k = mix(uCDark, uCRegolith, 0.15);
        } else {
          // The quarry floor: raw cut ground, in the excavator's bites.
          k = mix(mix(uCFresh, uCDark, 0.5), mix(uCDark, vec3(0.12, 0.085, 0.08), 0.45), 0.3 * step(0.5, fin.a) + 0.25 * gStep(0.55, grain));
        }
        c = mix(c, k, inP);
      }

      // ---- earth: banks, heaps, backfilled trenches.
      float thin = step(B.b, 1.5);
      float dE = A.a + thin * clamp(0.8 * fp - 1.1, 0.0, 5.0);
      float inE = INSIDE(dE) * step(0.5, B.b);
      if (inE > 0.0) {
        vec3 e;
        if (B.b < 1.5) e = mix(uCDark, uCFresh, 0.4);                                     // backfill over a cable
        else if (B.b < 2.5) e = mix(mix(uCRegolith, uCDust, 0.35), mix(uCRegolith, uCDark, 0.5), 0.2 * gStep(0.5, grain) + 0.3 * INSIDE(A.a - 3.2));
        else if (B.b < 3.5) e = mix(uCRegolith, uCFresh, 0.5);                            // spoil
        else if (B.b < 4.5) e = mix(uCDark, uCFresh, 0.5);                                // screened feed
        else e = mix(uCDustPale, vec3(0.6, 0.585, 0.56), 0.5);                            // dry tailings
        // Tipped soil: clods and a darker fleck, near to.
        e *= 1.0 + (1.0 - thin) * (0.07 * (gStep(0.5, fin.r) - 0.5) - 0.08 * gStep(0.62, mic.r) * KEEP(0.06));
        c = mix(c, e, inE * mix(1.0, 0.8, thin * max(inR, inP)));
      }
      wCov = max(max(inG, inR), max(inP, inE));
      if (uSurf.x > 0.001) { float lm = textureLod(tPlanL, puv, 0.0).r; gLampMap = lm * lm; }
    }
  }
}
`;
