// A landed cargo Starship as Mars draws it: the founder's Starship design with
// the tall bay door the owner asked for, in the side that faces the zone's gate.
//
// The design file is drawn as it is, less its old lift (the boom, the platform
// and the cable run down the door side). In its place:
//   closed  the door's seam in the hull
//   open    the door slid up in three leaves over the nose, the bay lit, six
//           8 m pallets on the arms of a mast inside (the factory's dispenser),
//           and a beam out of the top of the bay with a trolley, four falls
//           and a spreader that lowers a pallet to the ground
// Nothing here moves: an open ship is one still moment of an unloading. When
// the engine lands ships and unloads them, `state` is what it will drive.
//
// The bay is self-lit: its surfaces are drawn in their own flat colours whatever
// the sun does, so the door reads as a lit slot by day and by night.
import * as THREE from 'three';
import { PALLET } from '@shared/constants.js';
import { MATERIALS } from '@shared/materials.js';
import { makeKit, soup } from './baseKits.js';

// Parts of starship.json left out: the cable run on the door side, the dark
// liner that stood for the old door, the boom, its cables, the platform, its
// rails and ramp, and the boom's lamps.
const DROP = new Set([31, 41, 42, 43, 44, 45, 46, 47]);
const SEGMENTS = 28;                  // sides of a hull section as buildMesh.js draws it
const DOOR_SEGMENTS = 5;              // each side of +X: an 8.1 m opening in a 9 m hull
const toByte = (linear) => {
  const c = Math.min(1, Math.max(0, linear));
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
};
const rgb = (hex, k = 1) => { const c = new THREE.Color(hex); return [toByte(c.r * k), toByte(c.g * k), toByte(c.b * k)]; };
const lit = (hex, k = 1) => [...rgb(hex, k), 0];
const glow = (hex, k = 1) => [...rgb(hex, k), 255];

const HULL = lit(MATERIALS.stainless.color), DARK = lit('#3e414a'), STEEL = lit('#8d9197');
const BAY_WALL = glow('#b9a88f', 0.62), BAY_BACK = glow('#8f8272', 0.5), LIGHT = glow('#fff0d2'), DECK = glow('#8e9199', 0.75), RIM = glow('#41444c', 0.8), MAST = glow('#50545e', 0.7);
const CARGO = [glow('#f1ece1', 0.8), glow('#ff7a45', 0.85), glow('#2b2d31', 1.4), glow('#c9ccd1', 0.75), glow('#d9a441', 0.8)];
const OUT_DECK = lit('#8e9199'), OUT_RIM = lit('#41444c'), OUT_CARGO = [lit('#f1ece1'), lit('#ff7a45'), lit('#2b2d31'), lit('#c9ccd1'), lit('#d9a441')];

/** Where the bay and its door are, read from the design: the two top plain hull sections. */
function bayOf(design) {
  const hull = (design.parts || []).filter((p) => p.type === 'cylinder' && p.material === 'stainless' && p.radius_top == null && !p.rot && !p.mirror && p.radius > 3)
    .sort((a, b) => a.pos[1] - b.pos[1]);
  if (hull.length < 2) return null;
  const [lower, upper] = hull.slice(-2), r = upper.radius;
  if (lower.radius !== r) return null;
  const y0 = lower.pos[1] - lower.height / 2, y1 = upper.pos[1] + upper.height / 2;
  if (y1 - y0 < PALLET.count * PALLET.pitch_m) return null;
  return { r, y0, y1, mid: lower.pos[1] + lower.height / 2, half: DOOR_SEGMENTS * 2 * Math.PI / SEGMENTS };
}

// ---- shapes, straight into a soup. Angles run from +X toward +Z.
const P = new Float32Array(9), N = new Float32Array(9);
function tri(out, a, b, c, na, nb, nc, rgba, th = 0) {
  // Wound so that the face looks the way its normals do.
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
  const flip = (uy * wz - uz * wy) * na[0] + (uz * wx - ux * wz) * na[1] + (ux * wy - uy * wx) * na[2] < 0;
  const q = flip ? [a, c, b] : [a, b, c], m = flip ? [na, nc, nb] : [na, nb, nc];
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) { P[i * 3 + k] = q[i][k]; N[i * 3 + k] = m[i][k]; }
  out.add(P, N, rgba, th);
}
const quad = (out, a, b, c, d, n, rgba, th) => { const m = Array.isArray(n[0]) ? n : [n, n, n, n]; tri(out, a, b, c, m[0], m[1], m[2], rgba, th); tri(out, a, c, d, m[0], m[2], m[3], rgba, th); };
/** A curved wall about the Y axis. inward: seen from inside. */
function wall(out, r, a0, a1, y0, y1, n, rgba, { inward = false, cx = 0 } = {}) {
  for (let i = 0; i < n; i++) {
    const p = a0 + (a1 - a0) * i / n, q = a0 + (a1 - a0) * (i + 1) / n, s = inward ? -1 : 1;
    const np = [Math.cos(p) * s, 0, Math.sin(p) * s], nq = [Math.cos(q) * s, 0, Math.sin(q) * s];
    quad(out, [cx + Math.cos(p) * r, y0, Math.sin(p) * r], [cx + Math.cos(q) * r, y0, Math.sin(q) * r], [cx + Math.cos(q) * r, y1, Math.sin(q) * r], [cx + Math.cos(p) * r, y1, Math.sin(p) * r], [np, nq, nq, np], rgba);
  }
}
/** A round plate lying flat: top, underside and rim. */
function disc(out, cx, y, cz, r, h, n, top, rim) {
  const up = [0, 1, 0], down = [0, -1, 0];
  for (let i = 0; i < n; i++) {
    const p = i / n * 2 * Math.PI, q = (i + 1) / n * 2 * Math.PI;
    const a = [cx + Math.cos(p) * r, 0, cz + Math.sin(p) * r], b = [cx + Math.cos(q) * r, 0, cz + Math.sin(q) * r];
    tri(out, [cx, y + h, cz], [a[0], y + h, a[2]], [b[0], y + h, b[2]], up, up, up, top);
    tri(out, [cx, y, cz], [a[0], y, a[2]], [b[0], y, b[2]], down, down, down, top);
    const np = [Math.cos(p), 0, Math.sin(p)], nq = [Math.cos(q), 0, Math.sin(q)];
    quad(out, [a[0], y, a[2]], [b[0], y, b[2]], [b[0], y + h, b[2]], [a[0], y + h, a[2]], [np, nq, nq, np], rim);
  }
}
const AX = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const box = (out, x, y, z, sx, sy, sz, rgba) => out.box([x, y, z], [sx / 2, sy / 2, sz / 2], AX, rgba);

/** A pallet's load: a few crates and drums inside the 8 m disc, the same for the same seed. */
function load(out, cx, y, cz, seed, colours) {
  const rnd = (k) => { const s = Math.sin((seed + 1) * 127.1 + k * 311.7) * 43758.5453; return s - Math.floor(s); };
  const n = 3 + Math.floor(rnd(0) * 3);
  for (let i = 0; i < n; i++) {
    const a = (i + rnd(i + 1) * 0.6) / n * 2 * Math.PI, d = 1.5 + rnd(i + 7) * 0.7;
    const sx = 1.6 + rnd(i + 13) * 1.6, sz = 1.4 + rnd(i + 19) * 1.4, sy = 0.9 + rnd(i + 23) * (PALLET.load_height_m - 1.0);
    box(out, cx + Math.cos(a) * d, y + sy / 2, cz + Math.sin(a) * d, sx, sy, sz, colours[Math.floor(rnd(i + 29) * colours.length)]);
  }
}

/** A deck with its load, standing or hanging outside the ship. */
function pallet(out, x, y, seed) {
  disc(out, x, y, 0, PALLET.diameter_m / 2, PALLET.deck_thickness_m, 24, OUT_DECK, OUT_RIM);
  load(out, x, y + PALLET.deck_thickness_m, 0, seed, OUT_CARGO);
}

// What an open ship is doing. inside: which of the six decks are still on
// board (bottom first). hook: height of the spreader above the ship's feet
// (null = run up to the beam). carry: a pallet hangs from it. out: this deck
// is slid out on its arm, under the hook. What is already off the ship is not
// part of the ship's kit, because it stands on the apron's own ground: the base
// (base.js) puts it there. ground: a pallet set down under the hook. aside:
// pallets set down beside the drop, waiting. loaded: the carrier at this ship
// has its pallet on.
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
  const R = PALLET.diameter_m / 2, box = new THREE.Box3(new THREE.Vector3(-R, 0, -R), new THREE.Vector3(R, PALLET.deck_thickness_m + PALLET.load_height_m, R));
  pallets = [11, 23, 24, 31, 47].map((seed) => {
    const out = soup(), far = soup();
    pallet(out, 0, 0, seed);
    // From far off: the deck as an eight-sided plate and its load as one crate.
    disc(far, 0, 0, 0, R, PALLET.deck_thickness_m, 8, OUT_DECK, OUT_RIM);
    box2(far, seed);
    const lit = out.finish();
    return { lit, far: far.finish(), dark: new Float32Array(0), pale: new Float32Array(0), ink: new Float32Array(0), bulbs: [], box, tris: lit.count / 3, span: 2 * R };
  });
  return pallets;
}
const box2 = (out, seed) => box(out, 0, PALLET.deck_thickness_m + 0.9, 0, 4.4, 1.8, 3.6, OUT_CARGO[seed % OUT_CARGO.length]);

const REACH = 9.3;                    // m from the ship's axis to the middle of a pallet on the hook
const made = new Map();
export function forgetShips() { made.clear(); pallets = null; }

/**
 * The ship's kits: { bay, closed, open: { lowering, landed, starting }, far, farOpen }.
 * Each kit is { lit, ink, bulbs, box } in the ship's own frame (+X = the door).
 */
export function shipKits(design, pause) {
  const key = JSON.stringify(design);
  if (!made.has(key)) {
    if (made.size > 4) made.clear();
    made.set(key, build(design, pause).catch(() => null));
  }
  return made.get(key);
}

async function build(design, pause) {
  const bay = bayOf(design);
  const keep = (part) => !bay || !DROP.has(part.index);
  const whole = await makeKit(design, pause, { keep, far: false });
  if (!whole) return null;
  const I = new THREE.Matrix4();
  const finish = (base, extra, bulbs = []) => {
    const out = soup();
    out.append(base.lit, I);
    extra?.(out);
    const done = out.finish();
    return { lit: done, ink: base.ink, bulbs, box: whole.box, tris: done.count / 3 };
  };
  // From far off: the hull, the shield, the nose and the flaps, round parts as ten-sided ones.
  const big = (part) => keep(part) && part.type !== 'light' && (part.type !== 'cylinder' || part.radius > 1.5) && (part.type !== 'box' || part.size[0] * part.size[1] * part.size[2] > 5 || part.size[1] > 6) && (part.type !== 'wedge' || part.size[0] > 4);
  const low = await makeKit(design, pause, { keep: big, detail: 0.36, far: false, lines: false });
  if (!bay || !low) return { bay: null, closed: finish(whole), open: {}, far: low ? finish(low) : finish(whole), farOpen: null };

  const { r, y0, y1, half } = bay, R = PALLET.diameter_m / 2, tall = y1 - y0;
  const seam = (out) => {
    // The door closed: its outline standing a finger proud of the hull.
    wall(out, r + 0.03, -half, half, y0 + 0.2, y0 + 0.36, DOOR_SEGMENTS * 2, DARK);
    wall(out, r + 0.03, -half, half, y1 - 0.36, y1 - 0.2, DOOR_SEGMENTS * 2, DARK);
    for (const a of [-half, half]) wall(out, r + 0.03, a - 0.012, a + 0.012, y0 + 0.2, y1 - 0.2, 1, DARK);
    // Three leaves: the joints between them.
    for (const k of [1, 2]) wall(out, r + 0.03, -half, half, y0 + tall * k / 3 - 0.04, y0 + tall * k / 3 + 0.04, DOOR_SEGMENTS * 2, DARK);
  };
  const closed = finish(whole, seam);
  await pause();

  // The hull with the door's opening cut out of it (the heat shield runs round
  // behind the door inside the hull, and goes too), and the deck between the two sections.
  const inDoor = (x, y, z) => y > y0 && y < y1 && Math.abs(Math.atan2(z, x)) < half - 0.02 && x * x + z * z > (r - 0.35) ** 2;
  const midDeck = (x, y, z) => Math.abs(y - bay.mid) < 0.02 && x * x + z * z < (r - 0.2) ** 2;
  const holed = await makeKit(design, pause, { keep, clip: (x, y, z) => inDoor(x, y, z) || midDeck(x, y, z), far: false });
  if (!holed) return { bay: null, closed, open: {}, far: finish(low), farOpen: null };
  const floor = y0 + 0.5, pitch = (y1 - 0.9 - floor) / PALLET.count, beamY = y1 - 0.55;
  const fitted = (state) => (out) => {
    // The bay: wall, floor, roof, light down both jambs and across the head.
    wall(out, r - 0.1, half, 2 * Math.PI - half, y0, y1, 18, BAY_WALL, { inward: true });
    wall(out, r - 0.12, Math.PI - 0.5, Math.PI + 0.5, y0, y1, 3, BAY_BACK, { inward: true });
    disc(out, 0, y0 + 0.02, 0, r - 0.1, 0.05, 20, BAY_BACK, BAY_BACK);
    disc(out, 0, y1 - 0.08, 0, r - 0.1, 0.05, 20, BAY_WALL, BAY_WALL);
    for (const a of [-half, half]) wall(out, r - 0.02, a - 0.035, a + 0.035, y0 + 0.3, y1 - 0.3, 1, LIGHT);
    wall(out, r - 0.02, -half, half, y1 - 0.5, y1 - 0.25, DOOR_SEGMENTS * 2, LIGHT);
    // The door: three leaves run up one behind the other over the foot of the nose.
    for (let k = 0; k < 3; k++) wall(out, r + 0.08 + 0.09 * k, -half - 0.02, half + 0.02, y1 + 0.15 + 0.5 * k, y1 + 0.15 + 0.5 * k + tall / 3, DOOR_SEGMENTS * 2, HULL);
    for (const a of [-half, half]) wall(out, r + 0.2, a - 0.03, a + 0.03, y0, y1 + tall / 3 + 1.2, 1, DARK);     // its guide rails
    // The dispenser: a mast at the back, an arm and a deck for each pallet still on board.
    box(out, -R + 0.25, y0 + tall / 2, 0, 0.7, tall - 0.4, 2.2, MAST);
    state.inside.forEach((on, slot) => {
      if (!on) return;
      const y = floor + slot * pitch, slide = state.out === slot ? REACH : 0;
      box(out, -R / 2 + slide / 2, y - 0.14, 0, R + 0.4 + slide, 0.2, 0.6, MAST);
      if (slide) { disc(out, slide, y, 0, R, PALLET.deck_thickness_m, 24, OUT_DECK, OUT_RIM); load(out, slide, y + PALLET.deck_thickness_m, 0, slot, OUT_CARGO); }
      else { disc(out, 0, y, 0, R, PALLET.deck_thickness_m, 24, DECK, RIM); load(out, 0, y + PALLET.deck_thickness_m, 0, slot, CARGO); }
    });
    // The crane: a beam out of the head of the door, a trolley, four falls and a spreader.
    box(out, (REACH + 1.6 - 2) / 2, beamY, 0, REACH + 1.6 + 2, 0.5, 0.45, DARK);
    for (const z of [-1.4, 1.4]) box(out, r + 0.9, beamY - 0.1, z / 2 * 1.2, 2.2, 0.16, 0.16, DARK);          // stays back to the hull
    box(out, REACH, beamY - 0.42, 0, 1.6, 0.36, 1.3, STEEL);
    const hookY = state.out != null ? floor + state.out * pitch + PALLET.pitch_m : state.hook ?? beamY - 3.2;
    const spread = hookY + (state.carry || state.out != null ? 0.2 : 0);
    for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const top = [REACH + dx * 0.6, beamY - 0.6, dz * 0.5], foot = [REACH + dx * 2.4, spread + 0.12, dz * 2.4];
      const len = Math.hypot(foot[0] - top[0], foot[1] - top[1], foot[2] - top[2]), ax = [(foot[0] - top[0]) / len, (foot[1] - top[1]) / len, (foot[2] - top[2]) / len];
      const side = [ax[2], 0, -ax[0]], sl = Math.hypot(side[0], side[2]) || 1; side[0] /= sl; side[2] /= sl;
      const up = [ax[1] * side[2] - ax[2] * side[1], ax[2] * side[0] - ax[0] * side[2], ax[0] * side[1] - ax[1] * side[0]];
      out.box([(top[0] + foot[0]) / 2, (top[1] + foot[1]) / 2, (top[2] + foot[2]) / 2], [len / 2, 0.035, 0.035], [ax, side, up], STEEL);
    }
    for (const s of [-1, 1]) { box(out, REACH, spread + 0.12, s * 2.4, 5.0, 0.14, 0.14, DARK); box(out, REACH + s * 2.4, spread + 0.12, 0, 0.14, 0.14, 5.0, DARK); }
    if (state.carry) {
      // Slung under the spreader on four short slings, load and all.
      const y = spread - PALLET.load_height_m - 0.5;
      pallet(out, REACH, y, 11);
      for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) box(out, REACH + dx * 2.4, (y + spread) / 2 + 0.1, dz * 2.4, 0.05, spread - y, 0.05, STEEL);
    }
  };
  // Work lights at the head of the door, one each side.
  const lamps = [1, -1].map((s) => ({ x: Math.cos(half) * (r + 0.3), y: y1 - 0.1, z: s * Math.sin(half) * (r + 0.3), r: 0.2, color: null, power_w: 150 }));
  const open = {};
  for (const [name, state] of Object.entries(STATES)) {
    if (!state) continue;
    open[name] = finish(holed, fitted(state), lamps);
    await pause();
  }
  // From far off an open ship is the same hull with a lit slot down it.
  const farOpen = finish(low, (out) => {
    wall(out, r + 0.06, -half, half, y0, y1, 6, glow('#e9c79a', 0.8));
    wall(out, r + 0.12, -half, half, y1 + 0.2, y1 + 0.2 + tall / 3, 6, HULL);
  });
  return { bay: { ...bay, reach: REACH }, closed, open, far: finish(low), farOpen };
}
