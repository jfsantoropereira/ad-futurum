import * as THREE from 'three';
import { AU_M, SITES } from '../../../../shared/constants.js';
import { orbitAt, orientationAt, PLANETS, positionAt, SUN_RADIUS, surfaceNormal } from './ephemeris.js';
import { ellipsePoint, MOONS, moonJulianDate, moonOrbit, moonPosition, moonRotation } from './moons.js';
import { makeSatellites } from './satellites.js';
import { globeMaterial, moonShape, RINGS_OUTER_RADIUS, saturnRings, siteGlobeColors, solarHalo, starField } from './visuals.js';
import { earthMarsFrame } from './framing.js';
import { ORBIT_FOV, orbitAbove, orbitPath, orbitTransfer, transferFov } from './orbit.js';
import { sunAtSite } from '../../../../shared/marstime.js';
import { sunAtEarth } from '../starbase/sun.js';
import { lightAt } from '../starbase/sky.js';
import jezeroMap from './jezero-flight.webp?url';
import starbaseMap from './starbase-flight.webp?url';
import './space.css';

const ROOT = '#/space';
const FOV = ORBIT_FOV;
const TAN_HALF_FOV = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
const { clamp, lerp, smoothstep } = THREE.MathUtils;
const ORIGIN = new THREE.Vector3();
const NORTH = new THREE.Vector3(0, 1, 0);
const FORWARD = new THREE.Vector3(0, 0, 1);
const SUN = { radius: SUN_RADIUS, color: '#ffbd77', atmosphere: '#ffbd77' };
const MAPS = ['earth', 'mars'];
const ATLASES = [...MAPS, 'moon'];
const LABEL_ORDER = ['earth', 'mars', 'mercury', 'venus', 'jupiter', 'saturn', 'uranus', 'neptune'];
const WORLD_FAR = 210 * AU_M;
const MOON_ORBIT_STEPS = 144;
const NO_MOONS = [];
const ease = (x) => smoothstep(x, 0, 1);
const FAR_OPENING = 340 * AU_M;
// A body drawn smaller than this many px of radius is a dot and keeps the
// system-view controls. Larger, a finger takes hold of its ground.
const GRIP_MIN = 16;
// The hold lets go where the ground is this close to edge-on (cosine of the
// angle between the line of sight and the vertical): at the limb itself it
// would turn without bound.
const GRAZE = .25;
// A zoom keeps the ground under the fingers or the cursor in place. That
// hold is full where the ground faces the eye and fades out towards the
// edge, where keeping a point still would swing the whole globe.
const ZOOM_FIRM = .8;
const ZOOM_GRAZE = .5;
const STILL = new THREE.Quaternion();
const GROUND_APPROACH = {
  jezero: { altitude: 24000, bearing: -75 * Math.PI / 180, slope: 3.1, fov: 62 },
  korolev: { altitude: 40000, bearing: 104 * Math.PI / 180, slope: 2.55 },
  starbase: { altitude: 10500, orbitalAltitude: 21000, bearing: -1.11, slope: 3.2, fov: 62 },
};

async function loadAtlas(loader, url) {
  try {
    const texture = await loader.loadAsync(url);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.anisotropy = 2;
    return texture;
  } catch {
    return null;
  }
}

function makeTag(ui, id, name, classes) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn space-tag ${classes}`;
  button.dataset.target = id;
  button.hidden = true;
  const text = document.createElement('span');
  text.textContent = name;
  button.append(text);
  ui.append(button);
  return { button, width: Math.max(40, name.length * 7.5 + 10), x: NaN, y: NaN, key: '' };
}

function makeOrbit(planet, now) {
  const orbit = orbitAt(planet, now);
  const points = Array.from({ length: 768 }, (_, i) =>
    orbit.point(i * Math.PI * 2 / 768, new THREE.Vector3()));
  const material = new THREE.LineBasicMaterial({
    color: new THREE.Color('#657389').lerp(new THREE.Color(planet.color), .18),
    transparent: true,
    opacity: .28,
    depthWrite: false,
    toneMapped: false,
  });
  return new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points), material);
}

function viewRotation(direction, up) {
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(direction, ORIGIN, up));
}

function makeMoonOrbit(spec) {
  const points = new THREE.BufferAttribute(new Float32Array(MOON_ORBIT_STEPS * 3), 3)
    .setUsage(THREE.DynamicDrawUsage);
  const geometry = new THREE.BufferGeometry().setAttribute('position', points);
  const material = new THREE.LineBasicMaterial({
    color: new THREE.Color('#8e9ab0').lerp(new THREE.Color(spec.color), .20),
    transparent: true, opacity: .24, depthWrite: false, toneMapped: false,
  });
  return new THREE.LineLoop(geometry, material);
}

function updateMoonOrbit(body, point) {
  const points = body.orbit.geometry.attributes.position;
  for (let i = 0; i < points.count; i++) {
    ellipsePoint(body.motion, i * Math.PI * 2 / points.count, point);
    points.setXYZ(i, point.x, point.y, point.z);
  }
  points.needsUpdate = true;
  body.orbit.geometry.computeBoundingSphere();
}

export async function create(ctx) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#0a0e19');
  const nearScene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, WORLD_FAR);
  const orbits = new THREE.Group();
  scene.add(orbits, starField(ctx.renderer.getPixelRatio()));
  ctx.progress(.25);

  const loader = new THREE.TextureLoader();
  const urls = { ...Object.fromEntries(ATLASES.map((id) => [id, `/space/${id}.webp`])), jezero: jezeroMap, starbase: starbaseMap };
  const atlases = Object.fromEntries(await Promise.all(Object.entries(urls).map(async ([id, url]) => [id, await loadAtlas(loader, url)])));
  ctx.progress(.75);

  const now = Date.now();
  const sphere = new THREE.SphereGeometry(1, 88, 56);
  const bodies = {};
  const regions = {};
  const halo = solarHalo();
  const makeBody = (id, spec, sites, material, group, orbit, tag, extent) => ({
    id, spec, sites, material, group, orbit, tag, extent, hash: `${ROOT}/${id}`,
    position: new THREE.Vector3(), sun: new THREE.Vector3(), relative: new THREE.Vector3(),
    inverse: new THREE.Quaternion(), depth: 0,
  });
  for (const [id, spec] of Object.entries({ sun: SUN, ...PLANETS })) {
    const sites = Object.entries(SITES).filter(([, site]) => site.body === id).map(([key, site]) => {
      const { name, lat, lon, radius_m } = site;
      const tag = makeTag(ctx.ui, key, name, 'site');
      const normal = surfaceNormal(lat, lon);
      const hash = id === 'earth' ? '#/starbase' : `#/mars/${key}`;
      const region = { key, tag, normal, hash, radius: radius_m, body: id };
      regions[key] = region;
      return region;
    });
    const material = globeMaterial(id, spec, atlases[id], sites);
    const group = new THREE.Group();
    group.scale.setScalar(spec.radius);
    group.add(new THREE.Mesh(sphere, material));
    scene.add(group);
    const orbit = id === 'sun' ? null : makeOrbit(spec, now);
    if (orbit) orbits.add(orbit);
    const classes = MAPS.includes(id) ? 'dot world-route' : 'dot';
    const tag = id === 'sun' ? null : makeTag(ctx.ui, id, id, classes);
    const extent = id === 'saturn' ? RINGS_OUTER_RADIUS / spec.radius : 1;
    const satellites = MAPS.includes(id) ? makeSatellites(id, spec.radius) : null;
    if (satellites) group.add(satellites.group);
    bodies[id] = { ...makeBody(id, spec, sites, material, group, orbit, tag, extent), satellites };
    if (id === 'saturn') group.add(saturnRings(spec.radius, material.uniforms.sunlight));
  }
  scene.add(halo);
  const solarBodies = Object.values(bodies);
  const planets = LABEL_ORDER.map((id) => bodies[id]);
  const moonSphere = new THREE.SphereGeometry(1, 40, 28);
  const moonBodies = [];
  for (const [id, specs] of Object.entries(MOONS)) {
    const parent = bodies[id];
    parent.moonOrbits = new THREE.Group();
    parent.moonOrbits.visible = false;
    parent.moonExtent = Math.max(...specs.map(({ orbitRadius }) => orbitRadius)) * 1.12;
    scene.add(parent.moonOrbits);
    parent.moons = specs.map((spec) => {
      const material = globeMaterial(spec.id, spec, atlases[spec.id], []);
      const group = new THREE.Mesh(spec.axes ? moonShape(spec) : moonSphere, material);
      group.scale.setScalar(spec.radius);
      group.visible = false;
      scene.add(group);
      const orbit = makeMoonOrbit(spec);
      parent.moonOrbits.add(orbit);
      const extent = spec.axes ? Math.max(...spec.axes) * 1000 / spec.radius : 1;
      const tag = makeTag(ctx.ui, spec.id, spec.id, 'dot');
      const moon = makeBody(spec.id, spec, [], material, group, orbit, tag, extent);
      Object.assign(moon, {
        parent, hash: `${parent.hash}/${spec.id}`, offset: new THREE.Vector3(),
        motion: null, lastOrbitLine: -Infinity,
      });
      bodies[moon.id] = moon;
      moonBodies.push(moon);
      return moon;
    });
  }
  ctx.progress(1);

  const eye = new THREE.Vector3();
  const center = new THREE.Vector3();
  const aim = new THREE.Vector3();
  const offset = new THREE.Vector3();
  const screen = new THREE.Vector3();
  const siteNormal = new THREE.Vector3();
  const view = new THREE.Quaternion();
  const wantedView = new THREE.Quaternion();
  const inverseView = new THREE.Quaternion();
  const dragRotation = new THREE.Quaternion();
  const dragAngles = new THREE.Euler(0, 0, 0, 'YXZ');
  const ray = new THREE.Vector3();
  const hit = new THREE.Vector3();
  const held = new THREE.Vector3();
  const labelBounds = [];
  const pointers = new Map();
  // The ground a finger, a pinch or the wheel has hold of: a body-fixed
  // direction that is kept under one point of the screen.
  const hold = { body: null, local: new THREE.Vector3(), wheel: false, x: 0, y: 0 };
  const touch = { key: '', landed: null, pair: false, x: 0, y: 0, dx: 0, dy: 0, spread: 0, scale: 1 };
  let input = null;
  let width = 1;
  let height = 1;
  let lastEphemeris = -Infinity;
  let ephemerisTime;
  let logDistance = Math.log(5 * AU_M);
  let wantedLogDistance = logDistance;
  let routeBody = null;
  let focus = null;
  let nearBody = null;
  let visibleMoons = NO_MOONS;
  let flight = null;
  let automaticHash = null;
  let transfer = null;
  let opening = null;
  let fitted = false;
  let fit = null;
  let routeQuery = '';
  let ignoreClickUntil = 0;
  let moved = false;
  let lastStep = 0;
  let active = false;

  function ephemeris(ms) {
    const full = Math.abs(ms - lastEphemeris) >= 1000;
    const jd = moonJulianDate(ms);
    ephemerisTime = ms;
    // Carry the aim with a nearby body. A planet's one-second position
    // step can otherwise be longer than a small moon's whole diameter.
    const tracking = focus && nearBody === focus && !flight && !transfer;
    if (tracking) center.sub(focus.position);
    if (full) {
      lastEphemeris = ms;
      fit = null;
      for (const body of planets) {
        positionAt(body.spec, ms, body.position);
        body.sun.copy(body.position).normalize().negate();
        orientationAt(body.id, ms, body.sun, body.group.quaternion, body.material.uniforms.sunlight.value);
        body.inverse.copy(body.group.quaternion).invert();
      }
    }
    const moons = full ? moonBodies : (focus?.parent ?? focus)?.moons ?? NO_MOONS;
    for (const moon of moons) {
      const { spec, parent, position, motion, group, inverse, sun, material } = moon;
      if (spec.id !== 'moon' || full || !motion) moon.motion = moonOrbit(spec, jd);
      moonPosition(spec, jd, moon.offset, moon.motion);
      position.copy(parent.position).add(moon.offset);
      sun.copy(position).normalize().negate();
      moonRotation(spec, jd, moon.offset, moon.motion.normal, group.quaternion);
      inverse.copy(group.quaternion).invert();
      material.uniforms.sunlight.value.copy(sun).applyQuaternion(inverse);
    }
    if (tracking) center.add(focus.position);
  }

  function systemDistance() {
    return AU_M * Math.max(4.9, 2.55 / camera.aspect);
  }

  function outerDistance() {
    return AU_M * Math.max(115, 37 / (TAN_HALF_FOV * camera.aspect));
  }

  function orbitDistance(body) {
    return body.spec.radius * body.extent * Math.max(3.15, 2.70 / camera.aspect);
  }

  function moonsDistance(body) {
    return body.moonExtent * Math.max(2.75, 1.08 / (TAN_HALF_FOV * camera.aspect));
  }

  function localDistance(body) {
    const globe = body.spec.radius * body.extent * 125;
    return body.moons ? Math.max(globe, 1.6 * moonsDistance(body)) : globe;
  }

  function systemView() {
    const earth = bodies.earth.position.clone().setY(0).normalize();
    const up = bodies.mars.position.clone().setY(0).normalize();
    up.addScaledVector(earth, up.dot(earth) < 0 ? -.70 : .70);
    return viewRotation(NORTH, up.normalize());
  }

  function openingFrame() {
    fit ??= earthMarsFrame(bodies.earth.position, bodies.mars.position, width, height, TAN_HALF_FOV);
    return fit;
  }

  function setPose(target, rotation, distance) {
    center.copy(target);
    wantedView.copy(view.copy(rotation));
    logDistance = wantedLogDistance = Math.log(distance);
  }

  function beginOpening(mode) {
    if (!mode) return;
    fitted = false;
    if (mode === 'stars') {
      const rotation = viewRotation(new THREE.Vector3(.50, .72, -.36), NORTH);
      setPose(ORIGIN, rotation, FAR_OPENING);
      opening = { mode };
      return;
    }
    const far = opening?.mode === 'stars';
    if (!far) setPose(ORIGIN, systemView(), systemDistance());
    opening = { mode, far, elapsed: 0, rotation: view.clone() };
  }

  function runOpening(dt) {
    if (opening.mode === 'stars') return;
    opening.elapsed += dt;
    const wideTime = opening.far ? 2.45 : 0;
    const approach = ease(opening.elapsed / (wideTime || 1));
    const t = ease((opening.elapsed - wideTime + (opening.far ? .35 : 0)) / (opening.far ? 1.9 : 1.3));
    const final = openingFrame();
    const system = systemDistance();
    const wide = opening.far ? lerp(Math.log(FAR_OPENING), Math.log(system), approach) : Math.log(system);
    const turn = opening.far ? ease(opening.elapsed / wideTime) : t;
    const rotation = opening.rotation.clone().slerp(final.rotation, turn);
    setPose(final.center.clone().multiplyScalar(t), rotation,
      Math.exp(lerp(wide, Math.log(final.distance), t)));
    if (t === 1) {
      opening = null;
      fitted = true;
    }
  }

  function prepareTransfer(site, ascending) {
    const region = regions[site];
    const body = bodies[region.body];
    if (routeBody !== body) return null;
    const data = orbitTransfer(site, region.normal, body.spec.radius, GROUND_APPROACH[site]);
    const u = body.material.uniforms;
    const { lat, lon } = SITES[site];
    let date = Date.now();
    const hour = Number(new URLSearchParams(routeQuery).get('at') ?? NaN);
    if (body.id === 'mars' && hour >= 0 && hour < 24) {
      const current = sunAtSite(lat, lon, date).ltst;
      date += ((hour - current + 24) % 24) * 3698968;
    }
    const sun = (body.id === 'earth' ? sunAtEarth : sunAtSite)(lat, lon, date);
    data.sun.fromArray(sun.dir);
    u.approachSun.value.copy(data.sun).applyQuaternion(data.frame);
    u.approach.value = 1;
    Object.assign(data, siteGlobeColors(body.material, region.normal, body.spec.radius, site));
    data.haze = body.id === 'earth' ? lightAt(sun.elevation).hor : new THREE.Color('#514a76')
      .lerp(new THREE.Color('#d09e7a'), smoothstep(sun.elevation, -9, 17));
    if (atlases[site]) {
      u.regionalMap.value = atlases[site];
      u.regionCenter.value.copy(region.normal);
      u.regionEast.value.set(1, 0, 0).applyQuaternion(data.frame);
      u.regionNorth.value.set(0, 0, -1).applyQuaternion(data.frame);
      u.regionScale.value = body.spec.radius / (site === 'jezero' ? 96000 : 48000);
    }
    const startView = ascending ? orbitAbove(data, body.group.quaternion) : view.clone();
    const distance = ascending ? orbitDistance(body) : Math.exp(logDistance);
    const relativeEye = new THREE.Vector3(0, 0, distance).applyQuaternion(startView);
    if (!ascending) relativeEye.add(center).sub(body.position);
    transfer = { data, body, path: orbitPath(data, body.group.quaternion, relativeEye, startView, distance) };
    flight = null;
    return data;
  }

  function setTransfer(progress, linger) {
    const { body, path, data } = transfer;
    const { eye: relative, rotation, distance } = path(progress, linger);
    camera.fov = lerp(FOV, transferFov(data, camera.aspect), smoothstep(progress, data.ground.fov ? .14 : .64, .86));
    const target = relative.add(body.position).addScaledVector(offset.copy(FORWARD).applyQuaternion(rotation), -distance);
    setPose(target, rotation, distance);
    body.material.uniforms.approach.value = smoothstep(progress, 0, .51);
  }

  function endTransfer(ascending) {
    if (!transfer) return;
    const u = transfer.body.material.uniforms;
    u.approach.value = u.regionScale.value = 0;
    u.regionalMap.value = null;
    if (ascending) {
      const { body, data } = transfer;
      setPose(body.position, orbitAbove(data, body.group.quaternion), orbitDistance(body));
    }
    transfer = null;
    camera.fov = FOV;
    frame(lastStep);
  }

  function planetView(body) {
    const north = NORTH.clone().applyQuaternion(body.group.quaternion);
    if (body.parent) {
      const direction = body.offset.clone().normalize().negate().addScaledVector(north, .16);
      return viewRotation(direction, north);
    }
    if (!body.sites.length) {
      const direction = body.sun.clone().applyAxisAngle(north, .67).addScaledVector(north, .19).normalize();
      return viewRotation(direction, north);
    }

    // Open with the accessible terrain in view even when it is in darkness.
    const direction = body.sites[0].normal.clone();
    if (body.sites.length > 1) direction.addScaledVector(body.sites[1].normal, .88);
    direction.normalize().applyQuaternion(body.group.quaternion);
    if (body.id === 'earth') direction.addScaledVector(body.sun, .25).normalize();
    return viewRotation(direction, north);
  }

  function moonsView(body) {
    const normal = body.moons[0].motion.normal;
    const direction = body.sun.clone().applyAxisAngle(NORTH, .48);
    direction.addScaledVector(normal, (Math.sign(direction.dot(normal)) || 1) * .92);
    return viewRotation(direction.normalize(), NORTH);
  }

  function place(body) {
    focus = body;
    center.copy(body?.position ?? ORIGIN);
    view.copy(body ? planetView(body) : systemView());
    wantedView.copy(view);
    logDistance = wantedLogDistance = Math.log(body ? orbitDistance(body) : systemDistance());
  }

  function startFlight(body, showMoons = false) {
    const endDistance = Math.log(showMoons ? moonsDistance(body) : body ? orbitDistance(body) : systemDistance());
    const duration = clamp(Math.abs(logDistance - endDistance) * .18, 1.15, 2.65);
    focus = body;
    fitted = false;
    opening = null;
    flight = {
      body, duration, elapsed: 0, startCenter: center.clone(),
      startView: view.clone(), startDistance: logDistance,
      endView: showMoons ? moonsView(body) : body ? planetView(body) : systemView(),
      endDistance,
    };
  }

  function runFlight(dt) {
    const arriving = flight;
    arriving.elapsed += dt;
    const { body, duration, startCenter, startView, startDistance, endView, endDistance } = arriving;
    const t = Math.min(arriving.elapsed / duration, 1);
    const travel = ease(t / .51);
    const zoom = .22 * ease(t / .49) + .78 * ease((t - .28) / .72);
    // Pull clear of the old centre before translating out of low orbit.
    const returning = !body;
    const centerT = returning ? ease((t - .35) / .65) : travel;
    center.lerpVectors(startCenter, body?.position ?? ORIGIN, centerT);
    logDistance = wantedLogDistance = lerp(startDistance, endDistance, returning ? ease(t / .83) : zoom);
    view.copy(startView).slerp(endView, ease((t - .08) / .88));
    wantedView.copy(view);
    if (t === 1) flight = null;
  }

  function syncHash(body) {
    automaticHash = (body?.hash ?? ROOT) + routeQuery;
    ctx.nav(automaticHash);
  }

  function steer(dt) {
    const fingers = gesture();
    const dragging = fingers && (fingers.pair || moved);
    if (flight || transfer || opening) hold.body = null;
    if (flight) {
      runFlight(dt);
      return;
    }
    if (transfer) return;
    if (opening) {
      runOpening(dt);
      return;
    }
    if (dragging && (fingers.dx || fingers.dy || fingers.scale !== 1)) fitted = false;
    if (fitted) {
      hold.body = null;
      const final = openingFrame();
      const damping = 1 - Math.exp(-9 * dt);
      center.lerp(final.center, damping);
      view.slerp(final.rotation, damping);
      wantedView.copy(view);
      wantedLogDistance = Math.log(final.distance);
      logDistance = lerp(logDistance, wantedLogDistance, damping);
      return;
    }
    const distance = Math.exp(logDistance);
    const damping = 1 - Math.exp(-12 * dt);
    if (focus) {
      const limit = Math.max(systemDistance() * .82, focus.position.length() * .96);
      const track = 1 - smoothstep(distance, limit * .37, limit);
      aim.copy(focus.position).multiplyScalar(track);
    } else {
      aim.set(0, 0, 0);
    }
    center.lerp(aim, damping);
    const remaining = center.distanceTo(aim);
    if (remaining < distance * .003) center.copy(aim);

    const body = grip();
    const before = logDistance;
    if (hold.body !== body) hold.body = null;
    if (fingers?.pair && fingers.scale !== 1) {
      if (body && body === focus) pinch(body, fingers.scale);
      else zoom(Math.log(fingers.scale) * 1.55, fingers.x, fingers.y);
    }
    const desired = Math.max(wantedLogDistance, Math.log(remaining * 2.5));
    if (Math.abs(desired - logDistance) < 1e-7) {
      logDistance = desired;
    } else {
      // Ease the height above the ground; see zoom().
      const radius = (focus ?? bodies.sun).spec.radius;
      const from = Math.log(Math.max(1, Math.exp(logDistance) - radius));
      const to = Math.log(Math.max(1, Math.exp(desired) - radius));
      logDistance = Math.log(radius + Math.exp(lerp(from, to, damping)));
    }

    // The distance is final for this frame, so the hold can be exact. A
    // change of height first puts the held ground back where it was, as far
    // as a soft hold goes; then the fingers move it.
    const zoomed = logDistance !== before;
    if (fingers && body) {
      // Take hold where the finger was a frame ago, so this frame's motion
      // already moves the ground. A new finger takes the ground it came down
      // on, though the drag only counts as one a few px later.
      const fromX = fingers.x - fingers.dx;
      const fromY = fingers.y - fingers.dy;
      if (fingers.landed) take(body, fingers.landed.startX, fingers.landed.startY);
      else if (!hold.body) take(body, fromX, fromY);
      if (hold.body && zoomed) keep(fromX, fromY, true);
      if (hold.body && dragging) keep(fingers.x, fingers.y);
      if (!hold.body && dragging) sweep(body, fingers.x, fingers.y, fingers.dx, fingers.dy);
    } else if (dragging && !fingers.pair) {
      rotate(fingers.dx, fingers.dy);
    } else if (hold.body) {
      if (!hold.wheel || !zoomed) hold.body = null;
      else keep(hold.x, hold.y, true);
    }
    view.slerp(wantedView, damping);
    if (!automaticHash && active) {
      const exitDistance = routeBody?.moons ? moonsDistance(routeBody) * 1.55
        : routeBody?.spec.radius * routeBody?.extent * 19;
      if (routeBody && distance > exitDistance) syncHash(routeBody.parent ?? null);
      else if (!routeBody && focus && distance < focus.spec.radius * focus.extent * 10 && remaining < distance * .025) syncHash(focus);
    }
  }

  function project(relative) {
    screen.copy(relative).applyQuaternion(inverseView);
    const depth = -screen.z;
    const px = height * .5 / (TAN_HALF_FOV * depth);
    return { x: width * .5 + screen.x * px, y: height * .5 - screen.y * px, depth };
  }

  function hideTag(tag) {
    tag.button.hidden = true;
    tag.x = tag.y = NaN;
  }

  function overlaps(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }

  function showTag(tag, { x, y, depth }, opacity, site = false) {
    if (depth <= 0 || x < 9 || x > width - 9 || y < 50 || y > height - 13 || opacity < .11) {
      hideTag(tag);
      return;
    }
    const w = tag.width;
    const gap = site ? 12 : 8;
    const sides = x > width * .63 ? [-w - gap, gap] : [gap, -w - gap];
    const options = [
      [sides[0], 0], [sides[1], 0], [-w / 2, -23], [-w / 2, 23],
      [sides[0], -45], [sides[1], -45], [sides[0], 45], [sides[1], 45],
      [-w / 2, -67], [-w / 2, 67],
    ];
    let placement;
    for (const [dx, dy] of options) {
      const box = { left: x + dx, right: x + dx + w, top: y + dy - 11, bottom: y + dy + 11 };
      if (box.left > 5 && box.right < width - 5 && box.top > 50 && box.bottom < height - 5
          && !labelBounds.some((used) => overlaps(box, used))) {
        placement = { dx, dy, box };
        break;
      }
    }
    if (!placement) {
      hideTag(tag);
      return;
    }
    labelBounds.push(placement.box);
    tag.x = x;
    tag.y = y;
    const { dx, dy } = placement;
    const key = `${Math.round(x)}:${Math.round(y)}:${dx}:${dy}:${Math.round(opacity * 100)}`;
    if (key !== tag.key) {
      tag.key = key;
      tag.button.style.width = `${w}px`;
      tag.button.style.transform = `translate(${Math.round(x + dx)}px, ${Math.round(y + dy - 20)}px)`;
      tag.button.style.setProperty('--mark-x', `${-dx}px`);
      tag.button.style.setProperty('--mark-y', `${20 - dy}px`);
      tag.button.style.opacity = opacity;
    }
    tag.button.hidden = false;
  }

  function setNearBody(body) {
    if (nearBody === body) return;
    function reparent(previous, layer) {
      if (!previous) return;
      layer.add(previous.group);
      if (previous.moons) {
        layer.add(previous.moonOrbits);
        for (const moon of previous.moons) layer.add(moon.group);
      }
    }
    reparent(nearBody, scene);
    reparent(body, nearScene);
    nearBody = body;
  }

  function frameMoons(planet) {
    const moons = planet?.moons ?? NO_MOONS;
    if (moons !== visibleMoons) {
      for (const moon of visibleMoons) {
        moon.group.visible = false;
        hideTag(moon.tag);
      }
      if (visibleMoons.length) visibleMoons[0].parent.moonOrbits.visible = false;
      visibleMoons = moons;
    }
    if (!moons.length) return;
    const lines = planet.moonOrbits;
    const distance = planet.relative.length();
    const fade = 1 - smoothstep(distance / moonsDistance(planet), 1.05, 1.58);
    lines.visible = nearBody === planet && !transfer && fade > .03;
    if (lines.visible) lines.position.copy(planet.relative);
    for (const moon of moons) {
      const { relative, group, tag, spec, material, inverse } = moon;
      relative.copy(planet.relative).add(moon.offset);
      group.position.copy(relative);
      const point = project(relative);
      moon.depth = point.depth;
      const pixels = spec.radius * height * .5 / (TAN_HALF_FOV * point.depth);
      group.visible = point.depth > 0 && pixels * moon.extent > .23;
      if (group.visible) material.uniforms.eye.value.copy(relative).negate().divideScalar(spec.radius).applyQuaternion(inverse);
      if (lines.visible) {
        if (Math.abs(ephemerisTime - moon.lastOrbitLine) >= 60000) {
          updateMoonOrbit(moon, aim);
          moon.lastOrbitLine = ephemerisTime;
        }
        moon.orbit.material.opacity = .27 * fade;
        showTag(tag, point, fade * (1 - smoothstep(pixels, 8, 35)));
      } else {
        hideTag(tag);
      }
    }
  }

  function frame(time, dt = 0) {
    const distance = Math.exp(logDistance);
    offset.copy(FORWARD).applyQuaternion(view);
    eye.copy(center).addScaledVector(offset, distance);
    camera.quaternion.copy(view);
    camera.updateMatrixWorld();
    inverseView.copy(view).invert();
    orbits.position.copy(eye).negate();
    const showSystem = !opening || (opening.mode !== 'stars' && distance < 100 * AU_M);
    orbits.visible = showSystem && distance > .001 * AU_M;
    const remoteFade = opening ? 1 - smoothstep(distance / AU_M, 24, 100) : 1;
    const orbitOpacity = .29 * smoothstep(distance / AU_M, .001, .034) * remoteFade;
    for (const body of planets) {
      body.orbit.material.opacity = orbitOpacity;
    }

    labelBounds.length = 0;
    setNearBody(focus && focus.position.distanceTo(eye) < localDistance(focus) ? focus : null);

    for (const body of solarBodies) {
      const { group, material, relative, spec, tag, sites, satellites } = body;
      relative.copy(body.position).sub(eye);
      group.position.copy(relative);
      const point = project(relative);
      body.depth = point.depth;
      const pixels = spec.radius * height * .5 / (TAN_HALF_FOV * point.depth);
      group.visible = showSystem && point.depth > 0 && pixels * body.extent > .23;
      if (group.visible) {
        material.uniforms.eye.value.copy(relative).negate().divideScalar(spec.radius).applyQuaternion(body.inverse);
      }
      if (satellites) {
        satellites.group.visible = group.visible && routeBody === body && nearBody === body && pixels > 28;
        if (satellites.group.visible) satellites.update(body, ctx.world()?.presence, width, height, pixels, time, dt);
      }
      if (tag) {
        const planetFade = 1 - smoothstep(pixels, 5, 19);
        showTag(tag, point, !showSystem || transfer || (nearBody && nearBody !== body) ? 0 : planetFade * remoteFade);
      }
      const sizes = material.uniforms.siteSizes.value;
      for (const [i, site] of sites.entries()) {
        const siteOpacity = transfer || nearBody !== body ? 0 : smoothstep(pixels, 32, 68);
        sizes[i] = siteOpacity > 0 ? Math.max(site.radius / spec.radius, clamp(4.8 / pixels, .002, .110)) : 0;
        if (!sizes[i]) {
          hideTag(site.tag);
          continue;
        }
        siteNormal.copy(site.normal).applyQuaternion(group.quaternion);
        const horizon = -siteNormal.dot(relative) / spec.radius - 1;
        aim.copy(relative).addScaledVector(siteNormal, spec.radius);
        showTag(site.tag, project(aim), siteOpacity * smoothstep(horizon, 0, .14), true);
      }
      if (sites.length) material.uniforms.clock.value = time;
    }
    frameMoons(nearBody?.parent ?? nearBody);
    halo.position.copy(bodies.sun.relative);
    const sunGlow = (opening || fitted) ? 22 * TAN_HALF_FOV * bodies.sun.depth / height : 0;
    halo.scale.setScalar(Math.max(SUN_RADIUS * 13, sunGlow));
    halo.visible = showSystem && bodies.sun.depth > 0 && bodies.sun.depth > SUN_RADIUS * 2;
  }

  function distanceLimit() {
    if (!focus) return SUN_RADIUS * 2.7;
    return focus.spec.radius * 1.045;
  }

  function nearestMarker(items, x, y, limit) {
    let closest = null;
    for (const item of items) {
      const separation = Math.hypot(item.tag.x - x, item.tag.y - y);
      if (separation < limit) {
        limit = separation;
        closest = item;
      }
    }
    return closest;
  }

  function focalLength() {
    return height * .5 / TAN_HALF_FOV;
  }

  // The body the view turns about, once the centre has settled on it.
  function pivot() {
    if (flight || transfer || opening || fitted) return null;
    const body = focus ?? bodies.sun;
    return center.equals(body.position) ? body : null;
  }

  function limbRadius(body) {
    const distance = Math.exp(logDistance);
    const radius = body.spec.radius;
    return distance > radius ? focalLength() * radius / Math.sqrt(distance * distance - radius * radius) : Infinity;
  }

  function grip() {
    const body = pivot();
    return body && limbRadius(body) >= GRIP_MIN ? body : null;
  }

  // Where the ray through a pixel meets the pivot's sphere, as a unit vector
  // from the body's centre in the camera's frame. Returns how squarely that
  // ground faces the eye (1 face on), or 0 off the disc and past GRAZE.
  function pick(body, x, y, out) {
    const distance = Math.exp(logDistance);
    const radius = body.spec.radius;
    const px = focalLength();
    ray.set((x - width * .5) / px, (height * .5 - y) / px, -1).normalize();
    const along = -ray.z * distance;
    const root = along * along - distance * distance + radius * radius;
    if (root < 0) return 0;
    out.copy(ray).multiplyScalar(along - Math.sqrt(root));
    out.z += distance;
    out.divideScalar(radius);
    const facing = -out.dot(ray);
    return facing >= GRAZE ? facing : 0;
  }

  function take(body, x, y, wheel = false) {
    if (!pick(body, x, y, hit)) return;
    hold.local.copy(hit).applyQuaternion(view).applyQuaternion(body.inverse);
    Object.assign(hold, { body, wheel, x, y });
  }

  // Turn the view about the body until the held ground is under (x, y).
  // Done straight on the view: easing here would let the ground slide.
  // A zoom asks for a soft hold, which gives way towards the edge.
  function keep(x, y, soft = false) {
    const body = hold.body;
    const facing = pick(body, x, y, hit);
    if (!facing) {
      hold.body = null;
      return;
    }
    held.copy(hold.local).applyQuaternion(body.group.quaternion).applyQuaternion(inverseView.copy(view).invert());
    dragRotation.setFromUnitVectors(hit, held);
    const firm = soft ? smoothstep(facing, ZOOM_GRAZE, ZOOM_FIRM) : 1;
    if (firm < 1) dragRotation.slerp(STILL, 1 - firm);
    view.multiply(dragRotation).normalize();
    wantedView.copy(view);
    // A hold that gave way now has the ground that ended up under the point.
    if (firm < 1) hold.local.copy(hit).applyQuaternion(view).applyQuaternion(body.inverse);
  }

  function zoom(delta, x = width / 2, y = height / 2, id = null) {
    if (flight || transfer || opening || !delta) return;
    fitted = false;
    if (!routeBody && delta < 0 && !focus) {
      focus = bodies[id]?.tag ? bodies[id] : nearestMarker(planets, x, y, 58);
    }
    // Scale the height above the ground, not the distance from the centre,
    // so a step changes the picture by the same share at any height.
    const radius = (focus ?? bodies.sun).spec.radius;
    const low = distanceLimit();
    const altitude = Math.max(Math.exp(wantedLogDistance), low) - radius;
    wantedLogDistance = Math.log(clamp(radius + altitude * Math.exp(delta), low, outerDistance()));
    if (!routeBody && delta > 0 && wantedLogDistance >= Math.log(systemDistance())) focus = null;
    const body = !pointers.size && focus && grip();
    if (body) take(body, x, y, true);
  }

  // Two fingers on a body set the height directly. The eased and the wanted
  // distance move together, so nothing trails the hand.
  function pinch(body, scale) {
    const radius = body.spec.radius;
    const low = distanceLimit();
    const high = outerDistance();
    logDistance = Math.log(clamp(radius + (Math.exp(logDistance) - radius) * scale, low, high));
    wantedLogDistance = Math.log(clamp(radius + (Math.exp(wantedLogDistance) - radius) * scale, low, high));
  }

  // Radians per px for a turn that has no ground to follow. The fixed rate
  // suits a globe at its arrival size, where it equals the mean of a grab
  // across the disc. Closer in the rate follows that mean down.
  function turnRate(body) {
    const fixed = 3.2 / Math.min(width, height);
    if (!body) return fixed;
    const radius = body.spec.radius;
    return Math.min(fixed, Math.acos(Math.min(1, radius / Math.exp(logDistance))) / limbRadius(body));
  }

  function rotate(x, y, direct = false) {
    if (flight || transfer || opening) return;
    fitted = false;
    const speed = turnRate(grip());
    dragAngles.set(-y * speed, -x * speed, 0);
    dragRotation.setFromEuler(dragAngles);
    wantedView.multiply(dragRotation).normalize();
    if (direct) view.multiply(dragRotation).normalize();
  }

  // A drag beside the disc. Motion towards or away from the disc starts at
  // the rate the hold had where it let go and settles to the free rate a
  // little way out, so crossing the edge does not lurch.
  function sweep(body, x, y, dx, dy) {
    const ratio = Math.exp(logDistance) / body.spec.radius;
    const px = focalLength();
    const sine = Math.sqrt(1 - GRAZE * GRAZE) / ratio;
    const cosine = Math.sqrt(1 - sine * sine);
    const edge = px * sine / cosine;
    const edgeRate = (ratio * cosine / GRAZE - 1) * cosine * cosine / px;
    const ox = x - width * .5;
    const oy = y - height * .5;
    const out = Math.hypot(ox, oy);
    const extra = (edgeRate / turnRate(body) - 1) * Math.exp(-Math.max(0, out - edge) / (.12 * edge));
    const radial = out > 0 ? (dx * ox + dy * oy) / (out * out) * extra : 0;
    rotate(dx + ox * radial, dy + oy * radial, true);
  }

  // Fingers are read once a frame, not once an event: the ground they hold
  // moves with the body between events.
  function gesture() {
    if (!pointers.size) {
      touch.key = '';
      return null;
    }
    const [a, b] = [...pointers.values()];
    const key = [...pointers.keys()].join();
    const x = b ? (a.x + b.x) / 2 : a.x;
    const y = b ? (a.y + b.y) / 2 : a.y;
    const spread = b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    if (key !== touch.key) {
      Object.assign(touch, { key, x, y, spread });
      hold.body = null;
    }
    // A lone finger seen for the first time: it holds the ground it came
    // down on. One left over from a pinch holds the ground where it is now.
    touch.landed = !b && a.landed ? a : null;
    a.landed = false;
    if (b) b.landed = false;
    touch.scale = b && touch.spread > 8 && spread > 8 ? touch.spread / spread : 1;
    touch.dx = x - touch.x;
    touch.dy = y - touch.y;
    return Object.assign(touch, { pair: !!b, x, y, spread });
  }

  function clickTag(e) {
    if (transfer || opening || (e.detail > 0 && performance.now() < ignoreClickUntil)) return;
    let id = e.target.closest('button')?.dataset.target;
    if (!id && e.target === ctx.canvas) {
      const site = routeBody && nearestMarker(routeBody.sites, e.clientX, e.clientY, 20);
      const moon = nearestMarker(visibleMoons, e.clientX, e.clientY, 20);
      id = site?.key ?? moon?.id ?? nearestMarker(planets, e.clientX, e.clientY, 20)?.id;
    }
    if (!id) return;
    if (bodies[id]) {
      if (routeBody !== bodies[id]) ctx.nav(bodies[id].hash + routeQuery);
    } else if (routeBody?.sites.includes(regions[id])) {
      void ctx.prewarm(regions[id].hash + routeQuery);
      ctx.nav(regions[id].hash + routeQuery);
    }
  }

  function pointerDown(e) {
    if ((e.target !== ctx.canvas && !ctx.ui.contains(e.target)) || e.button !== 0 || pointers.size >= 2) return;
    if (!pointers.size) {
      const tag = regions[e.target.closest('button')?.dataset.target];
      if (tag && routeBody?.sites.includes(tag)) void ctx.prewarm(tag.hash + routeQuery);
      moved = false;
      ignoreClickUntil = 0;
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, landed: true });
    if (e.target === ctx.canvas) ctx.canvas.setPointerCapture(e.pointerId);
  }

  function pointerMove(e) {
    const point = pointers.get(e.pointerId);
    if (!point) return;
    point.x = e.clientX;
    point.y = e.clientY;
    if (pointers.size === 2 || Math.hypot(e.clientX - point.startX, e.clientY - point.startY) > 5) moved = true;
  }

  function pointerEnd(e) {
    if (!pointers.delete(e.pointerId)) return;
    if (moved) ignoreClickUntil = performance.now() + 350;
  }

  function attachInput() {
    input = new AbortController();
    const options = { signal: input.signal };
    ctx.ui.addEventListener('click', clickTag, options);
    ctx.canvas.addEventListener('click', clickTag, options);
    window.addEventListener('pointerdown', pointerDown, options);
    window.addEventListener('pointermove', pointerMove, options);
    window.addEventListener('pointerup', pointerEnd, options);
    window.addEventListener('pointercancel', pointerEnd, options);
    window.addEventListener('blur', () => pointers.clear(), options);
    window.addEventListener('wheel', (e) => {
      if (e.target !== ctx.canvas && !ctx.ui.contains(e.target)) return;
      e.preventDefault();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1);
      zoom(clamp(delta * .0045, -.91, .91), e.clientX, e.clientY, e.target.closest('button')?.dataset.target);
    }, { ...options, passive: false });
    window.addEventListener('keydown', (e) => {
      if (e.target.closest?.('input, textarea, form, [contenteditable]')) return;
      if (e.key === '+' || e.key === '=') zoom(-.46);
      else if (e.key === '-') zoom(.46);
      else if (e.key === 'ArrowLeft') rotate(21, 0);
      else if (e.key === 'ArrowRight') rotate(-21, 0);
      else if (e.key === 'ArrowUp') rotate(0, 21);
      else if (e.key === 'ArrowDown') rotate(0, -21);
      else return;
      e.preventDefault();
    }, options);
  }

  return {
    scene,
    camera,
    async enter(route, { same = false, opening: openingMode, staged } = {}) {
      const previous = routeBody;
      const query = new URLSearchParams(route.query).toString();
      routeQuery = query ? '?' + query : '';
      const [id, moonId] = route.args;
      const planet = Object.hasOwn(PLANETS, id) ? bodies[id] : null;
      routeBody = planet?.moons?.find((moon) => moon.id === moonId) ?? planet;
      if (!staged) ctx.hud.set({
        crumb: !routeBody ? ['SOL'] : routeBody.parent ? [id.toUpperCase(), routeBody.id.toUpperCase()] : [id.toUpperCase()],
        back: routeBody ? (routeBody.parent?.hash ?? ROOT) + routeQuery : null,
        actions: routeBody?.moons ? [{ label: 'Moons', onClick: () => {
          if (!transfer) startFlight(routeBody, true);
        } }] : [],
      });
      ephemeris(Date.now());
      if (!active && !staged) {
        active = true;
        attachInput();
      }
      if (route.hash === automaticHash) {
        automaticHash = null;
        if (routeBody && previous?.parent === routeBody) startFlight(routeBody, true);
      } else if (!same) {
        flight = null;
        transfer = null;
        opening = null;
        fitted = !routeBody && !openingMode;
        if (fitted) {
          const final = openingFrame();
          setPose(final.center, final.rotation, final.distance);
        } else if (!openingMode) place(routeBody);
      } else if (previous !== routeBody || transfer) {
        startFlight(routeBody, !!routeBody && previous?.parent === routeBody);
      }
      beginOpening(openingMode);
      frame(lastStep);
      if (!staged && (previous !== routeBody || !same) && routeBody?.sites.length) {
        const local = offset.copy(FORWARD).applyQuaternion(planetView(routeBody)).applyQuaternion(routeBody.inverse);
        const nearest = routeBody.sites.reduce((a, b) => a.normal.dot(local) >= b.normal.dot(local) ? a : b);
        void ctx.prewarm(nearest.hash + routeQuery);
      }
    },
    exit() {
      active = false;
      input?.abort();
      pointers.clear();
      hold.body = null;
      for (const body of planets) hideTag(body.tag);
      for (const body of moonBodies) hideTag(body.tag);
      for (const site of Object.values(regions)) hideTag(site.tag);
      automaticHash = null;
      endTransfer(false);
      for (const atlas of Object.values(atlases)) atlas?.dispose();
      opening = null;
      fitted = false;
      flight = null;
    },
    release() { ctx.disposeGraph(scene); ctx.disposeGraph(nearScene); },
    resize(w, h) {
      const priorFit = routeBody ? orbitDistance(routeBody) : systemDistance();
      const priorMoonsFit = routeBody?.moons ? moonsDistance(routeBody) : null;
      fit = null;
      width = w;
      height = h;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      if (active && !flight && !transfer && !fitted && !opening) {
        if (Math.abs(wantedLogDistance - Math.log(priorFit)) < .015) {
          wantedLogDistance = Math.log(routeBody ? orbitDistance(routeBody) : systemDistance());
        } else if (priorMoonsFit && Math.abs(wantedLogDistance - Math.log(priorMoonsFit)) < .015) {
          wantedLogDistance = Math.log(moonsDistance(routeBody));
        }
      }
    },
    open() { beginOpening('approach'); },
    // Read-only measurements of the last drawn frame, for tools/touch.
    probe: {
      state() {
        const body = focus ?? bodies.sun;
        return {
          focus: focus?.id ?? null, route: routeBody?.id ?? null, radius: body.spec.radius,
          distance: Math.exp(logDistance), wanted: Math.exp(wantedLogDistance),
          busy: !!(flight || transfer || opening), fitted, width, height,
        };
      },
      // Body-fixed unit vector of the ground under a pixel, or null off the disc.
      ground(x, y) {
        const body = focus ?? bodies.sun;
        const radius = body.spec.radius;
        const px = height * .5 / TAN_HALF_FOV;
        const ray = new THREE.Vector3((x - width * .5) / px, (height * .5 - y) / px, -1).normalize();
        const middle = body.relative.clone().applyQuaternion(inverseView);
        const along = ray.dot(middle);
        const root = along * along - middle.lengthSq() + radius * radius;
        if (root < 0) return null;
        return ray.multiplyScalar(along - Math.sqrt(root)).sub(middle).divideScalar(radius)
          .applyQuaternion(camera.quaternion).applyQuaternion(body.inverse).toArray();
      },
      // Where a body-fixed unit vector is drawn; front is false over the horizon.
      pixel(local) {
        const body = focus ?? bodies.sun;
        const normal = new THREE.Vector3().fromArray(local).applyQuaternion(body.group.quaternion);
        const point = normal.clone().multiplyScalar(body.spec.radius).add(body.relative);
        const { x, y, depth } = project(point);
        return { x, y, front: depth > 0 && normal.dot(point) < 0 };
      },
    },
    prepareTransfer,
    endTransfer,
    update(dt, time, flightPose) {
      lastStep = time;
      ephemeris(Date.now());
      if (flightPose) setTransfer(...flightPose);
      steer(dt);
      frame(time, dt);
    },
    render(renderer) {
      const oldAutoClear = renderer.autoClear;
      try {
        renderer.autoClear = true;
        // The distant pass can use the wider frustum because the local globe
        // gets its own depth range. Both passes share the rebased eye.
        camera.near = Math.max(1000, Math.exp(logDistance) * .015);
        camera.far = Math.max(WORLD_FAR, eye.length() + 65 * AU_M);
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        if (nearBody) {
          const extent = nearBody.spec.radius * nearBody.extent;
          const distance = nearBody.relative.length();
          const farExtent = nearBody.satellites?.group.visible ? nearBody.satellites.radius : extent;
          camera.near = Math.max(nearBody.spec.radius * .0001, (distance - extent) * .55);
          camera.far = distance + farExtent * 1.1;
          if (nearBody.moonOrbits?.visible) {
            camera.near = Math.min(camera.near, distance * .015);
            camera.far = distance + nearBody.moonExtent * 1.12;
          }
          for (const moon of nearBody.moons ?? NO_MOONS) {
            if (!moon.group.visible) continue;
            const radius = moon.spec.radius * moon.extent;
            camera.near = Math.min(camera.near, Math.max(1, (moon.depth - radius) * .55));
            camera.far = Math.max(camera.far, moon.depth + radius * 1.12);
          }
          camera.updateProjectionMatrix();
          renderer.autoClear = false;
          renderer.clearDepth();
          renderer.render(nearScene, camera);
        }
      } finally {
        renderer.autoClear = oldAutoClear;
      }
    },
  };
}
