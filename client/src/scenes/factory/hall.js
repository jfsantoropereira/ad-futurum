// The Mars Factory hall at Starbase: a big calm interior, a floor that shows
// scale, a person for reference and the build stand under the lamps.
//
// Depth: every surface here is a real distance from its neighbours (no decal
// a few millimetres over the floor, no wall band laid over a wall), and the
// camera's near plane follows the zoom (index.js), so nothing far away can
// fight for the same depth value and shimmer. The hangar door is a hole cut
// in the end wall; the sky behind it is drawn first and never depth-tested,
// so on a 16-bit depth buffer (some phones) wall and sky never compete.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { toon, glow } from '../../gfx/toon.js';
import { KEY_DIR } from './look.js';

export const HALL = { L: 460, W: 340, H: 96 };
export const STAND_H = 0.16;
export const COLORS = {
  wall: '#4c4e58',
  wallLow: '#393a43',
  column: '#525867',
  floor: '#6a625a',
  line: '#f4efe6',
  person: '#8ea4ba',
  stand: '#8b8781',
  standRim: '#3b3d45',
};

const CRANE_COLORS = {
  column: '#4c5260',
  columnDark: '#393d47',
  plinth: '#3c3f46',
  girder: '#464c5a',
  rail: '#8d939c',
  ochre: '#c98c36',
  ochreDark: '#a67028',
  slate: '#3f4450',
  steel: '#686f7c',
  cable: '#2d3138',
  beacon: '#ffbe55',
};

const CRANE_CFG = {
  runwayX: 26,
  colZ: [-30, -8, 14],
  runwayZ0: -32,
  runwayZ1: 16,
  girderY0: 24.5,
  girderH: 1.5,
  railH: 0.2,
  railY: 26.2,          // top of longitudinal crane rails
  trussY: 89.5,         // underside of hall roof trusses (H - 4 - 2.5)
  trussX: 28,           // nearest hall roof truss plane
  girderZOff: 1.95,     // twin bridge girder offset; leaves 3.26 m clear bay for 3.0 m cables
  bridgeBotY: 26.75,
  bridgeH: 1.65,
  trolleyRailY: 28.56,
  sheaveY: 27.45,
  sheaveHalf: 1.5,      // 3.0 m x 3.0 m 4-sheave cross-head & spreader
  spreaderH: 0.55,
  xMin: -18, xMax: 18,
  zMin: -26, zMax: 12,
  hookMin: 1.4, hookMax: 23.6,
  safeY: 21.5,
  parkX: 1.2, parkZ: -7.5, parkY: 19.8,
};

const SHEAVE_OFFSETS = [
  [-CRANE_CFG.sheaveHalf, -CRANE_CFG.sheaveHalf],
  [CRANE_CFG.sheaveHalf, -CRANE_CFG.sheaveHalf],
  [CRANE_CFG.sheaveHalf, CRANE_CFG.sheaveHalf],
  [-CRANE_CFG.sheaveHalf, CRANE_CFG.sheaveHalf],
];

const hallCranes = new WeakMap();
/** Look up the hall's overhead bridge crane for a lighting rig (shared with ship.js). */
export function getHallCrane(rig) {
  return (rig && hallCranes.get(rig)) || null;
}

const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _v = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0), _xAxis = new THREE.Vector3(1, 0, 0);
const _unitBox = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
_unitBox.deleteAttribute('uv');

/** Collects vertex-coloured solid primitives and merges them into one draw call. */
class CraneParts {
  constructor() { this.list = []; }
  add(geo, color, matrix) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (matrix) g.applyMatrix4(matrix);
    const c = new THREE.Color(color);
    const n = g.attributes.position.count, arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    this.list.push(g);
    return this;
  }
  box(w, h, d, cx, cy, cz, color, rotY = 0) {
    _m.makeRotationY(rotY).scale(_s.set(w, h, d)).setPosition(cx, cy, cz);
    return this.add(_unitBox, color, _m);
  }
  cyl(rTop, rBot, h, cx, cy, cz, color, seg = 12, axis = 'y') {
    const g = new THREE.CylinderGeometry(rTop, rBot, h, seg);
    if (axis === 'x') g.rotateZ(Math.PI / 2);
    else if (axis === 'z') g.rotateX(Math.PI / 2);
    _m.makeTranslation(cx, cy, cz);
    this.add(g, color, _m);
    g.dispose();
    return this;
  }
  strut(ax, ay, az, bx, by, bz, t, color, tz = t) {
    const a = new THREE.Vector3(ax, ay, az), b = new THREE.Vector3(bx, by, bz);
    const d = _v.subVectors(b, a), len = d.length();
    if (len < 1e-4) return this;
    _q.setFromUnitVectors(_xAxis, d.normalize());
    _m.compose(a.add(b).multiplyScalar(0.5), _q, _s.set(len, t, tz));
    return this.add(_unitBox, color, _m);
  }
  tube(ax, ay, az, bx, by, bz, r, color, seg = 8) {
    const a = new THREE.Vector3(ax, ay, az), b = new THREE.Vector3(bx, by, bz);
    const d = _v.subVectors(b, a), len = d.length();
    if (len < 1e-4) return this;
    _q.setFromUnitVectors(_up, d.normalize());
    _m.compose(a.add(b).multiplyScalar(0.5), _q, _s.set(1, 1, 1));
    const g = new THREE.CylinderGeometry(r, r, len, seg);
    this.add(g, color, _m);
    g.dispose();
    return this;
  }
  geometry() {
    const merged = mergeGeometries(this.list, false);
    for (const g of this.list) g.dispose();
    this.list.length = 0;
    merged.computeBoundingSphere();
    return merged;
  }
}

/**
 * Grounded industrial overhead bridge crane spanning the factory work zone
 * (build stand at origin and Starship cutaway bay at SHIP_AT).
 */
function createOverheadCrane() {
  const C = CRANE_CFG, K = CRANE_COLORS;
  const root = new THREE.Group();
  root.name = 'hall bridge crane';
  const mat = toon('#ffffff', { vertexColors: true, steps: 3 });
  const beaconMat = glow(K.beacon);

  // 1. Static runway structure: floor plinths, H-columns, knee braces, box-girders, rails, end-stops, roof hanger tie-rods
  const rw = new CraneParts();
  const rwLen = C.runwayZ1 - C.runwayZ0;
  const rwMidZ = (C.runwayZ0 + C.runwayZ1) * 0.5;
  for (const side of [-1, 1]) {
    const rx = side * C.runwayX;
    for (const cz of C.colZ) {
      // Grounded floor anchor plinth (seated solidly on y = 0)
      rw.box(2.4, 0.22, 2.4, rx, 0.11, cz, K.columnDark);
      rw.box(1.9, 0.98, 1.9, rx, 0.22 + 0.49, cz, K.plinth);
      // H-column shaft from plinth (y = 1.2) to girder underside (y = 24.5)
      const colH = C.girderY0 - 1.2;
      const colMidY = 1.2 + colH * 0.5;
      rw.box(1.15, colH, 0.24, rx, colMidY, cz - 0.48, K.column);
      rw.box(1.15, colH, 0.24, rx, colMidY, cz + 0.48, K.column);
      rw.box(0.28, colH, 0.76, rx, colMidY, cz, K.columnDark);
      // Stiffener collars up the column
      for (const cy of [7, 13, 19]) rw.box(1.32, 0.26, 1.32, rx, cy, cz, K.columnDark);
      // Capital seat directly under the runway box-girder
      rw.box(1.45, 0.45, 1.75, rx, C.girderY0 - 0.225, cz, K.columnDark);
      // Diagonal knee braces into the runway girder
      for (const dz of [-1, 1]) {
        const bz = cz + dz * 3.4;
        if (bz >= C.runwayZ0 + 0.8 && bz <= C.runwayZ1 - 0.8) {
          rw.strut(rx, C.girderY0 - 3.6, cz + dz * 0.5, rx, C.girderY0 - 0.1, bz, 0.34, K.columnDark, 0.42);
        }
      }
      // Vertical hanger tie-rod from runway level up to hall roof truss (y = 89.5)
      const rodX = rx + side * 0.65;
      rw.box(0.75, 0.4, 0.75, rodX, C.girderY0 + C.girderH - 0.2, cz, K.columnDark);
      rw.tube(rodX, C.girderY0 + C.girderH, cz, rodX, C.trussY, cz, 0.13, K.steel, 8);
      // Horizontal anchor bracket tying the hanger rod into the hall roof truss at x = ±28
      const trussX = side * C.trussX;
      rw.box(Math.abs(trussX - rodX) + 0.8, 0.75, 0.9, (rodX + trussX) * 0.5, C.trussY + 0.15, cz, K.columnDark);
    }
    // Longitudinal runway box-girder
    rw.box(1.12, C.girderH, rwLen, rx, C.girderY0 + C.girderH * 0.5, rwMidZ, K.girder);
    // Top & bottom flange plates
    rw.box(1.3, 0.14, rwLen + 0.1, rx, C.girderY0 + 0.07, rwMidZ, K.columnDark);
    rw.box(1.3, 0.14, rwLen + 0.1, rx, C.girderY0 + C.girderH - 0.07, rwMidZ, K.columnDark);
    // Side web stiffeners along the runway girder
    for (let z = C.runwayZ0 + 2; z <= C.runwayZ1 - 2; z += 4) {
      rw.box(1.22, C.girderH - 0.28, 0.16, rx, C.girderY0 + C.girderH * 0.5, z, K.columnDark);
    }
    // Steel crane rail squarely on top of the runway girder (top = railY = 26.2)
    rw.box(0.24, C.railH, rwLen - 0.4, rx, C.railY - C.railH * 0.5, rwMidZ, K.rail);
    // Runway end-stops (buffered steel stops)
    for (const ez of [C.runwayZ0 + 0.55, C.runwayZ1 - 0.55]) {
      rw.box(0.85, 0.95, 0.75, rx, C.railY + 0.475, ez, K.columnDark);
      rw.box(0.65, 0.32, 0.82, rx, C.railY + 0.62, ez, K.ochre);
    }
  }
  const runwayMesh = new THREE.Mesh(rw.geometry(), mat);
  runwayMesh.name = 'crane runway';
  root.add(runwayMesh);

  // 2. Rolling double-girder bridge beam (translates along Z)
  const bridgeGroup = new THREE.Group();
  bridgeGroup.name = 'crane bridge';
  const br = new CraneParts();
  const wheelR = 0.42;
  const wheelY = C.railY + wheelR; // bottom touches exact railY (26.2)
  const endTruckLen = 5.4;
  for (const side of [-1, 1]) {
    const ex = side * C.runwayX;
    // End truck bogie beam resting on wheel axles
    br.box(1.25, 0.92, endTruckLen, ex, wheelY + 0.55, 0, K.slate);
    br.box(1.35, 0.14, endTruckLen + 0.1, ex, wheelY + 1.04, 0, K.ochreDark);
    // End truck bumpers
    for (const bz of [-1, 1]) {
      br.box(0.7, 0.42, 0.35, ex, wheelY + 0.42, bz * (endTruckLen * 0.5 + 0.16), K.ochre);
    }
    // 2 flanged steel crane wheels per end truck sitting squarely on the rail
    for (const wz of [-1.85, 1.85]) {
      br.cyl(wheelR, wheelR, 0.24, ex, wheelY, wz, K.steel, 14, 'x');
      br.cyl(wheelR + 0.08, wheelR + 0.08, 0.06, ex - 0.14, wheelY, wz, K.columnDark, 14, 'x');
      br.cyl(wheelR + 0.08, wheelR + 0.08, 0.06, ex + 0.14, wheelY, wz, K.columnDark, 14, 'x');
      // Wheel cheek housing
      br.box(0.54, 0.56, 0.95, ex, wheelY + 0.18, wz, K.columnDark);
    }
    // Bridge travel drive motor on outside of end truck
    br.cyl(0.28, 0.28, 0.85, ex + side * 0.88, wheelY + 0.58, 1.15, K.column, 10, 'z');
  }
  // Twin yellow-ochre box girders spanning between end trucks (leaving 3.26 m clear bay for 3.0 m cables)
  const span = (C.runwayX - 0.55) * 2;
  const girderMidY = C.bridgeBotY + C.bridgeH * 0.5;
  const girderTopY = C.bridgeBotY + C.bridgeH;
  for (const gz of [-C.girderZOff, C.girderZOff]) {
    br.box(span, C.bridgeH, 0.64, 0, girderMidY, gz, K.ochre);
    br.box(span + 0.1, 0.14, 0.78, 0, C.bridgeBotY + 0.07, gz, K.slate);
    br.box(span + 0.1, 0.14, 0.78, 0, girderTopY - 0.07, gz, K.slate);
    // Vertical web stiffeners every 4 m
    for (let x = -22; x <= 22; x += 4) {
      br.box(0.14, C.bridgeH - 0.28, 0.72, x, girderMidY, gz, K.ochreDark);
    }
    // Trolley rail cleanly on top of each bridge girder (top = trolleyRailY = 28.56)
    br.box(span - 0.4, C.trolleyRailY - girderTopY, 0.18, 0, (girderTopY + C.trolleyRailY) * 0.5, gz, K.rail);
  }
  // End diaphragm tie-beams locking the twin girders into the end trucks (outside trolley travel x = ±23.5)
  for (const dx of [-23.2, 23.2]) {
    br.box(0.6, C.bridgeH - 0.2, C.girderZOff * 2 - 0.6, dx, girderMidY, 0, K.slate);
  }
  // Service catwalk + handrail along rear (-Z) girder
  const catZ = -C.girderZOff - 0.78;
  const catY = girderTopY - 0.45;
  br.box(span - 1.2, 0.1, 0.85, 0, catY, catZ, K.columnDark);
  br.box(span - 1.2, 0.06, 0.06, 0, catY + 1.05, catZ - 0.38, K.steel);
  br.box(span - 1.2, 0.05, 0.05, 0, catY + 0.55, catZ - 0.38, K.steel);
  for (let x = -24; x <= 24; x += 3) {
    br.box(0.06, 1.08, 0.06, x, catY + 0.54, catZ - 0.38, K.slate);
    br.box(0.12, 0.12, 0.85, x, catY - 0.08, catZ + 0.12, K.columnDark);
  }
  // Power festoon track & cable loops along front (+Z) girder
  const festZ = C.girderZOff + 0.58;
  br.box(span - 1.4, 0.1, 0.12, 0, girderTopY - 0.25, festZ, K.columnDark);
  for (let x = -22; x <= 22; x += 4.4) {
    br.box(0.14, 0.18, 0.48, x, girderTopY - 0.25, C.girderZOff + 0.36, K.slate);
    br.box(0.18, 0.16, 0.16, x, girderTopY - 0.38, festZ, K.ochreDark);
    br.tube(x, girderTopY - 0.42, festZ, x + 1.1, girderTopY - 1.15, festZ, 0.045, K.cable, 6);
    br.tube(x + 1.1, girderTopY - 1.15, festZ, x + 2.2, girderTopY - 0.42, festZ, 0.045, K.cable, 6);
  }
  const bridgeMesh = new THREE.Mesh(br.geometry(), mat);
  bridgeMesh.name = 'crane bridge girders';
  bridgeGroup.add(bridgeMesh);
  root.add(bridgeGroup);

  // 3. Traversing hoist trolley (child of bridgeGroup, translates along X)
  const trolleyGroup = new THREE.Group();
  trolleyGroup.name = 'crane trolley';
  const tr = new CraneParts();
  const tWheelR = 0.28;
  const tWheelY = C.trolleyRailY + tWheelR; // bottom touches exact trolleyRailY (28.56)
  // 4 flanged trolley wheels sitting on the twin bridge rails
  for (const wx of [-1.45, 1.45]) {
    for (const wz of [-C.girderZOff, C.girderZOff]) {
      tr.cyl(tWheelR, tWheelR, 0.18, wx, tWheelY, wz, K.steel, 12, 'z');
      tr.cyl(tWheelR + 0.06, tWheelR + 0.06, 0.04, wx, tWheelY, wz - 0.1, K.columnDark, 12, 'z');
      tr.cyl(tWheelR + 0.06, tWheelR + 0.06, 0.04, wx, tWheelY, wz + 0.1, K.columnDark, 12, 'z');
      tr.box(0.65, 0.38, 0.44, wx, tWheelY + 0.14, wz, K.columnDark);
    }
  }
  // Trolley upper frame deck
  const deckY = tWheelY + 0.36;
  tr.box(3.8, 0.34, C.girderZOff * 2 + 0.85, 0, deckY, 0, K.slate);
  tr.box(3.9, 0.12, 0.38, 0, deckY + 0.12, -C.girderZOff - 0.3, K.ochre);
  tr.box(3.9, 0.12, 0.38, 0, deckY + 0.12, C.girderZOff + 0.3, K.ochre);
  // Grooved twin hoist cable drum + gearbox + motor housing on deck
  tr.cyl(0.56, 0.56, 2.3, 0, deckY + 0.78, 0, K.steel, 16, 'z');
  for (let z = -0.95; z <= 0.95; z += 0.38) {
    tr.cyl(0.61, 0.61, 0.08, 0, deckY + 0.78, z, K.columnDark, 16, 'z');
  }
  // Drum end stanchions
  for (const sz of [-1.28, 1.28]) tr.box(1.1, 1.1, 0.24, 0, deckY + 0.72, sz, K.columnDark);
  // Hoist motor & gearbox
  tr.box(1.0, 1.05, 1.15, -1.15, deckY + 0.68, 0.2, K.ochre);
  tr.cyl(0.42, 0.42, 1.1, -1.15, deckY + 0.72, -0.9, K.column, 12, 'z');
  // Electrical cabinet
  tr.box(0.85, 1.1, 1.5, 1.25, deckY + 0.72, 0, K.column);
  tr.box(0.9, 0.1, 1.56, 1.25, deckY + 1.28, 0, K.columnDark);
  // Underslung 4-sheave cross-head (3.0 m x 3.0 m sheaves inside the clear girder bay)
  const crossY = C.sheaveY + 0.35;
  for (const sx of [-C.sheaveHalf, C.sheaveHalf]) {
    tr.box(0.28, 0.32, C.sheaveHalf * 2 + 0.24, sx, crossY, 0, K.slate);
    // Vertical hanger plates up to trolley deck (clear of girders at x = ±1.5, z = ±1.5)
    for (const sz of [-C.sheaveHalf, C.sheaveHalf]) {
      tr.box(0.24, deckY - crossY, 0.24, sx, (deckY + crossY) * 0.5, sz, K.columnDark);
    }
  }
  for (const sz of [-C.sheaveHalf, C.sheaveHalf]) {
    tr.box(C.sheaveHalf * 2 + 0.24, 0.32, 0.28, 0, crossY, sz, K.slate);
  }
  // 4 visible circular sheave pulleys at exact (sx, sheaveY, sz)
  for (const [sx, sz] of SHEAVE_OFFSETS) {
    tr.cyl(0.24, 0.24, 0.14, sx, C.sheaveY, sz, K.rail, 12, 'x');
    tr.box(0.32, 0.42, 0.46, sx, C.sheaveY + 0.1, sz, K.columnDark);
  }
  const trolleyMesh = new THREE.Mesh(tr.geometry(), mat);
  trolleyMesh.name = 'crane trolley body';
  trolleyGroup.add(trolleyMesh);
  const trolleyBeacon = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 0.18, 10), beaconMat);
  trolleyBeacon.position.set(1.25, deckY + 1.4, 0);
  trolleyGroup.add(trolleyBeacon);
  bridgeGroup.add(trolleyGroup);

  // 4. Four dynamically tensioned vertical hoist cables (always strictly vertical from sheaveY to spreader lugs)
  const cableGeo = new THREE.CylinderGeometry(0.042, 0.042, 1, 6);
  const cableMat = toon(K.cable, { steps: 3 });
  const cables = SHEAVE_OFFSETS.map(([sx, sz], i) => {
    const c = new THREE.Mesh(cableGeo, cableMat);
    c.name = `crane cable ${i}`;
    c.position.set(sx, C.sheaveY - 1, sz);
    trolleyGroup.add(c);
    return { mesh: c, sx, sz };
  });

  // 5. Industrial locking spreader frame (3.0 m x 3.0 m, bottom face at y = hookY)
  const spreaderGroup = new THREE.Group();
  spreaderGroup.name = 'crane spreader';
  const sp = new CraneParts();
  const half = C.sheaveHalf;
  const h = C.spreaderH;
  // Perimeter main box beams
  for (const s of [-half, half]) {
    sp.box(half * 2 + 0.34, 0.32, 0.32, 0, h * 0.52, s, K.slate);
    sp.box(half * 2 + 0.38, 0.08, 0.36, 0, h * 0.52, s, K.ochre);
    sp.box(0.32, 0.32, half * 2 + 0.34, s, h * 0.52, 0, K.slate);
  }
  // Internal diagonal X-bracing + central hydraulic hub
  sp.strut(-half, h * 0.52, -half, half, h * 0.52, half, 0.18, K.column, 0.18);
  sp.strut(-half, h * 0.52, half, half, h * 0.52, -half, 0.18, K.column, 0.18);
  sp.box(0.75, 0.4, 0.75, 0, h * 0.58, 0, K.columnDark);
  // 4 corner hoist lugs (cable attachment clevises at top y = h) + bottom twistlock pods (y = 0)
  for (const [sx, sz] of SHEAVE_OFFSETS) {
    sp.box(0.36, 0.24, 0.36, sx, h - 0.04, sz, K.steel);
    sp.cyl(0.14, 0.14, 0.14, sx, h, sz, K.rail, 10, 'x');
    // Twistlock housing pod reaching cleanly down to y = 0
    sp.box(0.42, 0.34, 0.42, sx, 0.17, sz, K.ochre);
    sp.cyl(0.12, 0.08, 0.12, sx, 0.06, sz, K.columnDark, 8, 'y');
  }
  const spreaderMesh = new THREE.Mesh(sp.geometry(), mat);
  spreaderMesh.name = 'crane spreader frame';
  spreaderGroup.add(spreaderMesh);
  const spreaderBeacon = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 0.14, 10), beaconMat);
  spreaderBeacon.position.set(0, h + 0.26, 0);
  spreaderGroup.add(spreaderBeacon);
  trolleyGroup.add(spreaderGroup);

  // ---- Crane kinematic state machine ----
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const parsePoint = (pt, fallbackY) => {
    if (!pt) return { x: C.parkX, y: fallbackY, z: C.parkZ };
    const x = Array.isArray(pt) ? pt[0] : pt.x;
    const y = Array.isArray(pt) ? pt[1] : pt.y;
    const z = Array.isArray(pt) ? pt[2] : pt.z;
    return {
      x: clamp(Number.isFinite(x) ? x : C.parkX, C.xMin, C.xMax),
      y: clamp(Number.isFinite(y) ? y : fallbackY, C.hookMin, C.hookMax),
      z: clamp(Number.isFinite(z) ? z : C.parkZ, C.zMin, C.zMax),
    };
  };

  const cur = { x: C.parkX, z: C.parkZ, hookY: C.parkY };
  let mode = 'idle';       // 'idle' | 'transfer' | 'manual'
  let phase = 'patrol';
  let idleTime = 0;
  let job = null;

  function applyPose() {
    bridgeGroup.position.z = cur.z;
    trolleyGroup.position.x = cur.x;
    spreaderGroup.position.y = cur.hookY;
    const topY = C.sheaveY;
    const botY = cur.hookY + C.spreaderH;
    const len = Math.max(0.1, topY - botY);
    const midY = (topY + botY) * 0.5;
    for (const c of cables) {
      c.mesh.position.set(c.sx, midY, c.sz);
      c.mesh.scale.set(1, len, 1);
    }
  }

  function stepToward(value, goal, speed, dt) {
    const d = goal - value;
    const ad = Math.abs(d);
    if (ad < 1e-3) return goal;
    // Gentle deceleration ramp over the final 1.2 m so crane motion feels weighty
    const rate = speed * clamp(ad / 1.2, 0.22, 1.0);
    const step = Math.min(ad, rate * dt);
    return value + Math.sign(d) * step;
  }

  function stepTransfer(dt) {
    if (!job) { mode = 'idle'; phase = 'patrol'; return; }
    const { from, to, safeY, traverseSpeed, hoistSpeed } = job;
    if (job.wait > 0) {
      job.wait = Math.max(0, job.wait - dt);
      if (job.wait === 0) job.stage++;
      return;
    }
    switch (job.stage) {
      case 0: // Hoist clear before horizontal travel
        phase = 'hoist_clear';
        cur.hookY = stepToward(cur.hookY, safeY, hoistSpeed, dt);
        if (Math.abs(cur.hookY - safeY) < 0.01) { cur.hookY = safeY; job.stage++; }
        break;
      case 1: // Traverse to pickup point at safe height
        phase = 'move_to_pick';
        cur.x = stepToward(cur.x, from.x, traverseSpeed, dt);
        cur.z = stepToward(cur.z, from.z, traverseSpeed, dt);
        if (Math.abs(cur.x - from.x) < 0.01 && Math.abs(cur.z - from.z) < 0.01) { cur.x = from.x; cur.z = from.z; job.stage++; }
        break;
      case 2: // Lower to pickup height
        phase = 'lower_pick';
        cur.hookY = stepToward(cur.hookY, from.y, hoistSpeed, dt);
        if (Math.abs(cur.hookY - from.y) < 0.01) { cur.hookY = from.y; job.wait = 0.55; phase = 'latch'; }
        break;
      case 3: // Hoist payload to safe height
        phase = 'hoist_load';
        cur.hookY = stepToward(cur.hookY, safeY, hoistSpeed, dt);
        if (Math.abs(cur.hookY - safeY) < 0.01) { cur.hookY = safeY; job.stage++; }
        break;
      case 4: // Traverse to drop point at safe height
        phase = 'move_to_drop';
        cur.x = stepToward(cur.x, to.x, traverseSpeed, dt);
        cur.z = stepToward(cur.z, to.z, traverseSpeed, dt);
        if (Math.abs(cur.x - to.x) < 0.01 && Math.abs(cur.z - to.z) < 0.01) { cur.x = to.x; cur.z = to.z; job.stage++; }
        break;
      case 5: // Lower to drop height
        phase = 'lower_drop';
        cur.hookY = stepToward(cur.hookY, to.y, hoistSpeed, dt);
        if (Math.abs(cur.hookY - to.y) < 0.01) { cur.hookY = to.y; job.wait = 0.55; phase = 'release'; }
        break;
      case 6: // Hoist clear after release
        phase = 'hoist_return';
        cur.hookY = stepToward(cur.hookY, safeY, hoistSpeed, dt);
        if (Math.abs(cur.hookY - safeY) < 0.01) { cur.hookY = safeY; job.stage++; }
        break;
      case 7: // Return to overhead staging park
        phase = 'return_park';
        cur.x = stepToward(cur.x, C.parkX, traverseSpeed * 0.8, dt);
        cur.z = stepToward(cur.z, C.parkZ, traverseSpeed * 0.8, dt);
        if (Math.abs(cur.x - C.parkX) < 0.02 && Math.abs(cur.z - C.parkZ) < 0.02) {
          cur.hookY = stepToward(cur.hookY, C.parkY, hoistSpeed * 0.7, dt);
          if (Math.abs(cur.hookY - C.parkY) < 0.02) {
            cur.x = C.parkX; cur.z = C.parkZ; cur.hookY = C.parkY;
            job = null; mode = 'idle'; phase = 'patrol'; idleTime = 0;
          }
        }
        break;
      default:
        job = null; mode = 'idle'; phase = 'patrol';
    }
  }

  applyPose();

  return {
    group: root,
    update(dt) {
      if (mode === 'manual') return false;
      const step = Math.min(Math.max(dt || 0, 0), 0.1);
      if (step <= 0) return false;
      const px = cur.x, pz = cur.z, py = cur.hookY;
      if (mode === 'transfer') {
        stepTransfer(step);
      } else {
        idleTime += step;
        phase = 'patrol';
        // Slow, calm staging patrol high above the bay-to-stand transfer corridor
        const gx = C.parkX + Math.sin(idleTime * 0.16) * 2.2;
        const gz = C.parkZ + Math.cos(idleTime * 0.11) * 1.8;
        const gy = C.parkY + Math.sin(idleTime * 0.21) * 0.65;
        const k = 1 - Math.exp(-step * 1.8);
        cur.x += (gx - cur.x) * k;
        cur.z += (gz - cur.z) * k;
        cur.hookY += (gy - cur.hookY) * k;
      }
      applyPose();
      return Math.abs(cur.x - px) > 1e-5 || Math.abs(cur.z - pz) > 1e-5 || Math.abs(cur.hookY - py) > 1e-5;
    },
    transfer(fromWorld, toWorld, opts = {}) {
      const safeY = clamp(opts.safeY ?? C.safeY, 19.0, C.hookMax);
      job = {
        from: parsePoint(fromWorld, 2.2),
        to: parsePoint(toWorld, 2.2),
        safeY,
        traverseSpeed: opts.traverseSpeed ?? 5.8,
        hoistSpeed: opts.hoistSpeed ?? 5.0,
        stage: 0,
        wait: 0,
      };
      mode = 'transfer';
      phase = 'hoist_clear';
    },
    setPose(pose) {
      if (pose == null) {
        if (mode === 'manual') { mode = 'idle'; phase = 'patrol'; }
        return;
      }
      job = null;
      mode = 'manual';
      phase = 'pose';
      if (Number.isFinite(pose.x)) cur.x = clamp(pose.x, C.xMin, C.xMax);
      if (Number.isFinite(pose.z)) cur.z = clamp(pose.z, C.zMin, C.zMax);
      if (Number.isFinite(pose.hookY)) cur.hookY = clamp(pose.hookY, C.hookMin, C.hookMax);
      applyPose();
    },
    state() {
      return { mode, x: cur.x, z: cur.z, hookY: cur.hookY, phase };
    },
  };
}

/**
 * The floor: the shared ground lighting, plus a measuring grid around the
 * stand and a pool of lamp light. Lines fade out well before they are dense
 * enough to alias, so the far floor stays calm while the camera turns.
 */
function floorMaterial(rig) {
  const m = new THREE.MeshToonMaterial({ color: COLORS.floor });
  const G = {
    uGridS: { value: 1 }, uGridC: { value: new THREE.Vector2() }, uGridReach: { value: 30 },
    uGridLine: { value: new THREE.Color(COLORS.line) }, uGridA: { value: 0.22 }, uPool: { value: 40 },
  };
  m.userData.adfLit = true; // drawn by the rig already; adopt() leaves it alone
  m.onBeforeCompile = (shader) => {
    rig.patch(shader, { kind: 'ground' });
    Object.assign(shader.uniforms, G);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uGridS; uniform vec2 uGridC; uniform float uGridReach; uniform vec3 uGridLine; uniform float uGridA; uniform float uPool;
        float fxGrid(vec2 q) { vec2 w = max(fwidth(q), 1e-5); vec2 g = abs(fract(q - 0.5) - 0.5) / w; return 1.0 - min(min(g.x, g.y), 1.0); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        {
          vec2 p = vLWorld.xz;
          float fade = clamp(1.0 - length(p - uGridC) / uGridReach, 0.0, 1.0);
          vec2 q = p / uGridS;
          float dens = max(fwidth(q.x), fwidth(q.y));
          float minor = fxGrid(q) * fade * fade * (1.0 - smoothstep(0.035, 0.12, dens)) * 0.55;
          float major = fxGrid(q * 0.1) * mix(0.2, 1.0, fade) * (1.0 - smoothstep(0.035, 0.12, dens * 0.1));
          diffuseColor.rgb *= mix(0.62, 1.0, smoothstep(uPool, uPool * 0.08, length(p)));
          diffuseColor.rgb = mix(diffuseColor.rgb, uGridLine, clamp(max(minor, major) * uGridA, 0.0, 1.0));
        }`);
  };
  m.customProgramCacheKey = () => 'adf-factory-floor';
  return { material: m, uniforms: G };
}

function skyMaterial() {
  return new THREE.ShaderMaterial({
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec2 vUv;
      void main(){
        vec3 top = vec3(0.22, 0.27, 0.42), mid = vec3(0.55, 0.49, 0.56), low = vec3(0.9, 0.66, 0.5);
        float y = vUv.y;
        vec3 c = mix(low, mid, smoothstep(0.08, 0.45, y));
        c = mix(c, top, smoothstep(0.45, 1.0, y));
        if (y < 0.06) c = vec3(0.26, 0.23, 0.24);
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  });
}

/** A stylised standing person, 1.75 m. */
function person() {
  const g = new THREE.Group();
  const m = toon(COLORS.person, { steps: 3 });
  const dark = toon('#5d6b7c', { steps: 3 });
  const leg = new THREE.CapsuleGeometry(0.075, 0.74, 4, 10);
  for (const z of [-0.1, 0.1]) { const l = new THREE.Mesh(leg, dark); l.position.set(0, 0.45, z); g.add(l); }
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.42, 4, 12), m); torso.position.y = 1.12; torso.scale.set(0.75, 1, 1.15); g.add(torso);
  const arm = new THREE.CapsuleGeometry(0.055, 0.56, 4, 8);
  for (const z of [-0.26, 0.26]) { const a = new THREE.Mesh(arm, m); a.position.set(0, 1.05, z); a.rotation.x = z > 0 ? -0.08 : 0.08; g.add(a); }
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), m); head.position.y = 1.62; g.add(head);
  g.traverse((o) => { o.raycast = () => {}; });
  return g;
}

/** The build stand: a low turntable, sized to what is on it. */
function stand() {
  const g = new THREE.Group();
  const top = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, STAND_H * 0.72, 72), toon(COLORS.stand, { steps: 3 }));
  top.position.y = STAND_H * 0.64;
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(1.025, 1.04, STAND_H * 0.28, 72), toon(COLORS.standRim, { steps: 3 }));
  rim.position.y = STAND_H * 0.14;
  g.add(top, rim);
  g.traverse((o) => { o.raycast = () => {}; });
  return g;
}

export function createHall(rig) {
  const { L, W, H } = HALL;
  const group = new THREE.Group();

  // two wall boxes stacked, edge to edge: a darker band below, the hall above.
  // Box faces are +x, -x, +y, -y, +z, -z; the floor is drawn separately.
  const none = new THREE.MeshBasicMaterial({ visible: false });
  const wallMat = toon(COLORS.wall, { side: THREE.BackSide, steps: 3 });
  const lowMat = toon(COLORS.wallLow, { side: THREE.BackSide, steps: 3 });
  const LOW = 10;
  // the +x end wall is built separately, around the door
  const upper = new THREE.Mesh(new THREE.BoxGeometry(L, H - LOW, W), [none, wallMat, wallMat, none, wallMat, wallMat]);
  upper.position.y = LOW + (H - LOW) / 2;
  const lower = new THREE.Mesh(new THREE.BoxGeometry(L, LOW, W), [none, lowMat, none, none, lowMat, lowMat]);
  lower.position.y = LOW / 2;
  group.add(upper, lower);

  // the end wall: two bands (dark below, hall colour above) with the door cut through both
  const DW = W * 0.62, DH = H * 0.78;
  const band = (y0, y1, mat) => {
    const shape = new THREE.Shape([[-W / 2, y0], [W / 2, y0], [W / 2, y1], [-W / 2, y1]].map(([x, y]) => new THREE.Vector2(x, y)));
    const top = Math.min(y1, DH);
    if (top > y0) shape.holes.push(new THREE.Path([[-DW / 2, y0], [-DW / 2, top], [DW / 2, top], [DW / 2, y0]].map(([x, y]) => new THREE.Vector2(x, y))));
    const m = new THREE.Mesh(new THREE.ShapeGeometry(shape), mat.clone());
    m.material.side = THREE.FrontSide;
    // shape faces +z; turn it to face into the hall (-x), on the wall plane
    m.rotation.y = -Math.PI / 2; m.position.x = L / 2;
    return m;
  };
  group.add(band(0, LOW, lowMat), band(LOW, H, wallMat));
  // the door's reveal: the wall's thickness, so the opening reads as a cut
  const revealMat = toon(COLORS.wallLow, { steps: 3, side: THREE.DoubleSide });
  const reveal = new THREE.Group();
  const T = 3;
  for (const z of [-DW / 2, DW / 2]) {
    const side = new THREE.Mesh(new THREE.PlaneGeometry(T, DH), revealMat);
    side.position.set(L / 2 + T / 2, DH / 2, z); reveal.add(side);
  }
  const lintel = new THREE.Mesh(new THREE.PlaneGeometry(T, DW), revealMat);
  lintel.rotation.set(Math.PI / 2, 0, Math.PI / 2); lintel.position.set(L / 2 + T / 2, DH, 0); reveal.add(lintel);
  group.add(reveal);

  const floor = floorMaterial(rig);
  const floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(L, W), floor.material);
  floorMesh.rotation.x = -Math.PI / 2;
  group.add(floorMesh);

  // columns along both long walls and roof trusses across, instanced; each
  // stands clear of the wall so no two faces share a plane
  const step = 28;
  const nx = Math.floor(L / step);
  const cols = new THREE.InstancedMesh(new THREE.BoxGeometry(3, H - 0.5, 3), toon(COLORS.column, { steps: 3 }), (nx + 1) * 2);
  const truss = new THREE.InstancedMesh(new THREE.BoxGeometry(1.6, 5, W - 4), toon(COLORS.column, { steps: 3 }), nx + 1);
  const m = new THREE.Matrix4();
  let ci = 0;
  for (let i = 0; i <= nx; i++) {
    const x = -L / 2 + (L - nx * step) / 2 + i * step;
    for (const z of [-W / 2 + 2, W / 2 - 2]) cols.setMatrixAt(ci++, m.makeTranslation(x, (H - 0.5) / 2, z));
    truss.setMatrixAt(i, m.makeTranslation(x, H - 4, 0));
  }
  group.add(cols, truss);

  // long light strips under the roof, and the lamp bank over the stand that
  // is the key light (look.js KEY_DIR points at it)
  const strips = new THREE.InstancedMesh(new THREE.BoxGeometry(L * 0.86, 0.5, 2.2), glow('#8a8580'), 4);
  [-120, -40, 40, 120].forEach((z, i) => strips.setMatrixAt(i, m.makeTranslation(0, H - 8, z)));
  const bank = new THREE.InstancedMesh(new THREE.BoxGeometry(9, 0.4, 1.4), glow('#fff3e2'), 5);
  const bankAt = KEY_DIR.clone().multiplyScalar(62 / KEY_DIR.y);
  const look = new THREE.Object3D();
  for (let i = 0; i < 5; i++) {
    look.position.copy(bankAt).add(new THREE.Vector3(0, 0, (i - 2) * 2.6));
    look.rotation.set(0, Math.atan2(bankAt.x, bankAt.z) + Math.PI / 2, 0.35);
    look.updateMatrix(); bank.setMatrixAt(i, look.matrix);
  }
  group.add(strips, bank);

  // the hangar door, open onto a dusk sky over the Gulf. The sky is drawn
  // before everything else and never tested for depth: only what shows
  // through the opening survives, and nothing can fight it for depth
  const sky = skyMaterial();
  sky.depthTest = false; sky.depthWrite = false;
  const door = new THREE.Mesh(new THREE.PlaneGeometry(W * 1.6, H * 2.2), sky);
  door.position.set(L / 2 + 60, H * 1.1 - 30, 0);
  door.rotation.y = -Math.PI / 2;
  door.renderOrder = -100;
  door.frustumCulled = false;
  door.userData.adfSkip = true;
  group.add(door);
  // outside, the apron runs on to the horizon in the sky's ground colour
  const apron = new THREE.Mesh(new THREE.PlaneGeometry(60, DW + 2 * T), new THREE.MeshBasicMaterial({ color: '#2f2a2c' }));
  apron.rotation.x = -Math.PI / 2; apron.position.set(L / 2 + 30, 0, 0);
  group.add(apron);

  const crane = createOverheadCrane();
  crane.group.userData.crane = crane;
  group.add(crane.group);
  if (rig) hallCranes.set(rig, crane);

  group.traverse((o) => { o.raycast = () => {}; });

  const figure = person();
  const standG = stand();

  return {
    group, floor: floorMesh, figure, stand: standG, crane,
    update(dt) { return crane.update(dt); },
    /** Grid spacing, where it is centred, how far it reaches, and the lamp pool radius. */
    grid(spacing, cx, cz, reach, pool = 40) {
      floor.uniforms.uGridS.value = spacing;
      floor.uniforms.uGridC.value.set(cx, cz);
      floor.uniforms.uGridReach.value = reach;
      floor.uniforms.uPool.value = pool;
    },
  };
}
