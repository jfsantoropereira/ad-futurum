// Starship V3 at true size: Super Heavy 72.3 m, ship 52.1 m, 9 m across,
// 124.4 m stacked. The ship is the same one that stands on Mars
// (content/season0/starship.json, written by tools/content/gen.mjs): both are
// built from the measurements in github.com/spacecraft-models/starship
// dimensions.md, so change the two together.
import * as THREE from 'three';
import { Batch, lit, place, V } from './kit.js';

export const BOOSTER_H = 72.3, SHIP_H = 52.1, R = 4.5;
const STEEL = '#cfd2d6', STEEL_DIM = '#aeb2b8', DARK = '#3b3e46';
const HULL = '#c9ccd1', TILE = '#2b2d31';   // the Mars model's bare steel and tile colours

const D2R = Math.PI / 180;
// Azimuth is measured from the windward (tiled) centreline, local +Z, round towards +X.
const at = (deg, r, y = 0) => new THREE.Vector3(Math.sin(deg * D2R) * r, y, Math.cos(deg * D2R) * r);
// Turns a box so that its local X points outwards at that azimuth.
const facing = (deg) => (deg - 90) * D2R;

// ---- the ship ----------------------------------------------------------
// Heights are metres above the bottom edge of the skirt.
const NOSE0 = 38.4;                 // the ogive leaves the barrel here
const STEP = 39.5, AFT = 16.6;      // the tile line is wider above STEP and below AFT (round the aft hinges)
const WRAP = 105, WRAP_WIDE = 128;  // degrees of tile either side of the windward centreline
const TILED_TIP = 12.4;             // above this height on the nose the tiles go all the way round
// Tangent ogive, a little longer than the nose so that a ball can round off the tip at 52.1 m.
const OGIVE = 14.1, RHO = (R * R + OGIVE * OGIVE) / (2 * R);
const rAt = (h) => Math.sqrt(RHO * RHO - h * h) - (RHO - R);
const ball = (h) => { const tan = h / Math.sqrt(RHO * RHO - h * h), r = rAt(h); return { base: h - r * tan, radius: r * Math.hypot(1, tan) }; };
let CAP_H = 11;
for (let hi = 13.7, i = 0; i < 40; i++) { const m = (CAP_H + hi) / 2, c = ball(m); if (c.base + c.radius > SHIP_H - NOSE0) hi = m; else CAP_H = m; }
const CAP = ball(CAP_H);

function solid(pos, nor, col) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

/** The same shape seen from inside: for walls the camera can look at from behind. */
function inward(geo) {
  const g = geo.toNonIndexed();
  for (const a of [g.attributes.position, g.attributes.normal]) {
    const v = a.array;
    for (let i = 0; i < v.length; i += 9) for (let k = 3; k < 6; k++) { const t = v[i + k]; v[i + k] = v[i + k + 3]; v[i + k + 3] = t; }
  }
  const n = g.attributes.normal.array; for (let i = 0; i < n.length; i++) n[i] = -n[i];
  return g;
}

/**
 * Hull, skirt to nose tip. The facets are not all the same width: their edges
 * are put exactly on the two tile lines, so black meets steel where it does
 * on the real ship however few facets there are.
 */
function hull(lite) {
  const half = lite ? [0, 60, WRAP, WRAP_WIDE, 180] : [0, 15, 30, 45, 60, 75, 90, WRAP, 116.5, WRAP_WIDE, 141, 154, 167, 180];
  const az = [...half.filter((a) => a > 0 && a < 180).map((a) => -a).reverse(), ...half];
  // Rings, bottom to top: height, radius, outward normal, and how far the tiles wrap on the band above.
  const rings = [];
  const ring = (y, wrap) => { const h = Math.max(0, y - NOSE0); rings.push({ y, r: rAt(h), nr: Math.sqrt(RHO * RHO - h * h) / RHO, ny: h / RHO, wrap }); };
  ring(0, lite ? WRAP : WRAP_WIDE);
  if (!lite) { ring(AFT, WRAP); ring(NOSE0, WRAP); }
  ring(STEP, WRAP_WIDE);
  for (const h of lite ? [6, 10] : [3.4, 5.6, 7.7, 9.6, 11.2]) ring(NOSE0 + h, WRAP_WIDE);
  if (!lite) { ring(NOSE0 + TILED_TIP, 180); ring(NOSE0 + CAP_H, 180); }
  if (!lite) rings.push({ y: NOSE0 + CAP.base + CAP.radius * Math.cos(0.5), r: CAP.radius * Math.sin(0.5), nr: Math.sin(0.5), ny: Math.cos(0.5), wrap: 180 });
  rings.push({ y: SHIP_H, r: 0, nr: 0, ny: 1, wrap: 180 });

  const pos = [], nor = [], col = [];
  const steel = new THREE.Color(lite ? '#e5e9ed' : HULL), tile = new THREE.Color(lite ? '#777e87' : TILE);
  const put = (g, deg, c) => {
    const s = Math.sin(deg * D2R), k = Math.cos(deg * D2R);
    pos.push(s * g.r, g.y, k * g.r); nor.push(s * g.nr, g.ny, k * g.nr); col.push(c.r, c.g, c.b);
  };
  for (let i = 0; i < rings.length - 1; i++) {
    const a = rings[i], b = rings[i + 1];
    for (let j = 0; j < az.length; j++) {
      const t0 = az[j], t1 = j + 1 < az.length ? az[j + 1] : az[0] + 360;
      const c = a.wrap >= 180 || Math.abs((t0 + t1) / 2) < a.wrap ? tile : steel;
      put(a, t0, c); put(a, t1, c); put(b, t1, c);
      if (b.r > 0) { put(a, t0, c); put(b, t1, c); put(b, t0, c); }
    }
  }
  return solid(pos, nor, col);
}

/** A flat-sided solid between two matching outlines. `open` names one edge to leave without a wall. */
function slab(a, b, colorA, colorB, colorRim, open = -1) {
  const pos = [], nor = [], col = [];
  const mid = new THREE.Vector3(); for (const p of [...a, ...b]) mid.add(p); mid.divideScalar(a.length * 2);
  const u = new THREE.Vector3(), v = new THREE.Vector3(), n = new THREE.Vector3(), k = new THREE.Color();
  const tri = (p, q, r, c) => {
    n.crossVectors(u.subVectors(q, p), v.subVectors(r, p)).normalize();
    if (n.dot(v.subVectors(p, mid)) < 0) { [q, r] = [r, q]; n.negate(); }   // always facing out
    k.set(c);
    for (const w of [p, q, r]) { pos.push(w.x, w.y, w.z); nor.push(n.x, n.y, n.z); col.push(k.r, k.g, k.b); }
  };
  for (let i = 1; i < a.length - 1; i++) { tri(a[0], a[i], a[i + 1], colorA); tri(b[0], b[i], b[i + 1], colorB); }
  for (let i = 0; i < a.length; i++) {
    if (i === open) continue;
    const j = (i + 1) % a.length; tri(a[i], a[j], b[j], colorRim); tri(a[i], b[j], b[i], colorRim);
  }
  return solid(pos, nor, col);
}

// Forward flap: a flat panel in an upright plane that leans 22 degrees to the
// lee of the flap axis (so the two planes are 136 degrees apart) and passes
// 0.75 m to windward of the ship's axis. That plane meets the nose along the
// measured hinge line: 98 degrees round, from 43.3 m up to 48.6 m.
// Outline as [distance along the plane, height]; the last edge is inside the nose.
const FWD_LEAN = 22, FWD_TILES = 0.926, FWD_STEEL = 0.576;
const FWD = [[3.3, 43.41], [7.8, 42.4], [7.8, 44.4], [1.7, 48.82]];
// Aft flap, on the flap axis: [distance from the ship's axis, height, thickness]. 17 m tip to tip.
const AFT_FLAP = [[4.3, 1.0, 0.7], [8.5, 1.0, 0.35], [8.5, 8.6, 0.35], [4.3, 15.0, 0.7]];

/**
 * A ship standing on y = 0. The heat shield faces +Z; the flaps stand on +X
 * and -X. `lite` is the far-away version for the fleet. `engines` adds the
 * six Raptors and closes the skirt, for a ship whose underside can be seen.
 */
export function shipParts({ lite = false, engines = false } = {}) {
  const b = new Batch();
  b.parts.push(hull(lite));
  for (const s of [-1, 1]) {
    // Forward flap: tiled to windward, bare steel to the lee.
    const along = new THREE.Vector3(s * Math.cos(FWD_LEAN * D2R), 0, -Math.sin(FWD_LEAN * D2R));
    const wind = new THREE.Vector3(s * Math.sin(FWD_LEAN * D2R), 0, Math.cos(FWD_LEAN * D2R));
    const face = (c) => FWD.map(([d, y]) => new THREE.Vector3().addScaledVector(along, d).addScaledVector(wind, c).setY(y));
    b.parts.push(slab(face(FWD_TILES), face(FWD_STEEL), TILE, HULL, TILE, 3));
    // Aft flap, tiled on both faces, thinner towards the tip. Its hinge runs
    // under a tiled fairing that carries on up the hull to a point.
    b.parts.push(slab(AFT_FLAP.map(([r, y, t]) => new THREE.Vector3(s * r, y, t / 2)), AFT_FLAP.map(([r, y, t]) => new THREE.Vector3(s * r, y, -t / 2)), TILE, TILE, TILE, 3));
    if (lite) continue;
    b.cyl(0.42, 0.42, 14.2, s * 4.55, 0.8, 0, TILE, 8, true);
    b.cyl(0, 0.42, 1.6, s * 4.55, 15, 0, TILE, 8, true);
    // Raceway down the lee side.
    const p = at(180 + s * 15, 4.56);
    b.box(0.22, 30.6, 0.6, p.x, 2.4, p.z, HULL, facing(180 + s * 15));
  }
  if (engines) {
    // Engine shield 1.3 m up inside the skirt, with the bells hanging through
    // it to the skirt's edge: three vacuum Raptors (2.4 m exit) round three
    // sea-level ones (1.3 m exit). Only the part below the shield is built.
    const m = new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(0, 1.3, 0);
    b.add(new THREE.CircleGeometry(R - 0.02, 16), STEEL_DIM, m);
    b.add(inward(new THREE.CylinderGeometry(R - 0.02, R - 0.02, 1.3, 16, 1, true)), DARK, m.makeTranslation(0, 0.65, 0));
    for (const a of [0, 120, 240]) {
      const v = at(a, 2.9), l = at(a + 180, 0.85);
      b.cyl(0.81, 1.2, 1.3, v.x, 0, v.z, DARK, 8, true);
      b.cyl(0.34, 0.65, 1.3, l.x, 0, l.z, DARK, 8, true);
    }
  }
  return b;
}

// ---- the booster -------------------------------------------------------
// Heights are metres above the engine nozzle exits; 72.3 m is the top of the
// hot-staging truss. Azimuth as on the ship: 0 is under the ship's tiles.
const TRUSS = 3.0, FIN_AT = 65.1;

/**
 * Super Heavy standing on y = 0. Three grid fins in a T: the rudder fin on
 * the tiled side (+Z), the two catch fins on +X and -X. The tower side, -Z,
 * has none.
 */
export function boosterParts(seg = 24) {
  const b = new Batch(), wall = BOOSTER_H - TRUSS;
  b.cyl(R, R, wall, 0, 0, 0, STEEL, seg);
  b.cyl(R + 0.22, R + 0.22, 3.2, 0, 0, 0, STEEL_DIM, seg, true);                 // engine skirt
  // Hot-staging truss: open, so the ship's engines fire onto the tank's
  // forward dome. Twenty brackets on the tank wall, one above each grid fin,
  // and twenty inverted Vs of tube up to the ring the ship sits on.
  const dome = [];
  for (let i = 0; i <= 4; i++) { const t = i / 4 * Math.PI / 2; dome.push(new THREE.Vector2(Math.max(R * Math.cos(t), 0.001), wall + 1.9 * Math.sin(t))); }
  b.add(new THREE.LatheGeometry(dome, seg), DARK);
  const ringY = BOOSTER_H - 0.3;
  b.cyl(R, R, 0.3, 0, ringY, 0, STEEL, seg, true);
  b.add(inward(new THREE.CylinderGeometry(R - 0.06, R - 0.06, 0.3, seg, 1, true)), STEEL_DIM, new THREE.Matrix4().makeTranslation(0, ringY + 0.15, 0));
  for (let k = 0; k < 20; k++) {
    const a = k * 18, foot = at(a, R + 0.05);
    b.box(0.3, 0.6, 0.3, foot.x, wall - 0.6, foot.z, DARK, facing(a));
    b.beam(at(a, R, wall), at(a + 6.5, R, ringY), 0.25, STEEL);
    b.beam(at(a + 18, R, wall), at(a + 11.5, R, ringY), 0.25, STEEL);
  }
  // Chines on the oxygen tank: a tall pair close together on the tower side,
  // a shorter pair wide apart on the rudder side.
  for (const [a, top] of [[160, 36.8], [200, 36.8], [59, 28.8], [301, 28.8]]) {
    const p = at(a, R + 0.55);
    b.box(1.6, top - 4.95, 1.8, p.x, 4.95, p.z, STEEL_DIM, facing(a));
  }
  // Grid fins: eight-sided, 3.9 m from root to tip and 3.5 m wide, 0.5 m deep,
  // on the methane tank just below the truss.
  const flat = 2 * Math.cos(Math.PI / 8), m = new THREE.Matrix4(), turn = new THREE.Matrix4();
  for (const a of [0, 90, 270]) {
    const p = at(a, R + 0.2 + 1.95, FIN_AT + 0.25), neck = at(a, R + 0.1);
    m.makeScale(3.9 / flat, 1, 3.5 / flat).multiply(turn.makeRotationY(Math.PI / 8));
    m.premultiply(turn.makeRotationY(facing(a))).setPosition(p);
    b.add(new THREE.CylinderGeometry(1, 1, 0.5, 8), DARK, m);
    b.box(0.6, 0.4, 1.2, neck.x, FIN_AT + 0.05, neck.z, DARK, facing(a));
  }
  return b;
}

/** The full stack standing with its base on y = 0. heading turns the tiles to face that way (radians from east). */
export function createStack(x, n, baseY, tilesFace) {
  const all = boosterParts();
  all.merge(shipParts({ engines: true }), new THREE.Matrix4().makeTranslation(0, BOOSTER_H, 0));
  const mesh = all.mesh(lit('#ffffff', { vertexColors: true, flood: 1 }));
  mesh.position.copy(V(x, n, baseY));
  // Local +Z should point along tilesFace: rotate Y so that (0,0,1) -> (cos, 0, -sin).
  mesh.rotation.y = tilesFace + Math.PI / 2;
  mesh.raycast = () => {};
  return mesh;
}

/** A displayed vehicle shares the flight model, scaled to its surveyed height. */
export function displayVehicle(batch, name, x, n, height, heading) {
  const booster = name === 'B12';
  const modelHeight = booster ? BOOSTER_H : SHIP_H;
  const parts = booster ? boosterParts() : shipParts({ engines: true });
  const transform = place(x, n, heading).scale(new THREE.Vector3(1, height / modelHeight, 1));
  batch.merge(parts, transform);
}

// Columns grow east from the factory. The second runs step around the
// mapped pond and the northern edge follows the dry side of the track.
const PITCH = 19, STAND = 3.2, WEST = -2310, SOUTH = -218;
const ROW_LIMITS = [
  6, 6, 6, 6, 6, 7, 7, 10, 11, 11, 12, 13, 13, 14,
  15, 16, 16, 17, 18, 19, 19, 20, 25, 25, 25, 25, 25, 25,
];
// Beyond the first apron, regular two-column rows continue on the dry flats.
const limits = [...ROW_LIMITS, ...Array.from({ length: 80 }, () => 25)];
const columns = limits.map((last, col) => {
  const x = WEST + col * PITCH + Math.floor(Math.max(0, col - 28) / 8) * 9;
  const runs = col >= 13 && col <= 18 ? [[0, 1], [4, last]] : [[0, last]];
  return { x, runs: runs.map(([a, b]) => [SOUTH + a * PITCH, SOUTH + b * PITCH]) };
});
const blocks = [];
for (let i = 0; i < columns.length; i += 2) {
  const plot = columns.slice(i, i + 2), slots = [];
  for (let n = SOUTH; n <= SOUTH + 25 * PITCH; n += PITCH) {
    for (const { x, runs } of plot) {
      if (runs.some(([a, b]) => n >= a && n <= b)) slots.push([x, n]);
    }
  }
  blocks.push({ plot, slots });
}
const SLOTS = blocks.flatMap(({ slots }) => slots);
const MAX_SHIPS = SLOTS.length;
const rect = (x0, n0, x1, n1) => [x0, n0, x1, n0, x1, n1, x0, n1];
const SPINE = SOUTH - 8;
const lampX = (i) => columns[i * 4].x + PITCH / 2;

export async function createFleet(slice) {
  const group = new THREE.Group();
  const ships = new THREE.InstancedMesh(shipParts({ lite: true }).geometry(), lit('#ffffff', { vertexColors: true, flood: 0.72 }), MAX_SHIPS);
  ships.name = 'fleet ships';
  const stand = new Batch();
  stand.cyl(R + 0.3, R + 0.85, STAND, 0, 0, 0, '#72777b', 6);
  stand.box(12, 0.4, 12, 0, 0, 0, '#c7c2af');
  for (const z of [-6.78, 6.78]) stand.add(new THREE.PlaneGeometry(11.4, .45).rotateX(-Math.PI / 2).translate(0, .035, z), '#e5d5a3');
  const stands = new THREE.InstancedMesh(stand.geometry(), lit('#ffffff', { vertexColors: true, flood: 0.75 }), MAX_SHIPS);
  const pole = new Batch();
  pole.box(0.44, 12, 0.44, 0, 0, 0, '#616767');
  pole.box(2.1, 0.45, 0.85, 0, 11.5, 0, '#b5bbb7');
  const poles = new THREE.InstancedMesh(pole.geometry(), lit('#ffffff', { vertexColors: true, flood: 0.9 }), Math.ceil(blocks.length / 2));
  const m = new THREE.Matrix4();
  for (const [i, [x, n]] of SLOTS.entries()) {
    const pause = slice(3);
    if (pause) await pause;
    m.makeRotationY(.45).setPosition(x, STAND, -n); ships.setMatrixAt(i, m);
    m.makeTranslation(x, 0, -n); stands.setMatrixAt(i, m);
  }
  for (let i = 0; i < poles.count; i++) poles.setMatrixAt(i, m.makeTranslation(lampX(i), 0, -(SPINE - 0.4)));
  for (const mesh of [ships, stands, poles]) mesh.raycast = () => {};
  group.add(ships, stands, poles);

  let plots = [blocks[0]];
  const eachRun = (fn) => plots.flatMap(({ plot }) => plot.flatMap(({ x, runs }) => runs.map(([a, b]) => fn(x, a, b))));
  return {
    group, count: 0,
    setCount(n) {
      this.count = ships.count = stands.count = Math.max(0, Math.min(MAX_SHIPS, Math.round(n)));
      let used = 0;
      plots = blocks.filter(({ slots }, i) => {
        const show = i === 0 || used < this.count;
        used += slots.length;
        return show;
      });
      poles.count = Math.ceil(plots.length / 2);
      for (const mesh of [ships, stands, poles]) {
        mesh.visible = mesh.count > 0;
        mesh.computeBoundingSphere();
        mesh.computeBoundingBox();
      }
    },
    inside(x, n, margin = 0) {
      return plots.some(({ plot }) => plot.some((column) =>
        Math.abs(x - column.x) <= 9.5 + margin &&
        column.runs.some(([a, b]) => n >= a - 9.5 - margin && n <= b + 9.5 + margin)));
    },
    roads() {
      const last = plots.at(-1).plot.at(-1).x;
      const out = [{ line: [WEST - 3, SPINE, last + 3, SPINE], width: 3.6 }];
      for (const { plot } of plots) {
        const [a, b] = plot;
        const x = (a.x + b.x) / 2;
        // Two columns share their centre aisle, stopping at the pond.
        for (const [a0, a1] of a.runs) for (const [b0, b1] of b.runs) {
          const lo = Math.max(a0, b0), hi = Math.min(a1, b1);
          if (hi > lo) out.push({ line: [x, lo === SOUTH ? SPINE : lo - PITCH / 2, x, hi], width: 3.6 });
        }
      }
      if (plots.length >= 7) {
        // The north apron connects around the pond via the west aisle.
        out.push({ line: [WEST + 10.5 * PITCH, -151.5, last - PITCH / 2, -151.5], width: 3.6 });
      }
      return out;
    },
    yard() { return eachRun((x, a, b) => rect(x - 9.5, a - 9.5, x + 9.5, b + 9.5)); },
    lamps() {
      return Array.from({ length: poles.count }, (_, j) => [lampX(j), SPINE - 0.4, 12.05, '#ffdfbb', 0.95, 52, 1]);
    },
  };
}
