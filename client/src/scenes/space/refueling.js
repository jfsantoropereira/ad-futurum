// LEO tanker cadence and orbital refuelling for #/space/earth.
//
// Two layers:
//  - globeGroup (nearScene, Earth-centred, metres, world axes; the caller or
//    update() puts it at bodies.earth.relative): the phasing orbit, the
//    tanker ascent arcs from Starbase, the Mars ship on the ring and its TMI
//    departure hyperbola. Ships here are drawn at a fixed size in pixels.
//  - heroGroup (heroScene, 1:1 metres): the docked pair, RCS, boil-off and
//    the TMI burn, in a local-vertical / local-horizontal frame at the camera
//    eye (+X prograde, +Y zenith, +Z = X x Y).
// computeHeroBackdrop() gives matching cameras for both, so Earth's limb, the
// stars and the ascent arcs line up behind the hero ships.
//
// Mission seconds follow missionProfile.js: cadence 45..65, docking 65..95,
// align 95..105, TMI 105..120.
import * as THREE from 'three';
import { EARTH, SITES } from '../../../../shared/constants.js';
import { STARSHIP_V3, buildShipV3Geometry, createShipV3Rig } from '../../gfx/starshipV3.js';
import { toon, PALETTE } from '../../gfx/toon.js';
import { surfaceNormal } from './ephemeris.js';
import { createRvacCluster, createRcsPuff, createCryoVent, createVacuumPlume } from './plumes.js';

const { clamp, lerp, smoothstep, degToRad } = THREE.MathUtils;
const D2R = Math.PI / 180;
const R_EARTH = EARTH.radius_m;
export const RING_R = 1.075 * R_EARTH;          // ~478 km phasing orbit
export const HERO_EYE_R = 1.18 * R_EARTH;
const INCLINATION = 28.5 * D2R;
const SHIP_H = STARSHIP_V3.SHIP_H;
const DOCKED_Z = -9.65;                          // tanker origin when mated (hull gap 0.65 m)
const ease = (x) => smoothstep(x, 0, 1);
const win = (t, a, b, c, d) => smoothstep(t, a, b) * (1 - smoothstep(t, c, d));
const UP = new THREE.Vector3(0, 1, 0);

// ---- orbit geometry in Earth's body frame ---------------------------------
// The phasing plane contains Starbase, so the ascent arcs leave the pad and
// merge into the ring. With i = 28.5 deg > Starbase's 26 deg latitude the
// launch azimuth is asin(cos i / cos lat) ~ 78 deg (east-north-east), and the
// ascending node falls ~64 deg west of Starbase's meridian.
const SB = SITES.starbase;
const P0 = surfaceNormal(SB.lat, SB.lon).normalize();
const EAST = new THREE.Vector3().crossVectors(UP, P0).normalize();
const NORTH_LOC = UP.clone().addScaledVector(P0, -P0.dot(UP)).normalize();
const AZ = Math.asin(clamp(Math.cos(INCLINATION) / Math.cos(SB.lat * D2R), -1, 1));
const D0 = NORTH_LOC.clone().multiplyScalar(Math.cos(AZ)).addScaledVector(EAST, Math.sin(AZ)).normalize();

function planeBasis(azOffset = 0) {
  const d = D0.clone().applyAxisAngle(P0, azOffset);
  return { p: P0.clone(), d };
}
const RING = planeBasis(0);
function dirAt(b, th, out = new THREE.Vector3()) {
  return out.copy(b.p).multiplyScalar(Math.cos(th)).addScaledVector(b.d, Math.sin(th));
}
function tangentAt(b, th, out = new THREE.Vector3()) {
  return out.copy(b.p).multiplyScalar(-Math.sin(th)).addScaledVector(b.d, Math.cos(th));
}

// Mars ship's place on the ring (time-lapse rate) and the eye for the hero view.
const MARS_TH0 = 38 * D2R, MARS_RATE = .35 * D2R;
const marsTheta = (t) => MARS_TH0 + MARS_RATE * (Math.max(45, Math.min(t, 105)) - 45);
const EYE_TH = 14 * D2R;    // a little downrange of Starbase

// Tanker launches (mission seconds). Peak cadence 45..65, thinner after.
const ASCENT_S = 11, COAST_S = 13, COAST_RATE = 1.1 * D2R;
const LAUNCHES = [
  { t: 45.0, end: 21, az: -1.6, alt: 2.2 }, { t: 48.6, end: 24, az: 1.2, alt: 2.5 },
  { t: 52.2, end: 19, az: -.6, alt: 2.0 }, { t: 55.8, end: 26, az: 1.8, alt: 2.7 },
  { t: 59.4, end: 22, az: -1.9, alt: 2.3 }, { t: 63.0, end: 25, az: .7, alt: 2.4 },
  { t: 70.0, end: 20, az: -1.1, alt: 2.1 }, { t: 78.0, end: 23, az: 1.5, alt: 2.6 },
  { t: 85.5, end: 21, az: -.4, alt: 2.2 },
];

// ---- screen-width ribbons --------------------------------------------------
const ribbonVertex = /* glsl */`
  attribute vec3 aNext;
  attribute float aSide, aAlong;
  uniform float viewportH, widthPx, head, tail;
  varying float vAlong;
  void main() {
    vAlong = aAlong;
    vec4 c = modelViewMatrix * vec4(position, 1.);
    vec4 n = modelViewMatrix * vec4(aNext, 1.);
    vec3 tng = n.xyz - c.xyz;
    tng = dot(tng, tng) > 0. ? normalize(tng) : vec3(1., 0., 0.);
    vec3 side = cross(tng, normalize(c.xyz));
    side = dot(side, side) > 1e-8 ? normalize(side) : vec3(0., 1., 0.);
    float behind = head - aAlong;
    float k = behind < 0. ? .0 : 1. - clamp(behind / tail, 0., 1.);
    float px = 2. * -c.z / (viewportH * projectionMatrix[1][1]);
    float w = widthPx * (.3 + .7 * k) * (behind < 0. ? .55 : 1.);
    c.xyz += side * aSide * w * px * .5;
    gl_Position = projectionMatrix * c;
  }
`;
const ribbonFragment = /* glsl */`
  uniform vec3 hot, cool;
  uniform float head, tail, ahead, fade, tailAlpha;
  varying float vAlong;
  void main() {
    float behind = head - vAlong;
    float a;
    vec3 col;
    if (behind < 0.) {
      // Predicted path ahead: a faint, even line.
      a = ahead * (1. - smoothstep(.0, .5, -behind) * .6);
      col = cool;
    } else {
      float k = 1. - clamp(behind / tail, 0., 1.);
      col = mix(cool, hot, pow(k, 1.4));
      a = mix(tailAlpha, 1., k) * (k > 0. ? 1. : smoothstep(tail * 2.4, tail, behind));
    }
    a *= fade * smoothstep(0., .015, vAlong);
    if (a <= .003) discard;
    gl_FragColor = vec4(col, a);
    #include <colorspace_fragment>
  }
`;

function ribbon(points, opts = {}) {
  const n = points.length;
  const pos = new Float32Array(n * 6), next = new Float32Array(n * 6), side = new Float32Array(n * 2), along = new Float32Array(n * 2);
  const tmp = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const q = i < n - 1 ? points[i + 1] : tmp.copy(p).multiplyScalar(2).sub(points[i - 1]);
    for (let s = 0; s < 2; s++) {
      const k = i * 2 + s;
      pos.set([p.x, p.y, p.z], k * 3);
      next.set([q.x, q.y, q.z], k * 3);
      side[k] = s ? 1 : -1;
      along[k] = i / (n - 1);
    }
  }
  const index = [];
  for (let i = 0; i < n - 1; i++) {
    const a = i * 2;
    index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aNext', new THREE.BufferAttribute(next, 3));
  g.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
  g.setAttribute('aAlong', new THREE.BufferAttribute(along, 1));
  g.setIndex(index);
  const material = new THREE.ShaderMaterial({
    uniforms: {
      viewportH: { value: 800 }, widthPx: { value: opts.width ?? 2.6 },
      head: { value: 0 }, tail: { value: opts.tail ?? .35 }, ahead: { value: opts.ahead ?? 0 },
      fade: { value: 0 }, tailAlpha: { value: opts.tailAlpha ?? .1 },
      hot: { value: new THREE.Color(opts.hot ?? '#ff9955') }, cool: { value: new THREE.Color(opts.cool ?? '#bfe3ff') },
    },
    vertexShader: ribbonVertex, fragmentShader: ribbonFragment,
    transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide,
    blending: opts.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const mesh = new THREE.Mesh(g, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = opts.order ?? 3;
  mesh.raycast = () => {};
  mesh.visible = false;
  return { mesh, u: material.uniforms };
}

/** Quaternion putting a ship's +Y along `fwd` and its +Z towards `belly`. */
function shipBasis(fwd, belly, out = new THREE.Quaternion()) {
  const y = fwd.clone().normalize();
  const z = belly.clone().addScaledVector(y, -belly.dot(y)).normalize();
  const x = new THREE.Vector3().crossVectors(y, z);
  return out.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

// ---- hero choreography constants ------------------------------------------
// Camera poses in the hero LVLH frame. dir is unit, from target to eye;
// elevation (dir.y) sets where Earth's limb lands: it dips 32 deg below the
// horizon from 1.18 R, so ~20 deg of look-down puts it in the lower third.
const POSES = {
  dock: {
    // Ship upright (nose to zenith), turned so the eye sits off its starboard
    // side and a touch leeward: both hulls, the 0.65 m gap and the coupling read.
    shipView: new THREE.Vector3(.97, 0, -.24).normalize(),   // eye direction in the ship's horizontal plane
    yawWorld: 0,                                             // eye azimuth in LVLH: 0 = from prograde, looking uprange to Starbase
    elevation: 19 * D2R, distance: 108, roll: 9 * D2R,
    target: new THREE.Vector3(0, 26.5, -4.8),
  },
  tmi: {
    elevation: 21 * D2R, distance: 118, roll: 10 * D2R,
    target: new THREE.Vector3(0, 2, 0),
  },
};

function dockAttitude() {
  // Rotate about Y so the ship's shipView direction faces the eye azimuth.
  const p = POSES.dock;
  const eyeH = new THREE.Vector3(Math.cos(p.yawWorld), 0, Math.sin(p.yawWorld));
  const a = Math.atan2(p.shipView.x, p.shipView.z) - Math.atan2(eyeH.x, eyeH.z);
  return new THREE.Quaternion().setFromAxisAngle(UP, -a);
}

function tmiAttitude() {
  // Nose prograde and pitched 8 deg up, belly to nadir, rolled a little so
  // the eye on the aft quarter sees the leeward steel and the tiles' edge.
  const fwd = new THREE.Vector3(Math.cos(8 * D2R), Math.sin(8 * D2R), 0);
  const belly = new THREE.Vector3(0, -1, .55).normalize();
  return shipBasis(fwd, belly);
}
// Eye direction (from target) for the TMI aft-quarter view, in LVLH.
function tmiEyeDir(elevation) {
  const az = 142 * D2R;    // 0 = ahead of the ship; 142 = behind and to the +Z side
  return new THREE.Vector3(Math.cos(az) * Math.cos(elevation), Math.sin(elevation), Math.sin(az) * Math.cos(elevation));
}

/**
 * createRefuelingSystem() -> { globeGroup, heroGroup, update(params),
 *   computeHeroBackdrop(earthBody, evalState, userOrbit), dispose() }
 *
 * update(params): {
 *   t,            mission seconds (missionStateAt().t), required
 *   time, dt,     wall-clock seconds for shader motion (default performance.now)
 *   earthBody,    bodies.earth from space/index.js ({ group, sun, relative })
 *   camera,       the camera the near pass renders with (for pixel-sized ships)
 *   viewportHeight  CSS px of the canvas height (default 800)
 *   salvoCount,   1..3 Mars ships in this salvo (default 1)
 *   heroActive,   true while the hero pass is drawn: hides the globe's own
 *                 Mars ship marker, which the hero ships stand in for
 *   setGlobePosition  default true: copies earthBody.relative to globeGroup.position
 * }
 */
export function createRefuelingSystem() {
  const globeGroup = new THREE.Group();
  globeGroup.name = 'refuelling globe';
  const heroGroup = new THREE.Group();
  heroGroup.name = 'refuelling hero';

  // ===== globe pass ==========================================================
  const earthFrame = new THREE.Group();     // follows Earth's rotation
  globeGroup.add(earthFrame);
  const gSun = new THREE.DirectionalLight('#fff3e0', 2.4);
  const gAmb = new THREE.AmbientLight('#5a6f94', .75);
  globeGroup.add(gSun, gSun.target, gAmb);

  // Phasing ring.
  const ringPts = [];
  for (let i = 0; i < 256; i++) ringPts.push(dirAt(RING, i / 256 * Math.PI * 2).multiplyScalar(RING_R));
  const ringMat = new THREE.LineBasicMaterial({ color: '#8ed1ee', transparent: true, opacity: .48, depthWrite: false, toneMapped: false });
  const ring = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(ringPts), ringMat);
  ring.renderOrder = 2;
  ring.frustumCulled = false;
  ring.raycast = () => {};
  earthFrame.add(ring);

  // Shared pixel-sized ship meshes.
  const shipMat = toon('#ffffff', { vertexColors: true });
  const tankerGeo = buildShipV3Geometry({ variant: 'tanker', lod: 'lite' });
  const cargoGeo = buildShipV3Geometry({ variant: 'cargo', lod: 'lite' });

  function miniShip(geo, plumeOpts) {
    const g = new THREE.Group();
    const m = new THREE.Mesh(geo, shipMat);
    m.raycast = () => {};
    m.frustumCulled = false;
    g.add(m);
    const plume = plumeOpts ? createVacuumPlume(plumeOpts) : null;
    if (plume) g.add(plume.group);
    g.visible = false;
    earthFrame.add(g);
    return { group: g, plume };
  }
  // Ascent plume: warm and lit by the lower atmosphere, then thinning out.
  const ascentPlume = { exitR: 3.2, length: 95, flare: 14, coreColor: '#fff0d2', innerColor: '#ffbe7a', outerColor: PALETTE.accent, opacity: 1 };
  const tmiPlume = { exitR: 3.4, length: 80, flare: 18, coreColor: '#fff0d2', innerColor: '#9cc6ff', outerColor: '#4e6cd4', opacity: 1 };

  const tankers = LAUNCHES.map((L) => {
    const b = planeBasis(L.az * D2R);
    const thEnd = L.end * D2R, H = RING_R - R_EARTH;
    const total = ASCENT_S + COAST_S;
    const theta = (tau) => {
      if (tau < ASCENT_S) {
        const s = tau / ASCENT_S;
        // f(1) = 1 and f'(1) matches the coast rate, so the arc flows into the ring.
        const slope = COAST_RATE * ASCENT_S / thEnd;
        const a = 3 - slope, c = slope - 2;
        return thEnd * (a * s * s + c * s * s * s);
      }
      return thEnd + COAST_RATE * (tau - ASCENT_S);
    };
    const radius = (tau) => {
      if (tau >= ASCENT_S) return RING_R;
      const s = tau / ASCENT_S;
      return R_EARTH + H * (1 - Math.pow(1 - s, L.alt));
    };
    const point = (tau, out = new THREE.Vector3()) => dirAt(b, theta(tau), out).multiplyScalar(radius(tau));
    const pts = [];
    const N = 90;
    for (let i = 0; i <= N; i++) pts.push(point(i / N * total));
    const r = ribbon(pts, { width: 3.2, tail: .42, tailAlpha: .2, hot: '#ff9955', cool: '#9fd0f2', additive: false });
    earthFrame.add(r.mesh);
    const ship = miniShip(tankerGeo, ascentPlume);
    return { L, b, total, point, ribbon: r, ship };
  });

  // Mars ships on the ring (salvo of 1..3) and the TMI hyperbola.
  const marsShips = [0, 1, 2].map(() => miniShip(cargoGeo, tmiPlume));
  const TH_P = marsTheta(105);
  const ECC = 1.25, PHI_MAX = 112 * D2R;
  const hyperPoint = (phi, out = new THREE.Vector3()) => {
    const r = RING_R * (1 + ECC) / (1 + ECC * Math.cos(phi));
    return dirAt(RING, TH_P + phi, out).multiplyScalar(r);
  };
  const hyperPts = [];
  for (let i = 0; i <= 120; i++) hyperPts.push(hyperPoint(PHI_MAX * Math.pow(i / 120, 1.35)));
  // along runs with phi^(1/1.35); the ship sits at along = head.
  const hyper = ribbon(hyperPts, { width: 3.4, tail: .5, tailAlpha: .25, ahead: .32, hot: '#ffd9a8', cool: '#8ed1ee', additive: true, order: 4 });
  earthFrame.add(hyper.mesh);
  const hyperAt = (along, out) => hyperPoint(PHI_MAX * Math.pow(clamp(along, 0, 1), 1.35), out);

  // ===== hero pass ===========================================================
  const hSun = new THREE.DirectionalLight('#fff3e0', 2.6);
  const hEarth = new THREE.DirectionalLight('#5ea0c8', .95);
  const hAmb = new THREE.AmbientLight('#2a3954', .4);
  heroGroup.add(hSun, hSun.target, hEarth, hEarth.target, hAmb);

  const assembly = new THREE.Group();     // cargo ship frame, turned by its attitude
  assembly.name = 'mars ship attitude';
  heroGroup.add(assembly);
  const cargo = createShipV3Rig({ variant: 'cargo', lod: 'hero', legs: false });
  assembly.add(cargo.group);
  const rvac = createRvacCluster(cargo.joints.raptors.vac);
  assembly.add(rvac.group);

  const tankerBody = new THREE.Group();   // moves along -Z; axes stay with the cargo's
  tankerBody.name = 'tanker approach';
  assembly.add(tankerBody);
  const tanker = createShipV3Rig({ variant: 'tanker', lod: 'hero', legs: false });
  tanker.group.rotation.y = Math.PI;      // leeward to leeward, noses parallel
  tankerBody.add(tanker.group);

  const cryo = createCryoVent({ radius: 5.4, opacity: .66 });
  cryo.group.position.set(0, STARSHIP_V3.DOCK_PORT.y, -4.85);
  assembly.add(cryo.group);

  function puff(parent, pos, dir, opts) {
    const p = createRcsPuff(opts);
    p.group.position.copy(pos);
    p.group.quaternion.setFromUnitVectors(UP, dir.clone().normalize());
    parent.add(p.group);
    return p;
  }
  const v = (x, y, z) => new THREE.Vector3(x, y, z);
  const rcs = {
    // Cargo: aft ullage pair on the skirt, forward attitude pair under the nose.
    cargoAft: [-1, 1].map((s) => puff(assembly, v(s * 4.62, 2.4, .4), v(s * .38, -1, .1), { length: 10.5, spread: 2, opacity: .8 })),
    cargoFwd: [-1, 1].map((s) => puff(assembly, v(s * 3.9, 44.5, -.6), v(s, .12, -.1), { length: 7 })),
    // Tanker (in tankerBody, cargo axes): near-side brake and separation
    // jets splayed so they show from the side, and its own aft ullage pair.
    tankerNear: [[-1, 9], [1, 9], [-1, 45.5], [1, 45.5]].map(([s, y]) => puff(tankerBody, v(s * 3.05, y, 3.3), v(s * .55, 0, 1), { length: 7.5 })),
    tankerAft: [-1, 1].map((s) => puff(tankerBody, v(s * 4.62, 2.4, -.4), v(s * .38, -1, -.1), { length: 10.5, spread: 2, opacity: .8 })),
  };
  const allPuffs = Object.values(rcs).flat();

  // Background tankers in loose formation, and the salvo's other Mars ships.
  const formation = [
    { rig: createShipV3Rig({ variant: 'tanker', lod: 'mid', legs: false }), at: v(-330, 30, -120), spin: .7 },
    { rig: createShipV3Rig({ variant: 'tanker', lod: 'mid', legs: false }), at: v(-300, -10, 140), spin: -1.1 },
  ];
  for (const f of formation) {
    f.rig.group.rotation.set(.25 * f.spin, f.spin, .1);
    heroGroup.add(f.rig.group);
  }
  // Salvo wingmen in loose echelon (hero frame), framed by the TMI camera.
  const wing = [v(0, 0, -110), v(120, 40, -20)].map((at) => {
    const rig = createShipV3Rig({ variant: 'cargo', lod: 'mid', legs: false });
    const cluster = createRvacCluster(rig.joints.raptors.vac);
    rig.group.add(cluster.group);
    const holder = new THREE.Group();
    holder.add(rig.group);
    holder.visible = false;
    heroGroup.add(holder);
    return { rig, cluster, holder, at };
  });

  const dockAtt = dockAttitude();
  const tmiAtt = tmiAttitude();
  const attitudeAt = (t, out) => out.copy(dockAtt).slerp(tmiAtt, ease((t - 95) / 10));

  // ===== shared frame helpers =================================================
  const qEarth = new THREE.Quaternion();
  const qLvlh = new THREE.Quaternion();
  const qLvlhInv = new THREE.Quaternion();
  const eyeWorld = new THREE.Vector3();
  const sunWorld = new THREE.Vector3(1, 0, 0);
  const tmpV = new THREE.Vector3(), tmpV2 = new THREE.Vector3(), tmpV3 = new THREE.Vector3();
  const tmpQ = new THREE.Quaternion(), tmpM = new THREE.Matrix4();

  function readEarth(earthBody) {
    if (earthBody?.group) qEarth.copy(earthBody.group.quaternion);
    if (earthBody?.sun && earthBody.sun.lengthSq() > 0) sunWorld.copy(earthBody.sun).normalize();
  }
  /** LVLH at the hero eye: +X prograde, +Y zenith, +Z = X x Y. Sets qLvlh (hero -> world). */
  function lvlh() {
    const r = dirAt(RING, EYE_TH, tmpV).applyQuaternion(qEarth).normalize();
    const d = tangentAt(RING, EYE_TH, tmpV2).applyQuaternion(qEarth).normalize();
    const z = tmpV3.crossVectors(d, r).normalize();
    qLvlh.setFromRotationMatrix(tmpM.makeBasis(d, r, z));
    qLvlhInv.copy(qLvlh).invert();
    eyeWorld.copy(r).multiplyScalar(HERO_EYE_R);
  }

  // ===== update ===============================================================
  const camPos = new THREE.Vector3();
  const world = new THREE.Vector3();
  const fwd = new THREE.Vector3(), radial = new THREE.Vector3();
  const qAtt = new THREE.Quaternion();
  let lastTime = 0;

  function pixelScale(localPos, px, fovY, vh) {
    world.copy(localPos).applyQuaternion(qEarth).add(globeGroup.position);
    const depth = Math.max(1, world.distanceTo(camPos));
    return px * 2 * depth * Math.tan(fovY / 2) / vh / SHIP_H;
  }

  function placeMini(ship, pos, tangent, px, fovY, vh) {
    ship.group.position.copy(pos);
    radial.copy(pos).normalize();
    // Nose along the path, belly to Earth.
    shipBasis(tangent, radial.clone().negate(), ship.group.quaternion);
    ship.group.scale.setScalar(pixelScale(pos, px, fovY, vh));
  }

  function update(params = {}) {
    const t = Number(params.t ?? params.evalState?.t ?? 0);
    const time = Number.isFinite(params.time) ? params.time : performance.now() / 1000;
    const dt = Number.isFinite(params.dt) ? params.dt : Math.max(0, time - lastTime);
    lastTime = time;
    const earthBody = params.earthBody;
    readEarth(earthBody);
    if (params.setGlobePosition !== false && earthBody?.relative) globeGroup.position.copy(earthBody.relative);
    earthFrame.quaternion.copy(qEarth);
    const vh = params.viewportHeight || 800;
    const cam = params.camera;
    const fovY = degToRad(cam?.fov ?? 47);
    if (cam) camPos.setFromMatrixPosition(cam.matrixWorld);
    else camPos.set(0, 0, 0);
    const salvo = clamp(Math.round(params.salvoCount ?? 1), 1, 3);
    const hero = !!params.heroActive;

    // --- globe ---
    gSun.position.copy(sunWorld).multiplyScalar(RING_R * 4);
    gSun.target.position.set(0, 0, 0);
    const ringFade = win(t, 43, 47, 120, 126);
    ring.visible = ringFade > .002;
    ringMat.opacity = .48 * ringFade;

    const arcFade = 1 - smoothstep(t, 95, 105);
    for (const k of tankers) {
      const tau = t - k.L.t;
      const live = tau >= 0 && tau <= k.total && arcFade > .002;
      k.ribbon.mesh.visible = live;
      const appear = smoothstep(tau, 0, .6) * (1 - smoothstep(tau, k.total - 2.5, k.total)) * arcFade;
      k.ribbon.u.fade.value = appear;
      k.ribbon.u.head.value = clamp(tau / k.total, 0, 1);
      k.ribbon.u.viewportH.value = vh;
      const showShip = live && !(hero && tau > ASCENT_S);
      k.ship.group.visible = showShip && appear > .02;
      if (k.ship.group.visible) {
        const p = k.point(tau, tmpV);
        const q = k.point(Math.min(tau + .05, k.total), tmpV2);
        const tang = q.sub(p);
        if (tang.lengthSq() < 1e-6) tangentAt(k.b, 0, tang);
        placeMini(k.ship, p, tang.normalize(), 19 * Math.min(1, appear * 1.5), fovY, vh);
        const thrust = 1 - smoothstep(tau, ASCENT_S - 1, ASCENT_S);
        k.ship.plume.setThrottle(thrust);
        k.ship.plume.update(dt, time);
      }
    }

    // Mars ships: on the ring until TMI, then out along the hyperbola.
    const tmiHead = ease((t - 105) / 15) * .42;
    const burn = smoothstep(t, 105, 107) * (1 - smoothstep(t, 118, 120));
    const marsFade = win(t, 44, 47, 122, 127);
    marsShips.forEach((m, i) => {
      const on = i < salvo && marsFade > .01 && !hero;
      m.group.visible = on;
      if (!on) return;
      if (t < 105) {
        const th = marsTheta(t) - i * 1.4 * D2R;
        placeMini(m, dirAt(RING, th, tmpV).multiplyScalar(RING_R), tangentAt(RING, th, tmpV2), 22 * marsFade, fovY, vh);
        m.plume.setThrottle(0);
      } else {
        const a = Math.max(0, tmiHead - i * .018);
        const p = hyperAt(a, tmpV);
        const q = hyperAt(a + .004, tmpV2).sub(p).normalize();
        placeMini(m, p, q, 22 * marsFade, fovY, vh);
        m.plume.setThrottle(burn);
        m.plume.update(dt, time);
      }
    });
    hyper.mesh.visible = !hero && t >= 104 && t < 128;
    hyper.u.head.value = tmiHead;
    hyper.u.fade.value = win(t, 104, 106.5, 121, 128);
    hyper.u.viewportH.value = vh;

    // --- hero ---
    lvlh();
    const sunH = tmpV.copy(sunWorld).applyQuaternion(qLvlhInv);
    hSun.position.copy(sunH).multiplyScalar(300);
    hSun.target.position.set(0, 20, 0);
    // Earthshine comes up from the nadir (-Y in LVLH).
    hEarth.position.set(0, -300, 0);
    hEarth.target.position.set(0, 20, 0);
    // Dim the earthshine when the Sun is behind Earth (night side below).
    hEarth.intensity = .95 * (.45 + .55 * smoothstep(sunH.y, -.6, .3));

    attitudeAt(t, qAtt);
    assembly.quaternion.copy(qAtt);

    // Tanker approach, mate, separation, departure.
    let z = DOCKED_Z, pitch = 0, tankerOn = t >= 62 && t < 105;
    if (t < 65) z = lerp(-95, -42, (t - 62) / 3);
    else if (t < 74) z = lerp(-42, DOCKED_Z, ease((t - 65) / 9));
    else if (t < 89) z = DOCKED_Z;
    else if (t < 95) { const u = ease((t - 89) / 6); z = lerp(DOCKED_Z, -46, u); pitch = -.14 * u; }
    else { const u = (t - 95) / 10; z = -46 - 190 * u * u; pitch = -.14 - .12 * u; }
    tankerBody.visible = tankerOn;
    tankerBody.position.set(0, 0, z);
    tankerBody.rotation.set(pitch, 0, 0);
    if (t > 95) {
      // Undocked: the tanker keeps its own attitude while the Mars ship
      // turns for TMI, so hold it in the docking frame, not the turning one.
      tmpQ.copy(qAtt).invert().multiply(dockAtt);
      tankerBody.position.applyQuaternion(tmpQ);
      tankerBody.quaternion.premultiply(tmpQ);
    }

    // RCS schedule. Ullage pulses peak at t = 80 so the docking still shows them.
    const ullage = win(t, 74.5, 75.5, 88, 89) * (.35 + .65 * Math.max(0, Math.sin(2 * Math.PI * (t - 79.25) / 3)));
    const brake = win(t, 67.5, 68.2, 72.8, 73.8) * (.55 + .45 * Math.sin(t * 5.1));
    const sep = win(t, 89, 89.4, 91, 92);
    for (const p of rcs.cargoAft) p.setIntensity(Math.max(ullage, win(t, 104, 104.4, 105.6, 106.2) * .8));
    rcs.cargoFwd[0].setIntensity(win(t, 95, 95.6, 99, 100) * .9);
    rcs.cargoFwd[1].setIntensity(win(t, 102, 102.4, 104, 104.8) * .9);
    for (const p of rcs.tankerNear) p.setIntensity(Math.max(brake, sep) * (tankerOn ? 1 : 0));
    for (const p of rcs.tankerAft) p.setIntensity(ullage * (tankerOn ? 1 : 0));
    for (const p of allPuffs) p.update(dt, time);

    cryo.setIntensity(win(t, 74.5, 76.5, 87, 89.2));
    cryo.update(dt, time);

    rvac.setThrottle(burn);
    rvac.update(dt, time);

    for (const f of formation) {
      f.rig.group.visible = t >= 44 && t < 106;
      f.rig.group.position.copy(f.at).addScaledVector(UP, Math.sin(time * .05 + f.spin) * 2);
    }
    wing.forEach((w, i) => {
      const on = i < salvo - 1 && t >= 98 && t < 124;
      w.holder.visible = on;
      if (!on) return;
      w.holder.quaternion.copy(qAtt);
      w.holder.position.copy(w.at);
      w.cluster.setThrottle(smoothstep(t, 105.4, 107.4) * (1 - smoothstep(t, 117.6, 119.6)));
      w.cluster.update(dt, time);
    });
  }

  // ===== camera framing ======================================================
  const heroCameraPos = new THREE.Vector3();
  const heroCameraQuat = new THREE.Quaternion();
  const viewQuat = new THREE.Quaternion();
  const eyeWorldOffset = new THREE.Vector3();
  const earthDirInHero = new THREE.Vector3(0, -1, 0);
  const sunDirInHero = new THREE.Vector3();
  const lookM = new THREE.Matrix4();

  function poseAt(t, userOrbit) {
    const u = ease((t - 95) / 10);
    const D = POSES.dock, T = POSES.tmi;
    // Swing round in azimuth and elevation separately: a straight blend of
    // the two directions would dip the eye towards Earth half way.
    const td = tmiEyeDir(T.elevation);
    const az0 = D.yawWorld, az1 = Math.atan2(td.z, td.x);
    const el0 = D.elevation, el1 = Math.asin(td.y);
    const dir = new THREE.Vector3();
    {
      const a = lerp(az0, az1, u), e = lerp(el0, el1, u);
      dir.set(Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e));
    }
    const att = attitudeAt(t, new THREE.Quaternion());
    const target = new THREE.Vector3().copy(D.target).lerp(T.target, u).applyQuaternion(att);
    let distance = lerp(D.distance, T.distance, u);
    const roll = lerp(D.roll, T.roll, u);
    // User orbit: yaw about zenith, pitch in elevation, zoom in distance.
    const yaw = Number(userOrbit?.yaw) || 0, pitchU = Number(userOrbit?.pitch) || 0, zoom = Number(userOrbit?.zoom) || 1;
    let az = Math.atan2(dir.z, dir.x) + yaw;
    let el = clamp(Math.asin(clamp(dir.y, -1, 1)) + pitchU, -1.2, 1.35);
    dir.set(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el));
    distance /= clamp(zoom, .25, 4);
    // Narrow (portrait) screens step back so the hull and plumes still fit across.
    const aspect = Number(userOrbit?.aspect) || 16 / 9;
    if (aspect < 1.2) distance *= lerp(1, 1.5 + 2.15 * u, clamp((1.2 - aspect) / .74, 0, 1));
    return { dir, target, distance, roll };
  }

  /**
   * Cameras for the hero view at mission time evalState.t (or a number).
   * userOrbit = { yaw = 0, pitch = 0, zoom = 1, aspect? } (radians; aspect =
   * width / height, optional, pulls the camera back on portrait screens).
   * Returns world (scene/nearScene) and hero (heroScene) cameras that share
   * one orientation, so Earth, stars and arcs turn with the hero ships:
   *   eyeWorldOffset  eye minus Earth centre, world axes, metres
   *   viewQuat        world camera quaternion
   *   heroCameraPos / heroCameraQuat  camera in heroGroup's frame
   *   earthDirInHero  unit vector from the ships to Earth's centre (hero frame)
   *   sunDirInHero    unit vector to the Sun (hero frame)
   *   heroToWorld     quaternion, hero frame -> world axes
   */
  function computeHeroBackdrop(earthBody, evalState, userOrbit = { yaw: 0, pitch: 0, zoom: 1 }) {
    const t = typeof evalState === 'number' ? evalState : Number(evalState?.t ?? 80);
    readEarth(earthBody);
    lvlh();
    const { dir, target, distance, roll } = poseAt(t, userOrbit);
    heroCameraPos.copy(target).addScaledVector(dir, distance);
    lookM.lookAt(heroCameraPos, target, UP);
    heroCameraQuat.setFromRotationMatrix(lookM);
    heroCameraQuat.multiply(tmpQ.setFromAxisAngle(new THREE.Vector3(0, 0, 1), roll));
    viewQuat.copy(qLvlh).multiply(heroCameraQuat);
    eyeWorldOffset.copy(heroCameraPos).applyQuaternion(qLvlh).add(eyeWorld);
    earthDirInHero.copy(eyeWorld).negate().normalize().applyQuaternion(qLvlhInv);
    sunDirInHero.copy(sunWorld).applyQuaternion(qLvlhInv);
    return {
      eyeWorldOffset: eyeWorldOffset.clone(),
      viewQuat: viewQuat.clone(),
      heroCameraPos: heroCameraPos.clone(),
      heroCameraQuat: heroCameraQuat.clone(),
      earthDirInHero: earthDirInHero.clone(),
      sunDirInHero: sunDirInHero.clone(),
      heroToWorld: qLvlh.clone(),
      eyeRadius: HERO_EYE_R,
    };
  }

  function dispose() {
    for (const k of tankers) {
      k.ribbon.mesh.geometry.dispose();
      k.ribbon.mesh.material.dispose();
      k.ship.plume.dispose();
    }
    for (const m of marsShips) m.plume.dispose();
    hyper.mesh.geometry.dispose();
    hyper.mesh.material.dispose();
    ring.geometry.dispose();
    ringMat.dispose();
    tankerGeo.dispose();
    cargoGeo.dispose();
    shipMat.dispose();
    for (const p of allPuffs) p.dispose();
    cryo.dispose();
    rvac.dispose();
    cargo.dispose();
    tanker.dispose();
    for (const f of formation) f.rig.dispose();
    for (const w of wing) { w.cluster.dispose(); w.rig.dispose(); }
    globeGroup.removeFromParent();
    heroGroup.removeFromParent();
  }

  /**
   * Mid-hull points of the Mars ships drawn on the globe, in the scene's
   * eye-rebased world metres: [{ index, point }], salvo order. Empty in the
   * hero view, where the ships are drawn by the hero pass instead.
   */
  function shipPoints() {
    const out = [];
    if (!globeGroup.visible) return out;
    marsShips.forEach((m, index) => {
      if (!m.group.visible) return;
      const point = new THREE.Vector3(0, SHIP_H * .5 * m.group.scale.x, 0).applyQuaternion(m.group.quaternion)
        .add(m.group.position).applyQuaternion(qEarth).add(globeGroup.position);
      out.push({ index, point });
    });
    return out;
  }

  /**
   * Mid-hull points of the Mars ships drawn in the close-up hero pass, in
   * heroGroup coordinates: [{ index, point }] (index 0 = lead cargo ship,
   * 1..2 = visible wing ships). Empty outside hero view.
   */
  function heroShipPoints() {
    const out = [];
    if (!heroGroup.visible) return out;
    out.push({
      index: 0,
      point: new THREE.Vector3(0, SHIP_H * .5, 0).applyQuaternion(assembly.quaternion).add(assembly.position),
    });
    wing.forEach((w, i) => {
      if (!w.holder.visible) return;
      const point = new THREE.Vector3(0, SHIP_H * .5, 0).applyQuaternion(w.holder.quaternion).add(w.holder.position);
      out.push({ index: i + 1, point });
    });
    return out;
  }

  update({ t: 0 });
  return { globeGroup, heroGroup, update, computeHeroBackdrop, shipPoints, heroShipPoints, dispose };
}

// Not used by the scene; handy for tests and tools.
export const REFUEL_TIMING = Object.freeze({ LAUNCHES: LAUNCHES.map((l) => l.t), ASCENT_S, COAST_S, DOCKED_Z });
