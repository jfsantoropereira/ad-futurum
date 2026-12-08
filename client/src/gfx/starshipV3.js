// Starship V3 at true size, the one model every scene draws: Super Heavy
// 72.3 m, ship 52.1 m, 9 m across, 124.4 m stacked. Painted look: merged,
// vertex-coloured geometry for one toon() material, flat bands of colour,
// no gloss.
//
// Ship frame: +Y nose up (y = 0 is the skirt edge and the nozzle exit plane),
// +Z windward (black tiles), -Z leeward (bare steel, bay door, refuelling
// port), flaps on +X (starboard) and -X (port). The booster uses the same
// frame: y = 0 is its nozzle exit plane, the rudder grid fin is on +Z and
// the tower side (-Z) has no fin.
//
// Azimuth in this file is in degrees from the windward centreline (+Z),
// turning towards +X.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { toon } from './toon.js';

const BAY = Object.freeze({ y0: 21.0, y1: 38.4, innerR: 4.15, doorHalfRad: 1.08 });
export const STARSHIP_V3 = Object.freeze({
  R: 4.5,
  SHIP_H: 52.1,
  BOOSTER_H: 72.3,
  STACK_H: 124.4,
  NOSE0: 38.4,
  BAY,
  DOCK_PORT: Object.freeze({ y: 31.2, z: -4.55 }),
  CATCH_PINS: Object.freeze({ y: 41.2, x: 4.75 }),
  LEG_CLEARANCE: 1.9,
  // Beyond the frozen contract, for scenes that need them.
  DEPOT_STRETCH: 8.8,          // the depot's barrel is this much longer, inserted above y = 33 (the dock port does not move)
  GRID_FIN_Y: 64.4,            // grid fin pivot height on the booster
  BOOSTER_CATCH_Y: 62.55,      // underside of the booster's catch pads: rests on the chopstick rails
  TRUSS_Y: 69.3,               // bottom of the hot-staging truss (top of the methane tank wall)
  RAPTOR: Object.freeze({ seaLevelExitR: 0.62, vacuumExitR: 1.15, boosterExitR: 0.58 }),
});

const { R, SHIP_H, BOOSTER_H, NOSE0, LEG_CLEARANCE } = STARSHIP_V3;
const D2R = Math.PI / 180;

const COLORS = {
  steel: '#cdd1d6', steelB: '#c6cbd1', steelDim: '#a9afb6', seam: '#5d6168',
  tile: '#2a2c31', tileB: '#2e3035', dark: '#3a3d44', darker: '#24262b',
  bell: '#615c57', bellIn: '#2a2725', powerhead: '#4b4e55', shield: '#55585e',
  frost: '#eef2f4', frostB: '#e3e9ec', frostCh4: '#dbe1e5', frostCh4B: '#d1d8dc',
  white: '#eef0ec', whiteB: '#e2e5e1', drogue: '#8f959c', pad: '#7d838a',
  liteSteel: '#e5e9ed', liteTile: '#777e87',
};
const colorCache = new Map();
const col = (c) => (c instanceof THREE.Color ? c : colorCache.get(c) ?? colorCache.set(c, new THREE.Color(c)).get(c));

// ---- geometry kit -------------------------------------------------------
const at = (deg, r, y = 0) => new THREE.Vector3(Math.sin(deg * D2R) * r, y, Math.cos(deg * D2R) * r);
// rotation.y that turns local +X outwards at that azimuth
const facing = (deg) => (deg - 90) * D2R;
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _v = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0), XAXIS = new THREE.Vector3(1, 0, 0);
const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
UNIT_BOX.deleteAttribute('uv');

function paint(geo, color) {
  const n = geo.attributes.position.count, a = new Float32Array(n * 3), c = col(color);
  for (let i = 0; i < n; i++) { a[i * 3] = c.r; a[i * 3 + 1] = c.g; a[i * 3 + 2] = c.b; }
  geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return geo;
}

/** Flat-shaded triangles, each turned to face away from a reference point. */
class Tris {
  constructor() { this.pos = []; this.nor = []; this.col = []; }
  tri(p, q, r, color, away) {
    const n = _v.subVectors(q, p).cross(_s.subVectors(r, p)).normalize();
    if (away && n.dot(_s.subVectors(p, away)) < 0) { [q, r] = [r, q]; n.negate(); }
    const c = col(color);
    for (const w of [p, q, r]) { this.pos.push(w.x, w.y, w.z); this.nor.push(n.x, n.y, n.z); this.col.push(c.r, c.g, c.b); }
    return this;
  }
  /** Quad p,q,r,s whose face normal agrees with `normal`. */
  quad(p, q, r, s, color, normal) {
    const n = _v.subVectors(q, p).cross(_s.subVectors(r, p));
    if (n.dot(normal) < 0) { [q, s] = [s, q]; }
    const c = col(color), nn = normal.clone().normalize();
    for (const w of [p, q, r, p, r, s]) { this.pos.push(w.x, w.y, w.z); this.nor.push(nn.x, nn.y, nn.z); this.col.push(c.r, c.g, c.b); }
    return this;
  }
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    return g;
  }
}

/** Collects coloured pieces (position, normal, color only) and merges them. */
class Parts {
  constructor() { this.list = []; }
  add(geo, color, matrix) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color') g.deleteAttribute(k);
    if (matrix) g.applyMatrix4(matrix);
    if (color != null) paint(g, color);
    this.list.push(g);
    return this;
  }
  tris(t) { if (t.pos.length) this.list.push(t.geometry()); return this; }
  box(w, h, d, x, y0, z, color, rotY = 0) {
    _m.makeRotationY(rotY).scale(_s.set(w, h, d)).setPosition(x, y0 + h / 2, z);
    return this.add(UNIT_BOX, color, _m);
  }
  /** Box of size (w along the radial, h, d along the tangent) at azimuth `deg`, inner face at radius r0. */
  radialBox(deg, r0, w, h, d, y0, color) {
    const p = at(deg, r0 + w / 2);
    return this.box(w, h, d, p.x, y0, p.z, color, facing(deg));
  }
  cyl(rTop, rBot, h, x, y0, z, color, seg = 12, open = false) {
    _m.makeTranslation(x, y0 + h / 2, z);
    return this.add(new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, open), color, _m);
  }
  /** Round tube from a to b (radius rA at a, rB at b). */
  tube(a, b, rA, color, seg = 8, rB = rA, open = false) {
    const d = _v.subVectors(b, a), len = d.length();
    _q.setFromUnitVectors(UP, d.normalize());
    _m.compose(new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5), _q, _s.set(1, 1, 1));
    return this.add(new THREE.CylinderGeometry(rB, rA, len, seg, 1, open), color, _m);
  }
  /** Square bar from a to b, t thick (tz across). */
  beam(a, b, t, color, tz = t) {
    const d = new THREE.Vector3().subVectors(b, a), len = d.length();
    _q.setFromUnitVectors(XAXIS, d.normalize());
    _m.compose(new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5), _q, _s.set(len, t, tz));
    return this.add(UNIT_BOX, color, _m);
  }
  merge(other, matrix) { for (const g of other.list) { const c = g.clone(); if (matrix) c.applyMatrix4(matrix); this.list.push(c); } return this; }
  geometry() { return this.list.length ? mergeGeometries(this.list, false) : emptyGeometry(); }
}

function emptyGeometry() {
  const g = new THREE.BufferGeometry();
  for (const k of ['position', 'normal', 'color']) g.setAttribute(k, new THREE.Float32BufferAttribute([], 3));
  return g;
}

/**
 * Surface of revolution. rings: [{ y, r, nr, ny }] bottom to top (nr, ny =
 * outward normal); cols: azimuths in degrees, ascending, one turn. paint(i,
 * a0, a1) gives the colour of band i between a0 and a1, or null to leave a
 * hole. inside: the same surface seen from within.
 */
function revolve(rings, cols, paintFn, inside = false) {
  const pos = [], nor = [], color = [];
  const put = (g, deg, c) => {
    const s = Math.sin(deg * D2R), k = Math.cos(deg * D2R), f = inside ? -1 : 1;
    pos.push(s * g.r, g.y, k * g.r); nor.push(f * s * g.nr, f * g.ny, f * k * g.nr); color.push(c.r, c.g, c.b);
  };
  const tri = (p, q, r) => { if (inside) { put(...p); put(...r); put(...q); } else { put(...p); put(...q); put(...r); } };
  for (let i = 0; i < rings.length - 1; i++) {
    const a = rings[i], b = rings[i + 1];
    for (let j = 0; j < cols.length; j++) {
      const t0 = cols[j], t1 = j + 1 < cols.length ? cols[j + 1] : cols[0] + 360;
      const c = paintFn(i, t0, t1);
      if (!c) continue;
      if (a.r > 1e-6) tri([a, t0, c], [a, t1, c], [b, t1, c]);
      if (b.r > 1e-6) tri([a, t0, c], [b, t1, c], [b, t0, c]);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  return g;
}

/** Profile [[r, y], ...] bottom to top into revolve() rings with outward normals. */
function profileRings(points) {
  return points.map(([r, y], i) => {
    const [r0, y0] = points[Math.max(0, i - 1)], [r1, y1] = points[Math.min(points.length - 1, i + 1)];
    const dr = r1 - r0, dy = y1 - y0, l = Math.hypot(dr, dy) || 1;
    return { y, r, nr: dy / l, ny: -dr / l };
  });
}
/** Flat ring at height y between radii r0 < r1, facing up or down. */
function annulus(y, r0, r1, up, cols, color) {
  const rings = up ? [{ y, r: r1, nr: 0, ny: 1 }, { y, r: r0, nr: 0, ny: 1 }] : [{ y, r: r0, nr: 0, ny: -1 }, { y, r: r1, nr: 0, ny: -1 }];
  return revolve(rings, cols, typeof color === 'function' ? color : solidPaint(color));
}
const evenCols = (n, phase = 0) => Array.from({ length: n }, (_, i) => -180 + phase + i * 360 / n);
const solidPaint = (color) => () => col(color);

/** Columns every `step` degrees plus the given azimuths (and their mirrors). */
function columns(step, extras) {
  const out = [];
  for (let a = -180; a < 180 - 1e-6; a += step) out.push(a);
  for (const e of extras) for (const a of [e, -e]) if (a > -180 && a < 180) out.push(a);
  out.sort((a, b) => a - b);
  return out.filter((a, i) => i === 0 || a - out[i - 1] > 0.2);
}

/** A flat-sided solid between two matching outlines; `open` names an edge to leave without a wall. */
function slab(t, a, b, colorA, colorB, colorRim, open = -1) {
  const mid = new THREE.Vector3(); for (const p of [...a, ...b]) mid.add(p); mid.divideScalar(a.length * 2);
  for (let i = 1; i < a.length - 1; i++) { t.tri(a[0], a[i], a[i + 1], colorA, mid); t.tri(b[0], b[i], b[i + 1], colorB, mid); }
  for (let i = 0; i < a.length; i++) {
    if (i === open) continue;
    const j = (i + 1) % a.length;
    t.tri(a[i], a[j], b[j], colorRim, mid); t.tri(a[i], b[j], b[i], colorRim, mid);
  }
  return t;
}

/** Rocket bell, exit plane at y0, throat at y0 + len. Outside in one colour, inside darker. */
function bell(p, x, z, y0, exitR, throatR, len, seg, { inner = true, outer = COLORS.bell, insideColor = COLORS.bellIn } = {}) {
  const pts = [];
  for (let i = 0; i <= 4; i++) { const t = i / 4; pts.push([throatR + (exitR - throatR) * (1 - t) ** 1.7, y0 + len * t]); }
  const rings = profileRings(pts), cols = evenCols(seg), m = new THREE.Matrix4().makeTranslation(x, 0, z);
  p.add(revolve(rings, cols, solidPaint(outer)), null, m);
  if (inner) {
    p.add(revolve(rings, cols, solidPaint(insideColor), true), null, m);
    // The injector face closes the throat.
    p.add(revolve(profileRings([[throatR, y0 + len], [0, y0 + len + 0.001]]), cols, solidPaint(COLORS.darker), true), null, m);
  }
  // Powerhead above the throat: compact, no shroud (Raptor 3).
  p.cyl(throatR * 1.6, throatR * 1.25, len * 0.35, x, y0 + len, z, COLORS.powerhead, Math.max(6, seg >> 1));
}

// ---- the ship -----------------------------------------------------------
const STEP = 39.5, AFT = 16.6;      // the tile line is wider above STEP and below AFT (round the aft hinges)
const WRAP = 105, WRAP_WIDE = 128;  // degrees of tile either side of the windward centreline
const JAG = 2.5;                    // the tile edge steps by this much on alternate rings (hero)
const TILED_TIP = 12.4;             // above this height on the nose the tiles go all the way round
const DOOR_DEG = BAY.doorHalfRad / D2R, SEAM_DEG = 1.6, SEAM_H = 0.16;
const DEPOT_SPLIT = 33.0;
// Tangent ogive, a little longer than the nose so that a ball can round off the tip at 52.1 m.
const OGIVE = 14.1, RHO = (R * R + OGIVE * OGIVE) / (2 * R);
const rAt = (h) => Math.sqrt(RHO * RHO - h * h) - (RHO - R);
const ball = (h) => { const tan = h / Math.sqrt(RHO * RHO - h * h), r = rAt(h); return { base: h - r * tan, radius: r * Math.hypot(1, tan) }; };
let CAP_H = 11;
for (let hi = 13.7, i = 0; i < 40; i++) { const m = (CAP_H + hi) / 2, c = ball(m); if (c.base + c.radius > SHIP_H - NOSE0) hi = m; else CAP_H = m; }
const CAP = ball(CAP_H), CAP_ANGLE = Math.asin(rAt(CAP_H) / CAP.radius);
/** Hull radius at height y (unstretched). */
const hullR = (y) => (y <= NOSE0 ? R : rAt(Math.min(y - NOSE0, CAP_H)));

// Forward flap: a flat panel in an upright plane that leans 22 degrees to the
// lee of the flap axis (so the two planes are 136 degrees apart) and passes
// 0.75 m to windward of the ship's axis. That plane meets the nose along the
// hinge line, from 43.4 m up to 48.8 m. Outline as [distance along the plane,
// height]; the last edge is the hinge, inside the nose.
const FWD_LEAN = 22, FWD_TILES = 0.926, FWD_STEEL = 0.576, FWD_MID = 0.75;
const FWD = [[3.3, 43.41], [7.8, 42.4], [7.8, 44.4], [1.7, 48.82]];
// Aft flap on the flap axis: [distance from the ship's axis, height, thickness].
// 17 m tip to tip, swept leading edge, thinner towards the tip.
const AFT_FLAP = [[4.3, 0.9, 0.72], [8.5, 1.2, 0.26], [8.5, 8.4, 0.26], [4.3, 15.0, 0.72]];
const AFT_HINGE_R = 4.45;
const LEG_AZ = [45, 135, 225, 315];

function shipOptions(opts = {}) {
  const variant = ['cargo', 'tanker', 'depot'].includes(opts.variant) ? opts.variant : 'cargo';
  const lod = ['hero', 'mid', 'lite'].includes(opts.lod) ? opts.lod : 'hero';
  return {
    variant, lod,
    engines: opts.engines ?? lod !== 'lite',
    bayCutout: variant === 'cargo' && !!opts.bayCutout && lod !== 'lite',
    legs: opts.legs ?? variant === 'cargo',
    stretch: variant === 'depot' ? STARSHIP_V3.DEPOT_STRETCH : 0,
  };
}

/** Moves every point above the depot split up by the stretch. */
function stretchGeometry(geo, stretch) {
  if (!stretch) return geo;
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) if (p.getY(i) >= DEPOT_SPLIT - 1e-4) p.setY(i, p.getY(i) + stretch);
  p.needsUpdate = true;
  return geo;
}
const stretchY = (y, stretch) => (y >= DEPOT_SPLIT ? y + stretch : y);

/**
 * Hull, skirt to nose tip. The facets are not all the same width: their
 * edges sit exactly on the tile lines and the bay door seams, so black meets
 * steel where it does on the real ship however few facets there are.
 */
function shipHull(o) {
  const { lod, variant, stretch } = o, lite = lod === 'lite', hero = lod === 'hero';
  const tiled = variant !== 'depot', door = variant === 'cargo';
  const doorCols = door && !lite ? [180 - DOOR_DEG, 180 - DOOR_DEG + SEAM_DEG] : [];
  const cols = lite ? [-180, -WRAP_WIDE, -WRAP, -60, 0, 60, WRAP, WRAP_WIDE]
    : hero ? columns(7.5, [WRAP, WRAP + JAG, WRAP_WIDE, WRAP_WIDE + JAG, 111, ...doorCols, ...(tiled ? [] : [40])])
      : columns(15, [WRAP, WRAP_WIDE, ...doorCols, ...(tiled ? [] : [40])]);

  // Barrel rings, roughly one per 1.83 m steel ring on the hero model.
  const top = NOSE0 + stretch, ys = [0, AFT, top];
  if (!lite) ys.push(BAY.y0);
  if (door && !lite) ys.push(BAY.y0 + SEAM_H, BAY.y1 - SEAM_H);
  if (stretch) ys.push(DEPOT_SPLIT);
  const step = hero ? 1.83 : lod === 'mid' ? 3.66 : 0;
  const fixed = [...new Set(ys)];
  if (step) for (let y = step; y < top - 0.4; y += step) if (fixed.every((b) => Math.abs(b - y) > 0.5)) fixed.push(y);
  fixed.sort((a, b) => a - b);
  const rings = fixed.map((y) => ({ y, r: R, nr: 1, ny: 0, u: y >= DEPOT_SPLIT + stretch ? y - stretch : Math.min(y, DEPOT_SPLIT) }));
  const noseH = hero ? [STEP - NOSE0, 2.4, 3.4, 4.5, 5.6, 6.7, 7.7, 8.7, 9.6, 10.4, 11.2, TILED_TIP, CAP_H]
    : lod === 'mid' ? [STEP - NOSE0, 3.4, 5.6, 7.7, 9.6, 11.2, TILED_TIP, CAP_H] : [STEP - NOSE0, 6, 10];
  for (const h of noseH) rings.push({ y: top + h, r: rAt(h), nr: Math.sqrt(RHO * RHO - h * h) / RHO, ny: h / RHO, u: NOSE0 + h });
  const capSteps = hero ? [0.66, 0.33] : lod === 'mid' ? [0.5] : [];
  for (const f of capSteps) {
    const a = CAP_ANGLE * f;
    rings.push({ y: top + CAP.base + CAP.radius * Math.cos(a), r: CAP.radius * Math.sin(a), nr: Math.sin(a), ny: Math.cos(a), u: SHIP_H - 0.5 });
  }
  rings.push({ y: SHIP_H + stretch, r: 0, nr: 0, ny: 1, u: SHIP_H });

  const steel = col(lite ? COLORS.liteSteel : COLORS.steel), steelB = col(lite ? COLORS.liteSteel : (variant === 'tanker' ? '#c8ccd2' : COLORS.steelB));
  const tile = col(lite ? COLORS.liteTile : COLORS.tile), tileB = col(lite ? COLORS.liteTile : COLORS.tileB);
  const seam = col(COLORS.seam), white = col(COLORS.white), whiteB = col(COLORS.whiteB);
  const paintFn = (i, t0, t1) => {
    const a = rings[i], b = rings[i + 1], u = (a.u + b.u) / 2;
    let mid = (t0 + t1) / 2; if (mid > 180) mid -= 360;
    const abs = Math.abs(mid), lee = 180 - abs, odd = i % 2 === 1;
    if (door && !lite && u > BAY.y0 && u < BAY.y1 && lee < DOOR_DEG) {
      if (o.bayCutout) return null;
      if (lee > DOOR_DEG - SEAM_DEG || u < BAY.y0 + SEAM_H || u > BAY.y1 - SEAM_H) return seam;
    }
    if (tiled) {
      let wrap = u < AFT ? WRAP_WIDE : u < STEP ? WRAP : u < NOSE0 + TILED_TIP ? WRAP_WIDE : 181;
      if (hero && odd && u < NOSE0 + TILED_TIP) wrap += JAG;
      if (lite && u < AFT) wrap = WRAP;
      if (abs < wrap) return odd ? tileB : tile;
    } else if (abs < 40 && u > 6 && u < NOSE0 - 0.5) return odd ? whiteB : white;
    return odd ? steelB : steel;
  };
  return { geo: revolve(rings, cols, paintFn), cols };
}

/** Inside of an open cargo bay: back wall, floor, ceiling and the cut edges of the hull. */
function bayInterior(p, cols) {
  const { y0, y1, innerR } = BAY, t = new Tris(), wall = '#8f959c', edge = COLORS.steelDim;
  const ring = Array.from({ length: 33 }, (_, i) => -180 + i * 360 / 32);
  p.add(revolve([{ y: y0, r: innerR, nr: 1, ny: 0 }, { y: y1, r: innerR, nr: 1, ny: 0 }], ring.slice(0, 32), (i, a0) => col(Math.round((a0 + 180) / 11.25) % 2 ? wall : '#878d94'), true));
  const floor = new THREE.CircleGeometry(innerR, 32).rotateX(-Math.PI / 2).translate(0, y0, 0);
  p.add(floor, '#6f757c');
  p.add(new THREE.CircleGeometry(innerR, 32).rotateX(Math.PI / 2).translate(0, y1, 0), '#7a8087');
  // Door opening: sill, head and jambs between the inner wall and the hull facets.
  const door = cols.filter((a) => Math.abs(a) >= 180 - DOOR_DEG - 1e-6).map((a) => (a < 0 ? a + 360 : a)).sort((a, b) => a - b);
  for (let j = 0; j < door.length - 1; j++) {
    const a0 = door[j], a1 = door[j + 1];
    for (const [y, ny] of [[y0, 1], [y1, -1]]) {
      t.quad(at(a0, innerR, y), at(a1, innerR, y), at(a1, R, y), at(a0, R, y), edge, new THREE.Vector3(0, ny, 0));
    }
  }
  for (const [a, sgn] of [[180 - DOOR_DEG, 1], [180 + DOOR_DEG, -1]]) {
    const n = new THREE.Vector3(Math.cos(a * D2R), 0, -Math.sin(a * D2R)).multiplyScalar(sgn);
    t.quad(at(a, innerR, y0), at(a, R, y0), at(a, R, y1), at(a, innerR, y1), edge, n);
  }
  p.tris(t);
}

function forwardFlap(s) {
  const along = new THREE.Vector3(s * Math.cos(FWD_LEAN * D2R), 0, -Math.sin(FWD_LEAN * D2R));
  const wind = new THREE.Vector3(s * Math.sin(FWD_LEAN * D2R), 0, Math.cos(FWD_LEAN * D2R));
  const face = (c) => FWD.map(([d, y]) => new THREE.Vector3().addScaledVector(along, d).addScaledVector(wind, c).setY(y));
  const t = slab(new Tris(), face(FWD_TILES), face(FWD_STEEL), COLORS.tile, COLORS.steel, COLORS.tile, 3);
  const point = (d, y) => new THREE.Vector3().addScaledVector(along, d).addScaledVector(wind, FWD_MID).setY(y);
  return { tris: t, A: point(3.3, 43.41), B: point(1.7, 48.82) };
}

function aftFlap(s) {
  const pts = (k) => AFT_FLAP.map(([r, y, th]) => new THREE.Vector3(s * r, y, k * th / 2));
  // Leading and trailing edges taper: the rim is drawn as a thin tiled edge.
  return slab(new Tris(), pts(1), pts(-1), COLORS.tile, COLORS.tile, COLORS.tileB, 3);
}

/** Point on the hull surface straight out from p, at p's height. */
function onHull(p, out = 0) {
  const r = hullR(p.y) + out, d = Math.hypot(p.x, p.z) || 1;
  return new THREE.Vector3(p.x / d * r, p.y, p.z / d * r);
}

function shipEngines(p, o, anchors) {
  const hero = o.lod === 'hero', seg = hero ? 16 : 10;
  const inner = R * Math.cos(Math.PI / (hero ? 48 : 24)) - 0.04, deck = 1.7;
  // Skirt seen from below: its inner wall, then the recessed heat-shield bulkhead.
  const ringCols = evenCols(hero ? 48 : 24);
  p.add(revolve([{ y: 0, r: inner, nr: 1, ny: 0 }, { y: deck, r: inner, nr: 1, ny: 0 }], ringCols, solidPaint(COLORS.dark), true));
  p.add(revolve(profileRings([[inner, deck], [0, deck + 0.001]]), ringCols, (i, a0) => col(Math.round((a0 + 180) / 15) % 2 ? COLORS.shield : '#4d5056'), true));
  for (const a of [60, 180, 300]) {
    // Three vacuum Raptors (2.3 m exit) round three sea-level ones (1.24 m exit).
    const v = at(a, 2.95), l = at(a + 180, 0.86);
    bell(p, v.x, v.z, 0.05, STARSHIP_V3.RAPTOR.vacuumExitR, 0.42, 2.7, seg, { inner: true });
    bell(p, l.x, l.z, 0.45, STARSHIP_V3.RAPTOR.seaLevelExitR, 0.24, 1.6, hero ? 12 : 8, { inner: o.lod === 'hero' });
    anchors.vac.push({ x: v.x, y: 0.05, z: v.z, exitR: STARSHIP_V3.RAPTOR.vacuumExitR });
    anchors.sl.push({ x: l.x, y: 0.45, z: l.z, exitR: STARSHIP_V3.RAPTOR.seaLevelExitR });
  }
}

function legHousings(p) {
  const t = new Tris();
  for (const az of LEG_AZ) {
    const color = Math.abs(((az + 180) % 360) - 180) < WRAP_WIDE ? COLORS.tile : COLORS.steelB;
    p.radialBox(az, 4.4, 0.75, 6.2, 2.0, 0.2, color);
    // Sloped top so the housing fairs into the skirt.
    const outA = at(az, 5.15), inA = at(az, 4.4), side = new THREE.Vector3(Math.cos(az * D2R), 0, -Math.sin(az * D2R));
    const pts = (k) => [inA.clone().setY(6.4), outA.clone().setY(6.4), inA.clone().setY(8.0)].map((q) => q.addScaledVector(side, k));
    slab(t, pts(1), pts(-1), color, color, color);
    // Seam where the leg door meets the housing.
    p.radialBox(az, 5.14, 0.03, 5.6, 0.08, 0.5, COLORS.seam);
  }
  p.tris(t);
}

/**
 * Everything on the ship, in pieces: `body` (static), the four flaps with
 * their hinge lines (for rigs) and anchor positions.
 */
function shipPieces(opts) {
  const o = shipOptions(opts), { lod, variant } = o, lite = lod === 'lite', hero = lod === 'hero';
  const body = new Parts(), anchors = { sl: [], vac: [] };
  const hull = shipHull(o);   // built at its stretched length already
  if (o.bayCutout) bayInterior(body, hull.cols);
  const fwd = [], aft = [];
  for (const s of [-1, 1]) {
    if (variant !== 'depot') {
      const f = forwardFlap(s);
      fwd.push({ side: s, tris: f.tris, A: f.A, B: f.B });
      if (!lite) {
        // Hinge fairing: a tiled ridge over the hinge line, ends tapered.
        const dir = new THREE.Vector3().subVectors(f.B, f.A).normalize();
        const a = onHull(f.A.clone().addScaledVector(dir, -0.7), 0.04), b = onHull(f.B.clone().addScaledVector(dir, 0.5), 0.04);
        const m0 = a.clone().lerp(b, 0.12), m1 = a.clone().lerp(b, 0.9);
        body.tube(a, m0, 0.05, COLORS.tile, 8, 0.36).tube(m0, m1, 0.36, COLORS.tile, 8).tube(m1, b, 0.36, COLORS.tile, 8, 0.04);
      }
      const t = aftFlap(s);
      aft.push({ side: s, tris: t, pivot: new THREE.Vector3(s * AFT_HINGE_R, 0, 0) });
      if (!lite) {
        // Aft hinge fairing, fat at the root and tapering up the hull.
        body.tube(new THREE.Vector3(s * 4.5, 0.15, 0), new THREE.Vector3(s * 4.5, 0.9, 0), 0.3, COLORS.tile, 10, 0.6);
        body.tube(new THREE.Vector3(s * 4.5, 0.9, 0), new THREE.Vector3(s * 4.5, 15.0, 0), 0.6, COLORS.tile, 10, 0.36);
        body.tube(new THREE.Vector3(s * 4.5, 15.0, 0), new THREE.Vector3(s * 4.5, 17.4, 0), 0.36, COLORS.tile, 10, 0.03);
        // Ship catch fitting: a pin that sits on the chopstick rails.
        const pinY = STARSHIP_V3.CATCH_PINS.y, x0 = hullR(pinY) - 0.2;
        body.radialBox(90 * s, x0 - 0.1, 0.35, 1.3, 1.3, pinY - 0.65, COLORS.steelDim);
        body.tube(new THREE.Vector3(s * x0, pinY, 0), new THREE.Vector3(s * (STARSHIP_V3.CATCH_PINS.x + 0.15), pinY, 0), 0.3, COLORS.steelDim, 10, 0.26);
        body.tube(new THREE.Vector3(s * (STARSHIP_V3.CATCH_PINS.x + 0.15), pinY, 0), new THREE.Vector3(s * (STARSHIP_V3.CATCH_PINS.x + 0.3), pinY, 0), 0.34, COLORS.pad, 10);
      }
    }
    if (!lite) {
      // Raceway down the lee side, between the tile line and the bay door.
      const p = at(180 - s * 69, 4.5);
      const y0 = AFT + 0.3, y1 = NOSE0 + 0.4;
      body.box(0.3, y1 - y0, 0.44, p.x * 1.018, y0, p.z * 1.018, COLORS.steelDim, facing(180 - s * 69));
    }
  }

  const { y: dockY, z: dockZ } = STARSHIP_V3.DOCK_PORT;
  if (!lite) {
    if (variant === 'cargo' && !o.bayCutout) {
      // Flush refuelling QD panel on the leeward centreline.
      body.box(1.8, 1.8, 0.1, 0, dockY - 0.9, dockZ + 0.05, COLORS.steelDim);
      body.tube(new THREE.Vector3(0, dockY, dockZ), new THREE.Vector3(0, dockY, dockZ - 0.06), 0.56, COLORS.dark, 16);
      body.tube(new THREE.Vector3(0, dockY, dockZ - 0.06), new THREE.Vector3(0, dockY, dockZ - 0.09), 0.36, COLORS.pad, 16);
      for (const x of [-0.62, 0.62]) body.tube(new THREE.Vector3(x, dockY - 0.6, dockZ), new THREE.Vector3(x, dockY - 0.6, dockZ - 0.07), 0.13, COLORS.darker, 8);
    } else if (variant === 'tanker') {
      body.box(2.3, 2.7, 0.12, 0, dockY - 1.35, dockZ + 0.06, COLORS.steelDim);
      body.tube(new THREE.Vector3(0, dockY, dockZ), new THREE.Vector3(0, dockY, dockZ - 0.5), 0.34, COLORS.dark, 12);
      body.tube(new THREE.Vector3(0, dockY, dockZ - 0.5), new THREE.Vector3(0, dockY, dockZ - 1.05), 0.22, COLORS.steelDim, 10, 0.12);
      for (const x of [-0.75, 0.75]) {
        body.tube(new THREE.Vector3(x, dockY - 1.1, dockZ), new THREE.Vector3(x, dockY - 1.1, dockZ - 0.18), 0.16, COLORS.darker, 8);
        body.tube(new THREE.Vector3(x, 17.5, -4.58), new THREE.Vector3(x, dockY - 1.25, -4.58), 0.14, COLORS.steelDim, 8);
        body.box(0.5, 0.7, 0.32, x, 22.0, -4.62, COLORS.dark);
      }
    } else if (variant === 'depot') {
      // Docking drogue: a funnel and a stiff ring, facing out to the lee.
      const m = new THREE.Matrix4().makeRotationX(-Math.PI / 2).setPosition(0, dockY, -4.45);
      body.add(revolve(profileRings([[0.55, 0], [1.25, 0.75]]), evenCols(20), solidPaint(COLORS.drogue)), null, m);
      body.add(revolve(profileRings([[0.55, 0], [1.25, 0.75]]), evenCols(20), solidPaint(COLORS.dark), true), null, m);
      body.add(new THREE.TorusGeometry(1.3, 0.12, 6, 24), COLORS.steelDim, new THREE.Matrix4().setPosition(0, dockY, -5.22));
      // Radiator strip ribs on the windward sun side.
      for (let y = 8; y < NOSE0 - 1; y += 2.6) body.radialBox(0, 4.47, 0.08, 0.14, 6.2, y, COLORS.steelDim);
    }
  }
  if (o.engines) shipEngines(body, o, anchors);
  else body.add(new THREE.CircleGeometry(R, lite ? 8 : 24).rotateX(Math.PI / 2).translate(0, 0.02, 0), COLORS.dark);
  if (o.legs && !lite) legHousings(body);
  return { o, body, hull: hull.geo, fwd, aft, anchors };
}

/**
 * The ship as one merged, vertex-coloured geometry (flaps neutral, legs
 * stowed). opts: { variant: 'cargo'|'tanker'|'depot', lod: 'hero'|'mid'|'lite',
 * engines: true, bayCutout: false, legs }.
 */
export function buildShipV3Geometry(opts = {}) {
  const k = shipPieces(opts), p = k.body;
  for (const f of k.fwd) p.tris(f.tris);
  for (const f of k.aft) p.tris(f.tris);
  return mergeGeometries([stretchGeometry(p.geometry(), k.o.stretch), k.hull], false);
}

// ---- the booster --------------------------------------------------------
const SKIRT_TOP = 2.5, FIN_Y = STARSHIP_V3.GRID_FIN_Y, TRUSS_Y = STARSHIP_V3.TRUSS_Y, DOME_LINE = 37.5;
const FIN = { root: 0.6, len: 4.8, half: 1.95, chamfer: 0.95, depth: 0.7 };
const FIN_PIVOT_R = R + 0.3;

function boosterHull(p, o) {
  const { lod, frost } = o, hero = lod === 'hero', lite = lod === 'lite';
  const cols = lite ? evenCols(12) : hero ? evenCols(40) : evenCols(20);
  const ys = [SKIRT_TOP, 5.0, DOME_LINE - 0.3, DOME_LINE + 0.3, TRUSS_Y];
  const step = hero ? 1.83 : lod === 'mid' ? 3.66 : 0;
  if (step) for (let y = SKIRT_TOP + step; y < TRUSS_Y - 0.4; y += step) if (ys.every((b) => Math.abs(b - y) > 0.5)) ys.push(y);
  ys.sort((a, b) => a - b);
  const rings = ys.map((y) => ({ y, r: R, nr: 1, ny: 0 }));
  const tones = {
    aft: col(COLORS.steelDim), dome: col('#9aa1a8'),
    lox: frost ? [col(COLORS.frost), col(COLORS.frostB)] : [col(COLORS.steel), col(COLORS.steelB)],
    ch4: frost ? [col(COLORS.frostCh4), col(COLORS.frostCh4B)] : [col(COLORS.steel), col(COLORS.steelB)],
  };
  if (lite) { tones.lox = [col(COLORS.liteSteel), col(COLORS.liteSteel)]; tones.ch4 = tones.lox; }
  p.add(revolve(rings, cols, (i) => {
    const y = (rings[i].y + rings[i + 1].y) / 2;
    if (y < 5.0) return tones.aft;
    if (Math.abs(y - DOME_LINE) < 0.3) return tones.dome;
    return (y < DOME_LINE ? tones.lox : tones.ch4)[i % 2];
  }));
}

/** Aft end: shielding collar, skirt wall, engine bulkhead and 33 bells. */
function boosterAft(p, o, anchors) {
  const hero = o.lod === 'hero', lite = o.lod === 'lite', seg = hero ? 40 : lite ? 12 : 20;
  const cols = evenCols(seg);
  // Collar: a thick ring round the outer engines.
  const outerR = R + 0.16, innerR = R - 0.14;
  p.add(revolve(profileRings([[outerR, 0.7], [outerR, 2.1], [R, SKIRT_TOP + 0.05]]), cols, solidPaint(COLORS.dark)));
  p.add(annulus(0.7, innerR, outerR, false, cols, COLORS.darker));
  p.add(revolve([{ y: 0.7, r: innerR, nr: 1, ny: 0 }, { y: 2.6, r: innerR, nr: 1, ny: 0 }], cols, solidPaint(COLORS.dark), true));
  p.add(revolve(profileRings([[innerR, 2.6], [0, 2.601]]), cols, (i, a0) => col(Math.round((a0 + 180) / 9) % 2 ? COLORS.shield : '#4d5056'), true));
  if (!o.engines || lite) { p.add(new THREE.CircleGeometry(innerR, seg).rotateX(Math.PI / 2).translate(0, 0.72, 0), COLORS.darker); return; }
  const bseg = hero ? 12 : 8, exitR = STARSHIP_V3.RAPTOR.boosterExitR;
  const ring = (n, r, phase, y0, len, kind) => {
    for (let i = 0; i < n; i++) {
      const v = at(phase + i * 360 / n, r);
      bell(p, v.x, v.z, y0, exitR, 0.24, len, bseg, { inner: hero });
      anchors[kind].push({ x: v.x, y: y0, z: v.z, exitR });
    }
  };
  ring(3, 0.8, 0, 0.25, 2.4, 'center');
  ring(10, 2.3, 18, 0.25, 2.4, 'inner');
  ring(20, 3.76, 0, 0.0, 2.7, 'outer');
}

function chine(t, az, y0, y1) {
  const out = at(az, 1).setY(0), side = new THREE.Vector3(Math.cos(az * D2R), 0, -Math.sin(az * D2R));
  const sec = (y, k) => {
    const base = out.clone().multiplyScalar(R - 0.05).setY(y);
    const tip = out.clone().multiplyScalar(R - 0.05 + 0.78 * k).setY(y);
    return [base.clone().addScaledVector(side, -0.8), tip.clone().addScaledVector(side, -0.28 * k - 0.001), tip.clone().addScaledVector(side, 0.28 * k + 0.001), base.clone().addScaledVector(side, 0.8)];
  };
  const secs = [sec(y0, 0.02), sec(y0 + 2.4, 1), sec(y1 - 2.4, 1), sec(y1, 0.02)];
  for (let i = 0; i < secs.length - 1; i++) {
    const a = secs[i], b = secs[i + 1], ym = (a[0].y + b[0].y) / 2, away = out.clone().multiplyScalar(R - 0.3).setY(ym);
    for (let k = 0; k < 3; k++) { t.tri(a[k], a[k + 1], b[k + 1], COLORS.steelDim, away); t.tri(a[k], b[k + 1], b[k], COLORS.steelDim, away); }
  }
}

function hotStage(p, o) {
  const hero = o.lod === 'hero', lite = o.lod === 'lite', seg = hero ? 40 : lite ? 12 : 20, cols = evenCols(seg);
  const top = BOOSTER_H, ringH = 0.36;
  // Exposed forward dome of the methane tank, under the open truss.
  const dome = [];
  for (let i = 0; i <= (lite ? 2 : 5); i++) { const t = i / (lite ? 2 : 5) * Math.PI / 2; dome.push([Math.max((R - 0.15) * Math.cos(t), 0), TRUSS_Y + 1.75 * Math.sin(t)]); }
  dome[dome.length - 1][0] = 0;
  p.add(revolve(profileRings(dome), cols, (i) => col(i % 2 ? '#62676e' : '#6a6f76')));
  // Lower ring and the top adapter ring the ship sits on.
  for (const [y0, h, c] of [[TRUSS_Y, 0.42, COLORS.steelDim], [top - ringH, ringH, COLORS.steel]]) {
    p.add(revolve([{ y: y0, r: R, nr: 1, ny: 0 }, { y: y0 + h, r: R, nr: 1, ny: 0 }], cols, solidPaint(c)));
    p.add(revolve([{ y: y0, r: R - 0.3, nr: 1, ny: 0 }, { y: y0 + h, r: R - 0.3, nr: 1, ny: 0 }], cols, solidPaint(COLORS.dark), true));
    p.add(annulus(y0 + h, R - 0.3, R, true, cols, c));
    p.add(annulus(y0, R - 0.3, R, false, cols, COLORS.dark));
  }
  if (lite) return;
  // Twenty inverted Vs of tube between the rings: open, so the ship's engines
  // can light while still attached.
  const r = R - 0.16, yLo = TRUSS_Y + 0.42, yHi = top - ringH, tr = hero ? 0.17 : 0.2, tseg = hero ? 6 : 4;
  for (let k = 0; k < 20; k++) {
    const a = k * 18, foot = at(a, r, yLo), apex = at(a + 9, r, yHi), next = at(a + 18, r, yLo);
    p.tube(foot, apex, tr, COLORS.steel, tseg).tube(apex, next, tr, COLORS.steel, tseg);
    if (hero) p.radialBox(a, R - 0.3, 0.3, 0.3, 0.42, yLo - 0.02, COLORS.dark);
  }
}

/** Grid fin in its own frame: x outward from the pivot, z across, y along the booster. */
function gridFin(lod) {
  const p = new Parts(), t = new Tris(), lite = lod === 'lite', hero = lod === 'hero';
  const { root, len, half, chamfer, depth } = FIN, y0 = -depth / 2;
  const outline = [[root, -half], [len - chamfer, -half], [len, -half + chamfer], [len, half - chamfer], [len - chamfer, half], [root, half]];
  p.tube(new THREE.Vector3(-0.2, 0, 0), new THREE.Vector3(root + 0.1, 0, 0), 0.26, COLORS.dark, 8);
  if (lite) {
    const pts = (y) => outline.map(([x, z]) => new THREE.Vector3(x, y, z));
    slab(t, pts(y0), pts(-y0), COLORS.dark, COLORS.dark, COLORS.dark);
    return p.tris(t);
  }
  const frame = hero ? 0.18 : 0.22, slatT = hero ? 0.09 : 0.13, step = hero ? 0.56 : 0.85;
  for (let i = 0; i < outline.length; i++) {
    const [ax, az] = outline[i], [bx, bz] = outline[(i + 1) % outline.length];
    p.beam(new THREE.Vector3(ax, 0, az), new THREE.Vector3(bx, 0, bz), depth, COLORS.darker, frame);
    p.box(frame * 1.2, depth, frame * 1.2, ax, y0, az, COLORS.darker);
  }
  // Waffle: two sets of thin plates at +-45 degrees, clipped to the outline.
  const poly = outline.map(([x, z]) => new THREE.Vector2(x, z));
  const clip = (c, d) => {
    let t0 = -1e9, t1 = 1e9;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const e = new THREE.Vector2().subVectors(b, a), n = new THREE.Vector2(e.y, -e.x);   // outward for this winding? fixed below
      const centre = new THREE.Vector2(len / 2, 0); if (n.dot(new THREE.Vector2().subVectors(a, centre)) < 0) n.negate();
      const num = n.dot(new THREE.Vector2().subVectors(a, c)), den = n.dot(d);
      if (Math.abs(den) < 1e-9) { if (num < 0) return null; continue; }
      const tt = num / den;
      if (den > 0) t1 = Math.min(t1, tt); else t0 = Math.max(t0, tt);
    }
    return t1 - t0 > 0.2 ? [t0 + frame * 0.6, t1 - frame * 0.6] : null;
  };
  for (const sgn of [1, -1]) {
    const d = new THREE.Vector2(Math.SQRT1_2, sgn * Math.SQRT1_2), n = new THREE.Vector2(-d.y, d.x);
    for (let k = -14; k <= 14; k++) {
      const c = new THREE.Vector2(len / 2 + root / 2, 0).addScaledVector(n, k * step);
      const span = clip(c, d);
      if (!span) continue;
      const a = c.clone().addScaledVector(d, span[0]), b = c.clone().addScaledVector(d, span[1]);
      p.beam(new THREE.Vector3(a.x, 0, a.y), new THREE.Vector3(b.x, 0, b.y), depth * 0.96, '#6a6e75', slatT);
    }
  }
  return p.tris(t);
}

function boosterPieces(opts = {}) {
  const lod = ['hero', 'mid', 'lite'].includes(opts.lod) ? opts.lod : 'hero';
  const o = { lod, engines: opts.engines ?? true, frost: !!opts.frost };
  const body = new Parts(), anchors = { center: [], inner: [], outer: [] }, lite = lod === 'lite';
  boosterHull(body, o);
  boosterAft(body, o, anchors);
  hotStage(body, o);
  const t = new Tris();
  // Chines: a tall pair close together on the tower side, a shorter pair wide apart on the rudder side.
  for (const [a, top] of [[160, 37.2], [200, 37.2], [59, 29.0], [301, 29.0]]) chine(t, a, 5.4, top);
  body.tris(t);
  const fins = [];
  for (const [name, az] of [['rudder', 0], ['port', 270], ['stbd', 90]]) {
    // Fin-root housing set into the methane tank, with the actuator hub.
    body.radialBox(az, R - 0.25, 0.95, 2.6, 1.9, FIN_Y - 1.3, COLORS.dark);
    if (!lite) body.tube(at(az, R + 0.65, FIN_Y), at(az, FIN_PIVOT_R + 0.02, FIN_Y), 0.5, COLORS.darker, 10);
    if (az !== 0) {
      // Catch pads under the housing ride on the chopstick rails.
      body.radialBox(az, R - 0.1, 0.85, FIN_Y - 1.3 - STARSHIP_V3.BOOSTER_CATCH_Y, 1.5, STARSHIP_V3.BOOSTER_CATCH_Y, COLORS.pad);
    }
    fins.push({ name, az, parts: gridFin(lod), pivot: at(az, FIN_PIVOT_R, FIN_Y) });
  }
  return { o, body, fins, anchors };
}

/** Super Heavy as one merged geometry. opts: { lod, engines: true, frost: false }. */
export function buildBoosterV3Geometry(opts = {}) {
  const k = boosterPieces(opts), p = k.body;
  for (const f of k.fins) p.merge(f.parts, finMatrix(f));
  return p.geometry();
}
const finMatrix = (f) => new THREE.Matrix4().makeRotationY(facing(f.az)).setPosition(f.pivot);

// ---- rigs ---------------------------------------------------------------
function rigMaterial(opts) {
  if (opts.material) return { material: opts.material, owned: false };
  const material = toon('#ffffff', { vertexColors: true, ...(opts.gradientMap !== undefined ? { gradientMap: opts.gradientMap } : {}) });
  if (opts.flood) material.userData.starbaseFlood = opts.flood;
  return { material, owned: true };
}
function meshOf(geo, material, name) {
  const m = new THREE.Mesh(geo, material);
  m.name = name; m.raycast = () => {};
  return m;
}
function disposer(group, material, owned) {
  return () => {
    group.traverse((o) => { if (o.isMesh) o.geometry.dispose(); });
    if (owned) material.dispose();
    group.removeFromParent();
  };
}
function anchor(name, a, kind) {
  const o = new THREE.Object3D();
  o.name = name; o.position.set(a.x, a.y, a.z);
  o.userData = { exitR: a.exitR, kind };
  return o;
}
const smooth01 = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// Landing leg geometry, in the leg's frame (+X out from the hull at its azimuth).
const LEG = { pivotR: 4.72, pivotY: 6.0, stow: 4.9, swing: 24 * D2R };
LEG.reach = (LEG.pivotY + LEG_CLEARANCE - 0.325) / Math.cos(LEG.swing);
LEG.extend = LEG.reach - LEG.stow;

function createLeg(az, lod, material) {
  const seg = lod === 'hero' ? 10 : 6;
  const root = new THREE.Group(); root.name = `leg ${az}`; root.rotation.y = facing(az);
  const pivot = new THREE.Group(); pivot.position.set(LEG.pivotR, LEG.pivotY, 0); root.add(pivot);
  const outer = new Parts();
  outer.cyl(0.3, 0.3, 5.3, 0, -5.3, 0, COLORS.steelDim, seg);
  outer.box(0.8, 0.9, 0.9, 0, -0.55, 0, COLORS.dark);
  outer.cyl(0.36, 0.36, 0.35, 0, -5.45, 0, COLORS.dark, seg);
  pivot.add(meshOf(outer.geometry(), material, 'leg strut'));
  const slider = new THREE.Group(); slider.position.y = -LEG.stow; pivot.add(slider);
  const inner = new Parts();
  inner.cyl(0.21, 0.21, 3.7, 0, 0, 0, '#c9ced4', seg);
  inner.box(0.5, 0.5, 0.6, 0, -0.25, 0, COLORS.dark);
  slider.add(meshOf(inner.geometry(), material, 'leg piston'));
  const foot = new THREE.Group(); slider.add(foot);
  const pad = new Parts();
  pad.cyl(0.86, 0.9, 0.25, 0, -0.325, 0, COLORS.pad, 8);
  pad.cyl(0.5, 0.86, 0.12, 0, -0.075, 0, COLORS.dark, 8);
  foot.add(meshOf(pad.geometry(), material, 'leg foot'));
  // Side strut between the skirt and the main strut.
  const brace = meshOf(new Parts().cyl(0.13, 0.13, 1, 0, 0, 0, COLORS.dark, 6).geometry(), material, 'leg brace');
  root.add(brace);
  const base = new THREE.Vector3(4.62, 0.9, 0), hit = new THREE.Vector3(), dir = new THREE.Vector3();
  function set(t) {
    const swing = LEG.swing * smooth01(0.15, 1, t), ext = LEG.extend * smooth01(0.25, 1, t), unfold = smooth01(0, 0.35, t);
    pivot.rotation.z = swing;
    slider.position.y = -(LEG.stow + ext);
    foot.rotation.z = -swing + (1 - unfold) * Math.PI / 2;
    hit.set(Math.sin(swing) * 2.4, -Math.cos(swing) * 2.4, 0).add(pivot.position);
    dir.subVectors(hit, base);
    brace.position.copy(base);
    brace.quaternion.setFromUnitVectors(UP, dir.clone().normalize());
    brace.scale.set(1, dir.length(), 1);
  }
  return { root, set };
}

/**
 * Articulated ship. opts: { variant, lod, legs, bayCutout, flood, material }.
 * setFlaps(fwdRad, aftRad): 0 is the neutral pose (as built, flaps square to
 * the airflow); positive swings each flap's trailing side towards the lee
 * (-Z), folding it against the hull; negative swings it to windward.
 * setLegs(t01): 0 stowed in the skirt housings, 1 deployed with the footpads
 * LEG_CLEARANCE below y = 0.
 */
export function createShipV3Rig(opts = {}) {
  const k = shipPieces(opts), { o } = k, { material, owned } = rigMaterial(opts);
  const group = new THREE.Group(); group.name = `starship v3 ${o.variant}`;
  group.add(meshOf(mergeGeometries([stretchGeometry(k.body.geometry(), o.stretch), k.hull], false), material, 'ship body'));
  const fwdFlaps = [], aftFlaps = [], st = o.stretch;
  for (const f of k.fwd) {
    const pivot = new THREE.Group(); pivot.name = f.side < 0 ? 'forward flap port' : 'forward flap stbd';
    const A = f.A.clone(); A.y = stretchY(A.y, st);
    const geo = stretchGeometry(f.tris.geometry(), st).translate(-A.x, -A.y, -A.z);
    pivot.position.copy(A); pivot.add(meshOf(geo, material, 'flap'));
    pivot.userData.axis = new THREE.Vector3().subVectors(f.B, f.A).normalize();
    pivot.userData.side = f.side;
    group.add(pivot); fwdFlaps.push(pivot);
  }
  for (const f of k.aft) {
    const pivot = new THREE.Group(); pivot.name = f.side < 0 ? 'aft flap port' : 'aft flap stbd';
    pivot.position.copy(f.pivot);
    pivot.add(meshOf(f.tris.geometry().translate(-f.pivot.x, -f.pivot.y, -f.pivot.z), material, 'flap'));
    pivot.userData.axis = UP.clone(); pivot.userData.side = f.side;
    group.add(pivot); aftFlaps.push(pivot);
  }
  const legs = [];
  if (o.legs && o.lod !== 'lite') for (const az of LEG_AZ) { const leg = createLeg(az, o.lod, material); group.add(leg.root); legs.push(leg); }
  const raptors = { sl: k.anchors.sl.map((a, i) => anchor(`raptor sl ${i}`, a, 'sl')), vac: k.anchors.vac.map((a, i) => anchor(`raptor vac ${i}`, a, 'vac')) };
  for (const a of [...raptors.sl, ...raptors.vac]) group.add(a);
  const dockPort = new THREE.Object3D(); dockPort.name = 'dock port';
  dockPort.position.set(0, STARSHIP_V3.DOCK_PORT.y, STARSHIP_V3.DOCK_PORT.z); dockPort.rotation.y = Math.PI;   // its +Z points out to the lee
  const bayOrigin = new THREE.Object3D(); bayOrigin.name = 'bay origin';
  bayOrigin.position.set(0, BAY.y0, 0);
  const catchPins = [-1, 1].map((s) => { const a = new THREE.Object3D(); a.name = 'catch pin'; a.position.set(s * STARSHIP_V3.CATCH_PINS.x, stretchY(STARSHIP_V3.CATCH_PINS.y, st), 0); return a; });
  group.add(dockPort, bayOrigin, ...catchPins);

  const rig = {
    group, variant: o.variant, lod: o.lod, height: SHIP_H + st,
    joints: { fwdFlaps, aftFlaps, legs: legs.map((l) => l.root), raptors, dockPort, bayOrigin, catchPins },
    setFlaps(fwdRad = 0, aftRad = 0) {
      for (const f of fwdFlaps) f.quaternion.setFromAxisAngle(f.userData.axis, f.userData.side * fwdRad);
      for (const f of aftFlaps) f.quaternion.setFromAxisAngle(f.userData.axis, f.userData.side * aftRad);
    },
    setLegs(t = 0) { for (const l of legs) l.set(Math.min(1, Math.max(0, t))); },
    dispose: disposer(group, material, owned),
  };
  rig.setLegs(0);
  return rig;
}

/**
 * Articulated Super Heavy. opts: { lod, flood, material, frost }.
 * setGridFins(pitchRad, yawRad): the two catch fins (+-X) turn together about
 * the X axis by pitchRad; the rudder fin (+Z) turns about Z by yawRad.
 */
export function createBoosterV3Rig(opts = {}) {
  const k = boosterPieces(opts), { material, owned } = rigMaterial(opts);
  const group = new THREE.Group(); group.name = 'super heavy v3';
  group.add(meshOf(k.body.geometry(), material, 'booster body'));
  const fins = k.fins.map((f) => {
    const mount = new THREE.Group(); mount.name = `grid fin ${f.name}`;
    mount.position.copy(f.pivot); mount.rotation.y = facing(f.az);
    const turn = new THREE.Group(); mount.add(turn);
    turn.add(meshOf(f.parts.geometry(), material, 'grid fin'));
    group.add(mount);
    return { mount, turn, az: f.az };
  });
  const raptors = {};
  for (const kind of ['center', 'inner', 'outer']) raptors[kind] = k.anchors[kind].map((a, i) => { const o = anchor(`raptor ${kind} ${i}`, a, kind); group.add(o); return o; });
  const hotStage = new THREE.Object3D(); hotStage.name = 'hot stage ring'; hotStage.position.y = BOOSTER_H; group.add(hotStage);
  const rig = {
    group, lod: k.o.lod, height: BOOSTER_H,
    joints: { gridFins: fins.map((f) => f.mount), raptors, hotStage },
    setGridFins(pitch = 0, yaw = 0) {
      // Fin frames have local +X pointing outwards, so the port fin turns the other way to match.
      for (const f of fins) f.turn.rotation.x = f.az === 0 ? yaw : f.az === 90 ? pitch : -pitch;
    },
    dispose: disposer(group, material, owned),
  };
  return rig;
}

/**
 * Booster with the ship on top: `ship.group` sits at y = BOOSTER_H inside
 * `group` and can be moved on its own for hot staging. opts: { variant, lod,
 * legs, flood, material, frost }.
 */
export function createStackV3Rig(opts = {}) {
  const shared = opts.material ? null : rigMaterial(opts);
  const sub = { ...opts, material: opts.material ?? shared.material };
  const booster = createBoosterV3Rig(sub), ship = createShipV3Rig({ ...sub, legs: opts.legs ?? false, bayCutout: false });
  const group = new THREE.Group(); group.name = 'starship v3 stack';
  ship.group.position.y = BOOSTER_H;
  group.add(booster.group, ship.group);
  return {
    group, booster, ship,
    setFlaps: ship.setFlaps, setLegs: ship.setLegs, setGridFins: booster.setGridFins,
    dispose() { booster.dispose(); ship.dispose(); if (shared?.owned) shared.material.dispose(); group.removeFromParent(); },
  };
}
