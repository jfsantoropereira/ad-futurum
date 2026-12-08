// A landed Starship V3 as Mars draws it: canonical Starship V3 hull and
// deployed 4-leg landing gear (gfx/starshipV3.js) baked into the base's
// vertex-coloured soup format (+X = leeward bay door, y = 0 = footpads),
// paired with twin articulated curved clamshell bay doors and a telescoping
// overhead payload-bay unloading crane.
//
// The bay interior is self-lit (alpha = 255 in soup) so open cargo bays read
// clearly both day and night, while the exterior hull, doors, crane truss,
// trolley, cables, spreader, and slung cargo use lit toon shading (alpha = 0).
import * as THREE from 'three';
import { PALLET } from '@shared/constants.js';
import { createShipV3Rig, STARSHIP_V3 } from '../../gfx/starshipV3.js';
import { soup, soupGeometry } from './baseKits.js';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const AX = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const noRaycast = () => {};

// Coordinate transform from starshipV3.js (-Z leeward, y = -1.9 feet) into
// Mars ship frame (+X leeward bay door, y = 0 feet resting on Mars ground).
const LEG_CLEARANCE = STARSHIP_V3.LEG_CLEARANCE;
const R = STARSHIP_V3.R;                                // 4.5 m outer hull radius
const INNER_R = STARSHIP_V3.BAY.innerR;                 // 4.15 m bay inner radius
const DOOR_HALF = STARSHIP_V3.BAY.doorHalfRad;          // 1.08 rad (+-61.88 deg around +X)
const BAY_Y0 = STARSHIP_V3.BAY.y0 + LEG_CLEARANCE;      // 22.9 m bay floor
const BAY_Y1 = STARSHIP_V3.BAY.y1 + LEG_CLEARANCE;      // 40.3 m bay ceiling
const BAY_H = BAY_Y1 - BAY_Y0;                          // 17.4 m bay height
const M_V3_TO_MARS = new THREE.Matrix4()
  .makeTranslation(0, LEG_CLEARANCE, 0)
  .multiply(new THREE.Matrix4().makeRotationY(-Math.PI / 2));

// Bay interior & crane layout (all verified clear of jambs, nose, legs, and hull).
const LINER_R = 4.08;                                   // 0.07 m clear of innerR = 4.15 (zero Z-fighting)
const BAY_FLOOR = 23.15;                                // bottom pallet slot deck height
const BAY_PITCH = 2.55;                                 // 6 slots fit below y = 38.4 m, leaving 38.5..40.3 for crane
const R_BAY_PALLET = 3.55;                              // clears 4.15 * sin(1.08) = 3.66 m jambs with zero clipping
const ACTIVE_SLOT = 4;                                  // high unobstructed slot animated by the crane
const Y_ACTIVE_SLOT = BAY_FLOOR + ACTIVE_SLOT * BAY_PITCH; // 33.35 m
const REACH = 9.3;                                      // m from ship axis (+X) to apron drop center
const SLING_H = 2.35;                                   // spreader center height above pallet deck when latched
const Y_SHEAVE = 38.35;                                 // bottom of 4-sheave trolley cross-head (cable top anchor)
const Y_SPREADER_STOW = 37.60;                          // stowed empty spreader height
const SPREADER_HALF = 1.6;                              // 3.2 m x 3.2 m trolley cross-head & spreader
const DOOR_OPEN_MAX = 115 * D2R;                        // outward swing angle per clamshell leaf
const HINGE_X = 2.25;                                   // gooseneck hinge pivot X (outside jamb)
const HINGE_Z = 4.10;                                   // gooseneck hinge pivot |Z|

// Linear-to-sRGB byte encoder matching baseKits.js and base.js adfLin().
const toByte = (linear) => {
  const c = Math.min(1, Math.max(0, linear));
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
};
const rgb = (hex, k = 1) => {
  const c = new THREE.Color(hex);
  return [toByte(c.r * k), toByte(c.g * k), toByte(c.b * k)];
};
const lit = (hex, k = 1) => [...rgb(hex, k), 0];
const glow = (hex, k = 1) => [...rgb(hex, k), 255];

const HULL = lit('#cdd1d6');
const HULL_DIM = lit('#a9afb6');
const DARK = lit('#3a3d44');
const DARKER = lit('#26282e');
const STEEL = lit('#8d9197');
const CHROME = lit('#dde2e8');
const SAFETY = lit('#e87832');
const BAY_WALL = glow('#cbb494', 0.72);
const BAY_BACK = glow('#9c8b76', 0.58);
const BAY_RIB = glow('#524c46', 0.58);
const LIGHT = glow('#fff0d2', 1.0);
const BEACON = glow('#ff9a3c', 0.95);
const DECK = glow('#8e9199', 0.75);
const RIM = glow('#41444c', 0.80);
const MAST = glow('#50545e', 0.70);
const CARGO = [glow('#f1ece1', 0.80), glow('#ff7a45', 0.85), glow('#2b2d31', 1.4), glow('#c9ccd1', 0.75), glow('#d9a441', 0.80)];
const OUT_DECK = lit('#8e9199');
const OUT_RIM = lit('#41444c');
const OUT_CARGO = [lit('#f1ece1'), lit('#ff7a45'), lit('#2b2d31'), lit('#c9ccd1'), lit('#d9a441')];

// ---- primitive builders straight into a soup (angles from +X toward +Z) ----
const _triP = new Float32Array(9);
const _triN = new Float32Array(9);
function tri(out, a, b, c, na, nb, nc, rgba, th = 0) {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
  const flip = (uy * wz - uz * wy) * na[0] + (uz * wx - ux * wz) * na[1] + (ux * wy - uy * wx) * na[2] < 0;
  const q = flip ? [a, c, b] : [a, b, c];
  const m = flip ? [na, nc, nb] : [na, nb, nc];
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) { _triP[i * 3 + k] = q[i][k]; _triN[i * 3 + k] = m[i][k]; }
  out.add(_triP, _triN, rgba, th);
}
function quad(out, a, b, c, d, n, rgba, th = 0) {
  const m = Array.isArray(n[0]) ? n : [n, n, n, n];
  tri(out, a, b, c, m[0], m[1], m[2], rgba, th);
  tri(out, a, c, d, m[0], m[2], m[3], rgba, th);
}
function wall(out, r, a0, a1, y0, y1, n, rgba, { inward = false, cx = 0, cz = 0 } = {}) {
  for (let i = 0; i < n; i++) {
    const p = a0 + (a1 - a0) * i / n;
    const q = a0 + (a1 - a0) * (i + 1) / n;
    const s = inward ? -1 : 1;
    const np = [Math.cos(p) * s, 0, Math.sin(p) * s];
    const nq = [Math.cos(q) * s, 0, Math.sin(q) * s];
    quad(
      out,
      [cx + Math.cos(p) * r, y0, cz + Math.sin(p) * r],
      [cx + Math.cos(q) * r, y0, cz + Math.sin(q) * r],
      [cx + Math.cos(q) * r, y1, cz + Math.sin(q) * r],
      [cx + Math.cos(p) * r, y1, cz + Math.sin(p) * r],
      [np, nq, nq, np],
      rgba,
    );
  }
}
function disc(out, cx, y, cz, r, h, n, top, rim) {
  const up = [0, 1, 0], down = [0, -1, 0];
  for (let i = 0; i < n; i++) {
    const p = i / n * 2 * Math.PI;
    const q = (i + 1) / n * 2 * Math.PI;
    const a = [cx + Math.cos(p) * r, 0, cz + Math.sin(p) * r];
    const b = [cx + Math.cos(q) * r, 0, cz + Math.sin(q) * r];
    tri(out, [cx, y + h, cz], [a[0], y + h, a[2]], [b[0], y + h, b[2]], up, up, up, top);
    tri(out, [cx, y, cz], [a[0], y, a[2]], [b[0], y, b[2]], down, down, down, top);
    const np = [Math.cos(p), 0, Math.sin(p)], nq = [Math.cos(q), 0, Math.sin(q)];
    quad(out, [a[0], y, a[2]], [b[0], y, b[2]], [b[0], y + h, b[2]], [a[0], y + h, a[2]], [np, nq, nq, np], rim);
  }
}
function box(out, x, y, z, sx, sy, sz, rgba) {
  out.box([x, y, z], [sx / 2, sy / 2, sz / 2], AX, rgba);
}
function beam(out, a, b, w, h, rgba) {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-5) return;
  const ax = [dx / len, dy / len, dz / len];
  let ref = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const s0 = [
    ax[1] * ref[2] - ax[2] * ref[1],
    ax[2] * ref[0] - ax[0] * ref[2],
    ax[0] * ref[1] - ax[1] * ref[0],
  ];
  const sl = Math.hypot(s0[0], s0[1], s0[2]) || 1;
  const side = [s0[0] / sl, s0[1] / sl, s0[2] / sl];
  const up = [
    side[1] * ax[2] - side[2] * ax[1],
    side[2] * ax[0] - side[0] * ax[2],
    side[0] * ax[1] - side[1] * ax[0],
  ];
  out.box([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], [len / 2, w / 2, h / 2], [ax, side, up], rgba);
}
function cylY(out, cx, y0, y1, cz, r, seg, rgba, th = 0) {
  const up = [0, 1, 0], down = [0, -1, 0];
  for (let i = 0; i < seg; i++) {
    const p = i / seg * 2 * Math.PI, q = (i + 1) / seg * 2 * Math.PI;
    const cp = Math.cos(p), sp = Math.sin(p), cq = Math.cos(q), sq = Math.sin(q);
    const a0 = [cx + cp * r, y0, cz + sp * r], b0 = [cx + cq * r, y0, cz + sq * r];
    const a1 = [cx + cp * r, y1, cz + sp * r], b1 = [cx + cq * r, y1, cz + sq * r];
    quad(out, a0, b0, b1, a1, [[cp, 0, sp], [cq, 0, sq], [cq, 0, sq], [cp, 0, sp]], rgba, th);
    tri(out, [cx, y1, cz], a1, b1, up, up, up, rgba, th);
    tri(out, [cx, y0, cz], b0, a0, down, down, down, rgba, th);
  }
}

/** A pallet's cargo load (crates & drums). radius/maxH keep bay pallets strictly inside jambs and pitch. */
function load(out, cx, y, cz, seed, colours, radius = PALLET.diameter_m / 2, maxH = PALLET.load_height_m) {
  const rnd = (k) => { const s = Math.sin((seed + 1) * 127.1 + k * 311.7) * 43758.5453; return s - Math.floor(s); };
  const scale = radius / (PALLET.diameter_m / 2);
  const n = 3 + Math.floor(rnd(0) * 3);
  for (let i = 0; i < n; i++) {
    const a = (i + rnd(i + 1) * 0.6) / n * 2 * Math.PI;
    const d = (1.15 + rnd(i + 7) * 0.55) * scale;
    const sx = (1.25 + rnd(i + 13) * 1.15) * scale;
    const sz = (1.10 + rnd(i + 19) * 1.05) * scale;
    const sy = Math.min(maxH - 0.15, 0.75 + rnd(i + 23) * (maxH - 0.95));
    box(out, cx + Math.cos(a) * d, y + sy / 2, cz + Math.sin(a) * d, sx, sy, sz, colours[Math.floor(rnd(i + 29) * colours.length)]);
  }
}

/** A deck with its load, standing or hanging outside the ship (full 8 m apron/carrier pallet). */
function pallet(out, x, y, seed, radius = PALLET.diameter_m / 2, maxH = PALLET.load_height_m) {
  disc(out, x, y, 0, radius, PALLET.deck_thickness_m, 24, OUT_DECK, OUT_RIM);
  load(out, x, y + PALLET.deck_thickness_m, 0, seed, OUT_CARGO, radius, maxH);
}

// What an open ship is doing (kept backward-compatible for base.js & callers).
export const STATES = {
  closed: null,
  lowering: { inside: [1, 1, 1, 0, 0, 0], hook: 13, carry: true, ground: 0, aside: 1, loaded: true },
  landed: { inside: [1, 1, 0, 0, 0, 0], hook: null, carry: false, ground: 1, aside: 2 },
  starting: { inside: [1, 1, 1, 1, 1, 1], hook: null, carry: false, ground: 0, out: 5 },
};

/**
 * Pallets off the ship, each with its own load: [{ lit, far, box, bulbs, ... }] in a
 * pallet's own frame (the deck's underside at y = 0). Kept: every base shares them.
 */
let pallets = null;
export function palletKit() {
  if (pallets) return pallets;
  const pr = PALLET.diameter_m / 2;
  const bx = new THREE.Box3(new THREE.Vector3(-pr, 0, -pr), new THREE.Vector3(pr, PALLET.deck_thickness_m + PALLET.load_height_m, pr));
  pallets = [11, 23, 24, 31, 47].map((seed) => {
    const out = soup(), far = soup();
    pallet(out, 0, 0, seed);
    disc(far, 0, 0, 0, pr, PALLET.deck_thickness_m, 8, OUT_DECK, OUT_RIM);
    box(far, 0, PALLET.deck_thickness_m + 0.9, 0, 4.4, 1.8, 3.6, OUT_CARGO[seed % OUT_CARGO.length]);
    const litDone = out.finish();
    return { lit: litDone, far: far.finish(), dark: new Float32Array(0), pale: new Float32Array(0), ink: new Float32Array(0), bulbs: [], box: bx, tris: litDone.count / 3, span: 2 * pr };
  });
  return pallets;
}

// ---- Baking canonical Starship V3 rig into Mars-frame soup ----
/**
 * Transforms every mesh in a starshipV3.js rig into Mars ship frame
 * (M = T(0, +LEG_CLEARANCE, 0) * R_y(-PI/2)) and encodes its linear float
 * vertex colors into sRGB bytes for base.js's adfLin() shader.
 */
function bakeV3RigToSoup(rig, out, { collectInk = false, stripBayDoorWall = false } = {}) {
  rig.group.updateMatrixWorld(true);
  const ink = collectInk ? [] : null;
  const worldM = new THREE.Matrix4();
  const normalM = new THREE.Matrix3();
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const n0 = new THREE.Vector3();
  const n1 = new THREE.Vector3();
  const n2 = new THREE.Vector3();
  const bounds = new THREE.Box3();

  rig.group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry;
    const pos = g.attributes.position;
    if (!pos || pos.count === 0) return;
    const nrm = g.attributes.normal;
    const col = g.attributes.color;
    const idx = g.index;
    const count = idx ? idx.count : pos.count;

    worldM.copy(M_V3_TO_MARS).multiply(o.matrixWorld);
    normalM.getNormalMatrix(worldM);

    const isLeg = o.name.startsWith('leg');
    const isInkPart = collectInk && !isLeg;
    const th = isLeg ? 0.25 : 0;

    const P = new Float32Array(count * 3);
    const N = new Float32Array(count * 3);
    const R8 = new Uint8Array(count);
    const G8 = new Uint8Array(count);
    const B8 = new Uint8Array(count);
    let outCount = 0;

    const readCol = (k, dst) => {
      if (col) {
        R8[dst] = toByte(col.getX(k));
        G8[dst] = toByte(col.getY(k));
        B8[dst] = toByte(col.getZ(k));
      } else {
        R8[dst] = 205; G8[dst] = 209; B8[dst] = 214;
      }
    };

    for (let t = 0; t + 2 < count; t += 3) {
      const k0 = idx ? idx.getX(t) : t;
      const k1 = idx ? idx.getX(t + 1) : t + 1;
      const k2 = idx ? idx.getX(t + 2) : t + 2;
      v0.fromBufferAttribute(pos, k0).applyMatrix4(worldM);
      v1.fromBufferAttribute(pos, k1).applyMatrix4(worldM);
      v2.fromBufferAttribute(pos, k2).applyMatrix4(worldM);

      // starshipV3.js bayInterior() revolves a full 360 deg inner cylinder at INNER_R = 4.15 m
      // relying on FrontSide culling. Mars base.js renders with DoubleSide, so strip the front
      // doorway arc triangles to expose our warm self-lit bay interior while keeping jambs/sills.
      if (stripBayDoorWall) {
        const yMin = Math.min(v0.y, v1.y, v2.y);
        const yMax = Math.max(v0.y, v1.y, v2.y);
        if (yMax - yMin > 1.0 && yMin >= BAY_Y0 - 0.05 && yMax <= BAY_Y1 + 0.05) {
          const r0 = Math.hypot(v0.x, v0.z);
          const r1 = Math.hypot(v1.x, v1.z);
          const r2 = Math.hypot(v2.x, v2.z);
          if (
            Math.abs(r0 - INNER_R) < 0.03 &&
            Math.abs(r1 - INNER_R) < 0.03 &&
            Math.abs(r2 - INNER_R) < 0.03
          ) {
            const cx = (v0.x + v1.x + v2.x) / 3;
            const cz = (v0.z + v1.z + v2.z) / 3;
            if (Math.abs(Math.atan2(cz, cx)) < DOOR_HALF + 0.06) continue;
          }
        }
      }

      if (nrm) {
        n0.fromBufferAttribute(nrm, k0).applyMatrix3(normalM).normalize();
        n1.fromBufferAttribute(nrm, k1).applyMatrix3(normalM).normalize();
        n2.fromBufferAttribute(nrm, k2).applyMatrix3(normalM).normalize();
      } else {
        n0.set(0, 1, 0); n1.set(0, 1, 0); n2.set(0, 1, 0);
      }

      const vs = [v0, v1, v2];
      const ns = [n0, n1, n2];
      const ks = [k0, k1, k2];
      for (let j = 0; j < 3; j++) {
        const vj = vs[j], nj = ns[j];
        const o3 = outCount * 3;
        P[o3] = vj.x; P[o3 + 1] = vj.y; P[o3 + 2] = vj.z;
        N[o3] = nj.x; N[o3 + 1] = nj.y; N[o3 + 2] = nj.z;
        bounds.expandByPoint(vj);
        if (isInkPart) ink.push(vj.x, vj.y, vj.z);
        readCol(ks[j], outCount);
        outCount++;
      }
    }

    // Batch contiguous runs sharing the same sRGB color byte triple.
    let runStart = 0;
    for (let i = 1; i <= outCount; i++) {
      const same = i < outCount && R8[i] === R8[runStart] && G8[i] === G8[runStart] && B8[i] === B8[runStart];
      if (!same) {
        out.add(
          P.subarray(runStart * 3, i * 3),
          N.subarray(runStart * 3, i * 3),
          [R8[runStart], G8[runStart], B8[runStart], 0],
          th,
        );
        runStart = i;
      }
    }
  });

  // Ground plane invariant: feet rest cleanly at y = 0 for computeSeat & base.js seat().
  if (!bounds.isEmpty()) bounds.min.y = 0;
  return { box: bounds, ink: ink ? new Float32Array(ink) : new Float32Array(0) };
}

/** Adds 4 simple deployed leg struts down to y = 0 for lite far-LOD ships so they never float. */
function addFarLegs(out) {
  for (const deg of [45, 135, 225, 315]) {
    const rad = deg * D2R;
    const c = Math.cos(rad), s = Math.sin(rad);
    beam(out, [c * 4.65, 7.6, s * 4.65], [c * 8.05, 0.25, s * 8.05], 0.42, 0.42, HULL_DIM);
    beam(out, [c * 4.55, 2.7, s * 4.55], [c * 6.2, 4.4, s * 6.2], 0.24, 0.24, DARK);
    disc(out, c * 8.05, 0, s * 8.05, 0.92, 0.26, 6, STEEL, DARK);
  }
}

/**
 * Adds the warm self-lit ribbed cargo bay interior, LED jamb/header bars,
 * rear dispenser mast, and stationary bay pallet slots.
 */
function addBayInterior(out, stationarySlots = [1, 1, 1, 1, 0, 0]) {
  const y0 = BAY_Y0 + 0.06;
  const y1 = BAY_Y1 - 0.08;
  // Curved self-lit back/side liner strictly inside innerR = 4.15 (0.07 m gap -> zero Z-fighting).
  wall(out, LINER_R, DOOR_HALF, 2 * Math.PI - DOOR_HALF, y0, y1, 20, BAY_WALL, { inward: true });
  wall(out, LINER_R - 0.03, Math.PI - 0.55, Math.PI + 0.55, y0, y1, 4, BAY_BACK, { inward: true });
  // Close the 0.07 m jamb return seam between LINER_R and starshipV3's INNER_R jamb edge.
  for (const s of [-1, 1]) {
    const a = s * DOOR_HALF;
    const ca = Math.cos(a), sa = Math.sin(a);
    const n = [-sa * s, 0, ca * s];
    quad(
      out,
      [ca * LINER_R, y0, sa * LINER_R],
      [ca * INNER_R, y0, sa * INNER_R],
      [ca * INNER_R, y1, sa * INNER_R],
      [ca * LINER_R, y1, sa * LINER_R],
      n,
      BAY_RIB,
    );
  }
  // Warm self-lit bay floor and ceiling liners.
  disc(out, 0, y0, 0, LINER_R, 0.05, 20, BAY_BACK, BAY_BACK);
  disc(out, 0, y1 - 0.05, 0, LINER_R, 0.05, 20, BAY_WALL, BAY_WALL);
  // Dark structural ring ribs around the bay liner for clear depth and scale.
  for (const ry of [25.5, 28.5, 31.5, 34.5, 37.5]) {
    wall(out, LINER_R - 0.06, DOOR_HALF + 0.04, 2 * Math.PI - DOOR_HALF - 0.04, ry - 0.09, ry + 0.09, 16, BAY_RIB, { inward: true });
  }
  // Warm self-lit LED light bars along both jambs and across the header.
  for (const s of [-1, 1]) {
    const a = s * (DOOR_HALF - 0.03);
    wall(out, LINER_R + 0.02, a - 0.025, a + 0.025, y0 + 0.25, y1 - 0.25, 1, LIGHT, { inward: true });
  }
  wall(out, LINER_R + 0.02, -(DOOR_HALF - 0.05), DOOR_HALF - 0.05, y1 - 0.34, y1 - 0.12, 10, LIGHT, { inward: true });

  // Rear dispenser mast (x in [-4.00, -3.64] -> 0.09 m clear of bay pallets at R = 3.55).
  box(out, -3.82, (y0 + 38.4) / 2, 0, 0.36, 38.4 - y0, 1.4, MAST);
  for (const sz of [-0.52, 0.52]) {
    box(out, -3.60, (y0 + 38.4) / 2, sz, 0.10, 38.4 - y0, 0.12, BAY_RIB);
  }

  // Stationary cargo pallets sitting on their dispenser support arms inside the bay.
  stationarySlots.forEach((on, slot) => {
    if (!on) return;
    const py = BAY_FLOOR + slot * BAY_PITCH;
    box(out, -1.8, py - 0.12, 0, 3.6, 0.16, 0.55, MAST);
    disc(out, 0, py, 0, R_BAY_PALLET, PALLET.deck_thickness_m, 20, DECK, RIM);
    load(out, 0, py + PALLET.deck_thickness_m, 0, slot * 5 + 3, CARGO, R_BAY_PALLET - 0.15, 2.05);
  });
}

/** Static open-door + crane geometry for backward-compatible static open[state] fallback kits. */
function addStaticOpenOverlay(out, state) {
  const openAngle = state.out != null ? 100 * D2R : DOOR_OPEN_MAX;
  // Twin swung-out curved clamshell door leaves.
  for (const s of [-1, 1]) {
    const a0 = s < 0 ? -DOOR_HALF : 0;
    const a1 = s < 0 ? 0 : DOOR_HALF;
    const rot = -s * openAngle;
    const cs = Math.cos(rot), sn = Math.sin(rot);
    const rotPt = (px, py, pz) => {
      const lx = px - HINGE_X, lz = pz - s * HINGE_Z;
      return [HINGE_X + lx * cs + lz * sn, py, s * HINGE_Z - lx * sn + lz * cs];
    };
    const segs = 6;
    for (let i = 0; i < segs; i++) {
      const p = a0 + (a1 - a0) * i / segs;
      const q = a0 + (a1 - a0) * (i + 1) / segs;
      const p0 = rotPt(Math.cos(p) * 4.53, BAY_Y0 + 0.05, Math.sin(p) * 4.53);
      const q0 = rotPt(Math.cos(q) * 4.53, BAY_Y0 + 0.05, Math.sin(q) * 4.53);
      const q1 = rotPt(Math.cos(q) * 4.53, BAY_Y1 - 0.05, Math.sin(q) * 4.53);
      const p1 = rotPt(Math.cos(p) * 4.53, BAY_Y1 - 0.05, Math.sin(p) * 4.53);
      const mp = (p + q) / 2;
      const nx = Math.cos(mp) * cs + Math.sin(mp) * sn;
      const nz = -Math.cos(mp) * sn + Math.sin(mp) * cs;
      quad(out, p0, q0, q1, p1, [nx, 0, nz], HULL);
    }
  }
  // Extended crane boom, trolley, 4 vertical cables, and spreader.
  box(out, 3.6, 39.4, 0, 14.0, 0.72, 1.2, DARK);
  const tx = REACH;
  box(out, tx, 38.75, 0, 1.6, 0.55, 1.4, STEEL);
  for (const dz of [-SPREADER_HALF, SPREADER_HALF]) box(out, tx, 38.45, dz, 3.3, 0.16, 0.16, DARK);
  for (const dx of [-SPREADER_HALF, SPREADER_HALF]) box(out, tx + dx, 38.45, 0, 0.16, 0.16, 3.3, DARK);
  const spreadY = state.out != null ? BAY_FLOOR + state.out * BAY_PITCH + SLING_H : state.hook ?? Y_SPREADER_STOW;
  for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    cylY(out, tx + dx * SPREADER_HALF, spreadY + 0.14, Y_SHEAVE, dz * SPREADER_HALF, 0.032, 6, STEEL, 0.3);
  }
  for (const s of [-1, 1]) {
    box(out, tx, spreadY, s * SPREADER_HALF, 3.3, 0.2, 0.18, DARK);
    box(out, tx + s * SPREADER_HALF, spreadY, 0, 0.18, 0.2, 3.3, DARK);
  }
  if (state.carry) {
    const py = spreadY - SLING_H;
    pallet(out, tx, py, 11, R_BAY_PALLET, 2.05);
    for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      beam(out, [tx + dx * 2.15, py + 0.15, dz * 2.15], [tx + dx * SPREADER_HALF, spreadY - 0.12, dz * SPREADER_HALF], 0.045, 0.045, STEEL);
    }
  }
}

// ---- Live Articulated Bay Door & Telescoping Crane Rig ----
const smooth01 = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const lerp = (a, b, t) => a + (b - a) * t;

/** Builds one curved clamshell door leaf geometry in its hinge-local frame. */
function buildDoorLeafGeometry(side) {
  const out = soup();
  const hx = HINGE_X, hz = side * HINGE_Z;
  const a0 = side < 0 ? -DOOR_HALF + 0.01 : 0.008;
  const a1 = side < 0 ? -0.008 : DOOR_HALF - 0.01;
  const y0 = BAY_Y0 + 0.05;
  const y1 = BAY_Y1 - 0.05;
  const rOut = 4.53;
  const rIn = 4.41;
  const segs = 10;

  // Curved outer stainless skin & curved inner dark skin.
  wall(out, rOut, a0, a1, y0, y1, segs, HULL, { cx: -hx, cz: -hz });
  wall(out, rIn, a0, a1, y0, y1, segs, DARK, { inward: true, cx: -hx, cz: -hz });

  // Top & bottom curved edge caps.
  for (let i = 0; i < segs; i++) {
    const p = a0 + (a1 - a0) * i / segs;
    const q = a0 + (a1 - a0) * (i + 1) / segs;
    const po = [Math.cos(p) * rOut - hx, 0, Math.sin(p) * rOut - hz];
    const qo = [Math.cos(q) * rOut - hx, 0, Math.sin(q) * rOut - hz];
    const pi = [Math.cos(p) * rIn - hx, 0, Math.sin(p) * rIn - hz];
    const qi = [Math.cos(q) * rIn - hx, 0, Math.sin(q) * rIn - hz];
    quad(out, [po[0], y1, po[2]], [qo[0], y1, qo[2]], [qi[0], y1, qi[2]], [pi[0], y1, pi[2]], [0, 1, 0], STEEL);
    quad(out, [pi[0], y0, pi[2]], [qi[0], y0, qi[2]], [qo[0], y0, qo[2]], [po[0], y0, po[2]], [0, -1, 0], STEEL);
  }
  // Vertical center-meeting seal & jamb edge seal.
  for (const [a, sgn] of [[a0, -1], [a1, 1]]) {
    const n = [-Math.sin(a) * sgn, 0, Math.cos(a) * sgn];
    const po = [Math.cos(a) * rOut - hx, 0, Math.sin(a) * rOut - hz];
    const pi = [Math.cos(a) * rIn - hx, 0, Math.sin(a) * rIn - hz];
    quad(out, [pi[0], y0, pi[2]], [po[0], y0, po[2]], [po[0], y1, po[2]], [pi[0], y1, pi[2]], n, STEEL);
  }
  // Inner horizontal stiffening ribs along the curved door interior.
  for (const ry of [24.0, 27.6, 31.6, 35.6, 39.2]) {
    wall(out, rIn - 0.09, a0 + 0.03, a1 - 0.03, ry - 0.10, ry + 0.10, 8, STEEL, { inward: true, cx: -hx, cz: -hz });
    for (let i = 0; i < 8; i++) {
      const p = a0 + 0.03 + (a1 - a0 - 0.06) * i / 8;
      const q = a0 + 0.03 + (a1 - a0 - 0.06) * (i + 1) / 8;
      for (const [y, ny] of [[ry + 0.10, 1], [ry - 0.10, -1]]) {
        quad(
          out,
          [Math.cos(p) * (rIn - 0.09) - hx, y, Math.sin(p) * (rIn - 0.09) - hz],
          [Math.cos(q) * (rIn - 0.09) - hx, y, Math.sin(q) * (rIn - 0.09) - hz],
          [Math.cos(q) * rIn - hx, y, Math.sin(q) * rIn - hz],
          [Math.cos(p) * rIn - hx, y, Math.sin(p) * rIn - hz],
          [0, ny, 0],
          DARKER,
        );
      }
    }
  }
  // 3 heavy gooseneck hinge arms connecting hinge pivot (0, y, 0) to the door outer jamb edge.
  const aJamb = side < 0 ? a0 + 0.06 : a1 - 0.06;
  const jx = Math.cos(aJamb) * (rOut + 0.02) - hx;
  const jz = Math.sin(aJamb) * (rOut + 0.02) - hz;
  for (const hy of [24.5, 31.6, 38.7]) {
    cylY(out, 0, hy - 0.42, hy + 0.42, 0, 0.13, 8, DARKER);
    beam(out, [0, hy, 0], [jx, hy, jz], 0.24, 0.34, DARK);
    beam(out, [jx, hy, jz], [Math.cos(aJamb - side * 0.16) * (rOut + 0.04) - hx, hy, Math.sin(aJamb - side * 0.16) * (rOut + 0.04) - hz], 0.18, 0.30, STEEL);
  }
  // Hydraulic actuator clevis lugs on inner door ribs at y = 24.0 & 39.2.
  const aLug = side * 0.72;
  const lx = Math.cos(aLug) * 4.35 - hx;
  const lz = Math.sin(aLug) * 4.35 - hz;
  for (const ay of [24.0, 39.2]) {
    box(out, lx, ay, lz, 0.22, 0.26, 0.22, DARKER);
  }
  return soupGeometry(out.finish());
}

/** Builds static crane bulkhead carriage, side gussets, ram-anchor frame, and jamb hinge bosses. */
function buildCraneMountGeometry() {
  const out = soup();
  // Overhead gantry side rails & cross-ties bolted inside upper bay (y in [39.1, 40.1]).
  for (const s of [-1, 1]) {
    box(out, -0.9, 39.96, s * 1.02, 5.5, 0.22, 0.24, DARK);
    // Vertical gusset columns bolted to upper bay wall at x = -3.5 and x = -1.6.
    box(out, -3.55, 38.45, s * 1.05, 0.34, 3.1, 0.32, DARK);
    box(out, -1.60, 38.45, s * 1.05, 0.32, 3.1, 0.28, DARK);
    // Horizontal lower ram-anchor tie back to rear bay bulkhead.
    beam(out, [-3.65, 37.0, s * 1.05], [-1.50, 37.0, s * 1.05], 0.26, 0.26, DARK);
    // Diagonal stiffening gusset brace from ram anchor to front overhead rail.
    beam(out, [-1.60, 37.1, s * 1.05], [1.45, 39.88, s * 1.02], 0.18, 0.18, STEEL);
    // Ram bulkhead clevis lug at (-1.6, 37.0, s * 1.05).
    box(out, -1.55, 37.0, s * 1.05, 0.34, 0.34, 0.34, DARKER);
    // Exterior jamb hinge mount bosses at (HINGE_X, y, s * HINGE_Z).
    const jx = Math.cos(DOOR_HALF) * R;
    const jz = s * Math.sin(DOOR_HALF) * R;
    for (const hy of [24.5, 31.6, 38.7]) {
      beam(out, [jx - 0.12, hy, jz], [HINGE_X, hy, s * HINGE_Z], 0.26, 0.42, DARK);
      cylY(out, HINGE_X, hy - 0.50, hy + 0.50, s * HINGE_Z, 0.16, 8, STEEL);
    }
    // Door actuator jamb anchor blocks at (1.98, y, s * 3.92).
    for (const ay of [24.0, 39.2]) {
      box(out, 1.98, ay, s * 3.92, 0.26, 0.28, 0.26, DARKER);
    }
  }
  // Overhead cross-headers & rear tie-beam.
  for (const bx of [-3.55, -1.60, 0.85]) {
    box(out, bx, 40.00, 0, 0.28, 0.18, 2.30, DARK);
  }
  box(out, -1.60, 37.0, 0, 0.28, 0.26, 2.30, DARK);
  // Fixed rear guide channel for the active slot's sliding dispenser arm.
  box(out, -1.8, Y_ACTIVE_SLOT - 0.20, 0, 3.9, 0.20, 0.72, DARK);
  return soupGeometry(out.finish());
}

/** Builds outer box-truss main boom (local x in [-3.60, +3.85], y in [38.95, 39.85]). */
function buildOuterBoomGeometry() {
  const out = soup();
  const x0 = -3.60, x1 = 3.85, yLo = 39.03, yHi = 39.77, hw = 0.74;
  // 4 longitudinal chord beams.
  for (const y of [yLo, yHi]) {
    for (const s of [-1, 1]) {
      box(out, (x0 + x1) / 2, y, s * hw, x1 - x0, 0.16, 0.16, DARK);
    }
  }
  // Warren diagonal truss webs along port & starboard sides + top cross ties.
  const bays = 7;
  const dx = (x1 - x0) / bays;
  for (let i = 0; i < bays; i++) {
    const xa = x0 + i * dx, xb = xa + dx;
    const upDiag = i % 2 === 0;
    for (const s of [-1, 1]) {
      beam(out, [xa, upDiag ? yLo : yHi, s * hw], [xb, upDiag ? yHi : yLo, s * hw], 0.10, 0.10, STEEL);
      box(out, xa, (yLo + yHi) / 2, s * hw, 0.11, yHi - yLo, 0.11, DARK);
    }
    box(out, xa, yHi, 0, 0.12, 0.12, hw * 2, DARK);
    beam(out, [xa, yHi, -hw], [xb, yHi, hw], 0.08, 0.08, STEEL);
  }
  // Front guide collar housing where inner boom stage telescopes out.
  for (const s of [-1, 1]) {
    box(out, x1 - 0.18, (yLo + yHi) / 2, s * hw, 0.36, yHi - yLo + 0.16, 0.20, SAFETY);
  }
  box(out, x1 - 0.18, yHi + 0.06, 0, 0.36, 0.16, hw * 2 + 0.16, DARK);
  // Twin hydraulic ram clevis lugs on outer boom underside at local x = 1.60, y = 38.98, z = +-0.62.
  for (const s of [-1, 1]) {
    box(out, 1.60, 38.94, s * 0.62, 0.42, 0.24, 0.24, DARKER);
  }
  return soupGeometry(out.finish());
}

/** Builds telescoping inner boom stage (local x in [-3.35, +3.85], telescopes +6.75 m to +10.60 m). */
function buildInnerBoomGeometry() {
  const out = soup();
  const x0 = -3.35, x1 = 3.85, yLo = 39.12, yHi = 39.68, hw = 0.54;
  // Twin lower I-beam trolley rails & upper chords.
  for (const s of [-1, 1]) {
    box(out, (x0 + x1) / 2, yLo, s * hw, x1 - x0, 0.14, 0.16, STEEL);
    box(out, (x0 + x1) / 2, yHi, s * hw, x1 - x0, 0.12, 0.12, DARK);
  }
  // Side diagonal lattice & top cross-ties.
  const bays = 8;
  const dx = (x1 - x0) / bays;
  for (let i = 0; i < bays; i++) {
    const xa = x0 + i * dx, xb = xa + dx;
    const upDiag = i % 2 === 0;
    for (const s of [-1, 1]) {
      beam(out, [xa, upDiag ? yLo : yHi, s * hw], [xb, upDiag ? yHi : yLo, s * hw], 0.08, 0.08, HULL_DIM);
    }
    box(out, xa, yHi, 0, 0.10, 0.10, hw * 2, DARK);
  }
  // Safety end-stop bumper cap at boom tip.
  box(out, x1 - 0.12, (yLo + yHi) / 2, 0, 0.24, yHi - yLo + 0.12, hw * 2 + 0.12, SAFETY);
  return soupGeometry(out.finish());
}

/** Builds traversing hoist trolley with winch drum, motor housing, and wide 3.2 x 3.2 m 4-sheave cross-head. */
function buildTrolleyGeometry() {
  const out = soup();
  // Upper wheel bogies hugging the inner boom lower rails (y = 39.05).
  for (const dx of [-0.60, 0.60]) {
    for (const s of [-1, 1]) {
      box(out, dx, 39.04, s * 0.54, 0.34, 0.24, 0.28, DARKER);
    }
  }
  // Central trolley chassis, electric hoist motor, and grooved winch drum.
  box(out, 0, 38.76, 0, 1.65, 0.36, 1.38, DARK);
  cylY(out, -0.25, 38.50, 38.94, 0, 0.28, 10, STEEL);
  box(out, 0.52, 38.72, 0.36, 0.46, 0.32, 0.44, SAFETY);
  // Wide 3.2 m x 3.2 m 4-sheave cross-head frame at y = 38.48.
  for (const s of [-1, 1]) {
    box(out, 0, 38.48, s * SPREADER_HALF, SPREADER_HALF * 2 + 0.24, 0.18, 0.18, DARK);
    box(out, s * SPREADER_HALF, 38.48, 0, 0.18, 0.18, SPREADER_HALF * 2 + 0.24, DARK);
    beam(out, [-SPREADER_HALF, 38.48, s * SPREADER_HALF], [0, 38.72, s * 0.55], 0.12, 0.12, STEEL);
    beam(out, [SPREADER_HALF, 38.48, s * SPREADER_HALF], [0, 38.72, s * 0.55], 0.12, 0.12, STEEL);
  }
  // 4 corner sheave housings with cable exit at Y_SHEAVE = 38.35.
  for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    box(out, dx * SPREADER_HALF, 38.40, dz * SPREADER_HALF, 0.30, 0.20, 0.30, STEEL);
    cylY(out, dx * SPREADER_HALF, Y_SHEAVE - 0.02, 38.42, dz * SPREADER_HALF, 0.09, 8, DARKER);
  }
  // Downward warm LED work lights + amber safety beacon on trolley for clear night readability.
  for (const s of [-1, 1]) {
    box(out, 0, 38.36, s * (SPREADER_HALF - 0.16), 1.4, 0.06, 0.10, LIGHT);
  }
  box(out, 0.65, 38.94, 0.36, 0.18, 0.16, 0.18, BEACON);
  return soupGeometry(out.finish());
}

/** Builds 3.2 m x 3.2 m locking spreader box-truss frame (centered at y = 0, top hoist lugs at y = +0.14). */
function buildSpreaderGeometry() {
  const out = soup();
  const h = SPREADER_HALF;
  for (const s of [-1, 1]) {
    box(out, 0, 0, s * h, h * 2 + 0.24, 0.22, 0.20, DARK);
    box(out, s * h, 0, 0, 0.20, 0.22, h * 2 + 0.24, DARK);
  }
  // Diagonal X-bracing & central hydraulic twistlock power pack.
  beam(out, [-h, 0, -h], [h, 0, h], 0.12, 0.12, STEEL);
  beam(out, [-h, 0, h], [h, 0, -h], 0.12, 0.12, STEEL);
  box(out, 0, 0.08, 0, 0.95, 0.26, 0.95, SAFETY);
  box(out, 0, 0.25, 0, 0.22, 0.14, 0.22, BEACON);
  // 4 corner hoist lugs (y = +0.14) and downward twistlock guide pins (y = -0.18).
  for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    box(out, dx * h, 0.12, dz * h, 0.24, 0.18, 0.24, STEEL);
    box(out, dx * h, -0.16, dz * h, 0.22, 0.22, 0.22, SAFETY);
  }
  return soupGeometry(out.finish());
}

/** Builds unit-height vertical hoist cable centered at y = 0 (y in [-0.5, +0.5]). */
function buildUnitCableGeometry() {
  const out = soup();
  cylY(out, 0, -0.5, 0.5, 0, 0.036, 6, STEEL, 0.45);
  return soupGeometry(out.finish());
}

/** Builds a hydraulic cylinder barrel or chrome piston rod along +Y from y = 0 to y = len. */
function buildCylinderYGeometry(len, radius, rgba) {
  const out = soup();
  cylY(out, 0, 0, len, 0, radius, 8, rgba, 0.15);
  return soupGeometry(out.finish());
}

/** Builds the animated sliding dispenser tray/cantilever arm (local origin at active pallet center). */
function buildDispenserTrayGeometry() {
  const out = soup();
  // Cantilever beam reaching back toward the mast + circular cradle ring supporting the pallet deck.
  box(out, -2.55, -0.14, 0, 5.2, 0.18, 0.52, STEEL);
  for (const s of [-1, 1]) {
    box(out, 0, -0.10, s * 1.45, 3.4, 0.12, 0.18, DARK);
    box(out, s * 1.45, -0.10, 0, 0.18, 0.12, 3.1, DARK);
  }
  box(out, 1.85, -0.10, 0, 0.22, 0.14, 2.2, SAFETY);
  return soupGeometry(out.finish());
}

/** Builds the slung cargo pallet (R = 3.55 m) plus a separate slings mesh shown while latched. */
function buildActivePalletGeometries(seed) {
  const pal = soup();
  pallet(pal, 0, 0, seed, R_BAY_PALLET, 2.05);
  // 4 rim hoist lug brackets at (+-2.15, 0.15, +-2.15).
  for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    box(pal, dx * 2.15, 0.18, dz * 2.15, 0.22, 0.16, 0.22, DARKER);
  }
  const slings = soup();
  for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    beam(slings, [dx * 2.15, 0.20, dz * 2.15], [dx * SPREADER_HALF, SLING_H - 0.16, dz * SPREADER_HALF], 0.048, 0.048, STEEL);
  }
  return { palletGeo: soupGeometry(pal.finish()), slingsGeo: soupGeometry(slings.finish()) };
}

// Module-scoped scratch vectors for zero-allocation per-frame hydraulic kinematics.
const _ramDir = new THREE.Vector3();
const _ramNeg = new THREE.Vector3();
const _ramA = new THREE.Vector3();
const _ramB = new THREE.Vector3();

function orientRam(barrel, rod, ax, ay, az, bx, by, bz) {
  _ramA.set(ax, ay, az);
  _ramB.set(bx, by, bz);
  _ramDir.subVectors(_ramB, _ramA);
  const len = _ramDir.length();
  if (len < 1e-4) return;
  _ramDir.divideScalar(len);
  _ramNeg.copy(_ramDir).negate();
  barrel.position.copy(_ramA);
  barrel.quaternion.setFromUnitVectors(UP, _ramDir);
  rod.position.copy(_ramB);
  rod.quaternion.setFromUnitVectors(UP, _ramNeg);
}

/**
 * Live articulated clamshell bay doors + telescoping overhead unloading crane
 * in Mars ship local frame (+X = bay door, y = 0 = ground).
 *
 * Every mesh uses soupGeometry() with no custom material so base.js / landed.js
 * adopts them directly into mats.object (matching day/night toon shading, fog,
 * work lights, and shadows 100%).
 */
export function createShipCraneRig(opts = {}) {
  const seed = opts.seed ?? 11;
  const defaultKeepDoorsOpen = Boolean(opts.keepDoorsOpen);

  const group = new THREE.Group();
  group.name = 'starship-v3-crane-rig';
  const geometries = [];
  const meshes = [];
  const makeMesh = (geo, name) => {
    geometries.push(geo);
    const m = new THREE.Mesh(geo);
    m.name = name;
    m.raycast = noRaycast;
    meshes.push(m);
    return m;
  };

  // 1. Static upper-bay crane bulkhead carriage, side gussets, and jamb hinge bosses.
  group.add(makeMesh(buildCraneMountGeometry(), 'crane-mount'));

  // 2. Twin articulated curved clamshell bay doors + 4 dynamic hydraulic door actuators.
  const doorPivots = [];
  const doorRams = [];
  const doorBarrelGeo = buildCylinderYGeometry(1.05, 0.068, DARK);
  const doorRodGeo = buildCylinderYGeometry(1.05, 0.040, CHROME);
  geometries.push(doorBarrelGeo, doorRodGeo);

  for (const side of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.name = side < 0 ? 'bay-door-port' : 'bay-door-stbd';
    pivot.position.set(HINGE_X, 0, side * HINGE_Z);
    pivot.add(makeMesh(buildDoorLeafGeometry(side), side < 0 ? 'bay-door-leaf-port' : 'bay-door-leaf-stbd'));
    group.add(pivot);
    doorPivots.push({ side, pivot });

    const aLug = side * 0.72;
    const lugLocalX = Math.cos(aLug) * 4.35 - HINGE_X;
    const lugLocalZ = Math.sin(aLug) * 4.35 - side * HINGE_Z;
    for (const ay of [24.0, 39.2]) {
      const barrel = new THREE.Mesh(doorBarrelGeo);
      const rod = new THREE.Mesh(doorRodGeo);
      barrel.name = 'door-ram-barrel'; rod.name = 'door-ram-rod';
      barrel.raycast = noRaycast; rod.raycast = noRaycast;
      meshes.push(barrel, rod);
      group.add(barrel, rod);
      doorRams.push({ side, ay, anchorX: 1.98, anchorZ: side * 3.92, lugLocalX, lugLocalZ, barrel, rod });
    }
  }

  // 3. Two-stage telescoping overhead boom (outer boom slides 2.55 m; inner boom extends 4.20 m beyond it -> tip at x = 10.60 m).
  const outerBoom = new THREE.Group();
  outerBoom.name = 'crane-outer-boom';
  outerBoom.add(makeMesh(buildOuterBoomGeometry(), 'crane-outer-boom-mesh'));
  group.add(outerBoom);

  const innerBoom = new THREE.Group();
  innerBoom.name = 'crane-inner-boom';
  innerBoom.add(makeMesh(buildInnerBoomGeometry(), 'crane-inner-boom-mesh'));
  outerBoom.add(innerBoom);

  // 4. Twin hydraulic boom actuation rams (bulkhead (-1.6, 37.0, +-1.05) -> outer boom underside clevis lugs).
  const boomRams = [];
  const boomBarrelGeo = buildCylinderYGeometry(3.30, 0.115, DARK);
  const boomRodGeo = buildCylinderYGeometry(3.25, 0.072, CHROME);
  geometries.push(boomBarrelGeo, boomRodGeo);
  for (const side of [-1, 1]) {
    const barrel = new THREE.Mesh(boomBarrelGeo);
    const rod = new THREE.Mesh(boomRodGeo);
    barrel.name = 'boom-ram-barrel'; rod.name = 'boom-ram-rod';
    barrel.raycast = noRaycast; rod.raycast = noRaycast;
    meshes.push(barrel, rod);
    group.add(barrel, rod);
    boomRams.push({ side, barrel, rod });
  }

  // 5. Traversing hoist trolley & 4-sheave cross-head.
  const trolley = new THREE.Group();
  trolley.name = 'crane-trolley';
  trolley.add(makeMesh(buildTrolleyGeometry(), 'crane-trolley-mesh'));
  group.add(trolley);

  // 6. 4 dynamically tensioned vertical hoist cables.
  const cableGeo = buildUnitCableGeometry();
  geometries.push(cableGeo);
  const cables = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([dx, dz]) => {
    const m = new THREE.Mesh(cableGeo);
    m.name = 'crane-cable';
    m.raycast = noRaycast;
    meshes.push(m);
    group.add(m);
    return { dx, dz, mesh: m };
  });

  // 7. Locking 3.2 m x 3.2 m spreader frame.
  const spreader = new THREE.Group();
  spreader.name = 'crane-spreader';
  spreader.add(makeMesh(buildSpreaderGeometry(), 'crane-spreader-mesh'));
  group.add(spreader);

  // 8. Animated sliding dispenser tray/arm at active slot + slung cargo pallet & corner slings.
  const dispenserTray = new THREE.Group();
  dispenserTray.name = 'bay-dispenser-tray';
  dispenserTray.position.set(0, Y_ACTIVE_SLOT, 0);
  dispenserTray.add(makeMesh(buildDispenserTrayGeometry(), 'bay-dispenser-tray-mesh'));
  group.add(dispenserTray);

  const { palletGeo, slingsGeo } = buildActivePalletGeometries(seed);
  const activePallet = new THREE.Group();
  activePallet.name = 'crane-active-pallet';
  const palletMesh = makeMesh(palletGeo, 'crane-pallet-mesh');
  const slingsMesh = makeMesh(slingsGeo, 'crane-pallet-slings');
  activePallet.add(palletMesh, slingsMesh);
  group.add(activePallet);

  const state = {
    phase: 0,
    doorOpen: 0,
    boomExtend: 0,
    trayX: 0,
    trolleyX: 1.6,
    spreaderY: Y_SPREADER_STOW,
    palletX: 0,
    palletY: Y_ACTIVE_SLOT,
    latched: false,
  };

  function setDoor(open01) {
    const o = Math.min(1, Math.max(0, Number.isFinite(open01) ? open01 : 0));
    state.doorOpen = o;
    const angle = o * DOOR_OPEN_MAX;
    for (const d of doorPivots) {
      d.pivot.rotation.y = -d.side * angle;
    }
    for (const r of doorRams) {
      const rot = -r.side * angle;
      const cs = Math.cos(rot), sn = Math.sin(rot);
      const bx = HINGE_X + r.lugLocalX * cs + r.lugLocalZ * sn;
      const bz = r.side * HINGE_Z - r.lugLocalX * sn + r.lugLocalZ * cs;
      orientRam(r.barrel, r.rod, r.anchorX, r.ay, r.anchorZ, bx, r.ay, bz);
    }
  }

  function applyKinematics(boomExt, trayX, trolleyX, spreaderY, palletX, palletY, latched, palletVisible = true) {
    state.boomExtend = boomExt;
    state.trayX = trayX;
    state.trolleyX = trolleyX;
    state.spreaderY = spreaderY;
    state.palletX = palletX;
    state.palletY = palletY;
    state.latched = latched;

    // Two-stage telescoping boom: outer boom slides 2.55 m, inner stage extends 4.20 m further (tip 3.85 -> 10.60 m).
    const outerSlide = boomExt * 2.55;
    outerBoom.position.set(outerSlide, 0, 0);
    innerBoom.position.set(boomExt * 4.20, 0, 0);

    // Twin hydraulic actuation rams always stay bolted between bulkhead and outer boom clevis lugs.
    const lugX = 1.60 + outerSlide;
    for (const r of boomRams) {
      orientRam(r.barrel, r.rod, -1.60, 37.0, r.side * 1.05, lugX, 38.94, r.side * 0.62);
    }

    // Trolley, spreader, and 4 strictly vertical taut cables.
    trolley.position.set(trolleyX, 0, 0);
    spreader.position.set(trolleyX, spreaderY, 0);
    const topY = Y_SHEAVE;
    const botY = spreaderY + 0.14;
    const len = Math.max(0.05, topY - botY);
    const midY = (topY + botY) * 0.5;
    for (const c of cables) {
      c.mesh.position.set(trolleyX + c.dx * SPREADER_HALF, midY, c.dz * SPREADER_HALF);
      c.mesh.scale.set(1, len, 1);
    }

    // Sliding dispenser tray and active pallet.
    dispenserTray.position.set(trayX, Y_ACTIVE_SLOT, 0);
    activePallet.visible = palletVisible;
    activePallet.position.set(palletX, palletY, 0);
    slingsMesh.visible = latched && palletVisible;
  }

  /**
   * Deterministic non-clipping unloading cycle u in [0, 1).
   * Invariant: boomExtend === 0 whenever doorOpen < 1.
   */
  let latchedDropY = null;
  function setPhase(uRaw, phaseOpts = {}) {
    const u = ((Number.isFinite(uRaw) ? uRaw : 0) % 1 + 1) % 1;
    state.phase = u;
    const keepDoorsOpen = phaseOpts.keepDoorsOpen ?? defaultKeepDoorsOpen;
    const reqDropY = Number.isFinite(phaseOpts.dropY) ? phaseOpts.dropY : 0;
    if (phaseOpts.forceDropY || u < 0.42 || u >= 0.88 || latchedDropY === null) {
      latchedDropY = reqDropY;
    }
    const dropY = latchedDropY;

    // Door timing: reaches 1.0 strictly by u = 0.09 (before boom starts at 0.10),
    // and only closes over 0.96..1.00 after boom has returned to 0 at 0.95.
    let doorOpen = 1;
    if (!keepDoorsOpen) {
      if (u < 0.09) doorOpen = smooth01(0.00, 0.09, u);
      else if (u > 0.96) doorOpen = 1 - smooth01(0.96, 1.00, u);
    }

    let boomExt = 0;
    let trayX = 0;
    let trolleyX = 1.6;
    let spreaderY = Y_SPREADER_STOW;
    let palletX = 0;
    let palletY = Y_ACTIVE_SLOT;
    let latched = false;

    const pickSpreaderY = Y_ACTIVE_SLOT + SLING_H; // 35.70 m
    const liftPalletY = Y_ACTIVE_SLOT + 0.55;      // 33.90 m
    const liftSpreaderY = liftPalletY + SLING_H;   // 36.25 m
    const dropSpreaderY = dropY + SLING_H;

    if (u < 0.10) {
      // 0.00-0.10: Bay doors open smoothly; boom stowed, trolley parked, spreader raised.
      boomExt = 0;
      trayX = 0;
      trolleyX = 1.6;
      spreaderY = Y_SPREADER_STOW;
      palletX = 0;
      palletY = Y_ACTIVE_SLOT;
      latched = false;
    } else if (u < 0.22) {
      // 0.10-0.22: Telescoping boom extends, dispenser slides pallet to x = 4.8, trolley moves to x = 4.8.
      boomExt = smooth01(0.10, 0.21, u);
      trayX = 4.8 * smooth01(0.12, 0.22, u);
      trolleyX = lerp(1.6, 4.8, smooth01(0.11, 0.22, u));
      spreaderY = Y_SPREADER_STOW;
      palletX = trayX;
      palletY = Y_ACTIVE_SLOT;
      latched = false;
    } else if (u < 0.32) {
      // 0.22-0.32: Spreader lowers onto pallet, latches, lifts +0.55 m clear; dispenser retracts.
      boomExt = 1;
      trolleyX = 4.8;
      if (u < 0.26) {
        const t = smooth01(0.22, 0.26, u);
        trayX = 4.8;
        spreaderY = lerp(Y_SPREADER_STOW, pickSpreaderY, t);
        palletX = 4.8;
        palletY = Y_ACTIVE_SLOT;
        latched = false;
      } else if (u < 0.29) {
        const t = smooth01(0.26, 0.29, u);
        trayX = 4.8;
        palletX = 4.8;
        palletY = lerp(Y_ACTIVE_SLOT, liftPalletY, t);
        spreaderY = palletY + SLING_H;
        latched = true;
      } else {
        const t = smooth01(0.29, 0.32, u);
        trayX = lerp(4.8, 0, t);
        palletX = 4.8;
        palletY = liftPalletY;
        spreaderY = liftSpreaderY;
        latched = true;
      }
    } else if (u < 0.44) {
      // 0.32-0.44: Trolley traverses outward from bay pick (4.8 m) to apron drop (REACH = 9.3 m).
      boomExt = 1;
      trayX = 0;
      trolleyX = lerp(4.8, REACH, smooth01(0.32, 0.44, u));
      palletX = trolleyX;
      palletY = liftPalletY;
      spreaderY = liftSpreaderY;
      latched = true;
    } else if (u < 0.66) {
      // 0.44-0.66: Hoist lowers cargo pallet smoothly down to apron (or waiting carrier deck).
      boomExt = 1;
      trayX = 0;
      trolleyX = REACH;
      palletX = REACH;
      palletY = lerp(liftPalletY, dropY, smooth01(0.44, 0.66, u));
      spreaderY = palletY + SLING_H;
      latched = true;
    } else if (u < 0.74) {
      // 0.66-0.74: Touchdown pause & unlatch (pallet rests cleanly on apron / carrier).
      boomExt = 1;
      trayX = 0;
      trolleyX = REACH;
      palletX = REACH;
      palletY = dropY;
      if (u < 0.70) {
        latched = true;
        spreaderY = dropSpreaderY;
      } else {
        latched = false;
        spreaderY = lerp(dropSpreaderY, dropSpreaderY + 0.45, smooth01(0.70, 0.74, u));
      }
    } else if (u < 0.88) {
      // 0.74-0.88: Empty spreader hoists smoothly back up to stowed height.
      boomExt = 1;
      trayX = 0;
      trolleyX = REACH;
      spreaderY = lerp(dropSpreaderY + 0.45, Y_SPREADER_STOW, smooth01(0.74, 0.88, u));
      palletX = REACH;
      palletY = dropY;
      latched = false;
    } else {
      // 0.88-1.00: Trolley traverses back inside, boom retracts cleanly to 0 by 0.95, pallet resets inside bay.
      const tRet = smooth01(0.88, 0.95, u);
      boomExt = 1 - tRet;
      trayX = 0;
      trolleyX = lerp(REACH, 1.6, tRet);
      spreaderY = Y_SPREADER_STOW;
      palletX = 0;
      palletY = Y_ACTIVE_SLOT;
      latched = false;
    }

    // Strict non-clipping guard: boom never extends while doors are not fully open.
    if (doorOpen < 0.999) boomExt = 0;

    setDoor(doorOpen);
    applyKinematics(boomExt, trayX, trolleyX, spreaderY, palletX, palletY, latched, !phaseOpts.hidePallet);
  }

  // Initialize cleanly at stowed pose.
  setPhase(0, { keepDoorsOpen: defaultKeepDoorsOpen });

  return {
    group,
    meshes,
    state,
    setDoor,
    setPhase,
    dispose() {
      for (const g of geometries) g.dispose();
      geometries.length = 0;
      meshes.length = 0;
      group.removeFromParent();
    },
  };
}

// ---- Ship Kits Cache ----
const made = new Map();
export function forgetShips() {
  made.clear();
  pallets = null;
}

/**
 * The ship's kits: { bay, closed, openBase, open: { lowering, landed, starting }, far, farOpen }.
 * Each kit is { lit, ink, bulbs, box, tris } in Mars ship frame (+X = bay door, y = 0 = ground).
 */
export function shipKits(design, pause) {
  // All Mars cargo Starships share the canonical Starship V3 hull kits regardless of legacy json parts.
  const key = 'starship-v3-mars';
  if (!made.has(key)) {
    if (made.size > 4) made.clear();
    made.set(key, buildV3Kits(pause).catch(() => null));
  }
  return made.get(key);
}

async function buildV3Kits(pause) {
  const yieldFrame = typeof pause === 'function' ? pause : async () => {};
  const I = new THREE.Matrix4();

  // 1. Closed Starship V3 hull (lod: 'mid' -> ~4.1k tris, mobile-friendly for 20 instanced ships).
  const closedRig = createShipV3Rig({ variant: 'cargo', lod: 'mid', legs: true, bayCutout: false });
  closedRig.setFlaps(0, 0);
  closedRig.setLegs(1);
  const closedSoup = soup();
  const closedMeta = bakeV3RigToSoup(closedRig, closedSoup, { collectInk: true });
  closedRig.dispose();
  const closedLit = closedSoup.finish();
  const shipBox = closedMeta.box.clone();
  shipBox.min.y = 0;
  const closed = { lit: closedLit, ink: closedMeta.ink, bulbs: [], box: shipBox, tris: closedLit.count / 3 };
  await yieldFrame();

  // 2. Far LOD Starship V3 (lod: 'lite' + 4 deployed leg struts down to y = 0 -> ~232 tris).
  const farRig = createShipV3Rig({ variant: 'cargo', lod: 'lite', legs: false, engines: false, bayCutout: false });
  farRig.setFlaps(0, 0);
  const farSoup = soup();
  bakeV3RigToSoup(farRig, farSoup);
  farRig.dispose();
  addFarLegs(farSoup);
  const farLit = farSoup.finish();
  const far = { lit: farLit, ink: new Float32Array(0), bulbs: [], box: shipBox, tris: farLit.count / 3 };
  await yieldFrame();

  // 3. Far Open Starship V3: lite hull + glowing bay slot + swung-out door silhouettes.
  const farOpenSoup = soup();
  farOpenSoup.append(farLit, I);
  wall(farOpenSoup, R + 0.08, -DOOR_HALF, DOOR_HALF, BAY_Y0, BAY_Y1, 6, glow('#e9c79a', 0.85));
  for (const s of [-1, 1]) {
    // Stylized open clamshell door wings visible from 1+ km away.
    const bx = HINGE_X + 2.6, bz = s * (HINGE_Z + 3.2);
    quad(
      farOpenSoup,
      [HINGE_X, BAY_Y0, s * HINGE_Z],
      [bx, BAY_Y0, bz],
      [bx, BAY_Y1, bz],
      [HINGE_X, BAY_Y1, s * HINGE_Z],
      [0, 0, s],
      HULL,
    );
  }
  const farOpenLit = farOpenSoup.finish();
  const farOpen = { lit: farOpenLit, ink: new Float32Array(0), bulbs: [], box: shipBox, tris: farOpenLit.count / 3 };
  await yieldFrame();

  // 4. Open-bay Starship V3 hull (lod: 'hero', bayCutout: true, deployed legs resting at y = 0).
  const openRig = createShipV3Rig({ variant: 'cargo', lod: 'hero', legs: true, bayCutout: true });
  openRig.setFlaps(0, 0);
  openRig.setLegs(1);
  const openHullSoup = soup();
  const openMeta = bakeV3RigToSoup(openRig, openHullSoup, { collectInk: true, stripBayDoorWall: true });
  openRig.dispose();
  const openHullLit = openHullSoup.finish();
  await yieldFrame();

  // Two warm bay-header work lights (lit at night by base.js).
  const lamps = [1, -1].map((s) => ({
    x: Math.cos(DOOR_HALF) * (R + 0.25),
    y: BAY_Y1 - 0.1,
    z: s * Math.sin(DOOR_HALF) * (R + 0.25),
    r: 0.22,
    color: null,
    power_w: 180,
  }));

  // 5. openBase: static open-bay V3 hull + self-lit interior + mast + stationary pallets (slots 0..3),
  // WITHOUT moving doors/crane/active-pallet — designed to pair with createShipCraneRig().
  const openBaseSoup = soup();
  openBaseSoup.append(openHullLit, I);
  addBayInterior(openBaseSoup, [1, 1, 1, 1, 0, 0]);
  const openBaseLit = openBaseSoup.finish();
  const openBase = { lit: openBaseLit, ink: openMeta.ink, bulbs: lamps, box: shipBox, tris: openBaseLit.count / 3 };
  await yieldFrame();

  // 6. Static fallback open[state] kits (backward-compatible with callers expecting ships.open[state]).
  const open = {};
  for (const [name, state] of Object.entries(STATES)) {
    if (!state) continue;
    const s = soup();
    s.append(openHullLit, I);
    addBayInterior(s, state.inside);
    addStaticOpenOverlay(s, state);
    const done = s.finish();
    open[name] = { lit: done, ink: openMeta.ink, bulbs: lamps, box: shipBox, tris: done.count / 3 };
    await yieldFrame();
  }

  return {
    bay: { r: R, innerR: INNER_R, y0: BAY_Y0, y1: BAY_Y1, mid: (BAY_Y0 + BAY_Y1) / 2, half: DOOR_HALF, reach: REACH },
    closed,
    openBase,
    open,
    far,
    farOpen,
  };
}
