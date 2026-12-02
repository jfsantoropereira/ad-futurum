// The real orbital launch site: two launch towers with their catching arms,
// two launch mounts over flame trenches, the tank farm and the low bunkers.
// Positions come from layout.js (the mapped site); shapes are simplified.
import * as THREE from 'three';
import { LAYOUT } from './layout.js';
import { REGION } from './region.js';
import { Batch, lit, place } from './kit.js';
import { createStack } from './starship.js';

const STEEL = '#a9b4ba', DARK = '#353e48', DARKER = '#292e36', CONCRETE = '#bdb8aa', TANK = '#e4e6de';

// Tower axes and trenches are mapped. Pad A's rebuilt mount is centred on
// its trench and Pad B's ring sits between the two mapped deck components.
const [T1, T2] = [...REGION.towers].sort((a, b) => b[0] - a[0]);
const [TR1, TR2] = [...REGION.trenches].sort((a, b) => b[0] - a[0]);
const mountA = TR1.slice(0, 2), mountB = LAYOUT.mount2.slice(0, 2);
const arm = (tower, mount) => Math.atan2(mount[1] - tower[1], mount[0] - tower[0]);
export const PADS = [
  { tower: T1, armHeading: arm(T1, mountA), mount: mountA, trench: TR1, armLen: 23, armAt: 38, armOpen: 0.13, rebuild: true },
  { tower: T2, armHeading: arm(T2, mountB), mount: mountB, trench: TR2, armLen: 30, armAt: 54, armOpen: 0.14 },
];
const DECK = 19.5;

const v = (x, y, z) => new THREE.Vector3(x, y, z);

/** One tower in its own frame: base at the origin, arms reaching along +X. */
async function tower(b, H, pad, slice) {
  const w = Math.min(pad.tower[2], pad.tower[3]) / 2 - 0.65, top = H - 7;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) b.box(1.7, top, 1.7, sx * w, 0, sz * w, DARK);
  const levels = 9, dh = top / levels;
  for (let i = 0; i < levels; i++) {
    const pause = slice(3);
    if (pause) await pause;
    const y0 = i * dh, y1 = y0 + dh;
    for (const s of [-1, 1]) {
      b.box(2 * w, 0.9, 0.9, 0, y1 - 0.9, s * w, DARK); b.box(0.9, 0.9, 2 * w, s * w, y1 - 0.9, 0, DARK);
      // Cross bracing on the three faces away from the arms; the arm face carries the rails.
      b.beam(v(-w, y0, s * w), v(w, y1, s * w), 0.55, DARKER); b.beam(v(w, y0, s * w), v(-w, y1, s * w), 0.55, DARKER);
    }
    b.beam(v(-w, y0, -w), v(-w, y1, w), 0.55, DARKER); b.beam(v(-w, y0, w), v(-w, y1, -w), 0.55, DARKER);
  }
  b.box(1.1, top, 1.1, w + 1.2, 0, -3.4, DARKER); b.box(1.1, top, 1.1, w + 1.2, 0, 3.4, DARKER); // carriage rails
  // Head: deck, the hoist house and the lightning rod.
  b.box(16, 2.2, 16, 0, top, 0, DARK);
  if (pad.rebuild) {
    b.box(9, 4.8, 11, -1.5, top + 2.2, 0, DARKER);
  } else {
    b.box(15.7, 6.2, 14.9, 0, top + 0.8, 0, '#555a60');
    b.box(16.3, 0.8, 15.4, 0, H - 0.7, 0, '#a1a8ab');
    for (let i = -2; i < 3; i++) {
      b.box(0.25, 5.6, 0.24, i * 2.9, top + 1.1, 7.49, '#6c7075');
      b.box(0.24, 5.6, 0.25, -7.93, top + 1.1, i * 2.85, '#6c7075');
    }
  }
  b.box(13, 2.2, 4, 7, top + 2.2, 0, DARK);
  b.cyl(0.25, 0.4, 9, -4, H, 4, DARKER, 6);

  // Carriage and the two catching arms ("chopsticks").
  const y = pad.armAt, L = pad.armLen, a = pad.armOpen;
  b.box(3.6, 13, 17, w + 3.4, y - 9, 0, DARK);
  for (const s of [-1, 1]) {
    const root = v(w + 5, y, s * 7.4), dir = v(Math.cos(a), 0, s * Math.sin(a));
    const tip = root.clone().addScaledVector(dir, L);
    b.beam(root, tip, 1.3, STEEL, 2.2);                                   // landing rail on top
    b.beam(root.clone().setY(y - 6.5), tip.clone().setY(y - 2.2), 1.0, DARK);  // lower chord, arm tapers to the tip
    const n = 7;
    for (let i = 0; i < n; i++) {
      const p0 = root.clone().lerp(tip, i / n), p1 = root.clone().lerp(tip, (i + 1) / n);
      const lo = (t) => y - 6.5 + 4.3 * t;
      b.beam(p0.clone().setY(i % 2 ? y - 0.7 : lo(i / n)), p1.clone().setY(i % 2 ? lo((i + 1) / n) : y - 0.7), 0.5, DARKER);
    }
  }
  // Ship quick-disconnect arm: the short swing arm that fuels the ship.
  if (!pad.rebuild) {
    const q = DECK + 72.3 + 3;
    b.beam(v(w, q, -4), v(w + 22, q, -6.2), 2.6, DARK, 3.2);
    b.box(3.2, 5, 4.2, w + 23, q - 2.5, -6.4, DARKER);
  }
}

/** Pad B's raised deck and a recessed ring over the finished trench. */
function mount(b) {
  for (const s of [-1, 1]) {
    b.box(44, DECK - 6.5, 6, 0, 0, s * 11.5, CONCRETE);
    b.box(84, 2.4, 1.2, 0, 0, s * 9.8, CONCRETE);
    b.box(15, 5.5, 17, s * 34.5, 0, 0, DARKER);
    b.box(46, 5, 8.8, 0, DECK - 6.5, s * 9.4, DARK);
    b.box(17, 5, 12, s * 14.8, DECK - 6.5, 0, DARK);
  }
  b.cyl(6.35, 6.8, 1.5, 0, DECK - 1.5, 0, STEEL, 20, true);
  b.cyl(5.3, 5.3, 0.7, 0, DECK - 2.3, 0, DARKER, 20);
  for (let i = 0; i < 12; i++) {
    const a = i / 12 * Math.PI * 2;
    b.box(1.2, 0.65, 1.25, Math.cos(a) * 6.2, DECK - 0.2, Math.sin(a) * 6.2, DARKER, -a);
  }
  for (let i = 0; i < 6; i++) {
    const a = i / 6 * Math.PI * 2 + 0.5;
    b.box(2.2, 2.2, 2.2, Math.cos(a) * 9.5, DECK - 1.5, Math.sin(a) * 9.5, DARKER);
  }
  b.box(6, 9, 6, -19, DECK - 1.5, 10, DARK);
}

/** Pad A had poured trench walls and formwork in the 25 November update. */
function trenchWorks(b, len, wide) {
  for (const side of [-1, 1]) {
    b.box(len, 1.2, 1.3, 0, 0, side * wide / 2, CONCRETE);
    b.box(len * 0.58, 4.7, 1.25, -len * 0.15, 0.7, side * (wide / 2 + 0.2), '#a69a89');
    for (let i = 0; i < 13; i++) {
      const x = -len * 0.43 + i * len * 0.046;
      b.box(0.65, 2.7, 0.58, x, 3.6, side * (wide / 2 + 0.52), '#746750');
    }
  }
  b.box(20, 2.2, 3.1, -len * 0.09, 0, -wide / 2 - 8, '#8c8070');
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

export async function createSite(slice) {
  const group = new THREE.Group();
  const steel = new Batch(), hard = new Batch(), concrete = [], trenchFloor = [];
  const lamps = [], poles = [];

  for (const pad of PADS) {
    await slice();
    const t = new Batch();
    await tower(t, pad.tower[5], pad, slice);
    steel.merge(t, place(pad.tower[0], pad.tower[1], pad.armHeading));
    const m = new Batch();
    if (pad === PADS[0]) trenchWorks(m, pad.trench[2], pad.trench[3]);
    else mount(m);
    hard.merge(m, place(pad.mount[0], pad.mount[1], pad.trench[4]));
    // Pad A's apron is mapped. Pad B retains the ground around the old
    // suborbital apron, with its launch slab bounded by the mapped trench.
    if (pad === PADS[1]) {
      const [x, n] = pad.mount;
      concrete.push([x - 65, n - 32, x - 54, n - 59, x + 37, n - 35,
        x + 55, n + 10, x + 33, n + 60, x - 43, n + 61]);
    }
    const [tx, ty, tl, tw, ta] = pad.trench, c = Math.cos(ta), s = Math.sin(ta), hl = tl / 2, hw = tw / 2 - 0.5;
    trenchFloor.push([tx - c * hl + s * hw, ty - s * hl - c * hw, tx + c * hl + s * hw, ty + s * hl - c * hw, tx + c * hl - s * hw, ty + s * hl + c * hw, tx - c * hl - s * hw, ty - s * hl + c * hw]);
    // Beacons sit on the roof. The other luminaires attach to the tower
    // braces or to physical light masts on the pad perimeter.
    const [x, n, , , , h] = pad.tower;
    const [beaconX, , beaconZ] = v(-4, 0, 4).applyMatrix4(place(x, n, pad.armHeading)).toArray();
    lamps.push([beaconX, -beaconZ, h + 9.35, '#ff5345', 1.8]);
    for (const y of [29, 60, 91, 123]) {
      const east = x - 8.9, north = n - (y === 60 ? 7.1 : 5.8);
      steel.beam(v(x - 3.8, y - 1.15, -n + 2.5), v(east, y - 0.68, -north), 0.57, STEEL);
      steel.box(1.7, 1.25, 1.1, east, y - 1.35, -north, '#8c989b');
      lamps.push([east - 0.4, north - 0.44, y, '#ffe4c6', 1.36, 46, 3.8]);
    }
    for (let i = 0; i < 4; i++) {
      const a = i / 4 * Math.PI * 2 + 0.6;
      const x = pad.mount[0] + Math.cos(a) * 51, n = pad.mount[1] + Math.sin(a) * 51;
      lamps.push([x, n, 22.05, '#ffe2bf', 1.45, 98, 3.25]);
      poles.push([x, n, 22]);
    }
  }

  await slice();
  // Tank farm. The big tanks lie on their sides in rows, as mapped; the
  // small ones stand upright.
  const tall = new Batch(), lying = [];
  for (const [x, n, len, wid, a, kind] of LAYOUT.tanks) {
    const pause = slice(3);
    if (pause) await pause;
    if (len > 12) lying.push([x, n, len, wid * 0.8, a, kind]);
    else tall.cyl(wid / 2, wid / 2, 6.5, x, 0, -n, TANK, 12).cyl(0.2, wid / 2, 0.7, x, 6.5, -n, TANK, 12);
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
    for (const f of [-0.3, 0.3]) hard.box(1.4, 1.6, d * 0.9, x + c * len * f, 0, -(n + s * len * f), CONCRETE, a);
  });
  tanks.raycast = () => {};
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
  // Dark steel needs a lot of lamp to show against a night sky.
  const steelMesh = steel.mesh(lit('#ffffff', { vertexColors: true, flood: 2.55 }));
  const hardMesh = hard.mesh(lit('#ffffff', { vertexColors: true, flood: 0.95 }));
  const tallMesh = tall.mesh(lit('#ffffff', { vertexColors: true, flood: 1.04 }));
  const shedMesh = sheds.mesh(lit('#ffffff', { vertexColors: true, flood: 0.72 }));
  for (const m of [steelMesh, hardMesh, tallMesh, shedMesh]) m.raycast = () => {};
  // Pad 2 is the active pad. A parked stack shows it in launch configuration.
  const stack = createStack(...PADS[1].mount, DECK, -2.7);
  group.add(steelMesh, hardMesh, tallMesh, shedMesh, tanks, stack);

  return { group, concrete, trenchFloor, lamps };
}
