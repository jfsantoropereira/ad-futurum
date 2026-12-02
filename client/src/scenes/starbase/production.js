// The build site and Boca Chica village. Survey polygons and tagged heights are
// in region.js. Door, roof and yard details are simplified from aerial views.
import * as THREE from 'three';
import { REGION } from './region.js';
import { Batch, lit, place, rng } from './kit.js';
import { displayVehicle } from './starship.js';

const WALL = '#d9dedd', ROOF = '#dce1dc', TRIM = '#a5afb0';
const STEEL = '#66777e', DOOR = '#303a41', CONCRETE = '#b6b6a7';

function prism(batch, ring, h, wall, roof = wall) {
  const points = [];
  for (let i = 0; i < ring.length; i += 2) points.push(new THREE.Vector2(ring[i], ring[i + 1]));
  const shape = new THREE.Shape(points);
  const body = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false }).rotateX(-Math.PI / 2);
  const normals = body.attributes.normal, colors = [];
  const top = new THREE.Color(roof), side = new THREE.Color(wall);
  for (let i = 0; i < normals.count; i++) {
    const c = normals.getY(i) > 0.5 ? top : side;
    colors.push(c.r, c.g, c.b);
  }
  body.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  batch.add(body);
}

function megaBay(batch, box, h, isSecond) {
  const [x, n, w, d, a] = box;
  // The doors of both bays face into the handling yard, on different axes.
  const span = isSecond ? d : w;
  const depth = isSecond ? w : d;
  const heading = isSecond ? a - Math.PI / 2 : a;
  const b = new Batch(), front = depth / 2;
  b.box(span, h - 2, depth, 0, 0, 0, WALL);
  b.box(span + 0.9, 2, depth + 0.9, 0, h - 2, 0, ROOF);
  b.box(span + 0.4, 2.1, depth + 0.4, 0, 0, 0, CONCRETE);
  b.box(span * 0.53, h * 0.75, 0.9, 0, 1.5, front + 0.24, '#454e54');
  for (const v of [-1, 0, 1]) {
    b.box(span * 0.165, h * 0.73, 0.4, v * span * 0.174, 1.8, front + 0.74, v === 0 ? '#333c46' : '#414b52');
  }
  for (let i = 1; i < 10; i++) {
    b.box(span * 0.5, 0.26, 0.18, 0, 1.8 + i * h * 0.071, front + 0.96, '#5d6569');
  }
  const hw = span * 0.275;
  for (const sign of [-1, 1]) {
    b.box(1.4, h * 0.76, 0.9, sign * hw, 1.1, front + 0.25, TRIM);
    for (let i = 1; i < 7; i++) {
      b.box(0.26, h - 4.5, 0.26, span * sign / 2, 2, -front + depth * i / 7, TRIM);
    }
  }
  b.box(hw * 2 + 2, 1.1, 1.0, 0, h * 0.76 + 1.1, front + 0.25, TRIM);
  b.box(span - 4, 4, 0.45, 0, h - 12, front + 0.22, '#abbabd');
  for (let i = -2; i <= 2; i++) b.box(3.4, 1.5, 5, i * span / 7, h, -front + 6, TRIM);
  b.box(span * 0.36, 5, 5, -span * 0.25, h, 0, WALL);
  b.box(span * 0.22, 1.5, 7, span * 0.29, h, 5, '#78868a');
  for (let i = 0; i < 4; i++) b.cyl(0.72, 1.03, 2.3, 5 + i * 3.1, h, -3, '#9da9a9', 8);
  for (const z of [-front + 4, front - 4]) {
    b.box(span - 3.5, 0.85, 0.48, 0, h - 0.05, z, '#919da0');
  }
  batch.merge(b, place(x, n, heading));
}

function gigaBay(batch, ring, box, h) {
  prism(batch, ring, h, '#646d77', '#777e83');
  const [x, n, w, d, a] = box;
  const b = new Batch(), face = -d / 2;
  for (const u of [-w * 0.30, 0, w * 0.30]) {
    b.box(27, 78, 1.7, u, 2.3, face - 0.55, '#414a53');
    for (const side of [-1, 1]) {
      b.box(1.55, 81, 2.1, u + side * 13.8, 1.7, face - 0.94, '#89929b');
    }
    b.box(29, 1.8, 2.1, u, 80.8, face - 0.95, '#89929b');
    for (let i = 1; i <= 6; i++) b.box(26.1, 0.55, 0.18, u, 3 + i * 10.8, face - 1.46, '#65717e');
  }
  b.box(w - 1, 2.1, 0.9, 0, 0, face, CONCRETE);
  for (let i = 1; i < 10; i++) {
    const u = -w / 2 + i * w / 10;
    b.box(1.1, h - 4, 0.9, u, 2, d / 2 + 0.03, '#87919b');
    b.box(1.1, h - 86, 0.9, u, 84, face - 0.03, '#87919b');
  }
  b.box(w * 0.62, 2.5, 8, 0, h - 0.4, -d * 0.27, '#646b71');
  batch.merge(b, place(x, n, a));
}

function tent(batch, box, h) {
  const [x, n, w, d, a] = box;
  const b = new Batch();
  b.box(w, h * 0.64, d, 0, 0, 0, WALL);
  const cross = new THREE.Shape([
    new THREE.Vector2(-d / 2, 0), new THREE.Vector2(d / 2, 0),
    new THREE.Vector2(d * 0.38, h * 0.22), new THREE.Vector2(0, h * 0.36),
    new THREE.Vector2(-d * 0.38, h * 0.22),
  ]);
  const roof = new THREE.ExtrudeGeometry(cross, { depth: w, bevelEnabled: false })
    .rotateY(Math.PI / 2).translate(-w / 2, h * 0.64, 0);
  b.add(roof, ROOF);
  b.box(0.3, h * 0.45, d * 0.36, w / 2 + 0.10, 0.3, 0, DOOR);
  batch.merge(b, place(x, n, a));
}

function contains(ring, x, n) {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const dn = ring[j + 1] - ring[i + 1];
    if ((ring[i + 1] > n) !== (ring[j + 1] > n) && x < ring[i] + (ring[j] - ring[i]) * (n - ring[i + 1]) / dn) inside = !inside;
  }
  return inside;
}

function roofline(batch, ring, box, h) {
  prism(batch, ring, h, WALL, ROOF);
  const [x, n, w, d, a] = box;
  if (w < 100) return;
  const c = Math.cos(a), s = Math.sin(a), roof = new Batch();
  const inside = (u, v) => contains(ring, x + u * c + v * s, n + u * s - v * c);
  for (let i = -3; i <= 3; i++) {
    for (let j = -5; j <= 5; j++) {
      const u = j * 24, v = i * 23;
      if (!inside(u - 7, v) || !inside(u + 7, v)) continue;
      roof.box(5, 0.95, 2.8, u, h, v, j % 2 ? TRIM : '#bfc6c3');
    }
  }
  for (const v of [-27, 24, 83]) {
    for (let u = -135; u < 146; u += 11) {
      if (!inside(u - 1, v) || !inside(u + 11, v)) continue;
      roof.box(11, 0.26, 0.46, u + 5, h, v, '#aebabc');
    }
  }
  batch.merge(roof, place(x, n, a));
}

function starfactoryFront(batch, ring, h) {
  // Use the straight, highway-facing edges of the surveyed footprint.
  for (let i = 0; i < ring.length; i += 2) {
    const j = (i + 2) % ring.length;
    const dx = ring[j] - ring[i], dn = ring[j + 1] - ring[i + 1];
    const w = Math.hypot(dx, dn);
    if (dx < 2 || dn < 2 || Math.abs(dx / dn - 0.95) > 0.22 || ring[i + 1] > -985) continue;
    const x = (ring[i] + ring[j]) / 2, n = (ring[i + 1] + ring[j + 1]) / 2;
    if (x > -3090 && n > -960) continue;
    const front = new Batch();
    front.box(w, h - 0.9, 0.72, 0, 0.9, 0.25, '#323738');
    front.box(w, 7.8, 0.37, 0, 1.5, 0.73, '#58747c');
    front.box(w, 2.1, 1.35, 0, 9.3, 0.73, '#262b31');
    front.box(w, 0.35, 0.62, 0, 4.85, 0.86, '#3c4c51');
    const panes = Math.ceil(w / 4.5);
    for (let i = 0; i < panes; i++) {
      const u = w * ((i + 0.5) / panes - 0.5);
      front.box(0.28, 7.8, 0.5, u, 1.5, 0.83, '#343d41');
    }
    batch.merge(front, place(x, n, Math.atan2(dn, dx)));
  }
}

async function parking(batch, slice) {
  const r = rng(71), colors = ['#a4aeaf', '#d8d8c9', '#777e7f', '#c2a17e'];
  for (const [ring] of REGION.parking) {
    const angle = Math.atan2(ring[3] - ring[1], ring[2] - ring[0]);
    const c = Math.cos(angle), s = Math.sin(angle), box = new Batch();
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      const u = ring[i] * c + ring[i + 1] * s, v = ring[i] * s - ring[i + 1] * c;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    if (u1 - u0 < 22 || v1 - v0 < 12) continue;
    for (let u = u0 + 3; u < u1 - 2; u += 3.4) {
      const pause = slice(3);
      if (pause) await pause;
      for (let v = v0 + 5; v < v1 - 3; v += 17) {
        const x = u * c + v * s, n = u * s - v * c;
        if (!contains(ring, x, n) || !contains(ring, x - 2.5 * s, n + 2.5 * c)) continue;
        box.box(0.15, 0.045, 5, u - 1.45, 0.02, v, '#c3beac');
        if (r() < 0.34) {
          box.box(1.73, 0.76, 4.25, u, 0.12, v, colors[Math.floor(r() * colors.length)]);
          box.box(1.57, 0.47, 2.45, u, 0.86, v - 0.2, '#7d9299');
        }
      }
    }
    batch.merge(box, place(0, 0, angle));
  }
}

export async function createProduction(slice) {
  const group = new THREE.Group(), tall = new Batch(), factory = new Batch(), sheds = new Batch(), village = new Batch();
  const vehicles = new Batch();
  const random = rng(61), palette = ['#b6c1b4', '#b0bac1', '#c8bbb1', '#d2c9b2', '#c2c6ba'];
  for (const [, name, kind, height, box, ring] of REGION.buildings) {
    const pause = slice(3);
    if (pause) await pause;
    const [x, n, w, d, a] = box;
    if (name === 'S20' || name === 'B12') {
      displayVehicle(vehicles, name, x, n, height, -1.1);
    } else if (name === 'HLS Nosecone') {
      const section = new Batch();
      section.cyl(4.45, 4.5, 8, 0, 0, 0, '#bfc5c5', 16);
      section.cyl(3.9, 4.45, 4.5, 0, 8, 0, '#cdd2cf', 16);
      section.cyl(2.75, 3.9, 4.0, 0, 12.5, 0, '#d0d4d2', 16);
      section.cyl(0.5, 2.75, 4.5, 0, 16.5, 0, '#d4d9d6', 16);
      vehicles.merge(section, place(x, n));
    } else if (name.startsWith('Mega Bay')) {
      megaBay(tall, box, height, name.endsWith('2'));
    } else if (name === 'Gigabay') {
      gigaBay(tall, ring, box, height);
    } else if (name === 'Starfactory') {
      roofline(factory, ring, box, height);
      if (w > 100) starfactoryFront(factory, ring, height);
    } else if (name.toLowerCase().includes('tent')) {
      tent(sheds, box, height);
    } else if (/house|apartments|static_caravan/.test(kind)) {
      const color = palette[Math.floor(random() * palette.length)];
      const h = height || (kind === 'apartments' ? 13 : kind === 'house' ? 4.2 : 2.9);
      village.box(w, h, d, x, 0, -n, color, a);
      village.box(w + 0.25, 0.32, d + 0.25, x, h, -n, '#a4aba5', a);
    } else if (kind !== 'construction') {
      prism(sheds, ring, height || (w > 38 ? 9 : 4.2), '#c4c7be', '#d9d9cd');
    }
  }
  for (const [x, n, w, d, a, name] of REGION.stands) {
    const r = Math.min(w, d) / 2;
    const h = name.endsWith('Turntable') ? 0.5 : 2.1;
    const stand = new Batch();
    stand.cyl(r * 0.88, r, h, 0, 0, 0, STEEL, 12);
    if (h > 1) {
      for (const side of [-1, 1]) stand.box(1.2, 1.6, r * 1.5, side * r * 0.75, 0, 0, TRIM);
      stand.cyl(r * 0.64, r * 0.64, 0.12, 0, h, 0, DOOR, 12);
    }
    sheds.merge(stand, place(x, n, a));
  }
  for (const [x, n, w, d, , h] of REGION.tanks) {
    sheds.cyl(d / 2, d / 2, h || Math.min(w, 7), x, 0, -n, '#d6d7cc', 10);
  }

  await slice();
  await parking(sheds, slice);
  await slice();

  const lamps = [
    [-3384, -1115, 29, '#ffe1bd', 1.28, 136, 2.85],
    [-3352, -1198, 26, '#ffe0b3', 1.35, 138, 2.55],
    [-3297, -1091, 28, '#ffe6be', 1.35, 111, 2.8],
    [-3265, -1141, 22, '#fff0d8', 1.18, 86, 1.75],
    [-3224, -1330, 27, '#ffe1b9', 1.27, 135, 3.5],
    [-3278, -1291, 26, '#ffe4bf', 1.34, 141, 3.1],
    [-3111, -1240, 27, '#ffe5c2', 1.26, 143, 3.15],
    [-3038, -1145, 18, '#ffe6c7', 1.12, 74, 1.3],
    [-2956, -1062, 18, '#ffe6c7', 1.12, 72, 1.28],
    [-3408, -1291, 16, '#ffd9ad', 1.05, 65, 2.2],
    [-3521, -1247, 13, '#ffe4c6', 1.04, 67, 1.65],
    [-2491, -574, 10, '#ffd8a8', 0.97, 47, 1.1],
    [-1902, -438, 10, '#ffd8a8', 0.94, 43, 1.0],
    [-1201, -196, 10, '#ffd8a8', 0.89, 39, 1.15],
  ];
  const poles = new Batch();
  for (const [x, n, h] of lamps) {
    poles.box(0.48, h - 0.2, 0.48, x, 0, -n, STEEL);
    poles.box(2.5, 0.63, 0.8, x, h - 0.65, -n, TRIM);
  }
  const identity = new THREE.Matrix4();
  sheds.merge(poles, identity);
  sheds.merge(vehicles, identity);
  for (const [batch, flood] of [[tall, 1.33], [factory, .87], [sheds, .82], [village, .4]]) {
    await slice();
    group.add(batch.mesh(lit('#ffffff', { vertexColors: true, flood })));
  }
  for (const mesh of group.children) mesh.raycast = () => {};
  return { group, lamps };
}
