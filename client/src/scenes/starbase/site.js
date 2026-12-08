// The orbital launch site as rebuilt for Starship V3: two finished pads, each
// a 146 m catch tower with electromechanical chopsticks and a ship
// quick-disconnect arm beside a square water-cooled launch mount over a
// bidirectional flame trench. Then the tank farm and the low bunkers.
// Positions come from layout.js and region.js (the mapped site); shapes are
// simplified from photographs.
import * as THREE from 'three';
import { LAYOUT } from './layout.js';
import { REGION } from './region.js';
import { Batch, lit, place, V } from './kit.js';
import { STARSHIP_V3, buildShipV3Geometry, buildBoosterV3Geometry } from '../../gfx/starshipV3.js';

const STEEL = '#a9b4ba', DARK = '#353e48', DARKER = '#292e36', CONCRETE = '#bdb8aa', TANK = '#e4e6de';
const MOUNT_STEEL = '#8c959b', COOLED = '#6f7a82', HOOD = '#59636b', ARMOUR = '#4a535b';

// Tower axes and trenches are mapped. Each V3 mount is centred on its trench.
// Pad 1 is the east tower; Pad 2, the west one, is the active pad.
const [T1, T2] = [...REGION.towers].sort((a, b) => b[0] - a[0]);
const [TR1, TR2] = [...REGION.trenches].sort((a, b) => b[0] - a[0]);
const heading = (from, to) => Math.atan2(to[1] - from[1], to[0] - from[0]);
const TOWER_H = 146, TOP_DECK = TOWER_H - 16, DECK = 19.5;
const ARM_Z = STARSHIP_V3.R + 1.45;   // rail centre line either side of the vehicle axis
export const PADS = [T1, T2].map((tower, i) => {
  const trench = i ? TR2 : TR1, mount = trench.slice(0, 2);
  return {
    id: i ? 'pad2' : 'pad1', tower, mount, trench,
    armHeading: heading(tower, mount), dist: Math.hypot(mount[0] - tower[0], mount[1] - tower[1]),
    w: Math.min(tower[2], tower[3]) / 2 - 0.65,
  };
});

const v = (x, y, z) => new THREE.Vector3(x, y, z);
const AXIS_Z = new THREE.Matrix4().makeRotationX(Math.PI / 2);

/** Horizontal round bar along Z (sheaves, drums) */
function drum(b, r, len, x, y, z, color, seg = 12) {
  b.add(new THREE.CylinderGeometry(r, r, len, seg), color, new THREE.Matrix4().makeTranslation(x, y, z).multiply(AXIS_Z));
}

// ---- tower ---------------------------------------------------------------
/** The static lattice in the tower's frame: base at the origin, the mount along +X. */
async function towerLattice(b, pad, slice) {
  const w = pad.w, top = TOP_DECK, levels = 15, dh = top / levels;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) b.box(1.6, top, 1.6, sx * w, 0, sz * w, DARK);
  for (let i = 0; i < levels; i++) {
    const pause = slice(3);
    if (pause) await pause;
    const y0 = i * dh, y1 = y0 + dh, ym = (y0 + y1) / 2;
    for (const s of [-1, 1]) {
      b.box(2 * w, 0.8, 0.8, 0, y1 - 0.8, s * w, DARK); b.box(0.8, 0.8, 2 * w, s * w, y1 - 0.8, 0, DARK);
      // X bracing on the sides; the front (+X) carries the carriage rails.
      b.beam(v(-w, y0, s * w), v(w, y1, s * w), 0.5, DARKER); b.beam(v(w, y0, s * w), v(-w, y1, s * w), 0.5, DARKER);
    }
    // Back face: K bracing to a mid-height strut.
    b.beam(v(-w, y0, -w), v(-w, ym, 0), 0.5, DARKER); b.beam(v(-w, y0, w), v(-w, ym, 0), 0.5, DARKER);
    b.beam(v(-w, ym, 0), v(-w, y1, -w), 0.5, DARKER); b.beam(v(-w, ym, 0), v(-w, y1, w), 0.5, DARKER);
    b.box(0.5, 0.5, 2 * w, -w, ym - 0.25, 0, DARKER);
    // Front face: light horizontal ties between the rails only.
    b.box(0.5, 0.5, 2 * w, w, ym - 0.25, 0, DARKER);
    if (i % 3 === 1) b.box(2 * w - 1.6, 0.3, 2 * w - 1.6, 0, y1 - 1.1, 0, '#3c454f');   // service platform
  }
  // Carriage guide rails on the front face, tied back to the corner columns.
  for (const s of [-1, 1]) {
    b.box(0.9, top, 1.1, w + 1.05, 0, s * (w - 1.3), '#4b5560');
    for (let y = 6; y < top; y += 13) b.box(1.2, 0.5, 0.6, w + 0.5, y, s * (w - 1.3), DARKER);
  }
  // Stair and lift shaft on the back face.
  b.box(2.6, top + 1.5, 3.2, -w - 1.6, 0, -w + 2.2, '#454e58');
  for (let y = 4; y < top; y += 8.4) b.box(2.8, 0.25, 3.4, -w - 1.6, y, -w + 2.2, '#5c6670');
  // Head: deck, hoist house with roof, sheave beam over the rails, mast.
  const deckW = 2 * w + 4;
  b.box(deckW, 1.6, deckW, 0, top, 0, DARK);
  b.box(deckW + 0.4, 0.4, deckW + 0.4, 0, top + 1.6, 0, '#5e6872');
  b.box(11, 7.4, 12, -1.6, top + 2.0, 0, '#4a535c');
  b.box(11.6, 0.6, 12.6, -1.6, top + 9.4, 0, '#6d7780');
  for (let i = 0; i < 5; i++) b.box(0.25, 5.0, 1.5, -7.15, top + 3, -4.8 + i * 2.4, '#3b434b');   // louvres
  for (const y of [top + 4.2, top + 6.8]) for (const s of [-1, 1]) b.box(11.1, 0.22, 0.22, -1.6, y, s * 6.05, '#5a636c');
  b.box(5.2, 2.4, 2 * w + 1.2, w + 1.4, top + 1.6, 0, DARK);              // sheave beam
  for (const s of [-1, 1]) {
    drum(b, 1.25, 0.9, w + 2.4, top + 4.4, s * (w - 1.3), '#7f8a93', 14);
    drum(b, 0.45, 1.5, w + 2.4, top + 4.4, s * (w - 1.3), DARKER, 8);
    b.box(0.5, 2.8, 0.4, w + 2.4, top + 3.2, s * (w - 1.3) + 0.65, DARK);
    b.box(0.5, 2.8, 0.4, w + 2.4, top + 3.2, s * (w - 1.3) - 0.65, DARK);
  }
  // Counterweight guides inside the core.
  for (const s of [-1, 1]) b.box(0.4, top, 0.4, -0.8, 0, s * 2.2, '#2f353d');
  // Lightning mast and the beacon brackets.
  b.cyl(0.18, 0.42, TOWER_H - top - 10, -4, top + 10, 4, DARKER, 6);
  b.cyl(0.05, 0.18, 2.2, -4, TOWER_H - 0.6, 4, DARKER, 4);
  for (const [x, z] of [[w + 2, w + 2], [w + 2, -w - 2], [-w - 2, w + 2], [-w - 2, -w - 2]]) b.box(0.7, 0.7, 0.7, x, top + 1.6, z, '#8a2e2a');
}

/** Carriage and the two chopsticks, in the carriage frame (y = 0 is the top of the rails). */
function chopsticks(pad, material) {
  const w = pad.w, group = new THREE.Group();
  group.name = `${pad.id} chopsticks`;
  const c = new Batch(), front = w + 1.9, depth = 2 * w + 5.0;
  // Carriage: a box truss that wraps the front and both sides of the tower.
  for (const yy of [-10.5, -0.6]) {
    c.box(1.8, 1.2, depth, front, yy, 0, '#3e4852');
    for (const s of [-1, 1]) c.box(2 * w + 2.4, 1.0, 0.9, 0.2, yy + 0.1, s * (w + 1.25), '#3e4852');
  }
  for (const s of [-1, 1]) {
    for (const z of [s * (depth / 2 - 0.6), s * (w - 1.3) * 0.2]) c.box(1.2, 10.4, 1.2, front, -10.5, z, DARK);
    c.beam(v(front + 0.2, -10, s * 0.4), v(front + 0.2, -0.6, s * (depth / 2 - 0.8)), 0.6, DARKER);
    c.beam(v(-w + 0.6, -10, s * (w + 1.25)), v(w + 1, -0.6, s * (w + 1.25)), 0.55, DARKER);
    c.box(0.9, 10.4, 0.9, -w + 0.6, -10.5, s * (w + 1.25), DARK);
    // Rail shoes round the guide rails.
    c.box(1.8, 2.4, 2.0, w + 1.05, -2.8, s * (w - 1.3), '#2c3239');
    c.box(1.8, 2.4, 2.0, w + 1.05, -10.4, s * (w - 1.3), '#2c3239');
    // Hinge posts for the arms.
    c.cyl(0.85, 0.85, 11.2, front + 1.2, -10.8, s * ARM_Z, '#4f5a64', 10);
    c.box(1.6, 1.0, 2.6, front + 0.5, -10.8, s * ARM_Z, DARK);
    c.box(1.6, 1.0, 2.6, front + 0.5, -0.4, s * ARM_Z, DARK);
    // Actuator anchor brackets.
    c.box(1.4, 1.6, 1.4, front + 0.4, -5.2, s * (ARM_Z + 3.6), DARK);
  }
  // Drive house on top of the carriage.
  c.box(4.0, 2.2, depth - 3, front - 0.6, 0.6, 0, '#56606a');
  const carriage = new THREE.Mesh(c.geometry(), material);
  carriage.name = 'carriage'; group.add(carriage);

  // The arms: tapered trusses, a catch rail with shock-absorber pads on top.
  const pivotX = front + 1.2, L = pad.dist - pivotX + 5.5, centre = pad.dist - pivotX;
  const arms = [], actuators = [];
  for (const s of [-1, 1]) {
    const a = new Batch(), hw = (x) => 1.1 - 0.45 * x / L, low = (x) => -6.2 + 4.0 * x / L;
    // Top chord (the catch rail) and lower chord, both tapering to the tip.
    const n = 8;
    for (let i = 0; i < n; i++) {
      const x0 = i * L / n, x1 = (i + 1) * L / n;
      a.beam(v(x0, -0.45, 0), v(x1, -0.45, 0), 0.9, '#4c5761', 2 * hw((x0 + x1) / 2));
      a.beam(v(x0, low(x0), 0), v(x1, low(x1), 0), 0.8, DARK, 1.6 * hw((x0 + x1) / 2));
      // Side frames: posts and alternating diagonals on both faces.
      for (const f of [-1, 1]) {
        const z0 = f * (hw(x0) - 0.15), z1 = f * (hw(x1) - 0.15);
        a.beam(v(x0, low(x0), z0), v(x0, -0.9, z0), 0.35, DARKER);
        a.beam(i % 2 ? v(x0, low(x0), z0) : v(x0, -0.9, z0), i % 2 ? v(x1, -0.9, z1) : v(x1, low(x1), z1), 0.3, DARKER);
      }
    }
    a.box(0.5, Math.abs(low(L)) - 0.4, 2 * hw(L) - 0.2, L - 0.25, low(L), 0, DARK);
    // Catch rail on the inner top edge, and pads where the vehicle sits.
    a.box(L - 2, 0.32, 0.55, (L + 2) / 2 - 0.5, -0.02, -s * (hw(L / 2) - 0.3), '#8f9aa1');
    a.box(2.6, 0.5, 1.3, centre, -0.05, -s * 0.25, '#c08a3e');
    // Root fitting round the hinge post.
    a.box(2.6, 7.0, 2.4, 0.6, -6.8, 0, '#3e4852');
    const arm = new THREE.Group(); arm.name = s < 0 ? 'chopstick port' : 'chopstick stbd';
    arm.position.set(pivotX, 0, s * ARM_Z);
    const mesh = new THREE.Mesh(a.geometry(), material); mesh.name = 'arm'; arm.add(mesh);
    group.add(arm); arms.push({ arm, s });
    const act = new Batch(); act.box(1, 0.55, 0.55, 0.5, -0.275, 0, '#9aa5ab'); act.box(0.5, 0.75, 0.75, 0.25, -0.375, 0, DARK);
    const actuator = new THREE.Mesh(act.geometry(), material); actuator.name = 'push arm'; group.add(actuator);
    actuators.push({ mesh: actuator, s, from: v(front + 1.1, -4.4, s * (ARM_Z + 3.6)), at: 7.5 });
  }
  const tip = new THREE.Vector3();
  function setOpen(open) {
    for (const { arm, s } of arms) arm.rotation.y = -s * open;
    for (const a of actuators) {
      const yaw = -a.s * open;
      tip.set(pivotX + Math.cos(yaw) * a.at, -4.4, a.s * ARM_Z - Math.sin(yaw) * a.at);
      const d = tip.clone().sub(a.from), len = d.length();
      a.mesh.position.copy(a.from);
      a.mesh.rotation.set(0, Math.atan2(-d.z, d.x), 0);
      a.mesh.scale.set(len, 1, 1);
    }
  }
  return { group, setOpen, length: L };
}

/** Cables from the sheaves to a moving part, drawn as unit-height bars stretched each frame. */
function cables(points, material) {
  const b = new Batch();
  for (const [x, z] of points) b.box(0.16, 1, 0.16, x, 0, z, '#20252b');
  const m = new THREE.Mesh(b.geometry(), material);
  m.name = 'cables';
  return m;
}

/** Ship quick-disconnect arm in its own frame: hinge at the origin, reaching along +X. */
function sqdArm(length, material) {
  const b = new Batch(), L = length - 2.6;
  b.cyl(1.0, 1.0, 11, 0, -6.5, 0, '#4f5a64', 12);                 // swing hinge drum
  for (const y of [-6.5, -0.2, 3.8]) b.cyl(1.35, 1.35, 0.7, 0, y, 0, DARK, 12);
  for (const [y, z] of [[1.45, 1.2], [1.45, -1.2], [-1.45, 1.2], [-1.45, -1.2]]) b.beam(v(0.8, y, z), v(L, y, z), 0.42, DARK);
  const n = 7;
  for (let i = 0; i < n; i++) {
    const x0 = 0.8 + i * (L - 0.8) / n, x1 = 0.8 + (i + 1) * (L - 0.8) / n;
    for (const z of [-1.2, 1.2]) {
      b.beam(v(x0, -1.45, z), v(x0, 1.45, z), 0.3, DARKER);
      b.beam(i % 2 ? v(x0, -1.45, z) : v(x0, 1.45, z), i % 2 ? v(x1, 1.45, z) : v(x1, -1.45, z), 0.26, DARKER);
    }
    b.beam(v(x0, 1.45, -1.2), v(x1, 1.45, 1.2), 0.24, DARKER);
  }
  b.box(L - 0.8, 0.18, 2.2, (L + 0.8) / 2, 1.6, 0, '#5c6670');           // walkway
  for (const z of [-0.6, 0.6]) b.beam(v(0.8, -1.9, z), v(L, -1.9, z), 0.5, '#9aa3a9');   // LOX and methane lines
  b.beam(v(0.8, -2.5, 0), v(L, -2.5, 0), 0.32, '#c08a3e');
  // Umbilical hood: a box that closes over the ship's QD plate.
  b.box(2.6, 4.4, 3.4, L + 1.3, -2.4, 0, HOOD);
  b.box(0.3, 3.4, 2.6, L + 2.45, -1.9, 0, '#2a3036');
  b.box(1.2, 0.8, 3.8, L + 0.6, 2.0, 0, DARK);
  const m = new THREE.Mesh(b.geometry(), material);
  m.name = 'sqd arm';
  return m;
}

// ---- launch mount ---------------------------------------------------------
/** Square V3 launch mount over a bidirectional trench, in its own frame (+X along the trench). */
function launchMount(b, pad, bunkerSide) {
  const [, , len, wide] = pad.trench, hw = wide / 2, half = 13.5, base = DECK - 3.2;
  // Piers carry the table; long low walls line the rest of the trench.
  for (const s of [-1, 1]) {
    b.box(2 * half - 1, base, 7, 0, 0, s * (hw + 3.5), CONCRETE);
    b.box(2 * half - 1, 0.6, 0.6, 0, base - 0.6, s * (hw + 7.3), '#a59f90');
    b.box(2 * half - 1, base, 0.35, 0, 0, s * (hw - 0.17), COOLED);                    // water-cooled steel lining
    for (let x = -12; x <= 12; x += 3) b.box(0.25, base, 0.25, x, 0, s * (hw - 0.45), '#5c666e');
    for (const e of [-1, 1]) {
      const x0 = e * half, x1 = e * len / 2, l = Math.abs(x1 - x0), xm = (x0 + x1) / 2;
      b.box(l, 5.2, 4, xm, 0, s * (hw + 2), CONCRETE);
      b.box(l, 3.4, 0.3, xm, 0, s * (hw - 0.15), COOLED);
      // Sloped berm outside the wall.
      const berm = new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(3.6, 0), new THREE.Vector2(0, 5.2)]);
      const g = new THREE.ExtrudeGeometry(berm, { depth: l, bevelEnabled: false });
      b.add(g, '#b3ad9e', new THREE.Matrix4().makeTranslation(xm, 0, s * (hw + 4)).multiply(new THREE.Matrix4().makeRotationY(s > 0 ? -Math.PI / 2 : Math.PI / 2)).multiply(new THREE.Matrix4().makeTranslation(0, 0, -l / 2)));
    }
  }
  // Flame diverter: a steel wedge under the mount turning the plume both ways.
  const wedge = new THREE.Shape([new THREE.Vector2(-15, 0), new THREE.Vector2(15, 0), new THREE.Vector2(0.8, 7.8), new THREE.Vector2(-0.8, 7.8)]);
  b.add(new THREE.ExtrudeGeometry(wedge, { depth: wide - 0.8, bevelEnabled: false }), '#4f565d', new THREE.Matrix4().makeTranslation(0, 0.05, -(wide - 0.8) / 2));
  for (let x = -12; x <= 12; x += 4) if (Math.abs(x) > 1) b.box(0.5, 0.35, wide - 0.9, x, Math.max(0.1, 7.8 * (1 - Math.abs(x) / 15) - 0.25), 0, '#3b4148');
  // Table: one square steel deck with the exhaust hole.
  const deck = new THREE.Shape([new THREE.Vector2(-half, -half), new THREE.Vector2(half, -half), new THREE.Vector2(half, half), new THREE.Vector2(-half, half)]);
  deck.holes.push(new THREE.Path().absarc(0, 0, 5.3, 0, Math.PI * 2, true));
  b.add(new THREE.ExtrudeGeometry(deck, { depth: 3.2, bevelEnabled: false, curveSegments: 20 }), MOUNT_STEEL, new THREE.Matrix4().makeTranslation(0, base, 0).multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2)));
  const ring = new THREE.Shape(); ring.absarc(0, 0, 7.2, 0, Math.PI * 2, false);
  ring.holes.push(new THREE.Path().absarc(0, 0, 5.3, 0, Math.PI * 2, true));
  b.add(new THREE.ExtrudeGeometry(ring, { depth: 0.3, bevelEnabled: false, curveSegments: 20 }), '#5d666e', new THREE.Matrix4().makeTranslation(0, DECK, 0).multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2)));
  // Deluge ring main round the table edge, with risers.
  for (const s of [-1, 1]) {
    b.beam(v(-half + 0.6, DECK + 0.4, s * (half - 0.6)), v(half - 0.6, DECK + 0.4, s * (half - 0.6)), 0.7, '#9aa3a9');
    b.beam(v(s * (half - 0.6), DECK + 0.4, -half + 0.6), v(s * (half - 0.6), DECK + 0.4, half - 0.6), 0.7, '#9aa3a9');
    for (const e of [-1, 1]) {
      b.box(0.7, DECK + 0.75 - base, 0.7, e * (half - 0.6), base, s * (half + 0.5), '#9aa3a9');
      b.beam(v(e * (half - 0.6), DECK + 0.4, s * (half - 0.6)), v(e * (half - 0.6), DECK + 0.4, s * (half + 0.5)), 0.7, '#9aa3a9');
    }
  }
  // Twenty armoured hold-down clamps round the hole.
  for (let i = 0; i < 20; i++) {
    const a = (i + 0.5) / 20 * Math.PI * 2, c = Math.cos(a), sn = Math.sin(a), rot = -a;
    b.box(1.35, 2.0, 0.9, c * 5.4, DECK + 0.3, sn * 5.4, ARMOUR, rot);
    b.box(0.5, 0.35, 0.7, c * 4.9, DECK + 2.15, sn * 4.9, '#2a2f35', rot);       // the hook over the booster's skirt
    b.box(1.6, 0.35, 1.05, c * 5.55, DECK + 2.3, sn * 5.55, '#6b747c', rot);      // armour cap
  }
  // Booster quick disconnects: LOX on one side, methane on the other.
  for (const s of [-1, 1]) {
    b.box(2.4, 3.6, 3.2, 0, DECK + 0.3, s * 8.4, HOOD);
    b.box(2.0, 0.6, 2.6, 0, DECK + 3.9, s * 8.2, '#7a848c');
    b.box(0.6, 2.2, 1.6, 0, DECK + 0.8, s * 6.8, '#2f353b');
    for (const dx of [-0.7, 0.7]) {
      // Feed lines: across the deck, down to the pier top, out and down its face.
      const c = s > 0 ? '#9aa3a9' : '#c4c9cc', y = DECK + 0.6;
      b.beam(v(dx, y, s * 10), v(dx, y, s * (half + 0.4)), 0.5, c);
      b.box(0.5, y - base + 0.25, 0.5, dx, base, s * (half + 0.4), c);
      b.beam(v(dx, base + 0.3, s * (half + 0.4)), v(dx, base + 0.3, s * (hw + 7.4)), 0.5, c);
      b.box(0.5, base + 0.55, 0.5, dx, 0, s * (hw + 7.4), c);
    }
  }
  // Hardened valve bunker built into the side away from the tower.
  const z0 = bunkerSide * (hw + 7 + 4.5);
  b.box(16, 6.5, 9, -3, 0, z0, '#a9a497');
  b.box(16.6, 0.8, 9.6, -3, 6.5, z0, '#8d8a80');
  b.box(3.2, 3.6, 0.35, -6, 0, z0 + bunkerSide * 4.6, '#4a5158');
  b.box(2.0, 1.4, 0.35, 1.5, 3.0, z0 + bunkerSide * 4.6, '#3e454c');
}

// ---- a pad --------------------------------------------------------------
async function buildPad(pad, slice, material) {
  const [tx, tn] = pad.tower, w = pad.w;
  const group = new THREE.Group(); group.name = pad.id;
  group.position.copy(V(tx, tn, 0)); group.rotation.y = pad.armHeading;
  const lattice = new Batch();
  await towerLattice(lattice, pad, slice);

  const chop = chopsticks(pad, material);
  group.add(chop.group);
  const sheaves = [-1, 1].flatMap((s) => [[w + 2.4, s * (w - 1.3) + 0.35], [w + 2.4, s * (w - 1.3) - 0.35]]);
  const carriageCables = cables(sheaves, material);
  // Counterweight in the core, hung from its own short cables.
  const weight = new Batch(); weight.box(3.0, 7.5, 3.6, -0.8, 0, 0, '#2b3036'); weight.box(3.4, 0.6, 4.0, -0.8, 7.5, 0, '#454c54');
  for (const z of [-0.6, 0.6]) weight.box(0.16, 12, 0.16, -0.8, 8.1, z, '#20252b');
  const counterweight = new THREE.Mesh(weight.geometry(), material); counterweight.name = 'counterweight';
  group.add(carriageCables, counterweight);
  const sheaveY = TOP_DECK + 3.4;

  // SQD arm on the side of the tower, swinging in to the ship's lee.
  const hinge = v(w - 0.4, DECK + STARSHIP_V3.BOOSTER_H + 6.0, -(w + 2.8));
  const shipFace = v(pad.dist - STARSHIP_V3.R - 0.05, hinge.y, 0);
  const reach = new THREE.Vector3().subVectors(shipFace, hinge);
  const sqdGroup = new THREE.Group(); sqdGroup.name = `${pad.id} sqd arm`;
  sqdGroup.position.copy(hinge);
  sqdGroup.add(sqdArm(Math.hypot(reach.x, reach.z), material));
  lattice.box(3.4, 1.2, 3.0, w - 0.4, hinge.y - 7.2, -(w + 1.6), DARK).box(3.4, 1.2, 3.0, w - 0.4, hinge.y + 4.2, -(w + 1.6), DARK);
  const towerMesh = new THREE.Mesh(lattice.geometry(), material); towerMesh.name = 'tower';
  group.add(towerMesh, sqdGroup);
  const attached = Math.atan2(-reach.z, reach.x), retracted = 1.32;

  const desc = {
    id: pad.id,
    mountWorld: V(pad.mount[0], pad.mount[1], DECK),
    towerWorld: V(tx, tn, 0),
    armHeading: pad.armHeading,
    trenchHeading: pad.trench[4],
    deckY: DECK,
    // Rails at this height catch a booster hovering 6 m above the deck.
    catchY: DECK + 6 + STARSHIP_V3.BOOSTER_CATCH_Y,
    chopsticksGroup: chop.group,
    sqdArmGroup: sqdGroup,
    stackGroup: null,
    group,
    setChopsticks(y, openRad = 0.3) {
      const yy = Math.min(TOP_DECK - 3, Math.max(12, y));
      chop.group.position.y = yy;
      chop.setOpen(openRad);
      carriageCables.position.y = yy + 2.8; carriageCables.scale.y = Math.max(0.1, sheaveY - yy - 2.8);
      const cw = Math.min(TOP_DECK - 10, Math.max(2, TOP_DECK - yy + 4));
      counterweight.position.y = cw;
    },
    setSqdRetract(t) {
      const k = Math.min(1, Math.max(0, t)), e = k * k * (3 - 2 * k);
      sqdGroup.rotation.y = attached + (retracted - attached) * e;
    },
  };
  return desc;
}

function starhopper(batch) {
  const [x, n, , , heading, h] = REGION.hopper[0];
  const hopper = new Batch();
  hopper.cyl(4.5, 4.5, h * 0.64, 0, 3.1, 0, STEEL, 14);
  hopper.cyl(0.75, 4.5, h * 0.36 - 3.1, 0, 3.1 + h * 0.64, 0, STEEL, 14);
  for (let i = 0; i < 3; i++) {
    const a = i / 3 * Math.PI * 2;
    const x = Math.cos(a), z = Math.sin(a);
    hopper.beam(v(x * 4.2, 9, z * 4.2), v(x * 7.5, 0.5, z * 7.5), 1.2, DARK);
    hopper.box(2.4, 0.55, 2.4, x * 7.5, 0, z * 7.5, CONCRETE);
  }
  batch.merge(hopper, place(x, n, heading));
}

/** Pipe racks along the ends of each row of lying tanks, with drops to every tank. */
function pipeRacks(b, lying) {
  const rows = [];
  for (const t of [...lying].sort((a, b2) => a[0] - b2[0])) {
    const row = rows.find((r) => Math.abs(r.a - t[4]) < 0.06 && Math.hypot(r.last[0] - t[0], r.last[1] - t[1]) < 11);
    if (row) { row.items.push(t); row.last = t; } else rows.push({ a: t[4], items: [t], last: t });
  }
  for (const { a, items } of rows) {
    if (items.length < 2) continue;
    const c = Math.cos(a), s = Math.sin(a);
    // The rack runs past the south ends, square to the tanks.
    const ends = items.map(([x, n, len]) => [x - c * (len / 2 + 3.2), n - s * (len / 2 + 3.2), x - c * len / 2, n - s * len / 2]);
    const p0 = ends[0], p1 = ends[ends.length - 1];
    const ax = p1[0] - p0[0], an = p1[1] - p0[1], L = Math.hypot(ax, an) + 6, ux = ax / (L - 6 || 1), un = an / (L - 6 || 1);
    const s0 = [p0[0] - ux * 3, p0[1] - un * 3], s1 = [p1[0] + ux * 3, p1[1] + un * 3];
    for (const h of [4.6, 5.3]) b.beam(v(s0[0], h, -s0[1]), v(s1[0], h, -s1[1]), 0.45, h > 5 ? '#9aa3a9' : '#c4c9cc', 0.9);
    for (let k = 0; k <= L; k += 7) {
      const x = s0[0] + ux * k, n = s0[1] + un * k;
      b.box(0.35, 5.0, 0.35, x, 0, -n, '#5b646c').box(2.0, 0.3, 0.35, x, 4.2, -n, '#5b646c', a);
    }
    for (const [x0, n0, x1, n1] of ends) b.beam(v(x1, 2.2, -n1), v(x0, 4.6, -n0), 0.3, '#c4c9cc');
  }
}

export async function createSite(slice) {
  const group = new THREE.Group();
  const hard = new Batch(), concrete = [], trenchFloor = [];
  const lamps = [], poles = [];
  // Dark steel needs a lot of lamp to show against a night sky.
  const steelMat = lit('#ffffff', { vertexColors: true, flood: 2.55 });
  const pads = [];

  for (const pad of PADS) {
    await slice();
    const desc = await buildPad(pad, slice, steelMat);
    group.add(desc.group);
    pads.push(desc);
    // Mount frame: +X along the trench. The bunker goes on the side away from the tower.
    const [mx, mn] = pad.mount, th = pad.trench[4];
    const rel = pad.armHeading + Math.PI - th, towerSide = Math.sign(-Math.sin(rel)) || 1;
    const m = new Batch();
    launchMount(m, pad, -towerSide);
    hard.merge(m, place(mx, mn, th));
    // Pad 1's apron is mapped. Pad 2 keeps the ground of the old suborbital apron.
    if (pad === PADS[1]) {
      concrete.push([mx - 65, mn - 32, mx - 54, mn - 59, mx + 37, mn - 35,
        mx + 55, mn + 10, mx + 33, mn + 60, mx - 43, mn + 61]);
    }
    const [tx, ty, tl, tw, ta] = pad.trench, c = Math.cos(ta), s = Math.sin(ta), hl = tl / 2, hw = tw / 2 - 0.5;
    trenchFloor.push([tx - c * hl + s * hw, ty - s * hl - c * hw, tx + c * hl + s * hw, ty + s * hl - c * hw, tx + c * hl - s * hw, ty + s * hl + c * hw, tx - c * hl - s * hw, ty - s * hl + c * hw]);
    // Beacons on the mast and the head; the other luminaires hang on the
    // tower braces or stand on masts round the pad.
    const [x, n] = pad.tower, frame = place(x, n, pad.armHeading), w = pad.w;
    const at = (lx, lz) => { const p = v(lx, 0, lz).applyMatrix4(frame); return [p.x, -p.z]; };
    lamps.push([...at(-4, 4), TOWER_H + 0.6, '#ff5345', 1.9]);
    for (const [lx, lz] of [[w + 2, w + 2], [w + 2, -w - 2], [-w - 2, w + 2], [-w - 2, -w - 2]]) lamps.push([...at(lx, lz), TOP_DECK + 2.4, '#ff5345', 1.2]);
    for (const y of [29, 60, 91, 123]) {
      const p = v(-w - 1.2, y, w + 3.4).applyMatrix4(frame), q = v(-w + 0.2, y - 1.1, w - 0.2).applyMatrix4(frame);
      hard.beam(q, p, 0.57, STEEL);
      hard.box(1.7, 1.25, 1.1, p.x, y - 1.35, p.z, '#8c989b');
      lamps.push([p.x, -p.z - 0.4, y, '#ffe4c6', 1.36, 46, 3.8]);
    }
    // Floodlights on the tower front, aimed across at the stack.
    for (const [y, lz] of [[98, w], [132, -w]]) {
      const [fx, fn] = at(w + 2.2, lz);
      const p = v(w + 2.0, 0, lz).applyMatrix4(frame);
      hard.box(1.4, 1.0, 1.0, p.x, y - 0.5, p.z, '#8c989b', pad.armHeading);
      lamps.push([fx, fn, y, '#ffe4c6', 1.3, 52, 3.4]);
    }
    for (let i = 0; i < 4; i++) {
      const a = i / 4 * Math.PI * 2 + 0.6;
      const lx = mx + Math.cos(a) * 51, ln = mn + Math.sin(a) * 51;
      lamps.push([lx, ln, 22.05, '#ffe2bf', 1.45, 98, 3.25]);
      poles.push([lx, ln, 22]);
    }
    // Deck lights on the mount, low and warm.
    lamps.push([mx, mn, DECK + 6, '#ffd9ad', 1.0, 40, 1.6]);
  }

  // Pad 2 is the active pad: a full stack stands on it, chopsticks parked
  // below the grid fins and the SQD arm on the ship. Pad 1 waits for the
  // next tanker with its arms raised and open.
  {
    const stack = new THREE.Group(); stack.name = 'pad2 stack';
    const geo = buildBoosterV3Geometry({ lod: 'hero', frost: true });
    const ship = buildShipV3Geometry({ lod: 'hero', variant: 'cargo' }).translate(0, STARSHIP_V3.BOOSTER_H, 0);
    const mesh = new THREE.Mesh(mergeTwo(geo, ship), lit('#ffffff', { vertexColors: true, flood: 1 }));
    mesh.name = 'stack'; mesh.raycast = () => {};
    stack.add(mesh);
    const p2 = pads[1];
    stack.position.copy(p2.mountWorld);
    stack.rotation.y = p2.armHeading + Math.PI / 2;     // tiles face away from the tower
    group.add(stack);
    p2.stackGroup = stack;
    p2.setChopsticks(DECK + 46, 0.42);
    p2.setSqdRetract(0);
    pads[0].setChopsticks(pads[0].catchY + 14, 0.55);
    pads[0].setSqdRetract(1);
  }

  await slice();
  // Tank farm. The big tanks lie on their sides in rows on steel saddles, as
  // mapped; the small ones stand upright.
  const tall = new Batch(), lying = [];
  for (const [x, n, len, wid, a, kind] of LAYOUT.tanks) {
    const pause = slice(3);
    if (pause) await pause;
    if (len > 12) lying.push([x, n, len, wid * 0.8, a, kind]);
    else {
      tall.cyl(wid / 2, wid / 2, 6.5, x, 0.8, -n, TANK, 12).cyl(0.2, wid / 2, 0.7, x, 7.3, -n, TANK, 12);
      tall.cyl(wid / 2 + 0.1, wid / 2 + 0.1, 0.8, x, 0, -n, '#9ea6aa', 12);
    }
  }
  const cap = new THREE.CapsuleGeometry(0.5, 9.5, 3, 10); cap.rotateZ(Math.PI / 2); // unit tank along X: 10.5 long, 1 across, like the real ones
  const tanks = new THREE.InstancedMesh(cap, lit('#ffffff', { flood: 1.04 }), lying.length);
  const mat = new THREE.Matrix4(), col = new THREE.Color(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  const tint = { lox: TANK, ch4: TANK, n2: '#e3e6e6', h2o: '#b9c7cc', aux: TANK };
  lying.forEach(([x, n, len, d, a, kind], i) => {
    q.setFromAxisAngle(up, a);
    mat.compose(new THREE.Vector3(x, d / 2 + 1.4, -n), q, new THREE.Vector3(len / 10.5, d, d));
    tanks.setMatrixAt(i, mat); tanks.setColorAt(i, col.set(tint[kind]));
    const c = Math.cos(a), s = Math.sin(a);
    for (const f of [-0.32, 0, 0.32]) {
      const sx = x + c * len * f, sn = n + s * len * f;
      hard.box(1.2, 1.0, d * 0.92, sx, 0, -sn, CONCRETE, a);
      hard.box(0.6, 0.9, d * 0.82, sx, 1.0, -sn, '#7d878e', a);
    }
  });
  tanks.raycast = () => {};
  pipeRacks(hard, lying);
  // Deluge water: a pump house at the head of the water tank rows and the main to Pad 2.
  {
    const px = -201, pn = 50, b = hard;
    b.box(16, 5.2, 9, px, 0, -pn, '#b4b2a6', 1.31).box(16.6, 0.5, 9.6, px, 5.2, -pn, '#8f8d84', 1.31);
    for (let i = 0; i < 4; i++) b.cyl(0.8, 0.8, 2.2, px - 6 + i * 4, 0, -pn + 7.5, '#5f7b8c', 10);
    const [mx, mn] = PADS[1].mount;
    b.beam(v(px, 1.0, -pn + 7.5), v(mx + 20, 1.0, -(mn + 12)), 1.4, '#7e8a92');
    b.beam(v(mx + 20, 1.0, -(mn + 12)), v(mx + 8, 1.0, -(mn + 3)), 1.4, '#7e8a92');
  }
  for (let x = -55; x <= 142; x += 39) {
    const n = 66 - x * 0.22;
    lamps.push([x, n, 15.1, '#ffe2b7', 1.16, 67, 3.1]); poles.push([x, n, 15]);
  }

  for (const [x, n] of [[-578, 28], [-383, 150]]) {
    lamps.push([x, n, 9.1, '#ffd5a1', 0.92, 34, 1.55]);
    poles.push([x, n, 9]);
  }

  await slice();
  // Bunkers and equipment sheds.
  const sheds = new Batch();
  for (const [x, n, w, d, a, h, name] of LAYOUT.buildings) {
    if (!name && !h && x > -100 && x < -50 && n < -50) continue;
    sheds.box(w, h || 5, d, x, 0, -n, CONCRETE, a);
  }
  for (const wall of LAYOUT.walls) for (let i = 0; i < wall.length - 2; i += 2) sheds.beam(v(wall[i], 2.75, -wall[i + 1]), v(wall[i + 2], 2.75, -wall[i + 3]), 5.5, CONCRETE, 0.8);
  starhopper(sheds);
  for (const [x, n, h] of poles) {
    hard.box(0.48, h, 0.48, x, 0, -n, DARK);
    hard.box(2, 0.52, 0.8, x, h - 0.26, -n, STEEL);
  }

  await slice();
  const hardMesh = hard.mesh(lit('#ffffff', { vertexColors: true, flood: 0.95 }));
  const tallMesh = tall.mesh(lit('#ffffff', { vertexColors: true, flood: 1.04 }));
  const shedMesh = sheds.mesh(lit('#ffffff', { vertexColors: true, flood: 0.72 }));
  group.add(hardMesh, tallMesh, shedMesh, tanks);
  group.traverse((o) => { if (o.isMesh) o.raycast = () => {}; });

  return { group, concrete, trenchFloor, lamps, pads };
}

function mergeTwo(a, b) {
  const out = new Batch(); out.add(a); out.add(b);
  a.dispose(); b.dispose();
  return out.geometry();
}
