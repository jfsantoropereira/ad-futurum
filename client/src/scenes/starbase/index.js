// The Boca Chica launch and production sites, the Mars Factory and the fleet.
import * as THREE from 'three';
import { SITES } from '@shared/constants.js';
import { sunAtEarth } from './sun.js';
import { V } from './kit.js';
import { createGround, COLORS } from './ground.js';
import { createSite, PADS } from './site.js';
import { createFleet } from './starship.js';
import { createFactory, factoryPicker } from './factory.js';
import { createProduction } from './production.js';
import { createCoastLighting } from './lighting.js';
import { createSky, createLights, lightAt } from './sky.js';
import { starbaseDescent } from './descent.js';
import { siteCamera } from '../mars/siteCamera.js';

const HOME = V(-2184, -550, 126);
const VIEW = {
  wide: { az: -0.66, el: 0.195, dist: 2655, fov: 39, drop: 0 },
  tall: { az: -1.11, el: 0.235, dist: 2670, fov: 48, drop: 105 },
};
const LIMIT = { near: 195, far: 5200, elMax: 1.46, floor: 10 };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

export async function create(ctx) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(VIEW.wide.fov, 1, 12, 52000);
  const rig = createCoastLighting();
  const sky = createSky(); scene.add(sky.group);
  ctx.progress(0.15);

  let site, production, factory, fleet, ground, lights, lamps, descent, pickFactory;
  let preparation, released = false, sliceStarted = 0;
  const canvas = ctx.canvas;
  // Leave a frame between buildings, map tiles and fleet setup on prewarm.
  function slice(budget = 0) {
    if (budget && performance.now() - sliceStarted < budget) return null;
    const next = globalThis.scheduler?.yield?.() ?? new Promise((resolve) => setTimeout(resolve, 0));
    return next.then(() => {
      if (released) throw new DOMException('Scene released', 'AbortError');
      sliceStarted = performance.now();
    });
  }

  function prewarm() {
    preparation ??= (async () => {
      await slice();
      site = await createSite(slice);
      await slice();
      production = await createProduction(slice);
      await slice();
      factory = createFactory();
      fleet = await createFleet(slice);
      ctx.progress(.4);
      await slice();
      ground = await createGround({ concrete: [...site.concrete, factory.yard], dark: site.trenchFloor, roads: factory.roads }, rig, slice);
      ctx.progress(.7);
      await slice();
      lights = createLights();
      for (const root of [site.group, production.group, fleet.group, factory.group]) rig.adopt(root);
      scene.add(ground.group, lights.group, site.group, production.group, fleet.group, factory.group, factory.outline);
      lamps = [...site.lamps, ...factory.lamps, ...production.lamps];
      descent = starbaseDescent(camera, TARGET, () => tall ? VIEW.tall : VIEW.wide, floorAt, ground.group);
      pickFactory = factoryPicker(factory.hit, [site.group, production.group, fleet.group], ground.brush);
      await slice();
      const cached = ctx.world?.();
      setShips(shipCount(cached) ?? 0);
      updateWindow(cached, true);
      await slice();
      ctx.progress(1);
    })().catch((err) => { preparation = null; throw err; });
    return preparation;
  }

  // ---- fleet size and launch window, from the server --------------------
  let ships = -1, closesAt = null, clockSkew = 0, worldRequest = 0;
  function setShips(n) {
    n = Math.max(0, Math.round(n));
    if (n === ships) return;
    ships = n; fleet.setCount(n);
    ground.setField(fleet, (x, n) => factory.inside(x, n) || fleet.inside(x, n));
    const allLamps = [...lamps, ...fleet.lamps()];
    lights.setLamps(allLamps);
    rig.setLamps(allLamps);
    rig.invalidate();
  }
  function shipCount(world) {
    const total = Number(world?.ships?.jezero) + Number(world?.ships?.korolev);
    return Number.isFinite(total) ? total : null;
  }
  function updateWindow(world, cached) {
    if (!world) return;
    const c = Date.parse(world.window?.closes_at);
    closesAt = Number.isFinite(c) ? c : null;
    const now = Date.parse(world.now);
    if (!cached && Number.isFinite(now)) clockSkew = now - Date.now();
  }
  async function loadWorld() {
    const request = ++worldRequest;
    let w, cached = false;
    try { w = await ctx.session.get('/api/world'); }
    catch { w = ctx.world?.(); cached = true; }
    if (request !== worldRequest) return;
    setShips(shipCount(w) ?? ships);
    updateWindow(w, cached);
  }

  function countdown() {
    const ms = closesAt - (Date.now() + clockSkew);
    if (closesAt == null || ms <= 0) return undefined;
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return `T-${d}D ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  // ---- real sun ----------------------------------------------------------
  const sunDir = new THREE.Vector3(), seaLight = new THREE.Color(), seaFill = new THREE.Color();
  const sand = new THREE.Color(COLORS.sand);
  let theme = 'light', night = 0, testDate = null, live = false;
  const openFactory = () => ctx.nav('#/factory');
  function setHud() {
    ctx.hud.set({
      theme, crumb: ['EARTH', 'STARBASE'], back: '#/space/earth', sub: countdown(),
      actions: [{ label: 'FACTORY', onClick: openFactory }],
    });
  }
  function relight() {
    const place = SITES.starbase;
    const s = descent.sun(sunAtEarth(place.lat, place.lon, testDate ?? Date.now())), L = lightAt(s.elevation);
    sunDir.set(...s.dir);
    descent.haze(L); // Orbit hand-over
    rig.setEnv(L, sunDir, s.elevation, seaFill.copy(sand).lerp(L.gnd, descent.hazeAmount), descent.nightFill);
    sky.set(L, sunDir);
    night = L.night;
    seaLight.set('#ffe9c9').multiplyScalar(0.74 * smooth(-2, 14, s.elevation))
      .add(seaFill.set('#a1bed8').multiplyScalar(0.52 * (1 - night) + 0.13));
    ground.setLight(seaLight, sunDir);
    const next = s.elevation > 1.5 ? 'light' : 'dark';
    if (next !== theme) { theme = next; if (live) setHud(); }
  }

  // ---- orbit and pan across the two sites -----------------------------
  const orbit = { ...VIEW.wide }, goal = { ...VIEW.wide };
  const TARGET = HOME.clone(), targetGoal = HOME.clone();
  let touched = false, tall = false;
  function applyDefault() { const v = tall ? VIEW.tall : VIEW.wide; Object.assign(goal, { az: v.az, el: v.el, dist: v.dist }); Object.assign(orbit, goal); }
  function bound() {
    goal.dist = clamp(goal.dist, LIMIT.near, LIMIT.far);
    goal.el = clamp(goal.el, Math.asin((LIMIT.floor - TARGET.y) / goal.dist), LIMIT.elMax);
  }
  // The camera may pass over the fleet and the factory but never through
  // them: its lowest height rises smoothly near each.
  const over = (x, z, x0, x1, z0, z1, margin) => 1 - smooth(0, margin, Math.max(x0 - x, x - x1, z0 - z, z - z1));
  function floorAt(x, z) {
    let f = LIMIT.floor;
    if (fleet.count > 0 && fleet.inside(x, -z, 18)) f = Math.max(f, 63);
    for (const pad of PADS) {
      const [e, n] = pad.tower;
      f = Math.max(f, 158 * over(x, z, e - 23, e + 23, -n - 25, -n + 25, 62));
    }
    f = Math.max(f, 125 * over(x, z, -3377, -3120, 1005, 1332, 62));
    const [u, w] = factory.local(x, -z);
    return Math.max(f, 100 * over(u, w, -190, 190, -62, 62, 90));
  }
  function placeCamera() {
    const c = Math.cos(orbit.el);
    camera.position.set(TARGET.x + orbit.dist * Math.sin(orbit.az) * c, TARGET.y + orbit.dist * Math.sin(orbit.el), TARGET.z + orbit.dist * Math.cos(orbit.az) * c);
    camera.position.y = Math.max(camera.position.y, floorAt(camera.position.x, camera.position.z));
    camera.lookAt(TARGET.x, TARGET.y - (tall ? VIEW.tall.drop : 0), TARGET.z);
    descent.place(); // Orbit hand-over
  }

  const overFactory = (e) => pickFactory(e, camera, canvas.getBoundingClientRect());
  function shiftTarget(dx, dz) {
    // An upward drag from the portrait arrival view needs room west of the production site.
    targetGoal.x = clamp(targetGoal.x + dx, -4800, 500);
    targetGoal.z = clamp(targetGoal.z + dz, -750, 1950);
  }
  function pan(dx, dy) {
    const width = Math.tan(camera.fov * Math.PI / 360) * goal.dist * 2 / canvas.clientHeight;
    const x = Math.sin(orbit.az), z = Math.cos(orbit.az);
    shiftTarget((-dx * z - dy * x) * width, (dx * x - dy * z) * width);
    touched = true;
  }
  const controls = siteCamera({
    canvas, hud: ctx.hud.el, camera, tapSlop: 8, tapTime: 600,
    distance: () => orbit.dist, groundHeight: () => 0,
    blocked: () => descent.active,
    begin() {
      // Take over the pose already on screen if the arrow keys were easing it.
      targetGoal.copy(TARGET);
      Object.assign(goal, orbit);
      touched = true;
    },
    change({ scale = 1, turn = 0, dx = 0, dy = 0 }) {
      const k = (tall ? 1.85 : 2.6) / canvas.clientHeight;
      goal.az += turn - dx * k;
      goal.el += dy * k;
      goal.dist *= scale;
      bound();
    },
    shift: shiftTarget,
    place() {
      TARGET.copy(targetGoal);
      Object.assign(orbit, goal);
      placeCamera();
    },
    tap(e) { if (overFactory(e)) openFactory(); },
    hover(e) { canvas.style.cursor = overFactory(e) ? 'pointer' : ''; },
  });
  function onKey(e) {
    const dirs = { ArrowLeft: [55, 0], ArrowRight: [-55, 0], ArrowUp: [0, 55], ArrowDown: [0, -55] };
    const dir = dirs[e.key];
    if (!dir || controls.active || e.altKey || e.ctrlKey || e.metaKey || /input|textarea/i.test(e.target?.tagName)) return;
    e.preventDefault();
    pan(...dir);
  }
  let enterToken = 0, sinceLight = 0, sinceClock = 0, sinceWorld = 0;
  const forward = new THREE.Vector3(), shadowFocus = new THREE.Vector3();
  function activate() {
    if (!live) {
      live = true;
      controls.listen(true);
      window.addEventListener('keydown', onKey);
      loadWorld().then(() => { if (live) ctx.hud.sub(countdown() ?? ''); });
    }
    setHud();
  }

  const api = {
    scene, camera,
    render(renderer) {
      camera.getWorldDirection(forward);
      const range = clamp(camera.position.y / Math.max(0.15, -forward.y), 170, 5200);
      shadowFocus.copy(camera.position).addScaledVector(forward, range);
      shadowFocus.y = 0;
      rig.frame(shadowFocus, clamp(range * 0.66, 200, 3050));
      rig.render(renderer, scene, camera);
    },
    // Orbit hand-over
    orbitSite: () => live ? 'starbase' : null,
    setOrbitCamera(data, amount) { descent?.set(data, amount); sinceLight = Infinity; },
    prewarm,
    activate,
    async enter(route, { same, fromOrbit, staged } = {}) {
      const visit = ++enterToken;
      await prewarm();
      if (visit !== enterToken) return;
      descent.set(fromOrbit ?? null, fromOrbit ? 1 : 0);
      relight();
      if (!same && !touched) applyDefault();
      placeCamera();
      if (!staged) activate();
    },
    exit() {
      enterToken++; worldRequest++;
      descent?.set(null);
      live = false;
      controls.listen(false);
      window.removeEventListener('keydown', onKey);
      controls.reset(); canvas.style.cursor = '';
    },
    release() {
      released = true; worldRequest++;
      // A prewarm may still be between map tiles when this record expires.
      const dispose = () => {
        for (const part of [site, production, factory, fleet, ground, lights]) {
          if (part?.group && !part.group.parent) ctx.disposeGraph(part.group);
        }
        ctx.disposeGraph(scene);
        ground?.disposeMaps();
        rig.dispose();
      };
      if (preparation) void preparation.then(dispose, dispose);
      else dispose();
    },
    update(dt, t) {
      if (!descent) return;
      if ((sinceLight += dt) > 5) { sinceLight = 0; relight(); }
      if (live && (sinceClock += dt) > 1) { sinceClock = 0; const c = countdown(); ctx.hud.sub(c ?? ''); }
      if ((sinceWorld += dt) > 60) { sinceWorld = 0; loadWorld(); }   // new players get their ship while you watch
      const k = 1 - Math.exp(-dt * 9);
      TARGET.lerp(targetGoal, k);
      orbit.az += (goal.az - orbit.az) * k; orbit.el += (goal.el - orbit.el) * k; orbit.dist += (goal.dist - orbit.dist) * k;
      placeCamera();
      sky.follow(camera);
      ground.update(t);
      factory.update(t, night, camera);
      lights.update(night, canvas, camera.fov);
    },
    resize(w, h) {
      const nowTall = w / h < 0.8;
      if (nowTall !== tall) { tall = nowTall; if (!touched) applyDefault(); }
      camera.aspect = w / h; camera.fov = (tall ? VIEW.tall : VIEW.wide).fov; camera.updateProjectionMatrix();
    },
    // For screenshots and tests only: look at another moment. null returns to now.
    debug: {
      setDate(d) { testDate = d == null ? null : new Date(d).getTime(); relight(); },
      setShips, get factoryTarget() { return factory.hit; }, view(az, el, dist) { Object.assign(goal, { az, el, dist }); bound(); Object.assign(orbit, goal); touched = true; placeCamera(); },
    },
  };
  return api;
}
