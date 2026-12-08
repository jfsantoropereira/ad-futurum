// The Season 0 base at a Mars site: the founder's master plan, drawn.
//
// The layout is content/season0/site-<site>.json (format adf-site/2): about 800
// placements of 30 designs, roads, cables, graded and sintered ground, berms, a
// quarry, 20 landed ships and some 40 machines. It is read as a static file,
// with the design files it names: the same bytes for every visitor, cached by
// whatever stands in front of the server. (The API's placements route carries
// a copy of the design with every placement: megabytes for a base this size.)
//
// Drawing 800 things on a phone:
//   - one material draws every design: colour rides in the corners (baseKits.js);
//   - a design placed ten times or more (660 fold-out arrays, lamps, beacons,
//     reactors, pavers) is instanced: the real thing near the camera, a stand-in
//     of its own big parts beyond, the two sets refilled as the camera moves;
//   - the solar field: a row in the middle distance is one leaning slab, and
//     beyond that a low table with the row painted on its top as a stripe, so
//     that the field is one surface the eye can count rows on at any distance
//     (see rowField below);
//   - everything else is merged, district by district, into one mesh, with a
//     stand-in mesh for when the district is far off;
//   - the 20 ships are instanced too (baseShip.js), a ten-sided hull from afar;
//   - drawn edges, the ink outline and shadows are kept for what is near;
//   - bulbs are one instanced mesh, lit by night and grown a little with
//     distance so that a lamp a kilometre off is still a point of light.
// The worked ground (floors, roads, pads, berms, pits, heaps, trenches and the
// lamp light on them) is the terrain's own: everything here stands on it, read
// with terrain.heightOnce. baseGround.js adds what is neither ground nor a
// design: the lines painted on pads, cables on posts, marker posts and stakes.
//
// With `breathe` (an async function) the work is cut into slices of a few
// milliseconds and hands the frame back in between.
import * as THREE from 'three';
import { CAST_LAYER } from '../../gfx/light.js';
import { gradientMap } from '../../gfx/toon.js';
import { kitFor, forgetKits, soup, soupGeometry } from './baseKits.js';
import { buildGround, PAINT as GROUND_PAINT } from './baseGround.js';
import { shipKits, forgetShips, palletKit, STATES, createShipCraneRig } from './baseShip.js';
import { registerCarrierSite, unregisterCarrierSite, carrierSyncAt } from './carrierRun.js';

const D2R = Math.PI / 180;
const noRaycast = () => {};
const SLICE_MS = 5;
const INSTANCE_FROM = 10;             // a design placed this often is instanced
// How near a thing must be to be drawn in full, in metres from the camera
// (to its district's edge, or to the thing itself when instanced). On a phone
// the same picture is asked of less: these shrink (see QUALITY).
const NEAR = { chunk: 420, lines: 110, ship: 340, shipOpen: 2600, ink: 300 };
const QUALITY = { full: { reach: 1, most: 1 }, phone: { reach: 0.75, most: 0.6 } };
const UP = new THREE.Vector3(0, 1, 0);

async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
// The Season 0 files do not change while the page is open.
const files = new Map();
function fetchFile(url) {
  if (!files.has(url)) files.set(url, fetchJson(url).catch((e) => { files.delete(url); throw e; }));
  return files.get(url);
}
/** The site's layout and every design it names: { layout, designs: Map(file -> design) }. */
export async function loadLayout(siteId) {
  const layout = await fetchFile(`/content/season0/site-${siteId}.json`);
  const names = new Set([...(layout.placements || []), ...(layout.machines || [])].map((p) => p.file).filter(Boolean));
  const designs = new Map();
  await Promise.all([...names].map(async (file) => { try { designs.set(file, await fetchFile(`/content/season0/${file}`)); } catch { /* left out */ } }));
  return { layout, designs };
}

/** Lets go of what is kept between sites (the files read, the designs built): for a scene that has been left. */
export function forgetBase() { files.clear(); forgetKits(); forgetShips(); }

// ---- materials. One toon material for everything that stands on the ground
// and one for the lines painted on it; each lit by the lighting rig when there
// is one. The colour attribute is four bytes: the colour in display steps and,
// in the fourth, how much the corner glows (objects) or how much lamp light
// falls on it (paint).
const DECODE = /* glsl */ `
vec3 adfLin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }`;
// The solar field from afar. A row's stand-in is a low table as long as the row and as wide as the
// rows' pitch; its top carries the row as a stripe, drawn by where the pixel lies across the rows
// (uBaseRow: the rows' normal on the ground, 1 / pitch, phase), not by geometry: one surface, so
// rows thinner than a pixel average out instead of sparkling. Seen from low down the panels of
// one row rise across the gap to the next, and the gap is drawn narrower, never closed: a field
// is rows. When a row is under three pixels the rows are drawn in pairs, then fours, fainter each time.
// Work lights (uBaseWork: up to four, each a point and its reach): by night what stands in a machine's
// light takes it, worked out at the corners and laid on in two hard steps like the rest of the shading.
const ROW_VERT_PARS = /* glsl */ `
attribute vec2 adfRow; uniform vec4 uBaseRow; varying vec3 vBaseRow;
uniform vec4 uBaseWork[4]; uniform float uBaseWorkOn; varying float vBaseWork;`;
const ROW_VERT = /* glsl */ `
vBaseRow = vec3(0.0); vBaseWork = 0.0;
if (adfRow.y > 0.5 || uBaseWorkOn > 0.0) {
  vec4 rowAt = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
  rowAt = instanceMatrix * rowAt;
  #endif
  rowAt = modelMatrix * rowAt;
  if (adfRow.y > 0.5) {
    vec3 rowEye = cameraPosition - rowAt.xyz;
    vBaseRow = vec3(dot(rowAt.xz, uBaseRow.xy) * uBaseRow.z + uBaseRow.w, 1.0, rowEye.y / max(length(rowEye), 1e-3));
  }
  for (int i = 0; i < 4; i++) if (uBaseWork[i].w > 0.0) vBaseWork = max(vBaseWork, 1.0 - distance(rowAt.xyz, uBaseWork[i].xyz) / uBaseWork[i].w);
  vBaseWork *= uBaseWorkOn;
}`;
const ROW_FRAG_PARS = /* glsl */ `
uniform vec3 uBaseRowGap; uniform vec3 uBaseRowP; varying vec3 vBaseRow; varying float vBaseWork;
float adfRowGap(float x, float period, float gap, float px) {
  // (x is a whole number on a row's middle line; the gaps drawn are real ones, every one, every second, every fourth)
  float f = abs(fract((x - 0.5) / period + 0.5) - 0.5);
  return clamp((gap * 0.5 - f) * period / px + 0.5, 0.0, 1.0);
}`;
const ROW_FRAG = /* glsl */ `
if (vBaseRow.y > 0.5) {
  float rowPx = max(fwidth(vBaseRow.x), 1e-4), rowS = clamp(vBaseRow.z, 0.02, 1.0);
  // uBaseRowP: the gap between rows and the height of a row's top, as shares of the pitch; the least gap drawn.
  float rowGap = clamp(uBaseRowP.x - uBaseRowP.y * sqrt(1.0 - rowS * rowS) / rowS, uBaseRowP.z, uBaseRowP.x);
  float rowLv = log2(rowPx * 3.0), rowL = clamp(rowLv, 0.0, 3.0), rowL0 = floor(rowL), rowPer = exp2(rowL0);
  float rowCov = mix(adfRowGap(vBaseRow.x, rowPer, rowGap, rowPx), adfRowGap(vBaseRow.x, rowPer * 2.0, rowGap, rowPx), rowL - rowL0);
  rowCov = mix(rowGap, rowCov, (1.0 - 0.16 * rowL) * (1.0 - smoothstep(3.0, 4.2, rowLv)));
  // (The ground between the rows is ground: by night it cools as the terrain's own paint does, surface.js.)
  float rowLum = dot(uBaseRowGap, vec3(0.3, 0.59, 0.11));
  vec3 rowGround = mix(uBaseRowGap, vec3(0.5, 0.63, 1.0) * clamp(0.25 + 1.15 * (0.56 + (rowLum - 0.56) * 1.9), 0.2, 1.45), uBaseLamp.y * 0.82);
  diffuseColor.rgb = mix(diffuseColor.rgb, rowGround, rowCov);
}
baseGlow += diffuseColor.rgb * uBaseLampCol * (step(0.12, vBaseWork) * 0.3 + step(0.42, vBaseWork) * 0.4);`;
let rigIds = 0;
const rigId = new WeakMap();
function makeMaterial(role, rig, U) {
  const m = new THREE.MeshToonMaterial({ color: '#ffffff', vertexColors: true, gradientMap: gradientMap(4), side: role === 'object' ? THREE.DoubleSide : THREE.FrontSide });
  if (role === 'paint') m.depthWrite = false;
  m.userData.adfLit = true;                 // the rig's adopt() leaves it alone: it is patched here
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, U);
    let v = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${DECODE}\nuniform vec2 uBasePull; varying float vBaseFar;${role === 'object' ? ROW_VERT_PARS : ''}`)
      .replace('#include <color_vertex>', 'vColor = vec4(adfLin(color.rgb), color.a);');
    // Paint is drawn where it lies but tested a little toward the camera, more with
    // distance: the ground under it is drawn coarser far off, and sixteen bits of
    // depth cannot tell a hand's width at a kilometre.
    if (role === 'paint') v = v.replace('#include <project_vertex>', `#include <project_vertex>
      { float bd = length(mvPosition.xyz); vBaseFar = bd; mvPosition.xyz *= max(0.5, 1.0 - (uBasePull.x + uBasePull.y * bd) / max(bd, 1e-3)); gl_Position = projectionMatrix * mvPosition; }`);
    else v = v.replace('#include <project_vertex>', `#include <project_vertex>\nvBaseFar = 0.0;\n${ROW_VERT}`);
    shader.vertexShader = v;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform vec2 uBaseLamp; uniform vec3 uBaseLampCol; varying float vBaseFar;${role === 'object' ? ROW_FRAG_PARS : ''}`)
      .replace('#include <color_fragment>', role === 'object'
        ? `vec3 baseGlow = diffuseColor.rgb * vColor.rgb * vColor.a; diffuseColor.rgb *= vColor.rgb * (1.0 - vColor.a);\n${ROW_FRAG}`
        // Worked ground is still ground: by night it cools as the terrain's own paint does
        // (surface.js), and lamp light falls on it in the same hard steps, on its day colours.
        // From high above, a road is a pixel wide and a floor a shade off the land: paint
        // deepens with distance, so that the plan still reads when all of it is in the frame.
        : `diffuseColor.rgb *= vColor.rgb * mix(1.0, 0.6, smoothstep(700.0, 3200.0, vBaseFar));
           float baseK = vColor.a, baseStep = baseK * baseK * 0.9;      // (soft, as the ground's own pools are: worked.js)
           vec3 baseGlow = mix(diffuseColor.rgb, vec3(0.86, 0.6, 0.42), uBaseLamp.y * 0.8) * uBaseLampCol * (baseStep * uBaseLamp.x);
           float baseLum = dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11));
           diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.5, 0.63, 1.0) * clamp(0.25 + 1.15 * (0.56 + (baseLum - 0.56) * 1.9), 0.2, 1.45), uBaseLamp.y * 0.82);`)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += baseGlow;');
    // Paint is ground: it takes the rig's ground light and the shade of what stands on it.
    if (rig) rig.patch(shader, { kind: role === 'paint' ? 'ground' : 'object' });
  };
  if (rig && !rigId.has(rig)) rigId.set(rig, ++rigIds);
  m.customProgramCacheKey = () => `adf-base-${role}-${rig ? rigId.get(rig) : 'plain'}`;
  return m;
}
// Shared by every base, so the rig keeps one lit copy of each however often the site changes.
const LINE = { dark: new THREE.LineBasicMaterial({ color: '#1c1a17', transparent: true, opacity: 0.35 }), pale: new THREE.LineBasicMaterial({ color: '#f4efe6', transparent: true, opacity: 0.35 }) };
const BULB = new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false });
const BULB_DIM = new THREE.Color('#6b5a4a'), BULB_WARM = new THREE.Color('#ffe2b0');

export async function loadBase(siteId, { terrain, isCurrent = () => true, breathe = null } = {}) {
  const loaded = await loadLayout(siteId).catch(() => null);
  if (!loaded || !isCurrent()) return null;
  const { layout, designs } = loaded;
  let sliceEnd = performance.now() + SLICE_MS;
  // (timing: the longest piece of work between two chances to hand the frame back, and the stage it fell in: for measuring.)
  const timing = { longest: 0, in: '', stage: 'files' };
  let piece = performance.now();
  const pause = async () => {
    const now = performance.now();
    if (now - piece > timing.longest) { timing.longest = Math.round((now - piece) * 10) / 10; timing.in = timing.stage; }
    if (breathe && now > sliceEnd) { await breathe(); sliceEnd = performance.now() + SLICE_MS; }
    piece = performance.now();
  };
  const Q = QUALITY[terrain.quality] || QUALITY.full;

  // ---- what stands where
  const count = new Map();
  for (const p of layout.placements || []) count.set(p.file, (count.get(p.file) || 0) + 1);
  for (const p of layout.machines || []) count.set(p.file, (count.get(p.file) || 0) + 1);
  const shipState = new Map();
  {
    // A few ships are shown at a moment of their unloading: the three nearest the gate.
    const gate = layout.landing?.gate, ships = [...(layout.landing?.ships || [])];
    if (gate) ships.sort((a, b) => Math.hypot(a.pos[0] - gate[0], a.pos[1] - gate[1]) - Math.hypot(b.pos[0] - gate[0], b.pos[1] - gate[1]));
    ['landed', 'lowering', 'starting'].forEach((state, i) => { const s = ships[[0, 2, 5][i]]; if (s) shipState.set(s.placement, state); });
  }
  const things = [];
  const add = (p, machine) => {
    const design = designs.get(p.file);
    if (!design || !Array.isArray(p.pos)) return;
    let rot = (p.rot_y || 0) * D2R;
    // A machine is parked at its work, facing the first point of its job.
    const to = machine && p.route?.[0];
    if (to && Math.hypot(to[0] - p.pos[0], to[1] - p.pos[1]) > 2) rot = Math.atan2(-(to[1] - p.pos[1]), to[0] - p.pos[0]);
    const ship = !machine && layout.landing?.ships?.some((s) => s.placement === p.key);
    things.push({
      key: p.key, file: p.file, design, name: p.name || design.name, x: p.pos[0], z: p.pos[1], rot, machine, district: p.district || null,
      // (A machine is not part of any mesh made here: machines.js draws it, where the engine says it is, or parked where it is seated below.)
      cls: machine ? 'machine' : ship ? 'ship' : count.get(p.file) >= INSTANCE_FROM ? 'inst' : 'chunk', state: ship ? shipState.get(p.key) || 'closed' : null,
    });
  };
  for (const p of layout.placements || []) add(p, false);
  for (const p of layout.machines || []) add(p, true);

  // ---- kits
  timing.stage = 'kits';
  const shipDesign = things.find((t) => t.cls === 'ship')?.design;
  const ships = shipDesign ? await shipKits(shipDesign, pause) : null;
  if (!isCurrent()) return null;
  const kitOf = new Map();
  for (const [file, design] of designs) {
    if (design === shipDesign && ships) continue;
    // The few hundred of one design are seen from far more often than from near: fewer sides on their round parts.
    const kit = await kitFor(design, pause, { detail: count.get(file) >= 100 ? 0.35 : 1 });
    if (!isCurrent()) return null;
    if (kit) kitOf.set(file, kit);
    await pause();
  }
  for (const t of things) { t.kit = t.cls === 'ship' ? null : kitOf.get(t.file) || null; t.box = t.cls === 'ship' ? ships?.closed.box : t.kit?.box; t.many = count.get(t.file) >= 100; }
  const live = things.filter((t) => t.box);

  // ---- an unloading in progress, at the ships that stand open. What the
  // crane has set down stands on the apron's own ground, not at the height of
  // the ship's feet. (A carrier's load is drawn with the carrier: machines.js.)
  const carrierOwner = Symbol(siteId || 'mars-base');
  registerCarrierSite(siteId, layout, carrierOwner);
  if (ships?.bay) {
    const pal = palletKit();
    const extra = (seed, x, z, rot, more = {}) => live.push({ key: null, file: 'pallet', design: null, name: 'Pallet', x, z, rot, machine: false, district: null, cls: 'chunk', state: null, kit: pal[seed % pal.length], box: pal[0].box, many: false, extra: true, ...more });
    for (const t of live.filter((x) => x.cls === 'ship' && STATES[x.state])) {
      const d = [Math.cos(t.rot), -Math.sin(t.rot)], n = [Math.sin(t.rot), Math.cos(t.rot)], drop = [t.x + d[0] * ships.bay.reach, t.z + d[1] * ships.bay.reach];
      const st = STATES[t.state];
      if (st.ground && !ships.openBase) extra(1, drop[0], drop[1], t.rot);
      for (let k = 0; k < (st.aside || 0); k++) extra(2 + k, drop[0] + d[0] * (1.5 + k * 9.4) - n[0] * 10.5, drop[1] + d[1] * (1.5 + k * 9.4) - n[1] * 10.5, t.rot + 0.4 * (k + 1));
    }
  }

  // ---- the ground they stand on: the terrain's, as it is. A design's feet are
  // at y = 0 of its own frame.
  //   ships            upright, on the lowest of the ground under their legs;
  //   posts and masts  upright, where they are planted;
  //   solar rows       along the slope, their two ends each on their own ground;
  //   everything else  laid on the plane through the ground under its four
  //                    corners: a vehicle on a bank leans with it, a building
  //                    on a pad that falls 2 in 100 falls with it.
  timing.stage = 'seats';
  const M = new THREE.Matrix4(), turn = new THREE.Quaternion(), at = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1), tilt = new THREE.Quaternion(), lean = new THREE.Vector3();
  const read = terrain.heightOnce || terrain.heightAt;
  const MAX_LEAN = { machine: Math.tan(22 * D2R), building: Math.tan(5 * D2R) };
  function seat(t) {
    const box = t.box, c = Math.cos(t.rot), s = Math.sin(t.rot);
    const world = (lx, lz) => [t.x + lx * c + lz * s, t.z - lx * s + lz * c];
    const sx = box.max.x - box.min.x, sz = box.max.z - box.min.z;
    turn.setFromAxisAngle(UP, t.rot);
    if (t.cls === 'ship') {
      let low = read(t.x, t.z);
      for (let k = 0; k < 6; k++) { const a = k * Math.PI / 3; low = Math.min(low, read(t.x + Math.cos(a) * 5.5, t.z + Math.sin(a) * 5.5)); }
      return low;
    }
    if (Math.max(sx, sz) < 2.5) return read(t.x, t.z);
    if (t.many && sx > 12) {
      const e = sx / 2 - 1, mid = (box.min.x + box.max.x) / 2, [ax, az] = world(mid - e, 0), [bx, bz] = world(mid + e, 0), a = read(ax, az), b = read(bx, bz);
      turn.multiply(tilt.setFromAxisAngle(at.set(0, 0, 1), Math.atan2(b - a, 2 * e)));
      return (a + b) / 2 - Math.tan(Math.atan2(b - a, 2 * e)) * mid;
    }
    // Its corners, a little in from the edge; then the plane through them.
    const hx = Math.max(0.3, sx / 2 * 0.86), hz = Math.max(0.3, sz / 2 * 0.86), mx = (box.min.x + box.max.x) / 2, mz = (box.min.z + box.max.z) / 2;
    const h = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => { const [x, z] = world(mx + i * hx, mz + j * hz); return read(x, z); });
    let gx = (h[1] + h[2] - h[0] - h[3]) / (4 * hx), gz = (h[2] + h[3] - h[0] - h[1]) / (4 * hz);
    const mean = (h[0] + h[1] + h[2] + h[3]) / 4, most = t.machine ? MAX_LEAN.machine : MAX_LEAN.building, g = Math.hypot(gx, gz);
    let y = mean - gx * mx - gz * mz;
    if (g > most) {
      // Steeper than it could stand: it keeps what lean it can and sits on its low side, so nothing floats.
      gx *= most / g; gz *= most / g;
      y = Math.min(...h) + most * Math.hypot(hx, hz) * 0.5 - gx * mx - gz * mz;
    } else if (!t.machine) {
      // A building bridges a hollow and is bedded into a rise: its middle may not hang over the ground.
      const [wx, wz] = world(mx, mz);
      y = Math.min(y, read(wx, wz) - gx * mx - gz * mz + 0.02);
    }
    if (g > 1e-4) turn.multiply(tilt.setFromUnitVectors(UP, lean.set(-gx, 1, -gz).normalize()));
    return y;
  }
  await pause();
  if (!isCurrent()) return null;

  const placed = [], obstacles = [];
  const keyAt = new Map();
  for (const t of live) {
    const y = seat(t), box = t.box;
    t.y = y;
    t.matrix = new THREE.Matrix4().compose(at.set(t.x, y, t.z), turn, one);
    if (t.extra) continue;                          // (part of a ship's unloading: drawn, not a thing of its own)
    placed.push({ name: t.name, key: t.key, pos: [t.x, t.z], rot_y: t.rot / D2R, box, owner: { name: 'FOUNDER' }, machine: t.machine });
    // (A machine is in the list where the layout parks it: that is where it stands on the test range, the one place the list is used.)
    obstacles.push({ center: box.getCenter(new THREE.Vector3()).applyMatrix4(t.matrix), half: box.getSize(new THREE.Vector3()).multiplyScalar(0.5), rotation: turn.clone() });
    if (t.key) { const p = [t.x, t.z]; p.heading = t.rot; keyAt.set(t.key, p); }
    if ((placed.length & 63) === 0) { await pause(); if (!isCurrent()) return null; }
  }

  // ---- bulbs and the pools of light they throw
  const lamps = [], bulbs = [];
  const v = new THREE.Vector3();
  for (const t of live) {
    if (t.cls === 'machine') continue;              // (its lamps move with it)
    const list = t.cls === 'ship' ? (t.state !== 'closed' && ships.open[t.state]?.bulbs) || ships.closed.bulbs : t.kit.bulbs;
    for (const b of list) {
      v.set(b.x, b.y, b.z).applyMatrix4(t.matrix);
      // Pool radius from power (illuminance falls with distance squared); measured in 3D,
      // so a small beacon high on a mast lights nothing below it. A machine's own lamps light its work, not the plan.
      const pool = b.color || t.machine ? 0 : Math.min(18, 1.2 * Math.sqrt(b.power_w || 40));
      lamps.push({ x: v.x, y: v.y, z: v.z, range: pool });
      bulbs.push({ x: v.x, y: v.y, z: v.z, r: b.r, color: new THREE.Color(b.color || BULB_WARM) });
    }
  }

  // ---- marks and wires
  timing.stage = 'marks and wires';
  const ground = await buildGround({ site: siteId, layout, terrain, lamps, placed: keyAt, pause });
  if (!isCurrent()) { ground.dispose(); return null; }

  // ---- what is drawn
  timing.stage = 'meshes';
  const group = new THREE.Group();
  group.name = 'base';
  const objects = new THREE.Object3D();           // (not a Group: a Group would start its own drawing order)
  group.add(ground.group, ground.solids, objects);
  const geometries = [], meshes = [];             // everything made here, for dispose() and for the materials
  const mesh = (geometry, role, cast = true) => {
    const m = new THREE.Mesh(geometry);
    m.matrixAutoUpdate = false; m.raycast = noRaycast; m.userData.role = role; m.userData.cast = cast;
    meshes.push(m);
    return m;
  };
  const geo = (s) => { const g = soupGeometry(s); geometries.push(g); return g; };
  const I = new THREE.Matrix4();

  // Districts: everything placed fewer than ten times, merged where it stands.
  const chunkOf = new Map();
  for (const t of live) {
    if (t.cls !== 'chunk') continue;
    const wide = !t.district || t.machine || /landing|fleet/.test(t.district);
    const key = wide ? 'at:' + Math.floor(t.x / 300) + ':' + Math.floor(t.z / 300) : t.district;
    if (!chunkOf.has(key)) chunkOf.set(key, { key, things: [] });
    chunkOf.get(key).things.push(t);
  }
  const chunks = [];
  let fullTris = 0;
  for (const c of chunkOf.values()) {
    const full = soup(), far = soup(), dark = [], pale = [], ink = [];
    const box = new THREE.Box3(), b = new THREE.Box3();
    for (const t of c.things) {
      const kit = t.kit, e = t.matrix.elements;
      full.append(kit.lit, t.matrix);
      if (kit.far) far.append(kit.far, t.matrix);
      for (const [src, out] of [[kit.dark, dark], [kit.pale, pale], [kit.ink, ink]]) {
        for (let i = 0; i < src.length; i += 3) {
          const x = src[i], y = src[i + 1], z = src[i + 2];
          out.push(e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]);
        }
      }
      box.union(b.copy(t.box).applyMatrix4(t.matrix));
      await pause();
      if (!isCurrent()) { ground.dispose(); for (const g of geometries) g.dispose(); return null; }
    }
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const fullDone = full.finish(), farDone = far.finish();
    fullTris += fullDone.count / 3;
    const chunk = { key: c.key, centre: sphere.center, radius: sphere.radius, near: null, lines: [], inkPos: new Float32Array(ink), ink: null, tris: fullDone.count / 3, farTris: farDone.count / 3 };
    chunk.full = mesh(geo(fullDone), 'object');
    chunk.far = farDone.count ? mesh(geo(farDone), 'object') : null;
    objects.add(chunk.full);
    if (chunk.far) objects.add(chunk.far);
    for (const [arr, kind] of [[dark, 'dark'], [pale, 'pale']]) {
      if (!arr.length) continue;
      const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(arr), 3));
      geometries.push(g);
      const ls = new THREE.LineSegments(g, LINE[kind]);
      ls.matrixAutoUpdate = false; ls.raycast = noRaycast; ls.userData.line = kind; ls.visible = false;
      chunk.lines.push(ls); objects.add(ls);
    }
    chunks.push(chunk);
  }

  // Instanced designs: the kit near the camera, its stand-in beyond.
  const insts = [];
  let rowsOf = null;
  /**
   * The stand-in of one row of a solar field, and how the rows lie: from the rows themselves
   * (which way they face, how far apart the nearest two are), never from a list of positions.
   * A table over the row's own share of the ground (its length by the rows' pitch), at the height
   * of the panels' upper edge, skirted round the panels so that from low down it is as tall and
   * as dark as the row; the top is marked for the stripe (adfRow), which the material draws.
   */
  function rowField(rows, list) {
    const e = list[0].matrix.elements, n = [e[8], e[10]], nl = Math.hypot(n[0], n[1]) || 1;
    n[0] /= nl; n[1] /= nl;
    const zc = (rows.z0 + rows.z1) / 2, deep = rows.z1 - rows.z0;
    // The pitch: the least distance across the rows between two that do not lie in one line.
    const across = list.map((t) => t.x * n[0] + t.z * n[1]).sort((a, b) => a - b);
    let pitch = Infinity;
    for (let i = 1; i < across.length; i++) { const d = across[i] - across[i - 1]; if (d > 0.5 * deep && d < pitch) pitch = d; }
    // Rows that do not share a way and a pitch (a second field laid another way): no stripe is promised, each table is plain.
    const even = Number.isFinite(pitch) && list.every((t) => { const m = t.matrix.elements, k = (t.x * n[0] + t.z * n[1] - across[0]) / pitch; return Math.abs(m[8] * n[0] + m[10] * n[1]) > 0.995 * nl && Math.abs(k - Math.round(k)) < 0.08; });
    if (!Number.isFinite(pitch)) pitch = deep * 2.5;
    const s = soup(), top = rows.top, foot = 0.12, X = [1, 0, 0], Y = [0, 1, 0], Z = [0, 0, 1];
    const quad = (a, b, c, d, nrm) => s.add(new Float32Array([...a, ...b, ...c, ...a, ...c, ...d]), new Float32Array([...nrm, ...nrm, ...nrm, ...nrm, ...nrm, ...nrm]), rows.rgba, 0);
    const z0 = zc - pitch / 2, z1 = zc + pitch / 2;
    quad([rows.x0, top, z1], [rows.x1, top, z1], [rows.x1, top, z0], [rows.x0, top, z0], Y);
    const marked = s.count;                         // the corners so far are the top: they carry the stripe
    quad([rows.x0, foot, rows.z1], [rows.x1, foot, rows.z1], [rows.x1, top, rows.z1], [rows.x0, top, rows.z1], Z);
    quad([rows.x1, foot, rows.z0], [rows.x0, foot, rows.z0], [rows.x0, top, rows.z0], [rows.x1, top, rows.z0], [0, 0, -1]);
    quad([rows.x1, foot, rows.z1], [rows.x1, foot, rows.z0], [rows.x1, top, rows.z0], [rows.x1, top, rows.z1], X);
    quad([rows.x0, foot, rows.z0], [rows.x0, foot, rows.z1], [rows.x0, top, rows.z1], [rows.x0, top, rows.z0], [-1, 0, 0]);
    const done = s.finish(), geometry = soupGeometry(done), mark = new Uint8Array(done.count * 2);
    if (even) for (let i = 0; i < marked; i++) mark[i * 2 + 1] = 255;
    geometry.setAttribute('adfRow', new THREE.BufferAttribute(mark, 2, true));
    const phase = -(((list[0].x * n[0] + list[0].z * n[1] + zc) / pitch) % 1);
    // The middle distance: the row as one slab leaning as its panels do (it still has a height and a back there).
    const slab = soup(), hi = rows.lean > 0 ? rows.z1 : rows.z0, lo = rows.lean > 0 ? rows.z0 : rows.z1, th = 0.12, sl = Math.hypot(top - rows.low, hi - lo) || 1;
    // (the slab's own axes: along the row, up its face, out of its face)
    const up = [0, (top - rows.low) / sl, (hi - lo) / sl];
    slab.box([(rows.x0 + rows.x1) / 2, (top + rows.low) / 2, zc], [(rows.x1 - rows.x0) / 2, sl / 2, th / 2], [X, up, [0, -up[2], up[1]]], rows.rgba);
    const slabGeometry = soupGeometry(slab.finish());
    return { geometry, slab: slabGeometry, row: new THREE.Vector4(n[0], n[1], 1 / pitch, phase), p: new THREE.Vector3((pitch - deep) / pitch, top / pitch, 0.22), tris: done.count / 3 };
  }
  for (const [file, kit] of kitOf) {
    const list = live.filter((t) => t.cls === 'inst' && t.file === file);
    if (!list.length) continue;
    const box = new THREE.Box3(), b = new THREE.Box3();
    for (const t of list) box.union(b.copy(t.box).applyMatrix4(t.matrix));
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    // (A field of rows: beyond where the rows are drawn in full, each is a table with its stripe: rowField.)
    const field = kit.rows && list.length >= 100 ? rowField(kit.rows, list) : null;
    if (field) { geometries.push(field.geometry, field.slab); rowsOf = field; }
    const nearGeo = geo(kit.lit), farGeo = field ? field.geometry : kit.far?.count ? geo(kit.far) : null;
    const make = (g) => {
      const im = new THREE.InstancedMesh(g, undefined, list.length);
      im.matrixAutoUpdate = false; im.raycast = noRaycast; im.userData.role = 'object'; im.userData.cast = !(field && g === farGeo); im.count = 0;
      im.boundingSphere = sphere;                 // of every copy: whichever of them a mesh holds, it lies inside
      meshes.push(im); objects.add(im);
      return im;
    };
    // The bigger the design, the further off its detail still shows; the more of it there is, the fewer are drawn in full.
    // (A lamp post is six metres of mast: little to draw, and the row of them is what marks the avenue.)
    const reach = list.length >= 100 ? Math.min(210, Math.max(90, kit.span * 4.5)) : Math.min(420, Math.max(140, kit.span * 40));
    const most = Math.max(8, Math.round(Math.min(list.length, 90000 / Math.max(1, kit.tris)) * Q.most));
    // (mid: what stands between the two for a field of rows, out to three and a half times as far as the rows drawn in full)
    insts.push({ file, list, kit, near: make(nearGeo), mid: field ? make(field.slab) : null, far: farGeo ? make(farGeo) : null, reach, most, sign: -1, on: new Uint8Array(list.length), sphere });
  }

  // Ships.
  const fleet = { list: live.filter((t) => t.cls === 'ship'), near: null, far: null, open: [], farOpen: null, inkHull: null, inkMeshes: [], sign: -1 };
  const OPEN_PHASE_BY_STATE = { lowering: 0.52, landed: 0.68, starting: 0.04 };
  if (ships && fleet.list.length) {
    const box = new THREE.Box3(), b = new THREE.Box3();
    for (const t of fleet.list) box.union(b.copy(t.box).applyMatrix4(t.matrix));
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const make = (kit, n) => {
      const im = new THREE.InstancedMesh(geo(kit.lit), undefined, n);
      im.matrixAutoUpdate = false; im.raycast = noRaycast; im.userData.role = 'object'; im.userData.cast = true; im.count = 0;
      im.boundingSphere = sphere;
      meshes.push(im); objects.add(im);
      return im;
    };
    const shut = fleet.list.filter((t) => t.state === 'closed' || !ships.open[t.state]);
    fleet.shut = shut;
    fleet.near = make(ships.closed, Math.max(1, shut.length));
    fleet.far = make(ships.far, Math.max(1, shut.length));
    fleet.sphere = sphere;
    const sharedOpenGeo = ships.openBase ? geo(ships.openBase.lit) : null;
    let openIdx = 0;
    for (const t of fleet.list) {
      if (shut.includes(t)) continue;
      const m = mesh(sharedOpenGeo || geo(ships.open[t.state].lit), 'object');
      m.matrix.copy(t.matrix); m.visible = false;
      objects.add(m);
      const keepDoorsOpen = t.state !== 'starting';
      const phaseOffset = OPEN_PHASE_BY_STATE[t.state] ?? ((openIdx * 0.31 + 0.15) % 1);
      const dropX = t.x + Math.cos(t.rot) * ships.bay.reach;
      const dropZ = t.z - Math.sin(t.rot) * ships.bay.reach;
      const dh = (terrain.heightOnce || terrain.heightAt)(dropX, dropZ) - t.y;
      const apronDropY = Number.isFinite(dh) ? Math.max(-2.5, Math.min(2.5, dh)) : 0;
      const rig = sharedOpenGeo ? createShipCraneRig({ seed: openIdx * 7 + 11, keepDoorsOpen }) : null;
      if (rig) {
        t.matrix.decompose(rig.group.position, rig.group.quaternion, rig.group.scale);
        rig.setPhase(phaseOffset, { keepDoorsOpen, dropY: apronDropY, forceDropY: true });
        rig.group.visible = false;
        objects.add(rig.group);
        for (const cm of rig.meshes) {
          cm.userData.role = 'object';
          cm.userData.cast = true;
          meshes.push(cm);
        }
      }
      fleet.open.push({ t, mesh: m, rig, phaseOffset, keepDoorsOpen, apronDropY });
      openIdx++;
    }
    if (fleet.open.length && ships.farOpen) fleet.farOpen = make(ships.farOpen, fleet.open.length);
  }
  for (const m of ground.wireMeshes) meshes.push(m);
  for (const m of ground.paintMeshes) meshes.push(m);

  // Bulbs: one instanced ball, coloured per bulb.
  const bulbGeo = new THREE.IcosahedronGeometry(1, 0);        // (a bulb is a dot at any distance it is seen from: twenty faces each, for two hundred of them)
  geometries.push(bulbGeo);
  const bulbMesh = new THREE.InstancedMesh(bulbGeo, BULB, Math.max(1, bulbs.length));
  bulbMesh.count = bulbs.length; bulbMesh.matrixAutoUpdate = false; bulbMesh.raycast = noRaycast; bulbMesh.frustumCulled = false;
  bulbMesh.userData.adfSkip = true;
  const tint = new THREE.Color();
  bulbs.forEach((b, i) => { bulbMesh.setMatrixAt(i, M.makeScale(b.r, b.r, b.r).setPosition(b.x, b.y, b.z)); bulbMesh.setColorAt(i, tint.copy(BULB_DIM)); });
  objects.add(bulbMesh);
  group.updateMatrixWorld(true);
  await pause();

  // ---- lighting and level of detail
  const U = {
    uBasePull: { value: new THREE.Vector2(0.25, 0.012) }, uBaseLamp: { value: new THREE.Vector2(0, 0) }, uBaseLampCol: { value: new THREE.Color(1.0, 0.72, 0.42) },
    uBaseWork: { value: Array.from({ length: 4 }, () => new THREE.Vector4()) }, uBaseWorkOn: { value: 0 },
    uBaseRow: { value: rowsOf?.row || new THREE.Vector4(1, 0, 0, 0) }, uBaseRowP: { value: rowsOf?.p || new THREE.Vector3(0.5, 0.2, 0.2) },
    // (The ground between the rows: the floor they stand on, in the shade of them.)
    uBaseRowGap: { value: new THREE.Color((GROUND_PAINT[siteId] || GROUND_PAINT.jezero).dust).lerp(new THREE.Color((GROUND_PAINT[siteId] || GROUND_PAINT.jezero).regolith), 0.55).multiplyScalar(0.94) },
  };
  let litRig = null, mats = null, disposed = false, lampsOn = -1, dirty = true, force = 1;
  const last = new THREE.Vector3(1e9, 0, 0);
  let lastLens = 1;
  function dress(rig) {
    for (const m of Object.values(mats || {})) m.dispose();
    mats = { object: makeMaterial('object', rig, U), paint: makeMaterial('paint', rig, U) };
    for (const m of meshes) {
      m.material = mats[m.userData.role];
      if (m.userData.role !== 'paint' && m.userData.cast) m.layers.enable(CAST_LAYER);
    }
    for (const c of chunks) for (const l of c.lines) l.material = rig ? rig.lit(LINE[l.userData.line]) : LINE[l.userData.line];
    bulbMesh.material = rig ? rig.lit(BULB, 'unlit') : BULB;
  }
  function dropInk() {
    for (const c of chunks) { c.ink?.dispose(); c.ink = null; }
    for (const m of fleet.inkMeshes) m.removeFromParent();
    fleet.inkMeshes.length = 0;
    fleet.inkHull?.dispose(); fleet.inkHull = null;
  }
  const inkOn = () => !!litRig?.look && litRig.look.ink.width > 0;
  const tmp = new THREE.Matrix4();
  const CRANE_CYCLE_S = 36;
  let animTime = 0, lastAnimMs = 0, lastCraneShadowMs = 0, cranePhaseOverride = null;

  function applyCranePhase(o, nowMs) {
    if (!o.rig) return;
    if (cranePhaseOverride !== null) {
      o.rig.setPhase(cranePhaseOverride, { keepDoorsOpen: false, dropY: o.apronDropY, forceDropY: true });
      return;
    }
    const sync = ships?.bay ? carrierSyncAt(o.t.x, o.t.z, ships.bay.reach, o.t.rot, nowMs, siteId) : { active: false, dropY: 0 };
    const u = ((animTime / CRANE_CYCLE_S + o.phaseOffset) % 1 + 1) % 1;
    o.rig.setPhase(u, { keepDoorsOpen: o.keepDoorsOpen, dropY: o.apronDropY + (sync.active ? sync.dropY : 0) });
  }

  /** Which copies are drawn in full, which as stand-ins. Cheap when the camera has hardly moved. */
  function update(camera) {
    if (disposed) return;
    const p = camera.position;
    // Advance live bay-door and crane animations BEFORE the camera-movement early-return check.
    const nowMs = performance.now();
    const dt = lastAnimMs > 0 ? Math.min(0.1, Math.max(0, (nowMs - lastAnimMs) / 1000)) : 0;
    lastAnimMs = nowMs;
    animTime += dt;
    if (fleet.open.length) {
      let nearCraneAnimated = false;
      for (const o of fleet.open) {
        if (!o.rig || !o.mesh.visible) continue;
        const d = Math.hypot(o.t.x - p.x, o.t.y + 25 - p.y, o.t.z - p.z);
        if (cranePhaseOverride !== null) {
          o.rig.setPhase(cranePhaseOverride, { keepDoorsOpen: false, dropY: o.apronDropY, forceDropY: true });
        } else if (d < NEAR.shipOpen * Q.reach && d < 600) {
          applyCranePhase(o, nowMs);
          if (d < 250) nearCraneAnimated = true;
        }
      }
      if (nearCraneAnimated && nowMs - lastCraneShadowMs >= 250) {
        lastCraneShadowMs = nowMs;
        litRig?.invalidate(true);
      }
    }
    // A long lens brings far things near: what is drawn in full is judged by how large a thing
    // stands in the frame, so distances are counted as the screen's own wide lens would show them.
    const wide = camera.aspect < 1 ? Math.min(72, 52 + (1 - camera.aspect) * 40) : 52;
    const lens = Math.min(1, Math.tan(camera.fov * Math.PI / 360) / Math.tan(wide * Math.PI / 360));
    if (!dirty && p.distanceToSquared(last) < 16 && Math.abs(lens - lastLens) < 0.02) return;
    last.copy(p); lastLens = lens; dirty = false;
    let changed = false;
    for (const c of chunks) {
      const d = (p.distanceTo(c.centre) - c.radius) * lens, lim = NEAR.chunk * Q.reach * force;
      const near = c.near ? d < lim * 1.12 : d < lim;
      if (near !== c.near) {
        c.near = near; changed = true;
        c.full.visible = near || !c.far;
        if (c.far) c.far.visible = !near;
      }
      const lines = near && d < NEAR.lines;
      for (const l of c.lines) l.visible = lines;
      const wantInk = near && d < NEAR.ink * Q.reach && inkOn() && c.inkPos.length > 0;
      if (wantInk && !c.ink) {
        const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(c.inkPos, 3));
        c.ink = litRig.outline([g]); g.dispose();
        if (c.ink) objects.add(c.ink.mesh);
      }
      if (c.ink) c.ink.mesh.visible = wantInk;
    }
    for (const g of insts) {
      const lim = g.reach * Q.reach * force;
      let n = 0, sign = 0;
      const pick = [];
      for (let i = 0; i < g.list.length; i++) {
        const t = g.list[i], d = Math.hypot(t.x - p.x, t.y - p.y, t.z - p.z) * lens;
        if (d < (g.on[i] === 1 ? lim * 1.15 : lim)) pick.push([d, i]);
      }
      if (pick.length > g.most) { pick.sort((a, b) => a[0] - b[0]); pick.length = g.most; }
      // (2: in the middle distance, where there is a stand-in for it)
      const was = g.mid ? g.on.slice() : null;
      g.on.fill(0);
      if (g.mid) for (let i = 0; i < g.list.length; i++) {
        const t = g.list[i], d = Math.hypot(t.x - p.x, t.y - p.y, t.z - p.z) * lens;
        if (d < lim * (was[i] ? 3.8 : 3.5)) { g.on[i] = 2; sign = (sign + (i + 7) * 40503) | 0; }
      }
      for (const [, i] of pick) { g.on[i] = 1; sign = (sign + (i + 1) * 2654435761) | 0; }
      sign ^= pick.length;
      if (sign === g.sign) continue;
      g.sign = sign; changed = true;
      let f = 0, k = 0;
      for (let i = 0; i < g.list.length; i++) {
        if (g.on[i] === 1 || !g.far) g.near.setMatrixAt(n++, g.list[i].matrix);
        else if (g.on[i] === 2) g.mid.setMatrixAt(k++, g.list[i].matrix);
        else g.far.setMatrixAt(f++, g.list[i].matrix);
      }
      g.near.count = n; g.near.instanceMatrix.needsUpdate = true;
      if (g.mid) { g.mid.count = k; g.mid.instanceMatrix.needsUpdate = true; }
      if (g.far) { g.far.count = f; g.far.instanceMatrix.needsUpdate = true; }
    }
    if (fleet.near) {
      const lim = NEAR.ship * Q.reach;
      let n = 0, f = 0, sign = 0;
      const inked = [];
      for (const t of fleet.shut) {
        const d = Math.hypot(t.x - p.x, t.y + 25 - p.y, t.z - p.z) * lens, near = d < (t.near ? lim * 1.12 : lim);
        t.near = near;
        if (near) { fleet.near.setMatrixAt(n++, t.matrix); sign = (sign + t.x * 31 + t.z) | 0; if (d < NEAR.ink * Q.reach) inked.push(t); } else fleet.far.setMatrixAt(f++, t.matrix);
      }
      let fo = 0;
      for (const o of fleet.open) {
        const d = Math.hypot(o.t.x - p.x, o.t.y + 25 - p.y, o.t.z - p.z) * lens, near = d < NEAR.shipOpen * Q.reach;
        if (o.mesh.visible !== near) {
          o.mesh.visible = near;
          if (o.rig) {
            o.rig.group.visible = near;
            if (near) applyCranePhase(o, nowMs);
          }
          changed = true;
        }
        if (!near && fleet.farOpen) fleet.farOpen.setMatrixAt(fo++, o.t.matrix);
        if (near && d < NEAR.ink * Q.reach) inked.push(o.t);
      }
      if (fleet.farOpen) { if (fleet.farOpen.count !== fo) changed = true; fleet.farOpen.count = fo; fleet.farOpen.instanceMatrix.needsUpdate = true; }
      if (sign !== fleet.sign || fleet.near.count !== n) {
        fleet.sign = sign; changed = true;
        fleet.near.count = n; fleet.far.count = f;
        fleet.near.instanceMatrix.needsUpdate = true; fleet.far.instanceMatrix.needsUpdate = true;
      }
      // The outline: one hull, drawn once for each ship near enough to show it.
      if (inkOn() && inked.length && !fleet.inkHull && ships.closed.ink.length) {
        const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(ships.closed.ink, 3));
        fleet.inkHull = litRig.outline([g]); g.dispose();
      }
      const hull = fleet.inkHull?.mesh;
      for (let i = 0; i < Math.max(inked.length, fleet.inkMeshes.length); i++) {
        let m = fleet.inkMeshes[i];
        if (!m && hull) {
          m = new THREE.Mesh(hull.geometry, hull.material);
          m.matrixAutoUpdate = false; m.frustumCulled = false; m.raycast = noRaycast; m.userData.adfSkip = true;
          fleet.inkMeshes.push(m); objects.add(m);
        }
        if (!m) break;
        m.visible = i < inked.length && inkOn();
        if (m.visible) { m.matrix.copy(inked[i].matrix); m.matrixWorld.copy(m.matrix); }
      }
    }
    // A lamp far off is kept a point of light: its bulb is drawn larger with distance, by night.
    if (lampsOn > 0.05 || changed) {
      for (let i = 0; i < bulbs.length; i++) {
        const b = bulbs[i], r = Math.max(b.r, lampsOn * 0.0017 * Math.hypot(b.x - p.x, b.y - p.y, b.z - p.z));
        bulbMesh.setMatrixAt(i, tmp.makeScale(r, r, r).setPosition(b.x, b.y, b.z));
      }
      bulbMesh.instanceMatrix.needsUpdate = true;
    }
    if (changed) litRig?.invalidate(true);
  }
  dress(null);
  { const now = performance.now(); if (now - piece > timing.longest) { timing.longest = Math.round((now - piece) * 10) / 10; timing.in = 'the last of the meshes'; } }

  const cranes = fleet.open.map((o) => ({
    key: o.t.key,
    state: o.t.state,
    pos: [o.t.x, o.t.y, o.t.z],
    rot: o.t.rot,
    rig: o.rig,
  }));

  return {
    group, lamps, obstacles, placements: placed, layout, timing, cranes,
    /** Kept, empty, for callers written when the base graded pads of its own: the ground is the terrain's now. */
    pads: [],
    /** Freezes all open ship cranes at a deterministic phase in [0, 1], or pass null to resume live animation. */
    setCranePhase(phaseOrNull) {
      if (disposed) return;
      cranePhaseOverride = phaseOrNull === null || phaseOrNull === undefined
        ? null
        : ((Number(phaseOrNull) % 1) + 1) % 1;
      const nowMs = performance.now();
      for (const o of fleet.open) applyCranePhase(o, nowMs);
      litRig?.invalidate(true);
    },
    /** Draw the base with a lighting rig (gfx/light.js), or null for the old lighting. */
    setLighting(rig) {
      if (rig === litRig || disposed) return;
      dropInk();
      litRig = rig;
      dress(rig);
      dirty = true;
      rig?.invalidate();
    },
    /** on: how far the lamps are lit, 0 (day) .. 1; night: how dark it is, 0..1 (the sky's own measure, which the ground's paint cools by). */
    setLight(on, night = on) {
      if (disposed) return;
      U.uBaseLamp.value.set(on, night);
      if (Math.abs(on - lampsOn) < 0.01) return;
      lampsOn = on;
      bulbs.forEach((b, i) => bulbMesh.setColorAt(i, tint.copy(BULB_DIM).lerp(b.color, 0.25 + 0.75 * on)));
      if (bulbMesh.instanceColor) bulbMesh.instanceColor.needsUpdate = true;
      dirty = true;
    },
    update,
    /** The work lights of machines near the camera ([{ x, y, z, range }], four at most), lit `on` (0..1): they fall on whatever stands in them. */
    setWorkLights(list, on) {
      U.uBaseWork.value.forEach((v, i) => { const l = on > 0 ? list[i] : null; if (l) v.set(l.x, l.y, l.z, l.range * 1.15); else v.w = 0; });
      U.uBaseWorkOn.value = on > 0 && list.length ? on : 0;
    },
    /**
     * The founder machines, for what draws them (machines.js): each with its design and
     * where the layout parks it, seated on the ground as everything else here is.
     */
    machines: live.filter((t) => t.cls === 'machine').map((t) => ({ key: t.key, file: t.file, name: t.name, design: t.design, box: t.box, matrix: t.matrix, pos: [t.x, t.z], y: t.y, heading: t.rot })),
    /**
     * Draws a mesh or group made elsewhere as part of the base: under this group, in the base's own
     * material ('object': colours in the corners, lit as the base is; 'paint': lies on the
     * ground), kept through changes of lighting. Returns what lets it go again.
     */
    adopt(m, role = 'object', cast = true) {
      const added = [];
      const bind = (o) => {
        o.userData.role = role; o.userData.cast = cast;
        if (mats) o.material = mats[role];
        if (role !== 'paint' && cast) o.layers.enable(CAST_LAYER);
        meshes.push(o);
        added.push(o);
      };
      if (m.isMesh) bind(m);
      else m.traverse((o) => { if (o.isMesh) bind(o); });
      (role === 'paint' ? ground.group : objects).add(m);
      return () => {
        for (const o of added) {
          const i = meshes.indexOf(o);
          if (i >= 0) meshes.splice(i, 1);
        }
        m.removeFromParent();
      };
    },
    /** For pictures and checks: everything as its stand-in ('far'), everything in full within reach of ten times the usual ('near'), or as usual (null). */
    setDetail(mode) { force = mode === 'far' ? 0 : mode === 'near' ? 10 : 1; dirty = true; },
    /** What is being drawn now, for measuring. */
    stats() {
      const shipsNear = fleet.near ? fleet.near.count + fleet.open.filter((o) => o.mesh.visible).length : 0;
      return {
        things: live.length, districts: `${chunks.filter((c) => c.near).length}/${chunks.length}`,
        'copies near': insts.reduce((s, g) => s + g.near.count, 0), 'ships near': shipsNear,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unregisterCarrierSite(siteId, carrierOwner);
      dropInk();
      for (const o of fleet.open) o.rig?.dispose();
      fleet.open.length = 0;
      for (const g of geometries) g.dispose();
      geometries.length = 0;
      for (const m of Object.values(mats || {})) m.dispose();
      mats = null; litRig = null;
      ground.dispose();
      bulbMesh.dispose();
      for (const g of insts) { g.near.dispose(); g.mid?.dispose(); g.far?.dispose(); }
      fleet.near?.dispose(); fleet.far?.dispose(); fleet.farOpen?.dispose();
      group.clear(); objects.clear();
      meshes.length = 0; chunks.length = 0; insts.length = 0; lamps.length = 0; obstacles.length = 0; bulbs.length = 0;
    },
  };
}
