// Starship V3 at Starbase: the parked fleet and the displayed vehicles. The
// shapes come from client/src/gfx/starshipV3.js, the one model every scene
// draws; this file only places them.
import * as THREE from 'three';
import { Batch, lit, place } from './kit.js';
import { STARSHIP_V3, buildShipV3Geometry, buildBoosterV3Geometry } from '../../gfx/starshipV3.js';

export const { BOOSTER_H, SHIP_H, R } = STARSHIP_V3;

/** A displayed vehicle uses the flight model, scaled to its surveyed height. */
export function displayVehicle(batch, name, x, n, height, heading) {
  const booster = name === 'B12';
  const geo = booster ? buildBoosterV3Geometry({ lod: 'mid' }) : buildShipV3Geometry({ lod: 'mid', variant: 'cargo', legs: false });
  const transform = place(x, n, heading).scale(new THREE.Vector3(1, height / (booster ? BOOSTER_H : SHIP_H), 1));
  batch.add(geo, null, transform);
  geo.dispose();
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
  const ships = new THREE.InstancedMesh(buildShipV3Geometry({ lod: 'lite', variant: 'cargo' }), lit('#ffffff', { vertexColors: true, flood: 0.72 }), MAX_SHIPS);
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
