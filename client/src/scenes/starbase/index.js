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
import { createLaunchAnim, launchPhase, LAUNCH_END } from './launchAnim.js';
import { evaluateTransit, demoTransitFromQuery, TRANSIT_DEFAULT_S } from '../space/missionProfile.js';

const HOME = V(-2184, -550, 126);
const VIEW = {
  wide: { az: -0.66, el: 0.195, dist: 2655, fov: 39, drop: 0 },
  tall: { az: -1.11, el: 0.235, dist: 2670, fov: 48, drop: 105 },
};
const LIMIT = { near: 195, far: 5200, elMax: 1.46, floor: 10 };
const NEAR = 12;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

export async function create(ctx) {
  const scene = new THREE.Scene();
  // Far enough for a booster 97 km up and the limb beyond it; the near plane
  // backs off as the camera climbs (placeCamera) so depth stays fine-grained.
  const camera = new THREE.PerspectiveCamera(VIEW.wide.fov, 1, NEAR, 650000);
  const rig = createCoastLighting();
  const sky = createSky(); scene.add(sky.group);
  ctx.progress(0.15);

  let site, production, factory, fleet, ground, lights, lamps, descent, pickFactory, launch;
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
      launch = createLaunchAnim({ site, rig, parent: scene, onLamps(list) {
        // No flame light near the ground before or after: keep the lamp grid.
        if (!list.length && !flightLamps.length) return;
        flightLamps = list; rig.setLamps([...baseLamps, ...flightLamps]);
      } });
      await slice();
      const cached = ctx.world?.();
      takeTransits(cached);
      setShips(shipCount(cached) ?? 0);
      updateWindow(cached, true);
      await slice();
      shadowHome.copy(site.pads[0].mountWorld).lerp(site.pads[1].mountWorld, 0.5).setY(0);
      ctx.progress(1);
    })().catch((err) => { preparation = null; throw err; });
    return preparation;
  }

  // ---- fleet size and launch window, from the server --------------------
  let ships = -1, closesAt = null, clockSkew = 0, clockSynced = false, worldRequest = 0;
  let baseLamps = [], flightLamps = [];
  function setShips(n) {
    n = Math.max(0, Math.round(n));
    if (n === ships) return;
    ships = n; fleet.setCount(n);
    ground.setField(fleet, (x, n) => factory.inside(x, n) || fleet.inside(x, n));
    const allLamps = [...lamps, ...fleet.lamps()];
    baseLamps = allLamps;
    lights.setLamps(allLamps);
    rig.setLamps([...allLamps, ...flightLamps]);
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
    if (!cached && Number.isFinite(now)) {
      clockSkew = now - Date.now();
      clockSynced = true;
    }
  }
  const serverNow = () => (clockSynced ? Date.now() + clockSkew : (ctx.serverNow?.() ?? Date.now()));
  async function loadWorld() {
    const request = ++worldRequest;
    let w, cached = false;
    try { w = await ctx.session.get('/api/world'); }
    catch { w = ctx.world?.(); cached = true; }
    if (request !== worldRequest) return;
    setShips(shipCount(w) ?? ships);
    updateWindow(w, cached);
    takeTransits(w);
  }

  // ---- flights: live transits, or a demo from the URL ---------------------
  // ?demoFlight=<s|name> plays or freezes a demo; ?demoT=<s> freezes it at that second.
  let transits = [], demoQuery = null, demoT = null, demoStart = 0, watchId = null, follow = false, missionT = null;
  function takeTransits(world) { if (Array.isArray(world?.transits)) transits = world.transits; }
  function demoTransit(now) {
    if (!demoQuery) return null;
    const q = demoT != null && !demoQuery.demoFlight ? { ...demoQuery, demoFlight: String(demoT) } : demoQuery;
    const tr = demoTransitFromQuery(q, now, demoStart);
    if (tr && demoT != null) {
      tr.launched_at_ms = now - demoT * 1000;
      tr.lands_at_ms = tr.launched_at_ms + TRANSIT_DEFAULT_S * 1000;
      tr.frozen = true;
    }
    return tr;
  }
  /** Mission seconds of the flight to show at Starbase now, or null. */
  function flightTime() {
    const now = Date.now();
    const demo = demoTransit(now);
    if (demo) return evaluateTransit(demo, now)?.t ?? null;
    let best = null, bestAt = -Infinity;
    const live = serverNow();
    if (watchId) {
      const watched = transits.find((tr) => String(tr?.ship_id) === watchId);
      if (watched) {
        const s = evaluateTransit(watched, live);
        const launched = Number(watched.launched_at_ms ?? Date.parse(watched.launched_at));
        if (s && live - launched >= -5000 && s.t <= LAUNCH_END) return s.t;
      }
    }
    for (const tr of transits) {
      const s = evaluateTransit(tr, live);
      if (!s) continue;
      const launched = Number(tr.launched_at_ms ?? Date.parse(tr.launched_at));
      if (live - launched < -5000 || s.t > LAUNCH_END || launched <= bestAt) continue;
      best = s; bestAt = launched;
    }
    return best ? best.t : null;
  }
  const clock = (t) => { const s = Math.max(0, Math.floor(t + 1e-3)); return `T+${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const height = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} M` : `${(m / 1000).toFixed(1)} KM`);
  function telemetry() {
    if (missionT == null) return null;
    const alt = launch.altitude(missionT);
    return [launchPhase(missionT), alt >= 5 ? height(alt) : null, clock(missionT)].filter(Boolean).join(' · ');
  }

  function countdown() {
    const ms = closesAt - serverNow();
    if (closesAt == null || ms <= 0) return undefined;
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return `T-${d}D ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  // ---- real sun ----------------------------------------------------------
  const sunDir = new THREE.Vector3(), seaLight = new THREE.Color(), seaFill = new THREE.Color();
  const sand = new THREE.Color(COLORS.sand);
  let theme = 'light', sunTheme = 'light', skyKm = 0, night = 0, testDate = null, atDate = null, live = false, hudKey = '';
  const openFactory = () => ctx.nav('#/factory');
  function watch() { follow = true; touched = false; setHud(); }
  function wide() {
    follow = false; touched = false;
    ctx.stopFollow?.();
    targetGoal.copy(HOME);
    const v = tall ? VIEW.tall : VIEW.wide; Object.assign(goal, { az: v.az, el: v.el, dist: v.dist });
    setHud();
  }
  function setHud() {
    const flying = missionT != null;
    const actions = [{ label: 'FACTORY', onClick: openFactory }];
    if (flying) actions.unshift(follow && !touched ? { label: 'WIDE VIEW', onClick: wide } : { label: 'WATCH LAUNCH', onClick: watch });
    hudKey = `${flying}|${follow && !touched}`;
    ctx.hud.set({
      theme, crumb: ['EARTH', 'STARBASE'], back: '#/space/earth', sub: telemetry() ?? countdown(),
      actions,
    });
  }
  function relight() {
    const place = SITES.starbase;
    const s = descent.sun(sunAtEarth(place.lat, place.lon, testDate ?? atDate ?? Date.now())), L = lightAt(s.elevation);
    sunDir.set(...s.dir);
    descent.haze(L); // Orbit hand-over
    rig.setEnv(L, sunDir, s.elevation, seaFill.copy(sand).lerp(L.gnd, descent.hazeAmount), descent.nightFill);
    sky.set(L, sunDir);
    launch.setEnv({ sunDir, L });
    night = L.night;
    seaLight.set('#ffe9c9').multiplyScalar(0.74 * smooth(-2, 14, s.elevation))
      .add(seaFill.set('#a1bed8').multiplyScalar(0.52 * (1 - night) + 0.13));
    ground.setLight(seaLight, sunDir);
    sunTheme = s.elevation > 1.5 ? 'light' : 'dark';
    pickTheme();
  }

  // Dark ink on a dark sky: up with a flight the sky is black by day too.
  function pickTheme() {
    const next = sunTheme === 'dark' || skyKm > 22 ? 'dark' : 'light';
    if (next !== theme) { theme = next; if (live) setHud(); }
  }

  // ---- orbit and pan across the two sites -----------------------------
  const orbit = { ...VIEW.wide }, goal = { ...VIEW.wide };
  const TARGET = HOME.clone(), targetGoal = HOME.clone();
  let touched = false, tall = false, framed = false, drop = 1;
  function applyDefault() { const v = tall ? VIEW.tall : VIEW.wide; Object.assign(goal, { az: v.az, el: v.el, dist: v.dist }); Object.assign(orbit, goal); }
  function bound() {
    goal.dist = clamp(goal.dist, LIMIT.near, LIMIT.far);
    goal.el = clamp(goal.el, Math.asin(clamp((LIMIT.floor - TARGET.y) / goal.dist, -1, 1)), LIMIT.elMax);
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
    camera.lookAt(TARGET.x, TARGET.y - (tall ? VIEW.tall.drop * drop : 0), TARGET.z);
    descent.place(); // Orbit hand-over
    // Following a flight to 97 km: the near plane backs off with height.
    const near = descent.active ? NEAR : NEAR + 30 * smooth(2000, 30000, camera.position.y);
    if (Math.abs(camera.near - near) > 0.05) { camera.near = near; camera.updateProjectionMatrix(); }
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
    ctx.stopFollow?.();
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
      ctx.stopFollow?.();
      if (framed) { framed = false; setHud(); }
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
  const forward = new THREE.Vector3(), shadowFocus = new THREE.Vector3(), trackOff = new THREE.Vector3();
  // Where shadows stay while the camera is up with a flight: the two pads.
  const shadowHome = new THREE.Vector3();
  function activate() {
    if (!live) {
      live = true;
      controls.listen(true);
      window.addEventListener('keydown', onKey);
      loadWorld().then(() => { if (live) ctx.hud.sub(telemetry() ?? countdown() ?? ''); });
    }
    setHud();
  }

  /** ?demoFlight, ?demoT, ?watch and ?at from the route. */
  function readQuery(q) {
    const hasDemo = q.demoFlight != null && q.demoFlight !== '' || q.demoT != null;
    const n = Number(q.demoT);
    demoT = q.demoT != null && q.demoT !== '' && Number.isFinite(n) ? clamp(n, 0, TRANSIT_DEFAULT_S) : null;
    if (hasDemo && (!demoQuery || demoQuery.demoFlight !== q.demoFlight || demoQuery.demoT !== q.demoT)) demoStart = Date.now();
    demoQuery = hasDemo ? { ...q } : null;
    watchId = q.watch != null && String(q.watch).trim() !== '' ? String(q.watch).trim() : null;
    // ?at=<0..24>: that local solar hour at Starbase today, for day and night captures.
    const hour = Number(q.at);
    if (q.at != null && q.at !== '' && Number.isFinite(hour)) {
      const day = new Date(); day.setUTCHours(0, 0, 0, 0);
      const utc = ((hour - SITES.starbase.lon / 15) % 24 + 24) % 24;
      atDate = day.getTime() + utc * 3600e3;
    } else atDate = null;
  }
  /**
   * Advances the flight and, while it is framed, points the camera goal at
   * the beat on screen. Returns the camera easing factor for this frame.
   */
  function step(dt, snap) {
    missionT = flightTime();
    launch.update(missionT, performance.now() / 1000);
    const wasFramed = framed;
    framed = launch.active && follow && !touched && !descent.active;
    drop += ((framed ? 0 : 1) - drop) * (snap ? 1 : 1 - Math.exp(-dt * 3));
    if (framed) {
      const s = launch.framing(missionT, tall);
      targetGoal.copy(s.target);
      // Shortest way round to the shot's azimuth.
      goal.az = orbit.az + Math.atan2(Math.sin(s.az - orbit.az), Math.cos(s.az - orbit.az));
      goal.el = s.el; goal.dist = s.dist;
      // A flight moves kilometres a second: the target is held on it
      // exactly and only the offset from where the camera was eases out.
      if (!wasFramed) trackOff.copy(TARGET).sub(targetGoal);
      if (snap || !wasFramed && dt === 0) { TARGET.copy(targetGoal); trackOff.set(0, 0, 0); Object.assign(orbit, goal); }
    } else if (wasFramed && !touched) {
      // The flight is over: back to the whole site.
      targetGoal.copy(HOME);
      const v = tall ? VIEW.tall : VIEW.wide; Object.assign(goal, { az: v.az, el: v.el, dist: v.dist });
    }
    if (live && hudKey !== `${missionT != null}|${follow && !touched}`) setHud();
    else if (live && missionT != null) ctx.hud.sub(telemetry());
    return framed ? 1 - Math.exp(-dt * 5) : 1 - Math.exp(-dt * 9);
  }

  const api = {
    scene, camera,
    render(renderer) {
      if (camera.position.y > 2500 && !descent.active) {
        // Up with a flight, looking across at 70 km: nothing on the ground
        // is near enough to show a shadow, so the map stays on the pads.
        rig.frame(shadowHome, 1200);
      } else {
        camera.getWorldDirection(forward);
        const range = clamp(camera.position.y / Math.max(0.15, -forward.y), 170, 5200);
        shadowFocus.copy(camera.position).addScaledVector(forward, range);
        shadowFocus.y = 0;
        rig.frame(shadowFocus, clamp(range * 0.66, 200, 3050));
      }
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
      readQuery(route?.query ?? {});
      relight();
      if (!same && !touched) applyDefault();
      if (demoQuery || watchId) { touched = false; follow = true; }
      if (watchId) { takeTransits(ctx.world?.()); void loadWorld(); }
      step(0, true);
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
        launch?.dispose();
        rig.dispose();
      };
      if (preparation) void preparation.then(dispose, dispose);
      else dispose();
    },
    update(dt, t) {
      if (!descent) return;
      if ((sinceLight += dt) > 5) { sinceLight = 0; relight(); }
      if (live && (sinceClock += dt) > 1) {
        sinceClock = 0;
        if (!transits.length) takeTransits(ctx.world?.());
        ctx.hud.sub(telemetry() ?? countdown() ?? '');
      }
      if ((sinceWorld += dt) > 60) { sinceWorld = 0; loadWorld(); }   // new players get their ship while you watch
      const k = step(dt, false);
      if (framed) { trackOff.multiplyScalar(1 - k); TARGET.copy(targetGoal).add(trackOff); }
      else TARGET.lerp(targetGoal, k);
      orbit.az += (goal.az - orbit.az) * k; orbit.el += (goal.el - orbit.el) * k; orbit.dist += (goal.dist - orbit.dist) * k;
      placeCamera();
      // The sky and haze answer to the camera's height (not during the
      // orbit hand-over, which brings its own air).
      const altKm = descent.active ? 0 : Math.max(0, camera.position.y - 400) / 1000;
      sky.follow(camera, altKm);
      rig.setAltitude(altKm);
      if ((skyKm > 22) !== (altKm > 22)) { skyKm = altKm; pickTheme(); } else skyKm = altKm;
      ground.update(t);
      factory.update(t, night, camera);
      lights.update(night, canvas, camera.fov);
    },
    resize(w, h) {
      const nowTall = w / h < 0.8;
      if (nowTall !== tall) { tall = nowTall; if (!touched && !framed) applyDefault(); }
      camera.aspect = w / h; camera.fov = (tall ? VIEW.tall : VIEW.wide).fov; camera.updateProjectionMatrix();
    },
    // For screenshots and tests only: look at another moment. null returns to now.
    debug: {
      setDate(d) { testDate = d == null ? null : new Date(d).getTime(); relight(); },
      setShips, get factoryTarget() { return factory.hit; },
      get launchAnim() { return launch; },
      get lightStats() { return rig.stats; },
      get missionT() { return missionT; },
      setTransits(list) { transits = Array.isArray(list) ? list : []; },
      /** Freeze the flight at mission second sec (null: back to the URL or live). */
      setDemoT(sec) {
        demoT = sec == null ? null : clamp(Number(sec) || 0, 0, TRANSIT_DEFAULT_S);
        if (demoT != null && !demoQuery) { demoQuery = {}; demoStart = Date.now(); }
        if (demoT == null && demoQuery && !demoQuery.demoFlight) demoQuery = null;
        if (demoT != null) { follow = true; touched = false; }
        step(0, true); placeCamera();
      }, view(az, el, dist) { Object.assign(goal, { az, el, dist }); bound(); Object.assign(orbit, goal); touched = true; placeCamera(); },
    },
  };
  return api;
}
