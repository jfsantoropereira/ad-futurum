import * as THREE from 'three';
import { PALETTE } from '../../gfx/toon.js';

const METAL = PALETTE.steel;
const SOLAR = '#547099';
const SOLAR_BACK = '#a7b1bd';
const HARDWARE = '#677180';

// Build in metres, then fit each spacecraft into its own screen-space span.
function model(halfSpan) {
  const positions = [], normals = [], colors = [], tracking = [], indices = [];

  function add(part, faces, tracksSun) {
    const offset = positions.length / 3;
    const position = part.getAttribute('position');
    const normal = part.getAttribute('normal');
    for (const group of part.groups) {
      const color = new THREE.Color(faces[group.materialIndex] ?? faces[0]);
      for (let i = group.start; i < group.start + group.count; i++) {
        const vertex = part.index.getX(i);
        colors[3 * (offset + vertex)] = color.r;
        colors[3 * (offset + vertex) + 1] = color.g;
        colors[3 * (offset + vertex) + 2] = color.b;
        indices.push(offset + vertex);
      }
    }
    for (let i = 0; i < position.count; i++) {
      positions.push(position.getX(i) / halfSpan, position.getY(i) / halfSpan, position.getZ(i) / halfSpan);
      normals.push(normal.getX(i), normal.getY(i), normal.getZ(i));
      tracking.push(Number(tracksSun));
    }
  }

  return {
    box(dimensions, center, faces, tracksSun = false) {
      const part = new THREE.BoxGeometry(...dimensions);
      add(part.translate(...center), faces, tracksSun);
    },
    panel({ width, height, center, front, back, tracksSun = false, pitch = 0, yaw = 0 }) {
      const part = new THREE.PlaneGeometry(width, height);
      part.addGroup(0, 6, 0);
      part.rotateX(pitch).rotateY(yaw).translate(...center);
      add(part, [front], tracksSun);
      if (back) {
        const reverse = new THREE.PlaneGeometry(width, height);
        reverse.addGroup(0, 6, 0);
        reverse.rotateY(Math.PI).rotateX(pitch).rotateY(yaw).translate(...center);
        add(reverse, [back], tracksSun);
      }
    },
    build() {
      const geometry = new THREE.InstancedBufferGeometry();
      geometry.setIndex(indices);
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geometry.setAttribute('tracksSun', new THREE.Float32BufferAttribute(tracking, 1));
      return geometry;
    },
  };
}

export function starlinkModel() {
  const mini = model(15.65);
  mini.box([4.1, 2.7, .32], [0, 0, 0],
    [HARDWARE, HARDWARE, HARDWARE, HARDWARE, METAL, '#74808b']);

  // The bus points these broad tiles down at the planet.
  for (const [x, y] of [[-.99, -.86], [.99, -.86], [-.99, 0], [.99, 0], [-.99, .86]]) {
    mini.panel({ width: 1.87, height: .79, center: [x, y, -.17], front: PALETTE.paper, pitch: Math.PI });
  }
  for (const [x, y] of [[-2.22, -.83], [-2.22, .83], [2.22, .83]]) {
    mini.panel({ width: .62, height: .54, center: [x, y, -.15], front: HARDWARE, back: METAL });
  }
  for (const [x, side] of [[0, 1], [-1.21, -1], [1.21, -1]]) {
    mini.panel({
      width: .42, height: .23, center: [x, side * 1.36, .015],
      front: PALETTE.ink, pitch: -side * Math.PI / 2,
    });
  }

  for (const side of [-1, 1]) {
    mini.panel({ width: .86, height: .28, center: [side * 2.45, 0, 0], front: METAL, back: METAL, tracksSun: true });
    mini.panel({ width: 12.8, height: 4.1, center: [side * 9.25, 0, 0], front: SOLAR, back: SOLAR_BACK, tracksSun: true });
  }
  return mini.build();
}

export function starmindModel() {
  const ai1 = model(37.5);
  ai1.box([3.2, 1.2, 9], [0, 0, 0], [HARDWARE, HARDWARE, METAL], true);

  for (const side of [-1, 1]) {
    ai1.panel({ width: 3.45, height: .55, center: [side * 3.2, 0, 0], front: METAL, back: METAL, tracksSun: true });
    // The three strips on each wing share one plane in the deployed render.
    for (const y of [-4.4, 0, 4.4]) {
      ai1.panel({
        width: 32.7, height: 4.28, center: [side * 21.15, y, 0],
        front: SOLAR, back: '#424f63', tracksSun: true,
      });
    }
    // The two radiator banks stand perpendicular to the solar wings.
    ai1.panel({
      width: 7.8, height: 14.4, center: [0, side * 7.8, 0],
      front: '#dbd6ce', back: '#dbd6ce', yaw: Math.PI / 2, tracksSun: true,
    });
  }
  return ai1.build();
}
