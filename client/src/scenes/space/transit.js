// Ships in flight between Earth and Mars, for the space scene.
//
// Two layers, both drawn with the shared camera (at the origin, rebased eye):
//  - solarGroup (scene, heliocentric metres rebased to the eye): the curved
//    Earth -> Mars transfer arc, phase ticks and the salvo as pixel-sized
//    Starship V3 ships, with RVac plumes at TMI and the mid-course burn.
//  - marsApproachGroup (nearScene, Mars-centred metres, world axes; update()
//    puts it at bodies.mars.relative): the arrival arc down through entry
//    interface onto the landing site, and the incoming ships with RCS puffs
//    and a windward plasma sheath.
// The ships stand for real ships but are drawn at a fixed size in pixels: at
// AU scale a 52 m hull is far below one pixel.
//
// Mission seconds follow missionProfile.js: TMI 105..120, cruise 120..225
// (TCM around 175), approach 225..240, EDL 240..300.
import * as THREE from 'three';
import { AU_M, SITES } from '../../../../shared/constants.js';
import { STARSHIP_V3, buildShipV3Geometry } from '../../gfx/starshipV3.js';
import { PALETTE, toon } from '../../gfx/toon.js';
import { surfaceNormal } from './ephemeris.js';
import { earthMarsFrame } from './framing.js';
import { demoTransitFromQuery, evaluateTransit } from './missionProfile.js';
import { createRcsPuff, createRvacCluster } from './plumes.js';

const { clamp, lerp, smoothstep, degToRad } = THREE.MathUtils;
const SHIP_H = STARSHIP_V3.SHIP_H;
const SHIP_MID = SHIP_H * .5;
const NORTH = new THREE.Vector3(0, 1, 0);
const UP = NORTH;
const ARC_SEGMENTS = 112;
const APPROACH_SEGMENTS = 96;
const RING_SEGMENTS = 128;
const SOLAR_POOL = 12;
const MARS_POOL = 6;
const EI_U = .86;                      // arrival arc parameter at entry interface
const EI_R = 1.05;                     // entry interface radius, Mars radii
const APPROACH_R = 2.35;               // where the arrival arc starts, Mars radii
const APPROACH_R_MIN = 1.22;
const NARROW = 520;                    // CSS px: below this, phone sizes
const SALVO_GAP_S = 1.25;              // demo salvo: seconds between ships (all 3 burn during 8s TCM)
const ENTRY_AOA = degToRad(70);        // belly-first entry: nose 70 deg off the velocity

const COLORS = {
  done: '#ff8b54',
  head: PALETTE.paper,
  left: '#8ea6c8',
  ring: '#e3a287',
  plasmaHot: '#fff1dc',
  plasmaAmber: '#ffae4a',
  plasmaMagenta: '#ff3fb0',
  plasmaViolet: '#8a4dff',
};
const SHIP_TAGS = 4;                   // clickable salvo labels at once
const HIT_PX = 28;                     // click radius round a drawn ship, CSS px

export const TRANSIT_TICKS = Object.freeze([
  { id: 'refuel', s: 0, label: 'LEO REFUEL' },
  { id: 'tmi', s: .08, label: 'TMI' },
  { id: 'tcm', s: .52, label: 'TCM' },
  { id: 'edl', s: 1, label: 'MARS EDL' },
]);
// Label priority when space is short.
const TICK_ORDER = [2, 1, 0, 3];

// ---- mission time -> place on the drawn paths ------------------------------

/** Fraction of the heliocentric arc covered at mission second t. */
export function transferArcS(t) {
  if (!(t >= 105)) return 0;
  if (t < 240) return lerp(.02, .98, clamp((t - 105) / 135, 0, 1));
  return 1;
}

/** Fraction of the Mars arrival arc covered at mission second t. */
export function approachU(t) {
  if (!(t >= 195)) return 0;
  if (t < 225) return lerp(0, .14, (t - 195) / 30);
  if (t < 240) return lerp(.14, EI_U, (t - 225) / 15);
  return lerp(EI_U, 1, smoothstep(t, 240, 295));
}

// ---- transits in the air ----------------------------------------------------

function readQuery(q) {
  if (q == null) return () => null;
  if (typeof q === 'string') {
    const params = new URLSearchParams(q.includes('?') ? q.slice(q.indexOf('?') + 1) : q);
    return (k) => params.get(k);
  }
  if (typeof q.get === 'function') return (k) => q.get(k);
  return (k) => (Object.hasOwn(q, k) ? q[k] : null);
}

function demoQuery(get) {
  const flight = get('demoFlight');
  if (flight == null || flight === '' || flight === '0' || flight === 'false') return null;
  const out = { demoFlight: String(flight) };
  const rawT = get('demoT');
  const demoT = rawT == null || rawT === '' ? NaN : Number(rawT);
  if (Number.isFinite(demoT)) {
    // missionProfile.js reads only demoFlight: fold explicit demoT as frozen seconds (matching Starbase & Mars).
    out.demoFlight = String(demoT);
  }
  const site = get('demoSite');
  if (site != null && site !== '') out.demoSite = String(site);
  if (get('follow') === '1') out.follow = '1';
  return out;
}

/**
 * Transits to draw now: live ones from ctx.world().transits plus the
 * ?demoFlight preview. Returns { items, primary, hasDemo }, each item
 * { transit, state, salvoIndex, salvoSize } with state from evaluateTransit().
 * routeQueryObj: route.query, URLSearchParams or a '?a=b' string.
 */
export function resolveActiveTransits(ctx, routeQueryObj, nowMs = Date.now(), demoStartRefMs = nowMs, demoNowMs = nowMs) {
  let world = null;
  try {
    world = typeof ctx?.world === 'function' ? ctx.world() : null;
  } catch {
    world = null;
  }
  const live = Array.isArray(world?.transits) ? world.transits : [];

  const groups = new Map();
  for (const transit of live) {
    if (!transit || typeof transit !== 'object') continue;
    const state = evaluateTransit(transit, nowMs);
    if (!state?.active) continue;
    const key = `${transit.owner_id ?? transit.owner ?? ''}|${transit.salvo ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ transit, state });
  }
  const launched = (e) => Number(e.transit.launched_at_ms ?? Date.parse(e.transit.launched_at)) || 0;
  const salvos = [...groups.values()].map((list) => list.sort((a, b) =>
    (Number(a.transit.number) || 0) - (Number(b.transit.number) || 0)
    || launched(a) - launched(b)
    || String(a.transit.ship_id).localeCompare(String(b.transit.ship_id))));
  salvos.sort((a, b) => Math.min(...a.map(launched)) - Math.min(...b.map(launched)));
  const liveItems = salvos.flatMap((list) => list.map((e, i) => ({ ...e, salvoIndex: i, salvoSize: list.length })));

  const get = readQuery(routeQueryObj);
  const watchId = get('watch');
  if (watchId) {
    const idx = liveItems.findIndex((e) => String(e.transit.ship_id) === String(watchId));
    if (idx > 0) {
      const [picked] = liveItems.splice(idx, 1);
      liveItems.unshift(picked);
    }
  }
  const dq = demoQuery(get);
  const demo = dq ? demoTransitFromQuery(dq, demoNowMs, demoStartRefMs) : null;
  const demoItems = [];
  if (demo) {
    const asked = Number(get('demoShips'));
    const size = liveItems.length ? 1 : ([1, 2, 3].includes(asked) ? asked : 3);
    for (let i = 0; i < size; i++) {
      const lag = i * SALVO_GAP_S * 1000;
      const transit = i === 0 ? demo : {
        ...demo,
        ship_id: `${demo.ship_id}-${i + 1}`,
        number: i + 1,
        launched_at_ms: demo.launched_at_ms + lag,
        lands_at_ms: demo.lands_at_ms + lag,
      };
      const state = evaluateTransit(transit, demoNowMs);
      if (state?.active) demoItems.push({ transit, state, salvoIndex: i, salvoSize: size });
    }
  }
  // An explicit preview in the URL leads.
  const items = [...demoItems, ...liveItems];
  return { items, primary: items[0] ?? null, hasDemo: demoItems.length > 0 };
}

// ---- heliocentric transfer arc ---------------------------------------------

function arcModel() {
  // flat: 1 = the full sweep round the Sun, towards 0 = the straight chord.
  const st = { e: new THREE.Vector3(), m: new THREE.Vector3(), rE: 0, rM: 0, tE: 0, delta: 0, bow: 0, sign: 0, flat: 1 };
  const a = new THREE.Vector3(), b = new THREE.Vector3(), chord = new THREE.Vector3();
  const model = {
    set(earth, mars) {
      st.e.copy(earth);
      st.m.copy(mars);
      st.rE = Math.hypot(earth.x, earth.z);
      st.rM = Math.hypot(mars.x, mars.z);
      // Ecliptic longitude: the scene's ecliptic Y is -Z.
      st.tE = Math.atan2(-earth.z, earth.x);
      const tM = Math.atan2(-mars.z, mars.x);
      let delta = Math.atan2(Math.sin(tM - st.tE), Math.cos(tM - st.tE));
      // Near conjunction the shortest way flips side from one frame to the
      // next; keep the side already drawn until it is clearly shorter.
      if (st.sign && Math.sign(delta) !== st.sign && Math.abs(delta) > .93 * Math.PI) delta -= Math.sign(delta) * 2 * Math.PI;
      st.sign = Math.sign(delta) || 1;
      st.delta = delta;
      // Bow outward, away from the Sun: never through it, and gently enough
      // that the arc stays inside the Earth-Mars framing.
      st.bow = clamp(Math.max(.11 * AU_M, .16 * Math.abs(Math.sin(delta * .5)) * .5 * (st.rE + st.rM)), 0, .28 * AU_M);
      return model;
    },
    /** Blend towards the chord (0..1); the ends never move. */
    flatten(k) {
      st.flat = clamp(k, 0, 1);
      return model;
    },
    point(s, out) {
      if (s <= 0) return out.copy(st.e);
      if (s >= 1) return out.copy(st.m);
      const th = st.tE + st.delta * s;
      const r = lerp(st.rE, st.rM, s * s * (3 - 2 * s)) + st.bow * Math.sin(Math.PI * s);
      out.set(r * Math.cos(th), lerp(st.e.y, st.m.y, s), -r * Math.sin(th));
      if (st.flat < 1) out.sub(chord.lerpVectors(st.e, st.m, s)).multiplyScalar(st.flat).add(chord);
      return out;
    },
    tangent(s, out) {
      const h = .002;
      const s0 = clamp(s - h, 0, 1 - 2 * h), s1 = s0 + 2 * h;
      return out.subVectors(model.point(s1, a), model.point(s0, b)).normalize();
    },
  };
  return model;
}

/** Point at fraction s of the Earth -> Mars arc (heliocentric metres). */
export function transferArcPoint(earthPos, marsPos, s, out = new THREE.Vector3()) {
  return arcModel().set(earthPos, marsPos).point(s, out);
}

// ---- screen-width ribbons ---------------------------------------------------
// Widths are in CSS px whatever the distance, so a path never thins to a
// hairline at AU scale or on a dense screen. Behind the head the line is
// solid and warm, ahead of it dashed and cool. Dashes are laid out along the
// path parameter, so they keep their count at any zoom.

const ribbonVertex = /* glsl */`
  attribute vec3 aPrev, aNext;
  attribute float aSide, aAlong;
  uniform float viewportH, widthDone, widthLeft, head;
  varying float vAlong, vSide, vWidth;
  void main() {
    vAlong = aAlong;
    vSide = aSide;
    vec4 c = modelViewMatrix * vec4(position, 1.);
    vec4 p = modelViewMatrix * vec4(aPrev, 1.);
    vec4 n = modelViewMatrix * vec4(aNext, 1.);
    vec3 tng = n.xyz - p.xyz;
    tng = dot(tng, tng) > 0. ? normalize(tng) : vec3(1., 0., 0.);
    vec3 side = cross(tng, normalize(c.xyz));
    side = dot(side, side) > 1e-12 ? normalize(side) : vec3(0., 1., 0.);
    float px = 2. * -c.z / (viewportH * projectionMatrix[1][1]);
    // One extra px carries the soft edge.
    float w = (aAlong <= head ? widthDone : widthLeft) + 1.;
    vWidth = w;
    c.xyz += side * aSide * w * px * .5;
    gl_Position = projectionMatrix * c;
  }
`;

const ribbonFragment = /* glsl */`
  uniform vec3 doneColor, headColor, leftColor;
  uniform float head, glowSpan, doneOpacity, leftOpacity, dashN, dashDuty, fade, endA, endB;
  varying float vAlong, vSide, vWidth;
  void main() {
    float edge = 1. - smoothstep(1. - 1.6 / vWidth, 1., abs(vSide));
    vec3 col;
    float a;
    if (vAlong <= head) {
      col = mix(doneColor, headColor, smoothstep(head - glowSpan, head, vAlong));
      a = doneOpacity;
    } else {
      float x = vAlong * dashN;
      float d = fract(x);
      float aa = max(fwidth(x), 1e-4);
      float on = smoothstep(0., aa, d) * (1. - smoothstep(dashDuty - aa, dashDuty, d));
      col = leftColor;
      a = leftOpacity * on;
    }
    float ends = (endA > 0. ? smoothstep(0., endA, vAlong) : 1.) * (endB > 0. ? 1. - smoothstep(1. - endB, 1., vAlong) : 1.);
    a *= edge * fade * ends;
    if (a <= .003) discard;
    gl_FragColor = vec4(col, a);
    #include <colorspace_fragment>
  }
`;

function createRibbon(count, opts = {}) {
  const closed = !!opts.closed;
  const verts = count * 2;
  const pos = new Float32Array(verts * 3), prev = new Float32Array(verts * 3), next = new Float32Array(verts * 3);
  const side = new Float32Array(verts), along = new Float32Array(verts);
  for (let i = 0; i < count; i++) {
    for (let s = 0; s < 2; s++) {
      side[i * 2 + s] = s ? 1 : -1;
      along[i * 2 + s] = i / (count - 1);
    }
  }
  const index = [];
  for (let i = 0; i < (closed ? count : count - 1); i++) {
    const a = i * 2, b = ((i + 1) % count) * 2;
    index.push(a, a + 1, b, a + 1, b + 1, b);
  }
  const g = new THREE.BufferGeometry();
  const dyn = (arr, n) => new THREE.BufferAttribute(arr, n).setUsage(THREE.DynamicDrawUsage);
  const posAttr = dyn(pos, 3), prevAttr = dyn(prev, 3), nextAttr = dyn(next, 3);
  g.setAttribute('position', posAttr);
  g.setAttribute('aPrev', prevAttr);
  g.setAttribute('aNext', nextAttr);
  g.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
  g.setAttribute('aAlong', new THREE.BufferAttribute(along, 1));
  g.setIndex(index);
  const color = (c) => ({ value: new THREE.Color(c) });
  const material = new THREE.ShaderMaterial({
    uniforms: {
      viewportH: { value: 800 },
      widthDone: { value: opts.widthDone ?? 2.6 }, widthLeft: { value: opts.widthLeft ?? 1.8 },
      head: { value: opts.head ?? 0 }, glowSpan: { value: opts.glowSpan ?? .12 },
      doneColor: color(opts.doneColor ?? COLORS.done), headColor: color(opts.headColor ?? COLORS.head),
      leftColor: color(opts.leftColor ?? COLORS.left),
      doneOpacity: { value: opts.doneOpacity ?? .92 }, leftOpacity: { value: opts.leftOpacity ?? .48 },
      dashN: { value: opts.dashN ?? 60 }, dashDuty: { value: opts.dashDuty ?? .55 },
      fade: { value: 1 }, endA: { value: opts.endA ?? 0 }, endB: { value: opts.endB ?? 0 },
    },
    vertexShader: ribbonVertex,
    fragmentShader: ribbonFragment,
    transparent: true, depthWrite: false, depthTest: opts.depthTest ?? true, toneMapped: false, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(g, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = opts.order ?? 3;
  mesh.raycast = () => {};
  const pts = new Float64Array(count * 3);
  const tmp = new THREE.Vector3();
  return {
    mesh,
    u: material.uniforms,
    /** fn(i, out) writes point i into out (mesh-local metres). */
    set(fn) {
      for (let i = 0; i < count; i++) {
        fn(i, tmp);
        pts[i * 3] = tmp.x; pts[i * 3 + 1] = tmp.y; pts[i * 3 + 2] = tmp.z;
      }
      for (let i = 0; i < count; i++) {
        const pr = i > 0 ? i - 1 : (closed ? count - 1 : 0);
        const nx = i < count - 1 ? i + 1 : (closed ? 0 : i);
        for (let s = 0; s < 2; s++) {
          const k = (i * 2 + s) * 3;
          for (let c = 0; c < 3; c++) {
            pos[k + c] = pts[i * 3 + c];
            prev[k + c] = pts[pr * 3 + c];
            next[k + c] = pts[nx * 3 + c];
          }
        }
      }
      posAttr.needsUpdate = prevAttr.needsUpdate = nextAttr.needsUpdate = true;
    },
    dispose() {
      g.dispose();
      material.dispose();
      mesh.removeFromParent();
    },
  };
}

// ---- pixel-sized ring markers -----------------------------------------------

function createMarker(opts = {}) {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      viewportH: { value: 800 }, sizePx: { value: opts.sizePx ?? 8 },
      color: { value: new THREE.Color(opts.color ?? COLORS.left) }, opacity: { value: opts.opacity ?? .8 },
      ring: { value: opts.ring ?? .3 }, dot: { value: opts.dot ?? 0 },
    },
    vertexShader: /* glsl */`
      uniform float viewportH, sizePx;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 c = modelViewMatrix * vec4(0., 0., 0., 1.);
        float px = 2. * -c.z / (viewportH * projectionMatrix[1][1]);
        c.xy += position.xy * sizePx * px;
        gl_Position = projectionMatrix * c;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 color;
      uniform float opacity, ring, dot;
      varying vec2 vUv;
      void main() {
        float r = length(vUv - .5) * 2.;
        float aa = max(fwidth(r) * 1.2, 1e-3);
        float inner = 1. - ring;
        float a = smoothstep(inner - aa, inner, r) * (1. - smoothstep(1. - aa, 1., r));
        if (dot > 0.) a = max(a, 1. - smoothstep(dot - aa, dot, r));
        a *= opacity;
        if (a <= .003) discard;
        gl_FragColor = vec4(color, a);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, depthTest: opts.depthTest ?? true, toneMapped: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = opts.order ?? 6;
  mesh.raycast = () => {};
  mesh.visible = false;
  return {
    mesh,
    u: material.uniforms,
    dispose() {
      mesh.geometry.dispose();
      material.dispose();
      mesh.removeFromParent();
    },
  };
}

// ---- entry plasma ----
// A bow-shock shell that hugs the windward side: it stands off the belly
// tiles (+Z) and wraps over the nose, flares out downstream along the flanks
// and behind the engines, and leaves the leeward steel bare. Built in the
// ship's own frame (+Y nose, +Z belly, metres), so it follows the hull's
// scale and attitude as a child of the ship group.

const SHEATH_TH = degToRad(118);       // half-angle of the wrap round the hull
const SHEATH_NU = 26, SHEATH_NV = 34;

function sheathGeometry() {
  const { R, NOSE0 } = STARSHIP_V3;
  const y0 = -4, top = SHIP_H + 2.6;
  const pos = [], heat = [], edge = [], index = [];
  for (let j = 0; j <= SHEATH_NV; j++) {
    const v = j / SHEATH_NV;
    // Rows bunch towards the nose, where the shell turns over.
    const y = lerp(y0, top, 1 - (1 - v) ** 1.6);
    for (let i = 0; i <= SHEATH_NU; i++) {
      const th = lerp(-SHEATH_TH, SHEATH_TH, i / SHEATH_NU);
      const wind = (1 + Math.cos(th)) * .5;                  // 1 on the belly centreline
      const stand = .8 + 3.1 * wind ** 1.5;                  // stand-off from the tiles
      const k = clamp((y - NOSE0) / (top - NOSE0), 0, 1);
      const dome = Math.sqrt(Math.max(0, 1 - k * k));        // turns over the nose
      const flare = 1 + .32 * (1 - smoothstep(y, y0, 5));    // opens behind the engines
      const rho = (R + stand) * dome * flare;
      const side = smoothstep(Math.abs(th) / SHEATH_TH, .45, 1);
      // Flanks trail downstream (-Z), the way the shock leaves the hull.
      pos.push(Math.sin(th) * rho * (1 + .18 * side), y, Math.cos(th) * rho - 3.4 * side * side * dome);
      heat.push(clamp(wind ** 1.25 * (.62 + .38 * smoothstep(y, NOSE0 - 18, SHIP_H)) + .25 * k * k, 0, 1));
      edge.push((1 - smoothstep(Math.abs(th) / SHEATH_TH, .62, 1)) * smoothstep(y, y0, y0 + 6) * (1 - .55 * smoothstep(k, .97, 1)));
    }
  }
  const row = SHEATH_NU + 1;
  for (let j = 0; j < SHEATH_NV; j++) {
    for (let i = 0; i < SHEATH_NU; i++) {
      const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
      index.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aHeat', new THREE.Float32BufferAttribute(heat, 1));
  g.setAttribute('aEdge', new THREE.Float32BufferAttribute(edge, 1));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

function createSheath() {
  const color = (c) => ({ value: new THREE.Color(c) });
  const material = new THREE.ShaderMaterial({
    uniforms: {
      intensity: { value: 0 }, time: { value: 0 },
      violet: color(COLORS.plasmaViolet), magenta: color(COLORS.plasmaMagenta),
      amber: color(COLORS.plasmaAmber), white: color(COLORS.plasmaHot),
    },
    vertexShader: /* glsl */`
      attribute float aHeat, aEdge;
      varying vec3 vN, vV, vLocal;
      varying float vHeat, vEdge;
      void main() {
        vLocal = position;
        vHeat = aHeat;
        vEdge = aEdge;
        vec4 mv = modelViewMatrix * vec4(position, 1.);
        vV = mv.xyz;
        vN = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 violet, magenta, amber, white;
      uniform float intensity, time;
      varying vec3 vN, vV, vLocal;
      varying float vHeat, vEdge;
      void main() {
        float facing = abs(dot(normalize(vN), normalize(-vV)));
        float rim = pow(1. - facing, 1.3);
        float flick = .84 + .16 * sin(time * 9. + vLocal.y * .55) * sin(time * 5.3 - vLocal.y * .23 + vLocal.x * .4);
        float heat = clamp(vHeat * (.9 + .1 * flick), 0., 1.);
        // Cool outer shock violet, through magenta, to the amber-white stagnation line.
        vec3 col = mix(violet, magenta, smoothstep(.05, .4, heat));
        col = mix(col, amber, smoothstep(.42, .74, heat));
        col = mix(col, white, smoothstep(.8, .98, heat));
        float a = intensity * vEdge * (.26 + .74 * max(rim, heat * .85)) * flick;
        if (a <= .003) discard;
        gl_FragColor = vec4(col, clamp(a, 0., 1.));
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, toneMapped: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(sheathGeometry(), material);
  mesh.name = 'entry plasma';
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  mesh.raycast = () => {};
  mesh.visible = false;
  return {
    mesh,
    set(level, time) {
      material.uniforms.intensity.value = level;
      material.uniforms.time.value = time;
      mesh.visible = level > .003;
    },
    dispose() {
      mesh.geometry.dispose();
      material.dispose();
    },
  };
}

// ---- helpers ----------------------------------------------------------------

/** Quaternion putting a ship's +Y along `fwd` and its +Z towards `belly`. */
function shipBasis(fwd, belly, out) {
  const y = _by.copy(fwd).normalize();
  const z = _bz.copy(belly).addScaledVector(y, -belly.dot(y));
  if (z.lengthSq() < 1e-10) {
    // Belly along the nose: any perpendicular will do.
    z.set(Math.abs(y.x) < .9 ? 1 : 0, Math.abs(y.x) < .9 ? 0 : 1, 0);
    z.addScaledVector(y, -z.dot(y));
  }
  z.normalize();
  const x = _bx.crossVectors(y, z);
  return out.setFromRotationMatrix(_bm.makeBasis(x, y, z));
}
const _bx = new THREE.Vector3(), _by = new THREE.Vector3(), _bz = new THREE.Vector3(), _bm = new THREE.Matrix4();

function bodyId(b) {
  if (b == null) return null;
  return typeof b === 'string' ? b : b.id ?? null;
}

function siteOf(transit) {
  const key = transit?.site;
  return SITES[key]?.body === 'mars' ? key : 'jezero';
}

function siteName(key) {
  return String(SITES[key]?.name ?? key ?? '').toUpperCase();
}

function clock(seconds) {
  const s = Math.max(0, Math.ceil(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(r).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Echelon slot of ship i in a salvo, in ship lengths: [lateral, aft]. */
function echelon(index, lateral, aft) {
  if (!index) return [0, 0];
  const rank = Math.ceil(index / 2);
  return [(index % 2 ? 1 : -1) * lateral * rank, -aft * rank];
}

function makeTick(ui, tick) {
  const el = document.createElement('div');
  el.className = 'space-tag transit-tick';
  el.textContent = tick.label;
  el.hidden = true;
  el.setAttribute('aria-hidden', 'true');
  Object.assign(el.style, {
    position: 'absolute', left: '0', top: '0', height: '18px', lineHeight: '18px',
    fontFamily: 'inherit', fontSize: '11px', textTransform: 'uppercase', whiteSpace: 'nowrap',
    color: 'var(--dim)', pointerEvents: 'none',
  });
  ui?.append(el);
  return { el, width: Math.ceil(tick.label.length * 7.2 + 4), key: '' };
}

function hideTick(tag) {
  if (!tag.el.hidden) tag.el.hidden = true;
  tag.key = '';
}

const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Ships of one salvo share a label and a key. */
export function salvoKey(item) {
  const tr = item?.transit ?? {};
  return tr.demo ? 'demo' : `${tr.owner_id ?? tr.owner ?? ''}|${tr.salvo ?? tr.ship_id ?? ''}`;
}

/** `STARSHIP · JEZERO` or `SALVO ×3 · KOROLEV`. */
export function shipLabel(item) {
  const name = siteName(siteOf(item?.transit));
  const n = Number(item?.salvoSize) || 1;
  return n > 1 ? `SALVO ×${n} · ${name}` : `STARSHIP · ${name}`;
}

function makeShipTag(ui) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn space-tag world-route transit-ship';
  button.hidden = true;
  const text = document.createElement('span');
  button.append(text);
  ui?.append(button);
  return { button, text, label: '', width: 40, key: '' };
}

function hideShipTag(tag) {
  if (!tag.button.hidden) tag.button.hidden = true;
  tag.key = '';
}

// ---- the system ---------------------------------------------------------------

/**
 * createTransitSystem(ui) -> { solarGroup, marsApproachGroup, update(params),
 *   buildHudOverlay(opts), approachExtent(marsRadius), hide(), dispose() }
 *
 * Add solarGroup to `scene` and marsApproachGroup to `nearScene`, then call
 * update() once a frame after the scene's own frame() (so body.relative and
 * labelBounds are current):
 *
 * update({
 *   items,        resolveActiveTransits(...).items
 *   bodies,       space/index.js bodies ({ earth, mars } with position,
 *                 relative, group, spec, sun)
 *   camera,       the shared camera (quaternion and fov are read)
 *   width, height CSS px of the canvas
 *   routeBody,    null on #/space, the routed body (or its id) otherwise
 *   nearBody,     the body the near pass draws, or null; omit to skip the check
 *   labelBounds,  this frame's label boxes; tick labels go only where clear
 *   labels,       default true; false hides the tick labels (e.g. opening)
 *   time, dt,     wall-clock seconds, for gas motion and easing
 * }) -> { solar, approach, extent }
 *
 * `extent` is how far the arrival layer reaches from Mars' centre (metres):
 * the near pass's near/far planes must cover it while `approach` is true.
 */
export function createTransitSystem(ui) {
  const solarGroup = new THREE.Group();
  solarGroup.name = 'transit solar';
  solarGroup.visible = false;
  const marsApproachGroup = new THREE.Group();
  marsApproachGroup.name = 'transit mars approach';
  marsApproachGroup.visible = false;

  const shipGeo = buildShipV3Geometry({ variant: 'cargo', lod: 'mid', engines: true });
  const shipMat = toon('#ffffff', { vertexColors: true });

  // Toon hulls need real lights; the planets' own shaders ignore these.
  const solarSun = new THREE.DirectionalLight('#fff4e4', 2.4);
  const solarFill = new THREE.AmbientLight('#384866', .55);
  solarGroup.add(solarSun, solarSun.target, solarFill);

  const marsSun = new THREE.DirectionalLight('#fff2de', 2.8);
  const marsBounce = new THREE.DirectionalLight('#dd8c62', 1.05);
  const marsFill = new THREE.AmbientLight('#7a87a6', .88);
  marsApproachGroup.add(marsSun, marsSun.target, marsBounce, marsBounce.target, marsFill);

  // Heliocentric layer.
  const arc = arcModel();
  const arcRibbon = createRibbon(ARC_SEGMENTS + 1, {
    widthDone: 2.6, widthLeft: 1.8, doneOpacity: .92, leftOpacity: .48, dashN: 64, dashDuty: .55,
    glowSpan: .14, endA: .012, endB: .012, order: 3,
  });
  solarGroup.add(arcRibbon.mesh);
  const tickMarks = TRANSIT_TICKS.map(() => {
    const m = createMarker({ sizePx: 9, ring: .34, opacity: .85, order: 4 });
    solarGroup.add(m.mesh);
    return m;
  });
  const tickTags = TRANSIT_TICKS.map((tick) => makeTick(ui, tick));
  // Drawn ships this frame, in screen px, for clicks and labels:
  // { id, x, y, item, key } with key = salvoKey(item).
  const hits = [];
  const shipTags = Array.from({ length: SHIP_TAGS }, () => makeShipTag(ui));
  let tickState = null;
  let focusShips = false;

  const solarShips = Array.from({ length: SOLAR_POOL }, () => {
    const group = new THREE.Group();
    group.name = 'transit ship';
    group.visible = false;
    const hull = new THREE.Mesh(shipGeo, shipMat);
    hull.raycast = () => {};
    const rvac = createRvacCluster(null, { length: 48, flare: 13 });
    group.add(hull, rvac.group);
    solarGroup.add(group);
    return { group, rvac };
  });

  // Mars arrival layer.
  const approachRibbon = createRibbon(APPROACH_SEGMENTS + 1, {
    widthDone: 2.8, widthLeft: 2.1, doneOpacity: .94, leftOpacity: .78, leftColor: '#ffbe8a', dashN: 34, dashDuty: .56,
    glowSpan: .1, order: 3,
  });
  const eiRing = createRibbon(RING_SEGMENTS, {
    closed: true, head: 2, widthDone: 1.4, doneColor: COLORS.ring, headColor: COLORS.ring,
    doneOpacity: .24, order: 2,
  });
  const eiMark = createMarker({ sizePx: 9, ring: .32, color: COLORS.head, opacity: .75, order: 7 });
  const siteMark = createMarker({ sizePx: 14, ring: .22, dot: .26, color: COLORS.done, opacity: .9, depthTest: false, order: 7 });
  marsApproachGroup.add(approachRibbon.mesh, eiRing.mesh, eiMark.mesh, siteMark.mesh);

  const PUFFS = [
    { at: [4.2, 45, 0], dir: [1, 0, 0] },
    { at: [-4.2, 45, 0], dir: [-1, 0, 0] },
    { at: [0, 7, 4.4], dir: [0, 0, 1] },
    { at: [0, 7, -4.4], dir: [0, 0, -1] },
  ];
  const marsShips = Array.from({ length: MARS_POOL }, () => {
    const group = new THREE.Group();
    group.name = 'arriving ship';
    group.visible = false;
    const hull = new THREE.Mesh(shipGeo, shipMat);
    hull.raycast = () => {};
    group.add(hull);
    const puffs = PUFFS.map(({ at, dir }) => {
      // Oversized for the hull: at marker scale a true-size puff is a pixel.
      const puff = createRcsPuff({ length: 19, spread: 3.6, opacity: .95 });
      puff.group.position.fromArray(at);
      puff.group.quaternion.setFromUnitVectors(UP, new THREE.Vector3().fromArray(dir));
      group.add(puff.group);
      return puff;
    });
    const sheath = createSheath();
    group.add(sheath.mesh);
    marsApproachGroup.add(group);
    return { group, puffs, sheath };
  });

  // Scratch.
  const invView = new THREE.Quaternion();
  const eye = new THREE.Vector3();
  const P = new THREE.Vector3(), T = new THREE.Vector3(), rel = new THREE.Vector3(), tmp = new THREE.Vector3();
  const lat = new THREE.Vector3(), belly = new THREE.Vector3(), sunDir = new THREE.Vector3();
  const center = new THREE.Vector3(), leadCenter = new THREE.Vector3();
  const qA = new THREE.Quaternion(), qB = new THREE.Quaternion();
  const yAxis = new THREE.Vector3(), radial = new THREE.Vector3(), upv = new THREE.Vector3();
  const Xc = new THREE.Vector3(), Yc = new THREE.Vector3(), V = new THREE.Vector3(), camLocal = new THREE.Vector3();
  const pt = { x: 0, y: 0, depth: 0, px: 0 };
  const obstacles = [];
  let width = 1, height = 1, tanHalf = Math.tan(degToRad(23.5));

  function project(r, out = pt) {
    tmp.copy(r).applyQuaternion(invView);
    const depth = -tmp.z;
    const px = depth > 0 ? height * .5 / (tanHalf * depth) : 0;
    out.x = width * .5 + tmp.x * px;
    out.y = height * .5 - tmp.y * px;
    out.depth = depth;
    out.px = px;
    return out;
  }

  function hideTicks() {
    for (const tag of tickTags) hideTick(tag);
  }

  function placeTick(tag, x, y, color, bounds) {
    const w = tag.width;
    const options = [[9, 0], [-w - 9, 0], [-w / 2, -17], [-w / 2, 17], [9, -19], [-w - 9, -19], [9, 19], [-w - 9, 19]];
    for (const [dx, dy] of options) {
      const box = { left: x + dx, right: x + dx + w, top: y + dy - 9, bottom: y + dy + 9 };
      if (box.left < 5 || box.right > width - 5 || box.top < 50 || box.bottom > height - 5) continue;
      if (bounds.some((b) => overlaps(box, b)) || obstacles.some((b) => overlaps(box, b))) continue;
      bounds.push(box);
      const key = `${Math.round(box.left)}:${Math.round(box.top)}:${color}`;
      if (key !== tag.key) {
        tag.key = key;
        tag.el.style.transform = `translate(${Math.round(box.left)}px, ${Math.round(box.top)}px)`;
        tag.el.style.color = color;
      }
      if (tag.el.hidden) tag.el.hidden = false;
      return;
    }
    hideTick(tag);
  }

  // The sweep round the Sun bulges away from it, past the Earth-Mars chord,
  // and the scene's fitted view (framing.js) only promises to hold Earth,
  // Mars and the Sun. Flatten the arc just enough that it stays inside that
  // view with a margin; never below MIN_FLAT, so it still reads as an orbit.
  const MIN_FLAT = .3;
  const fitCache = { key: '', flat: 1 };
  const fitEye = new THREE.Vector3(), fitInv = new THREE.Quaternion(), fitP = new THREE.Vector3();
  function fitFlatness(earth, mars) {
    const key = `${earth.x}|${earth.z}|${mars.x}|${mars.z}|${width}|${height}|${tanHalf}`;
    if (key === fitCache.key) return fitCache.flat;
    fitCache.key = key;
    const f = earthMarsFrame(earth, mars, width, height, tanHalf);
    fitInv.copy(f.rotation).invert();
    fitEye.set(0, 0, f.distance).applyQuaternion(f.rotation).add(f.center);
    const mx = Math.max(24, width * .05), top = Math.max(56, height * .08), bottom = Math.max(40, height * .07);
    const inside = (k) => {
      arc.flatten(k);
      for (let i = 1; i < 32; i++) {
        fitP.copy(arc.point(i / 32, fitP)).sub(fitEye).applyQuaternion(fitInv);
        const depth = -fitP.z;
        if (depth <= 0) return false;
        const px = height * .5 / (tanHalf * depth);
        const x = width * .5 + fitP.x * px, y = height * .5 - fitP.y * px;
        if (x < mx || x > width - mx || y < top || y > height - bottom) return false;
      }
      return true;
    };
    let flat = 1;
    if (!inside(1)) {
      let lo = MIN_FLAT, hi = 1;
      if (inside(lo)) {
        for (let i = 0; i < 9; i++) {
          const mid = (lo + hi) / 2;
          if (inside(mid)) lo = mid;
          else hi = mid;
        }
      }
      flat = lo;
    }
    arc.flatten(flat);
    fitCache.flat = flat;
    return flat;
  }

  // ---- heliocentric pass ----
  function updateSolar(items, bodies, time, dt, labelBounds, labels) {
    const { earth, mars } = bodies;
    eye.copy(earth.position).sub(earth.relative);
    arc.set(earth.position, mars.position);
    arc.flatten(fitFlatness(earth.position, mars.position));
    arcRibbon.set((i, out) => arc.point(i / ARC_SEGMENTS, out).sub(eye));

    // Fade out where Earth and Mars draw almost on top of each other (far
    // out): pixel-sized ships there would hide the whole inner system.
    const pe = project(earth.relative, { ...pt }), pm = project(mars.relative, { ...pt });
    const sep = Math.hypot(pe.x - pm.x, pe.y - pm.y);
    const fade = pe.depth > 0 && pm.depth > 0 ? smoothstep(sep, 40, 110) : (pe.depth > 0 || pm.depth > 0 ? 1 : 0);

    const lead = items[0];
    const leadT = lead.state.t;
    const head = transferArcS(leadT);
    const u = arcRibbon.u;
    u.viewportH.value = height;
    u.head.value = head;
    u.fade.value = fade;
    arcRibbon.mesh.visible = fade > .01;

    // Ticks along the arc.
    const current = leadT < 105 ? 0 : leadT < 120 ? 1 : leadT < 225 ? 2 : 3;
    TRANSIT_TICKS.forEach((tick, i) => {
      const m = tickMarks[i];
      arc.point(tick.s, rel).sub(eye);
      m.mesh.position.copy(rel);
      m.u.viewportH.value = height;
      m.u.color.value.set(tick.s <= head ? COLORS.done : COLORS.left);
      m.u.opacity.value = .85 * fade;
      m.mesh.visible = fade > .01;
    });

    const narrow = width < NARROW;
    // Followed up close, the salvo is drawn larger: it is the subject.
    const targetPx = focusShips ? (narrow ? 56 : 92) : narrow ? 28 : 40;
    obstacles.length = 0;
    const dot = (p) => ({ left: p.x - 7, right: p.x + 7, top: p.y - 7, bottom: p.y + 7 });
    if (pe.depth > 0) obstacles.push(dot(pe));
    if (pm.depth > 0) obstacles.push(dot(pm));

    // Parked at Earth or passing a planet, the lead can sit on a label the
    // scene already placed (EARTH, MARS). Shift the whole formation to the
    // first clear slot: on the path, to either side, then along it.
    const parkPush = (s) => 1.15 * (1 - smoothstep(s, 0, .05)) - 1.15 * smoothstep(s, .95, 1);
    let aLat = 0, aT = 0;
    if (Array.isArray(labelBounds) && labelBounds.length && !lead.state.done) {
      const s = transferArcS(leadT);
      arc.point(s, P);
      arc.tangent(s, T);
      rel.copy(P).sub(eye);
      const p = project(rel);
      lat.crossVectors(T, NORTH);
      if (p.depth > 0 && lat.lengthSq() > 1e-12) {
        lat.normalize();
        const len = targetPx / p.px;
        const h = targetPx * .55;
        for (const [cl, ct] of [[0, 0], [1, 0], [-1, 0], [0, 1.2], [0, -1.2], [1.4, 0], [-1.4, 0]]) {
          center.copy(rel).addScaledVector(lat, cl * len).addScaledVector(T, (ct + parkPush(s)) * len);
          const c = project(center);
          const box = { left: c.x - h, right: c.x + h, top: c.y - h, bottom: c.y + h };
          if (!labelBounds.some((b) => overlaps(box, b))) {
            aLat = cl;
            aT = ct;
            break;
          }
        }
      }
    }

    let lit = false;
    for (let i = 0; i < SOLAR_POOL; i++) {
      const ship = solarShips[i];
      const item = items[i];
      if (!item || fade < .05 || item.state.done) {
        ship.group.visible = false;
        ship.rvac.setThrottle(0);
        continue;
      }
      const { t, tcmBurn = 0 } = item.state;
      const s = transferArcS(t);
      arc.point(s, P);
      arc.tangent(s, T);
      rel.copy(P).sub(eye);
      const p = project(rel);
      if (p.depth <= 0) {
        ship.group.visible = false;
        continue;
      }
      const len = targetPx / p.px;                     // world length drawn as targetPx
      const scale = len * (.75 + .25 * fade) / SHIP_H;
      lat.crossVectors(T, NORTH);
      if (lat.lengthSq() < 1e-12) lat.set(1, 0, 0).applyQuaternion(invView.clone().invert());
      lat.normalize();
      const [kLat, kAft] = item.salvoSize > 1 ? echelon(item.salvoIndex, .72, .95) : [0, 0];
      // Parked at Earth or arrived at Mars: stand off the planet's dot.
      center.copy(rel).addScaledVector(lat, (kLat + aLat) * len).addScaledVector(T, (kAft + aT + parkPush(s)) * len);

      // Belly towards ecliptic south and away from the Sun: from the usual
      // view above the ecliptic the flaps spread flat and the sunlit steel
      // shows, with a dark rim of tiles on the night side.
      sunDir.copy(P).negate().normalize();
      belly.copy(sunDir).addScaledVector(T, -sunDir.dot(T));
      if (belly.lengthSq() > 1e-10) belly.normalize();
      belly.multiplyScalar(-.66).addScaledVector(NORTH, -.75);
      shipBasis(T, belly, ship.group.quaternion);
      ship.group.scale.setScalar(scale);
      ship.group.position.copy(center).addScaledVector(T, -SHIP_MID * scale);
      ship.group.visible = true;

      const tmi = smoothstep(t, 105, 107) * (1 - smoothstep(t, 118, 120));
      ship.rvac.setThrottle(Math.max(tmi, tcmBurn));
      ship.rvac.update(dt, time);

      if (!lit) {
        lit = true;
        solarSun.target.position.copy(center);
        solarSun.position.copy(center).addScaledVector(sunDir, 1e6);
      }
      const c = project(center);
      if (c.depth > 0) {
        const h = targetPx * .6;
        obstacles.push({ left: c.x - h, right: c.x + h, top: c.y - h, bottom: c.y + h });
        hits.push({ id: String(item.transit.ship_id), x: c.x, y: c.y, item, key: salvoKey(item), half: h });
      }
    }
    tickState = { fade, current };
  }

  function placeTicks(labelBounds, labels) {
    const { fade, current } = tickState ?? { fade: 0, current: 0 };
    tickState = null;
    if (!labels || fade < .5) {
      hideTicks();
      return;
    }
    const bounds = Array.isArray(labelBounds) ? labelBounds : [];
    for (const i of TICK_ORDER) {
      const tag = tickTags[i];
      arc.point(TRANSIT_TICKS[i].s, rel).sub(eye);
      const p = project(rel);
      if (p.depth <= 0 || p.x < 9 || p.x > width - 9 || p.y < 50 || p.y > height - 13) {
        hideTick(tag);
        continue;
      }
      placeTick(tag, p.x, p.y, i === current ? 'var(--ink)' : 'var(--dim)', bounds);
    }
  }

  // ---- Mars arrival pass ----
  // The arrival arc is drawn for the camera: it starts off the disc, along
  // the screen's long side and preferably from the sunlit side, then sweeps
  // in and bends down onto the site. Each site keeps its own start, eased
  // towards the current ideal so a drag does not jerk it about.
  const frames = new Map();
  let wasApproach = false;

  function approachFrame(site, mars, camera, dt, snap) {
    const R = mars.spec.radius;
    const { lat: la, lon } = SITES[site];
    let fr = frames.get(site);
    if (!fr) {
      fr = { site, local: surfaceNormal(la, lon), N: new THREE.Vector3(), D0: new THREE.Vector3(), target: new THREE.Vector3(), axis: new THREE.Vector3(), rStart: APPROACH_R * R, sign: 0, theta: 1, fEI: .88, p: 1.5, hStart: 1 };
      frames.set(site, fr);
      snap = true;
    }
    fr.N.copy(fr.local).applyQuaternion(mars.group.quaternion).normalize();
    camLocal.copy(mars.relative).negate();
    const d = camLocal.length();
    V.copy(camLocal).divideScalar(d || 1);
    Xc.set(1, 0, 0).applyQuaternion(camera.quaternion);
    Yc.set(0, 1, 0).applyQuaternion(camera.quaternion);

    tmp.copy(fr.N).addScaledVector(V, -fr.N.dot(V));
    const phiSite = tmp.lengthSq() > 1e-4 ? Math.atan2(tmp.dot(Yc), tmp.dot(Xc)) : Math.PI / 2;
    tmp.copy(mars.sun).addScaledVector(V, -mars.sun.dot(V));
    const sunLen = tmp.length();
    const phiSun = Math.atan2(tmp.dot(Yc), tmp.dot(Xc));
    const landscape = width >= height;
    const A = degToRad(115);
    const score = (phi) => (landscape ? Math.abs(Math.cos(phi)) : Math.abs(Math.sin(phi)))
      + (sunLen > .05 ? .35 * Math.cos(phi - phiSun) : 0);
    if (!fr.sign || snap) fr.sign = score(phiSite + A) >= score(phiSite - A) ? 1 : -1;
    const phi = phiSite + fr.sign * A;
    const b = degToRad(12);
    fr.target.copy(Xc).multiplyScalar(Math.cos(phi)).addScaledVector(Yc, Math.sin(phi))
      .multiplyScalar(Math.cos(b)).addScaledVector(V, Math.sin(b)).normalize();
    if (snap) fr.D0.copy(fr.target);
    else fr.D0.lerp(fr.target, 1 - Math.exp(-2.2 * dt)).normalize();

    fr.axis.crossVectors(fr.D0, fr.N);
    const sin = fr.axis.length();
    fr.theta = Math.atan2(sin, fr.D0.dot(fr.N));
    if (sin < 1e-6) fr.axis.copy(V).cross(fr.D0).normalize();
    else fr.axis.divideScalar(sin);
    // Entry interface to touchdown spans about 10 deg of Mars.
    const downrange = Math.min(degToRad(10), .3 * fr.theta);
    fr.fEI = fr.theta > 1e-4 ? 1 - downrange / fr.theta : .88;

    // Largest start radius whose start and mid-arc sweep stay inside the view.
    const ex = (landscape ? .86 : .76) * tanHalf * (width / Math.max(1, height));
    const ey = .86 * tanHalf;
    const fChecks = [0, .25, .5];
    let rFit = APPROACH_R_MIN * R;
    for (let r = APPROACH_R * R; r >= APPROACH_R_MIN * R; r -= .05 * R) {
      const hS = Math.max(r - R, .08 * R);
      const pTest = Math.log((EI_R - 1) * R / hS) / Math.log(Math.max(1e-4, 1 - fr.fEI));
      let ok = true;
      for (const f of fChecks) {
        const rad = R + hS * Math.pow(Math.max(0, 1 - f), pTest);
        tmp.copy(fr.D0).applyAxisAngle(fr.axis, fr.theta * f).multiplyScalar(rad).add(mars.relative).applyQuaternion(invView);
        const depth = -tmp.z;
        if (depth <= 0 || Math.abs(tmp.x) / depth > ex || Math.abs(tmp.y) / depth > ey) {
          ok = false;
          break;
        }
      }
      if (ok) {
        rFit = r;
        break;
      }
    }
    fr.rStart = snap ? rFit : lerp(fr.rStart, rFit, 1 - Math.exp(-2.2 * dt));
    fr.hStart = Math.max(fr.rStart - R, .08 * R);
    // Altitude (1 - f)^p: EI_R at f = fEI, the ground at f = 1.
    fr.p = Math.log((EI_R - 1) * R / fr.hStart) / Math.log(Math.max(1e-4, 1 - fr.fEI));
    fr.R = R;
    return fr;
  }

  function pathPoint(fr, u, out) {
    u = clamp(u, 0, 1);
    const f = u < EI_U ? fr.fEI * Math.pow(u / EI_U, 1.15) : fr.fEI + (1 - fr.fEI) * ((u - EI_U) / (1 - EI_U));
    const h = fr.hStart * Math.pow(Math.max(0, 1 - f), fr.p);
    return out.copy(fr.D0).applyAxisAngle(fr.axis, fr.theta * f).multiplyScalar(fr.R + h);
  }

  function pathTangent(fr, u, out) {
    const h = .004;
    const u0 = clamp(u - h, 0, 1 - 2 * h);
    return out.subVectors(pathPoint(fr, u0 + 2 * h, _pa), pathPoint(fr, u0, _pb)).normalize();
  }
  const _pa = new THREE.Vector3(), _pb = new THREE.Vector3();

  function hideApproach() {
    marsApproachGroup.visible = false;
    for (const s of marsShips) {
      s.group.visible = false;
      for (const p of s.puffs) p.setIntensity(0);
      s.sheath.set(0, 0);
    }
    wasApproach = false;
  }

  function updateApproach(items, mars, camera, time, dt) {
    const arriving = items.filter((it) => it.state.t >= 195 && it.state.t < 298 && !it.state.done);
    if (!arriving.length) {
      hideApproach();
      return false;
    }
    const snap = !wasApproach;
    wasApproach = true;
    marsApproachGroup.visible = true;
    marsApproachGroup.position.copy(mars.relative);
    const R = mars.spec.radius;
    const lead = arriving[0];
    const leadSite = siteOf(lead.transit);
    const fr = approachFrame(leadSite, mars, camera, dt, snap);
    const fade = smoothstep(lead.state.t, 195, 203);
    const head = approachU(lead.state.t);

    approachRibbon.set((i, out) => pathPoint(fr, i / APPROACH_SEGMENTS, out));
    approachRibbon.u.viewportH.value = height;
    approachRibbon.u.head.value = head;
    approachRibbon.u.fade.value = fade;

    // Entry interface: the limb of a sphere of EI_R, as seen from the eye.
    camLocal.copy(mars.relative).negate();
    const d = camLocal.length();
    const rEI = EI_R * R;
    eiRing.mesh.visible = d > rEI * 1.001;
    if (eiRing.mesh.visible) {
      V.copy(camLocal).divideScalar(d);
      const rho = rEI * Math.sqrt(Math.max(0, 1 - (rEI / d) ** 2));
      const off = rEI * rEI / d;
      Xc.set(1, 0, 0).applyQuaternion(camera.quaternion);
      Xc.addScaledVector(V, -Xc.dot(V)).normalize();
      Yc.crossVectors(V, Xc);
      eiRing.set((i, out) => {
        const a = i / RING_SEGMENTS * Math.PI * 2;
        return out.copy(V).multiplyScalar(off).addScaledVector(Xc, rho * Math.cos(a)).addScaledVector(Yc, rho * Math.sin(a));
      });
      eiRing.u.viewportH.value = height;
      eiRing.u.fade.value = fade;
    }

    // Entry interface mark and the landing site.
    pathPoint(fr, EI_U, P);
    eiMark.mesh.position.copy(P);
    eiMark.u.viewportH.value = height;
    {
      // Hidden only when the globe stands between it and the eye.
      tmp.subVectors(P, camLocal);
      const k = clamp(-camLocal.dot(tmp) / Math.max(1e-9, tmp.lengthSq()), 0, 1);
      const miss = tmp.multiplyScalar(k).add(camLocal).length();
      const vis = smoothstep(miss, R * .995, R * 1.01);
      eiMark.u.opacity.value = .75 * fade * vis;
      eiMark.mesh.visible = fade * vis > .01;
    }
    siteMark.mesh.position.copy(fr.N).multiplyScalar(R);
    tmp.copy(camLocal).sub(siteMark.mesh.position).normalize();
    const facing = smoothstep(fr.N.dot(tmp), -.02, .12);
    const pulse = .5 + .5 * Math.sin(time * 3.1);
    siteMark.u.viewportH.value = height;
    siteMark.u.sizePx.value = 12 + 6 * pulse;
    siteMark.u.opacity.value = (.65 + .3 * (1 - pulse)) * fade * facing;
    siteMark.mesh.visible = fade * facing > .01;

    // Ships.
    const narrow = width < NARROW;
    const basePx = narrow ? 34 : 48;
    let placed = 0;
    for (let i = 0; i < MARS_POOL; i++) {
      const ship = marsShips[i];
      const item = arriving[i];
      if (!item) {
        ship.group.visible = false;
        for (const p of ship.puffs) p.setIntensity(0);
        ship.sheath.set(0, time);
        continue;
      }
      const { t } = item.state;
      const site = siteOf(item.transit);
      const f = site === leadSite ? fr : approachFrame(site, mars, camera, dt, snap);
      const u = approachU(t);
      pathPoint(f, u, P);
      pathTangent(f, u, T);
      rel.copy(P).add(mars.relative);
      const p = project(rel);
      if (p.depth <= 0) {
        ship.group.visible = false;
        continue;
      }
      // Smaller near the ground, so the marker does not swallow the site.
      const px = basePx * lerp(1, .62, smoothstep(u, EI_U, 1));
      const len = px / p.px;
      const scale = len * (.7 + .3 * fade) / SHIP_H;
      radial.copy(P).normalize();
      upv.copy(radial).addScaledVector(T, -radial.dot(T));
      if (upv.lengthSq() < 1e-10) upv.copy(V);
      upv.normalize();
      lat.crossVectors(T, radial);
      if (lat.lengthSq() < 1e-10) lat.copy(Xc);
      lat.normalize();

      center.copy(P);
      if (item.salvoSize > 1 && item.salvoIndex > 0) {
        const [kLat] = echelon(item.salvoIndex, narrow ? .45 : .85, 0);
        center.addScaledVector(lat, kLat * len);
      }
      if (placed > 0) {
        // Keep followers a clear hull length behind the leader.
        const gap = center.distanceTo(leadCenter);
        if (gap < 1.25 * len) center.addScaledVector(T, -(1.25 * len - gap));
      }
      // A drawn hull hundreds of km long would sink into the globe near the
      // end: lift it just clear of the ground.
      const alt = center.length() - R;
      const lift = Math.max(0, .56 * len - alt);
      if (lift > 0) center.addScaledVector(radial, lift);
      if (placed === 0) leadCenter.copy(center);

      // Cruise: nose along the path, belly to Mars. Entry: belly into the
      // flow, nose raised ENTRY_AOA off the velocity.
      belly.copy(upv).negate();
      shipBasis(T, belly, qA);
      yAxis.copy(T).multiplyScalar(Math.cos(ENTRY_AOA)).addScaledVector(upv, Math.sin(ENTRY_AOA));
      belly.copy(T).multiplyScalar(Math.sin(ENTRY_AOA)).addScaledVector(upv, -Math.cos(ENTRY_AOA));
      shipBasis(yAxis, belly, qB);
      ship.group.quaternion.copy(qA).slerp(qB, smoothstep(t, 226, 238));
      ship.group.scale.setScalar(scale);
      yAxis.set(0, 1, 0).applyQuaternion(ship.group.quaternion);
      ship.group.position.copy(center).addScaledVector(yAxis, -SHIP_MID * scale);
      ship.group.visible = true;

      // Cold-gas alignment puffs while turning to the entry attitude.
      const rcs = smoothstep(t, 225.5, 227) * (1 - smoothstep(t, 238.5, 240));
      ship.puffs.forEach((puff, k) => {
        const wave = .5 + .5 * Math.sin(time * 3.8 + k * 1.57 + i * .9);
        puff.setIntensity(rcs * (.28 + .72 * wave));
        puff.update(dt, time);
      });
      // The glow builds from entry interface and dies in the belly flop.
      ship.sheath.set(.9 * smoothstep(t, 238, 243) * (1 - smoothstep(t, 264, 276)), time);

      const c = project(tmp.copy(center).add(mars.relative), { ...pt });
      if (c.depth > 0) hits.push({ id: String(item.transit.ship_id), x: c.x, y: c.y, item, key: salvoKey(item), half: px * .6 });

      if (placed === 0) {
        marsSun.target.position.copy(center);
        marsSun.position.copy(center).addScaledVector(mars.sun, R);
        marsBounce.target.position.copy(center);
        marsBounce.position.set(0, 0, 0);
      }
      placed++;
    }
    return true;
  }

  function hide() {
    solarGroup.visible = false;
    for (const s of solarShips) s.rvac.setThrottle(0);
    hideTicks();
    hideApproach();
    hits.length = 0;
    for (const tag of shipTags) hideShipTag(tag);
  }

  // One label per salvo, beside its first drawn ship, where nothing else is.
  function placeShipTag(tag, hit, bounds) {
    const label = shipLabel(hit.item);
    if (label !== tag.label) {
      tag.label = label;
      tag.text.textContent = label;
      tag.width = Math.max(40, Math.ceil(label.length * 7.5 + 10));
    }
    const w = tag.width, { x, y } = hit;
    const gap = Math.max(14, (hit.half ?? 20) + 4);
    const sides = x > width * .63 ? [-w - gap, gap] : [gap, -w - gap];
    const options = [
      [sides[0], 0], [sides[1], 0], [-w / 2, -gap - 6], [-w / 2, gap + 6],
      [sides[0], -30], [sides[1], -30], [sides[0], 30], [sides[1], 30],
    ];
    for (const [dx, dy] of options) {
      const box = { left: x + dx, right: x + dx + w, top: y + dy - 11, bottom: y + dy + 11 };
      if (box.left < 5 || box.right > width - 5 || box.top < 50 || box.bottom > height - 5) continue;
      if (bounds.some((b) => overlaps(box, b)) || obstacles.some((b) => overlaps(box, b))) continue;
      bounds.push(box);
      tag.button.dataset.ship = hit.id;
      const key = `${Math.round(x + dx)}:${Math.round(y + dy)}:${w}`;
      if (key !== tag.key) {
        tag.key = key;
        tag.button.style.width = `${w}px`;
        tag.button.style.transform = `translate(${Math.round(x + dx)}px, ${Math.round(y + dy - 20)}px)`;
      }
      if (tag.button.hidden) tag.button.hidden = false;
      return true;
    }
    return false;
  }

  function placeShipTags(labelBounds, show) {
    const bounds = Array.isArray(labelBounds) ? labelBounds : [];
    const seen = new Set();
    let n = 0;
    if (show) {
      for (const hit of hits) {
        if (n >= SHIP_TAGS) break;
        if (seen.has(hit.key) || hit.x < 9 || hit.x > width - 9 || hit.y < 50 || hit.y > height - 13) continue;
        seen.add(hit.key);
        if (placeShipTag(shipTags[n], hit, bounds)) n++;
      }
    }
    for (let i = n; i < SHIP_TAGS; i++) hideShipTag(shipTags[i]);
  }

  /** The drawn ship nearest (x, y) within radius (or hit.half) px: { id, item, x, y } or null. */
  function hitShip(x, y, radius = HIT_PX) {
    let best = null, bestD = Infinity;
    for (const hit of hits) {
      const d = Math.hypot(hit.x - x, hit.y - y);
      const reach = Math.max(radius, hit.half || 0);
      if (d < reach && d < bestD) { bestD = d; best = hit; }
    }
    return best && { id: best.id, item: best.item, x: best.x, y: best.y, distance: bestD };
  }

  /**
   * Heliocentric point (metres) on the drawn transfer arc where `item` is
   * now: what the ship-follow camera centres on. Same arc as the last frame.
   */
  function helioPoint(item, bodies, out = new THREE.Vector3(), tangent = null) {
    if (!item?.state || !bodies?.earth || !bodies?.mars) return null;
    arc.set(bodies.earth.position, bodies.mars.position);
    arc.flatten(fitCache.flat);
    const s = transferArcS(item.state.t);
    if (tangent) arc.tangent(s, tangent);
    return arc.point(s, out);
  }

  function update(params = {}) {
    const { items = [], bodies, camera, routeBody = null, labelBounds = null, labels = true } = params;
    const time = Number.isFinite(params.time) ? params.time : performance.now() / 1000;
    const dt = Number.isFinite(params.dt) ? Math.max(0, params.dt) : 1 / 60;
    focusShips = !!params.focusShips;
    width = Math.max(1, params.width ?? globalThis.innerWidth ?? 1);
    height = Math.max(1, params.height ?? globalThis.innerHeight ?? 1);
    if (!bodies?.earth || !bodies?.mars || !camera || !items.length) {
      hide();
      return { solar: false, approach: false, extent: 0 };
    }
    hits.length = 0;
    obstacles.length = 0;
    tanHalf = Math.tan(degToRad((camera.fov || 47) / 2));
    invView.copy(camera.quaternion).invert();
    const routeId = bodyId(routeBody);
    const nearGiven = Object.hasOwn(params, 'nearBody');
    const nearId = bodyId(params.nearBody);

    const solar = routeId == null && !(nearGiven && nearId);
    solarGroup.visible = solar;
    if (solar) updateSolar(items, bodies, time, dt, labelBounds, labels);
    else {
      for (const s of solarShips) s.rvac.setThrottle(0);
      hideTicks();
    }

    const marsOk = routeId === 'mars' && (!nearGiven || nearId === 'mars');
    const approach = marsOk ? updateApproach(items, bodies.mars, camera, time, dt) : (hideApproach(), false);
    // Ships drawn by another layer (the refuelling globe) join the clickable set.
    if (Array.isArray(params.extraHits)) for (const hit of params.extraHits) hits.push({ ...hit, key: hit.key ?? salvoKey(hit.item) });
    placeShipTags(labelBounds, labels && params.shipLabels !== false);
    if (solar) placeTicks(labelBounds, labels);
    return { solar, approach, extent: approach ? approachExtent(bodies.mars.spec.radius) : 0, hits: hits.length };
  }

  function approachExtent(marsRadius) {
    return APPROACH_R * 1.06 * marsRadius;
  }

  function dispose() {
    hide();
    arcRibbon.dispose();
    approachRibbon.dispose();
    eiRing.dispose();
    for (const m of [...tickMarks, eiMark, siteMark]) m.dispose();
    for (const tag of tickTags) tag.el.remove();
    for (const tag of shipTags) tag.button.remove();
    for (const s of solarShips) s.rvac.dispose();
    for (const s of marsShips) {
      for (const p of s.puffs) p.dispose();
      s.sheath.dispose();
    }
    shipGeo.dispose();
    shipMat.dispose();
    solarGroup.removeFromParent();
    marsApproachGroup.removeFromParent();
  }

  /** This frame's drawn ships in screen px, for tools: [{ id, x, y }]. */
  const shipHits = () => hits.map(({ id, x, y }) => ({ id, x, y }));

  return { solarGroup, marsApproachGroup, update, buildHudOverlay, approachExtent, hide, dispose, hitShip, helioPoint, shipHits };
}

// ---- HUD ----------------------------------------------------------------------

function subLine(state, site) {
  const tPlus = `T+${clock(state.elapsedS)}`;
  const eta = `ETA ${clock(state.remainingS)}`;
  if (state.done) return `LANDED · ${siteName(site)}`;
  switch (state.subphase) {
    case 'ignition': case 'hotstage': case 'catch':
      return `${state.subLabel} · ${tPlus} · ${eta}`;
    case 'cadence': case 'docking': case 'align':
      return `REFUELING · ${tPlus} · ${eta}`;
    case 'tmi':
      return `TMI BURN · ${tPlus} · ${eta}`;
    case 'cruise':
      return state.tcmBurn > .05 ? `TCM BURN · ${tPlus} · ${eta}` : `TRANSIT TO ${siteName(site)} · ${eta}`;
    case 'approach':
      return `MARS APPROACH · ${eta}`;
    default:
      return `${state.subLabel} · ${eta}`;
  }
}

function queryString(q) {
  if (!q) return '';
  if (typeof q === 'string') return q && !q.startsWith('?') ? `?${q}` : q;
  const s = new URLSearchParams(q).toString();
  return s ? `?${s}` : '';
}

/**
 * HUD for active flights, or null when nothing is flying (the scene then
 * keeps its own HUD). Returns { sub, stats, actions, key }: `key` changes
 * only when stats or actions change, so per frame a caller can hud.sub(sub)
 * and call hud.set() only on a new key.
 */
export function buildHudOverlay({ primary, items = [], routeBody = null, routeQuery = '', heroMode = false, canHeroMode = false, onToggleHero, onNav, follow = null } = {}) {
  if (!primary?.state) return null;
  const { state, transit } = primary;
  const site = siteOf(transit);
  const name = siteName(site);
  const q = queryString(routeQuery);
  const go = (hash) => () => onNav?.(hash + q);
  const where = bodyId(routeBody);
  const phase = state.phase;
  const sub = state.subphase;
  const isTmi = sub === 'tmi';

  let actions = [];
  if (where == null) {
    if (phase === 'launch') actions = [{ label: 'STARBASE', primary: true, onClick: go('#/starbase') }];
    else if (phase === 'refuel' || isTmi) actions = [{ label: 'EARTH ORBIT', primary: true, onClick: go('#/space/earth') }];
    else if (sub === 'cruise') actions = [{ label: 'MARS', primary: true, onClick: go('#/space/mars') }, { label: 'EARTH ORBIT', onClick: go('#/space/earth') }];
    else actions = [{ label: 'MARS', primary: true, onClick: go('#/space/mars') }];
  } else if (where === 'earth') {
    const other = phase === 'launch'
      ? { label: 'STARBASE', onClick: go('#/starbase') }
      : { label: 'TRANSIT MAP', onClick: go('#/space') };
    actions = canHeroMode
      ? [{ label: heroMode ? 'EARTH GLOBE' : (isTmi ? 'WATCH TMI' : 'WATCH REFUEL'), primary: true, onClick: () => onToggleHero?.() }, other]
      : [other];
  } else if (where === 'mars') {
    actions = [
      { label: name, primary: true, onClick: go(`#/mars/${site}`) },
      { label: 'TRANSIT MAP', onClick: go('#/space') },
    ];
  } else {
    actions = [{ label: 'TRANSIT MAP', onClick: go('#/space') }];
  }

  // follow = { active, available, onFollow, onStop }: the ride from pad to ground.
  if (follow?.active) actions = [{ label: 'STOP FOLLOW', onClick: () => follow.onStop?.() }, ...actions];
  else if (follow?.available) {
    actions = [{ label: 'FOLLOW SHIP', primary: true, onClick: () => follow.onFollow?.() }, ...actions.map((a) => ({ ...a, primary: false }))];
  }

  const stats = [
    ['PHASE', state.subLabel],
    ['TARGET', name],
    ['SHIPS', String(items.length || 1)],
  ];
  const key = [where ?? 'sol', sub, site, stats[2][1], heroMode ? 1 : 0, canHeroMode ? 1 : 0, q, actions.map((a) => a.label).join(',')].join('|');
  return { sub: subLine(state, site), stats, actions, key };
}
