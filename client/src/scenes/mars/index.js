// Mars site scene: Jezero or Korolev, at the true local solar time.
// Spectators orbit the Season 0 base; ?test= / ?file= drops a design on the
// test range and hands the camera to the rover.
import * as THREE from 'three';
import { SITES } from '@shared/constants.js';
import { sunAtSite, formatClock } from '@shared/marstime.js';
import { computeDesign } from '@shared/design.js';
import { createTerrain } from './terrain.js';
import { createRover } from './rover/index.js';
import { createSky, SKY_LOOK_GLSL } from './sky.js';
import { createLighting } from '../../gfx/light.js';
import { LOOKS, MARS_AC } from '../../gfx/looks.js';
import { loadBase, forgetBase } from './base.js';
import { createMachines, forgetMachines } from './machines.js';
import { stoneFloor } from './camera.js';
import { siteCamera } from './siteCamera.js';
import { marsDescent, marsOrbitLink } from './descent.js';
import { createMarkers } from './markers.js';
import { mountEcon } from '../../econ/index.js';
import { createLanded } from './landed.js';
import { createLandingAnim } from './landingAnim.js';
import { formatFlightEta } from '../space/missionProfile.js';

// Views of each site's base (the founder's master plan, base v2).
// yaw: compass bearing (deg) from the target to the camera; pitch: deg above horizontal.
// The first, `base`, is where the site opens and where the arrival from orbit
// comes to rest. The others are reached by tapping the place itself:
// at: where to tap, r: how near in metres on the ground a tap must fall.
//
// The bases are laid out by their generators (tools/base) and move when those
// are run again, so no view names a position: each is composed here from the
// layout the scene has just read, in the town's own frame (along the avenue
// from the plaza toward the landmark that closes it, and across).
// Composed for a phone held upright first (a 37 degree wide view, 72 high);
// `land` is what changes on a screen wider than it is tall (52 high).
const COMPOSE = {
  // base: along = where the camera looks, as a share of the avenue from the plaza; turn = the camera swung
  // round from straight behind the plaza (clockwise from above). Jezero: from over the corner of the solar
  // field, its rows in the foreground, the town beyond them, the delta front closing the avenue.
  // Korolev: up the avenue, the town, the solar field at its head, the ice dome over everything.
  jezero: {
    base: { along: 0.48, side: 10, turn: 22, pitch: 12, dist: 420, fov: 46, land: { along: 0.4, side: 0, turn: 30, pitch: 10, dist: 240, fov: 34 } },
    landing: { up: 27, pitch: -11, dist: 115, fov: 50, land: { up: 22, pitch: -6, dist: 150, fov: 40 } },
    reactors: { pitch: 14, dist: 260, fov: 46 },
    solar: { pitch: 9, dist: 520, fov: 42 },
    quarry: { turn: 20, pitch: 20, dist: 85, fov: 50 },
    pavers: { turn: 35, pitch: 17, dist: 105, fov: 50 },
  },
  korolev: {
    base: { along: 0.85, turn: -8, pitch: 12, dist: 440, fov: 42, land: { pitch: 9, dist: 330, fov: 32 } },
    landing: { up: 27, pitch: -11, dist: 115, fov: 50, land: { up: 22, pitch: -6, dist: 150, fov: 40 } },
    reactors: { pitch: 14, dist: 280, fov: 46 },
    solar: { pitch: 9, dist: 520, fov: 42 },
    quarry: { turn: 20, pitch: 20, dist: 85, fov: 50 },
    pavers: { turn: 35, pitch: 17, dist: 105, fov: 50 },
  },
};
// The places in the order the HUD's one action steps through them, and the word for each.
const TOUR = ['base', 'landing', 'pavers', 'quarry', 'reactors', 'solar'];
const WORD = { base: 'BASE', landing: 'LANDING', pavers: 'PAVERS', quarry: 'QUARRY', reactors: 'REACTORS', solar: 'SOLAR' };
const bearing = (dx, dz) => (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360;   // of a camera standing off its target toward (dx, dz)
const middle = (pts) => [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];
/**
 * The views of a site, from its layout: { base, landing, reactors, solar, quarry }, or null without one.
 * ground(x, z): the terrain's height, for the one view that has to find a clear line to what it shows.
 */
function composeViews(id, layout, ground = () => 0) {
  const c = layout?.core, T = COMPOSE[id] || COMPOSE.jezero;
  if (!c?.view || !Array.isArray(c.plaza)) return layout?.views?.base ? { ...layout.views } : null;
  const [tx, tz] = c.view.toward, px = -tz, pz = tx;                   // down the avenue from the plaza; across it
  const P = (a, b = 0) => [c.plaza[0] + tx * a + px * b, c.plaza[1] + tz * a + pz * b];
  const turned = (yaw, t) => ({ yaw: (yaw + (t.turn || 0) + 360) % 360, pitch: t.pitch, dist: t.dist, fov: t.fov || null, up: t.up || 0 });
  const withLand = (make, t) => ({ ...make(t), ...(t.land ? { land: make({ ...t, ...t.land, land: null }) } : {}) });
  const out = {};
  // The town: from behind and above the plaza, down the avenue.
  out.base = { ...withLand((t) => ({ target: P(t.along * c.avenue_m, t.side || 0), ...turned(bearing(-tx, -tz), t) }), T.base), at: P(0.5 * c.avenue_m), r: 0.5 * c.avenue_m + 110 };
  // The landing zone: the ship nearest the gate stands open with its unloading under way. Looked up at
  // from near the ground on its door side (the door faces the gate), from whichever bearing there has a
  // clear line to its feet and the most of the fleet standing behind it.
  const L = layout.landing, zone = (layout.areas || []).find((a) => a.id === L?.zone);
  if (L?.gate && L.ships?.length) {
    const ships = [...L.ships].sort((a, b) => Math.hypot(a.pos[0] - L.gate[0], a.pos[1] - L.gate[1]) - Math.hypot(b.pos[0] - L.gate[0], b.pos[1] - L.gate[1])).map((sh) => sh.pos);
    const first = ships[0], mid = zone ? middle(zone.polygon) : middle(ships), door = bearing(L.gate[0] - first[0], L.gate[1] - first[1]);
    const g0 = ground(first[0], first[1]);
    const from = (t, yaw) => {
      const a = yaw * Math.PI / 180, ch = Math.cos(t.pitch * Math.PI / 180) * t.dist, x = first[0] + Math.sin(a) * ch, z = first[1] - Math.cos(a) * ch;
      const y = Math.max(g0 + 2 + (t.up || 0) + Math.sin(t.pitch * Math.PI / 180) * t.dist, ground(x, z) + 1.6);
      // the line to the ship's feet, and what of the fleet lies in the frame behind it
      for (let k = 1; k < 24; k++) { const f = k / 24; if (ground(x + (first[0] - x) * f, z + (first[1] - z) * f) > y + (g0 + 1.5 - y) * f - 0.5) return null; }
      const half = Math.atan(Math.tan((t.fov || 60) * Math.PI / 360) * 0.46) * 0.9, dx = first[0] - x, dz = first[1] - z, dl = Math.hypot(dx, dz);
      let seen = 0;
      for (const p of ships.slice(1)) { const ex = p[0] - x, ez = p[1] - z, el = Math.hypot(ex, ez), off = Math.acos(Math.min(1, (ex * dx + ez * dz) / (el * dl))); if (el > dl * 1.2 && off < half && off > 0.05) seen += 1; }
      return seen - Math.abs(((yaw - door + 540) % 360) - 180) / 90;
    };
    const pick = (t) => {
      let best = door, score = -Infinity;
      for (let off = -75; off <= 75; off += 7.5) { const sc = from(t, door + off); if (sc !== null && sc > score) { score = sc; best = door + off; } }
      return { target: first, ...turned(best, t) };
    };
    out.landing = { ...withLand(pick, T.landing), at: mid, r: 560 };
  }
  // The reactor field: over the pits and their rings, down the feeders to the hub they all run to.
  const units = (layout.placements || []).filter((p) => p.file === 'reactor-unit.json').map((p) => p.pos), hub = (layout.placements || []).find((p) => p.key === 'hub-reactors')?.pos;
  if (units.length && hub) {
    const mid = middle(units);
    out.reactors = { ...withLand((t) => ({ target: [mid[0] + (hub[0] - mid[0]) * 0.2, mid[1] + (hub[1] - mid[1]) * 0.2], ...turned(bearing(mid[0] - hub[0], mid[1] - hub[1]), t) }), T.reactors), at: mid, r: 320 };
  }
  // The solar field: across it to the town.
  const solar = (layout.areas || []).find((a) => a.id === 'solar');
  if (solar) {
    const mid = middle(solar.polygon), town = P(0.5 * c.avenue_m);
    out.solar = { ...withLand((t) => ({ target: [mid[0] + (town[0] - mid[0]) * 0.45, mid[1] + (town[1] - mid[1]) * 0.45], ...turned(bearing(mid[0] - town[0], mid[1] - town[1]), t) }), T.solar), at: mid, r: 110 };
  }
  // The quarry: over the pit and the machines at its face.
  const pit = layout.quarry?.pit?.polygon;
  if (pit?.length >= 3) {
    // (the working face is the pit's far end from its ramp: the machines stand there)
    // (and a big pit is stood back from, so that its benches are in the frame with them)
    const mid = middle(pit), long = Math.hypot(pit[1][0] - pit[0][0], pit[1][1] - pit[0][1]) || 1, k = Math.max(0, 0.5 - 9 / long);
    // (Where the crews are at work, when the layout says: tools/base/programs.mjs.)
    const face = layout.quarry.work?.at ?? [mid[0] + (pit[1][0] - pit[0][0]) * k, mid[1] + (pit[1][1] - pit[0][1]) * k];
    // From beyond the working face, back along the pit to its ramp.
    out.quarry = { ...withLand((t) => ({ target: face, ...turned(bearing(pit[1][0] - pit[0][0], pit[1][1] - pit[0][1]), { ...t, dist: t.dist + Math.max(0, long - 20) * 0.6 }) }), T.quarry), at: mid, r: Math.max(75, long * 0.8) };
  }
  // The pad being sintered: where the pavers' programs lay their first strips today (tools/base/programs.mjs
  // writes them into the layout). Looked at along the strips, a little from the side. No pavers at work, no view.
  const strips = [];
  const first = (steps) => { for (const s of steps || []) { if (s.kind === 'sinter' && Array.isArray(s.from) && Array.isArray(s.to)) return s; const f = first(s.steps) || first(s.then); if (f) return f; } return null; };
  for (const m of layout.machines || []) { if (m.file === 'paver.json') { const s = first(m.program); if (s) strips.push(s); } }
  if (strips.length && T.pavers) {
    // (the pad most of them are on: the strips nearest the first one)
    const near = strips.filter((s) => Math.hypot(s.from[0] - strips[0].from[0], s.from[1] - strips[0].from[1]) < 80);
    const mid = middle(near.flatMap((s) => [s.from, s.to])), run = [near[0].to[0] - near[0].from[0], near[0].to[1] - near[0].from[1]];
    out.pavers = { ...withLand((t) => ({ target: mid, ...turned(bearing(-run[0], -run[1]), t) }), T.pavers), at: mid, r: 70 };
  }
  return out;
}
const NO_LIGHTS = [];
const VIEWS = {};                       // site -> its views, once its layout has been read
const FALLBACK = { base: { target: [0, 0], yaw: 128, pitch: 12, dist: 320, at: [0, 0], r: 400 } };
const viewsOf = (id) => VIEWS[id] || FALLBACK;
/** A view as this screen frames it. */
const framed = (s, aspect) => (aspect >= 1 && s.land ? s.land : s);

// How far the orbit camera may go. The plan is some 4 km across with the reactors
// 3 km out: far enough back to hold all of it in a phone's narrow frame, and
// as far from the middle of the plan (reach, set per site on entering) as it lies.
const LIMITS = { minDist: 6, maxDist: 9000, minPitch: 2, maxPitch: 88, range: 2500, cx: 0, cz: 0 };
/** The middle of everything in a layout and how far out it reaches, for the camera's limits. */
function planExtent(layout) {
  if (layout?.extent && Number.isFinite(layout.extent.cx) && Number.isFinite(layout.extent.cz) && Number.isFinite(layout.extent.range)) {
    return { cx: layout.extent.cx, cz: layout.extent.cz, range: layout.extent.range };
  }
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  const take = (p) => { if (Array.isArray(p)) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); } };
  for (const p of layout?.placements || []) take(p.pos);
  for (const a of layout?.areas || []) for (const q of a.polygon || []) take(q);
  for (const v of Object.values(layout?.views || {})) { take(v?.at); take(v?.target); }
  if (!(x1 > x0)) return { cx: 0, cz: 0, range: 2500 };
  return { cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, range: Math.hypot(x1 - x0, z1 - z0) / 2 + 900 };
}

// The site is drawn with the shared lighting model (gfx/light.js) in the look
// `ac` (with Mars's additions, MARS_AC). ?look=a|b|c show the other presets
// for comparison, ?look=old the picture from before the rig.
const pickLook = (query) => (query.look === 'old' ? null : query.look === 'ac' ? MARS_AC : LOOKS[query.look] || MARS_AC);

// Ground that has been dug or piled up, per site, as 16 m tiles. The hill
// shadow bake reads the drawn ground, which leaves the dig layer out; inside
// these tiles it adds what digging changed. Kept with the site because the dig
// layer outlives the terrain object too.
const DUG = new Map();
const dugKey = (x, z) => (Math.floor(x / 16) + 32768) * 65536 + Math.floor(z / 16) + 32768;

export async function create(ctx) {
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2('#e8c39b', 1 / 32000);
  const camera = new THREE.PerspectiveCamera(52, 1, 0.3, 400000);
  const sky = createSky();
  scene.add(sky.group);
  // Drawing order. The sky is drawn without depth, so first of all; then the
  // ground, worked ground and all; then the lines painted on pads (they write
  // no depth, see baseGround.js); then everything that stands on the ground.
  sky.group.traverse((o) => { if (o.isGroup) o.renderOrder = -10; });
  const GROUND_ORDER = -2;

  // Lights: the sun, a cool night light so the dark stays readable, and a sky/ground fill.
  const sunLight = new THREE.DirectionalLight('#fff1dc', 2.4);
  const nightLight = new THREE.DirectionalLight('#9fb0e6', 0);
  const hemi = new THREE.HemisphereLight('#e8c9a8', '#7a4634', 1.0);
  scene.add(sunLight, sunLight.target, nightLight, nightLight.target, hemi);

  let site = null, terrain = null, rover = null, base = null;
  // Lit markers over the places with a view of their own (markers.js): what shows from the town that there is somewhere to go.
  const markers = createMarkers();
  scene.add(markers.mesh);
  let markerClock = 0;
  function placeMarkers() {
    const views = VIEWS[site];
    markers.set(views && terrain ? TOUR.filter((k) => k !== 'base' && views[k]).map((k) => ({ name: k, x: views[k].at[0], z: views[k].at[1], y: terrain.heightApprox(views[k].at[0], views[k].at[1]) })) : []);
  }
  // The founder's machines (machines.js): drawn with the base, where the engine says they are. `follow` is one the camera stays with.
  let machines = null, follow = null, followWord = '', landed = null;
  function crew(placed, id) {
    landed?.dispose();
    if (machines) { scene.remove(machines.group); machines.dispose(); }
    landed = placed ? createLanded({ site: id, terrain, base: placed, time: () => machines?.time(), light: () => (look ? rig : null), v3: () => machines }) : null;
    econ.setLanded(landed);
    machines = placed ? createMachines({ site: id, terrain, base: placed, enableV3Poses: true, ...landed?.tee }) : null;
    if (machines) { scene.add(machines.group); machines.setLighting(look ? rig : null); }
    if (landed) landed.setLighting?.(look ? rig : null);
    follow = null;
  }
  let enterToken = 0, entered = false, clockTimer = 0, lightTheme = null;
  let edlFollow = false, edlUserMoved = false, edlHudActive = false, edlHadAction = false, edlLastSub = '';
  let edlLastPhase = '', edlLastAlt = '', edlLastVel = '', edlLastEta = '';
  let edlWatchId = null, edlAutoFollowedId = null;
  const landingAnim = createLandingAnim({
    scene,
    getSite: () => site,
    getTerrain: () => terrain,
    getBase: () => base,
    getLanded: () => landed,
    getViews: () => viewsOf(site),
    getWorld: () => ctx.world?.(),
    getRig: () => (look ? rig : null),
    getSun: () => lastSun,
  });

  // The lighting rig and its look. look = null (?look=old) leaves everything
  // below on the lights it had before the rig.
  let rig = null, look = null, groundFor = null, dug = null, watched = null, rockMeshes = [], rocksSeen = -1;
  const drawn = { shadow: -1, contact: -1, shadowRocks: 0, contactRocks: 0 };
  const lookFocus = new THREE.Vector3(), restCam = new THREE.Vector3(), GROUND_TONE = new THREE.Color('#d08a5e'), ICE_TONE = new THREE.Color('#c9d6dc');
  /** Ground height for the hill shadow bake: the drawn ground plus, where there has been digging, the dig layer. */
  function bakeGround(x, z, cell) {
    const g = terrain.groundAt(x, z, cell);
    if (cell > 2 || !dug.size || !dug.has(dugKey(x, z))) return g;
    // The dig layer lives on the 0.25 m lattice; there, heightAt minus the drawn ground is exactly it.
    const lat = terrain.cell, step = 2 * lat, half = cell / 2;
    let sum = 0, peak = 0, count = 0;
    for (let dz = -half + lat; dz < half; dz += step) for (let dx = -half + lat; dx < half; dx += step) {
      const px = Math.round((x + dx) / lat) * lat, pz = Math.round((z + dz) / lat) * lat;
      const d = terrain.heightAt(px, pz) - terrain.groundAt(px, pz, lat);
      sum += d; count++;
      if (d > peak) peak = d;
    }
    // A pile throws a shadow as tall as its top, a narrow trench hardly any.
    const mean = sum / count;
    return g + (peak > 0.05 ? 0.5 * (mean + peak) : mean);
  }
  /** Dig and dump: note where, and have the hill shadows there baked again. */
  function watchGround() {
    if (watched === terrain) return;
    watched = terrain;
    if (!DUG.has(site)) DUG.set(site, new Set());
    dug = DUG.get(site);
    const rocks = terrain.group.getObjectByName('rocks');
    rockMeshes = rocks ? rocks.children.filter((o) => o.isInstancedMesh) : [];
    rocksSeen = -1;
    terrain.onChange((x0, z0, x1, z1) => {
      // A change this wide is not a bucket's: the drawn ground itself was replaced.
      if (x1 - x0 > 60 || z1 - z0 > 60) { if (groundFor === terrain) rig?.heightShadow.touch(x0, z0, x1, z1); return; }
      for (let tz = Math.floor((z0 - 1) / 16); tz <= Math.floor((z1 + 1) / 16); tz++) for (let tx = Math.floor((x0 - 1) / 16); tx <= Math.floor((x1 + 1) / 16); tx++) dug.add(dugKey(tx * 16, tz * 16));
      if (groundFor === terrain) rig?.heightShadow.touch(x0 - 1, z0 - 1, x1 + 1, z1 + 1);
    });
  }
  function applyLook(preset) {
    look = preset;
    if (!preset) {
      if (rig?.look) { rig.setLook(null); terrain?.setLighting(null); base?.setLighting(null); machines?.setLighting(null); landed?.setLighting?.(null); landingAnim.setLighting(null); sky.setLighting(null); markers.setLighting(null); }
      rover?.setLighting(null);
      return;
    }
    // (?depth=24 forces the 24-bit frame a 16-bit canvas gets, to check that it draws the same picture.)
    rig = rig || createLighting({ hazeGLSL: SKY_LOOK_GLSL, hazeUniforms: sky.uniforms, deepDepth: deepQuery });
    rig.setLook(preset);
    sky.setLighting(rig);
    terrain.setLighting(rig);
    base?.setLighting(rig);
    machines?.setLighting(rig);
    landed?.setLighting?.(rig);
    landingAnim.setLighting(rig);
    markers.setLighting(rig);
    rover?.setLighting(rig);
    if (groundFor !== terrain) { rig.setGround(bakeGround); groundFor = terrain; }
  }
  function lookFrame() {
    if (rover) { lookFocus.copy(rover.object.position); rig.frame(lookFocus, 48); }
    else if (edlFollow && landingAnim.state.active) {
      // Anchor shadows & heightfield bakes to the static landing pad with a fixed radius so
      // high-speed airborne EDL flight never triggers 60 Hz shadow/contact/heightfield redraws.
      lookFocus.set(landingAnim.state.targetPos.x, landingAnim.state.targetPos.y + 18, landingAnim.state.targetPos.z);
      rig.frame(lookFocus, 180, { even: true });
    } else {
      // The map sits between the camera and what it looks at: that is the ground
      // in view. On the way down from orbit it waits where the camera will come to rest.
      lookFocus.set(orbit.tx + (restCam.x - orbit.tx) * 0.35, orbit.ty, orbit.tz + (restCam.z - orbit.tz) * 0.35);
      // (even: the player zooms through this smoothly, and the shadows must not come and go in steps.)
      rig.frame(lookFocus, THREE.MathUtils.clamp(orbit.dist * 0.75 + 10, 30, 700), { even: true });
    }
    // Skip expensive boulder instance-matrix scans & lazy shadow invalidations while high airborne during EDL.
    if (edlFollow && landingAnim.state.active && landingAnim.state.altitude > 100) return;
    // Stones come and go with the camera. A map is drawn again (soon, not at
    // once: their shadows are small) only when the stones it would show have
    // changed: those inside it and big enough for its texels.
    let seen = 0;
    for (const m of rockMeshes) seen += m.instanceMatrix.version;
    const s = rig.stats, moved = seen !== rocksSeen;
    if (!moved && s.shadow === drawn.shadow && s.contact === drawn.contact) return;
    const area = rig.area;
    const inShadow = stonesIn(area.shadow, 1.45 * area.shadow.radius + 10, 1.5 * area.shadow.texel);
    const inContact = stonesIn(area.contact, 1.45 * area.contact.radius, area.contact.texel);
    // A map drawn since the last look holds the stones as they are now.
    if (s.shadow !== drawn.shadow) drawn.shadowRocks = inShadow;
    if (s.contact !== drawn.contact) drawn.contactRocks = inContact;
    if (inShadow !== drawn.shadowRocks || inContact !== drawn.contactRocks) rig.invalidate(true);
    drawn.shadow = s.shadow; drawn.contact = s.contact; rocksSeen = seen;
  }
  /** A number that changes when the set of drawn stones within reach of a point, of at least this size, changes. */
  function stonesIn(at, reach, minSize) {
    let sum = 0;
    for (const m of rockMeshes) {
      const a = m.instanceMatrix.array;
      for (let i = 0, end = m.count * 16; i < end; i += 16) {
        const dx = a[i + 12] - at.x, dz = a[i + 14] - at.z;
        if (dx * dx + dz * dz > reach * reach || a[i] * a[i] + a[i + 1] * a[i + 1] + a[i + 2] * a[i + 2] < minSize * minSize) continue;
        sum = (sum + (Math.imul((a[i + 12] * 16) | 0, 73856093) ^ Math.imul((a[i + 14] * 16) | 0, 19349663))) | 0;
      }
    }
    return sum;
  }

  let lastSun = null, deepQuery = undefined;
  let lampClusters = [], lampTimer = 0, lampPick = [];
  let testing = false, driving = false;
  const state = { timeOverride: null };      // ms since epoch, for checking night by eye; null = now
  const now = () => state.timeOverride ?? Date.now();

  // ---- orbit camera
  // fov: the lens of the view on show, degrees high; null = the screen's own wide one. The composed views
  // are taken with a longer lens from further back: the town, the field beside it and the landmark behind
  // it then stand together in the frame at something like their true sizes against each other.
  // up: metres above the ground at the target that the camera looks at (a view of something tall, from low down).
  const orbit = { tx: 0, tz: 0, ty: 0, yaw: 128, pitch: 9, dist: 95, fov: null, up: 0, goal: null };
  // Widen the vertical view on portrait screens so the sides are not cut so hard.
  const wideLens = () => (camera.aspect < 1 ? Math.min(72, 52 + (1 - camera.aspect) * 40) : 52);
  const lens = () => (testing || driving ? wideLens() : orbit.fov || wideLens());
  function setLens() { const f = lens(); if (Math.abs(camera.fov - f) > 1e-3) { camera.fov = f; camera.updateProjectionMatrix(); } }
  const descent = marsDescent(camera, orbit, () => terrain, lens);
  let controlsActive = false, arrivalHud;
  function activate() {
    controlsActive = true;
    if (rover) rover.setActive(true); else { setPlaceHud(orbit.place || null); listen(true); }
    lightTheme = null;
    applyLight();
  }
  function shot(id, place = 'base') {
    const s = framed(viewsOf(id)[place] || viewsOf(id).base, camera.aspect);
    Object.assign(orbit, { tx: s.target[0], tz: s.target[1], yaw: s.yaw, pitch: s.pitch, dist: s.dist, fov: s.fov || null, up: s.up || 0, goal: null, place, last: place });
  }
  function unfollow() {
    if (!follow) return;
    follow = null; machines?.follow(null);
    setPlaceHud(orbit.place || null);
  }
  function formatEdlAlt(altM) {
    return altM >= 1000 ? `${(altM / 1000).toFixed(1)} KM` : `${Math.max(0, Math.round(altM))} M`;
  }
  function edlPhaseWord(edl) {
    if (!edl?.mission) return 'EDL';
    if (edl.mission.t >= 299.6) return 'LANDED';
    const sub = edl.mission.subphase;
    if (sub === 'entry') return 'ATMOS ENTRY';
    if (sub === 'bellyflop') return 'BELLY-FLOP';
    if (sub === 'flipburn') return 'FLIP BURN';
    return 'TOUCHDOWN';
  }
  function edlSubLine(edl) {
    if (!edl?.mission) return '';
    if (edl.mission.t >= 299.6) return 'EDL · LANDED · T-00:00';
    if (edl.mission.subphase === 'flipburn') return `EDL · FLIP BURN · ${formatFlightEta(edl.mission.remainingS)}`;
    return `EDL · ${edlPhaseWord(edl)} · ALT ${formatEdlAlt(edl.altitude)}`;
  }
  function applyEdlCamera(hint, dt, immediate = false) {
    if (!hint) return;
    const k = immediate ? 1 : 1 - Math.exp(-Math.min(Math.max(dt, 0), 0.05) * 4.8);
    const turn = ((hint.yaw - orbit.yaw + 540) % 360) - 180;
    // The ship moves kilometres per second during hypersonic entry: lock the camera
    // target onto the ship with zero lag and ease only angle, distance and FOV.
    orbit.tx = hint.tx;
    orbit.tz = hint.tz;
    orbit.up = hint.up;
    orbit.yaw = (orbit.yaw + turn * k + 360) % 360;
    orbit.pitch += (hint.pitch - orbit.pitch) * k;
    orbit.dist += (hint.dist - orbit.dist) * k;
    const curFov = orbit.fov || wideLens();
    orbit.fov = curFov + ((hint.fov || wideLens()) - curFov) * k;
    if (immediate) orbit.ty = 0;
  }
  function watchEdl() {
    if (!landingAnim.state.active) return;
    edlUserMoved = false;
    edlFollow = true;
    follow = null; machines?.follow(null);
    orbit.goal = null; orbit.place = null;
    applyEdlCamera(landingAnim.state.cameraHint, 0, true);
    placeCamera(true);
    edlHudActive = false;
    edlHadAction = false;
    edlLastPhase = edlLastAlt = edlLastVel = edlLastEta = '';
  }
  /** Fly to one of the site's views. */
  function goTo(place) {
    const v = viewsOf(site)[place];
    if (!v || !terrain) return;
    edlFollow = false; edlUserMoved = true; edlHudActive = false;
    ctx.stopFollow?.();
    follow = null; machines?.follow(null);
    const s = framed(v, camera.aspect);
    const from = { tx: orbit.tx, tz: orbit.tz, yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, fov: lens(), up: orbit.up || 0 };
    // Where machines are at work the view is of them: the crew at the quarry, the pavers on their pad, wherever they are just now.
    const crew = (place === 'quarry' || place === 'pavers') && machines?.crewAt(v.at[0], v.at[1], v.r * 1.2);
    orbit.goal = { from, to: { tx: (crew || s.target)[0], tz: (crew || s.target)[1], yaw: s.yaw, pitch: s.pitch, dist: s.dist, fov: s.fov || wideLens(), up: s.up || 0 }, t: 0, place };
    setPlaceHud(place);
  }
  /**
   * The HUD's actions. One steps through the places of the base, named for the next of them (the
   * landing zone, the pavers, the quarry, the reactors, the solar field, and round to the town):
   * from a phone held upright most of them are out of the frame or a few pixels on the horizon.
   * The other is the way back to the opening view, offered whenever that is not where the camera
   * is and not what the first already says.
   */
  function placeActions(place) {
    const views = viewsOf(site), have = TOUR.filter((k) => views[k]);
    const out = [];
    if (landingAnim.state.active && !edlFollow) out.push({ label: 'WATCH EDL', primary: true, onClick: watchEdl });
    if (have.length < 2) {
      if (place !== 'base') out.push({ label: WORD.base, onClick: () => goTo('base') });
      return out;
    }
    const next = have[(Math.max(0, have.indexOf(orbit.last || 'base')) + 1) % have.length];
    out.push({ label: WORD[next], onClick: () => goTo(next) });
    if (place !== 'base' && next !== 'base') out.push({ label: WORD.base, onClick: () => goTo('base') });
    return out;
  }
  function setPlaceHud(place, stats) {
    if (!controlsActive || testing || driving || !arrivalHud) return;
    if (place) orbit.last = place;
    const sub = landingAnim.state.active ? edlSubLine(landingAnim.state) : (lastSun ? formatClock(lastSun.ltst) : arrivalHud.sub);
    ctx.hud.set({ ...arrivalHud, theme: lightTheme === false ? 'dark' : lightTheme ? 'light' : arrivalHud.theme, sub, ...(stats ? { stats } : {}), actions: placeActions(place) });
  }
  /** The player has taken the camera: it is at no place now. */
  function freeView() {
    orbit.goal = null;
    if (edlFollow) {
      edlFollow = false; edlUserMoved = true; edlHudActive = false; edlHadAction = false;
      ctx.stopFollow?.();
      if (!follow) setPlaceHud(null);
    } else if (ctx.following?.()) {
      ctx.stopFollow?.();
    }
    if (orbit.place) { orbit.place = null; if (!follow) setPlaceHud(null); }
  }
  const ease = (t) => t * t * (3 - 2 * t);
  function fly(dt) {
    const g = orbit.goal;
    if (!g) return;
    // Longer for a longer way, never long: the ground between is part of the picture.
    // (A frame that took long to draw moves the flight on by a twentieth of a second at most: it never jumps.)
    const far = Math.hypot(g.to.tx - g.from.tx, g.to.tz - g.from.tz);
    g.t = Math.min(1, g.t + Math.min(dt, 0.05) / THREE.MathUtils.clamp(far / 1300, 1.2, 2.8));
    const k = ease(g.t), turn = ((g.to.yaw - g.from.yaw + 540) % 360) - 180;
    orbit.tx = g.from.tx + (g.to.tx - g.from.tx) * k; orbit.tz = g.from.tz + (g.to.tz - g.from.tz) * k;
    orbit.yaw = (g.from.yaw + turn * k + 360) % 360;
    orbit.pitch = g.from.pitch + (g.to.pitch - g.from.pitch) * k + 14 * Math.sin(Math.PI * k) * Math.min(1, far / 1500);
    // Up and back over the middle of a long move, so the plan is seen on the way.
    orbit.dist = Math.exp(Math.log(g.from.dist) + (Math.log(g.to.dist) - Math.log(g.from.dist)) * k) * (1 + 0.9 * Math.sin(Math.PI * k) * Math.min(1, far / 1500));
    orbit.fov = g.from.fov + (g.to.fov - g.from.fov) * k;
    orbit.up = g.from.up + (g.to.up - g.from.up) * k;
    if (g.t >= 1) { orbit.place = g.place; orbit.goal = null; }
  }
  /** A tap on the ground: the place it fell in, if it is one with a view of its own and not the one on show. */
  const tapRay = new THREE.Raycaster(), tapAt = new THREE.Vector2(), tapPoint = new THREE.Vector3();
  function placeAt(clientX, clientY) {
    if (!terrain || !VIEWS[site]) return null;
    const rect = el.getBoundingClientRect();
    tapAt.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    tapRay.setFromCamera(tapAt, camera);
    // March the ray down to the ground (the terrain is not a mesh to cast against).
    const o = tapRay.ray.origin, d = tapRay.ray.direction;
    let t = 0, hit = false;
    for (let i = 0; i < 200 && t < 40000; i++) {
      tapPoint.copy(o).addScaledVector(d, t);
      const h = tapPoint.y - terrain.heightApprox(tapPoint.x, tapPoint.z);
      if (h < 0.5) { hit = true; break; }
      t += Math.max(2, h * 0.6);
    }
    if (!hit) return null;
    let best = null, bestD = Infinity;
    for (const [name, s] of Object.entries(VIEWS[site])) {
      const dist = Math.hypot(tapPoint.x - s.at[0], tapPoint.z - s.at[1]) / s.r;
      if (dist < 1 && dist < bestD && name !== orbit.place) { best = name; bestD = dist; }
    }
    return best;
  }
  const targetGround = () => terrain.heightApprox(orbit.tx, orbit.tz) + 2;
  function placeCamera(immediate = false) {
    const ty = terrain ? targetGround() + (orbit.up || 0) : 0;
    orbit.ty += (ty - orbit.ty) * (immediate || edlFollow || orbit.ty === 0 ? 1 : 0.2);
    const yaw = orbit.yaw * Math.PI / 180, p = orbit.pitch * Math.PI / 180;
    const ch = Math.cos(p) * orbit.dist;
    let x = orbit.tx + Math.sin(yaw) * ch, z = orbit.tz - Math.cos(yaw) * ch, y = orbit.ty + Math.sin(p) * orbit.dist;
    if (terrain) {
      // Low over the ground the floor is the ground as it really is there (graded pads and banks included).
      const rough = terrain.heightApprox(x, z);
      const g = Math.max(rough, y < rough + 12 ? terrain.heightOnce(x, z) : -1e9) + 1.6;
      if (y < g) y = g;
      // Boulders stand on the ground: low down, the floor is the top of whichever one the camera is over.
      if (y < g + 14) y = Math.max(y, stoneFloor(terrain, x, z, camera.near));
    }
    setLens();
    camera.position.set(x, y, z);
    camera.lookAt(orbit.tx, orbit.ty, orbit.tz);
    restCam.copy(camera.position);
    descent.place(); // Orbit hand-over
  }
  const el = ctx.canvas;
  function shiftTarget(x, z) {
    orbit.tx += x;
    orbit.tz += z;
    const dx = orbit.tx - LIMITS.cx, dz = orbit.tz - LIMITS.cz, r = Math.hypot(dx, dz);
    if (r > LIMITS.range) { orbit.tx = LIMITS.cx + dx * LIMITS.range / r; orbit.tz = LIMITS.cz + dz * LIMITS.range / r; }
  }
  function panMeters(right, fwd) {
    const yaw = orbit.yaw * Math.PI / 180;
    // Camera sits at bearing yaw from the target: forward = (-sin, cos), right = (-cos, -sin) in x, z.
    shiftTarget(-Math.cos(yaw) * right - Math.sin(yaw) * fwd, -Math.sin(yaw) * right + Math.cos(yaw) * fwd);
    freeView();
  }
  function tapSite(e) {
    // A tap on a working machine stays with it; a tap on a place flies to its view.
    const rect = el.getBoundingClientRect(), hit = machines?.pick({ x: ((e.clientX - rect.left) / rect.width) * 2 - 1, y: -((e.clientY - rect.top) / rect.height) * 2 + 1 }, camera);
    if (hit) { follow = machines.follow(hit); followWord = ''; orbit.goal = null; orbit.place = null; orbit.dist = Math.min(orbit.dist, 70); econ.thing(hit.id); return; }
    const place = markers.pick(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height, camera) || placeAt(e.clientX, e.clientY);
    if (econ.tap(e.clientX, e.clientY, !!place)) return;
    if (place) goTo(place);
  }
  const econ = mountEcon(ctx, { scene, camera, orbit, el, site: () => site, terrain: () => terrain, unfollow, onDrive: (pick) => { startLiveDrive(pick); } });

  // ---- driving a machine that stands on the site, by hand
  // The rover physics of the test range, on the real ground, from where the machine
  // stands, with what its battery holds. Its own drawing is hidden while it is driven.
  // Parked again, an owner's drive is sent to the server, which moves it there and
  // takes the energy from its battery (POST /api/machines/:id/manual-drive). Anyone
  // else's is a drive on this page only: the machine is back where it was afterwards.
  let live = null, driveToken = 0;
  const econRoot = () => ctx.ui.querySelector?.('.econ');
  function hideEcon(on) {
    if (econ.setDriving) { econ.setDriving(on); return; }
    const root = econRoot();
    if (!root) return;
    if (on) { live.econHidden = root.hidden; root.hidden = true; } else root.hidden = live?.econHidden ?? false;
  }
  async function startLiveDrive({ id, thing, now: at, design, stats, isOwner } = {}) {
    if (!thing || !terrain || testing || !entered || !controlsActive || descent.active) return;
    if (live) rover?.exit?.();
    if (live) stopLiveDrive(null);
    const token = ++driveToken, current = () => token === driveToken && entered && !testing;
    try {
      design ??= (await ctx.session.get(`/api/designs/${encodeURIComponent(thing.design_id)}`).catch(() => null))?.design;
    } catch { design = null; }
    if (!design || !current()) return;
    if (!stats?.ok) stats = computeDesign(design);
    if (!stats?.ok) return;
    const pos = at?.pos ?? thing.state?.pos, deg = at?.heading ?? thing.state?.heading ?? 0;
    if (!Array.isArray(pos) || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;
    const battery = at?.battery_Wh ?? thing.state?.battery_Wh;
    // Headings on the server are degrees, turning left from +X: the rover's are radians, the same way.
    const spawn = { x: pos[0], z: pos[1], heading: (Number.isFinite(deg) ? deg : 0) * Math.PI / 180 };
    listen(false);
    follow = null; machines?.follow(null);
    orbit.goal = null; orbit.place = null;
    live = { id, isOwner: !!isOwner, econHidden: false };
    driving = true;
    landed?.setHidden?.(id);
    hideEcon(true);
    const within = (base?.obstacles || []).filter((o) => Math.hypot(o.center.x - spawn.x, o.center.z - spawn.z) < 1500);
    const name = String(thing.name || 'MACHINE').toUpperCase();
    const hudBase = { theme: (lastSun?.elevation ?? 0) > 1.5 ? 'light' : 'dark', back: () => rover?.exit?.(),
      crumb: ['MARS', SITES[site].name.toUpperCase(), name], sub: isOwner ? 'LIVE BATTERY' : 'LOCAL DRIVE · VEHICLE BATTERY' };
    let next = null;
    try {
      next = await createRover({
        design, stats, terrain, scene, camera, canvas: ctx.canvas, hud: ctx.hud, ui: ctx.ui, spawn,
        initialBatteryWh: Number.isFinite(battery) ? battery : undefined, liveVehicle: { id, name: thing.name, isOwner: !!isOwner },
        onExit: stopLiveDrive, hudBase, getSun: () => lastSun, obstacles: within, lighting: look ? rig : null, isCurrent: current,
      });
    } catch (error) {
      console.warn('live drive', error);
    }
    if (!current() || !next) { next?.dispose(); if (token === driveToken) stopLiveDrive(null); return; }
    rover = next;
    setLens();
    if (controlsActive) rover.setActive(true);
  }
  function stopLiveDrive(summary) {
    const drive = live;
    if (!drive) return;
    driveToken++;
    const r = rover;
    rover = null;
    r?.dispose();
    landed?.setHidden?.(null);
    hideEcon(false);
    live = null;
    driving = false;
    if (summary && Number.isFinite(summary.x) && Number.isFinite(summary.z) && terrain) {
      // The site's camera takes over where the machine was parked.
      orbit.tx = summary.x; orbit.tz = summary.z; orbit.up = 0;
      orbit.dist = THREE.MathUtils.clamp(orbit.dist, 18, 45);
      placeCamera(true);
    }
    if (controlsActive && entered) { listen(true); setPlaceHud(null); }
    if (drive.isOwner && summary && (summary.energyUsed_J > 0 || summary.moved_m > 0.05)) {
      Promise.resolve().then(() => ctx.session.post(`/api/machines/${encodeURIComponent(drive.id)}/manual-drive`,
        { pos: [summary.x, summary.z], heading: summary.headingDeg, energy_J: summary.energyUsed_J, path: summary.path }))
        .catch((err) => {
          const code = String(err?.code || err?.message || 'REFUSED').replace(/_/g, ' ').toUpperCase();
          ctx.hud.hint?.(`NOT SAVED · ${code}`, 3500);
        });
    }
  }
  const controls = siteCamera({
    canvas: el, hud: ctx.hud.el, camera, distance: () => orbit.dist,
    groundHeight: (x, z) => orbit.dist <= 30 ? terrain.heightOnce(x, z) : terrain.heightApprox(x, z),
    blocked: () => testing || driving || descent.active,
    locked: () => !!follow,
    begin() {
      orbit.goal = null;
      // Preserve the displayed height if the flight was still easing it.
      orbit.up = orbit.ty - targetGround();
    },
    drag(orbitDrag) {
      freeView();
      if (orbitDrag) unfollow();
    },
    shift: shiftTarget, place: () => placeCamera(true), tap: tapSite,
    change({ scale = 1, turn = 0, dx = 0, dy = 0 }) {
      if (edlFollow) freeView();
      orbit.dist = THREE.MathUtils.clamp(orbit.dist * scale, LIMITS.minDist, LIMITS.maxDist);
      orbit.yaw = THREE.MathUtils.euclideanModulo(orbit.yaw + dx * 0.3 - THREE.MathUtils.radToDeg(turn), 360);
      // The landing view can look up until the player raises it into the normal pitch range.
      orbit.pitch = THREE.MathUtils.clamp(orbit.pitch + dy * 0.22, Math.min(orbit.pitch, LIMITS.minPitch), LIMITS.maxPitch);
    },
  });
  const keys = new Set();
  const onKey = (e) => { if (e.type === 'keydown') keys.add(e.code); else keys.delete(e.code); };
  function listen(on) {
    const f = on ? 'addEventListener' : 'removeEventListener';
    controls.listen(on);
    window[f]('keydown', onKey); window[f]('keyup', onKey);
    if (!on) { controls.reset(); keys.clear(); }
  }

  async function loadDesign(query) {
    let design;
    if (query.file) {
      if (!query.file.startsWith('/content/')) return null;
      const url = new URL(query.file, location.origin);
      const path = decodeURIComponent(url.pathname);
      if (url.origin !== location.origin || !path.startsWith('/content/') ||
          path.includes('\\') || path.split('/').some((part) => part === '..' || part === '.')) return null;
      const response = await fetch(url, { mode: 'same-origin', redirect: 'error' });
      if (!response.ok) return null;
      design = await response.json();
    } else if (query.test) {
      ({ design } = await ctx.session.get(`/api/designs/${encodeURIComponent(query.test)}`));
    } else return null;
    const stats = computeDesign(design);
    return stats.ok ? { design, stats } : null;
  }

  function siteInfo() {
    const s = SITES[site];
    return { lat: terrain?.meta.lat ?? s.lat, lon: terrain?.meta.lon ?? s.lon };
  }

  const SUN_LOW = new THREE.Color('#ffc995'), SUN_HIGH = new THREE.Color('#fff1dc');
  const SKY_NIGHT = new THREE.Color('#4a5a92'), GROUND_DAY = new THREE.Color('#7a4634'), GROUND_NIGHT = new THREE.Color('#251c30');
  function applyLight() {
    const { lat, lon } = siteInfo();
    const sun = descent.sun(sunAtSite(lat, lon, now()));
    camera.userData.px = ctx.renderer.getPixelRatio();
    const camAlt = terrain && !descent.active ? Math.max(0, camera.position.y - terrain.heightApprox(camera.position.x, camera.position.z)) : 0;
    sky.update(sun, camera, lat, look, camAlt);
    const st = sky.state, el = sun.elevation;
    const up = THREE.MathUtils.smoothstep(el, 0, 7);
    // Lights live in camera-relative space so their direction is all that matters.
    sunLight.position.set(...sun.dir).multiplyScalar(1000).add(camera.position);
    sunLight.target.position.copy(camera.position);
    sunLight.intensity = 2.7 * up;
    sunLight.color.copy(SUN_LOW).lerp(SUN_HIGH, THREE.MathUtils.smoothstep(el, 4, 20));
    // Near-vertical night fill keeps the graded banks from reading as long shadows.
    nightLight.position.set(-0.07, 1, 0.08).multiplyScalar(1000).add(camera.position);
    nightLight.target.position.copy(camera.position);
    nightLight.intensity = 1.25 * (1 - st.day);
    hemi.color.copy(st.horizon).lerp(SKY_NIGHT, 1 - st.day);
    hemi.groundColor.copy(GROUND_DAY).lerp(GROUND_NIGHT, 1 - st.day);
    hemi.intensity = 0.75 + 0.8 * (1 - st.day);
    scene.fog.color.copy(sky.fogColor);
    descent.haze(sky, scene.fog); // Orbit hand-over
    scene.fog.density = sky.uniforms.uFogDensity.value;
    if (look) {
      rig.setEnv({ sunDir: sky.uniforms.uSunDir.value, elevation: el, zenith: sky.uniforms.uZenith.value, horizon: sky.uniforms.uHorizon.value, ground: site === 'korolev' ? ICE_TONE : GROUND_TONE, day: st.day });
      if (descent.active) descent.farHaze(rig); // Orbit hand-over
      else rig.uniforms.uLHaze.value.z = Math.min(rig.look.haze.max, 1 - 0.68 * (st.highAtm || 0));
      lookFrame();
    }
    const lampsOn = 1 - THREE.MathUtils.smoothstep(el, -4, 4);
    terrain?.setLamps(lampPick, lampsOn);
    base?.setLight(lampsOn, sky.uniforms.uNight.value);
    machines?.setLight(lampsOn);
    // (A machine's work lights fall on the ground and on what stands in them: its own tool first.)
    const work = lampsOn > 0.05 && machines && !testing ? machines.workLights : NO_LIGHTS;
    terrain?.setWorkLights(work);
    base?.setWorkLights(work, lampsOn);
    // Dark ink on a bright sky, light ink once the sky darkens (night or dark upper atmosphere).
    const light = el > 1.5 && !((st.highAtm || 0) > 0.45);
    if (controlsActive && light !== lightTheme) { lightTheme = light; ctx.hud.theme(light ? 'light' : 'dark'); }
    lastSun = sun;
    return sun;
  }

  // Lamps that sit together light the ground as one pool.
  function clusterLamps(list) {
    const out = [];
    for (const l of list) {
      if (!(l.range > 0)) continue;
      const c = out.find((o) => Math.hypot(o.x - l.x, o.z - l.z) < 7 && Math.abs(o.y - l.y) < 4);
      if (c) c.range = Math.max(c.range, l.range); else out.push({ x: l.x, y: l.y, z: l.z, range: l.range });
    }
    return out;
  }
  function pickLamps() {
    const p = camera.position;
    lampPick = lampClusters.map((l) => [l, (l.x - p.x) ** 2 + (l.z - p.z) ** 2 - l.range * l.range * 4]).sort((a, b) => a[1] - b[1]).slice(0, 8).map((a) => a[0]);
  }
  /**
   * Where a design is put down on the test range: open ground beside the base,
   * never inside it. It starts from a spot 120 m behind the cargo district (read
   * from the layout: the bases move when they are laid out again), and takes the
   * nearest place to that which is clear of every district, road and pad, with
   * no stone to start on or against and nothing built close by. Tall things are
   * kept well off, so they do not stand over the picture. The design faces the base.
   * The spot is natural ground with room to dig: nothing the base has made or
   * placed within ROOM_M of it (the ground nearer than that to the founder's is
   * not the range's to cut: terrain.kept).
   */
  function rangeStart() {
    const L = base?.layout, c = L?.core, yard = (L?.areas || []).find((a) => a.id === 'cargo');
    if (!c?.view || !Array.isArray(c.plaza) || !yard) {
      const t = L?.views?.base?.target;
      return Array.isArray(t) ? { at: [t[0] + 500, t[1] + 500], face: t } : { at: [0, 0], face: [100, 0] };
    }
    const mid = middle(yard.polygon), side = [-c.view.toward[1], c.view.toward[0]];
    const off = (p) => (p[0] - c.plaza[0]) * side[0] + (p[1] - c.plaza[1]) * side[1], sgn = Math.sign(off(mid)) || 1;
    const back = Math.max(...yard.polygon.map((p) => off(p) * sgn)) - off(mid) * sgn + 120;
    return { at: [mid[0] + side[0] * sgn * back, mid[1] + side[1] * sgn * back], face: mid };
  }
  function rangeSpawn(id, span = 4, at = null) {
    // ?spawn=x,z,heading (metres, degrees) puts the design down somewhere else, for checking a place by eye.
    const want = at == null ? [] : String(at).split(',').map(Number);
    if (want.length >= 2 && want.every(Number.isFinite)) return { x: want[0], z: want[1], heading: (want[2] || 0) * Math.PI / 180 };
    const { at: [ox, oz], face: [sx, sz] } = rangeStart();
    const room = Math.max(5, span * 1.5);
    const near = (base?.obstacles || []).filter((o) => Math.hypot(o.center.x - ox, o.center.z - oz) < 420);
    const worked = [...(base?.layout?.graded || []), ...(base?.layout?.areas || []).filter((a) => a.kind !== 'landing_zone')].map((g) => g.polygon).filter((poly) => poly?.length >= 3);
    const inside = (poly, x, z) => {
      let hit = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i], b = poly[j];
        if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
      }
      return hit;
    };
    const ways = (base?.layout?.links || []).filter((l) => l.type === 'road' && Array.isArray(l.points));
    const onWay = (x, z) => ways.some((l) => {
      for (let i = 0; i + 1 < l.points.length; i++) {
        const [ax, az] = l.points[i], [bx, bz] = l.points[i + 1], ux = bx - ax, uz = bz - az, k = Math.min(1, Math.max(0, ((x - ax) * ux + (z - az) * uz) / (ux * ux + uz * uz || 1)));
        if (Math.hypot(x - ax - ux * k, z - az - uz * k) < l.width_m / 2 + room + 2) return true;
      }
      return false;
    });
    const ROOM_M = 45, works = terrain.model?.works;
    const clear = (x, z) => {
      if (works?.count && works.keep(x, z) < ROOM_M) return false;
      if (terrain.rocksNear(x, z, room).some((r) => r.radius > 0.12) || onWay(x, z)) return false;
      if (Math.abs(terrain.heightApprox(x + 6, z) - terrain.heightApprox(x - 6, z)) > 1.6 || Math.abs(terrain.heightApprox(x, z + 6) - terrain.heightApprox(x, z - 6)) > 1.6) return false;
      for (const d of [[0, 0], [room, 0], [-room, 0], [0, room], [0, -room]]) if (worked.some((poly) => inside(poly, x + d[0], z + d[1]))) return false;
      for (const o of near) {
        const tall = o.half.y * 2;
        if (Math.hypot(o.center.x - x, o.center.z - z) < Math.hypot(o.half.x, o.half.z) + room + (tall > 12 ? tall * 2.5 : 4)) return false;
      }
      return true;
    };
    let x = ox, z = oz;
    search: for (let ring = 0; ring <= 48; ring++) {
      for (let k = 0; k < (ring ? 8 + ring : 1); k++) {
        const a = k * 2 * Math.PI / (8 + ring) + ring * 0.4, px = ox + Math.cos(a) * ring * 8, pz = oz + Math.sin(a) * ring * 8;
        if (clear(px, pz)) { x = px; z = pz; break search; }
      }
    }
    return { x, z, heading: Math.atan2(-(sz - z), sx - x) };
  }

  function nearPlane() {
    const g = terrain.heightApprox(camera.position.x, camera.position.z);
    const h = Math.max(0.5, camera.position.y - g);
    let near = THREE.MathUtils.clamp(h * 0.25, 0.1, 30);
    if (landingAnim.state.active && edlFollow) {
      near = Math.min(near, THREE.MathUtils.clamp(orbit.dist * 0.06, 0.5, 8));
    }
    if (Math.abs(near - camera.near) > camera.near * 0.15) { camera.near = near; camera.updateProjectionMatrix(); }
  }

  function releaseControls() {
    controlsActive = false;
    // Leaving in the middle of a drive parks the machine where it is.
    if (live) { const s = rover?.summary?.(); stopLiveDrive(s ?? null); }
    listen(false);
    rover?.dispose();
    rover = null;
    // What was dug on the test range stays on the test range: the site is put back as it was.
    if (testing && terrain) { terrain.clearDig(); DUG.get(site)?.clear(); machines?.forgetGround(); }
    testing = false;
    entered = false;
  }

  // ---- a site being made ready
  // One at a time. enter() runs it flat out; prewarm() runs the same work behind
  // another scene, a few milliseconds a frame, and builds the opening view too.
  // The site on show (terrain, base) is left alone until enter() takes the new one.
  let making = null;
  const warmCam = new THREE.PerspectiveCamera(52, 1, 0.3, 400000);
  const nextFrame = () => new Promise((resolve) => {
    let done = false;
    const go = () => { if (!done) { done = true; resolve(); } };
    requestAnimationFrame(go);
    setTimeout(go, 80);              // a hidden tab draws no frames
  });
  function prepare(id) {
    const job = { id, urgent: false, cancelled: false, terrain: null, base: null, progress: null, warmed: false, longest: 0, since: performance.now() };
    const live = () => !job.cancelled;
    // Between two breaths the frame is held: the longest such stretch is what a player could feel (kept for measuring).
    const breathe = () => {
      if (job.urgent) return undefined;
      job.longest = Math.max(job.longest, performance.now() - job.since);
      return nextFrame().then(() => { job.since = performance.now(); });
    };
    job.built = (async () => {
      const ground = await createTerrain(id, { renderer: ctx.renderer, progress: (v) => job.progress?.(v), camera, skyUniforms: sky.uniforms, breathe });
      if (!live()) { ground.dispose(); return false; }
      job.terrain = ground;
      // (The ground under the base is the terrain's already: the base stands its things on it.)
      const placed = await loadBase(id, { terrain: ground, isCurrent: live, breathe }).catch(() => null);
      if (!live()) { placed?.dispose(); return false; }
      job.base = placed;
      return true;
    })();
    job.warm = job.built.then(async (ok) => {
      if (!ok || job.urgent) return;
      // The opening view, as a phone or a desktop will frame it.
      const size = ctx.renderer.getSize(new THREE.Vector2());
      warmCam.aspect = size.x / Math.max(1, size.y);
      const t = job.terrain, view = framed((composeViews(id, job.base?.layout, t.heightApprox) || FALLBACK).base, warmCam.aspect);
      warmCam.fov = view.fov || (warmCam.aspect < 1 ? Math.min(72, 52 + (1 - warmCam.aspect) * 40) : 52);
      warmCam.updateProjectionMatrix();
      const ty = t.heightApprox(view.target[0], view.target[1]) + 2, yaw = view.yaw * Math.PI / 180, pitch = view.pitch * Math.PI / 180, ch = Math.cos(pitch) * view.dist;
      const x = view.target[0] + Math.sin(yaw) * ch, z = view.target[1] - Math.cos(yaw) * ch;
      warmCam.position.set(x, Math.max(ty + Math.sin(pitch) * view.dist, t.heightApprox(x, z) + 1.6), z);
      warmCam.lookAt(view.target[0], ty, view.target[1]);
      warmCam.updateMatrixWorld();
      job.warmed = await t.warm(warmCam, { slice: 5, breathe, isCurrent: () => live() && !job.urgent });
      api.prewarmed = { site: id, longest: Math.round(job.longest * 10) / 10 };
    }).catch(() => {});
    return job;
  }
  function cancel(job) {
    if (!job) return;
    job.cancelled = true;
    job.terrain?.dispose(); job.base?.dispose();
    job.terrain = job.base = null;
    if (making === job) making = null;
  }
  const siteOf = (route) => (SITES[route?.args?.[0]]?.body === 'mars' ? route.args[0] : 'jezero');
  /**
   * The address that says what is on show: a site that exists, and a design only
   * if one loaded. Everything else in it is kept exactly as it was written.
   */
  function canonical(route, id, hasDesign) {
    const query = (route.hash.split('?')[1] || '').split('&').filter((pair) => {
      if (!pair) return false;
      const key = decodeURIComponent(pair.split('=')[0]);
      return hasDesign || !(key === 'test' || key === 'file' || key === 'spawn');
    }).join('&');
    return '#/mars/' + id + (query ? '?' + query : '');
  }

  const api = {
    scene, camera, state,
    get terrain() { return terrain; },
    get base() { return base; },
    get machines() { return machines; },
    get landed() { return landed; },
    get landingAnim() { return landingAnim; },
    get markers() { return markers; },
    get rover() { return rover; },
    /** Read-only observability for articulated `adf/1` V3 pose streaming (zero UI chrome). */
    v3PosesStats: () => machines?.v3Poses?.stats ?? null,
    v3MachineInfo: (id) => machines?.v3Poses?.getMachineInfo?.(id) ?? null,
    v3AttachedIds: () => machines?.v3Poses?.listAttached?.() ?? [],
    /** A machine on the site driven by hand: { id, isOwner } or null; and the way in and out (what DRIVE does). */
    get liveDrive() { return live && { id: live.id, isOwner: live.isOwner }; },
    startLiveDrive, stopLiveDrive: () => rover?.exit?.(),
    get light() { return rig; },
    looks: LOOKS,
    setLook(preset) { applyLook(preset); },
    orbit,
    /** The site's views by name, and a way to fly to one (what a tap on the place does). */
    get views() { return VIEWS; }, goTo,
    /** Puts the camera at one of the site's views at once, as this screen frames it (for pictures and checks). */
    show(place = 'base') { if (site && !testing) { shot(site, place); orbit.ty = 0; } },
    render(renderer) {
      if (look) rig.render(renderer, scene, camera); else renderer.render(scene, camera);
    },
    // Orbit hand-over
    orbitSite: () => entered && !testing ? site : null,
    setOrbitCamera: descent.set,
    activate,
    async enter(route, { fromOrbit, staged } = {}) {
      const token = ++enterToken;
      // Where the time to the first frame went, in ms since enter() began (tools/mars/arrive.mjs prints it).
      const began = performance.now(), timing = {}, mark = (k) => { timing[k] = Math.round(performance.now() - began); };
      api.timing = timing;
      const isCurrent = () => token === enterToken;
      const progress = (value) => { if (isCurrent()) ctx.progress(value); };
      releaseControls();
      econ.exit();
      descent.set(null);
      const id = siteOf(route);
      const designPromise = loadDesign(route.query).catch(() => null);
      if (id !== site) {
        // A site already being made ready (prewarm) is taken over and hurried; any other is dropped.
        if (making && making.id !== id) cancel(making);
        const job = making || (making = prepare(id));
        job.urgent = true; job.progress = progress;
        const ok = await job.built;
        if (!isCurrent()) { job.urgent = false; return; }      // kept as it is: the next enter() or prewarm() decides what becomes of it
        if (making === job) making = null;
        if (!ok || !job.terrain) throw new Error('Mars site did not load');
        landingAnim.clear();
        if (terrain) { scene.remove(terrain.group); terrain.dispose(); terrain = null; }
        crew(null);
        if (base) { scene.remove(base.group); base.dispose(); base = null; }
        lampClusters = []; lampPick = [];
        terrain = job.terrain; base = job.base; site = id;
        crew(base, id);
        job.terrain = job.base = null;
        terrain.group.renderOrder = GROUND_ORDER;
        scene.add(terrain.group);
        if (base) {
          scene.add(base.group);
          lampClusters = clusterLamps(base.lamps);
          lampTimer = 0;
        }
        Object.assign(LIMITS, planExtent(base?.layout));
        VIEWS[id] = composeViews(id, base?.layout, terrain.heightApprox) || undefined;
        placeMarkers();
        mark('site');
      } else {
        cancel(making);
        if (!base) {
          // The base did not load last time (the server was away): try again.
          const next = await loadBase(id, { terrain, isCurrent }).catch(() => null);
          if (!isCurrent()) { next?.dispose(); return; }
          if (next) {
            base = next;
            crew(base, id);
            scene.add(base.group);
            lampClusters = clusterLamps(base.lamps);
            lampTimer = 0;
            Object.assign(LIMITS, planExtent(base.layout));
            VIEWS[id] = composeViews(id, base.layout, terrain.heightApprox) || undefined;
            placeMarkers();
          }
        }
      }
      const range = await designPromise;
      if (!isCurrent()) return;
      // The address says what is shown: an unknown site is Jezero, a design that does not load is no test range.
      const shown = canonical(route, id, !!range);
      const plain = '#/mars/' + route.args.join('/') + (route.hash.includes('?') ? '?' + route.hash.split('?')[1] : '');
      if (shown !== plain) {
        // (Replaced, not pushed: the wrong address was never a place to go back to.)
        if (location.hash === route.hash) { history.replaceState(history.state, '', shown); ctx.replace?.(shown); }
        route = { ...route, hash: shown, args: [id], query: Object.fromEntries(new URLSearchParams(shown.split('?')[1] || '')) };
      }
      watchGround();
      if (!rig && route.query.depth === '24') deepQuery = true;
      applyLook(pickLook(route.query));
      // The first arrival can be at night, before the rig draws a shadow pass.
      if (look) ctx.renderer.initRenderTarget(rig.targets.shadow);
      // ?at=16.7 shows the site at that local solar hour, for judging light. Without it the time is real.
      const at = route.query.at == null ? NaN : Number(route.query.at);
      if (at >= 0 && at < 24) {
        const { lat, lon } = siteInfo();
        const cur = sunAtSite(lat, lon, Date.now()).ltst;
        state.timeOverride = Date.now() + ((((at - cur) % 24) + 24) % 24) * 3698968;
      } else state.timeOverride = null;
      testing = !!range;
      // (On the test range the ground is the driver's to dig: the machines stand parked there.)
      if (testing) machines?.stop(); else machines?.start();
      setLens();                                   // (the test range is driven with the screen's own wide lens)
      lightTheme = null;
      const sun = applyLight();
      const hudBase = { theme: sun.elevation > 1.5 ? 'light' : 'dark', back: testing ? '#/factory' : marsOrbitLink(route.query), crumb: [testing ? 'TEST RANGE' : 'MARS', SITES[id].name.toUpperCase()], sub: formatClock(sun.ltst) };
      arrivalHud = hudBase;
      edlUserMoved = false; edlFollow = false; edlHudActive = false; edlHadAction = false; edlLastSub = '';
      edlLastPhase = edlLastAlt = edlLastVel = edlLastEta = '';
      edlWatchId = route.query.watch ? String(route.query.watch).trim() : null;
      edlAutoFollowedId = null;
      if (range) {
        landingAnim.clear();
        const spawn = rangeSpawn(id, Math.max(...range.stats.bbox.size), route.query.spawn);
        // The base is 800 things over kilometres: the physics is given the ones a drive from here could reach.
        const within = (base?.obstacles || []).filter((o) => Math.hypot(o.center.x - spawn.x, o.center.z - spawn.z) < 1500);
        const next = await createRover({
          ...range, terrain, scene, camera,
          canvas: ctx.canvas, hud: ctx.hud, ui: ctx.ui, spawn,
          hudBase, getSun: () => lastSun, obstacles: within, lighting: look ? rig : null, isCurrent,
        });
        if (!isCurrent()) { next?.dispose(); return; }
        rover = next;
      } else {
        shot(id); orbit.ty = 0;
        if (edlWatchId) void ctx.refreshWorld?.();
        landingAnim.setRoute(route);
        landingAnim.setLighting(look ? rig : null);
        const edl = landingAnim.update(0, ctx.serverNow?.() ?? Date.now(), Date.now());
        if (edl.active && (edl.demo || (edlWatchId && String(edl.transit?.ship_id) === edlWatchId)) && edl.cameraHint) {
          edlFollow = true;
          if (!edl.demo && edl.transit?.ship_id) edlAutoFollowedId = String(edl.transit.ship_id);
          orbit.place = null;
          applyEdlCamera(edl.cameraHint, 0, true);
        }
        placeCamera(true);
        nearPlane();
      }
      if (fromOrbit && !testing && !edlFollow) { descent.set(fromOrbit, 1); placeCamera(); }
      descent.bindTerrain();
      mark('look');
      // Only what the first frame needs is built before it is drawn (the view the
      // camera arrives with: from orbit that is the site from far above). The rest
      // comes in over the following frames, inside the terrain's own allowance.
      await terrain.warm(camera, { progress, focus: rover?.object.position, isCurrent, first: true });
      mark('warm');
      if (!isCurrent()) return;
      entered = true;
      if (!testing) econ.enter(id, route.query);
      clockTimer = 0;
      if (staged) applyLight(); else activate();
      // The hill shadows are there for the first frame, from a coarse reading of the
      // ground; the bake sharpens them in its slices afterwards (gfx/heightShadow.js).
      if (look) rig.heightShadow.settle(lookFocus);
      mark('bake');
    },
    /**
     * Gets a site ready behind another scene: its data, its ground, its base and
     * the patches of its opening view, a few milliseconds a frame, showing
     * nothing. enter() for the same site then takes over what is done (and
     * hurries what is not); enter() or prewarm() for another site drops it.
     * Resolves when the work is done or given up. route: as for enter().
     */
    async prewarm(route) {
      if (entered) return;
      const id = siteOf(route);
      if (id === site && terrain) return;
      if (making?.id === id) return making.warm;
      if (making?.urgent) return;          // enter() is waiting for that one: it is not ours to drop
      cancel(making);
      const job = making = prepare(id);
      return job.warm;
    },
    /**
     * Lets go of everything the scene holds on the GPU and nearly all it holds in
     * memory: the ground and its atlas, the base, the lighting rig with its maps,
     * the sky's buffers. For a scene that has been left for a while (the shell
     * calls it, and may then drop the scene altogether). The scene itself stays
     * whole: enter() builds all of it again, as on a first visit.
     */
    release() {
      if (entered) return;                 // on show: not now
      enterToken++;
      descent.set(null);
      releaseControls();
      cancel(making);
      landingAnim.dispose();
      crew(null);
      if (terrain) { scene.remove(terrain.group); terrain.dispose(); terrain = null; }
      if (base) { scene.remove(base.group); base.dispose(); base = null; }
      forgetBase(); forgetMachines();
      site = null; watched = null; rockMeshes = []; rocksSeen = -1; groundFor = null; dug = null;
      lampClusters = []; lampPick = [];
      markers.set([]); markers.setLighting(null);
      if (rig) { sky.setLighting(null); rig.dispose(); rig = null; }
      look = null;
      sky.group.traverse((o) => { o.geometry?.dispose(); if (o.material) for (const m of [].concat(o.material)) m.dispose(); });
      if (typeof window !== 'undefined' && window.__adfMars === debugHandle) delete window.__adfMars;
    },
    exit() {
      enterToken++;
      descent.set(null);
      landingAnim.clear();
      edlFollow = false; edlHudActive = false; edlHadAction = false; edlLastSub = '';
      edlLastPhase = edlLastAlt = edlLastVel = edlLastEta = '';
      edlWatchId = null; edlAutoFollowedId = null;
      machines?.stop(); follow = null;
      releaseControls();
      econ.exit();
      document.body.classList.remove('theme-light');
    },
    update(dt) {
      if (!entered) return;
      const edl = !testing && !driving && !descent.active ? landingAnim.update(dt, ctx.serverNow?.() ?? Date.now(), Date.now()) : null;
      if (edl?.active && !edlUserMoved) {
        if (edl.demo) edlFollow = true;
        else if (edlWatchId && String(edl.transit?.ship_id) === edlWatchId && edlAutoFollowedId !== edlWatchId) {
          edlFollow = true;
          edlAutoFollowedId = edlWatchId;
          orbit.place = null;
          if (edl.cameraHint) applyEdlCamera(edl.cameraHint, 0, true);
        }
      }
      if (!testing && !driving && !controls.active) {
        if (!descent.active) fly(dt);
        if (!descent.active) {
          if (keys.size) orbit.goal = null;
          const k = Math.max(4, orbit.dist * 0.7) * dt;
          if (keys.has('KeyW') || keys.has('ArrowUp')) panMeters(0, k);
          if (keys.has('KeyS') || keys.has('ArrowDown')) panMeters(0, -k);
          if (keys.has('KeyA') || keys.has('ArrowLeft')) { orbit.yaw = (orbit.yaw + 50 * dt) % 360; freeView(); }
          if (keys.has('KeyD') || keys.has('ArrowRight')) { orbit.yaw = (orbit.yaw - 50 * dt + 360) % 360; freeView(); }
        }
        if (edl?.active && edlFollow && edl.cameraHint) {
          applyEdlCamera(edl.cameraHint, dt, false);
        } else if (follow) {
          // The camera keeps the machine it was sent after in the middle of the frame, and says in a word what it is doing.
          const at = follow();
          if (!at) unfollow();
          else {
            orbit.tx = at.x; orbit.tz = at.z;
            if (at.label[1] !== followWord && controlsActive) { followWord = at.label[1]; setPlaceHud(null, [at.label]); }
          }
        }
        placeCamera();
      }
      if (controlsActive && !testing && !driving && !descent.active) {
        if (edl?.active) {
          const sub = edlSubLine(edl);
          if (edlFollow) {
            const phase = edlPhaseWord(edl);
            const altStr = formatEdlAlt(edl.altitude);
            const velStr = `${Math.round(edl.speed)} M/S`;
            const etaStr = formatFlightEta(edl.mission.remainingS);
            if (!edlHudActive) {
              edlHudActive = true; edlHadAction = false; edlLastSub = sub;
              edlLastPhase = phase; edlLastAlt = altStr; edlLastVel = velStr; edlLastEta = etaStr;
              setPlaceHud(null, [['PHASE', phase], ['ALT', altStr], ['VEL', velStr], ['ETA', etaStr]]);
            } else {
              if (phase !== edlLastPhase) { edlLastPhase = phase; ctx.hud.stat('PHASE', phase); }
              if (altStr !== edlLastAlt) { edlLastAlt = altStr; ctx.hud.stat('ALT', altStr); }
              if (velStr !== edlLastVel) { edlLastVel = velStr; ctx.hud.stat('VEL', velStr); }
              if (etaStr !== edlLastEta) { edlLastEta = etaStr; ctx.hud.stat('ETA', etaStr); }
              if (sub !== edlLastSub) { edlLastSub = sub; ctx.hud.sub(sub); }
            }
          } else {
            if (edlHudActive || !edlHadAction) {
              edlHudActive = false; edlHadAction = true; edlLastSub = sub;
              edlLastPhase = edlLastAlt = edlLastVel = edlLastEta = '';
              setPlaceHud(orbit.place || null);
            } else if (sub !== edlLastSub) {
              edlLastSub = sub; ctx.hud.sub(sub);
            }
          }
        } else if (edlFollow || edlHudActive || edlHadAction) {
          edlFollow = false; edlHudActive = false; edlHadAction = false; edlLastSub = '';
          edlLastPhase = edlLastAlt = edlLastVel = edlLastEta = '';
          setPlaceHud(orbit.place || null);
        }
      }
      rover?.update(dt);
      nearPlane();
      const airborneEdl = !!(edl?.active && edlFollow && edl.altitude > 60);
      const highAirborneEdl = !!(edl?.active && edlFollow && edl.altitude > 180);
      if (!highAirborneEdl && (lampTimer -= dt) <= 0) { lampTimer = 0.5; pickLamps(); }
      const sun = applyLight();
      if (controlsActive && !driving && !edl?.active && (clockTimer -= dt) <= 0) { clockTimer = 1; ctx.hud.sub(formatClock(sun.ltst)); }
      terrain.update(camera.position, dt, camera, rover?.object.position, 0, { airborne: airborneEdl });
      if (!highAirborneEdl) {
        base?.update(camera);
        machines?.update(dt, camera, testing ? null : { x: orbit.tx, z: orbit.tz, dist: orbit.dist });
        if (!testing) landed?.update(dt, camera);
      }
      // (No markers on the test range, nor on the way down from orbit.)
      markerClock += dt;
      if (testing || driving || descent.active || edlFollow) markers.mesh.visible = false;
      else markers.update(camera, orbit.goal ? null : orbit.place, el.clientHeight || window.innerHeight, markerClock);
    },
    resize(w, h) {
      camera.aspect = w / h;
      camera.fov = lens();
      camera.updateProjectionMatrix();
    },
  };
  const debugHandle = {
    get terrain() { return terrain; },
    get machines() { return machines; },
    get landed() { return landed; },
    get landingAnim() { return landingAnim; },
    get light() { return rig; },
    get sky() { return sky; },
    get camera() { return camera; },
    get scene() { return scene; },
    orbit,
    v3PosesStats: () => machines?.v3Poses?.stats ?? null,
    v3MachineInfo: (id) => machines?.v3Poses?.getMachineInfo?.(id) ?? null,
    v3AttachedIds: () => machines?.v3Poses?.listAttached?.() ?? [],
  };
  if (typeof window !== 'undefined' && (import.meta.env?.DEV || /[?&]debug=1\b/.test(`${location.search}${location.hash}`))) {
    window.__adfMars = debugHandle;
  }
  return api;
}
