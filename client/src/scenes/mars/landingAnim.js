// Mars Starship V3 Belly-Flop EDL (Entry, Descent, Flip Burn & Propulsive Touchdown).
// Driven by the shared 300 s mission clock (edl phase: t in [240, 300] s) from either
// live world transits or ?demoFlight= / ?demoT= query previews.
//
// Local Starship V3 frame (starshipV3.js):
//   +Y nose up (y = 0 skirt bottom / nozzle exit plane, y = 52.1 m nose tip)
//   +Z windward (black hexagonal heat-shield belly)
//   -Z leeward (bare stainless steel, cargo bay door)
//   +-X starboard / port flap axis
//   LEG_CLEARANCE = 1.9 m below y = 0 when legs are deployed (setLegs(1))
import * as THREE from 'three';
import { createShipV3Rig, STARSHIP_V3 } from '../../gfx/starshipV3.js';
import {
  TRANSIT_DEFAULT_S,
  evaluateTransit,
  demoTransitFromQuery,
} from '../space/missionProfile.js';

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const UP = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const PIVOT_Y = 20.0; // Center-of-mass pivot height along ship +Y for natural flip rotation
const LEG_AZ = [45, 135, 225, 315];
const FOOTPAD_R = 8.1; // Deployed footpad center radius from ship axis (starshipV3.js)
const HANDOFF_DIST_M = 85;
const HANDOFF_GRACE_S = 15;

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => {
  const t = clamp((x - a) / Math.max(1e-6, b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const noRaycast = () => {};

function tagSkip(obj) {
  obj.traverse((o) => {
    o.userData.adfSkip = true;
    o.raycast = noRaycast;
  });
  return obj;
}

// ---- custom cel-shaded VFX builders ----------------------------------------

// Exact Starship V3 tangent-ogive + spherical-cap hull profile (mirrors gfx/starshipV3.js)
// so bow-shock and TPS ceramic-tile glow conform to the 52.1 m hull to the centimetre.
const OGIVE_LEN = 14.1;
const OGIVE_RHO = (STARSHIP_V3.R * STARSHIP_V3.R + OGIVE_LEN * OGIVE_LEN) / (2 * STARSHIP_V3.R);
const ogiveRadius = (h) => Math.sqrt(Math.max(0, OGIVE_RHO * OGIVE_RHO - h * h)) - (OGIVE_RHO - STARSHIP_V3.R);
const ogiveCapBall = (h) => {
  const tan = h / Math.sqrt(Math.max(1e-6, OGIVE_RHO * OGIVE_RHO - h * h));
  const r = ogiveRadius(h);
  return { base: h - r * tan, radius: r * Math.hypot(1, tan) };
};
let NOSE_CAP_H = 11;
for (let hi = 13.7, i = 0; i < 40; i++) {
  const m = (NOSE_CAP_H + hi) / 2;
  const c = ogiveCapBall(m);
  if (c.base + c.radius > STARSHIP_V3.SHIP_H - STARSHIP_V3.NOSE0) hi = m;
  else NOSE_CAP_H = m;
}
const NOSE_CAP = ogiveCapBall(NOSE_CAP_H);
const NOSE_CAP_BASE_Y = STARSHIP_V3.NOSE0 + NOSE_CAP.base;

function shipHullProfile(y) {
  if (y <= STARSHIP_V3.NOSE0) return { r: STARSHIP_V3.R, nr: 1, ny: 0 };
  const h = y - STARSHIP_V3.NOSE0;
  if (h <= NOSE_CAP_H) {
    return {
      r: ogiveRadius(h),
      nr: Math.sqrt(Math.max(0, OGIVE_RHO * OGIVE_RHO - h * h)) / OGIVE_RHO,
      ny: h / OGIVE_RHO,
    };
  }
  const dy = clamp(y - NOSE_CAP_BASE_Y, 0, NOSE_CAP.radius);
  const r = Math.sqrt(Math.max(0, NOSE_CAP.radius * NOSE_CAP.radius - dy * dy));
  return { r, nr: r / NOSE_CAP.radius, ny: dy / NOSE_CAP.radius };
}

function seededRand(i) {
  const h = Math.sin(i * 127.1 + 311.7) * 43758.5453123;
  return h - Math.floor(h);
}

/**
 * Conformal windward + nose-cap shell geometry offset along the true hull outward normal.
 * uv.x = normalized azimuth distance from +Z stagnation centerline (0..1)
 * uv.y = normalized height along ship (0 = skirt, 1 = nose tip)
 */
function buildConformalHullShell({
  uSteps = 32,
  vSteps = 32,
  maxAzDeg = 112,
  y0 = 0.0,
  y1 = STARSHIP_V3.SHIP_H,
  baseStandoff = 0.45,
  edgeStandoff = 1.65,
  noseStandoff = 0.55,
  leeSweep = 1.4,
}) {
  const maxAz = maxAzDeg * D2R;
  const pos = [];
  const nor = [];
  const uv = [];
  const idx = [];

  for (let iv = 0; iv <= vSteps; iv++) {
    // Cluster extra rings over the ogive nose and spherical cap for silky shock curvature
    const vRaw = iv / vSteps;
    const v = vRaw < 0.62 ? (vRaw / 0.62) * 0.72 : 0.72 + ((vRaw - 0.62) / 0.38) * 0.28;
    const y = lerp(y0, y1, v);
    const prof = shipHullProfile(y);
    const noseFrac = smooth(STARSHIP_V3.NOSE0 - 2.0, STARSHIP_V3.SHIP_H, y);
    const capFrac = smooth(STARSHIP_V3.SHIP_H - 3.6, STARSHIP_V3.SHIP_H, y);

    for (let iu = 0; iu <= uSteps; iu++) {
      const s = (iu / uSteps) * 2 - 1; // -1..1 port..stbd
      const absS = Math.abs(s);
      // Wrap slightly further around the nose cap so the shock closes smoothly over the tip
      const az = s * lerp(maxAz, Math.min(Math.PI * 0.92, maxAz * 1.18), capFrac);
      const sa = Math.sin(az);
      const ca = Math.cos(az);

      // Tight standoff on the +Z windward stagnation line, curving smoothly out at the chines
      const sideCurve = absS * absS;
      const stagOff = lerp(baseStandoff, noseStandoff, noseFrac);
      const standoff = lerp(stagOff, edgeStandoff * (1 - capFrac * 0.62) + noseStandoff * capFrac * 0.62, sideCurve);

      const rOut = prof.r + standoff * prof.nr;
      const x = sa * rOut;
      const zSweep = -sideCurve * leeSweep * (1 - capFrac * 0.85);
      const z = ca * rOut + zSweep;
      const yy = y + standoff * prof.ny - sideCurve * leeSweep * 0.22 * (1 - noseFrac);

      // Outward geometric normal (approx) for crisp Fresnel rim lighting
      const nx = sa * prof.nr;
      const ny = prof.ny;
      const nz = ca * prof.nr;
      const nLen = Math.hypot(nx, ny, nz) || 1;

      pos.push(x, yy, z);
      nor.push(nx / nLen, ny / nLen, nz / nLen);
      uv.push(absS, v);
    }
  }
  const stride = uSteps + 1;
  for (let iv = 0; iv < vSteps; iv++) {
    for (let iu = 0; iu < uSteps; iu++) {
      const a = iv * stride + iu;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  return geo;
}

/**
 * Conformal flap windward plasma wrap + blazing hinge-gap spillover tongue built in
 * the exact pivot-local frame of a Starship V3 forward or aft flap joint so it
 * articulates in 100% locked sync with shipRig.setFlaps(fwdRad, aftRad).
 */
function buildFlapPlasmaGeo(side, isFwd) {
  const pos = [];
  const nor = [];
  const uv = [];
  const kind = []; // 0 = windward flap plasma wrap, 1 = leeward hinge-gap spillover curtain
  const idx = [];
  let vBase = 0;

  // Map bilinear (u = 0 hinge -> 1 wingtip, v = 0 aft/bot -> 1 fwd/top) onto flap corners
  let p0, p1, p2, p3, windVec, alongVec;
  if (isFwd) {
    const lean = 22 * D2R;
    alongVec = new THREE.Vector3(side * Math.cos(lean), 0, -Math.sin(lean));
    windVec = new THREE.Vector3(side * Math.sin(lean), 0, Math.cos(lean));
    // Relative to forward flap pivot A = along*3.3 + wind*0.75 + (0, 43.41, 0)
    const pt = (d, y, off) =>
      new THREE.Vector3()
        .addScaledVector(alongVec, d - 3.3)
        .addScaledVector(windVec, off)
        .add(new THREE.Vector3(0, y - 43.41, 0));
    p0 = pt(3.3, 43.41, 0.24);
    p1 = pt(7.8, 42.4, 0.24);
    p2 = pt(7.8, 44.4, 0.24);
    p3 = pt(1.7, 48.82, 0.24);
  } else {
    alongVec = new THREE.Vector3(side, 0, 0);
    windVec = new THREE.Vector3(0, 0, 1);
    // Relative to aft flap pivot = (side * 4.45, 0, 0)
    p0 = new THREE.Vector3(side * -0.15, 0.9, 0.42);
    p1 = new THREE.Vector3(side * 4.05, 1.2, 0.20);
    p2 = new THREE.Vector3(side * 4.05, 8.4, 0.20);
    p3 = new THREE.Vector3(side * -0.15, 15.0, 0.42);
  }

  const tmp = new THREE.Vector3();
  const b0 = new THREE.Vector3();
  const b1 = new THREE.Vector3();

  // 1. Conformal windward wrap extending slightly past tip & leading edge and curling leeward
  const uN = 10;
  const vN = 10;
  for (let iv = 0; iv <= vN; iv++) {
    const v = iv / vN;
    b0.lerpVectors(p0, p3, v);
    b1.lerpVectors(p1, p2, v);
    for (let iu = 0; iu <= uN; iu++) {
      const u = iu / uN;
      // Extend slightly past outer wingtip (u -> 1.16) so shock wraps past the tip edge
      const uExt = u * 1.14;
      tmp.lerpVectors(b0, b1, uExt);
      // Slight leading-edge expansion & leeward curl past the outer edge
      const tipCurl = smooth(0.74, 1.0, u);
      const leadCurl = smooth(0.78, 1.0, v);
      const offWind = lerp(0.14, 0.48, 1 - u * 0.4) - tipCurl * 0.95 - leadCurl * 0.52;
      tmp.addScaledVector(windVec, offWind);
      if (leadCurl > 0) tmp.y += leadCurl * (isFwd ? 0.35 : 0.45);
      pos.push(tmp.x, tmp.y, tmp.z);
      nor.push(windVec.x, windVec.y, windVec.z);
      uv.push(u, v);
      kind.push(0);
    }
  }
  for (let iv = 0; iv < vN; iv++) {
    for (let iu = 0; iu < uN; iu++) {
      const a = vBase + iv * (uN + 1) + iu;
      const b = a + 1;
      const c = a + (uN + 1);
      const d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }
  vBase += (uN + 1) * (vN + 1);

  // 2. Iconic SpaceX IFT-4/IFT-5 flap-hinge spillover curtain curling from windward gap onto leeward side
  const hU = 8;
  const hV = 12;
  const spillSpan = isFwd ? 1.75 : 2.35;
  const spillLee = isFwd ? 1.55 : 2.05;
  for (let iv = 0; iv <= hV; iv++) {
    const v = iv / hV;
    // Stay strictly along the hinge seam (slight inset from ends so it reads like hinge-gap leakage)
    const vClamped = lerp(0.05, 0.95, v);
    b0.lerpVectors(p0, p3, vClamped);
    b1.lerpVectors(p1, p2, vClamped);
    for (let iu = 0; iu <= hU; iu++) {
      const u = iu / hU; // 0 right inside the hinge gap -> 1 curling outward/leeward onto flap root
      // Start at the windward hinge gap, wrap smoothly over the leeward hinge face and billow leeward
      const alongDist = u * spillSpan;
      const windOff = lerp(0.18, -spillLee, Math.pow(u, 0.72));
      tmp.copy(b0)
        .addScaledVector(alongVec, alongDist - 0.12)
        .addScaledVector(windVec, windOff);
      pos.push(tmp.x, tmp.y, tmp.z);
      nor.push(-windVec.x, -windVec.y, -windVec.z);
      uv.push(u, v);
      kind.push(1);
    }
  }
  for (let iv = 0; iv < hV; iv++) {
    for (let iu = 0; iu < hU; iu++) {
      const a = vBase + iv * (hU + 1) + iu;
      const b = a + 1;
      const c = a + (hU + 1);
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  geo.setIndex(idx);
  return geo;
}

/**
 * Multi-layer Starship-conformal hypersonic reentry plasma system:
 *  1. Detached curved bow-shock shell (inner stagnation core + outer ionized magenta-violet shock)
 *  2. Windward TPS incandescent ceramic-tile glow with thermal-soak afterglow
 *  3. 4-Flap conformal windward wraps + blazing flap-hinge spillover (mounted on flap joints!)
 *  4. Sculpted translucent leeward plasma slipstream curtains + GPU-animated ablative ember streaks
 */
function buildReentryPlasma(shipRig) {
  const hullGroup = new THREE.Group();
  hullGroup.name = 'edl-reentry-plasma';

  const sharedUniforms = {
    uTime: { value: 0 },
    uIntensity: { value: 0 },
    uTileHeat: { value: 0 },
    uFlowDir: { value: new THREE.Vector3(0, -0.35, -0.94).normalize() },
  };

  // ---- Layer 1A: Inner windward stagnation compression shell (translucent core, sharp silhouette)
  const innerGeo = buildConformalHullShell({
    uSteps: 30,
    vSteps: 30,
    maxAzDeg: 102,
    y0: 0.0,
    y1: STARSHIP_V3.SHIP_H,
    baseStandoff: 0.28,
    edgeStandoff: 1.05,
    noseStandoff: 0.36,
    leeSweep: 0.85,
  });
  const innerMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      void main() {
        vUv = uv;
        vec3 p = position;
        float flutter = sin(uv.y * 22.0 - uTime * 34.0 + uv.x * 8.0) * 0.10 * uv.x * uIntensity;
        p.x += sign(p.x + 1e-4) * flutter;
        p.z -= flutter * 0.5;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        vNormalV = normalize(normalMatrix * normal);
        vViewDir = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      void main() {
        if (uIntensity <= 0.005) discard;
        float stag = pow(max(0.0, 1.0 - vUv.x), 1.35);
        float nose = smoothstep(0.64, 0.99, vUv.y);
        float aftFade = smoothstep(0.0, 0.06, vUv.y);
        float sideFade = 1.0 - smoothstep(0.68, 1.0, vUv.x);

        // High-speed plasma streamlines sweeping from stagnation centerline toward chines & aft
        float s1 = 0.5 + 0.5 * sin(vUv.y * 38.0 - uTime * 42.0 + vUv.x * 14.0);
        float s2 = 0.5 + 0.5 * sin(vUv.x * 20.0 - uTime * 30.0 + sin(vUv.y * 16.0 - uTime * 12.0) * 1.5);
        float streak = mix(0.78, 1.15, s1 * 0.55 + s2 * 0.45);

        float ndv = abs(dot(normalize(vNormalV), normalize(vViewDir)));
        float fresnel = pow(1.0 - ndv, 1.5);

        float heat = clamp((stag * 0.78 + nose * 0.42 + fresnel * 0.25) * streak * uIntensity, 0.0, 1.35);

        vec3 cViolet = vec3(0.76, 0.14, 0.64);
        vec3 cAmber  = vec3(1.00, 0.48, 0.10);
        vec3 cWhite  = vec3(1.00, 0.97, 0.88);
        vec3 col = mix(cViolet, cAmber, smoothstep(0.20, 0.52, heat));
        col = mix(col, cWhite, smoothstep(0.62, 0.94, heat));

        // Keep broad faces semi-translucent so Starship's geometry reads crisply; emphasize stagnation & grazing shock rim
        float coreMask = stag * 0.58 + nose * 0.30 + fresnel * 0.44;
        float a = clamp(coreMask * sideFade * aftFade * uIntensity * 0.76, 0.0, 0.78);
        if (a <= 0.01) discard;
        gl_FragColor = vec4(col, a);
      }`,
  });
  const innerMesh = new THREE.Mesh(innerGeo, innerMat);
  innerMesh.name = 'edl-bowshock-core';
  innerMesh.renderOrder = 4;
  innerMesh.frustumCulled = false;

  // ---- Layer 1B: Outer detached ionized bow-shock envelope (AdditiveBlending, magenta-violet halo!)
  const outerGeo = buildConformalHullShell({
    uSteps: 34,
    vSteps: 32,
    maxAzDeg: 122,
    y0: -0.4,
    y1: STARSHIP_V3.SHIP_H,
    baseStandoff: 0.78,
    edgeStandoff: 2.65,
    noseStandoff: 0.95,
    leeSweep: 2.85,
  });
  const outerMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      void main() {
        vUv = uv;
        vec3 p = position;
        float w = sin(uv.y * 16.0 - uTime * 28.0 + uv.x * 10.0) * 0.24 * uv.x * uIntensity;
        p.x += sign(p.x + 1e-4) * w;
        p.z -= abs(w) * 0.65;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        vNormalV = normalize(normalMatrix * normal);
        vViewDir = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      void main() {
        if (uIntensity <= 0.005) discard;
        float ndv = abs(dot(normalize(vNormalV), normalize(vViewDir)));
        // Fresnel rim makes the detached shock wave read as a curved luminous bow wave, never a flat blob
        float rim = pow(1.0 - ndv, 1.35);
        float stag = 1.0 - vUv.x;
        float nose = smoothstep(0.56, 0.99, vUv.y);
        float aftFade = smoothstep(0.0, 0.09, vUv.y);
        float sideFade = 1.0 - smoothstep(0.76, 1.0, vUv.x);

        float wave1 = 0.5 + 0.5 * sin(vUv.y * 28.0 - uTime * 36.0 + vUv.x * 12.0);
        float wave2 = 0.5 + 0.5 * sin(vUv.x * 24.0 - uTime * 26.0 - vUv.y * 9.0);
        float plasma = (0.36 + 0.72 * rim) * (0.50 + 0.50 * stag + 0.38 * nose) * (0.76 + 0.24 * wave1 * wave2);

        // Iconic SpaceX reentry spectrum: electric violet outer shock -> vivid magenta -> molten amber -> white nose
        vec3 cPurple  = vec3(0.54, 0.14, 1.00);
        vec3 cMagenta = vec3(1.00, 0.18, 0.64);
        vec3 cAmber   = vec3(1.00, 0.52, 0.14);
        vec3 cCore    = vec3(1.00, 0.95, 0.84);

        float grad = clamp(stag * 0.70 + nose * 0.36 - vUv.x * 0.36, 0.0, 1.0);
        vec3 col = mix(cPurple, cMagenta, smoothstep(0.06, 0.40, grad));
        col = mix(col, cAmber, smoothstep(0.46, 0.78, grad));
        col = mix(col, cCore, smoothstep(0.82, 1.00, grad));

        float a = clamp(plasma * sideFade * aftFade * uIntensity * 0.82, 0.0, 0.92);
        if (a <= 0.008) discard;
        gl_FragColor = vec4(col * a, a);
      }`,
  });
  const outerMesh = new THREE.Mesh(outerGeo, outerMat);
  outerMesh.name = 'edl-bowshock-outer';
  outerMesh.renderOrder = 5;
  outerMesh.frustumCulled = false;

  // ---- Layer 2: Windward TPS incandescent ceramic-tile glow (tight hull fit + thermal soak afterglow)
  const tpsGeo = buildConformalHullShell({
    uSteps: 28,
    vSteps: 28,
    maxAzDeg: 105,
    y0: 0.25,
    y1: STARSHIP_V3.SHIP_H,
    baseStandoff: 0.08,
    edgeStandoff: 0.09,
    noseStandoff: 0.08,
    leeSweep: 0.0,
  });
  const tpsMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vLocalPos;
      void main() {
        vUv = uv;
        vLocalPos = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uTileHeat;
      varying vec2 vUv;
      varying vec3 vLocalPos;
      void main() {
        if (uTileHeat <= 0.005) discard;
        // Subtle hexagonal/staggered TPS tile seams glowing hottest along seams & nose/belly centerline
        float row = floor(vLocalPos.y * 2.6);
        float gy = fract(vLocalPos.y * 2.6);
        float gx = fract(vUv.x * 18.0 + mod(row, 2.0) * 0.5);
        float seam = smoothstep(0.0, 0.14, min(gx, 1.0 - gx)) * smoothstep(0.0, 0.14, min(gy, 1.0 - gy));
        float tileVar = 0.84 + 0.16 * sin(row * 13.7 + floor(vUv.x * 18.0) * 7.3);

        float stag = pow(max(0.0, 1.0 - vUv.x), 1.15);
        float nose = smoothstep(0.66, 0.99, vUv.y);
        float chineEdge = smoothstep(0.72, 0.95, vUv.x) * (1.0 - smoothstep(0.95, 1.0, vUv.x)) * 0.45;
        float heat = clamp((stag * 0.68 + nose * 0.46 + chineEdge) * tileVar * uTileHeat, 0.0, 1.2);
        // Brighter incandescent glow along ceramic tile gaps
        heat += (1.0 - seam) * 0.18 * uTileHeat * (0.4 + 0.6 * stag);

        vec3 cCherry = vec3(0.68, 0.06, 0.02);
        vec3 cOrange = vec3(1.00, 0.34, 0.05);
        vec3 cGold   = vec3(1.00, 0.82, 0.40);
        vec3 col = mix(cCherry, cOrange, smoothstep(0.22, 0.62, heat));
        col = mix(col, cGold, smoothstep(0.68, 1.05, heat));

        float sideFade = 1.0 - smoothstep(0.90, 1.0, vUv.x);
        float aftFade = smoothstep(0.0, 0.05, vUv.y);
        float a = clamp(heat * sideFade * aftFade * 0.62, 0.0, 0.72);
        if (a <= 0.01) discard;
        gl_FragColor = vec4(col * a, a);
      }`,
  });
  const tpsMesh = new THREE.Mesh(tpsGeo, tpsMat);
  tpsMesh.name = 'edl-tps-glow';
  tpsMesh.renderOrder = 3;
  tpsMesh.frustumCulled = false;

  // ---- Layer 3: 4-Flap conformal plasma wraps + blazing flap-hinge spillover (articulated on flap pivots!)
  const flapMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      attribute float aKind;
      uniform float uTime;
      uniform float uIntensity;
      varying vec2 vUv;
      varying float vKind;
      void main() {
        vUv = uv;
        vKind = aKind;
        vec3 p = position;
        // High-frequency flickering plasma bleed around the flap hinges and wingtips
        float wave = sin(uv.y * 24.0 - uTime * 38.0 + uv.x * 12.0);
        if (aKind > 0.5) {
          p.z -= wave * 0.16 * uv.x * uIntensity;
          p.y += cos(uv.y * 18.0 - uTime * 32.0) * 0.10 * uv.x * uIntensity;
        } else {
          p.z -= wave * 0.10 * uv.x * uIntensity;
        }
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      varying vec2 vUv;
      varying float vKind;
      void main() {
        if (uIntensity <= 0.005) discard;
        float flick = 0.78 + 0.22 * sin(vUv.y * 30.0 - uTime * 44.0 + vUv.x * 15.0);
        float wisp = 0.65 + 0.35 * sin(vUv.y * 14.0 + uTime * 22.0 + sin(vUv.x * 9.0) * 1.4);

        vec3 cPurple  = vec3(0.54, 0.12, 0.96);
        vec3 cMagenta = vec3(0.98, 0.18, 0.60);
        vec3 cOrange  = vec3(1.00, 0.52, 0.12);
        vec3 cWhite   = vec3(1.00, 0.98, 0.88);

        if (vKind > 0.5) {
          // Flap-hinge gap spillover (u=0 blazing inside hinge gap -> u=1 magenta tongue curling leeward)
          float gapCore = pow(max(0.0, 1.0 - vUv.x), 1.32);
          float endFade = smoothstep(0.0, 0.12, vUv.y) * (1.0 - smoothstep(0.88, 1.0, vUv.y));
          float h = gapCore * flick * (0.76 + 0.24 * wisp);
          vec3 col = mix(cPurple, cMagenta, smoothstep(0.08, 0.32, h));
          col = mix(col, cOrange, smoothstep(0.34, 0.62, h));
          col = mix(col, cWhite, smoothstep(0.64, 0.86, h));
          float a = clamp(h * endFade * uIntensity * 1.42, 0.0, 0.98);
          if (a <= 0.01) discard;
          gl_FragColor = vec4(col * a * 1.18, a);
        } else {
          // Windward flap wrap: incandescent along leading edge & hinge root, magenta-violet shock along tip
          float lead = smoothstep(0.50, 1.0, vUv.y);
          float tip = smoothstep(0.58, 1.0, vUv.x);
          float root = 1.0 - smoothstep(0.0, 0.48, vUv.x);
          float edgeFade = (1.0 - smoothstep(0.84, 1.0, vUv.x)) * smoothstep(0.0, 0.07, vUv.y) * (1.0 - smoothstep(0.92, 1.0, vUv.y));
          float energy = (0.46 + 0.46 * lead + 0.38 * root + 0.30 * tip) * flick;
          vec3 col = mix(cMagenta, cOrange, smoothstep(0.26, 0.62, energy - tip * 0.35));
          col = mix(col, cWhite, smoothstep(0.68, 1.02, energy + lead * 0.25 - tip * 0.4));
          col = mix(col, cPurple, tip * 0.58);
          float a = clamp(energy * edgeFade * uIntensity * 0.86, 0.0, 0.92);
          if (a <= 0.01) discard;
          gl_FragColor = vec4(col * a, a);
        }
      }`,
  });

  const flapMeshes = [];
  const mountFlaps = (pivots, isFwd) => {
    for (const pivot of pivots) {
      const side = pivot.userData.side || 1;
      const geo = buildFlapPlasmaGeo(side, isFwd);
      const mesh = new THREE.Mesh(geo, flapMat);
      mesh.name = `edl-flap-plasma-${isFwd ? 'fwd' : 'aft'}-${side < 0 ? 'port' : 'stbd'}`;
      mesh.renderOrder = 5;
      mesh.frustumCulled = false;
      tagSkip(mesh);
      pivot.add(mesh);
      flapMeshes.push(mesh);
    }
  };
  mountFlaps(shipRig.joints.fwdFlaps, true);
  mountFlaps(shipRig.joints.aftFlaps, false);

  // ---- Layer 4A: Sculpted translucent leeward plasma slipstream curtains (peeling off windward edges, NEVER a ball!)
  const curtainDefs = [
    // Port & Starboard mid-barrel chine curtains
    { azDeg: -102, y0: 15.0, y1: 38.4, off: 0.75, len: 58, spreadX: -5.5, phase: 0.0 },
    { azDeg:  102, y0: 15.0, y1: 38.4, off: 0.75, len: 58, spreadX:  5.5, phase: 1.7 },
    // Port & Starboard nose-shoulder ionized curtains
    { azDeg: -110, y0: 38.0, y1: 50.8, off: 0.65, len: 52, spreadX: -4.2, phase: 0.9 },
    { azDeg:  110, y0: 38.0, y1: 50.8, off: 0.65, len: 52, spreadX:  4.2, phase: 2.6 },
    // Port & Starboard aft-skirt chine curtains
    { azDeg: -114, y0: 0.5,  y1: 16.0, off: 0.85, len: 64, spreadX: -6.4, phase: 3.3 },
    { azDeg:  114, y0: 0.5,  y1: 16.0, off: 0.85, len: 64, spreadX:  6.4, phase: 4.8 },
    // Port & Starboard outer detached magenta shock-shear ribbons (longer, sweeping delicately into upper sky)
    { azDeg: -108, y0: 4.0,  y1: 46.5, off: 1.85, len: 86, spreadX: -9.0, phase: 2.1 },
    { azDeg:  108, y0: 4.0,  y1: 46.5, off: 1.85, len: 86, spreadX:  9.0, phase: 5.4 },
    // Swept nose-tip & aft-skirt trailing ionized veils (thin edge sheets, clear of leeward steel)
    { azDeg:  -28, y0: 49.4, y1: 51.9, off: 0.70, len: 68, spreadX: -2.2, phase: 1.2 },
    { azDeg:   28, y0: 49.4, y1: 51.9, off: 0.70, len: 68, spreadX:  2.2, phase: 3.9 },
  ];

  const cPos = [];
  const cUv = [];
  const cMeta = []; // (len, spreadX, phase)
  const cIdx = [];
  let cBase = 0;
  const cSegS = 16;
  const cSegW = 8;

  for (const cd of curtainDefs) {
    const az = cd.azDeg * D2R;
    const sa = Math.sin(az);
    const ca = Math.cos(az);
    for (let is = 0; is <= cSegS; is++) {
      const s = is / cSegS; // 0 at windward chine -> 1 far down leeward slipstream
      for (let iw = 0; iw <= cSegW; iw++) {
        const w = iw / cSegW;
        const y = lerp(cd.y0, cd.y1, w);
        const prof = shipHullProfile(y);
        const rOut = prof.r + cd.off * prof.nr;
        const x = sa * rOut;
        const yy = y + cd.off * prof.ny;
        const z = ca * rOut;
        cPos.push(x, yy, z);
        cUv.push(w, s);
        cMeta.push(cd.len, cd.spreadX, cd.phase);
      }
    }
    const stride = cSegW + 1;
    for (let is = 0; is < cSegS; is++) {
      for (let iw = 0; iw < cSegW; iw++) {
        const a = cBase + is * stride + iw;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        cIdx.push(a, b, c, b, d, c);
      }
    }
    cBase += (cSegS + 1) * (cSegW + 1);
  }
  const curtainGeo = new THREE.BufferGeometry();
  curtainGeo.setAttribute('position', new THREE.Float32BufferAttribute(cPos, 3));
  curtainGeo.setAttribute('uv', new THREE.Float32BufferAttribute(cUv, 2));
  curtainGeo.setAttribute('aMeta', new THREE.Float32BufferAttribute(cMeta, 3));
  curtainGeo.setIndex(cIdx);

  const curtainMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      attribute vec3 aMeta;
      uniform float uTime;
      uniform float uIntensity;
      uniform vec3 uFlowDir;
      varying vec2 vUv;
      varying float vPhase;
      void main() {
        vUv = uv;
        vPhase = aMeta.z;
        float s = uv.y; // 0..1 downstream
        float len = aMeta.x;
        float spreadX = aMeta.y;
        vec3 p = position;
        // Sweep cleanly along the real ship-local anti-velocity airflow vector (curved outward past the hull)
        p += uFlowDir * (s * len);
        p.x += spreadX * (0.28 * s + 0.72 * s * s);
        // Subtle aerodynamic plasma flutter along the trailing ribbons
        float sway = sin(s * 11.0 - uTime * 22.0 + uv.x * 5.0 + aMeta.z) * (0.65 * s + 0.9 * s * s) * uIntensity;
        p.x += sway;
        p.y += cos(s * 9.0 - uTime * 19.0 + aMeta.z) * 0.55 * s * uIntensity;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      varying vec2 vUv;
      varying float vPhase;
      void main() {
        if (uIntensity <= 0.005) discard;
        float w = vUv.x;
        float s = vUv.y;
        float edgeW = smoothstep(0.0, 0.20, w) * (1.0 - smoothstep(0.80, 1.0, w));
        float fadeIn = smoothstep(0.0, 0.07, s);
        float fadeOut = pow(max(0.0, 1.0 - s), 1.55);

        // Wispy ionized plasma filaments racing downstream
        float fil1 = 0.5 + 0.5 * sin(w * 26.0 + sin(s * 12.0 - uTime * 28.0 + vPhase) * 1.4);
        float fil2 = 0.5 + 0.5 * sin(s * 30.0 - uTime * 42.0 + w * 9.0 + vPhase);
        float wisp = 0.42 + 0.58 * (fil1 * 0.65 + fil2 * 0.35);

        // Amber-rose leading edge transitioning rapidly into translucent ionized magenta & deep violet
        vec3 cLead    = vec3(1.00, 0.54, 0.20);
        vec3 cMagenta = vec3(0.90, 0.14, 0.62);
        vec3 cViolet  = vec3(0.42, 0.10, 0.90);
        vec3 col = mix(cLead, cMagenta, smoothstep(0.03, 0.24, s));
        col = mix(col, cViolet, smoothstep(0.28, 0.80, s));

        float a = clamp(edgeW * fadeIn * fadeOut * wisp * uIntensity * 0.34, 0.0, 0.46);
        if (a <= 0.006) discard;
        gl_FragColor = vec4(col * a, a);
      }`,
  });
  const curtainMesh = new THREE.Mesh(curtainGeo, curtainMat);
  curtainMesh.name = 'edl-plasma-slipstream';
  curtainMesh.renderOrder = 3;
  curtainMesh.frustumCulled = false;

  // ---- Layer 4B: Pure-GPU ablative spark/ember streaks shedding off hinges & windward chines (1 draw call, 0 CPU/frame!)
  const EMBER_COUNT = 128;
  const quadGeo = new THREE.BufferGeometry();
  // Crossed 2-plane spark streak (along local +Y = stream direction, width in X & Z so crisp from any camera angle)
  quadGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [
        -0.5, 0, 0,   0.5, 0, 0,   0.5, 1, 0,  -0.5, 1, 0,
         0, 0, -0.5,  0, 0, 0.5,   0, 1, 0.5,   0, 1, -0.5,
      ],
      3,
    ),
  );
  quadGeo.setAttribute(
    'uv',
    new THREE.Float32BufferAttribute(
      [
        0, 0,  1, 0,  1, 1,  0, 1,
        0, 0,  1, 0,  1, 1,  0, 1,
      ],
      2,
    ),
  );
  quadGeo.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);

  const emberOrigin = new Float32Array(EMBER_COUNT * 3);
  const emberSpread = new Float32Array(EMBER_COUNT * 3);
  const emberParams = new Float32Array(EMBER_COUNT * 4); // (phase, speed, range, streakLen)

  for (let i = 0; i < EMBER_COUNT; i++) {
    const r0 = seededRand(i * 4 + 1);
    const r1 = seededRand(i * 4 + 2);
    const r2 = seededRand(i * 4 + 3);
    const r3 = seededRand(i * 4 + 4);
    const side = i % 2 === 0 ? -1 : 1;
    let ox, oy, oz;
    if (i < 32) {
      // Forward flap hinge & tip shedding sparks
      oy = lerp(43.2, 48.6, r0);
      const prof = shipHullProfile(oy);
      ox = side * (prof.r + 0.4 + r1 * 2.4);
      oz = 0.25 - r1 * 1.1;
    } else if (i < 72) {
      // Aft flap hinge & tip shedding sparks
      oy = lerp(1.0, 14.8, r0);
      ox = side * (4.4 + r1 * 3.8);
      oz = 0.35 - r1 * 0.5;
    } else if (i < 112) {
      // Port & starboard windward belly chines
      oy = lerp(3.0, 44.0, r0);
      const prof = shipHullProfile(oy);
      const az = side * lerp(84, 114, r1) * D2R;
      ox = Math.sin(az) * (prof.r + 0.35);
      oz = Math.cos(az) * (prof.r + 0.35);
    } else {
      // Ogive nose shoulder & aft skirt rim
      oy = r0 < 0.55 ? lerp(46.0, 51.6, r1) : lerp(0.2, 3.0, r1);
      const prof = shipHullProfile(oy);
      const az = (r2 * 2 - 1) * 110 * D2R;
      ox = Math.sin(az) * (prof.r + 0.35);
      oz = Math.cos(az) * (prof.r + 0.35);
    }
    emberOrigin.set([ox, oy, oz], i * 3);
    // Wider turbulent wake dispersion + swirling leeward eddies so sparks break up organically
    const burst = r3 * r3;
    emberSpread.set([
      side * (3.2 + r2 * 12.5),
      (r3 - 0.5) * 11.0,
      -(1.4 + r1 * 6.5),
    ], i * 3);
    emberParams.set([
      r0,                           // phase
      0.75 + r1 * 1.65,             // cycles/sec
      12.0 + burst * 36.0 + r2 * 8, // mostly tight punchy sparks + a few long streaks
      0.95 + burst * 3.4,           // varied streak length (short bright sparks + longer tails)
    ], i * 4);
  }

  const emberGeo = new THREE.InstancedBufferGeometry();
  emberGeo.index = quadGeo.index;
  emberGeo.attributes.position = quadGeo.attributes.position;
  emberGeo.attributes.uv = quadGeo.attributes.uv;
  emberGeo.setAttribute('aOrigin', new THREE.InstancedBufferAttribute(emberOrigin, 3));
  emberGeo.setAttribute('aSpread', new THREE.InstancedBufferAttribute(emberSpread, 3));
  emberGeo.setAttribute('aParams', new THREE.InstancedBufferAttribute(emberParams, 4));
  emberGeo.instanceCount = EMBER_COUNT;

  const emberMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      attribute vec3 aOrigin;
      attribute vec3 aSpread;
      attribute vec4 aParams;
      uniform float uTime;
      uniform float uIntensity;
      uniform vec3 uFlowDir;
      varying vec2 vUv;
      varying float vAge;
      varying float vSeed;
      void main() {
        vUv = uv;
        vSeed = aParams.x;
        float age = fract(uTime * aParams.y + aParams.x);
        vAge = age;
        float range = aParams.z;
        float streakLen = aParams.w * (0.55 + 0.60 * uIntensity) * (0.65 + 0.55 * age);
        float wid = mix(0.26, 0.07, age);

        // Build orthonormal basis aligned with local curving wake direction
        vec3 fwd = normalize(uFlowDir + aSpread * (0.045 * age));
        vec3 ref = abs(fwd.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
        vec3 right = normalize(cross(ref, fwd));
        vec3 upv = cross(fwd, right);

        vec3 base = aOrigin + uFlowDir * (age * range) + aSpread * (age * age);
        base += right * sin(age * 9.5 + aParams.x * 28.0) * 1.35 * age;
        base += upv * cos(age * 7.5 + aParams.x * 19.0) * 0.95 * age;
        vec3 worldLocal = base + right * (position.x * wid) + upv * (position.z * wid) + fwd * (position.y * streakLen);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(worldLocal, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uIntensity;
      varying vec2 vUv;
      varying float vAge;
      varying float vSeed;
      void main() {
        if (uIntensity <= 0.005) discard;
        float across = 1.0 - abs(vUv.x * 2.0 - 1.0);
        float along = smoothstep(0.0, 0.22, vUv.y) * (1.0 - smoothstep(0.32, 1.0, vUv.y));
        float life = smoothstep(0.0, 0.05, vAge) * pow(max(0.0, 1.0 - vAge), 1.45);
        float pop = 0.55 + 0.55 * fract(vSeed * 17.3);

        vec3 cBirth = vec3(1.00, 0.98, 0.84);
        vec3 cMid   = vec3(1.00, 0.46, 0.12);
        vec3 cTail  = vec3(0.96, 0.16, 0.62);
        vec3 col = mix(cBirth, cMid, smoothstep(0.04, 0.36, vAge));
        col = mix(col, cTail, smoothstep(0.38, 0.86, vAge));

        float a = clamp(across * along * life * pop * uIntensity * 1.12, 0.0, 0.96);
        if (a <= 0.01) discard;
        gl_FragColor = vec4(col * a, a);
      }`,
  });
  const emberMesh = new THREE.Mesh(emberGeo, emberMat);
  emberMesh.name = 'edl-reentry-embers';
  emberMesh.renderOrder = 6;
  emberMesh.frustumCulled = false;

  hullGroup.add(tpsMesh, curtainMesh, innerMesh, outerMesh, emberMesh);
  tagSkip(hullGroup);
  shipRig.group.add(hullGroup);

  return {
    group: hullGroup,
    update(time, intensity, tileHeat, localFlowDir) {
      const plasmaOn = intensity > 0.005;
      const tpsOn = tileHeat > 0.005;
      hullGroup.visible = plasmaOn || tpsOn;
      tpsMesh.visible = tpsOn;
      innerMesh.visible = plasmaOn;
      outerMesh.visible = plasmaOn;
      curtainMesh.visible = plasmaOn;
      emberMesh.visible = plasmaOn;
      for (const fm of flapMeshes) fm.visible = plasmaOn;

      sharedUniforms.uTime.value = time;
      sharedUniforms.uIntensity.value = intensity;
      sharedUniforms.uTileHeat.value = tileHeat;
      if (localFlowDir) sharedUniforms.uFlowDir.value.copy(localFlowDir).normalize();
    },
    dispose() {
      hullGroup.removeFromParent();
      for (const fm of flapMeshes) {
        fm.removeFromParent();
        fm.geometry.dispose();
      }
      innerGeo.dispose(); innerMat.dispose();
      outerGeo.dispose(); outerMat.dispose();
      tpsGeo.dispose(); tpsMat.dispose();
      flapMat.dispose();
      curtainGeo.dispose(); curtainMat.dispose();
      quadGeo.dispose(); emberGeo.dispose(); emberMat.dispose();
    },
  };
}

/**
 * Belly-flop aerodynamic wake ribbons streaming leeward (-Z) off the nose, skirt, and 4 flap tips.
 */
function buildAeroRibbons() {
  const anchors = [
    { x: 0, y: 50.8, z: -0.4, w: 0.9, len: 30, spread: 0 },
    { x: 0, y: 1.4, z: -2.2, w: 1.2, len: 32, spread: 0 },
    { x: -7.4, y: 43.4, z: -2.2, w: 0.65, len: 28, spread: -0.9 },
    { x: 7.4, y: 43.4, z: -2.2, w: 0.65, len: 28, spread: 0.9 },
    { x: -8.3, y: 4.8, z: -0.3, w: 0.85, len: 34, spread: -1.1 },
    { x: 8.3, y: 4.8, z: -0.3, w: 0.85, len: 34, spread: 1.1 },
  ];
  const segs = 14;
  const pos = [];
  const uv = [];
  const idx = [];
  let baseV = 0;

  for (const a of anchors) {
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const z = a.z - t * a.len;
      const x = a.x + a.spread * t * t;
      const half = a.w * (0.55 + 0.75 * t) * (1 - t * 0.45);
      // Crossed vertical/horizontal strip profile tilted slightly for visibility from 3/4 views
      pos.push(x - half * 0.55, a.y - half * 0.85, z);
      uv.push(0, t);
      pos.push(x + half * 0.55, a.y + half * 0.85, z);
      uv.push(1, t);
    }
    for (let i = 0; i < segs; i++) {
      const v0 = baseV + i * 2;
      idx.push(v0, v0 + 1, v0 + 2, v0 + 1, v0 + 3, v0 + 2);
    }
    baseV += (segs + 1) * 2;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 0 },
      uDay: { value: 1 },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec3 p = position;
        float wave = sin(uv.y * 10.0 - uTime * 16.0 + position.y * 0.25) * 0.45 * uv.y;
        p.x += wave;
        p.y += cos(uv.y * 9.0 - uTime * 14.0) * 0.35 * uv.y;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOpacity;
      uniform float uDay;
      varying vec2 vUv;
      void main() {
        if (uOpacity <= 0.005) discard;
        float across = 1.0 - abs(vUv.x * 2.0 - 1.0);
        float dash = smoothstep(0.25, 0.35, fract(vUv.y * 3.5 - uTime * 2.8));
        float fade = smoothstep(0.0, 0.10, vUv.y) * (1.0 - smoothstep(0.45, 1.0, vUv.y));
        vec3 dayCol = mix(vec3(0.86, 0.62, 0.44), vec3(0.98, 0.87, 0.74), smoothstep(0.35, 0.65, across));
        vec3 nightCol = mix(vec3(0.42, 0.50, 0.72), vec3(0.70, 0.78, 0.94), smoothstep(0.35, 0.65, across));
        vec3 col = mix(nightCol, dayCol, uDay);
        float a = smoothstep(0.15, 0.45, across) * fade * (0.45 + 0.55 * dash) * uOpacity;
        if (a <= 0.01) discard;
        gl_FragColor = vec4(col, a);
      }`,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'edl-aero-ribbons';
  mesh.renderOrder = 3;
  mesh.frustumCulled = false;
  return {
    mesh: tagSkip(mesh),
    update(time, opacity, day) {
      mesh.visible = opacity > 0.005;
      mat.uniforms.uTime.value = time;
      mat.uniforms.uOpacity.value = opacity;
      mat.uniforms.uDay.value = day;
    },
    dispose() { geo.dispose(); mat.dispose(); },
  };
}

/**
 * Single cel-shaded methalox Raptor plume with crisp Mach shock diamonds and
 * world-space ground clipping so exhaust never pokes below the Martian regolith.
 */
function buildRaptorPlume(seed = 0) {
  const segR = 16;
  const segH = 18;
  const pos = [];
  const nor = [];
  const uv = [];
  const idx = [];

  for (let iy = 0; iy <= segH; iy++) {
    const v = iy / segH; // 0 at nozzle exit, 1 at plume tip
    const y = -v;
    // Slight expansion past nozzle exit then smooth aerodynamic taper
    const r = (0.58 + 0.68 * Math.sin(Math.min(1, v * 1.9) * Math.PI * 0.5)) * Math.pow(1 - v, 0.72) + 0.04;
    for (let ix = 0; ix <= segR; ix++) {
      const u = ix / segR;
      const a = u * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      pos.push(ca * r, y, sa * r);
      nor.push(ca, 0.12, sa);
      uv.push(u, v);
    }
  }
  const stride = segR + 1;
  for (let iy = 0; iy < segH; iy++) {
    for (let ix = 0; ix < segR; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uThrottle: { value: 0 },
      uGroundY: { value: -1e5 },
      uGroundProx: { value: 0 },
      uSeed: { value: seed },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uThrottle;
      uniform float uSeed;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vWorldPos;
      void main() {
        vUv = uv;
        vec3 p = position;
        // Subtle high-frequency combustion shimmer along the outer sheath
        float shimmer = sin(uv.y * 26.0 - uTime * 42.0 + uSeed * 6.28) * 0.075 * uv.y * uThrottle;
        p.x *= 1.0 + shimmer;
        p.z *= 1.0 - shimmer * 0.7;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        vNormalV = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uThrottle;
      uniform float uGroundY;
      uniform float uGroundProx;
      uniform float uSeed;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vWorldPos;
      void main() {
        if (uThrottle <= 0.01) discard;
        // Clip cleanly at the terrain plane so flame never pierces the regolith
        float aboveGround = smoothstep(uGroundY - 0.15, uGroundY + 1.25, vWorldPos.y);
        if (aboveGround <= 0.01) discard;

        float v = vUv.y;
        float core = pow(abs(vNormalV.z), 1.15);
        float flicker = 0.92 + 0.08 * sin(uTime * 48.0 + v * 20.0 + uSeed * 9.0);

        // 5 crisp Mach shock diamonds down the plume core
        float machWave = pow(max(0.0, sin(v * 28.0 - uTime * 36.0 + uSeed * 3.1)), 2.8);
        float machMask = smoothstep(0.32, 0.42, machWave * core * (1.0 - smoothstep(0.50, 0.90, v)));

        // Cel-banded methalox palette: blue-white throat -> sky-cyan shock -> amber-orange outer shear
        vec3 cSheath = mix(vec3(1.00, 0.56, 0.18), vec3(1.00, 0.68, 0.28), uGroundProx);
        vec3 cMid    = vec3(0.46, 0.78, 1.00);
        vec3 cCore   = vec3(0.96, 0.99, 1.00);

        float heat = (1.0 - v * 0.82) * (0.45 + 0.55 * core) * flicker;
        vec3 col = mix(cSheath, cMid, smoothstep(0.36, 0.44, heat));
        col = mix(col, cCore, smoothstep(0.68, 0.76, heat));
        col = mix(col, cCore, machMask * 0.85);
        // Bright incandescent throat right at the nozzle exit
        col = mix(col, cCore, 1.0 - smoothstep(0.0, 0.12, v));

        float tipFade = 1.0 - smoothstep(0.68, 1.0, v);
        float rimFade = smoothstep(0.06, 0.28, core);
        float a = clamp((rimFade * 0.86 + machMask * 0.25) * tipFade * aboveGround * clamp(uThrottle * 1.4, 0.0, 1.0), 0.0, 0.96);
        if (a <= 0.01) discard;
        gl_FragColor = vec4(col, a);
      }`,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 5;
  mesh.frustumCulled = false;

  const pivot = new THREE.Group();
  pivot.name = `raptor-plume-${seed}`;
  pivot.add(mesh);
  return {
    pivot: tagSkip(pivot),
    mesh,
    update({ time, throttle, length, width, gimbalX, gimbalZ, groundY, groundProx }) {
      const on = throttle > 0.01;
      pivot.visible = on;
      if (!on) return;
      pivot.rotation.set(gimbalX, 0, gimbalZ);
      mesh.scale.set(width, length, width);
      mat.uniforms.uTime.value = time;
      mat.uniforms.uThrottle.value = throttle;
      mat.uniforms.uGroundY.value = groundY;
      mat.uniforms.uGroundProx.value = groundProx;
    },
    dispose() { geo.dispose(); mat.dispose(); },
  };
}

/**
 * Radial terrain-hugging disc mesh whose vertex Y coordinates can be draped
 * directly onto terrain.heightOnce(tx + x, tz + z) whenever the landing site changes.
 */
function buildDrapedDiscGeometry(radius, segR = 28, rings = 5) {
  const pos = [0, 0, 0];
  const uv = [0, 0]; // uv.x = normalized radius (0..1), uv.y = azimuth (0..1)
  const idx = [];
  for (let ir = 1; ir <= rings; ir++) {
    const rf = ir / rings;
    const r = radius * rf;
    for (let ia = 0; ia <= segR; ia++) {
      const af = ia / segR;
      const a = af * Math.PI * 2;
      pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
      uv.push(rf, af);
    }
  }
  const ringStride = segR + 1;
  // Center fan
  for (let ia = 0; ia < segR; ia++) idx.push(0, 1 + ia + 1, 1 + ia);
  // Outer rings
  for (let ir = 1; ir < rings; ir++) {
    const r0 = 1 + (ir - 1) * ringStride;
    const r1 = 1 + ir * ringStride;
    for (let ia = 0; ia < segR; ia++) {
      const a = r0 + ia, b = a + 1, c = r1 + ia, d = c + 1;
      idx.push(a, b, d, a, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  return geo;
}

function drapeDiscToTerrain(geo, tx, tz, baseY, clearance, heightFn) {
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const lx = p.getX(i);
    const lz = p.getZ(i);
    const h = heightFn(tx + lx, tz + lz);
    p.setY(i, (Number.isFinite(h) ? h - baseY : 0) + clearance);
  }
  p.needsUpdate = true;
}

/**
 * Radial toroidal Martian dust vortex + instanced billowing cel-shaded dust lobes
 * + terrain-draped ground scorch illumination pool & radial dust blast sheet.
 */
function buildTouchdownFX() {
  const group = new THREE.Group();
  group.name = 'edl-touchdown-fx';

  const sharedUniforms = {
    uTime: { value: 0 },
    uDust: { value: 0 },
    uGlow: { value: 0 },
    uScorch: { value: 0 },
    uDay: { value: 1 },
    uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.3).normalize() },
    uOrigin: { value: new THREE.Vector3() },
  };

  // 1. Primary expanding toroidal dust vortex ring
  const torusGeo = new THREE.TorusGeometry(1.0, 0.36, 14, 36);
  torusGeo.rotateX(Math.PI / 2);
  // Sculpt organic cel-cloud undulations around the torus so it reads as painted dust, not a rubber tube.
  const tp = torusGeo.attributes.position;
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), y = tp.getY(i), z = tp.getZ(i);
    const a = Math.atan2(z, x);
    const puff = 1.0 + 0.18 * Math.sin(a * 7.0 + 0.4) + 0.11 * Math.cos(a * 11.0 - 1.2);
    const rad = Math.hypot(x, z);
    const dr = rad - 1.0;
    const nr = 1.0 + dr * puff;
    const sc = rad > 1e-4 ? nr / rad : 1;
    tp.setXYZ(i, x * sc, y * puff * 0.88 + 0.24, z * sc);
  }
  torusGeo.computeVertexNormals();

  const dustShaderFrag = /* glsl */ `
    uniform float uDust;
    uniform float uGlow;
    uniform float uDay;
    uniform vec3 uSunDir;
    uniform vec3 uOrigin;
    varying vec3 vNormalW;
    varying vec3 vWorldPos;
    varying float vFade;
    void main() {
      if (uDust <= 0.005 || vFade <= 0.01) discard;
      vec3 N = normalize(vNormalW);
      float ndl = dot(N, normalize(uSunDir));
      // 3 flat cel bands in Martian rust-ochre, cooled at night
      vec3 dayHi  = vec3(0.90, 0.67, 0.49);
      vec3 dayMid = vec3(0.79, 0.45, 0.29);
      vec3 dayLo  = vec3(0.51, 0.26, 0.18);
      vec3 nitHi  = vec3(0.36, 0.35, 0.48);
      vec3 nitMid = vec3(0.24, 0.23, 0.34);
      vec3 nitLo  = vec3(0.14, 0.14, 0.23);

      vec3 cHi  = mix(nitHi, dayHi, uDay);
      vec3 cMid = mix(nitMid, dayMid, uDay);
      vec3 cLo  = mix(nitLo, dayLo, uDay);

      vec3 col = mix(cLo, cMid, smoothstep(-0.18, -0.06, ndl));
      col = mix(col, cHi, smoothstep(0.28, 0.40, ndl));

      // Fiery inner bounce light from the Raptor plume so the dust vortex blazes day & night
      vec3 toCenter = uOrigin - vWorldPos;
      float dist = length(toCenter.xz);
      vec3 inward = normalize(vec3(toCenter.x, 1.8, toCenter.z));
      float innerFace = clamp(dot(N, inward) * 0.65 + 0.35, 0.0, 1.0);
      float fireReach = (1.0 - smoothstep(6.0, 34.0, dist)) * innerFace * uGlow;
      vec3 fireMid = vec3(0.98, 0.48, 0.16);
      vec3 fireHot = vec3(1.00, 0.80, 0.44);
      col = mix(col, fireMid, smoothstep(0.16, 0.26, fireReach) * 0.78);
      col = mix(col, fireHot, smoothstep(0.46, 0.58, fireReach) * 0.85);

      // Subtle cel rim lift along top silhouette so overlapping dust billows separate cleanly
      float upRim = smoothstep(0.55, 0.85, N.y) * 0.14;
      col = mix(col, cHi, upRim);

      gl_FragColor = vec4(col, 1.0);
    }`;

  const torusMat = new THREE.ShaderMaterial({
    transparent: false,
    depthWrite: true,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      uniform float uTime;
      varying vec3 vNormalW;
      varying vec3 vWorldPos;
      varying float vFade;
      void main() {
        vec3 p = position;
        float a = atan(p.z, p.x);
        float roll = sin(a * 6.0 - uTime * 3.8) * 0.055;
        p.y += roll + cos(a * 9.0 + uTime * 2.6) * 0.04;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vFade = 1.0;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: dustShaderFrag,
  });
  const torusMesh = new THREE.Mesh(torusGeo, torusMat);
  torusMesh.frustumCulled = false;

  // 2. Instanced billowing Martian dust lobes (28 sculpted opaque cel-shaded clouds rolling radially)
  const LOBE_COUNT = 28;
  const lobeGeo = new THREE.IcosahedronGeometry(1.0, 2);
  const lpAttr = lobeGeo.attributes.position;
  for (let i = 0; i < lpAttr.count; i++) {
    const x = lpAttr.getX(i), y = lpAttr.getY(i), z = lpAttr.getZ(i);
    const lump = 1.0
      + 0.14 * Math.sin(x * 3.8 + y * 2.7)
      + 0.10 * Math.cos(z * 4.1 - x * 2.3)
      + 0.07 * Math.sin(y * 5.2 + z * 3.1);
    lpAttr.setXYZ(i, x * lump, y * lump, z * lump);
  }
  lobeGeo.computeVertexNormals();
  const lobeMat = new THREE.ShaderMaterial({
    transparent: false,
    depthWrite: true,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      attribute float aFade;
      varying vec3 vNormalW;
      varying vec3 vWorldPos;
      varying float vFade;
      void main() {
        vec4 lp = vec4(position, 1.0);
        mat3 nMat = mat3(modelMatrix);
        #ifdef USE_INSTANCING
          lp = instanceMatrix * lp;
          nMat = mat3(modelMatrix) * mat3(instanceMatrix);
        #endif
        vec4 wp = modelMatrix * lp;
        vWorldPos = wp.xyz;
        vNormalW = normalize(nMat * normal);
        vFade = aFade;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: dustShaderFrag,
  });
  const lobeFadeArr = new Float32Array(LOBE_COUNT).fill(1);
  lobeGeo.setAttribute('aFade', new THREE.InstancedBufferAttribute(lobeFadeArr, 1));
  const lobeMesh = new THREE.InstancedMesh(lobeGeo, lobeMat, LOBE_COUNT);
  lobeMesh.frustumCulled = false;

  const lobeSeeds = Array.from({ length: LOBE_COUNT }, (_, i) => {
    const ring = i < 14 ? 0 : 1;
    const k = i % 14;
    const h = Math.sin(i * 127.1 + 31.7) * 43758.5453;
    const rnd = h - Math.floor(h);
    return {
      ring,
      angle: (k / 14) * Math.PI * 2 + ring * 0.22 + (rnd - 0.5) * 0.24,
      phase: (i * 0.37 + rnd) % 1,
      size: (ring === 0 ? 3.2 : 4.5) + rnd * 2.0,
      spin: (rnd - 0.5) * 2.2,
    };
  });

  // 3. Radial ground blast dust sheet (draped onto real Martian terrain)
  const blastGeo = buildDrapedDiscGeometry(48, 32, 6);
  const blastMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uDust;
      uniform float uGlow;
      uniform float uDay;
      varying vec2 vUv;
      void main() {
        if (uDust <= 0.005) discard;
        float r = vUv.x;
        float aAngle = vUv.y * 6.2831853;
        float rays = 0.5 + 0.5 * sin(aAngle * 14.0 + sin(r * 10.0 - uTime * 5.0) * 1.2);
        float rings = 0.5 + 0.5 * sin(r * 18.0 - uTime * 7.5);
        float radialPattern = mix(0.65, rays * rings, smoothstep(0.08, 0.26, r));
        float density = (1.0 - smoothstep(0.18, 1.0, r)) * (0.64 + 0.36 * radialPattern);

        vec3 dustCol = mix(vec3(0.22, 0.22, 0.32), vec3(0.80, 0.48, 0.31), uDay);
        vec3 warmCol = vec3(0.98, 0.58, 0.24);
        vec3 col = mix(dustCol, warmCol, (1.0 - smoothstep(0.05, 0.45, r)) * uGlow * 0.72);
        float a = smoothstep(0.08, 0.24, density) * (1.0 - smoothstep(0.70, 1.0, r)) * uDust * 0.62;
        if (a <= 0.01) discard;
        gl_FragColor = vec4(col, a);
      }`,
  });
  const blastMesh = new THREE.Mesh(blastGeo, blastMat);
  blastMesh.renderOrder = 1;
  blastMesh.frustumCulled = false;

  // 4. Emissive ground-scorch & Raptor illumination pool (draped onto terrain; vivid day & night)
  const scorchGeo = buildDrapedDiscGeometry(30, 28, 5);
  const scorchMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    uniforms: sharedUniforms,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uGlow;
      uniform float uScorch;
      varying vec2 vUv;
      void main() {
        float r = vUv.x;
        float wobble = 0.04 * sin(vUv.y * 50.26 + uTime * 12.0) + 0.03 * cos(vUv.y * 31.4 - uTime * 9.0);
        float rr = max(0.0, r + wobble);

        // Residual dark-ember scorch ring directly beneath the landing zone after MECO
        float darkMark = (1.0 - smoothstep(0.08, 0.42, rr)) * uScorch * 0.48;
        vec3 col = vec3(0.18, 0.11, 0.09);
        float a = darkMark;

        // Cel-banded fiery illumination pool under the active Raptor plume
        if (uGlow > 0.01) {
          float g = (1.0 - rr) * uGlow;
          vec3 cOut  = vec3(0.86, 0.34, 0.12);
          vec3 cMid  = vec3(1.00, 0.56, 0.18);
          vec3 cCore = vec3(1.00, 0.90, 0.66);
          vec3 fireCol = mix(cOut, cMid, smoothstep(0.32, 0.40, g));
          fireCol = mix(fireCol, cCore, smoothstep(0.62, 0.70, g));
          float fireA = smoothstep(0.12, 0.22, g) * 0.88;
          col = mix(col, fireCol, clamp(fireA * 1.4, 0.0, 1.0));
          a = max(a, fireA);
        }
        if (a <= 0.01) discard;
        gl_FragColor = vec4(col, a);
      }`,
  });
  const scorchMesh = new THREE.Mesh(scorchGeo, scorchMat);
  scorchMesh.renderOrder = 2;
  scorchMesh.frustumCulled = false;

  group.add(blastMesh, scorchMesh, torusMesh, lobeMesh);

  const _m = new THREE.Matrix4();
  const _p = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _s = new THREE.Vector3();
  const _e = new THREE.Euler();

  return {
    group: tagSkip(group),
    drape(tx, tz, groundY, heightFn) {
      group.position.set(tx, groundY, tz);
      sharedUniforms.uOrigin.value.set(tx, groundY + 1.5, tz);
      drapeDiscToTerrain(blastGeo, tx, tz, groundY, 0.24, heightFn);
      drapeDiscToTerrain(scorchGeo, tx, tz, groundY, 0.16, heightFn);
    },
    update({ time, dust, glow, scorch, expand01, day, sunDir }) {
      const visible = dust > 0.005 || glow > 0.005 || scorch > 0.005;
      group.visible = visible;
      if (!visible) return;

      sharedUniforms.uTime.value = time;
      sharedUniforms.uDust.value = dust;
      sharedUniforms.uGlow.value = glow;
      sharedUniforms.uScorch.value = scorch;
      sharedUniforms.uDay.value = day;
      if (sunDir) sharedUniforms.uSunDir.value.copy(sunDir).normalize();

      const dustScale = Math.pow(clamp(dust, 0, 1), 0.75);

      // Expanding primary toroidal dust vortex (scale-tapered so solid cel cloud collapses smoothly)
      torusMesh.visible = dustScale > 0.04;
      const majorR = lerp(11.0, 34.0, expand01);
      const heightScale = lerp(4.2, 11.2, Math.sin(clamp(expand01, 0, 1) * Math.PI * 0.72)) * dustScale;
      torusMesh.scale.set(majorR, Math.max(0.01, heightScale), majorR);
      torusMesh.rotation.y = time * 0.18;
      torusMesh.position.y = 0.2 + heightScale * 0.16;

      // Instanced billowing Martian dust clouds rolling radially outward
      lobeMesh.visible = dustScale > 0.04;
      if (lobeMesh.visible) {
        const fadeAttr = lobeGeo.attributes.aFade;
        for (let i = 0; i < LOBE_COUNT; i++) {
          const s = lobeSeeds[i];
          const cyc = (s.phase + time * (s.ring === 0 ? 0.36 : 0.24) + expand01 * 0.55) % 1;
          const life = smooth(0.0, 0.16, cyc) * (1 - smooth(0.62, 1.0, cyc));
          const rMin = s.ring === 0 ? 7.5 : 14.0;
          const rMax = lerp(24.0, 48.0, expand01) + s.ring * 6.0;
          const rad = lerp(rMin, rMax, cyc);
          const lift = Math.sin(cyc * Math.PI) * (s.ring === 0 ? 5.2 : 7.8) * (0.45 + 0.55 * expand01) * dustScale;
          const sc = s.size * life * dustScale * (0.55 + 0.45 * expand01);
          _p.set(Math.cos(s.angle) * rad, 0.5 + lift, Math.sin(s.angle) * rad);
          _e.set(cyc * 2.2 + s.spin, s.angle, cyc * 1.4);
          _q.setFromEuler(_e);
          _s.set(sc * 1.25, sc * 0.78, sc * 1.15);
          _m.compose(_p, _q, _s);
          lobeMesh.setMatrixAt(i, _m);
          fadeAttr.setX(i, life > 0.02 ? 1.0 : 0.0);
        }
        lobeMesh.instanceMatrix.needsUpdate = true;
        fadeAttr.needsUpdate = true;
      }

      blastMesh.visible = dust > 0.005;
      scorchMesh.visible = glow > 0.005 || scorch > 0.005;
    },
    dispose() {
      torusGeo.dispose(); torusMat.dispose();
      lobeGeo.dispose(); lobeMat.dispose();
      blastGeo.dispose(); blastMat.dispose();
      scorchGeo.dispose(); scorchMat.dispose();
    },
  };
}

// ---- EDL kinematics (t in [240, 300] s) ------------------------------------

/** Smooth piecewise altitude of ship origin above landing height y_rest = groundY + LEG_CLEARANCE. */
function edlAltitude(t) {
  if (t <= 240) return 26000;
  if (t < 260) {
    // 240..260: hypersonic Martian upper-atmosphere aerobraking 26 km -> 2.4 km
    const u = (t - 240) / 20;
    return lerp(2400, 26000, Math.pow(1 - u, 1.75));
  }
  if (t < 280) {
    // 260..280: subsonic skydiver belly-flop terminal descent 2.4 km -> 420 m
    const u = (t - 260) / 20;
    const w = lerp(1 - u, Math.pow(1 - u, 1.55), 0.72);
    return lerp(420, 2400, w);
  }
  if (t < 295) {
    // 280..295: header-tank 3->1 Raptor flip burn 420 m -> 46 m
    const u = (t - 280) / 15;
    const easeOut = 1 - Math.pow(1 - u, 1.75);
    return lerp(420, 46, easeOut);
  }
  if (t < 299.6) {
    // 295..299.6: propulsive vertical touchdown 46 m -> 0 m (zero floating/sinking)
    const u = (t - 295) / 4.6;
    const settle = 1 - Math.pow(1 - u, 2.05);
    return 46 * (1 - settle);
  }
  return 0;
}

/** Horizontal distance up-range behind (tx, tz) along -travelDir. */
function edlHorizBack(t) {
  if (t <= 240) return 29000;
  if (t < 260) {
    // 240..260: hypersonic downrange aerobraking 29 km -> 1.1 km
    const u = (t - 240) / 20;
    return lerp(1100, 29000, Math.pow(1 - u, 2.05));
  }
  if (t < 280) {
    // 260..280: belly-flop glide over landing zone 1.1 km -> 24 m
    const u = (t - 260) / 20;
    return lerp(24, 1100, Math.pow(1 - u, 1.75));
  }
  if (t < 295) {
    // 280..295: null remaining horizontal offset during flip burn
    const u = (t - 280) / 15;
    return 24 * (1 - smooth(0, 0.86, u));
  }
  return 0;
}

/**
 * Ship pitch angle around local +X (radians from vertical +Y):
 *   0 rad = vertical upright (nose +Y up)
 *   +74..82 deg = horizontal belly-flop (+Z tiled belly straight down toward Mars)
 *   -6 deg = authentic SpaceX flip pendulum overshoot around t = 288.5 s
 */
function edlPitchRad(t) {
  if (t < 260) {
    // High AoA hypersonic entry (~72 deg -> 80 deg)
    return lerp(72, 80, smooth(240, 260, t)) * D2R;
  }
  if (t < 280) {
    // Stable horizontal skydiver belly-flop (~80..83 deg, nose ~7-10 deg above horizon)
    const trim = Math.sin((t - 260) * 0.9) * 1.6;
    return (81.5 + trim) * D2R;
  }
  if (t < 281.5) {
    // Ignition & initial tail kick
    return lerp(81.5, 77.5, smooth(280, 281.5, t)) * D2R;
  }
  if (t < 288.5) {
    // Aggressive 90+ deg tail swing to ~6.5 deg pendulum overshoot
    const u = smooth(281.5, 288.5, t);
    return lerp(77.5, -6.5, u) * D2R;
  }
  if (t < 294.5) {
    // Damped recovery from pendulum overshoot to dead vertical
    return lerp(-6.5, 0, smooth(288.5, 294.5, t)) * D2R;
  }
  return 0;
}

/** Subtle aerodynamic roll trim during belly-flop, damped to 0 for flip & landing. */
function edlRollRad(t) {
  if (t < 258 || t > 286) return 0;
  const env = smooth(258, 262, t) * (1 - smooth(280, 285.5, t));
  return Math.sin((t - 260) * 1.15) * 4.2 * D2R * env;
}

/** Forward & aft flap deflections (radians; 0 = flat/drag, +1.18 = folded flush leeward). */
function edlFlaps(t) {
  if (t < 260) {
    // Hypersonic entry trim
    const jit = Math.sin(t * 2.4) * 0.03;
    return { fwdRad: 0.42 + jit, aftRad: 0.36 - jit };
  }
  if (t < 280) {
    // Active skydiver belly-flop pitch/roll trimming (clearly articulated 4-flap silhouette)
    const blend = smooth(260, 262.5, t);
    const wave = Math.sin((t - 260) * 1.35);
    const fwd = lerp(0.42, 0.28 + 0.16 * wave, blend);
    const aft = lerp(0.36, 0.32 - 0.16 * Math.sin((t - 260) * 1.35 + 0.4), blend);
    return { fwdRad: fwd, aftRad: aft };
  }
  if (t < 288.5) {
    // Differential flip: aft flaps fold flush leeward, forward flaps open wide for nose drag
    const k = smooth(280.0, 283.2, t);
    return {
      fwdRad: lerp(0.28, 0.04, k),
      aftRad: lerp(0.32, 1.18, k),
    };
  }
  if (t < 294.5) {
    // Fold all 4 flaps cleanly into vertical landing posture
    const k = smooth(288.5, 294.2, t);
    return {
      fwdRad: lerp(0.04, 0.85, k),
      aftRad: lerp(1.18, 0.88, k),
    };
  }
  return { fwdRad: 0.85, aftRad: 0.88 };
}

/** Sea-level Raptor throttles [sl0, sl1, sl2] (sl1 = centerline +Z engine kept for single-engine touchdown). */
function edlEngines(t) {
  if (t < 280.0 || t >= 299.65) {
    return { throttle: [0, 0, 0], gimbalX: 0, gimbalZ: 0 };
  }
  const ignite = smooth(280.0, 280.7, t);
  const outerCut = 1 - smooth(289.0, 290.8, t);
  const centerCut = 1 - smooth(299.15, 299.65, t);
  const centerThrust = lerp(1.0, 0.62, smooth(292.0, 298.8, t));

  const tOuter = ignite * outerCut;
  const tCenter = ignite * centerThrust * centerCut;

  // Gimbal vectoring: +X swings downward exhaust toward leeward (-Z) to kick tail down into vertical,
  // then reverses (-X) to arrest pendulum overshoot before fine vertical damping.
  let gimbalX = 0;
  if (t < 286.2) {
    gimbalX = lerp(0, 12.5, smooth(280.2, 282.0, t)) * (1 - 0.25 * smooth(284.5, 286.2, t)) * D2R;
  } else if (t < 290.5) {
    gimbalX = lerp(9.4, -9.2, smooth(286.2, 288.2, t)) * (1 - smooth(289.2, 290.5, t)) * D2R;
  } else if (t < 296.0) {
    gimbalX = Math.sin((t - 290.5) * 2.2) * 2.4 * D2R * (1 - smooth(293.0, 296.0, t));
  }
  const gimbalZ = Math.sin(t * 3.1) * 1.2 * D2R * (1 - smooth(294.0, 298.5, t));

  return { throttle: [tOuter, tCenter, tOuter], gimbalX, gimbalZ };
}

// ---- landing spot selection & terrain seating ------------------------------

/**
 * Sample terrain height across center and all 4 deployed footpads (r = 8.1 m & 5.8 m)
 * so all 4 footpads contact the Martian regolith cleanly with zero sinking or floating.
 */
function samplePadGroundY(terrain, tx, tz, yawRad) {
  const hFn = terrain?.heightOnce || terrain?.heightAt || terrain?.heightApprox;
  if (!hFn) return 0;
  const center = hFn(tx, tz);
  const pads = [];
  for (const az of LEG_AZ) {
    const a = az * D2R + yawRad;
    const hOuter = hFn(tx + Math.sin(a) * FOOTPAD_R, tz + Math.cos(a) * FOOTPAD_R);
    const hInner = hFn(tx + Math.sin(a) * 5.8, tz + Math.cos(a) * 5.8);
    pads.push(Math.max(hOuter, hInner));
  }
  const minH = Math.min(center, ...pads);
  const maxH = Math.max(center, ...pads);
  if (maxH - minH <= 0.16) {
    return (pads[0] + pads[1] + pads[2] + pads[3]) * 0.25;
  }
  // Seat highest footpad cleanly into regolith (0.05 m of the 0.25 m pad thickness) so no leg sinks or floats.
  return maxH - 0.05;
}

/** Resolve a flat, obstacle-free landing coordinate near the site's landing zone / colony. */
function resolveLandingSpot(site, transit, terrain, base, landed, views) {
  const layout = base?.layout;
  const baseView = views?.base;
  const baseYawDeg = Number.isFinite(baseView?.yaw) ? baseView.yaw : (site === 'korolev' ? 140 : 35);
  const baseYawRad = baseYawDeg * D2R;

  // Scenic approach direction: mostly screen-right from the colony camera, angled slightly toward camera
  // so the 3/4 view frames the windward belly, 4 flaps, full 52 m profile, AND colony/glacier behind.
  const camDirX = Math.sin(baseYawRad);
  const camDirZ = -Math.cos(baseYawRad);
  const rightX = -(-camDirZ); // cross(lookDir, UP).x = -lookZ = camDirZ
  const rightZ = -camDirX;    // cross(lookDir, UP).z = +lookX = -camDirX
  const travelX = rightX * 0.86 + camDirX * 0.51;
  const travelZ = rightZ * 0.86 + camDirZ * 0.51;
  const tLen = Math.hypot(travelX, travelZ) || 1;
  const travelDir = { x: travelX / tLen, z: travelZ / tLen };
  const approachAz = Math.atan2(travelDir.x, travelDir.z);

  // Explicit target_pos from server transit takes precedence
  if (Array.isArray(transit?.target_pos) && transit.target_pos.length >= 2
      && Number.isFinite(Number(transit.target_pos[0])) && Number.isFinite(Number(transit.target_pos[1]))) {
    const tx = Number(transit.target_pos[0]);
    const tz = Number(transit.target_pos[1]);
    const groundY = samplePadGroundY(terrain, tx, tz, approachAz);
    return { tx, tz, groundY, approachAz, travelDir, baseYawDeg };
  }

  // Fallback / demo seed: open flat regolith near landing zone or colony cluster
  let seedX = 0, seedZ = 0;
  if (Array.isArray(layout?.landing?.gate)) {
    seedX = layout.landing.gate[0] + rightX * 52;
    seedZ = layout.landing.gate[1] + rightZ * 52;
  } else if (Array.isArray(layout?.landing?.fleet_spots?.[0])) {
    seedX = layout.landing.fleet_spots[0][0];
    seedZ = layout.landing.fleet_spots[0][1];
  } else if (Array.isArray(baseView?.target)) {
    seedX = baseView.target[0] + rightX * 54 + camDirX * 24;
    seedZ = baseView.target[1] + rightZ * 54 + camDirZ * 24;
  }

  const obstacles = base?.obstacles || [];
  const layoutShips = layout?.landing?.ships || [];
  const landedRows = landed?.rows?.() || [];
  const hFn = terrain?.heightOnce || terrain?.heightApprox;

  const isClear = (x, z) => {
    if (hFn) {
      const h0 = hFn(x, z);
      const hx1 = hFn(x + 8.5, z), hx2 = hFn(x - 8.5, z);
      const hz1 = hFn(x, z + 8.5), hz2 = hFn(x, z - 8.5);
      const span = Math.max(h0, hx1, hx2, hz1, hz2) - Math.min(h0, hx1, hx2, hz1, hz2);
      if (span > 1.35) return false;
    }
    if (terrain?.rocksNear?.(x, z, 8.5)?.some((r) => r.radius > 0.38)) return false;
    for (const sh of layoutShips) {
      if (Array.isArray(sh.pos) && Math.hypot(sh.pos[0] - x, sh.pos[1] - z) < 42) return false;
    }
    for (const o of obstacles) {
      const r = Math.hypot(o.half.x, o.half.z) + 22;
      if (Math.hypot(o.center.x - x, o.center.z - z) < r) return false;
    }
    for (const row of landedRows) {
      const p = row?.pos;
      if (Array.isArray(p) && Math.hypot(p[0] - x, p[1] - z) < 32) return false;
    }
    return true;
  };

  let tx = seedX, tz = seedZ;
  search: for (let ring = 0; ring <= 14; ring++) {
    const steps = ring === 0 ? 1 : 8 + ring * 2;
    for (let k = 0; k < steps; k++) {
      const a = (k / steps) * Math.PI * 2 + ring * 0.35;
      const px = seedX + Math.cos(a) * ring * 14;
      const pz = seedZ + Math.sin(a) * ring * 14;
      if (isClear(px, pz)) {
        tx = px;
        tz = pz;
        break search;
      }
    }
  }

  const groundY = samplePadGroundY(terrain, tx, tz, approachAz);
  return { tx, tz, groundY, approachAz, travelDir, baseYawDeg };
}

// ---- controller ------------------------------------------------------------

export function createLandingAnim({
  scene,
  getSite,
  getTerrain,
  getBase,
  getLanded,
  getViews,
  getWorld,
  getRig,
  getSun,
}) {
  const group = new THREE.Group();
  group.name = 'mars-edl-landing';
  group.visible = false;
  scene.add(group);

  let routeQuery = {};
  let demoStartMs = Date.now();
  let fxClock = 0;
  let shadowTimer = 0;
  let lastShadowT = -1;
  let landedShadowBaked = false;
  let disposed = false;

  // Lazily built assets (zero GPU cost when no EDL is active)
  let assets = null;
  let activeRig = null;
  let lightingUndo = null;

  // Cached landing spot per (site, ship_id, target_pos)
  let spotCacheKey = '';
  let spot = null;
  const handedOffIds = new Set();

  // Reusable scratch math objects
  const _comPos = new THREE.Vector3();
  const _shipOrigin = new THREE.Vector3();
  const _shipCenter = new THREE.Vector3();
  const _targetPos = new THREE.Vector3();
  const _qYaw = new THREE.Quaternion();
  const _qPitch = new THREE.Quaternion();
  const _qRoll = new THREE.Quaternion();
  const _qShip = new THREE.Quaternion();
  const _qShipInv = new THREE.Quaternion();
  const _shipUp = new THREE.Vector3();
  const _vel = new THREE.Vector3();
  const _antiVel = new THREE.Vector3();
  const _localFlowDir = new THREE.Vector3(0, -0.2, -1);
  const _prevPos = new THREE.Vector3();
  const _sunDir = new THREE.Vector3();

  const state = {
    active: false,
    demo: false,
    site: null,
    transit: null,
    mission: null,
    shipPos: _shipOrigin,
    shipCenter: _shipCenter,
    targetPos: _targetPos,
    altitude: 0,
    speed: 0,
    approachAz: 0,
    flaps: { fwdRad: 0, aftRad: 0 },
    legs: 0,
    throttle: [0, 0, 0],
    cameraHint: null,
  };

  function applyShipLighting(rig) {
    activeRig = rig ?? null;
    if (lightingUndo) {
      lightingUndo(true);
      lightingUndo = null;
    }
    if (assets && activeRig) {
      lightingUndo = activeRig.adopt(assets.shipRig.group, { cast: true });
    }
  }

  function ensureAssets() {
    if (assets || disposed) return assets;
    const shipRig = createShipV3Rig({ variant: 'cargo', lod: 'hero', legs: true });
    const reentryPlasma = buildReentryPlasma(shipRig);
    const aeroRibbons = buildAeroRibbons();
    const touchdownFX = buildTouchdownFX();

    // Mount belly-flop aero ribbons directly on the ship (tagged adfSkip so rig.adopt leaves them untouched).
    // Note: buildReentryPlasma already mounts conformal bow-shock/curtain/embers on shipRig.group
    // and articulated 4-flap wraps directly onto shipRig.joints.fwdFlaps / aftFlaps.
    shipRig.group.add(aeroRibbons.mesh);

    // Mount 3 sea-level Raptor plumes on the canonical shipRig.joints.raptors.sl anchors
    const plumes = shipRig.joints.raptors.sl.map((anchor, i) => {
      const p = buildRaptorPlume(i);
      anchor.add(p.pivot);
      return p;
    });

    group.add(shipRig.group, touchdownFX.group);
    assets = { shipRig, reentryPlasma, aeroRibbons, plumes, touchdownFX };

    // Adopt solid Starship V3 rig into the active Mars lighting rig
    const rig = activeRig ?? getRig?.() ?? null;
    if (rig) applyShipLighting(rig);
    return assets;
  }

  function disposeAssets() {
    if (!assets) return;
    if (lightingUndo) {
      lightingUndo(true);
      lightingUndo = null;
    }
    for (const p of assets.plumes) { p.pivot.removeFromParent(); p.dispose(); }
    assets.reentryPlasma.dispose();
    assets.aeroRibbons.mesh.removeFromParent();
    assets.aeroRibbons.dispose();
    assets.touchdownFX.group.removeFromParent();
    assets.touchdownFX.dispose();
    assets.shipRig.dispose();
    assets = null;
  }

  function setRoute(route) {
    routeQuery = route?.query ? { ...route.query } : {};
    demoStartMs = Date.now();
    spotCacheKey = '';
    spot = null;
    shadowTimer = 0;
    lastShadowT = -1;
    landedShadowBaked = false;
  }

  function clear() {
    group.visible = false;
    state.active = false;
    state.demo = false;
    state.transit = null;
    state.mission = null;
    state.cameraHint = null;
    spotCacheKey = '';
    spot = null;
    shadowTimer = 0;
    lastShadowT = -1;
    landedShadowBaked = false;
    disposeAssets();
  }

  /** Pick the active EDL transit for the current site (demo or live). */
  function selectActiveTransit(currentSite, nowMs, demoNowMs = nowMs) {
    const candidates = [];

    // Demo transit from query (?demoFlight=edl|entry|bellyflop|flipburn|touchdown|play:... + optional ?demoT=<sec>)
    const demo = demoTransitFromQuery(routeQuery, demoNowMs, demoStartMs);
    if (demo) {
      const explicitDemoSite = routeQuery?.demoSite && String(routeQuery.demoSite).trim();
      if (!explicitDemoSite) demo.site = currentSite;
      const rawDemoT = routeQuery?.demoT;
      if (rawDemoT != null && rawDemoT !== '' && Number.isFinite(Number(rawDemoT))) {
        const clampedT = clamp(Number(rawDemoT), 0, TRANSIT_DEFAULT_S);
        demo.launched_at_ms = demoNowMs - clampedT * 1000;
        demo.lands_at_ms = demo.launched_at_ms + TRANSIT_DEFAULT_S * 1000;
        demo.frozen = true;
      }
      candidates.push(demo);
    }

    // Live transits from GET /api/world (via ctx.world())
    const worldTransits = getWorld?.()?.transits;
    if (Array.isArray(worldTransits)) {
      const watchId = routeQuery?.watch ? String(routeQuery.watch).trim() : null;
      const live = worldTransits.filter((tr) => tr && !handedOffIds.has(tr.ship_id));
      if (watchId) {
        const watched = live.find((tr) => String(tr.ship_id) === watchId && tr.site === currentSite);
        if (watched) {
          const ev = evaluateTransit(watched, nowMs);
          if (ev?.active && ev.t >= 240 && ev.t <= TRANSIT_DEFAULT_S) {
            return { transit: watched, mission: ev };
          }
        }
        // Explicit watch: wait for this ship or stay on its landed mesh rather than jumping to another flight.
        if (!candidates.length) return null;
      } else {
        for (const tr of live) candidates.push(tr);
      }
    }

    for (const tr of candidates) {
      if (tr.site !== currentSite) continue;
      const ev = evaluateTransit(tr, tr.demo ? demoNowMs : nowMs);
      if (!ev || !ev.active) continue;
      if (ev.t >= 240 && ev.t <= TRANSIT_DEFAULT_S) {
        return { transit: tr, mission: ev };
      }
    }
    return null;
  }

  /** Check whether a real landed Starship has already appeared for duplicate-free handoff. */
  function hasLandedShipAt(tx, tz, shipId = null) {
    const rows = getLanded?.()?.rows?.();
    if (!Array.isArray(rows)) return false;
    const expectedId = shipId ? `land-${shipId}-ship` : null;
    let sawCanonicalShipId = false;
    for (const r of rows) {
      const id = r?.thing?.id;
      if (expectedId && id === expectedId) return true;
      if (typeof id === 'string' && /^land-.+-ship$/.test(id)) sawCanonicalShipId = true;
    }
    if (expectedId && sawCanonicalShipId) return false;
    for (const r of rows) {
      const name = String(r?.thing?.name || '').toLowerCase();
      if (!name.includes('starship')) continue;
      const p = r?.pos ?? r?.thing?.state?.pos;
      if (Array.isArray(p) && Math.hypot(p[0] - tx, p[1] - tz) <= HANDOFF_DIST_M) return true;
    }
    return false;
  }

  /** Compute tailored hero 3/4 camera framing for each EDL flight beat. */
  function computeCameraHint(t, currentSpot, terrain) {
    const gAtShip = terrain?.heightApprox?.(_shipCenter.x, _shipCenter.z) ?? currentSpot.groundY;
    const shipUpFromGround = Math.max(0, _shipCenter.y - (gAtShip + 2));
    const baseYaw = currentSpot.baseYawDeg;

    // Beat-specific 3/4 hero angles, smoothly blended across beat transitions so playback never jumps
    const bFlop = smooth(258.5, 262.0, t);
    const bFlip = smooth(279.0, 282.0, t);
    const bTouch = smooth(293.5, 296.0, t);
    const touchSettle = smooth(295.0, 299.6, t);

    let dist = lerp(108, 102, bFlop);
    dist = lerp(dist, 120, bFlip);
    dist = lerp(dist, lerp(122, 102, touchSettle), bTouch);

    let yawOff = lerp(-24, -22, bFlop);
    yawOff = lerp(yawOff, 14, bFlip);
    yawOff = lerp(yawOff, 6, bTouch);

    // Entry: heroic side-3/4 view showing crisp stainless leeward hull, 4 flaps + hinge spillover,
    // detached curved bow shock below the belly, dark starry upper atmosphere, and Mars horizon below.
    // Belly-flop: elevated 3/4 view showcasing all 4 actively trimmed flaps + aero ribbons + Mars below.
    // Flip burn: low-to-level side-3/4 showing the full 52 m swing and blazing 3-Raptor gimbal burn.
    // Touchdown: dramatic hero 3/4 framing full 52.1 m ship, 4 deployed legs, dust ring & site horizon.
    let pitch = lerp(3, 19, bFlop);
    pitch = lerp(pitch, 5, bFlip);
    pitch = lerp(pitch, 6, bTouch);

    let fov = lerp(44, 44, bFlop);
    fov = lerp(fov, 45, bFlip);
    fov = lerp(fov, 44, bTouch);

    // Look target: ship center during flight, settling smoothly so full nose tip stays uncropped on touchdown
    const touchTargetY = Math.max(currentSpot.groundY + 25.0, _shipCenter.y - 4.0);
    const lookY = lerp(_shipCenter.y, touchTargetY, bTouch);
    const tx = lerp(_shipCenter.x, currentSpot.tx, bTouch * 0.85);
    const tz = lerp(_shipCenter.z, currentSpot.tz, bTouch * 0.85);
    const gAtTarget = terrain?.heightApprox?.(tx, tz) ?? currentSpot.groundY;
    const up = Math.max(0, lookY - (gAtTarget + 2));

    return {
      tx,
      ty: lookY,
      tz,
      yaw: (baseYaw + yawOff + 360) % 360,
      pitch,
      dist,
      fov,
      up: Number.isFinite(up) ? up : shipUpFromGround,
    };
  }

  function update(dt, nowMs = Date.now(), demoNowMs = nowMs) {
    if (disposed) return state;
    const currentSite = getSite?.();
    const terrain = getTerrain?.();
    if (!currentSite || !terrain) {
      if (state.active) clear();
      return state;
    }

    const picked = selectActiveTransit(currentSite, nowMs, demoNowMs);
    if (!picked) {
      if (state.active || assets) clear();
      return state;
    }

    const { transit, mission } = picked;
    const t = mission.t;

    // Resolve and cache landing spot on real terrain
    const tpKey = Array.isArray(transit.target_pos) ? `${transit.target_pos[0]},${transit.target_pos[1]}` : 'auto';
    const cacheKey = `${currentSite}|${transit.ship_id || 'edl'}|${tpKey}`;
    if (cacheKey !== spotCacheKey || !spot) {
      spot = resolveLandingSpot(currentSite, transit, terrain, getBase?.(), getLanded?.(), getViews?.());
      spotCacheKey = cacheKey;
      if (assets) {
        const hFn = terrain.heightOnce || terrain.heightAt || terrain.heightApprox;
        assets.touchdownFX.drape(spot.tx, spot.tz, spot.groundY, hFn);
      }
    }

    // Duplicate-free handoff for live transits once touchdown completes
    if (!transit.demo && mission.done) {
      const overS = (nowMs - Number(transit.lands_at_ms ?? Date.parse(transit.lands_at))) / 1000;
      if (overS > HANDOFF_GRACE_S || hasLandedShipAt(spot.tx, spot.tz, transit.ship_id)) {
        if (transit.ship_id) handedOffIds.add(transit.ship_id);
        clear();
        return state;
      }
    }

    const hadAssets = !!assets;
    const kit = ensureAssets();
    if (!kit) return state;
    if (!hadAssets) {
      const hFn = terrain.heightOnce || terrain.heightAt || terrain.heightApprox;
      kit.touchdownFX.drape(spot.tx, spot.tz, spot.groundY, hFn);
    }

    // Continuous FX clock keeps shaders alive even when ?demoT= freezes mission time
    fxClock += Math.min(Math.max(dt || 0, 0), 0.05);

    const yRest = spot.groundY + STARSHIP_V3.LEG_CLEARANCE;
    const alt = edlAltitude(t);
    const back = edlHorizBack(t);
    const pitchRad = edlPitchRad(t);
    const rollRad = edlRollRad(t);

    // Orientation: yaw to travel heading, pitch around local +X, slight belly-flop roll around +Y
    _qYaw.setFromAxisAngle(UP, spot.approachAz);
    _qPitch.setFromAxisAngle(X_AXIS, pitchRad);
    _qRoll.setFromAxisAngle(UP, rollRad);
    _qShip.copy(_qYaw).multiply(_qPitch).multiply(_qRoll);

    // Compute world CoM pivot position and derive ship skirt origin so vertical touchdown
    // puts shipOrigin.y === yRest === groundY + STARSHIP_V3.LEG_CLEARANCE exactly.
    _shipUp.set(0, 1, 0).applyQuaternion(_qShip);
    _comPos.set(
      spot.tx - spot.travelDir.x * back,
      yRest + alt + PIVOT_Y,
      spot.tz - spot.travelDir.z * back,
    );
    _shipOrigin.copy(_comPos).addScaledVector(_shipUp, -PIVOT_Y);
    _shipCenter.copy(_shipOrigin).addScaledVector(_shipUp, STARSHIP_V3.SHIP_H * 0.5);
    _targetPos.set(spot.tx, spot.groundY, spot.tz);

    // Analytic finite-difference velocity for wake orientation and HUD speed readout
    const dtSample = 0.25;
    const tPrev = clamp(t - dtSample, 240, 300);
    const tNext = clamp(t + dtSample, 240, 300);
    const spanT = Math.max(0.05, tNext - tPrev);
    const alt0 = edlAltitude(tPrev), alt1 = edlAltitude(tNext);
    const back0 = edlHorizBack(tPrev), back1 = edlHorizBack(tNext);
    _prevPos.set(
      spot.tx - spot.travelDir.x * back0,
      yRest + alt0 + PIVOT_Y,
      spot.tz - spot.travelDir.z * back0,
    );
    _vel.set(
      spot.tx - spot.travelDir.x * back1,
      yRest + alt1 + PIVOT_Y,
      spot.tz - spot.travelDir.z * back1,
    ).sub(_prevPos).divideScalar(spanT);
    const speed = t >= 299.6 ? 0 : _vel.length();

    // Update Starship V3 pose, flaps & 4 Mars landing legs
    kit.shipRig.group.position.copy(_shipOrigin);
    kit.shipRig.group.quaternion.copy(_qShip);

    const { fwdRad, aftRad } = edlFlaps(t);
    kit.shipRig.setFlaps(fwdRad, aftRad);

    const legDeploy = smooth(288.5, 294.0, t);
    kit.shipRig.setLegs(legDeploy);

    // Sun & day factor for cel-shaded Martian dust lighting
    const sun = getSun?.();
    const sunEl = sun?.elevation ?? 20;
    const dayFactor = smooth(-3, 12, sunEl);
    const sunDir = sun?.dir ? _sunDir.set(sun.dir[0], sun.dir[1], sun.dir[2]).normalize() : null;

    // 1. Starship-conformal hypersonic reentry plasma (bow shock, 4-flap wraps, TPS glow, slipstream, embers)
    const plasmaIntensity = smooth(240.0, 241.0, t) * (1 - smooth(258.2, 263.0, t));
    // Ceramic TPS tiles retain an incandescent cherry-orange thermal-soak glow into early belly-flop
    const tpsHeat = smooth(240.0, 241.5, t) * (1 - smooth(262.0, 274.0, t));
    if (plasmaIntensity > 0.005 || tpsHeat > 0.005) {
      _antiVel.copy(_vel).negate();
      if (_antiVel.lengthSq() < 1e-4) _antiVel.set(-spot.travelDir.x, 0.7, -spot.travelDir.z);
      _antiVel.normalize();
      _qShipInv.copy(_qShip).invert();
      _localFlowDir.copy(_antiVel).applyQuaternion(_qShipInv).normalize();
    }
    kit.reentryPlasma.update(fxClock, plasmaIntensity, tpsHeat, _localFlowDir);

    // 2. Belly-flop aerodynamic wake ribbons (t in [259, 283] s)
    const aeroOpacity = smooth(259.5, 262.5, t) * (1 - smooth(279.8, 283.0, t)) * 0.44;
    kit.aeroRibbons.update(fxClock, aeroOpacity, dayFactor);

    // 3. 3 -> 1 Sea-level Raptor methalox plumes + Mach diamonds + gimbal vectoring
    const { throttle, gimbalX, gimbalZ } = edlEngines(t);
    const totalThrottle = throttle[0] + throttle[1] + throttle[2];
    const groundProx = 1 - smooth(2.0, 52.0, alt);
    for (let i = 0; i < kit.plumes.length; i++) {
      const th = throttle[i] ?? 0;
      const len = lerp(11.0, 25.0, th) * (1 - groundProx * 0.22);
      const wid = lerp(0.85, 1.38, th) * (1 + groundProx * 0.18);
      kit.plumes[i].update({
        time: fxClock,
        throttle: th,
        length: len,
        width: wid,
        gimbalX,
        gimbalZ,
        groundY: spot.groundY,
        groundProx,
      });
    }

    // 4. Radial toroidal Martian dust plume + terrain-draped ground scorch pool
    const dustProximity = 1 - smooth(0, 68, alt);
    const activeDust = dustProximity * smooth(291.2, 295.0, t);
    // After MECO (299.1..300), dust settles lower and wider so the landed ship's footpads and scorch pad read cleanly
    const postMecoSettle = 1 - 0.68 * smooth(299.1, 300.0, t);
    const dustIntensity = clamp(activeDust * postMecoSettle, 0, 1);
    const dustExpand = smooth(291.8, 300.0, t);
    const groundGlow = clamp(totalThrottle * (1 - smooth(6, 95, alt)) * 1.15, 0, 1.15);
    const scorchMark = smooth(294.0, 298.5, t);

    kit.touchdownFX.update({
      time: fxClock,
      dust: dustIntensity,
      glow: groundGlow,
      scorch: scorchMark,
      expand01: dustExpand,
      day: dayFactor,
      sunDir,
    });

    group.visible = true;

    // Never invalidate shadows while high airborne (> 180 m) or at night (dayFactor <= 0.05).
    // Below 180 m in daylight, throttle cleanly to ~8 Hz (0.12 s) only when mission pose moves,
    // plus a single final bake on touchdown.
    if (activeRig && dayFactor > 0.05) {
      if (alt <= 180 && t < 299.6) {
        landedShadowBaked = false;
        const movedT = lastShadowT < 0 || Math.abs(t - lastShadowT) > 0.005;
        if (movedT) {
          shadowTimer += dt || 0;
          if (lastShadowT < 0 || shadowTimer >= 0.12) {
            shadowTimer = 0;
            lastShadowT = t;
            activeRig.invalidate();
          }
        }
      } else if (t >= 299.6 && !landedShadowBaked) {
        landedShadowBaked = true;
        shadowTimer = 0;
        lastShadowT = t;
        activeRig.invalidate();
      }
    }

    // Publish live status & beat-tailored camera framing hint
    state.active = true;
    state.demo = !!transit.demo;
    state.site = currentSite;
    state.transit = transit;
    state.mission = mission;
    state.altitude = alt;
    state.speed = speed;
    state.approachAz = spot.approachAz;
    state.flaps.fwdRad = fwdRad;
    state.flaps.aftRad = aftRad;
    state.legs = legDeploy;
    state.throttle[0] = throttle[0];
    state.throttle[1] = throttle[1];
    state.throttle[2] = throttle[2];
    state.cameraHint = computeCameraHint(t, spot, terrain);

    return state;
  }

  return {
    group,
    state,
    getState: () => state,
    setLighting: applyShipLighting,
    setRoute,
    update,
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      clear();
      group.removeFromParent();
    },
  };
}
