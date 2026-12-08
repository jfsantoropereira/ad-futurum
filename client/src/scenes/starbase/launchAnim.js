// Starbase V3 flight: deluge, 33-Raptor ignition and liftoff off Pad 2,
// pitchover over the Gulf, hot staging, booster boostback and chopstick
// catch, then four time-lapse tanker launches alternating between both pads.
// Everything here is a pure function of mission time t (0..65 s, see
// space/missionProfile.js), so a frozen ?demoT capture, a scrubbed demo and a
// live transit all draw the same picture for the same t.
//
// Painted look: plumes are layered lathe shells with flat colour bands and
// Mach diamond stripes, steam and dust are cel-banded instanced puffs that
// dissolve away (opaque, so no sorting soup), and ground glow is one flat
// decal per pad. Night light on the tower comes from coast flood lamps
// handed back through onLamps().
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createStackV3Rig, STARSHIP_V3 } from '../../gfx/starshipV3.js';

const { BOOSTER_H, BOOSTER_CATCH_Y } = STARSHIP_V3;
export const LAUNCH_END = 65;
const D2R = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a, b, k) => a + (b - a) * k;
const UP = new THREE.Vector3(0, 1, 0);
// Out over the beach and the Gulf, east-southeast.
const GULF = new THREE.Vector3(0.94, 0, 0.34).normalize();
const TILT = new THREE.Vector3().crossVectors(UP, GULF).normalize();   // pitching about this axis leans +Y towards GULF
const COM = 30;   // booster turns about this height above its nozzles

/** Short label for the HUD. */
export function launchPhase(t) {
  if (t < 14) return 'LIFTOFF';
  if (t < 18.5) return 'MAX-Q';
  if (t < 22) return 'ASCENT';
  if (t < 29.6) return 'HOT-STAGE';
  if (t < 32) return 'BOOSTBACK';
  if (t < 37) return 'RETURN';
  if (t < 45) return 'BOOSTER CATCH';
  return 'TANKER CADENCE';
}

// ---- flight clock ------------------------------------------------------
// Mission seconds map to real flight seconds since liftoff through a warp:
// real time for liftoff (t 6..11.6), hot staging (22..26) and the catch
// (37..), compressed in between so the climb to 68 km, the coast to a 96 km
// apogee and the plunge home each fit a few seconds of screen time.
const LIFTOFF = 6.0;
const WARP = [[0, 1], [11.6, 1], [14.0, 19.2], [19.0, 19.4], [21.6, 2.4], [23, 2], [25.8, 2], [28.6, 6], [29.6, 18.2],
  [31.6, 18.2], [32.8, 37.75], [35.2, 37.75], [37.2, 1], [LAUNCH_END, 1]];
function warpRate(t) {
  let i = 0; while (i < WARP.length - 2 && t > WARP[i + 1][0]) i++;
  const [a, wa] = WARP[i], [b, wb] = WARP[i + 1];
  return wa + (wb - wa) * smooth(a, b, t);
}
const CLOCK = (() => {
  const dt = 0.01, n = Math.ceil((LAUNCH_END - LIFTOFF) / dt) + 2, s = new Float32Array(n);
  for (let i = 1; i < n; i++) s[i] = s[i - 1] + warpRate(LIFTOFF + (i - 0.5) * dt) * dt;
  return { dt, n, s };
})();
/** Real seconds since liftoff at mission time t. */
export function flightSeconds(t) {
  if (!(t > LIFTOFF)) return 0;
  const f = Math.min((t - LIFTOFF) / CLOCK.dt, CLOCK.n - 1.001), i = Math.floor(f);
  return lerp(CLOCK.s[i], CLOCK.s[i + 1], f - i);
}

// ---- ascent profile ----------------------------------------------------
// Integrated once in real seconds: thrust-to-weight builds as propellant
// burns off, the gravity turn starts once the stack is above the tower and
// leans hard after Max-Q. Hot staging at 160 s: ~68 km up, ~58 km out over
// the Gulf, flying ~67 deg from vertical at ~1.4 km/s. The ship then keeps
// climbing and leaning toward orbit.
const STAGE_S = 160;
const ASC = (() => {
  const dt = 0.05, n = Math.ceil(430 / dt) + 2;
  const alt = new Float32Array(n), dn = new Float32Array(n), th = new Float32Array(n), vel = new Float32Array(n);
  let a = 0, d = 0, v = 0;
  for (let i = 0; i < n; i++) {
    const s = i * dt, acc = s < STAGE_S ? 4.6 + 0.052 * s : 9;
    const theta = (15 * smooth(4, 60, s) + 53 * Math.pow(smooth(40, 165, s), 1.9) + 15 * smooth(165, 330, s)) * D2R;
    alt[i] = a; dn[i] = d; th[i] = theta; vel[i] = v;
    a += v * Math.cos(theta) * dt; d += v * Math.sin(theta) * dt; v += acc * dt;
  }
  return { dt, n, alt, dn, th, vel };
})();
/** Ascent state at real flight second s: alt, dn (m), th (rad from vertical), v (m/s). */
function ascentAt(s, out) {
  const f = clamp(s, 0, (ASC.n - 1.001) * ASC.dt) / ASC.dt, i = Math.floor(f), k = f - i;
  out.alt = lerp(ASC.alt[i], ASC.alt[i + 1], k);
  out.dn = lerp(ASC.dn[i], ASC.dn[i + 1], k);
  out.th = lerp(ASC.th[i], ASC.th[i + 1], k);
  out.v = lerp(ASC.vel[i], ASC.vel[i + 1], k);
  return out;
}

/** 1D cubic Hermite through knots [t, value, slope]. */
function hermite(knots, t) {
  if (t <= knots[0][0]) return knots[0][1];
  const last = knots[knots.length - 1];
  if (t >= last[0]) return last[1];
  let i = 0; while (t > knots[i + 1][0]) i++;
  const [t0, p0, v0] = knots[i], [t1, p1, v1] = knots[i + 1], h = t1 - t0, s = (t - t0) / h, s2 = s * s, s3 = s2 * s;
  return (2 * s3 - 3 * s2 + 1) * p0 + (s3 - 2 * s2 + s) * h * v0 + (-2 * s3 + 3 * s2) * p1 + (s3 - s2) * h * v1;
}

// Booster path after separation, as its turning point: downrange along GULF
// from the Pad 2 mount, and world height, as functions of real flight
// seconds. Coast and flip, boostback near a 96 km apogee, the fall home
// through the stratosphere, then the landing burn from ~1 km into the arms.
const SEP_T = 24.5;
const BOOSTER_PATH = (() => {
  const s0 = flightSeconds(SEP_T), a = ascentAt(s0, {});
  const dn0 = a.dn + Math.sin(a.th) * COM, y0 = 19.5 + a.alt + Math.cos(a.th) * COM;
  const vd = a.v * Math.sin(a.th), vy = a.v * Math.cos(a.th);
  const catchCom = 19.5 + 6 + COM;   // base at the catch height, upright
  const S = flightSeconds;
  const sB = S(29.6), sE = S(31.9), sL = S(37);
  return {
    theta0: a.th, dn0, y0,
    down: [[s0, dn0, vd], [sB, dn0 + vd * (sB - s0) * 0.84, vd * 0.62], [sE, dn0 + vd * (sB - s0) * 0.84 + 7000, -1100],
      [S(33.4), 34000, -820], [S(35.6), 2600, -160], [sL, 70, -4], [S(40.8), 0, 0], [S(46), 0, 0]],
    y: [[s0, y0, vy], [sB, y0 + 12500, 330], [sE + 4, 96300, 0], [S(33.4), 82000, -820], [S(35.6), 24000, -900],
      [sL, 1050, -260], [S(39.2), 330, -170], [S(41), 115, -40], [S(42.6), catchCom + 1, -0.8], [S(44.0), catchCom, 0]],
  };
})();

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---- plumes ------------------------------------------------------------
/** Lathe along -Y, unit length; r(u) for u in 0..1 of `len`. aU carries u. */
function lathe(r, len = 1, steps = 28, seg = 18) {
  const pts = [];
  for (let i = 0; i <= steps; i++) { const u = i / steps; pts.push(new THREE.Vector2(Math.max(1e-3, r(u)), -u * len)); }
  const g = new THREE.LatheGeometry(pts, seg);
  const p = g.attributes.position, au = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) au[i] = clamp(-p.getY(i) / len, 0, 1);
  g.setAttribute('aU', new THREE.BufferAttribute(au, 1));
  g.deleteAttribute('uv');
  return g;
}
const MANTLE_R = (u) => (1 + 1.45 * Math.pow(u, 0.75)) * Math.sqrt(Math.max(0, 1 - u ** 4));
const CORE_R = (u) => 0.68 * Math.pow(1 - u, 0.55) * (0.8 + 0.2 * Math.abs(Math.cos(u * Math.PI * 5)));

// Short fixed tongues (trench exhaust, the hot-stage vent ring).
const PLUME_VERT = /* glsl */`
  attribute float aU;
  varying float vU; varying vec3 vN; varying vec3 vV;
  void main() {
    vU = aU;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vV = -mv.xyz; vN = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mv;
  }`;
// Flat bands, never a smooth gradient: white-lilac methalox core with shock
// stripes, then amber, orange and a thin red edge where CO burns in air.
// uVac takes the air away: pale violet and wider.
const PLUME_FRAG = /* glsl */`
  uniform float uI, uTime, uSeed, uLayer, uVac, uDia, uGlow;
  uniform vec3 uHot, uLilac, uGold, uAmb, uRed, uBlue;
  varying float vU; varying vec3 vN; varying vec3 vV;
  void main() {
    float face = abs(dot(normalize(vN), normalize(vV)));
    float flick = 0.05 * sin(uTime * 41.0 + uSeed * 17.0 + vU * 23.0) + 0.03 * sin(uTime * 23.0 + uSeed * 5.0);
    vec3 c; float a;
    if (uLayer > 0.5) {
      float h = ((1.0 - vU) * (0.55 + 0.45 * face) + flick) * min(1.0, uI * 1.4);
      float dia = abs(cos(vU * 3.14159 * uDia));
      if (dia > 0.86 && vU < 0.8) h += 0.3;
      if (h < 0.12) discard;
      c = h > 0.72 ? uHot : h > 0.42 ? mix(uHot, uLilac, 0.55) : uLilac;
      a = h > 0.42 ? 1.0 : 0.85;
    } else {
      float h = ((1.0 - pow(vU, 0.8)) * (0.3 + 0.7 * face) + flick) * uI;
      if (h < mix(0.07, 0.22, uVac)) discard;
      c = h > 0.6 ? uGold : h > 0.36 ? uAmb : h > 0.17 ? mix(uAmb, uRed, 0.6) : uRed;
      a = h > 0.6 ? 0.9 : h > 0.36 ? 0.78 : h > 0.17 ? 0.55 : 0.28;
    }
    c = mix(c, mix(uBlue, uHot, step(0.5, uLayer) * 0.5), uVac * 0.85);
    a *= mix(1.0, 0.72, uVac);
    gl_FragColor = vec4(c, a);
    #include <colorspace_fragment>
    gl_FragColor.rgb *= gl_FragColor.a;
    gl_FragColor.a *= 1.0 - uGlow;
  }`;
const TIME = { value: 0 };
const PREMULT = { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor };
function plumeMaterial(layer, vac, dia = 5) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uI: { value: 0 }, uTime: TIME, uSeed: { value: Math.random() * 10 }, uLayer: { value: layer }, uVac: { value: vac }, uDia: { value: dia }, uGlow: { value: 0 },
      uHot: { value: new THREE.Color('#ffffff') }, uLilac: { value: new THREE.Color('#e4d8ff') }, uGold: { value: new THREE.Color('#ffd08a') },
      uAmb: { value: new THREE.Color('#ff9a4a') }, uRed: { value: new THREE.Color('#e2573a') }, uBlue: { value: new THREE.Color('#b3a4ff') },
    },
    vertexShader: PLUME_VERT, fragmentShader: PLUME_FRAG,
    transparent: true, depthWrite: false, ...PREMULT,
  });
}

// The engine plume proper. All 33 (or 13, or 3) Raptors sit so close that
// their jets merge a metre below the skirt into one column, as if from a
// single 9 m nozzle. One unit lathe is shaped on the GPU, in metres:
//   layer 0 mantle  hot CO burning in air at the edge: amber and orange
//   layer 1 sheath  the translucent blue-violet shear layer, pinched at each shock
//   layer 2 diamonds  the white-hot Mach disks, a chain of double cones
// uE is how far the jet has expanded into thinner air (0 sea level, 1 vacuum):
// the column flares into a wide bell, the shock cells stretch and fade, and
// without air the orange afterburning goes.
const FLAME_VERT = /* glsl */`
  attribute float aU;
  uniform float uLen, uFull, uR0, uE, uCellLen, uCells, uLayer, uTime, uSeed;
  varying float vX; varying float vCell; varying vec3 vN; varying vec3 vV;
  float cellAt(float s) { return s / uCellLen + 0.035 * sin(uTime * 19.0 + uSeed); }
  float radiusAt(float u) {
    float s = u * uLen, x = s / uFull, cu = cellAt(s);
    float bell = 13.0 * pow(uE, 1.5) * (1.0 - exp(-x * mix(2.5, 6.0, uE)));
    float R = uR0 * (1.0 + 0.12 * x + bell);
    float inCells = 1.0 - smoothstep(uCells - 0.3, uCells + 0.4, cu);
    float sea = 1.0 - uE;
    float pinch = sin(3.14159 * cu); pinch *= pinch;
    float close = mix(sqrt(max(0.0, 1.0 - pow(min(x, 1.0), 4.0))), 1.0, uE * uE);
    if (uLayer < 0.5) {
      float wob = 1.0 + 0.035 * sin(s * 0.21 + uTime * 23.0 + uSeed) * (0.3 + x);
      return R * (1.16 + 0.12 * sea * pinch * inCells) * wob * close;
    }
    if (uLayer < 1.5) return R * mix(0.72, 0.62 + 0.2 * pinch, inCells * sea) * close;
    float n = floor(cu + 0.5), f = abs(cu - n);
    float tri = max(0.0, 1.0 - f / 0.36);
    return uR0 * 0.8 * (1.0 + x * (0.4 + 4.0 * uE)) * pow(0.88, n) * tri * inCells
      * (1.0 + 0.07 * sin(uTime * 31.0 + n * 2.1 + uSeed));
  }
  void main() {
    float s = aU * uLen;
    vX = s / uFull; vCell = cellAt(s);
    float r = max(radiusAt(aU), 0.002);
    float dr = (radiusAt(min(aU + 0.004, 1.0)) - radiusAt(max(aU - 0.004, 0.0))) / 0.008;
    vec2 rad = normalize(position.xz + 1e-6);
    vec3 p = vec3(rad.x * r, -s, rad.y * r);
    vec3 nrm = normalize(vec3(rad.x * uLen, dr, rad.y * uLen));
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    vV = -mv.xyz; vN = normalize(normalMatrix * nrm);
    gl_Position = projectionMatrix * mv;
  }`;
const FLAME_FRAG = /* glsl */`
  uniform float uI, uE, uLayer, uTime, uSeed, uNight, uDia, uCells, uGlow;
  varying float vX; varying float vCell; varying vec3 vN; varying vec3 vV;
  vec3 lin(vec3 c) { return pow(c, vec3(2.2)); }
  void main() {
    float face = abs(dot(normalize(vN), normalize(vV)));
    float x = clamp(vX, 0.0, 1.0);
    float flick = 0.045 * sin(uTime * 41.0 + uSeed * 17.0 + vX * 30.0) + 0.03 * sin(uTime * 23.0 + uSeed * 5.0);
    float air = 1.0 - smoothstep(0.3, 0.88, uE);
    float shock = step(0.5, vCell) * (1.0 - step(uCells + 0.45, vCell)) * uDia
      * (1.0 - step(0.2, abs(vCell - floor(vCell + 0.5))));
    vec3 c; float a;
    if (uLayer < 0.5) {
      float h = ((1.0 - pow(x, 0.7)) * (0.3 + 0.7 * face) + flick) * uI;
      if (h < mix(0.2, 0.06, air)) discard;
      vec3 hot = h > 0.6 ? lin(vec3(1.0, 0.83, 0.56)) : h > 0.38 ? lin(vec3(1.0, 0.63, 0.32)) : h > 0.18 ? lin(vec3(0.97, 0.47, 0.27)) : lin(vec3(0.86, 0.36, 0.33));
      vec3 vac = h > 0.6 ? lin(vec3(0.86, 0.82, 1.0)) : h > 0.38 ? lin(vec3(0.72, 0.66, 1.0)) : h > 0.18 ? lin(vec3(0.6, 0.54, 0.96)) : lin(vec3(0.5, 0.45, 0.88));
      c = mix(vac, hot, air);
      a = h > 0.6 ? 0.82 : h > 0.38 ? 0.66 : h > 0.18 ? 0.46 : 0.24;
      a *= mix(0.42, 1.0, air);
    } else if (uLayer < 1.5) {
      float h = ((1.0 - pow(x, 0.6)) * (0.45 + 0.55 * face) + flick + 0.32 * shock) * uI;
      if (h < 0.1) discard;
      c = h > 0.78 ? lin(vec3(0.95, 0.92, 1.0)) : h > 0.48 ? lin(vec3(0.75, 0.68, 1.0)) : lin(vec3(0.56, 0.5, 0.98));
      a = h > 0.78 ? 0.92 : h > 0.48 ? 0.62 : 0.4;
      a *= mix(0.45, 1.0, 1.0 - uE);
    } else {
      float n = floor(vCell + 0.5);
      float h = (0.55 + 0.45 * face + flick) * uI * uDia * pow(0.9, n);
      if (h < 0.15) discard;
      c = h > 0.6 ? vec3(1.0) : h > 0.38 ? lin(vec3(0.97, 0.94, 1.0)) : lin(vec3(0.88, 0.8, 1.0));
      a = h > 0.38 ? 1.0 : 0.82;
    }
    // The first metres below the skirt: one white-hot sheet across every bell.
    c = mix(c, vec3(1.0), step(x, 0.025) * min(1.0, uI * 1.5) * 0.85);
    gl_FragColor = vec4(c, a);
    #include <colorspace_fragment>
    // Premultiplied: by day over a bright sky it is painted on; in thin air
    // and at night it adds light, so the bell glows against black.
    gl_FragColor.rgb *= gl_FragColor.a;
    gl_FragColor.a *= 1.0 - uGlow;
  }`;
const FLAME_GEO = (() => {
  // A unit cylinder of rings, denser near the nozzle where the shocks sit.
  const steps = 120, seg = 22, pos = [], au = [], idx = [];
  for (let i = 0; i <= steps; i++) {
    const u = Math.pow(i / steps, 1.35);
    for (let j = 0; j <= seg; j++) { const a = j / seg * Math.PI * 2; pos.push(Math.sin(a), 0, Math.cos(a)); au.push(u); }
    if (i < steps) for (let j = 0; j < seg; j++) { const k = i * (seg + 1) + j, l = k + seg + 1; idx.push(k, l, k + 1, k + 1, l, l + 1); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aU', new THREE.Float32BufferAttribute(au, 1));
  g.setIndex(idx);
  return g;
})();

// How far the jet opens out at altitude: ambient pressure falls with an
// ~8 km scale height, so the bell is well open at Max-Q and vast at 70 km.
const expansionAt = (alt) => 1 - Math.exp(-0.32 * Math.max(0, alt) / 8000);
/** Plume shape for an engine set at altitude alt: { r0, e, full, cells, cellLen, dia }. */
function engineSet(kind, alt, out = {}) {
  const e = expansionAt(alt);
  out.e = e;
  if (kind === 33) { out.r0 = 4.5; out.full = 150 * (1 + 2.3 * e); out.cells = 3; out.cellLen = 15 * (1 + 2.6 * e); out.dia = 1 - smooth(0.45, 0.8, e); }
  else if (kind === 13) { out.r0 = 3.3; out.full = 105 * (1 + 2.5 * e); out.cells = 3; out.cellLen = 14 * (1 + 2 * e); out.dia = 1 - smooth(0.45, 0.8, e); }
  else if (kind === 3) { out.r0 = 1.75; out.full = 62 * (1 + 3 * e); out.cells = 4; out.cellLen = 7.5 * (1 + 2 * e); out.dia = 1 - smooth(0.5, 0.85, e); }
  else { out.r0 = 3.1; out.full = 120 * (1 + 2.6 * e); out.cells = 2; out.cellLen = 12 * (1 + 2 * e); out.dia = 1 - smooth(0.4, 0.75, e); }
  return out;
}
/** Blend two engine sets (the landing burn's 13 to 3 step-down). */
function blendSets(a, b, k, out) {
  for (const f of ['r0', 'e', 'full', 'cells', 'cellLen', 'dia']) out[f] = lerp(a[f], b[f], k);
  return out;
}

// ---- puffs --------------------------------------------------------------
const PUFF_VERT = /* glsl */`
  attribute vec4 aPuff;   // heat, dissolve, seed, dust
  varying vec3 vN; varying vec4 vP; varying vec3 vO;
  void main() {
    float s = aPuff.z * 37.0;
    vec3 p = position + normal * (0.15 * sin(position.x * 2.3 + s) + 0.12 * sin(position.y * 3.1 + s * 1.7) + 0.1 * sin(position.z * 2.7 + s * 2.3));
    mat4 m = modelMatrix * instanceMatrix;
    vN = normalize(mat3(m) * normal); vP = aPuff; vO = position;
    gl_Position = projectionMatrix * viewMatrix * m * vec4(p, 1.0);
  }`;
const PUFF_FRAG = /* glsl */`
  uniform vec3 uSunDir, uSunCol, uSky, uWarm; uniform float uNight;
  varying vec3 vN; varying vec4 vP; varying vec3 vO;
  void main() {
    float n = fract(sin(dot(floor(vO * 4.0 + vP.z * 9.0), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
    if (n < vP.y) discard;
    vec3 N = normalize(vN);
    vec3 base = mix(vec3(0.9, 0.93, 0.95), vec3(0.74, 0.63, 0.5), vP.w);
    float l = dot(N, uSunDir);
    float band = l > 0.42 ? 1.0 : l > -0.05 ? 0.62 : 0.3;
    float sky = 0.75 + 0.25 * N.y;
    // By night the steam still catches the pad lamps: a floor under the sky light.
    vec3 c = base * (max(uSky * sky, vec3(0.12, 0.14, 0.2) * uNight * sky) + uSunCol * band);
    // Flame light from below and inside: two flat steps of warm colour, mixed
    // in rather than multiplied so lit steam glows instead of going brown.
    float under = 0.55 + 0.45 * clamp(-N.y, 0.0, 1.0);
    float heat = clamp(vP.x * under, 0.0, 1.0);
    vec3 warm = uWarm * mix(vec3(1.0), base, 0.35);
    c = heat > 0.5 ? mix(c, warm, 0.55 + 0.3 * heat) : heat > 0.18 ? mix(c, warm * 0.75, 0.45) : c;
    gl_FragColor = vec4(c, 1.0);
    #include <colorspace_fragment>
  }`;

const GLOW_FRAG = /* glsl */`
  uniform float uI; uniform vec3 uCol; varying vec2 vUv;
  void main() {
    float r = length(vUv * 2.0 - 1.0);
    float core = r < 0.24 ? 0.56 : r < 0.48 ? 0.30 : 0.0;
    float halo = (1.0 - smoothstep(0.42, 0.98, r)) * 0.24;
    float a = max(core, halo);
    if (a * uI < 0.004) discard;
    gl_FragColor = vec4(uCol * a * uI, 1.0);
    #include <colorspace_fragment>
  }`;
const GLOW_VERT = /* glsl */`varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

// Contrail tube along an ascent arc. aU is the arc's real flight second over
// its span, so the head can sit just behind the plume at any time warp.
// Condensation only forms in thick air, so the trail thins out with height.
const TRAIL_VERT = /* glsl */`
  attribute float aU; attribute float aAlt;
  varying float vU; varying float vAlt; varying vec3 vN;
  void main() {
    vU = aU; vAlt = aAlt;
    vN = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;
const TRAIL_FRAG = /* glsl */`
  uniform float uHead, uTail, uNight, uFade, uSoft;
  uniform vec2 uAltFade;
  uniform vec3 uSunDir, uSunCol, uSky;
  varying float vU; varying float vAlt; varying vec3 vN;
  void main() {
    if (vU > uHead || vU < uTail) discard;
    float headFade = smoothstep(uHead, max(uTail, uHead - uSoft), vU);
    float tailFade = smoothstep(uTail, min(uHead, uTail + 0.22), vU);
    float alpha = headFade * tailFade * uFade * (1.0 - smoothstep(uAltFade.x, uAltFade.y, vAlt));
    alpha = alpha > 0.6 ? 0.86 : alpha > 0.3 ? 0.6 : alpha > 0.1 ? 0.34 : 0.0;
    if (alpha < 0.04) discard;
    float l = dot(normalize(vN), uSunDir);
    float band = l > 0.35 ? 1.0 : l > -0.1 ? 0.68 : 0.38;
    vec3 base = vec3(0.92, 0.95, 0.98);
    vec3 col = base * (max(uSky * 0.85, vec3(0.14, 0.17, 0.24) * uNight) + uSunCol * band);
    gl_FragColor = vec4(col, alpha);
    #include <colorspace_fragment>
  }`;

const PUFF_CAP = 640;

/**
 * opts: { site, rig, parent, onLamps(list) }. Call update(t, now) every
 * frame with mission seconds (or null when nothing is flying).
 */
export function createLaunchAnim({ site, rig, parent, onLamps = () => {} }) {
  const [pad1, pad2] = site.pads;
  const root = new THREE.Group(); root.name = 'launch anim'; root.visible = false;
  const fx = new THREE.Group(); fx.name = 'launch fx';
  root.add(fx);
  parent.add(root);
  const M = [pad1, pad2].map((p) => new THREE.Vector3(p.mountWorld.x, 0, p.mountWorld.z));
  const TRENCH = [pad1, pad2].map((p) => new THREE.Vector3(Math.cos(p.trenchHeading), 0, -Math.sin(p.trenchHeading)));
  const ACROSS = TRENCH.map((d) => new THREE.Vector3(-d.z, 0, d.x));
  const YAW = [pad1, pad2].map((p) => p.armHeading + Math.PI / 2);
  const deckY = pad2.deckY, catchBase = pad2.catchY - BOOSTER_CATCH_Y;

  // ---- shared geometry and materials (built once) -----------------------
  const mantleGeo = lathe(MANTLE_R), coreGeo = lathe(CORE_R, 0.55);
  const burstGeo = (() => {
    const parts = [], coneM = lathe((u) => 0.55 + 1.9 * u * (1 - u * 0.5), 1, 8, 8);
    for (let i = 0; i < 28; i++) {
      const a = (i + 0.5) / 28 * Math.PI * 2, out = new THREE.Vector3(Math.cos(a), -0.28, Math.sin(a)).normalize();
      const m = new THREE.Matrix4().compose(new THREE.Vector3(Math.cos(a) * 4.4, 0, Math.sin(a) * 4.4),
        new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), out), new THREE.Vector3(1, 13, 1));
      parts.push(coneM.clone().applyMatrix4(m));
    }
    const g = mergeGeometries(parts, false); parts.forEach((p) => p.dispose()); coneM.dispose();
    return g;
  })();
  const glowGeo = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  const puffGeo = new THREE.IcosahedronGeometry(1, 2);
  const materials = [];
  const mat = (m) => { materials.push(m); return m; };
  const NIGHT = { value: 0 };

  /** A short fixed tongue of flame (trench exhaust). */
  function makeTongue(name, { vac = 0, dia = 5 } = {}) {
    const group = new THREE.Group(); group.name = name; group.visible = false;
    const m0 = mat(plumeMaterial(0, vac)), m1 = mat(plumeMaterial(1, vac, dia));
    const mantle = new THREE.Mesh(mantleGeo, m0), core = new THREE.Mesh(coreGeo, m1);
    mantle.renderOrder = 2; core.renderOrder = 3;
    group.add(mantle, core); fx.add(group);
    return {
      group,
      set(i, len, radius) {
        group.visible = i > 0.01 && len > 0.5;
        if (!group.visible) return;
        group.scale.set(radius, len, radius);
        m0.uniforms.uI.value = m1.uniforms.uI.value = i;
        m0.uniforms.uGlow.value = m1.uniforms.uGlow.value = 0.4 * NIGHT.value;
      },
    };
  }
  /** A merged engine plume, shaped per frame by engineSet(). */
  function makeFlame(name) {
    const group = new THREE.Group(); group.name = name; group.visible = false;
    const U = {
      uI: { value: 0 }, uLen: { value: 1 }, uFull: { value: 1 }, uR0: { value: 4.5 }, uE: { value: 0 },
      uCellLen: { value: 20 }, uCells: { value: 3 }, uDia: { value: 1 }, uNight: NIGHT, uTime: TIME, uSeed: { value: Math.random() * 10 }, uGlow: { value: 0 },
    };
    const layers = [0, 1, 2].map((layer) => {
      const m = mat(new THREE.ShaderMaterial({
        uniforms: { ...U, uLayer: { value: layer } }, vertexShader: FLAME_VERT, fragmentShader: FLAME_FRAG,
        transparent: true, depthWrite: false, ...PREMULT,
      }));
      const mesh = new THREE.Mesh(FLAME_GEO, m);
      mesh.renderOrder = 2 + layer; mesh.frustumCulled = false; mesh.raycast = () => {};
      group.add(mesh);
      return mesh;
    });
    fx.add(group);
    return {
      group,
      /** i intensity, len drawn length (m, after the ground), set from engineSet(). */
      set(i, len = 0, es = null) {
        group.visible = i > 0.01 && len > 0.5 && !!es;
        if (!group.visible) return;
        U.uI.value = i; U.uLen.value = len; U.uFull.value = es.full; U.uR0.value = es.r0; U.uE.value = es.e;
        U.uCellLen.value = es.cellLen; U.uCells.value = es.cells; U.uDia.value = es.dia;
        U.uGlow.value = Math.max(0.8 * smooth(0.2, 0.85, es.e), 0.45 * NIGHT.value);
        layers[2].visible = es.dia * i > 0.03;
      },
    };
  }
  const plumes = {
    hero: makeFlame('booster plume'),
    ship: makeFlame('ship plume'),
    tank: [makeFlame('pad1 tanker plume'), makeFlame('pad2 tanker plume')],
    trench: [0, 1].map((p) => [makeTongue(`pad${p + 1} trench a`, { dia: 0 }), makeTongue(`pad${p + 1} trench b`, { dia: 0 })]),
  };
  const burst = (() => {
    const group = new THREE.Group(); group.name = 'hot stage burst'; group.visible = false;
    const m0 = mat(plumeMaterial(0, 0)), m1 = mat(plumeMaterial(1, 0, 2));
    const a = new THREE.Mesh(burstGeo, m0), b = new THREE.Mesh(burstGeo, m1);
    b.scale.setScalar(0.7); a.renderOrder = 4; b.renderOrder = 5;
    group.add(a, b); fx.add(group);
    return {
      group,
      set(i, s, vac) {
        group.visible = i > 0.01; group.scale.setScalar(s);
        m0.uniforms.uI.value = m1.uniforms.uI.value = i;
        m0.uniforms.uVac.value = m1.uniforms.uVac.value = vac;
        m0.uniforms.uGlow.value = m1.uniforms.uGlow.value = Math.max(0.8 * vac, 0.4 * NIGHT.value);
      },
    };
  })();
  const glows = [0, 1].map((p) => {
    const m = mat(new THREE.ShaderMaterial({
      uniforms: { uI: { value: 0 }, uCol: { value: new THREE.Color('#ff9a45') } },
      vertexShader: GLOW_VERT, fragmentShader: GLOW_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -4,
    }));
    const mesh = new THREE.Mesh(glowGeo, m); mesh.name = `pad${p + 1} ground glow`;
    mesh.position.copy(M[p]).setY(0.35); mesh.rotation.y = [pad1, pad2][p].trenchHeading;
    mesh.scale.set(105, 1, 62); mesh.renderOrder = 1; mesh.visible = false;
    fx.add(mesh);
    return { mesh, set(i) { mesh.visible = i > 0.01; m.uniforms.uI.value = i; } };
  });
  const puffMat = mat(new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunCol: { value: new THREE.Color(0.7, 0.68, 0.62) },
      uSky: { value: new THREE.Color(0.45, 0.5, 0.58) }, uWarm: { value: new THREE.Color('#ff9442') }, uNight: { value: 0 },
    },
    vertexShader: PUFF_VERT, fragmentShader: PUFF_FRAG,
  }));
  const puffs = new THREE.InstancedMesh(puffGeo, puffMat, PUFF_CAP);
  puffs.name = 'steam and dust'; puffs.frustumCulled = false; puffs.raycast = () => {};
  puffs.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const puffData = new Float32Array(PUFF_CAP * 4);
  const puffAttr = new THREE.InstancedBufferAttribute(puffData, 4).setUsage(THREE.DynamicDrawUsage);
  puffGeo.setAttribute('aPuff', puffAttr);
  puffs.count = 0;
  fx.add(puffs);

  // ---- contrails ------------------------------------------------------------
  // A tube along an ascent arc, sampled in real flight seconds 0..span.
  const trailGeos = [], trailMats = [];
  function makeTrail(name, p, span, segs, radius) {
    const radial = 10, pts = [], alts = [], us = [], a = {};
    for (let i = 0; i <= segs; i++) {
      const sec = span * Math.pow(i / segs, 1.5);
      ascentAt(sec, a);
      pts.push(new THREE.Vector3().copy(M[p]).addScaledVector(GULF, a.dn).setY(deckY + a.alt));
      alts.push(a.alt); us.push(sec / span);
    }
    const pos = [], nor = [], au = [], aa = [], idx = [];
    const tan = new THREE.Vector3(), side = new THREE.Vector3(), bin = new THREE.Vector3();
    for (let i = 0; i <= segs; i++) {
      const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(segs, i + 1)];
      tan.subVectors(next, prev).normalize();
      side.crossVectors(tan, UP);
      if (side.lengthSq() < 1e-4) side.set(0, 0, 1); else side.normalize();
      bin.crossVectors(side, tan).normalize();
      const rad = radius(alts[i]);
      for (let j = 0; j < radial; j++) {
        const ang = (j / radial) * Math.PI * 2, ca = Math.cos(ang), sa = Math.sin(ang);
        const nx = side.x * ca + bin.x * sa, ny = side.y * ca + bin.y * sa, nz = side.z * ca + bin.z * sa;
        pos.push(pts[i].x + nx * rad, pts[i].y + ny * rad, pts[i].z + nz * rad);
        nor.push(nx, ny, nz); au.push(us[i]); aa.push(alts[i]);
      }
      if (i < segs) {
        const base = i * radial, nextBase = (i + 1) * radial;
        for (let j = 0; j < radial; j++) {
          const jn = (j + 1) % radial;
          idx.push(base + j, nextBase + j, nextBase + jn, base + j, nextBase + jn, base + jn);
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute('aU', new THREE.Float32BufferAttribute(au, 1));
    g.setAttribute('aAlt', new THREE.Float32BufferAttribute(aa, 1));
    g.setIndex(idx);
    trailGeos.push(g);
    const m = mat(new THREE.ShaderMaterial({
      uniforms: {
        uHead: { value: 0 }, uTail: { value: 0 }, uNight: { value: 0 }, uFade: { value: 1 }, uSoft: { value: 0.04 },
        uAltFade: { value: new THREE.Vector2(26000, 44000) },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunCol: { value: new THREE.Color(0.7, 0.68, 0.62) },
        uSky: { value: new THREE.Color(0.45, 0.5, 0.58) },
      },
      vertexShader: TRAIL_VERT, fragmentShader: TRAIL_FRAG,
      transparent: true, depthWrite: false,
    }));
    trailMats.push(m);
    const mesh = new THREE.Mesh(g, m);
    mesh.name = name; mesh.visible = false; mesh.renderOrder = 1; mesh.raycast = () => {};
    fx.add(mesh);
    return {
      mesh,
      /** head, tail in real flight seconds; fade 0..1. */
      set(head, tail, fade = 1, soft = 0.04) {
        mesh.visible = head > tail + 0.015 * span && fade > 0.02;
        if (!mesh.visible) return;
        m.uniforms.uHead.value = head / span; m.uniforms.uTail.value = tail / span;
        m.uniforms.uFade.value = fade; m.uniforms.uSoft.value = soft;
      },
    };
  }
  const HERO_TRAIL_S = STAGE_S + 6;
  const heroTrail = makeTrail('hero contrail', 1, HERO_TRAIL_S, 150, (alt) => 6 + alt * 0.0032);

  // ---- vehicles (built on first use; heavy) -----------------------------
  let hero = null, tankers = null;
  function build() {
    if (hero) return;
    const vehicles = new THREE.Group(); vehicles.name = 'launch vehicles';
    hero = createStackV3Rig({ variant: 'cargo', lod: 'hero', frost: true, flood: 1 });
    tankers = [0, 1].map(() => createStackV3Rig({ variant: 'tanker', lod: 'mid', frost: true, flood: 1 }));
    for (const r of [hero, ...tankers]) {
      // Ship and booster move on their own, in world coordinates.
      r.ship.group.position.set(0, 0, 0);
      r.setFlaps(0, 0);
      vehicles.add(r.group);
    }
    root.add(vehicles);
    rig.adopt(vehicles);
  }

  // ---- poses: pure functions of t ----------------------------------------
  const A = {}, _q = new THREE.Quaternion(), _qy = new THREE.Quaternion(), _v = new THREE.Vector3(), _w = new THREE.Vector3();
  function orient(q, theta, yaw) {
    _qy.setFromAxisAngle(UP, yaw);
    return q.setFromAxisAngle(TILT, theta).multiply(_qy);
  }
  const axisOf = (q, out) => out.set(0, 1, 0).applyQuaternion(q);

  // The ship pulls away on its own thrust; this only opens the first gap.
  const sepAt = (t) => 3 * smooth(SEP_T - 0.4, SEP_T + 0.6, t);
  /** Ascent stack base (booster nozzle plane) and attitude at mission time t. */
  function stackAt(t, pos, q) {
    ascentAt(flightSeconds(t), A);
    pos.copy(M[1]).addScaledVector(GULF, A.dn).setY(deckY + A.alt);
    orient(q, A.th, YAW[1]);
    return A.th;
  }
  function boosterTheta(t) {
    const t0 = BOOSTER_PATH.theta0;
    if (t < 25) return t0;
    if (t < 32) return t0 - 145 * D2R * smooth(25, 29.5, t);
    const flipped = t0 - 145 * D2R;
    if (t < 34.5) return lerp(flipped, 18 * D2R, smooth(32, 34.5, t));
    if (t < 38) return lerp(18 * D2R, 6 * D2R, smooth(34.5, 38, t));
    return lerp(6 * D2R, 0, smooth(38, 42.4, t));
  }
  /** Hero booster nozzle-plane position and attitude. */
  function boosterAt(t, pos, q) {
    if (t < SEP_T) return stackAt(t, pos, q);
    const th = boosterTheta(t);
    orient(q, th, YAW[1]);
    if (t < 44) {
      const s = flightSeconds(t);
      _v.copy(M[1]).addScaledVector(GULF, hermite(BOOSTER_PATH.down, s)).setY(hermite(BOOSTER_PATH.y, s));
      pos.copy(_v).addScaledVector(axisOf(q, _w), -COM);
    } else {
      // Caught, cushioned, then set down on the mount.
      const y = t < 45 ? catchBase - 1.5 * smooth(44, 45, t) : lerp(catchBase - 1.5, deckY, smooth(45, 46.6, t));
      pos.copy(M[1]).setY(y);
    }
    return th;
  }
  function shipAt(t, pos, q) {
    const th = stackAt(t, pos, q);
    pos.addScaledVector(axisOf(q, _w), BOOSTER_H + sepAt(t));
    return th;
  }

  // Engine schedules. The booster runs all 33 to MECO, keeps its 3 centre
  // engines lit through hot staging, relights 13 for boostback, and lands on
  // 13 stepping down to 3.
  const ascentThr = (t) => smooth(3.7, 5.8, t) * (1 - smooth(22.6, 22.9, t));
  const centreThr = (t) => 0.6 * smooth(22.6, 22.9, t) * (1 - smooth(29.45, 29.7, t));
  const boostbackThr = (t) => smooth(29.55, 29.9, t) * (1 - smooth(31.6, 31.9, t));
  const landThr = (t) => smooth(36.4, 37.2, t) * (1 - smooth(43.55, 43.75, t));
  const shipThr = (t) => (t < 32 ? smooth(22.2, 22.6, t) : 0);
  const burstI = (t) => smooth(22.2, 22.5, t) * (1 - smooth(25.6, 26.6, t));
  const landStep = (t) => smooth(39.4, 40.8, t);

  // Tanker cadence: [pad index, slot start] for alternating rapid launches off Pad 1 & Pad 2.
  const SLOTS = [[0, 45.0], [1, 48.5], [0, 52.65], [1, 53.7], [0, 58.0], [1, 59.8]];
  const SLOT_DUR = 5.2, LIFT = 1.0;   // seconds of slot before liftoff
  // Time-lapse after liftoff: real time for the first second, then faster
  // and faster; a slot ends ~80 s into the real flight, near 18 km.
  const tankerSec = (s) => { const x = Math.max(0, s - LIFT); return x + 4.4 * x * x; };
  const TANKER_TRAIL_S = tankerSec(SLOT_DUR);
  const tankerTrails = [0, 1].map((p) => makeTrail(`pad${p + 1} tanker contrail`, p, TANKER_TRAIL_S, 70, (alt) => 5 + alt * 0.004));
  /** Tanker stack base and attitude at slot time s (0..SLOT_DUR). */
  function tankerAt(p, s, pos, q) {
    ascentAt(tankerSec(s), A);
    pos.copy(M[p]).addScaledVector(GULF, A.dn).setY(deckY + A.alt);
    orient(q, A.th, YAW[p]);
    return A.th;
  }
  const tankerThr = (s) => smooth(0.45, 0.95, s) * (1 - smooth(SLOT_DUR - 0.35, SLOT_DUR - 0.05, s));

  /** Plume length that stops at the ground, or at the diverter under a mount. */
  function plumeLen(base, axis, want) {
    const over = Math.min(base.distanceTo(_v.copy(M[0]).setY(base.y)), base.distanceTo(_v.copy(M[1]).setY(base.y))) < 9;
    const floor = over ? 8 : 0.5;
    if (axis.y < 0.25) return want;
    return clamp((base.y - floor) / axis.y, 0, want);
  }

  // ---- puff emitters -------------------------------------------------------
  // Births every `every` seconds in [t0, t1]; each lives `life`. Slots recycle,
  // so the pose of every puff is a function of t alone.
  const emitters = [];
  const S = { o: new THREE.Vector3(), v: new THREE.Vector3(), s0: 4, s1: 10, rise: 6, drag: 2.5, dust: 0 };
  function emitter(e) { e.count = Math.min(Math.floor((e.t1 - e.t0) / e.every) + 1, Math.ceil(e.life / e.every)); e.id = emitters.length; emitters.push(e); }
  function trenchPuff(p, r, side, speed, size, out) {
    const d = TRENCH[p], x = ACROSS[p];
    out.o.copy(M[p]).addScaledVector(d, side * (38 + r() * 6)).addScaledVector(x, (r() - 0.5) * 12).setY(3);
    out.v.copy(d).multiplyScalar(side * speed * (0.6 + r() * 0.8)).addScaledVector(x, (r() - 0.5) * speed * 0.7);
    out.v.y = 2 + r() * 5;
  }
  function ringPuff(p, r, radius, speed, out) {
    const a = r() * Math.PI * 2;
    out.o.copy(M[p]); out.o.x += Math.cos(a) * radius; out.o.z += Math.sin(a) * radius; out.o.y = 3;
    out.v.set(Math.cos(a) * speed, 1 + r() * 3, Math.sin(a) * speed);
  }
  // Deluge: water hits the plate and steam pours out both trench ends.
  emitter({ t0: 0.6, t1: 6.6, every: 0.1, life: 5.5, heat: () => 0, spawn(j, r, o) {
    if (r() < 0.25) ringPuff(1, r, 9 + r() * 6, 5, o); else trenchPuff(1, r, j % 2 ? 1 : -1, 14, 1, o);
    o.s0 = 3; o.s1 = 8 + r() * 5; o.rise = 6 + r() * 6; o.drag = 2.2; o.dust = 0; return 1;
  } });
  // Ignition: exhaust and boiled deluge rolling 80-160 m out across the apron.
  emitter({ t0: 4.0, t1: 14, every: 0.12, life: 18, heat: (t, age) => light[1] * Math.exp(-age / 2.6) * 1.3, spawn(j, r, o) {
    if (r() < 0.22) ringPuff(1, r, 12, 16, o); else trenchPuff(1, r, j % 2 ? 1 : -1, 40, 1, o);
    o.s0 = 6.5; o.s1 = 18 + r() * 9; o.rise = 16 + r() * 28; o.drag = 3.2; o.dust = r() < 0.3 ? 1 : 0; return 1;
  } });
  // Vapour wake behind the stack while it is still low; the contrail tube
  // takes over once it is moving fast.
  const trailPos = new THREE.Vector3(), trailQ = new THREE.Quaternion(), ES = {}, ES2 = {}, ES3 = {};
  emitter({ t0: 8.0, t1: 13.0, every: 0.1, life: 6.5, heat: () => 0, spawn(j, r, o, tb) {
    stackAt(tb, trailPos, trailQ); const ax = axisOf(trailQ, _w);
    o.o.copy(trailPos).addScaledVector(ax, -plumeLen(trailPos, ax, 130) * 0.85);
    o.o.x += (r() - 0.5) * 4; o.o.z += (r() - 0.5) * 4;
    o.v.set((r() - 0.5) * 2, -2, (r() - 0.5) * 2);
    const low = 1 - smooth(150, 580, o.o.y);
    o.s0 = 5.5; o.s1 = lerp(8, 15, low) + r() * 3.5; o.rise = 2.5; o.drag = 2.8; o.dust = 0; return 1;
  } });
  // Landing burn: low, ground-hugging dust and steam ring rolling across the apron.
  emitter({ t0: 38.2, t1: 44.0, every: 0.1, life: 5.8, heat: (t, age) => landThr(t) * Math.exp(-age / 1.8) * 1.15, spawn(j, r, o, tb) {
    boosterAt(tb, trailPos, trailQ);
    const k = 1 - smooth(55, 140, trailPos.y);
    if (k < 0.05) return 0;
    if (r() < 0.5) ringPuff(1, r, 15 + r() * 8, 26, o); else trenchPuff(1, r, j % 2 ? 1 : -1, 28, 1, o);
    o.s0 = 2.8 * k; o.s1 = (5.2 + r() * 3.6) * k; o.rise = 3.6 + r() * 4.8; o.drag = 2.5; o.dust = r() < 0.45 ? 1 : 0; return 1;
  } });
  for (const [p, s] of SLOTS) {
    emitter({ t0: s + 0.2, t1: s + 2.4, every: 0.12, life: 5.2, heat: (t, age) => tankerThr(t - s) * Math.exp(-age / 2) * 1.25, spawn(j, r, o) {
      if (r() < 0.25) ringPuff(p, r, 11, 14, o); else trenchPuff(p, r, j % 2 ? 1 : -1, 32, 1, o);
      o.s0 = 4.5; o.s1 = 10 + r() * 6; o.rise = 9 + r() * 12; o.drag = 2.5; o.dust = r() < 0.25 ? 1 : 0; return 1;
    } });
  }
  const totalPuffs = emitters.reduce((n, e) => n + e.count, 0);
  if (totalPuffs > PUFF_CAP) console.warn('launchAnim: puff pool too small', totalPuffs);

  const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _iq = new THREE.Quaternion();
  function updatePuffs(t) {
    let n = 0;
    for (const e of emitters) {
      if (t < e.t0 || t > e.t1 + e.life) continue;
      const J = Math.floor((e.t1 - e.t0) / e.every), jm = Math.min(J, Math.floor((t - e.t0) / e.every));
      for (let k = 0; k < e.count && n < PUFF_CAP; k++) {
        const j = jm - (((jm - k) % e.count) + e.count) % e.count;
        if (j < 0) continue;
        const tb = e.t0 + j * e.every, age = t - tb;
        if (age < 0 || age > e.life) continue;
        const r = rng(e.id * 7919 + j * 104729 + 17);
        if (!e.spawn(j, r, S, tb)) continue;
        const go = 1 - Math.exp(-age / S.drag);
        _p.copy(S.o).addScaledVector(S.v, S.drag * go);
        _p.y += S.rise * (1 - Math.exp(-age / 4)) + 0.6 * age;
        _p.x += 1.2 * age;   // a light breeze carries the steam east, out to sea
        const size = (S.s0 + (S.s1 - S.s0) * (1 - Math.exp(-age / (e.life * 0.3)))) * smooth(0, 0.35, age) * (1 - 0.8 * smooth(e.life * 0.6, e.life, age));
        _p.y = Math.max(_p.y, size * 0.55);
        _s.set(size, size * 0.8, size);
        _m.compose(_p, _iq, _s);
        puffs.setMatrixAt(n, _m);
        const o = n * 4;
        puffData[o] = clamp(e.heat(t, age), 0, 1.6);
        puffData[o + 1] = smooth(e.life * 0.8, e.life, age) * 1.02;
        puffData[o + 2] = r();
        puffData[o + 3] = S.dust;
        n++;
      }
    }
    puffs.count = n;
    puffs.instanceMatrix.needsUpdate = true;
    puffAttr.needsUpdate = true;
  }

  // ---- pads -------------------------------------------------------------
  // Every pad move goes through here so a frame knows whether the tower
  // arms moved (they cast shadows) without asking the site.
  let padSig = 0;
  const chop = (pad, y, open) => { pad.setChopsticks(y, open); padSig += y * (pad === pad2 ? 1.7 : 3.1) + open * 17; };
  const sqd = (pad, k) => { pad.setSqdRetract(k); padSig += k * (pad === pad2 ? 5.3 : 7.9); };
  function padDefaults() {
    chop(pad2, pad2.deckY + 46, 0.42); sqd(pad2, 0);
    chop(pad1, pad1.catchY + 14, 0.55); sqd(pad1, 1);
    if (pad2.stackGroup) pad2.stackGroup.visible = true;
  }
  const PARK = (p) => [p.deckY + 46, 0.42], HIGH = (p) => [p.catchY + 14, 0.55];
  /** Chopsticks and SQD for a tanker slot: s in 0..5 of a launch, or of a restack. */
  function tankerPadPose(pad, launch, s) {
    const [py, po] = PARK(pad), [hy, ho] = HIGH(pad);
    if (launch) {
      const up = smooth(2.6, 4.6, s);
      chop(pad, lerp(py, hy, up), lerp(po + 0.14 * smooth(0, 0.8, s), ho, up));
      sqd(pad, smooth(0, 0.8, s));
    } else {
      const k = smooth(0.2, 2.2, s);
      chop(pad, lerp(hy, py, k), lerp(ho, po, k));
      sqd(pad, 1 - smooth(1.6, 3.2, s));
    }
  }
  function heroPadPose(t) {
    const P = pad2, cy = P.catchY;
    let y, open;
    if (t < 5) { y = deckY + 46; open = 0.42 + 0.14 * smooth(0.5, 3.2, t); }
    else if (t < 30) { y = deckY + 46; open = 0.56; }
    else if (t < 34) { const k = smooth(30, 34, t); y = lerp(deckY + 46, cy, k); open = lerp(0.56, 0.5, k); }
    else if (t < 43) { y = cy; open = 0.5; }
    else if (t < 44) { y = cy; open = lerp(0.5, 0.02, smooth(43.0, 43.9, t)); }
    else if (t < 45) { y = cy - 1.5 * smooth(44, 45, t); open = 0.02; }
    else if (t < 46.6) { y = lerp(cy - 1.5, cy - 6, smooth(45, 46.6, t)); open = 0.02; }
    else if (t < 47.2) { y = cy - 6; open = lerp(0.02, 0.5, smooth(46.6, 47.2, t)); }
    else { const k = smooth(47.2, 49, t); y = lerp(cy - 6, deckY + 46, k); open = lerp(0.5, 0.42, k); }
    chop(P, y, open);
    sqd(P, t < 47.5 ? smooth(0.4, 3.4, t) : 1 - smooth(47.5, 49.2, t));
  }

  // ---- light --------------------------------------------------------------
  let night = 0;
  const light = [0, 0], _tq = new THREE.Quaternion();
  /** How hard the flame is hitting pad p's trench at t (0..1). */
  function trenchLight(p, t) {
    if (p === 1 && t < 45) {
      if (t > 15 && t < 37) return 0;   // the hero is far away
      stackAt(Math.min(t, SEP_T), _p, _tq);
      const climb = ascentThr(t) * (1 - smooth(45, 170, _p.y));
      boosterAt(t, _p, _tq);
      const land = t > 37 && t < 45 ? landThr(t) * (1 - smooth(40, 120, _p.y)) * 0.75 : 0;
      return Math.max(climb, land);
    }
    for (const [q, s] of SLOTS) if (q === p && t >= s && t < s + SLOT_DUR) {
      tankerAt(p, t - s, _p, _tq);
      return tankerThr(t - s) * (1 - smooth(40, 170, _p.y));
    }
    return 0;
  }
  let lampKey = '', lampClock = 0;
  const lamps = [];
  // Flame light reaches the tower and the apron only from low down.
  const LAMP_CEILING = 250;
  function engineLamp(pos, thr, power = 14) {
    if (thr < 0.05 || pos.y > LAMP_CEILING) return;
    lamps.push([pos.x, -pos.z, Math.max(4, pos.y - 6), '#ff9c42', 3.5, 220, Math.round(power * thr * 2) / 2]);
  }
  function trenchLamps(p, i) {
    if (i < 0.05) return;
    for (const side of [-1, 1]) {
      _v.copy(M[p]).addScaledVector(TRENCH[p], side * 40);
      lamps.push([_v.x, -_v.z, 6, '#ffae5c', 3, 140, Math.round(10 * i * 2) / 2]);
    }
  }
  function pushLamps(now, force) {
    // Nothing lit near the ground, and nothing was: no grid rebuild.
    if (!lamps.length && lampKey === '') return;
    const key = lamps.map((l) => `${l[0] | 0},${l[1] | 0},${l[2] | 0},${l[6]}`).join(';');
    if (key === lampKey) return;
    if (!force && now - lampClock < 0.18 && key !== '') return;
    lampKey = key; lampClock = now;
    stats.lampPushes++;
    onLamps(lamps.slice());
  }

  // ---- per-frame --------------------------------------------------------
  let active = false, lastT = NaN, frame = 0, lastPadSig = NaN;
  const stats = { shadowRedraws: 0, frames: 0, lampPushes: 0 };
  const heroB = new THREE.Vector3(), heroS = new THREE.Vector3(), qB = new THREE.Quaternion(), qS = new THREE.Quaternion();
  const tPos = [new THREE.Vector3(), new THREE.Vector3()], tQ = [new THREE.Quaternion(), new THREE.Quaternion()];
  const _gq = new THREE.Quaternion(), _top = new THREE.Vector3();

  function deactivate() {
    if (!active) return;
    active = false; lastT = NaN;
    root.visible = false;
    padDefaults();
    lamps.length = 0; lampKey = 'x'; pushLamps(0, true);
    rig.invalidate();
  }

  function placeVehicle(r, part, pos, q) { r[part].group.position.copy(pos); r[part].group.quaternion.copy(q); }
  function placeFlame(pl, pos, q, i, es) {
    pl.group.position.copy(pos); pl.group.quaternion.copy(q);
    pl.set(i, i > 0.01 ? plumeLen(pos, axisOf(q, _w), es.full) : 0, es);
  }
  function trenchTongues(p, i) {
    const [a, b] = plumes.trench[p];
    for (const [pl, side] of [[a, -1], [b, 1]]) {
      // A shell's -Y is its flow direction: turn it to point along the trench.
      _v.copy(TRENCH[p]).multiplyScalar(side);
      pl.group.quaternion.setFromUnitVectors(_w.set(0, -1, 0), _v);
      pl.group.position.copy(M[p]).addScaledVector(_v, 4).setY(4.2);
      pl.set(i, 34 + 46 * i, 5.2);
    }
    glows[p].set(i * (0.22 + 0.8 * night));
  }

  /** Booster engine set and throttle at t: [kind or blended set, thr]. */
  function boosterEngines(t, alt, out) {
    if (t < 22.75) return [engineSet(33, alt, out), ascentThr(t)];
    if (t < 29.6) return [engineSet(3, alt, out), centreThr(t)];
    if (t < 33) return [engineSet(13, alt, out), boostbackThr(t)];
    return [blendSets(engineSet(13, alt, ES2), engineSet(3, alt, ES3), landStep(t), out), landThr(t)];
  }

  function update(t, now = performance.now() / 1000) {
    if (t == null || !Number.isFinite(t) || t < 0 || t > LAUNCH_END) { deactivate(); return; }
    build();
    if (!active) { active = true; root.visible = true; if (pad2.stackGroup) pad2.stackGroup.visible = false; }
    TIME.value = now;
    lamps.length = 0;
    padSig = 0;
    let lowest = Infinity;   // the lowest moving shadow caster this frame

    // Hero vehicle and Pad 2.
    const heroOn = t < 47;
    hero.group.visible = heroOn;
    if (t < 48.2) heroPadPose(t);
    if (heroOn) {
      boosterAt(t, heroB, qB);
      placeVehicle(hero, 'booster', heroB, qB);
      lowest = Math.min(lowest, heroB.y);
      const shipOn = t < 32;
      hero.ship.group.visible = shipOn;
      if (shipOn) { shipAt(t, heroS, qS); placeVehicle(hero, 'ship', heroS, qS); lowest = Math.min(lowest, heroS.y); }
      // Grid fins steer on the way home.
      const steer = t > 31 && t < 43.5 ? 1 - smooth(41, 43, t) : 0;
      hero.setGridFins(steer * 0.32 * Math.sin(t * 1.7), steer * 0.22 * Math.sin(t * 1.3 + 1));
      const [es, thr] = boosterEngines(t, heroB.y, ES);
      // The three centre engines gimbal as they steer into the arms.
      _gq.copy(qB);
      if (t > 39 && t < 43.7) {
        const g = landStep(t) * 2.2 * D2R;
        _gq.multiply(_q.setFromAxisAngle(_w.set(1, 0, 0), g * Math.sin(t * 2.3))).multiply(_q.setFromAxisAngle(_w.set(0, 0, 1), g * Math.sin(t * 1.7 + 1)));
      }
      placeFlame(plumes.hero, heroB, _gq, thr, es);
      engineLamp(heroB, thr);
      if (shipOn) {
        // The ship's six engines light while still on the booster: the
        // flame vents out through the hot-stage ring until the gap opens.
        const sThr = shipThr(t), ses = engineSet(6, heroS.y, ES2);
        _top.copy(heroB).addScaledVector(axisOf(qB, _w), BOOSTER_H);
        const gap = heroS.distanceTo(_top);
        plumes.ship.group.position.copy(heroS); plumes.ship.group.quaternion.copy(qS);
        plumes.ship.set(sThr, Math.min(ses.full, Math.max(0, gap - 1.5)), ses);
        const bi = burstI(t), vac = expansionAt(heroB.y);
        burst.group.position.copy(heroB).addScaledVector(axisOf(qB, _s), BOOSTER_H - 1.6); burst.group.quaternion.copy(qB);
        burst.set(bi, (0.9 + 0.9 * smooth(22.2, 23.0, t)) * (1 + 1.5 * vac), vac);
      } else { plumes.ship.set(0); burst.set(0, 1, 0); }
    } else {
      plumes.hero.set(0); plumes.ship.set(0);
      burst.set(0, 1, 0);
    }

    // The hero's contrail: the head stays just behind the plume's tail.
    {
      const sec = flightSeconds(t);
      ascentAt(Math.min(sec, HERO_TRAIL_S), A);
      const lag = engineSet(33, A.alt, ES3).full * 0.9 / Math.max(25, A.v);
      const head = Math.min(sec, HERO_TRAIL_S) - lag;
      heroTrail.set(head, 0, (1 - smooth(34.5, 36.8, t)) * smooth(8, 9.5, t), 0.02);
    }

    // Tankers and their contrails.
    for (let p = 0; p < 2; p++) {
      const r = tankers[p], pad = p ? pad2 : pad1;
      let visible = false, thr = 0, launchS = -1;
      const slot = SLOTS.find(([q, s]) => q === p && t >= s && t < s + SLOT_DUR);
      if (slot) { launchS = t - slot[1]; visible = launchS < SLOT_DUR - 0.05; thr = tankerThr(launchS); tankerPadPose(pad, true, launchS); }
      else if (p === 0) {
        if (t >= 31 && t < 45) {
          visible = true;
          const k = smooth(33, 38, t);
          chop(pad, lerp(pad.catchY + 14, pad.deckY + 46, k), lerp(0.55, 0.42, k));
          sqd(pad, 1 - smooth(36, 40, t));
        } else if (t >= 45) {
          visible = true;
          const prev = [...SLOTS].reverse().find(([q, s]) => q === 0 && t >= s + SLOT_DUR);
          tankerPadPose(pad, false, prev ? t - (prev[1] + SLOT_DUR) : 0);
        }
        else { chop(pad, pad.catchY + 14, 0.55); sqd(pad, 1); }
      } else if (t >= 47.2) {
        visible = true;
        const prev = [...SLOTS].reverse().find(([q, s]) => q === 1 && t >= s + SLOT_DUR);
        if (prev) tankerPadPose(pad, false, t - (prev[1] + SLOT_DUR));
      }
      r.group.visible = visible;
      if (visible) {
        if (launchS >= 0) tankerAt(p, launchS, tPos[p], tQ[p]);
        else { tPos[p].copy(M[p]).setY(deckY); orient(tQ[p], 0, YAW[p]); }
        placeVehicle(r, 'booster', tPos[p], tQ[p]);
        _v.copy(tPos[p]).addScaledVector(axisOf(tQ[p], _w), BOOSTER_H);
        placeVehicle(r, 'ship', _v, tQ[p]);
        if (launchS >= 0) lowest = Math.min(lowest, tPos[p].y);
        placeFlame(plumes.tank[p], tPos[p], tQ[p], thr, engineSet(33, tPos[p].y, ES2));
        engineLamp(tPos[p], thr, 12);
      } else plumes.tank[p].set(0);

      const trailSlot = [...SLOTS].reverse().find(([q, s]) => q === p && t >= s + LIFT && t < s + SLOT_DUR + 2.2);
      if (trailSlot) {
        const dtS = t - trailSlot[1], sec = tankerSec(Math.min(dtS, SLOT_DUR));
        ascentAt(sec, A);
        const lag = engineSet(33, A.alt, ES3).full * 0.9 / Math.max(25, A.v);
        tankerTrails[p].set(Math.max(0, sec - lag), 0, 1 - smooth(SLOT_DUR, SLOT_DUR + 2.2, dtS), 0.03);
      } else tankerTrails[p].set(0, 0, 0);
    }

    // Trench fire, glow and puffs.
    for (let p = 0; p < 2; p++) { const i = light[p] = trenchLight(p, t); trenchTongues(p, i); trenchLamps(p, i); }
    updatePuffs(t);
    pushLamps(now, false);

    // Shadows follow moving casters, but only while one is low enough to
    // throw a shadow on the site; a frozen frame needs no redraw at all.
    stats.frames++;
    if (t !== lastT) {
      if (lowest < 400) { frame++; stats.shadowRedraws++; if (frame % 2 === 0) rig.invalidate(); else rig.invalidate(true); }
      else if (padSig !== lastPadSig) { stats.shadowRedraws++; rig.invalidate(true); }
    }
    lastT = t; lastPadSig = padSig;
  }

  const _c = new THREE.Color();
  const smoothOver = (y) => smooth(-0.03, 0.12, y);

  // ---- camera ----------------------------------------------------------
  const shot = { target: new THREE.Vector3(), az: 0, el: 0, dist: 0 };
  const sa = { target: new THREE.Vector3(), az: 0, el: 0, dist: 0 }, sb = { target: new THREE.Vector3(), az: 0, el: 0, dist: 0 };
  const AZ = -0.36;
  const c1 = new THREE.Vector3(), c2 = new THREE.Vector3(), cq = new THREE.Quaternion();
  const set = (o, x, y, z, az, el, dist) => { o.target.set(x, y, z); o.az = az; o.el = el; o.dist = dist; return o; };
  const setV = (o, v, az, el, dist) => set(o, v.x, v.y, v.z, az, el, dist);
  const at2 = (o, y, az, el, dist) => set(o, M[1].x, y, M[1].z, az, el, dist);
  const boosterMid = (t, out) => { boosterAt(t, out, cq); return out.addScaledVector(axisOf(cq, _w), BOOSTER_H * 0.5); };
  /** A point on the stack axis, `up` metres above the booster nozzles. */
  const onStack = (t, out, up) => { stackAt(t, out, cq); return out.addScaledVector(axisOf(cq, _w), up); };
  const fullAt = (t) => { stackAt(t, c2, cq); return engineSet(33, c2.y, ES3).full; };
  const midCadence = (o) => { c1.copy(M[0]).lerp(M[1], 0.5); return set(o, c1.x + 50, 360, c1.z, -0.14, 0.1, 1400); };
  // [t, shot(o, t), portrait distance factor]
  const KEYS = [
    [0, (o) => at2(o, 62, AZ, 0.1, 330), 1.25],
    [4.2, (o) => at2(o, 62, AZ, 0.1, 330), 1.25],
    [6.8, (o) => at2(o, 62, AZ + 0.04, 0.04, 330), 1.35],
    [10.5, (o, t) => { stackAt(t, c1, cq); return at2(o, Math.min(c1.y, 300) * 0.75 + 52, AZ, 0.05, 380); }, 1.3],
    // Riding along: the stack high in frame, the plume trailing below it.
    [13.4, (o, t) => setV(o, onStack(t, c1, 20), AZ, 0.05, 560), 1.35],
    [16.5, (o, t) => setV(o, onStack(t, c1, -fullAt(t) * 0.16), AZ + 0.05, 0.07, 420 + fullAt(t) * 1.05), 1.3],
    [20.4, (o, t) => setV(o, onStack(t, c1, -fullAt(t) * 0.2), AZ + 0.05, 0.08, 420 + fullAt(t) * 1.05), 1.3],
    // Hot staging against black sky, the limb low in frame.
    [22.3, (o, t) => setV(o, onStack(t, c1, BOOSTER_H - 10), AZ, 0.1, 430), 1.3],
    [25.5, (o, t) => { boosterAt(t, c1, cq); c1.addScaledVector(axisOf(cq, _w), BOOSTER_H); shipAt(t, c2, cq); c1.lerp(c2, 0.5); return setV(o, c1, AZ, 0.1, 400 + c1.distanceTo(c2) * 2.3); }, 1.3],
    [28.2, (o, t) => setV(o, boosterMid(t, c1), AZ, 0.09, 520), 1.3],
    [31.6, (o, t) => setV(o, boosterMid(t, c1), AZ + 0.04, 0.08, 700), 1.3],
    [33.6, (o, t) => setV(o, boosterMid(t, c1), AZ + 0.06, 0.06, 460), 1.3],
    [37.5, (o, t) => { boosterMid(t, c1); c1.lerp(c2.copy(M[1]).setY(85), 0.5 * (1 - smooth(400, 1600, c1.y))); return setV(o, c1, AZ + 0.1, 0.07, 470); }, 1.3],
    [41.2, (o) => at2(o, 92, AZ + 0.18, 0.07, 300), 1.3],
    [45.2, (o) => at2(o, 72, AZ + 0.18, 0.07, 260), 1.3],
    [48.5, midCadence, 1.6],
    [LAUNCH_END, midCadence, 1.6],
  ];
  /** A hero composition for mission time t: { target, az, el, dist }. */
  function framing(t, tall = false) {
    t = clamp(t, 0, LAUNCH_END);
    let i = 0; while (i < KEYS.length - 2 && t > KEYS[i + 1][0]) i++;
    const [ta, fa, wa] = KEYS[i], [tb, fb, wb] = KEYS[i + 1], k = smooth(ta, tb, t);
    fa(sa, t); fb(sb, t);
    shot.target.copy(sa.target).lerp(sb.target, k);
    shot.az = lerp(sa.az, sb.az, k); shot.el = lerp(sa.el, sb.el, k);
    shot.dist = lerp(sa.dist, sb.dist, k) * (tall ? lerp(wa, wb, k) : 1);
    return shot;
  }

  /** Height (m) of the vehicle the camera is following at t, or null. */
  function altitude(t) {
    if (t == null || !Number.isFinite(t) || t < 0 || t > LAUNCH_END) return null;
    if (t < 47) { boosterAt(t, c1, cq); return Math.max(0, c1.y - deckY); }
    for (let i = SLOTS.length - 1; i >= 0; i--) {
      const [p, s] = SLOTS[i];
      if (t >= s && t < s + SLOT_DUR) { tankerAt(p, t - s, c1, cq); return Math.max(0, c1.y - deckY); }
    }
    return 0;
  }

  function setEnv({ sunDir, L }) {
    night = L.night; NIGHT.value = L.night;
    const u = puffMat.uniforms, day = 1 - L.night;
    u.uSunDir.value.copy(sunDir).normalize();
    u.uSunCol.value.copy(L.sun).multiplyScalar(0.62 * smoothOver(sunDir.y));
    u.uSky.value.copy(L.mid).multiplyScalar(0.55 + 0.25 * day).add(_c.copy(L.zen).multiplyScalar(0.18));
    u.uNight.value = L.night;
    u.uWarm.value.set('#ffb36b').multiplyScalar(1.0 + 0.15 * L.night);
    for (const tm of trailMats) {
      tm.uniforms.uSunDir.value.copy(u.uSunDir.value);
      tm.uniforms.uSunCol.value.copy(u.uSunCol.value);
      tm.uniforms.uSky.value.copy(u.uSky.value);
      tm.uniforms.uNight.value = L.night;
    }
  }

  return {
    group: root,
    update,
    framing,
    altitude,
    setEnv,
    phase: launchPhase,
    get active() { return active; },
    /** For tests: where things are. */
    inspect() {
      return {
        active, t: lastT,
        booster: hero && heroB.toArray().map((v) => +v.toFixed(2)),
        ship: hero && heroS.toArray().map((v) => +v.toFixed(2)),
        puffs: puffs.count, lamps: lamps.length,
        pad2Chopsticks: +pad2.chopsticksGroup.position.y.toFixed(2),
        pad1Chopsticks: +pad1.chopsticksGroup.position.y.toFixed(2),
        stats: { ...stats },
      };
    },
    dispose() {
      deactivate();
      hero?.dispose(); tankers?.forEach((r) => r.dispose());
      hero = tankers = null;
      for (const g of [mantleGeo, coreGeo, burstGeo, glowGeo, puffGeo, ...trailGeos]) g.dispose();
      for (const m of materials) m.dispose();
      puffs.dispose();
      root.removeFromParent();
    },
  };
}
