// The player's Starship load, standing in the hall beside the build stand:
// a dispenser of six 8 m pallets on a back mast (pallet mode), or one
// full-bay load on its floor (bay mode). Every packed copy is drawn where the
// server's packer put it (docs/API.md, placements).
//
// What the rack says without words:
//   the deck LOAD will fill has a pale rim (the chosen pallet slides out);
//   a pallet the packer could not finish has an accent rim, and the pieces
//   it could not place stand beside it as accent outlines;
//   the pallet that just took a copy blinks.
//
// Cost: each design on board is merged into one geometry (fewer segments
// than on the stand) and drawn with one InstancedMesh for all its copies.
// When the whole load would pass CARGO_TRIS, the heaviest designs are drawn
// as their stowed convex hull instead. Cargo casts no shadow itself: a box
// per copy does, and the decks do, so upper cargo never throws shadows
// through the decks onto the floor.
//
// Cargo whose design can no longer be read (its author withdrew it, or it was
// hidden) is still packed by the server, which gives its stowed size and its
// name. It is drawn as a plain framed crate of that size with the name over
// it, and is picked and removed like any other piece.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ConvexGeometry } from 'three/addons/geometries/ConvexGeometry.js';
import { STARSHIP, PALLET } from '@shared/constants.js';
import { toon, glow, PALETTE } from '../../gfx/toon.js';
import { STARSHIP_V3 } from '../../gfx/starshipV3.js';
import { CAST_LAYER } from '../../gfx/light.js';
import { buildDesignObject, disposeDesignObject } from '../../design/buildMesh.js';
import { TILT, UP_AXIS, stateBox } from './model.js';
import { getHallCrane, STAND_H } from './hall.js';

// behind the stand and to the right of the opening view, where the screen is
// free of the list of names; the dispenser faces the stand
export const SHIP_AT = new THREE.Vector3(2.5, 0, -16);
const TO_STAND = new THREE.Vector3(-SHIP_AT.x, 0, -SHIP_AT.z).normalize();
const PLINTH = 0.32;
const R = PALLET.diameter_m / 2;
const SLIDE = 4.6;                         // how far the selected pallet comes out, toward the stand
const OUTER_R = STARSHIP_V3.R;             // 4.5 m Starship V3 outer hull radius
const INNER_R = STARSHIP_V3.BAY.innerR;    // 4.15 m inner bulkhead frame clearance radius
const SKIN_R = 4.24;                       // recessed inner panel skin behind ring frames & stringers
const CUT_HALF = 1.32;                     // ±75.6° leeward (+X) cutaway opening: 4.15 * sin(1.32) = 4.02 m > 4.0 m pallet radius
const MAST_X = -4.14;                      // dispenser rail mast integrated into the rear bulkhead wall
const OGIVE_H = 14.1;                      // Starship V3 tangent ogive length (matches starshipV3.js)
const OGIVE_RHO = (OUTER_R * OUTER_R + OGIVE_H * OGIVE_H) / (2 * OUTER_R);
const OGIVE_COLLAR_H = 3.24;               // partial cutaway ogive nose transition above bay roof (y ≈ 17.56 -> 20.80 m)
export const CARGO_TRIS = 120000;          // every copy on the rack together
const DETAIL = 0.35;                       // segment scale for cargo meshes of dense designs
const RIM = {
  idle: new THREE.Color('#41444c'), target: new THREE.Color('#8f8c86'), on: new THREE.Color(PALETTE.paper),
  bad: new THREE.Color(PALETTE.accent),
};
const FAIRING_COLORS = {
  steel: '#cdd1d6',
  steelB: '#c6cbd1',
  steelDim: '#a9afb6',
  seam: '#8e949d',
  tile: '#2a2c31',
  tileB: '#2e3035',
  inner: '#555a63',
  innerB: '#5d626c',
  rib: '#737983',
  stringer: '#686e78',
  cradle: '#454a54',
  cradleDark: '#383c45',
  clamp: '#7c828b',
  lightHousing: '#353840',
  workLight: '#fff0d2',
};
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const CRATE = { body: new THREE.Color('#474a52'), frame: new THREE.Color('#8f8c86') };
const LABEL_PX = 11;                       // a crate's name is the interface's size on the screen, near or far
const LABEL_GAP = 0.12;                    // metres it stands clear of the crate
const size2 = new THREE.Vector2();

const _colCache = new Map();
const _col = (hex) => _colCache.get(hex) ?? _colCache.set(hex, new THREE.Color(hex)).get(hex);

/** Starship V3 outer hull radius at height h above the bay roof (tangent ogive). */
function ogiveOuterR(h) {
  const clamped = Math.max(0, Math.min(OGIVE_H, h));
  return Math.sqrt(OGIVE_RHO * OGIVE_RHO - clamped * clamped) - (OGIVE_RHO - OUTER_R);
}

/**
 * Builds the Starship V3 cutaway payload bay fairing (outer stainless steel
 * rings, windward dark heat-shield tiles, ribbed inner bulkhead, watertight
 * jamb & rim caps, grounded floor cradle with mounting pads, partial cutaway
 * ogive collar) and warm self-lit bay work lights.
 */
function buildCutawayFairing() {
  const FC = FAIRING_COLORS;
  const bayY0 = PLINTH;
  const bayY1 = PLINTH + STARSHIP.bay_height_m;  // 17.56 m
  const collarY1 = bayY1 + 0.34;                 // 17.90 m structural header collar
  const topY = bayY1 + OGIVE_COLLAR_H;           // 20.80 m partial ogive top rim

  const pos = [], nor = [], col = [];
  const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), tmpN = new THREE.Vector3();
  const pushTri = (p, q, r, n, c) => {
    pos.push(p.x, p.y, p.z, q.x, q.y, q.z, r.x, r.y, r.z);
    nor.push(n.x, n.y, n.z, n.x, n.y, n.z, n.x, n.y, n.z);
    col.push(c.r, c.g, c.b, c.r, c.g, c.b, c.r, c.g, c.b);
  };
  const pushQuad = (p, q, r, s, hex, desiredNormal) => {
    const c = _col(hex);
    tmpN.copy(desiredNormal).normalize();
    tmpA.subVectors(q, p).cross(tmpB.subVectors(r, p));
    if (tmpA.dot(tmpN) < 0) {
      pushTri(p, s, r, tmpN, c);
      pushTri(p, r, q, tmpN, c);
    } else {
      pushTri(p, q, r, tmpN, c);
      pushTri(p, r, s, tmpN, c);
    }
  };
  const pt = (theta, r, y) => new THREE.Vector3(Math.cos(theta) * r, y, Math.sin(theta) * r);

  // Smooth revolved open-arc strip helper (theta0 -> theta1 in radians, 0 = +X leeward)
  const addArcShell = (rings, thetas, paintFn, inside = false) => {
    const f = inside ? -1 : 1;
    const put = (g, th, c) => {
      const ct = Math.cos(th), st = Math.sin(th);
      pos.push(ct * g.r, g.y, st * g.r);
      nor.push(f * ct * g.nr, f * g.ny, f * st * g.nr);
      col.push(c.r, c.g, c.b);
    };
    const emit = (a, b, c) => {
      if (inside) { put(...a); put(...c); put(...b); }
      else { put(...a); put(...b); put(...c); }
    };
    for (let i = 0; i < rings.length - 1; i++) {
      const a = rings[i], b = rings[i + 1];
      for (let j = 0; j < thetas.length - 1; j++) {
        const t0 = thetas[j], t1 = thetas[j + 1];
        const hex = paintFn(i, t0, t1, a, b);
        if (!hex) continue;
        const c = _col(hex);
        // Outward winding: (a0, b0, b1) and (a0, b1, a1)
        emit([a, t0, c], [b, t0, c], [b, t1, c]);
        emit([a, t0, c], [b, t1, c], [a, t1, c]);
      }
    }
  };

  // Azimuth grid along solid arc [CUT_HALF, 2π - CUT_HALF], including exact windward tile boundaries
  const D2R = Math.PI / 180;
  const TILE_HALF_DEG = 62;
  const TILE_JAG_DEG = 2.5;
  const rawThetas = [];
  const steps = 40;
  for (let i = 0; i <= steps; i++) rawThetas.push(CUT_HALF + (i / steps) * (Math.PI * 2 - CUT_HALF * 2));
  for (const deg of [180 - TILE_HALF_DEG - TILE_JAG_DEG, 180 - TILE_HALF_DEG, 180 + TILE_HALF_DEG, 180 + TILE_HALF_DEG + TILE_JAG_DEG]) {
    const th = deg * D2R;
    if (th > CUT_HALF + 0.01 && th < Math.PI * 2 - CUT_HALF - 0.01) rawThetas.push(th);
  }
  rawThetas.sort((a, b) => a - b);
  const thetas = rawThetas.filter((a, i) => i === 0 || a - rawThetas[i - 1] > 0.004);

  // 1. Outer hull rings (1.83 m V3 stainless steel rings + header collar + partial ogive transition)
  const outerRings = [];
  const bayYs = [bayY0];
  for (let y = bayY0 + 1.83; y < bayY1 - 0.4; y += 1.83) bayYs.push(y);
  bayYs.push(bayY1);
  for (const y of bayYs) outerRings.push({ y, r: OUTER_R, nr: 1, ny: 0, kind: 'bay' });
  // Partial cutaway tangent ogive nose transition above bay roof
  const ogiveSteps = 7;
  for (let k = 1; k <= ogiveSteps; k++) {
    const h = (k / ogiveSteps) * (topY - bayY1);
    const r = ogiveOuterR(h);
    const nr = Math.sqrt(OGIVE_RHO * OGIVE_RHO - h * h) / OGIVE_RHO;
    const ny = h / OGIVE_RHO;
    outerRings.push({ y: bayY1 + h, r, nr, ny, kind: 'ogive' });
  }
  addArcShell(outerRings, thetas, (i, t0, t1, a, b) => {
    if (Math.abs(a.y - b.y) < 1e-4) return null;
    const mid = (t0 + t1) * 0.5;
    const windDeg = Math.abs(mid - Math.PI) / D2R;
    const odd = i % 2 === 1;
    const tileLim = TILE_HALF_DEG + (odd ? TILE_JAG_DEG : 0);
    if (windDeg < tileLim) return odd ? FC.tileB : FC.tile;
    return odd ? FC.steelB : FC.steel;
  }, false);

  // 2. Recessed inner bulkhead skin (r = SKIN_R = 4.24 m in bay, tapering inside ogive)
  const innerRings = [];
  for (const y of bayYs) innerRings.push({ y, r: SKIN_R, nr: 1, ny: 0, kind: 'bay' });
  for (let k = 1; k <= ogiveSteps; k++) {
    const h = (k / ogiveSteps) * (topY - bayY1);
    const r = ogiveOuterR(h) - 0.26;
    const nr = Math.sqrt(OGIVE_RHO * OGIVE_RHO - h * h) / OGIVE_RHO;
    const ny = h / OGIVE_RHO;
    innerRings.push({ y: bayY1 + h, r, nr, ny, kind: 'ogive' });
  }
  addArcShell(innerRings, thetas, (i, _t0, _t1, a, b) => {
    if (Math.abs(a.y - b.y) < 1e-4) return null;
    return i % 2 === 0 ? FC.inner : FC.innerB;
  }, true);

  // Helper: solid extruded rectangular arc band between [rIn, rOut] and [y0, y1] along [aStart, aEnd]
  const addArcBand = (y0, y1, rIn, rOut, aStart, aEnd, segs, hexFace, hexCap = hexFace, closeEnds = true) => {
    const up = new THREE.Vector3(0, 1, 0), down = new THREE.Vector3(0, -1, 0);
    for (let i = 0; i < segs; i++) {
      const t0 = aStart + (i / segs) * (aEnd - aStart);
      const t1 = aStart + ((i + 1) / segs) * (aEnd - aStart);
      const tm = (t0 + t1) * 0.5;
      const nOut = new THREE.Vector3(Math.cos(tm), 0, Math.sin(tm));
      const nIn = nOut.clone().negate();
      const i00 = pt(t0, rIn, y0), i10 = pt(t1, rIn, y0), i11 = pt(t1, rIn, y1), i01 = pt(t0, rIn, y1);
      const o00 = pt(t0, rOut, y0), o10 = pt(t1, rOut, y0), o11 = pt(t1, rOut, y1), o01 = pt(t0, rOut, y1);
      pushQuad(i00, i10, i11, i01, hexFace, nIn);
      pushQuad(o00, o10, o11, o01, hexFace, nOut);
      pushQuad(i01, i11, o11, o01, hexCap, up);
      pushQuad(i00, o00, o10, i10, hexCap, down);
    }
    if (closeEnds) {
      for (const [th, sgn] of [[aStart, -1], [aEnd, 1]]) {
        const nEnd = new THREE.Vector3(-Math.sin(th) * sgn, 0, Math.cos(th) * sgn);
        pushQuad(pt(th, rIn, y0), pt(th, rOut, y0), pt(th, rOut, y1), pt(th, rIn, y1), hexCap, nEnd);
      }
    }
  };

  // 3. Circumferential structural ring frames (inner face at exact INNER_R = 4.15 m -> zero pallet clipping)
  const ringYs = [bayY0 + 0.08];
  for (let s = 1; s < PALLET.count; s++) ringYs.push(bayY0 + s * PALLET.pitch_m - 0.06);
  ringYs.push(bayY1 - 0.08);
  for (const ry of ringYs) {
    addArcBand(ry - 0.08, ry + 0.08, INNER_R, SKIN_R, CUT_HALF + 0.002, Math.PI * 2 - CUT_HALF - 0.002, 36, FC.rib, FC.seam, true);
  }
  // Upper structural header ring flange, exterior collar band & ogive internal stiffening rings
  addArcBand(bayY1, collarY1, INNER_R - 0.02, SKIN_R, CUT_HALF + 0.002, Math.PI * 2 - CUT_HALF - 0.002, 36, FC.rib, FC.seam, true);
  addArcBand(bayY1, collarY1, OUTER_R, OUTER_R + 0.06, CUT_HALF + 0.002, Math.PI * 2 - CUT_HALF - 0.002, 36, FC.steelDim, FC.seam, true);
  for (const h of [1.45, 2.75]) {
    const rOut = ogiveOuterR(h) - 0.26;
    addArcBand(bayY1 + h - 0.07, bayY1 + h + 0.07, rOut - 0.11, rOut, CUT_HALF + 0.002, Math.PI * 2 - CUT_HALF - 0.002, 32, FC.rib, FC.seam, true);
  }

  // 4. Longitudinal structural stringers (inner face at exact INNER_R = 4.15 m, clear of rear mast at theta = π)
  const arcSpan = Math.PI * 2 - CUT_HALF * 2;
  const stringerCount = 10;
  for (let k = 1; k < stringerCount; k++) {
    const th = CUT_HALF + (k / stringerCount) * arcSpan;
    if (Math.abs(th - Math.PI) < 0.22) continue; // rear mast occupies theta ≈ π
    const dTh = 0.014;
    addArcBand(bayY0 + 0.16, bayY1 - 0.16, INNER_R, SKIN_R, th - dTh, th + dTh, 1, FC.stringer, FC.rib, true);
  }

  // 5. Watertight cutaway jamb caps (closing wall thickness from inner skin -> outer hull cleanly with zero coplanar overlap)
  const jambProfile = [
    [bayY0, SKIN_R, OUTER_R],
    [bayY1, SKIN_R, OUTER_R],
  ];
  for (let k = 1; k <= ogiveSteps; k++) {
    const h = (k / ogiveSteps) * (topY - bayY1);
    const ro = ogiveOuterR(h);
    jambProfile.push([bayY1 + h, ro - 0.26, ro]);
  }
  for (const [th, sgn] of [[CUT_HALF, -1], [Math.PI * 2 - CUT_HALF, 1]]) {
    // Outward normal pointing into the open +X cutaway
    const nJamb = new THREE.Vector3(-Math.sin(th) * sgn, 0, Math.cos(th) * sgn);
    for (let i = 0; i < jambProfile.length - 1; i++) {
      const [y0, ri0, ro0] = jambProfile[i];
      const [y1, ri1, ro1] = jambProfile[i + 1];
      pushQuad(pt(th, ri0, y0), pt(th, ro0, y0), pt(th, ro1, y1), pt(th, ri1, y1), FC.seam, nJamb);
    }
    // Slim dark light-strip backing housing just inside each bay jamb
    const lhTh = th + (sgn < 0 ? 0.055 : -0.055);
    addArcBand(bayY0 + 0.4, bayY1 - 0.4, INNER_R + 0.02, SKIN_R, lhTh - 0.012, lhTh + 0.012, 1, FC.lightHousing, FC.lightHousing, true);
    // Exterior leeward raceway rib just outboard of each cutaway edge (signature V3 detail)
    const rwTh = th + (sgn < 0 ? 0.12 : -0.12);
    addArcBand(bayY0 + 0.8, bayY1 - 0.1, OUTER_R, OUTER_R + 0.14, rwTh - 0.018, rwTh + 0.018, 1, FC.steelDim, FC.seam, true);
  }

  // 6. Top ogive rim annulus cap at y = topY (watertight closure of upper cutaway wall thickness)
  const topRo = ogiveOuterR(topY - bayY1), topRi = topRo - 0.26;
  const upVec = new THREE.Vector3(0, 1, 0), downVec = new THREE.Vector3(0, -1, 0);
  for (let j = 0; j < thetas.length - 1; j++) {
    const t0 = thetas[j], t1 = thetas[j + 1];
    pushQuad(pt(t0, topRi, topY), pt(t1, topRi, topY), pt(t1, topRo, topY), pt(t0, topRo, topY), FC.steelDim, upVec);
    // Underside sill at bayY0 closing wall thickness onto plinth
    pushQuad(pt(t0, SKIN_R, bayY0), pt(t0, OUTER_R, bayY0), pt(t1, OUTER_R, bayY0), pt(t1, SKIN_R, bayY0), FC.cradleDark, downVec);
  }

  // 7. Grounded structural support cradle / skirt ring & 8 floor-mounted gusset hold-down pads (y = 0 to 1.25 m)
  // Lower fairing collar skirt gripping the outer hull above the plinth
  addArcBand(PLINTH, PLINTH + 0.82, OUTER_R - 0.02, OUTER_R + 0.15, CUT_HALF, Math.PI * 2 - CUT_HALF, 36, FC.cradle, FC.cradleDark, true);
  // Grounded anchor base ring seated squarely on the hall floor (y = 0)
  addArcBand(0.0, 0.14, OUTER_R + 0.16, OUTER_R + 0.72, CUT_HALF + 0.03, Math.PI * 2 - CUT_HALF - 0.03, 36, FC.cradleDark, FC.cradle, true);
  // Subtle aft inner bulkhead floor flange ring around the bay perimeter (clear of R = 4.0 m pallet during slide)
  addArcBand(PLINTH, PLINTH + 0.14, 4.14, SKIN_R + 0.01, CUT_HALF + 0.08, Math.PI * 2 - CUT_HALF - 0.08, 36, FC.cradle, FC.seam, true);

  // 8 radial steel mounting pads + sloped gusset braces seated flat on y = 0
  const padParts = [];
  const addBox = (w, h, d, x, y, z, rotY, hex) => {
    const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
    g.deleteAttribute('uv');
    const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(x, y, z);
    g.applyMatrix4(m);
    const c = _col(hex), n = g.attributes.position.count, arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    padParts.push(g);
  };
  const padCount = 8;
  for (let i = 0; i < padCount; i++) {
    const th = CUT_HALF + 0.12 + (i / (padCount - 1)) * (arcSpan - 0.24);
    const rotY = -th; // local +X points radially outward at angle th
    const rx = Math.cos(th), rz = Math.sin(th);
    // Heavy base footplate resting on y = 0
    addBox(0.95, 0.32, 0.62, rx * (OUTER_R + 0.34), 0.16, rz * (OUTER_R + 0.34), rotY, FC.cradleDark);
    // Hold-down clamp saddle gripping skirt ring
    addBox(0.32, 0.72, 0.44, rx * (OUTER_R + 0.24), PLINTH + 0.36, rz * (OUTER_R + 0.24), rotY, FC.clamp);
    // Sloped gusset buttress fin from footplate up to skirt collar
    const gOut = pt(th, OUTER_R + 0.68, 0.32), gTop = pt(th, OUTER_R + 0.14, PLINTH + 0.82);
    const gIn = pt(th, OUTER_R + 0.14, 0.32);
    const side = new THREE.Vector3(-Math.sin(th), 0, Math.cos(th));
    const halfT = 0.11;
    const pA = [gIn.clone().addScaledVector(side, halfT), gOut.clone().addScaledVector(side, halfT), gTop.clone().addScaledVector(side, halfT)];
    const pB = [gIn.clone().addScaledVector(side, -halfT), gOut.clone().addScaledVector(side, -halfT), gTop.clone().addScaledVector(side, -halfT)];
    pushTri(pA[0], pA[1], pA[2], side, _col(FC.cradle));
    pushTri(pB[0], pB[2], pB[1], side.clone().negate(), _col(FC.cradle));
    const slopeN = new THREE.Vector3(rx * 0.78, 0.62, rz * 0.78).normalize();
    pushQuad(pA[1], pB[1], pB[2], pA[2], FC.clamp, slopeN);
  }

  const baseGeo = new THREE.BufferGeometry();
  baseGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  baseGeo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  baseGeo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const fairingGeo = mergeGeometries([baseGeo, ...padParts], false);
  baseGeo.dispose();
  for (const g of padParts) g.dispose();
  fairingGeo.computeBoundingSphere();

  const fairingMesh = new THREE.Mesh(fairingGeo, toon('#ffffff', { vertexColors: true, steps: 3 }));
  fairingMesh.name = 'starship v3 cutaway fairing';
  fairingMesh.raycast = () => {};

  // 8. Warm self-lit bay work light strips along inner bay jambs & overhead header collar
  const lightParts = [];
  const addLightBox = (w, h, d, x, y, z, rotY) => {
    const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
    g.deleteAttribute('uv');
    g.applyMatrix4(new THREE.Matrix4().makeRotationY(rotY).setPosition(x, y, z));
    lightParts.push(g);
  };
  for (const [th, sgn] of [[CUT_HALF, -1], [Math.PI * 2 - CUT_HALF, 1]]) {
    const lTh = th + (sgn < 0 ? 0.055 : -0.055);
    const lx = Math.cos(lTh) * (INNER_R + 0.005), lz = Math.sin(lTh) * (INNER_R + 0.005);
    for (let s = 0; s < PALLET.count; s++) {
      const ly = bayY0 + (s + 0.5) * PALLET.pitch_m;
      addLightBox(0.04, 1.55, 0.075, lx, ly, lz, -lTh);
    }
  }
  // Overhead header collar work light segments curving around the inner rim
  const headerLights = 7;
  for (let i = 0; i < headerLights; i++) {
    const lTh = CUT_HALF + 0.24 + (i / (headerLights - 1)) * (arcSpan - 0.48);
    addLightBox(0.08, 0.05, 0.95, Math.cos(lTh) * (INNER_R + 0.02), bayY1 - 0.03, Math.sin(lTh) * (INNER_R + 0.02), -lTh);
  }
  const lightsGeo = mergeGeometries(lightParts, false);
  for (const g of lightParts) g.dispose();
  lightsGeo.computeBoundingSphere();
  const lightsMesh = new THREE.Mesh(lightsGeo, glow(FC.workLight));
  lightsMesh.name = 'starship bay work lights';
  lightsMesh.raycast = () => {};

  return { fairingMesh, lightsMesh };
}

/** One merged geometry for a design as it ships, colours in its vertices, centred on its stowed box. */
function shippingGeometry(rec) {
  // a design of few parts keeps its full roundness; dense ones drop segments
  const detail = (rec.stats?.parts_count ?? rec.design.parts?.length ?? rec.design.links?.length ?? 0) <= 40 ? 1 : DETAIL;
  const built = buildDesignObject(rec.design, { state: 'stowed', edges: false, detail });
  built.group.updateMatrixWorld(true);
  const box = stateBox(rec.stats, 'stowed');
  const c = box ? box.centre : built.box.getCenter(new THREE.Vector3());
  const shift = new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z);
  const list = [];
  built.group.traverse((o) => {
    if (!o.isMesh || !o.visible || !o.geometry?.attributes?.position) return;
    const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    const own = g.attributes.color;
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k);
    if (!g.attributes.normal) g.computeVertexNormals();
    g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(shift, o.matrixWorld));
    const col = o.material?.color || new THREE.Color('#888888');
    const n = g.attributes.position.count, arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = col.r * (own ? own.getX(i) : 1); arr[i * 3 + 1] = col.g * (own ? own.getY(i) : 1); arr[i * 3 + 2] = col.b * (own ? own.getZ(i) : 1);
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    list.push(g);
  });
  disposeDesignObject(built.group);
  const merged = list.length ? mergeGeometries(list, false) : null;
  list.forEach((g) => g.dispose());
  merged?.computeBoundingSphere();
  return { geometry: merged, tris: merged ? merged.attributes.position.count / 3 : 0, size: box ? box.size : built.box.getSize(new THREE.Vector3()) };
}

/** The stowed convex hull of a merged cargo geometry, keeping each corner's colour. */
function hullGeometry(geometry) {
  const pos = geometry.attributes.position, col = geometry.attributes.color;
  const colour = new Map(), pts = [];
  const key = (x, y, z) => `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
  // a stride keeps the hull small (a few hundred triangles); the outline barely changes
  const stride = Math.max(1, Math.floor(pos.count / 240));
  for (let i = 0; i < pos.count; i += stride) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const k = key(x, y, z);
    if (colour.has(k)) continue;
    colour.set(k, [col.getX(i), col.getY(i), col.getZ(i)]);
    pts.push(new THREE.Vector3(x, y, z));
  }
  if (pts.length < 4) return null;
  let hull;
  try { hull = new ConvexGeometry(pts); } catch { return null; }
  const hp = hull.attributes.position, arr = new Float32Array(hp.count * 3);
  for (let i = 0; i < hp.count; i++) arr.set(colour.get(key(hp.getX(i), hp.getY(i), hp.getZ(i))) || [0.6, 0.6, 0.6], i * 3);
  hull.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  hull.deleteAttribute('uv');
  hull.computeBoundingSphere();
  return hull;
}

/** The stowed box, coloured with the design's average vertex colour. */
function boxGeometry(g) {
  const b = new THREE.BoxGeometry(g.size.x, g.size.y, g.size.z).toNonIndexed();
  const col = g.geometry.attributes.color, c = [0, 0, 0];
  for (let i = 0; i < col.count; i++) { c[0] += col.getX(i); c[1] += col.getY(i); c[2] += col.getZ(i); }
  const n = b.attributes.position.count, arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) arr.set(c.map((x) => x / Math.max(1, col.count)), i * 3);
  b.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  b.deleteAttribute('uv');
  return b;
}

/** A crate of a stowed size [x, y, z]: a dim box with a paler bar along each edge, one geometry. */
function crateGeometry(size) {
  const [sx, sy, sz] = size, least = Math.min(sx, sy, sz);
  const t = Math.min(least, Math.max(0.03, Math.min(0.1, least * 0.07)));
  const list = [];
  const add = (w, h, d, x, y, z, colour) => {
    const g = new THREE.BoxGeometry(Math.max(1e-3, w), Math.max(1e-3, h), Math.max(1e-3, d)).toNonIndexed();
    g.translate(x, y, z); g.deleteAttribute('uv');
    const n = g.attributes.position.count, arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) arr.set([colour.r, colour.g, colour.b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    list.push(g);
  };
  // (the body sits a little inside the bars, so they stand proud of it)
  add(sx - t * 0.5, sy - t * 0.5, sz - t * 0.5, 0, 0, 0, CRATE.body);
  for (const a of [-1, 1]) for (const b of [-1, 1]) {
    add(sx, t, t, 0, a * (sy - t) / 2, b * (sz - t) / 2, CRATE.frame);
    add(t, sy, t, a * (sx - t) / 2, 0, b * (sz - t) / 2, CRATE.frame);
    add(t, t, sz, a * (sx - t) / 2, b * (sy - t) / 2, 0, CRATE.frame);
  }
  const merged = mergeGeometries(list, false);
  list.forEach((g) => g.dispose());
  merged.computeBoundingSphere();
  return merged;
}

/** A name as a line of the interface's own type, to stand over a crate. */
function nameSprite(name) {
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  const text = String(name).toUpperCase().slice(0, 48), px = 40, font = `500 ${px}px "IBM Plex Mono", ui-monospace, Menlo, monospace`;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false, sizeAttenuation: false }));
  sprite.center.set(0.5, 0);
  let wide = 1;
  // (not attenuated, a sprite's scale is its size at one metre: this many pixels of this lens)
  sprite.onBeforeRender = (renderer, _scene, camera) => {
    if (!camera.isPerspectiveCamera) return;
    const h = LABEL_PX * 1.5 / Math.max(1, renderer.getSize(size2).y) * 2 * Math.tan(camera.fov * Math.PI / 360);
    if (Math.abs(sprite.scale.y - h) > h * 1e-3) sprite.scale.set(h * wide, h, 1);
  };
  const draw = () => {
    ctx.font = font;
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${px * 0.08}px`;
    const w = Math.ceil(ctx.measureText(text).width) + 8;
    canvas.width = w; canvas.height = Math.ceil(px * 1.5);
    ctx.font = font;
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${px * 0.08}px`;
    ctx.textBaseline = 'middle'; ctx.fillStyle = 'rgba(244, 239, 230, 0.82)';
    ctx.fillText(text, 4, canvas.height / 2);
    texture.needsUpdate = true;
    wide = w / canvas.height;
    sprite.scale.set(sprite.scale.y * wide, sprite.scale.y, 1);
  };
  draw();
  // (the typeface may not have been used on a canvas yet: drawn again when it is there)
  document.fonts?.load(font, text).then(() => { if (sprite.parent) draw(); }).catch(() => {});
  sprite.renderOrder = 3; sprite.raycast = () => {}; sprite.userData.adfSkip = true;
  return sprite;
}

export function createShip(rig) {
  const group = new THREE.Group();
  group.position.copy(SHIP_AT);
  // local +X (the way a pallet slides out) points at the stand
  group.rotation.y = Math.atan2(-TO_STAND.z, TO_STAND.x);
  const crane = getHallCrane(rig);
  const itemMat = toon('#ffffff', { vertexColors: true });

  // Starship V3 cutaway payload bay fairing (non-pickable visual housing around the dispenser)
  const { fairingMesh, lightsMesh } = buildCutawayFairing();
  group.add(fairingMesh, lightsMesh);

  // the dispenser: plinth, integrated rear bulkhead rail mast, telescoping arm and deck per slot
  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(OUTER_R, OUTER_R + 0.18, PLINTH, 72), toon('#4c4e55', { steps: 3 }));
  plinth.position.y = PLINTH / 2;
  const height = STARSHIP.bay_height_m;
  const mast = new THREE.Mesh(new THREE.BoxGeometry(0.24, height, 1.44), toon('#50545e', { steps: 3 }));
  mast.position.set(MAST_X, PLINTH + height / 2, 0);
  const cap = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.36, 1.72), toon('#3a3d45', { steps: 3 }));
  cap.position.set(MAST_X - 0.02, PLINTH + height - 0.12, 0);
  const deckTop = new THREE.InstancedMesh(new THREE.CylinderGeometry(R - 0.06, R - 0.06, PALLET.deck_thickness_m, 72), toon('#8e9199', { steps: 3 }), PALLET.count);
  const deckRim = new THREE.InstancedMesh(new THREE.CylinderGeometry(R, R, PALLET.deck_thickness_m * 0.7, 72, 1, true), toon('#ffffff', { steps: 3, side: THREE.DoubleSide }), PALLET.count);
  // Unit-length telescoping support rail scaled from rear bulkhead mast out under each pallet
  const arm = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 0.22, 0.68), toon('#3e414a', { steps: 3 }), PALLET.count);
  for (let i = 0; i < PALLET.count; i++) deckRim.setColorAt(i, RIM.idle);
  group.add(plinth, mast, cap, deckTop, deckRim, arm);

  // full-bay mode: the bay's outline over the plinth
  const bayPts = [];
  const seg = 96, H = STARSHIP.bay_height_m;
  for (const y of [0.01, H]) for (let i = 0; i < seg; i++) { const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2; bayPts.push(Math.cos(a0) * R, y, Math.sin(a0) * R, Math.cos(a1) * R, y, Math.sin(a1) * R); }
  for (let i = 0; i < 16; i++) { const a = (i / 16) * Math.PI * 2; bayPts.push(Math.cos(a) * R, 0, Math.sin(a) * R, Math.cos(a) * R, H, Math.sin(a) * R); }
  const bayMat = new THREE.LineBasicMaterial({ color: PALETTE.paper, transparent: true, opacity: 0.32, depthWrite: false });
  const bayLines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(bayPts, 3)), bayMat);
  bayLines.position.y = PLINTH; bayLines.userData.adfSkip = true; bayLines.raycast = () => {};
  group.add(bayLines);

  rig.adopt(group, { cast: false });
  // the decks throw the rack's shadow; the fairing, mast and plinth would only darken it
  deckTop.layers.enable(CAST_LAYER);

  // pieces the packer could not place: accent outlines beside their deck
  const ghostGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
  const ghostMat = new THREE.LineBasicMaterial({ color: PALETTE.accent, transparent: true, opacity: 0.95 });
  const ghosts = new THREE.Group();
  ghosts.userData.adfSkip = true;
  group.add(ghosts);
  // the names of crates (cargo whose design cannot be read)
  const names = new THREE.Group();
  names.userData.adfSkip = true;
  group.add(names);
  // the deck LOAD will fill: a pale ring on its edge, readable from across the hall
  const ring = new THREE.Mesh(new THREE.RingGeometry(R - 0.32, R + 0.12, 72, 1), new THREE.MeshBasicMaterial({ color: PALETTE.paper, toneMapped: false, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
  ring.rotation.x = -Math.PI / 2; ring.visible = false; ring.raycast = () => {}; ring.userData.adfSkip = true; ring.renderOrder = 2;
  group.add(ring);
  const proxyGeo = new THREE.BoxGeometry(0.92, 0.92, 0.92);
  const proxyMat = new THREE.MeshBasicMaterial();

  const geoCache = new Map();     // design_id -> { geometry, tris, size, key, hull? }
  let items = [];                 // InstancedMesh per design
  let proxies = [];               // shadow casters, one box per copy
  let mode = 'pallets';
  let selected = null, target = null;
  let failing = new Set();        // slots (or -1 for the bay) with pieces the packer could not place
  let cost = { tris: 0, hulls: 0, copies: 0, crates: 0 };
  const slide = new Float32Array(PALLET.count), flash = new Float32Array(PALLET.count), blink = new Float32Array(PALLET.count);
  let moving = true;
  let lastLoadSig = null;
  let lastCraneStamp = { key: null, t: -1e9 };

  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), qId = new THREE.Quaternion(), v = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1), armScale = new THREE.Vector3(1, 1, 1);

  /** World drop/pick point outside the stacked decks (6.25 - 1.67 m spreader half-width = 4.58 m > 4.5 m hull). */
  function bayTransferPoint(slot) {
    const s = mode === 'pallets' && typeof slot === 'number' && slot >= 0 ? Math.min(PALLET.count - 1, slot) : null;
    const deckY = s != null ? PLINTH + s * PALLET.pitch_m + PALLET.deck_thickness_m : PLINTH;
    const y = Math.max(2.2, Math.min(20.4, deckY + 1.5));
    const reach = SLIDE + 1.65;
    return {
      x: SHIP_AT.x + TO_STAND.x * reach,
      y,
      z: SHIP_AT.z + TO_STAND.z * reach,
    };
  }
  function standTransferPoint() {
    return { x: 0, y: STAND_H + 3.4, z: 0 };
  }
  function triggerCraneTransfer(dir, slot) {
    if (!crane) return;
    const now = performance.now();
    const key = `${dir}:${slot ?? 'bay'}`;
    if (lastCraneStamp.key === key && now - lastCraneStamp.t < 450) return;
    lastCraneStamp = { key, t: now };
    if (dir === 'load') crane.transfer(standTransferPoint(), bayTransferPoint(slot));
    else crane.transfer(bayTransferPoint(slot), standTransferPoint());
  }

  /** Local y of a load's floor. */
  const floorY = (slot) => PLINTH + (mode === 'pallets' ? slot * PALLET.pitch_m + PALLET.deck_thickness_m : 0);
  const slideOf = (slot) => (mode === 'pallets' && slot != null ? slide[slot] * SLIDE : 0);

  function rimColour(s) {
    if (flash[s] > 0 && Math.floor(flash[s] * 6) % 2 === 0) return RIM.bad;
    if (blink[s] > 0 && Math.floor(blink[s] * 6) % 2 === 0) return RIM.on;
    if (failing.has(s)) return RIM.bad;
    if (s === selected || s === target) return RIM.on;
    return RIM.idle;
  }

  function placeDecks() {
    const pallets = mode === 'pallets';
    deckTop.count = deckRim.count = arm.count = pallets ? PALLET.count : 0;
    const armStart = MAST_X + 0.06;
    for (let s = 0; s < PALLET.count; s++) {
      const y = PLINTH + s * PALLET.pitch_m, x = slide[s] * SLIDE;
      deckTop.setMatrixAt(s, m4.makeTranslation(x, y + PALLET.deck_thickness_m / 2, 0));
      deckRim.setMatrixAt(s, m4.makeTranslation(x, y + PALLET.deck_thickness_m * 0.45, 0));
      const armEnd = x + 0.35;
      const armLen = Math.max(0.5, armEnd - armStart);
      arm.setMatrixAt(s, m4.compose(v.set((armStart + armEnd) * 0.5, y - 0.11, 0), qId, armScale.set(armLen, 1, 1)));
      deckRim.setColorAt(s, rimColour(s));
    }
    for (const im of [deckTop, deckRim, arm]) { im.instanceMatrix.needsUpdate = true; im.computeBoundingSphere(); }
    deckRim.instanceColor.needsUpdate = true;
    bayLines.visible = !pallets;
    const bad = failing.has(-1);
    bayMat.color.set(bad ? PALETTE.accent : PALETTE.paper);
    bayMat.opacity = bad ? 0.8 : target === 'bay' ? 0.62 : 0.32;
    for (const gh of ghosts.children) gh.position.x = slideOf(gh.userData.slot) + gh.userData.x;
    const t = pallets ? (typeof target === 'number' ? target : null) : target === 'bay' ? -1 : null;
    ring.visible = t != null && !failing.has(t);
    if (ring.visible) ring.position.set(t < 0 ? 0 : slide[t] * SLIDE, t < 0 ? PLINTH + 0.02 : PLINTH + t * PALLET.pitch_m + PALLET.deck_thickness_m + 0.015, 0);
  }

  function itemMatrix(e, out = m4) {
    q.setFromAxisAngle(Y_AXIS, (e.rot_y || 0) * Math.PI / 180).multiply(TILT[e.tilt] || TILT.none);
    v.set(e.pos[0] + slideOf(e.slot), floorY(e.slot ?? 0) + e.pos[1], e.pos[2]);
    return out.compose(v, q, one);
  }

  function placeItems() {
    for (const im of items) {
      im.userData.entries.forEach((e, i) => im.setMatrixAt(i, itemMatrix(e)));
      im.instanceMatrix.needsUpdate = true; im.computeBoundingSphere();
    }
    for (const px of proxies) {
      const s = px.userData.size;
      px.userData.entries.forEach((e, i) => px.setMatrixAt(i, itemMatrix(e, m4).multiply(new THREE.Matrix4().makeScale(s.x, s.y, s.z))));
      px.instanceMatrix.needsUpdate = true; px.computeBoundingSphere();
    }
    // a crate's name stands over it, above whatever is its top as it lies
    for (const label of names.children) {
      const e = label.userData.entry;
      itemMatrix(e);
      label.position.setFromMatrixPosition(m4);
      label.position.y += e.size.getComponent(UP_AXIS[e.tilt] ?? 1) / 2 + LABEL_GAP;
    }
  }

  function clearLoad() {
    for (const im of items) { im.removeFromParent(); im.dispose(); }
    for (const px of proxies) { px.removeFromParent(); px.dispose(); }
    items = []; proxies = [];
    ghosts.clear();
    for (const label of names.children) { label.material.map.dispose(); label.material.dispose(); }
    names.clear();
  }

  placeDecks();

  return {
    group, SHIP_AT, crane,
    get mode() { return mode; },
    get selected() { return selected; },
    /** Triangles and copies of the cargo now on the rack. */
    get cost() { return cost; },
    /** Rebuild the load. recs: Map design_id -> record (design + stats). */
    setLoad(manifest, recs) {
      mode = manifest?.mode === 'bay' ? 'bay' : 'pallets';
      clearLoad();
      const by = new Map();
      const slotCounts = new Map();
      for (const p of manifest?.placements || []) {
        if (!by.has(p.design_id)) by.set(p.design_id, []);
        by.get(p.design_id).push(p);
        const sKey = mode === 'pallets' ? (p.slot ?? 0) : -1;
        slotCounts.set(sKey, (slotCounts.get(sKey) || 0) + 1);
      }
      if (!manifest) {
        lastLoadSig = null;
      } else {
        const shipKey = manifest.ship?.id ?? manifest.ship?.number ?? 'default';
        if (lastLoadSig && lastLoadSig.shipKey === shipKey && lastLoadSig.mode === mode) {
          let addedSlot = null, removedSlot = null;
          const keys = new Set([...lastLoadSig.counts.keys(), ...slotCounts.keys()]);
          for (const k of keys) {
            const before = lastLoadSig.counts.get(k) || 0;
            const after = slotCounts.get(k) || 0;
            if (after > before && addedSlot == null) addedSlot = k;
            else if (after < before && removedSlot == null) removedSlot = k;
          }
          if (addedSlot != null) triggerCraneTransfer('load', addedSlot < 0 ? null : addedSlot);
          else if (removedSlot != null) triggerCraneTransfer('unload', removedSlot < 0 ? null : removedSlot);
        }
        lastLoadSig = { shipKey, mode, counts: slotCounts };
      }
      const plan = [];
      const keep = new Set();
      for (const [id, list] of by) {
        const rec = recs.get(id);
        if (!rec?.design) {
          // not to be read any more: a crate of the size the server packed
          const item = (manifest.items || []).find((it) => it.design_id === id && Array.isArray(it.size) && it.size.length === 3 && it.size.every((n) => n > 0));
          if (!item) continue;
          const key = 'crate:' + item.size.join(',');
          let g = geoCache.get(id);
          if (!g || g.key !== key) { g?.geometry?.dispose(); g?.hull?.dispose(); g?.box?.dispose(); g = { geometry: crateGeometry(item.size), size: new THREE.Vector3(...item.size), key, crate: true }; g.tris = g.geometry.attributes.position.count / 3; geoCache.set(id, g); }
          keep.add(id);
          plan.push({ id, list, g, hull: false, name: typeof item.name === 'string' ? item.name : '' });
          continue;
        }
        const key = JSON.stringify(rec.stats?.states?.stowed?.bbox || rec.stats?.bbox || null) + rec.design.name + (rec.design.parts?.length ?? rec.design.links?.length ?? 0);
        let g = geoCache.get(id);
        if (!g || g.key !== key) { g?.geometry?.dispose(); g?.hull?.dispose(); g?.box?.dispose(); g = { ...shippingGeometry(rec), key }; geoCache.set(id, g); }
        keep.add(id);
        if (g.geometry) plan.push({ id, list, g, hull: false });
      }
      // over budget: the designs that cost most are drawn as their hull
      let tris = plan.reduce((a, p) => a + p.g.tris * p.list.length, 0);
      for (const p of plan.slice().sort((a, b) => b.g.tris * b.list.length - a.g.tris * a.list.length)) {
        if (tris <= CARGO_TRIS) break;
        if (p.g.crate) continue;
        if (p.g.hull === undefined) p.g.hull = hullGeometry(p.g.geometry);
        if (!p.g.hull) continue;
        tris -= (p.g.tris - p.g.hull.attributes.position.count / 3) * p.list.length;
        p.hull = true;
      }
      // still over: the stowed box, in the design's main colour
      for (const p of plan.slice().sort((a, b) => b.list.length - a.list.length)) {
        if (tris <= CARGO_TRIS) break;
        if (p.g.crate) continue;
        if (!p.g.box) p.g.box = boxGeometry(p.g);
        const now = p.hull ? p.g.hull.attributes.position.count / 3 : p.g.tris;
        tris -= (now - 12) * p.list.length;
        p.hull = 'box';
      }
      cost = { tris: Math.round(tris), hulls: plan.filter((p) => p.hull).length, copies: plan.reduce((a, p) => a + p.list.length, 0), crates: plan.reduce((a, p) => a + (p.g.crate ? p.list.length : 0), 0) };
      for (const { id, list, g, hull, name } of plan) {
        const entries = list.map((p) => ({ design_id: id, slot: mode === 'pallets' ? p.slot ?? 0 : null, pos: p.pos, rot_y: p.rot_y || 0, tilt: p.tilt || 'none', size: g.size, ...(g.crate ? { crate: true, name } : null) }));
        // one name for the crates of a design on each load: over the highest of them
        if (g.crate && name) {
          const top = new Map();
          for (const e of entries) { const now = top.get(e.slot); if (!now || e.pos[1] > now.pos[1]) top.set(e.slot, e); }
          for (const e of top.values()) { const label = nameSprite(name); label.userData.entry = e; names.add(label); }
        }
        const im = new THREE.InstancedMesh(hull === 'box' ? g.box : hull ? g.hull : g.geometry, itemMat, list.length);
        im.userData.entries = entries;
        rig.adopt(im, { cast: false });
        group.add(im); items.push(im);
        const px = new THREE.InstancedMesh(proxyGeo, proxyMat, list.length);
        px.layers.set(CAST_LAYER);
        px.userData.entries = entries; px.userData.size = g.size;
        px.raycast = () => {};
        group.add(px); proxies.push(px);
      }
      for (const [id, g] of geoCache) if (!keep.has(id)) { g.geometry?.dispose(); g.hull?.dispose(); g.box?.dispose(); geoCache.delete(id); }

      // what the packer could not place, beside its deck
      failing = new Set();
      const bySlot = new Map();
      for (const f of manifest?.failures || []) {
        const s = mode === 'pallets' ? f.slot ?? 0 : -1;
        failing.add(s);
        const size = manifest.items?.find((it) => it.design_id === f.design_id && (mode !== 'pallets' || it.slot === f.slot))?.size;
        if (!size) continue;
        const row = bySlot.get(s) || []; bySlot.set(s, row);
        for (let k = 0; k < Math.min(f.qty || 1, 3); k++) row.push(size);
      }
      // out past the deck's edge, toward the stand, in a row across it
      for (const [s, row] of bySlot) {
        const width = row.reduce((a, [, , sz]) => a + sz + 0.3, -0.3);
        let z = -width / 2;
        for (const size of row) {
          const [sx, sy, sz] = size;
          const gh = new THREE.LineSegments(ghostGeo, ghostMat);
          gh.scale.set(sx, sy, sz);
          gh.userData = { slot: s < 0 ? null : s, x: R + 0.4 + sx / 2 };
          gh.position.set(gh.userData.x, (s < 0 ? PLINTH : floorY(s)) + sy / 2, z + sz / 2);
          gh.raycast = () => {};
          ghosts.add(gh);
          z += sz + 0.3;
        }
      }
      placeDecks(); placeItems();
      moving = true;
    },
    entries() { return items.flatMap((im) => im.userData.entries); },
    /** The chosen pallet (slides out), or null. */
    select(slot) { selected = slot == null ? null : Math.max(0, Math.min(PALLET.count - 1, slot)); moving = true; },
    /** Where LOAD goes: a slot number, 'bay', or null. */
    target(t) { target = t; moving = true; },
    /** A refusal: the rim flashes accent. */
    flash(slot) { if (slot != null && slot >= 0) flash[slot] = 1.3; moving = true; },
    /** A copy arrived here: the rim blinks pale and the overhead crane runs a transfer. */
    blink(slot) {
      if (slot != null && slot >= 0) {
        blink[slot] = 1.0;
        triggerCraneTransfer('load', slot);
      }
      moving = true;
    },
    /** What a ray hits: { slot, entry } or { rack: true } or null. */
    hit(ray) {
      const targets = [...items, deckTop, deckRim, plinth, mast, cap];
      const h = ray.intersectObjects(targets, false)[0];
      if (!h) return null;
      if (items.includes(h.object)) { const e = h.object.userData.entries[h.instanceId]; return { slot: e?.slot ?? null, entry: e, distance: h.distance }; }
      if (h.object === deckTop || h.object === deckRim) return { slot: h.instanceId, distance: h.distance };
      return { rack: true, distance: h.distance };
    },
    /**
     * Each deck on screen: { slot, x, y, x0, x1 } in CSS pixels. Taps go to the
     * nearest deck by height, so every pallet has a band as tall as the gap
     * between decks, however flat it looks from the camera.
     */
    bands(camera, w, h, right) {
      if (mode !== 'pallets') return [];
      group.updateMatrixWorld(true);
      const out = [];
      for (let s = 0; s < PALLET.count; s++) {
        const c = v.set(slideOf(s), PLINTH + s * PALLET.pitch_m + PALLET.deck_thickness_m, 0).applyMatrix4(group.matrixWorld);
        const a = c.clone().addScaledVector(right, -R).project(camera), b = c.clone().addScaledVector(right, R).project(camera), m = c.project(camera);
        out.push({ slot: s, x: ((m.x + 1) / 2) * w, y: ((1 - m.y) / 2) * h, x0: ((Math.min(a.x, b.x) + 1) / 2) * w, x1: ((Math.max(a.x, b.x) + 1) / 2) * w });
      }
      return out;
    },
    /** World matrix of a packed copy's stowed box (for the pick outline). */
    entryBox(e, out) {
      itemMatrix(e, out);
      out.premultiply(group.matrixWorld);
      return out.multiply(m4.makeScale(e.size.x, e.size.y, e.size.z));
    },
    /** World point at a deck's edge (side -1 or 1 along `right`), for its label. */
    labelAt(slot, out, right, side = 1) {
      const y = mode === 'pallets' ? PLINTH + slot * PALLET.pitch_m + PALLET.deck_thickness_m : PLINTH;
      return out.set(slideOf(slot), y, 0).applyMatrix4(group.matrixWorld).addScaledVector(right, side * (R + 0.3));
    },
    /** Centre and half size of what the ship view must show (the V3 cutaway bay, plus a pallet pulled out). */
    extent(out) {
      const s = mode === 'pallets' && selected != null ? SLIDE * 0.5 : 0;
      const totalH = PLINTH + STARSHIP.bay_height_m + OGIVE_COLLAR_H;
      out.copy(SHIP_AT).addScaledVector(TO_STAND, s).setY(totalH / 2 + 0.3);
      return { centre: out, halfW: OUTER_R + 0.9, halfH: (totalH + 2.2) / 2, halfD: OUTER_R + s };
    },
    /** Centre of the rack in the world, for the camera. */
    centre(out) { return out.copy(SHIP_AT).addScaledVector(TO_STAND, 1.4).setY((PLINTH + STARSHIP.bay_height_m) / 2); },
    /** Camera yaw that looks at the dispenser from the stand's side, a little off axis. */
    yaw: Math.atan2(TO_STAND.z, TO_STAND.x) + 0.4,
    /** Eases the sliding pallets and advances the hall crane; true only while pallets/cargo moved (shadows). */
    update(dt) {
      crane?.update(dt);
      let any = false;
      for (let s = 0; s < PALLET.count; s++) {
        const goal = mode === 'pallets' && s === selected ? 1 : 0;
        const d = goal - slide[s];
        if (Math.abs(d) > 1e-3) { slide[s] += d * (1 - Math.exp(-dt * 6)); any = true; } else slide[s] = goal;
        if (flash[s] > 0) { flash[s] = Math.max(0, flash[s] - dt); any = true; }
        if (blink[s] > 0) { blink[s] = Math.max(0, blink[s] - dt); any = true; }
      }
      if (any || moving) { placeDecks(); placeItems(); }
      const was = moving || any; moving = false;
      return was;
    },
    dispose() {
      clearLoad();
      fairingMesh.geometry.dispose();
      lightsMesh.geometry.dispose();
      for (const g of geoCache.values()) { g.geometry?.dispose(); g.hull?.dispose(); g.box?.dispose(); }
      geoCache.clear();
    },
  };
}
