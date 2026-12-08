// App shell: one canvas, one renderer, a router and the HUD.
// Scenes live in src/scenes/<name>/index.js and follow docs/ARCHITECTURE.md.
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import './ui/style.css';
import * as THREE from 'three';
import { createHud } from './ui/hud.js';
import { createAccountForm } from './ui/account.js';
import { createSession } from './session.js';
import { createCrossing, crossingFor, renderScene } from './scenes/space/crossing.js';
import { createFlightFollow } from './flightFollow.js';

const loaders = {
  space: () => import('./scenes/space/index.js'),
  starbase: () => import('./scenes/starbase/index.js'),
  factory: () => import('./scenes/factory/index.js'),
  mars: () => import('./scenes/mars/index.js'),
  proving: () => import('./scenes/proving/index.js'),
};
const DEFAULT_ROUTE = '#/space';

const canvas = document.getElementById('gl');
const uiRoot = document.getElementById('ui');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
// Pixel ratio. A phone draws at most 1.35 device pixels to a CSS pixel (its panel is too dense for more to be
// seen, and every pixel is paid for in fill), a desktop at most 2. Either steps down a rung while frames run
// long and back up once they have room again: paceDpr, below.
const isMobile = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
const DPR = isMobile
  ? { most: 1.35, rungs: [1, 1.15, 1.35], downMs: 28, upMs: 18 }
  // (Up at 18 ms, not less: a 60 Hz screen hands out frames 16.7 ms apart however little each one costs.)
  : { most: 2, rungs: [1, 1.25, 1.5, 1.75, 2], downMs: 26, upMs: 18 };
const DPR_DOWN_HOLD_MS = 1500, DPR_DOWN_GAP_MS = 3000, DPR_UP_GAP_MS = 5000;
const dpr = { rungs: [], i: 0, max: 1, ema: 0, over: 0, under: 0, upHold: 3000, changedAt: performance.now(), upAt: -1e9, stepDowns: 0, stepUps: 0 };
/** The rungs for this screen: 1 (or less, on a screen of fewer pixels than that) up to its own ratio or the cap. */
function setDprRungs() {
  const max = Math.min(window.devicePixelRatio || 1, DPR.most), min = Math.min(1, max);
  if (dpr.rungs.length && max === dpr.max) return false;
  const cur = dpr.rungs.length ? renderer.getPixelRatio() : max;
  dpr.max = max;
  dpr.rungs = [...new Set([min, max, ...DPR.rungs.filter((r) => r > min && r < max)])].sort((a, b) => a - b);
  // (The rung at or below the ratio in use: a screen that changed does not start a climb or a fall.)
  dpr.i = 0;
  for (let k = 0; k < dpr.rungs.length; k++) if (dpr.rungs[k] <= cur + 1e-6) dpr.i = k;
  renderer.setPixelRatio(dpr.rungs[dpr.i]);
  return true;
}
setDprRungs();
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.setClearColor('#0b0d14');

const session = createSession();
const layers = document.createElement('div'); layers.className = 'layer'; uiRoot.append(layers);
const hud = createHud(uiRoot, { onAccount: () => showLogin(true), onBack: back, onProving: () => nav('#/proving') });
const veil = document.createElement('div'); veil.id = 'veil'; document.body.append(veil);

// Presence: tell the server this tab is watching, and keep the latest world
// state (season window, ship counts, who is here) for any scene that wants it.
const viewerId = (() => {
  try { let v = sessionStorage.getItem('adf.viewer'); if (!v) { v = crypto.randomUUID().replace(/-/g, ''); sessionStorage.setItem('adf.viewer', v); } return v; }
  catch { return Math.random().toString(36).slice(2).padEnd(12, '0'); }
})();
let world = null, clockSkewMs = 0;
function syncServerClock(payload, response = null) {
  const fromBody = Date.parse(payload?.now);
  const fromHeader = response ? Date.parse(response.headers?.get?.('date')) : NaN;
  const serverMs = Number.isFinite(fromBody) ? fromBody : fromHeader;
  if (Number.isFinite(serverMs)) clockSkewMs = serverMs - Date.now();
}
async function beat(force = false) {
  if (!force && document.hidden) return world;
  void session.refresh();
  try {
    const r = await fetch('/api/presence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: viewerId }) });
    if (r.ok) {
      world = await r.json();
      syncServerClock(world, r);
    }
  } catch { /* offline: keep the last known world */ }
  return world;
}
beat(); setInterval(() => beat(), 30000);
document.addEventListener('visibilitychange', () => beat());

// The page itself stays put under the fingers: it is never zoomed, pulled or
// bounced, whatever the browser. iOS Safari and in-app browsers ignore
// user-scalable=no, and older ones the overscroll rule in style.css.
//   - Safari's own gesture events (a pinch on the page) are refused.
//   - A second finger never moves the page; one finger moves it only inside a
//     text field or a list that can scroll, and not past that list's end
//     (which would pull the page behind it).
// Only touchmove is refused, never touchstart or touchend: taps and clicks,
// text selection, the scenes' pointer events and the browser's edge swipe
// back are as they were. A finger that wavers on a button is left alone too
// (the page cannot pan from there: style.css), so a tap there is always a tap.
{
  const refuse = (e) => { if (e.cancelable) e.preventDefault(); };
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(type, refuse, { passive: false });
  const TEXT = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]', PRESSED = 'button, a[href], label';
  // own: the finger is on a field or a button, and is that thing's alone. list: it is in a list that scrolls.
  let own = false, list = null, startY = 0;
  /** The nearest thing round an element that scrolls up and down, or null. */
  const scroller = (el) => {
    for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight + 1) continue;
      const flow = getComputedStyle(el).overflowY;
      if (flow === 'auto' || flow === 'scroll') return el;
    }
    return null;
  };
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const el = e.target instanceof Element ? e.target : null;
    own = !!el?.closest(TEXT);
    list = own ? null : scroller(el);
    if (!own && !list) own = !!el?.closest(PRESSED);
    startY = e.touches[0].clientY;
  }, { passive: true, capture: true });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1) { refuse(e); return; }
    if (own) return;
    if (!list) { refuse(e); return; }
    const dy = e.touches[0].clientY - startY;
    const top = list.scrollTop <= 0, end = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
    if (dy > 0 && top || dy < 0 && end) refuse(e);
  }, { passive: false, capture: true });
}

const scenes = new Map();
const RELEASE_AFTER = 180000;
let useOrder = 0;
let activeRecord = null;
let loadingRecord = null;
let active = null, activeName = null, activeRoute = null, navToken = 0;
let crossing = null, incoming = null;
let transitionInput = null;
let restoreStallHud = null;
const state = { ready: false, route: null, renderer, session, get scene() { return active; } };
window.__adf = state;
// Follow a flight across scenes (?follow=1): see flightFollow.js.
let popNav = false;
const director = createFlightFollow({
  nav, prewarm, parse: parseRoute,
  replace(hash) {
    replaceRoute(hash);
    if (activeRecord && parseRoute(hash).name === activeName) activeRoute = state.route;
  },
  route: () => state.route,
  busy: () => !!crossing || !!incoming || !!restoreStallHud || !state.ready,
  world: () => world,
  serverNow: () => Date.now() + clockSkewMs,
  refreshWorld: () => beat(true),
});
state.follow = director;
/** End a follow without moving the view: the address loses follow=1. */
function stopFollow() {
  const hash = director.stop(state.route);
  if (hash) {
    replaceRoute(hash);
    if (activeRecord && parseRoute(hash).name === activeName) activeRoute = state.route;
  }
}

function parseRoute(hash) {
  const raw = (hash || '').replace(/^#\/?/, '');
  const [path, qs = ''] = raw.split('?');
  const seg = path.split('/').filter(Boolean);
  return { name: seg[0] || '', args: seg.slice(1), query: Object.fromEntries(new URLSearchParams(qs)), hash: '#/' + raw };
}
function replaceRoute(hash) {
  history.replaceState({ ...(history.state && typeof history.state === 'object' ? history.state : {}), adfVisited: true }, '', hash);
  state.route = parseRoute(location.hash);
}

function nav(hash) {
  if (location.hash !== hash) history.pushState({ adfPrevious: location.hash, adfVisited: true }, '', hash);
  void go();
}

function back(hash) {
  if ((crossing || restoreStallHud) && activeRoute) hash = activeRoute.hash;
  const route = parseRoute(location.hash);
  if (hash === '#/factory' && route.name === 'mars') {
    const id = route.query.test ?? route.query.file?.split('/').at(-1)?.replace(/\.json$/, '');
    if (id) hash += '/' + encodeURIComponent(id);
  }
  if (canReturnTo(hash)) history.back();
  else if (hash !== location.hash) {
    replaceRoute(hash);
    void go();
  }
}
state.nav = nav;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function disposeGraph(graph) {
  const resources = new Set();
  graph.traverse((obj) => {
    if (obj.isInstancedMesh) obj.dispose();
    if (obj.geometry) resources.add(obj.geometry);
    for (const material of [obj.material].flat()) {
      if (!material) continue;
      if (material.map) resources.add(material.map);
      resources.add(material);
    }
  });
  for (const resource of resources) resource.dispose();
}

function sceneRecord(name) {
  if (scenes.has(name)) return scenes.get(name);
  const ui = document.createElement('div');
  ui.className = 'layer';
  ui.hidden = true;
  layers.append(ui);
  const record = { name, ui, progress: 0, idle: Date.now(), order: ++useOrder };
  scenes.set(name, record);
  const ctx = {
    renderer, canvas, ui, hud, session, nav, prewarm, disposeGraph, login: () => showLogin(true), play: () => showLogin(true, { play: true }), world: () => world, serverNow: () => Date.now() + clockSkewMs, refreshWorld: () => beat(true),
    following: () => director.active, stopFollow,
    replace(hash) {
      if (record !== activeRecord || state.route?.name !== name || parseRoute(location.hash).name !== name) return;
      replaceRoute(hash);
      activeRoute = state.route;
      director.onReplace(state.route);
    },
    progress(p) {
      record.progress = p;
      if (record === loadingRecord && !state.ready) setProgress(p);
    },
  };
  record.promise = loaders[name]().then(async (mod) => {
    record.creating = true;
    const scene = await mod.create(ctx);
    record.scene = scene;
    scene.ui = ui;
    return scene;
  }).catch((err) => {
    scenes.delete(name);
    ui.remove();
    throw err;
  });
  return record;
}

function setProgress(p) {
  veil.style.setProperty('--p', `${Math.round(8 + p * 92)}%`);
}

async function prewarm(hash) {
  const route = parseRoute(hash);
  if (!Object.hasOwn(loaders, route.name) || route.name === activeName) return;
  const record = sceneRecord(route.name);
  record.idle = Date.now();
  record.order = ++useOrder;
  record.prewarmRoute = route;
  try {
    const scene = record.scene ?? await record.promise;
    if (record === activeRecord || record.prewarmRoute !== route || scenes.get(route.name) !== record) return;
    if (record === loadingRecord && state.route?.hash !== route.hash) return;
    await scene.prewarm?.(route);
  } catch { /* Let navigation retry and handle a failed load. */ }
}

function releaseScenes() {
  const idle = [...scenes.values()].filter((record) => record !== activeRecord && record !== loadingRecord && record.scene)
    .sort((a, b) => b.order - a.order);
  for (const [index, record] of idle.entries()) {
    if (!record.scene.release || (index === 0 && Date.now() - record.idle < RELEASE_AFTER)) continue;
    record.scene.release();
    record.ui.remove();
    scenes.delete(record.name);
  }
}
setInterval(releaseScenes, 30000);

function leaveActive() {
  if (!active) return;
  active.exit?.();
  active.ui.hidden = true;
  activeRecord.idle = Date.now();
  activeRecord.order = ++useOrder;
}

function lockTransition(locked) {
  if (locked && transitionInput === null) {
    transitionInput = canvas.style.pointerEvents;
    canvas.style.pointerEvents = 'none';
  } else if (!locked && transitionInput !== null) {
    canvas.style.pointerEvents = transitionInput;
    transitionInput = null;
  }
  hud.el.classList.toggle('crossing', locked);
  veil.classList.toggle('progress', locked);
}

function dropIncoming() {
  if (incoming) { incoming.exit?.(); incoming.ui.hidden = true; incoming = null; }
}

function cancelCrossing() {
  crossing?.cancel();
  dropIncoming();
  crossing = null;
  lockTransition(false);
}

function ready(token, painted = false) {
  const finish = () => {
    if (token !== navToken) return;
    veil.classList.remove('on');
    state.ready = true;
    try { sessionStorage.removeItem('adf.reloaded'); } catch { /* private mode */ }
  };
  if (painted) finish(); else requestAnimationFrame(() => requestAnimationFrame(finish));
}

function canReturnTo(hash) {
  const nav = window.navigation;
  const index = nav?.currentEntry?.index ?? -1;
  if (index >= 0) {
    const prev = nav.entries()[index - 1];
    return !!prev?.url && new URL(prev.url).hash === hash;
  }
  return history.state?.adfPrevious === hash;
}

async function go(opening) {
  const route = parseRoute(location.hash);
  if (!Object.hasOwn(loaders, route.name)) {
    replaceRoute(DEFAULT_ROUTE);
    return go(opening);
  }
  const pop = popNav;
  popNav = false;
  const redirect = director.onRoute(route, { pop });
  if (redirect) {
    replaceRoute(redirect);
    return go(opening);
  }
  const token = ++navToken;
  restoreStallHud?.();
  loadingRecord = null;
  state.ready = false; state.route = route;
  hud.provingActive?.(route.name === 'proving');
  if (crossing && route.hash === activeRoute?.hash && crossing.reverseDive()) {
    const returning = crossing;
    dropIncoming();
    await returning.done;
    if (token !== navToken) return;
    crossing = null;
    lockTransition(false);
    await active.enter(route, { same: true });
    if (token === navToken) ready(token, true);
    return;
  }
  if (crossing || incoming) cancelCrossing();
  const same = route.name === activeName;
  const mode = !active && opening === 'bare' ? (session.spectator ? 'stars' : 'short') : undefined;
  const path = !same && active && crossingFor(active, route);
  let stalled = false;
  const motion = path && createCrossing(active, path, () => {
    stalled = true;
    crossing = null;
    active.ui.hidden = true;
    document.body.insertBefore(veil, uiRoot);
    veil.classList.add('on');
    restoreStallHud = () => {
      active.ui.hidden = false;
      document.body.append(veil);
      veil.classList.remove('on');
      restoreStallHud = null;
    };
  });
  if (motion) {
    crossing = motion;
    veil.style.setProperty('--p', '8%');
    veil.classList.remove('on');
    lockTransition(true);
  } else if (!same && !mode) {
    veil.style.setProperty('--p', '8%');
    veil.classList.add('on');
    await sleep(active ? 350 : 0);
  }
  if (token !== navToken) return;

  try {
    const record = sceneRecord(route.name);
    loadingRecord = record;
    setProgress(record.progress);
    const scene = await record.promise;
    if (token !== navToken) return;
    if (motion) {
      incoming = scene;
      resize();
      await scene.enter(route, { same, staged: true, fromOrbit: stalled ? null : motion.data });
      if (token !== navToken) return;
      if (!stalled && !motion.ascending) await renderer.compileAsync(scene.scene, scene.camera);
      if (token !== navToken) return;
      if (!stalled) {
        motion.attach(scene);
        const completed = await motion.done;
        if (token !== navToken) return;
        if (!completed && !stalled) throw new Error('Could not match the orbital camera');
      }
      if (stalled) {
        scene.setOrbitCamera(null, 0);
        scene.update?.(0, performance.now() / 1000);
        restoreStallHud?.();
        veil.classList.add('on');
      }
      leaveActive();
      scene.ui.hidden = false;
      active = scene;
      activeRecord = record;
      activeName = route.name;
      crossing = incoming = null;
      lockTransition(false);
      activeRoute = route;
      if (motion.ascending) await scene.enter(route, { same: true });
      else scene.activate();
      if (token !== navToken) return;
    } else {
      if (!same) {
        leaveActive();
        hud.set({});
        scene.ui.hidden = false;
      }
      active = scene; activeName = route.name; activeRecord = record;
      resize();
      await scene.enter(route, { same, opening: mode });
      if (token !== navToken) return;
    }
    activeRoute = parseRoute(location.hash);
    state.route = activeRoute;
    if (!history.state?.adfVisited) {
      history.replaceState({ ...(history.state && typeof history.state === 'object' ? history.state : {}), adfVisited: true }, '', location.hash);
    }
    hud.provingActive?.(activeRoute.name === 'proving');
    loadingRecord = null;
    releaseScenes();
    veil.style.setProperty('--p', '100%');
    ready(token, motion && !stalled);
  } catch (err) {
    if (token !== navToken) return;
    const failed = loadingRecord;
    loadingRecord = null;
    if (!motion && failed && !failed.creating && !sessionStorage.getItem('adf.reloaded')) {
      sessionStorage.setItem('adf.reloaded', '1');
      location.reload();
      return;
    }
    if (motion) {
      console.warn(err);
      restoreStallHud?.();
      cancelCrossing();
      if (activeRoute) {
        if (canReturnTo(activeRoute.hash)) {
          history.back();
          return;
        }
        replaceRoute(activeRoute.hash);
        hud.provingActive?.(activeRoute.name === 'proving');
        await active.enter(activeRoute, { same: true });
        ready(token);
        return;
      }
    }
    console.error(err);
    veil.classList.remove('on');
    hud.provingActive?.(false);
    hud.set({ crumb: ['OFFLINE'], back: () => location.reload() });
  }
}

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  active?.resize?.(w, h);
  incoming?.resize?.(w, h);
}
window.addEventListener('resize', () => { setDprRungs(); resize(); });

/**
 * Frame pacing to pixel ratio. Only frames of a scene on show count (not a crossing, a load, a hidden tab, or a
 * stall of a quarter second). Their time is smoothed; one rung down once it has stayed over DPR.downMs for
 * 1.5 s, one up once it has stayed under DPR.upMs for longer (3 s, doubled each time a climb has to be undone
 * at once), never two changes within a few seconds of each other.
 */
function paceDpr(now, raw) {
  if (document.hidden || !state.ready || crossing || incoming || !(raw > 0 && raw < 250)) { dpr.over = dpr.under = 0; return; }
  dpr.ema = dpr.ema ? dpr.ema + 0.1 * (raw - dpr.ema) : raw;
  dpr.over = dpr.ema > DPR.downMs ? dpr.over + raw : 0;
  dpr.under = dpr.ema < DPR.upMs ? dpr.under + raw : 0;
  const since = now - dpr.changedAt;
  if (dpr.over >= DPR_DOWN_HOLD_MS && since >= DPR_DOWN_GAP_MS && dpr.i > 0) {
    // (A climb that could not be held: the next one waits twice as long.)
    dpr.upHold = now - dpr.upAt < 10000 ? Math.min(60000, dpr.upHold * 2) : dpr.upHold;
    stepDpr(-1, now);
  } else if (dpr.under >= dpr.upHold && since >= DPR_UP_GAP_MS && dpr.i < dpr.rungs.length - 1) {
    dpr.upAt = now;
    stepDpr(1, now);
  }
}
function stepDpr(dir, now) {
  dpr.i += dir;
  renderer.setPixelRatio(dpr.rungs[dpr.i]);
  const w = window.innerWidth, h = window.innerHeight;
  active?.resize?.(w, h);
  incoming?.resize?.(w, h);
  dpr.over = dpr.under = 0; dpr.changedAt = now;
  if (dir < 0) dpr.stepDowns++; else dpr.stepUps++;
}
state.perf = {
  isMobile,
  get dpr() { return renderer.getPixelRatio(); },
  get minDpr() { return dpr.rungs[0]; },
  get maxDpr() { return dpr.max; },
  get emaMs() { return dpr.ema; },
  get stepDowns() { return dpr.stepDowns; },
  get stepUps() { return dpr.stepUps; },
  get rungs() { return [...dpr.rungs]; },
};
function onHistory() {
  if (parseRoute(location.hash).hash === state.route?.hash) return;
  // Back (or a new address) with the account or play screen open: the screen
  // goes with the scene it was opened over, rather than float over the next one
  account.close();
  popNav = !!history.state?.adfVisited;
  void go();
}
window.addEventListener('hashchange', onHistory);
window.addEventListener('popstate', onHistory);

let last = performance.now();
let paused = false;
function update(dt, now) {
  if (crossing) crossing.update(dt, now);
  else active?.update?.(dt, now);
}
function draw() {
  if (crossing) crossing.render(renderer);
  else if (active) renderScene(active, renderer);
}
renderer.setAnimationLoop((now) => {
  const raw = now - last;
  const dt = Math.min(0.1, raw / 1000); last = now;
  if (paused) { dpr.over = dpr.under = 0; dpr.ema = 0; return; }
  paceDpr(now, raw);
  director.update();
  update(dt, now / 1000);
  draw();
});
if (import.meta.env.DEV) {
  let clock = performance.now() / 1000;
  state.flight = {
    pause(value = true) { paused = value; dpr.over = dpr.under = 0; dpr.ema = 0; },
    step(seconds = 0) {
      const count = Math.max(1, Math.ceil(seconds * 30));
      for (let i = 0; i < count; i++) { clock += seconds / count; update(seconds / count, clock); }
      draw();
    },
    get phase() { return crossing?.phase ?? null; },
    get prepared() { return crossing?.prepared ?? false; },
    get linger() { return crossing?.linger ?? 0; },
  };
}

// ---------- account ----------
const account = createAccountForm({ session, root: uiRoot, layers, hud });
function showLogin(fromHud, options = {}) {
  const opening = !fromHud;
  return account.show({
    ...options,
    returnTo: opening ? '/#/' : '/' + location.hash,
    onClose: () => { if (opening && activeName === 'space') active.open?.(); },
  });
}

async function start() {
  // Provider results live in the hash, beside any existing scene query.
  const [path, query = ''] = location.hash.split('?');
  const params = new URLSearchParams(query);
  const code = params.get('auth'), linked = params.get('linked'), authError = params.get('auth_error');
  const bare = !path || path === '#' || path === '#/';
  for (const key of ['auth', 'linked', 'auth_error']) params.delete(key);
  const cleanQuery = params.toString();
  if (bare || code || linked || authError) {
    history.replaceState(history.state, '', (bare ? DEFAULT_ROUTE : path) + (cleanQuery ? '?' + cleanQuery : ''));
  }
  const restored = session.refresh();
  if (!session.legacy || code || linked || authError) await restored;
  let provider = null, error = authError;
  if (code) {
    try {
      const result = await session.finishProvider(code);
      if (result.signup) provider = { code, ...result };
    } catch (err) { error = err; }
  }
  await go(bare ? 'bare' : undefined);
  if (provider || error || linked || (bare && session.spectator)) {
    showLogin(!bare, { provider, error, linked: !!linked });
  } else if (session.legacy) {
    const prompt = 'adf.password-prompt.' + (session.player?.id ?? 'legacy');
    let seen = false;
    try { seen = localStorage.getItem(prompt) === '1'; } catch { /* private mode */ }
    if (!seen && showLogin(!bare)) {
      try { localStorage.setItem(prompt, '1'); } catch { /* private mode */ }
    }
  }
}
void start();
