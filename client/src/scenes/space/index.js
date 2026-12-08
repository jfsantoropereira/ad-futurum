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
import { createRefuelingSystem } from './refueling.js';
import { createTransitSystem, resolveActiveTransits, salvoKey } from './transit.js';
import { followStageAt } from './missionProfile.js';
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
// Ship-follow camera on #/space: the eye stands this share of the Earth-Mars
// distance off the ship, within these bounds, and eases in over FOLLOW_EASE s.
const FOLLOW_SPAN = .17;
const FOLLOW_MIN = .18 * AU_M;
const FOLLOW_MAX = .30 * AU_M;
const FOLLOW_CLOSEST = .015 * AU_M;
const FOLLOW_EASE = 1.9;
// The chase view: behind the ship, looking down the arc towards Mars, raised
// above the ecliptic and turned a little to the side so the hulls show their
// length. A drag adds to these angles; it never fights the tracking.
const CHASE_PITCH = .42;
const CHASE_YAW = .62;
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
  const heroScene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, WORLD_FAR);
  const heroCamera = new THREE.PerspectiveCamera(FOV, 1, .5, 4000);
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
  const refueling = createRefuelingSystem();
  const transit = createTransitSystem(ctx.ui);
  scene.add(transit.solarGroup);
  nearScene.add(refueling.globeGroup, transit.marsApproachGroup);
  heroScene.add(refueling.heroGroup);
  refueling.globeGroup.visible = false;
  refueling.heroGroup.visible = false;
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
  let stagedView = false;
  let demoStartRefMs = Date.now();
  let activeTransits = { items: [], primary: null, hasDemo: false };
  let transitState = { solar: false, approach: false, extent: 0 };
  let refuelActive = false;
  let heroMode = false;
  let heroOverride = null;
  let heroBackdrop = null;
  let hudKey = '';
  const heroOrbit = { yaw: 0, pitch: 0, zoom: 1, wantedYaw: 0, wantedPitch: 0, wantedZoom: 1 };
  // followParam: the route asks to follow (?follow=1). shipFollow: the camera
  // is locked on the ship on #/space (pending until a flight in progress ends).
  let followParam = false;
  const shipFollow = {
    on: false, pending: false, blend: 1, missing: 0,
    from: new THREE.Vector3(), fromLog: 0, fromView: new THREE.Quaternion(), target: new THREE.Vector3(),
    tangent: new THREE.Vector3(), heading: new THREE.Vector3(), eyeDir: new THREE.Vector3(), chase: new THREE.Quaternion(),
    yaw: 0, pitch: 0, wantedYaw: 0, wantedPitch: 0,
  };
  let earthHits = [];
  const followAhead = new THREE.Vector3();
  const followHeading = new THREE.Vector3();

  function resetHeroOrbit() {
    heroOrbit.yaw = heroOrbit.wantedYaw = 0;
    heroOrbit.pitch = heroOrbit.wantedPitch = 0;
    heroOrbit.zoom = heroOrbit.wantedZoom = 1;
  }

  // ---- following a ship ----------------------------------------------------

  /** routeQuery with `patch` applied (null deletes) and a playing demo's clock carried. */
  function queryWith(patch = {}) {
    const params = new URLSearchParams(routeQuery);
    for (const [k, v] of Object.entries(patch)) {
      if (v == null) params.delete(k); else params.set(k, v);
    }
    const flight = params.get('demoFlight');
    const demo = activeTransits.items.find((it) => it.transit.demo && !it.salvoIndex);
    if (flight && /^play/i.test(flight) && demo && !params.has('demoT')) params.set('demoFlight', `play:${demo.state.t.toFixed(1)}`);
    const q = params.toString();
    return q ? '?' + q : '';
  }

  /** Change the address without moving the view (the scene stays as it is). */
  function quietQuery(query) {
    const before = new URLSearchParams(routeQuery).get('demoFlight');
    routeQuery = query;
    if (new URLSearchParams(query).get('demoFlight') !== before) demoStartRefMs = Date.now();
    ctx.replace?.((routeBody?.hash ?? ROOT) + query);
    hudKey = '';
  }

  function followedItem() {
    const id = new URLSearchParams(routeQuery).get('watch');
    const items = activeTransits.items;
    return (id && items.find((it) => String(it.transit.ship_id) === id)) || activeTransits.primary;
  }

  function canFollow() {
    const lead = activeTransits.primary;
    return Boolean(lead && !lead.state.done && (!routeBody || routeBody === bodies.earth || routeBody === bodies.mars));
  }

  function followDistance() {
    const span = bodies.earth.position.distanceTo(bodies.mars.position);
    // Portrait screens are narrow across: stand a little further off.
    return clamp(span * FOLLOW_SPAN, FOLLOW_MIN, FOLLOW_MAX) * Math.max(1, .9 / Math.max(.3, camera.aspect));
  }

  /**
   * Follow the ship of `item` (null: the one on screen first). On the map in
   * cruise the camera locks on here; in any other part of the flight the view
   * goes to the scene that shows it.
   */
  function followShip(item) {
    item ??= followedItem();
    if (!item || item.state.done) return;
    const demo = !!item.transit.demo;
    const query = queryWith({ follow: '1', watch: demo ? null : String(item.transit.ship_id) });
    const { hash } = followStageAt(item.state.t, item.transit.site);
    ctx.nav(hash + query);
  }

  /** Where the ship is now and the chase view of it, into shipFollow. */
  function trackShip(item, dt, snap) {
    if (!item || item.state.done || !transit.helioPoint(item, bodies, shipFollow.target, shipFollow.tangent)) return false;
    // Look along the path, bent towards Mars so the destination is ahead in the frame.
    const ahead = followAhead.copy(bodies.mars.position).sub(shipFollow.target);
    const heading = followHeading.copy(shipFollow.tangent).addScaledVector(ahead.normalize(), .8).setY(0);
    if (heading.lengthSq() < 1e-12) heading.copy(shipFollow.tangent);
    heading.normalize();
    if (snap || shipFollow.heading.lengthSq() < .5) shipFollow.heading.copy(heading);
    else shipFollow.heading.lerp(heading, 1 - Math.exp(-1.5 * dt)).normalize();
    const d = 1 - Math.exp(-12 * dt);
    shipFollow.yaw = snap ? shipFollow.wantedYaw : lerp(shipFollow.yaw, shipFollow.wantedYaw, d);
    shipFollow.pitch = snap ? shipFollow.wantedPitch : lerp(shipFollow.pitch, shipFollow.wantedPitch, d);
    const elevation = clamp(CHASE_PITCH + shipFollow.pitch, -1.25, 1.35);
    const eyeDir = shipFollow.eyeDir.copy(shipFollow.heading).negate().applyAxisAngle(NORTH, CHASE_YAW + shipFollow.yaw)
      .multiplyScalar(Math.cos(elevation)).addScaledVector(NORTH, Math.sin(elevation)).normalize();
    shipFollow.chase.copy(viewRotation(eyeDir, NORTH));
    return true;
  }

  function engageFollow() {
    const item = followedItem();
    Object.assign(shipFollow, { yaw: 0, pitch: 0, wantedYaw: 0, wantedPitch: 0 });
    shipFollow.heading.set(0, 0, 0);
    if (!trackShip(item, 0, true)) return false;
    Object.assign(shipFollow, { on: true, pending: false, blend: 0, missing: 0 });
    shipFollow.from.copy(center);
    shipFollow.fromLog = logDistance;
    shipFollow.fromView.copy(view);
    wantedLogDistance = Math.log(followDistance());
    focus = null;
    fitted = false;
    hold.body = null;
    return true;
  }

  function releaseFollow() {
    shipFollow.on = shipFollow.pending = false;
  }

  /** STOP FOLLOW: back to the Earth-Mars view on the map; the address drops follow=1. */
  function stopFollow() {
    const wasOn = shipFollow.on;
    releaseFollow();
    followParam = false;
    if (wasOn && !routeBody) fitted = true;
    quietQuery(queryWith({ follow: null }));
  }

  // Locked on: the centre rides the ship; a drag turns the view round it, a
  // pinch or the wheel changes the distance, and zooming out past the whole
  // system lets go.
  // A hand on the view during the ease-in steers where it ends (the chase
  // angles and the distance), so nothing jumps and nothing is undone.
  function runShipFollow(dt, fingers, dragging) {
    if (fingers?.pair && fingers.scale !== 1) zoom(Math.log(fingers.scale) * 1.55);
    else if (dragging && !fingers.pair) rotate(fingers.dx, fingers.dy);
    if (!shipFollow.on) return;
    if (trackShip(followedItem(), dt, false)) shipFollow.missing = 0;
    else if ((shipFollow.missing += dt) > 3) {
      releaseFollow();
      return;
    }
    wantedView.copy(shipFollow.chase);
    if (shipFollow.blend < 1) {
      shipFollow.blend = Math.min(1, shipFollow.blend + dt / FOLLOW_EASE);
      const k = ease(shipFollow.blend);
      center.lerpVectors(shipFollow.from, shipFollow.target, ease(shipFollow.blend / .8));
      logDistance = lerp(shipFollow.fromLog, wantedLogDistance, k);
      view.copy(shipFollow.fromView).slerp(wantedView, ease((shipFollow.blend - .1) / .8));
      return;
    }
    center.copy(shipFollow.target);
    const damping = 1 - Math.exp(-12 * dt);
    logDistance = lerp(logDistance, wantedLogDistance, damping);
    view.slerp(wantedView, damping);
  }

  function followZoom(delta) {
    const low = Math.log(FOLLOW_CLOSEST);
    wantedLogDistance = clamp(wantedLogDistance + delta, low, Math.log(outerDistance()));
    if (wantedLogDistance > Math.log(systemDistance() * .9)) {
      // Zoomed out past the system: the map is the player's again.
      releaseFollow();
      followParam = false;
      quietQuery(queryWith({ follow: null }));
    }
  }

  /** Ships drawn on the refuelling globe, for clicks and labels. */
  function globeHits() {
    earthHits.length = 0;
    const lead = activeTransits.primary;
    if (!lead) return earthHits;
    const key = salvoKey(lead);
    const salvo = activeTransits.items
      .filter((it) => salvoKey(it) === key)
      .sort((a, b) => a.salvoIndex - b.salvoIndex);
    for (const { index, point } of refueling.shipPoints()) {
      const p = project(point);
      if (p.depth <= 0) continue;
      const item = salvo[index] ?? lead;
      earthHits.push({ id: String(item.transit.ship_id), x: p.x, y: p.y, item, key, half: 16 });
    }
    return earthHits;
  }

  const heroProj = new THREE.Vector3();
  /** Ships drawn in the close-up Earth refuelling / TMI hero pass, for clicks and labels. */
  function heroHits() {
    earthHits.length = 0;
    const lead = activeTransits.primary;
    if (!lead || !heroBackdrop) return earthHits;
    heroCamera.fov = camera.fov;
    heroCamera.aspect = camera.aspect;
    heroCamera.position.copy(heroBackdrop.heroCameraPos);
    heroCamera.quaternion.copy(heroBackdrop.heroCameraQuat);
    heroCamera.updateProjectionMatrix();
    heroCamera.updateMatrixWorld();
    const key = salvoKey(lead);
    const wings = activeTransits.items
      .filter((it) => salvoKey(it) === key && it !== lead)
      .sort((a, b) => a.salvoIndex - b.salvoIndex);
    for (const { index, point } of refueling.heroShipPoints()) {
      const dist = point.distanceTo(heroCamera.position);
      heroProj.copy(point).project(heroCamera);
      if (heroProj.z < -1 || heroProj.z > 1) continue;
      const x = (heroProj.x * .5 + .5) * width;
      const y = (.5 - heroProj.y * .5) * height;
      const item = index === 0 ? lead : (wings[index - 1] ?? lead);
      const half = clamp(26 * height * .5 / (TAN_HALF_FOV * Math.max(1, dist)), 24, 110);
      earthHits.push({ id: String(item.transit.ship_id), x, y, item, key, half });
    }
    return earthHits;
  }

  function baseHudConfig() {
    const id = routeBody?.parent?.id ?? routeBody?.id;
    const up = (routeBody?.parent?.hash ?? ROOT);
    return {
      crumb: !routeBody ? ['SOL'] : routeBody.parent ? [id.toUpperCase(), routeBody.id.toUpperCase()] : [id.toUpperCase()],
      back: !routeBody ? null : followParam ? () => ctx.nav(up + queryWith({ follow: null })) : up + routeQuery,
      actions: routeBody?.moons ? [{ label: 'Moons', onClick: () => {
        if (!transfer) {
          if (heroMode) {
            heroOverride = false;
            heroMode = false;
            place(routeBody);
          }
          startFlight(routeBody, true);
        }
      } }] : [],
    };
  }

  function canUseHeroMode() {
    const t = activeTransits.primary?.state?.t;
    return Boolean(routeBody === bodies.earth && !transfer && !opening && !flight && Number.isFinite(t) && t >= 45 && t <= 122);
  }

  function computeHeroMode() {
    if (!canUseHeroMode()) return false;
    if (heroOverride !== null) return heroOverride;
    const t = activeTransits.primary.state.t;
    return t >= 65 && t <= 120;
  }

  function toggleHeroMode() {
    if (!canUseHeroMode()) return;
    const next = !heroMode;
    heroOverride = next;
    resetHeroOrbit();
    if (!next) place(bodies.earth);
    heroMode = next;
    syncHud();
  }

  function syncHud() {
    if (stagedView) return;
    const overlay = transit.buildHudOverlay({
      primary: activeTransits.primary,
      items: activeTransits.items,
      routeBody,
      routeQuery,
      heroMode,
      canHeroMode: canUseHeroMode(),
      onToggleHero: toggleHeroMode,
      // The player's own move ends a follow (flightFollow.js never fights it).
      onNav: (hash) => ctx.nav(hash.split('?')[0] + queryWith({ follow: null })),
      follow: { active: followParam, available: canFollow(), onFollow: () => followShip(null), onStop: stopFollow },
    });
    if (!overlay) {
      if (hudKey !== 'base') {
        hudKey = 'base';
        ctx.hud.set(baseHudConfig());
      }
      return;
    }
    if (overlay.key !== hudKey) {
      hudKey = overlay.key;
      const base = baseHudConfig();
      ctx.hud.set({
        ...base,
        sub: overlay.sub,
        stats: overlay.stats,
        actions: [...overlay.actions, ...base.actions].slice(0, 4),
      });
    } else {
      ctx.hud.sub(overlay.sub);
    }
  }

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
    const query = followParam ? queryWith({ follow: null }) : routeQuery;
    automaticHash = (body?.hash ?? ROOT) + query;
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
    if (shipFollow.pending && !routeBody) engageFollow();
    if (shipFollow.on) {
      hold.body = null;
      runShipFollow(dt, fingers, dragging);
      if (shipFollow.on) return;
    }
    if (heroMode) {
      hold.body = null;
      if (fingers?.pair && fingers.scale !== 1) {
        heroOrbit.wantedZoom = clamp(heroOrbit.wantedZoom / fingers.scale, .45, 2.4);
      } else if (dragging && !fingers.pair) {
        heroOrbit.wantedYaw -= fingers.dx * .0055;
        heroOrbit.wantedPitch = clamp(heroOrbit.wantedPitch + fingers.dy * .0045, -.55, .75);
      }
      const d = 1 - Math.exp(-12 * dt);
      heroOrbit.yaw = lerp(heroOrbit.yaw, heroOrbit.wantedYaw, d);
      heroOrbit.pitch = lerp(heroOrbit.pitch, heroOrbit.wantedPitch, d);
      heroOrbit.zoom = lerp(heroOrbit.zoom, heroOrbit.wantedZoom, d);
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
    activeTransits = resolveActiveTransits(ctx, routeQuery, ctx.serverNow?.() ?? Date.now(), demoStartRefMs, Date.now());
    const wasHero = heroMode;
    heroMode = computeHeroMode();
    if (wasHero && !heroMode && routeBody === bodies.earth && !flight && !transfer) place(bodies.earth);

    const distance = Math.exp(logDistance);
    if (heroMode) {
      heroBackdrop = refueling.computeHeroBackdrop(bodies.earth, activeTransits.primary.state, {
        yaw: heroOrbit.yaw,
        pitch: heroOrbit.pitch,
        zoom: heroOrbit.zoom,
        aspect: width / Math.max(1, height),
      });
      eye.copy(bodies.earth.position).add(heroBackdrop.eyeWorldOffset);
      view.copy(heroBackdrop.viewQuat);
      wantedView.copy(view);
    } else {
      heroBackdrop = null;
      offset.copy(FORWARD).applyQuaternion(view);
      eye.copy(center).addScaledVector(offset, distance);
    }
    camera.quaternion.copy(view);
    camera.updateMatrixWorld();
    inverseView.copy(view).invert();
    orbits.position.copy(eye).negate();
    const showSystem = !opening || (opening.mode !== 'stars' && distance < 100 * AU_M);
    orbits.visible = showSystem && !heroMode && distance > .001 * AU_M;
    const remoteFade = opening ? 1 - smoothstep(distance / AU_M, 24, 100) : 1;
    const orbitOpacity = .29 * smoothstep(distance / AU_M, .001, .034) * remoteFade;
    for (const body of planets) {
      body.orbit.material.opacity = orbitOpacity;
    }

    labelBounds.length = 0;
    setNearBody(heroMode ? bodies.earth : (focus && focus.position.distanceTo(eye) < localDistance(focus) ? focus : null));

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
        satellites.group.visible = group.visible && !heroMode && routeBody === body && nearBody === body && pixels > 28;
        if (satellites.group.visible) satellites.update(body, ctx.world()?.presence, width, height, pixels, time, dt);
      }
      if (tag) {
        const planetFade = 1 - smoothstep(pixels, 5, 19);
        showTag(tag, point, !showSystem || transfer || heroMode || (nearBody && nearBody !== body) ? 0 : planetFade * remoteFade);
      }
      const sizes = material.uniforms.siteSizes.value;
      for (const [i, site] of sites.entries()) {
        const siteOpacity = transfer || heroMode || nearBody !== body ? 0 : smoothstep(pixels, 32, 68);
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
    frameMoons(heroMode ? null : (nearBody?.parent ?? nearBody));
    halo.position.copy(bodies.sun.relative);
    const sunGlow = (opening || fitted) ? 22 * TAN_HALF_FOV * bodies.sun.depth / height : 0;
    halo.scale.setScalar(Math.max(SUN_RADIUS * 13, sunGlow));
    halo.visible = showSystem && bodies.sun.depth > 0 && bodies.sun.depth > SUN_RADIUS * 2;

    const lead = activeTransits.primary;
    refuelActive = Boolean(
      nearBody === bodies.earth && routeBody === bodies.earth && !transfer && !opening && !flight
      && lead && lead.state.t >= 43 && lead.state.t <= 127,
    );
    refueling.globeGroup.visible = refuelActive;
    refueling.heroGroup.visible = Boolean(refuelActive && heroMode);
    if (refuelActive) {
      refueling.update({
        t: lead.state.t,
        time,
        dt,
        earthBody: bodies.earth,
        camera,
        viewportHeight: height,
        salvoCount: lead.salvoSize,
        heroActive: heroMode,
      });
    }
    transitState = transit.update({
      extraHits: refuelActive ? (heroMode ? heroHits() : globeHits()) : null,
      focusShips: shipFollow.on,
      items: activeTransits.items,
      bodies,
      camera,
      width,
      height,
      routeBody,
      nearBody,
      labelBounds,
      labels: !opening && !transfer,
      time,
      dt,
    });
    syncHud();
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
    if (shipFollow.on) {
      followZoom(delta);
      return;
    }
    if (heroMode) {
      heroOrbit.wantedZoom = clamp(heroOrbit.wantedZoom * Math.exp(-delta * .65), .45, 2.4);
      return;
    }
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
    if (shipFollow.on) {
      shipFollow.wantedYaw -= x * .0055;
      shipFollow.wantedPitch = clamp(shipFollow.wantedPitch + y * .0045, -1.6, .9);
      return;
    }
    if (heroMode) {
      heroOrbit.wantedYaw -= x * .0055;
      heroOrbit.wantedPitch = clamp(heroOrbit.wantedPitch + y * .0045, -.55, .75);
      return;
    }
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
    const button = e.target.closest('button');
    const shipId = button?.dataset.ship;
    if (shipId) {
      followShip(activeTransits.items.find((it) => String(it.transit.ship_id) === shipId) ?? null);
      return;
    }
    let id = button?.dataset.target;
    if (!id && e.target === ctx.canvas) {
      // A ship within reach wins unless a planet, moon or site mark is nearer.
      const ship = transit.hitShip(e.clientX, e.clientY);
      const reach = ship ? Math.min(20, ship.distance) : 20;
      const site = routeBody && !heroMode && nearestMarker(routeBody.sites, e.clientX, e.clientY, reach);
      const moon = !heroMode && nearestMarker(visibleMoons, e.clientX, e.clientY, reach);
      id = site?.key ?? moon?.id ?? (!heroMode ? nearestMarker(planets, e.clientX, e.clientY, reach)?.id : null);
      if (!id && ship) {
        followShip(ship.item);
        return;
      }
    }
    if (!id) return;
    // Choosing a place is the player's own move: any follow ends here.
    const query = followParam ? queryWith({ follow: null }) : routeQuery;
    if (bodies[id]) {
      if (routeBody !== bodies[id]) {
        releaseFollow();
        ctx.nav(bodies[id].hash + query);
      }
    } else if (routeBody?.sites.includes(regions[id])) {
      void ctx.prewarm(regions[id].hash + query);
      ctx.nav(regions[id].hash + query);
    }
  }

  function hover(e) {
    if (pointers.size || e.pointerType === 'touch') return;
    const over = e.target === ctx.canvas && !transfer && !opening && !!transit.hitShip(e.clientX, e.clientY);
    const cursor = over ? 'pointer' : '';
    if (ctx.canvas.style.cursor !== cursor) ctx.canvas.style.cursor = cursor;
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
    window.addEventListener('pointermove', hover, options);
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
      const previousQuery = routeQuery;
      const query = new URLSearchParams(route.query).toString();
      routeQuery = query ? '?' + query : '';
      stagedView = !!staged;
      if (!same || routeQuery !== previousQuery) {
        demoStartRefMs = Date.now();
        heroOverride = null;
        resetHeroOrbit();
      }
      if (route.query?.watch) void ctx.refreshWorld?.();
      hudKey = '';
      const [id, moonId] = route.args;
      const planet = Object.hasOwn(PLANETS, id) ? bodies[id] : null;
      routeBody = planet?.moons?.find((moon) => moon.id === moonId) ?? planet;
      followParam = route.query?.follow === '1';
      const prevWatch = new URLSearchParams(previousQuery).get('watch');
      const nextWatch = route.query?.watch ?? null;
      if (!followParam || routeBody || staged || (shipFollow.on && prevWatch !== nextWatch)) releaseFollow();
      if (!staged) {
        hudKey = 'base';
        ctx.hud.set(baseHudConfig());
      }
      ephemeris(Date.now());
      if (!active && !staged) {
        active = true;
        attachInput();
      }
      const wasAutomatic = route.hash === automaticHash;
      automaticHash = null;
      if (wasAutomatic) {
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
      } else if (!routeBody && followParam && !transfer) {
        // Into the map on a follow: ease straight from here onto the ship.
        flight = null;
        if (!shipFollow.on) shipFollow.pending = true;
      } else if (previous !== routeBody || transfer) {
        heroOverride = null;
        resetHeroOrbit();
        startFlight(routeBody, !!routeBody && previous?.parent === routeBody);
      }
      if (followParam && !routeBody && !staged && !shipFollow.on) shipFollow.pending = true;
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
      stagedView = false;
      input?.abort();
      pointers.clear();
      hold.body = null;
      for (const body of planets) hideTag(body.tag);
      for (const body of moonBodies) hideTag(body.tag);
      for (const site of Object.values(regions)) hideTag(site.tag);
      transit.hide();
      refueling.globeGroup.visible = false;
      refueling.heroGroup.visible = false;
      refuelActive = false;
      heroMode = false;
      heroOverride = null;
      heroBackdrop = null;
      hudKey = '';
      automaticHash = null;
      endTransfer(false);
      releaseFollow();
      followParam = false;
      ctx.canvas.style.cursor = '';
      opening = null;
      fitted = false;
      flight = null;
    },
    release() {
      // The planet maps outlive exit(): a scene kept warm for the next visit
      // (a follow passes through here several times) must keep its globes.
      for (const atlas of Object.values(atlases)) atlas?.dispose();
      refueling.dispose();
      transit.dispose();
      ctx.disposeGraph(heroScene);
      ctx.disposeGraph(scene);
      ctx.disposeGraph(nearScene);
    },
    resize(w, h) {
      const priorFit = routeBody ? orbitDistance(routeBody) : systemDistance();
      const priorMoonsFit = routeBody?.moons ? moonsDistance(routeBody) : null;
      fit = null;
      width = w;
      height = h;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      heroCamera.aspect = w / h;
      heroCamera.updateProjectionMatrix();
      if (active && !flight && !transfer && !fitted && !opening && !shipFollow.on) {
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
          heroMode, refuelActive,
          follow: followParam, shipFollow: shipFollow.on, followPending: shipFollow.pending, followBlend: shipFollow.blend,
          center: center.toArray(), ship: shipFollow.on ? shipFollow.target.toArray() : null,
          transitPhase: activeTransits.primary?.state?.subphase ?? null,
          transitT: activeTransits.primary?.state?.t ?? null,
          transitShips: activeTransits.items.length,
        };
      },
      // Ships drawn last frame, in CSS px: [{ id, x, y }].
      ships: () => transit.shipHits(),
      view: () => view.toArray(),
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
        camera.near = heroMode
          ? Math.max(1000, bodies.earth.spec.radius * .05)
          : Math.max(1000, Math.exp(logDistance) * .015);
        camera.far = Math.max(WORLD_FAR, eye.length() + 65 * AU_M);
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        if (nearBody) {
          const extent = nearBody.spec.radius * nearBody.extent;
          const distance = nearBody.relative.length();
          const farExtent = nearBody.satellites?.group.visible ? nearBody.satellites.radius : extent;
          camera.near = Math.max(nearBody.spec.radius * .0001, (distance - extent) * .55);
          camera.far = distance + farExtent * 1.1;
          if (refuelActive && nearBody === bodies.earth) {
            const refuelExtent = nearBody.spec.radius * 2.4;
            camera.near = Math.min(camera.near, heroMode ? nearBody.spec.radius * .008 : Math.max(1000, (distance - refuelExtent) * .45));
            camera.far = Math.max(camera.far, distance + refuelExtent * 1.15);
          }
          if (transitState.approach && nearBody === bodies.mars) {
            const ext = transitState.extent;
            camera.near = Math.min(camera.near, Math.max(1, (distance - ext) * .55));
            camera.far = Math.max(camera.far, distance + ext * 1.15);
          }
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
        if (refuelActive && heroMode && heroBackdrop) {
          heroCamera.fov = camera.fov;
          heroCamera.aspect = camera.aspect;
          heroCamera.position.copy(heroBackdrop.heroCameraPos);
          heroCamera.quaternion.copy(heroBackdrop.heroCameraQuat);
          heroCamera.updateProjectionMatrix();
          heroCamera.updateMatrixWorld();
          renderer.autoClear = false;
          renderer.clearDepth();
          renderer.render(heroScene, heroCamera);
        }
      } finally {
        renderer.autoClear = oldAutoClear;
      }
    },
  };
}
