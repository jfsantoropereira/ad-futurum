// Turns a design (adf/0 JSON) into a THREE.Group. Used by the designer,
// the cargo bay, the Mars scenes and the preview renderer, so a design looks
// the same everywhere. A design can be drawn deployed (on Mars, the default)
// or stowed (as it ships): see docs/DESIGN_FORMAT.md.
//
// Every part is drawn inside the box the physics gives it
// (shared/design.js partHalfExtents): treads, hubs, lamps and fittings are
// inset, never added on the outside, so a design that packs never shows a
// piece poking through its pallet. tools/factory/part-bounds.mjs checks it.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { expandParts, motorGeometry, reactorGeometry } from '../../../shared/design.js';
import { MATERIALS, BATTERY_CHEM, SOLAR_TECH, MOTOR, FABRICATOR, ISRU_APPARATUS } from '../../../shared/materials.js';
import { isAdf1, resolveAdf1Params } from '../../../shared/v3/contract.js';
import { computeForwardKinematics } from '../../../shared/cad/kinematics.js';
import { toon, glow, PALETTE } from '../gfx/toon.js';

const D2R = Math.PI / 180;
const noRaycast = () => {};
// Materials are shared by every design drawn: a fleet of one design makes no
// new material per copy. Nothing may change a material it got from here.
const matCache = new Map();
function material(color, extra) {
  const key = color + (extra ? JSON.stringify(extra) : '');
  if (!matCache.has(key)) matCache.set(key, toon(color, extra));
  return matCache.get(key);
}
const glowCache = new Map();
function glowMat(color) {
  const key = String(color);
  if (!glowCache.has(key)) glowCache.set(key, glow(color));
  return glowCache.get(key);
}
const lineCache = new Map();
function lineMat(color, opacity) {
  const key = color + '|' + opacity;
  if (!lineCache.has(key)) lineCache.set(key, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
  return lineCache.get(key);
}
/** edges() from toon.js, with the shared line material. */
function edgeLines(geometry, color = PALETTE.ink, opacity = 0.35, angle = 28) {
  const lines = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, angle), lineMat(color, opacity));
  lines.raycast = noRaycast;
  return lines;
}

function wedgeGeometry(x, y, z) {
  const hx = x / 2, hy = y / 2, hz = z / 2;
  // right-triangular prism: full height at +X, zero at -X
  const v = [
    [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz],
    [-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz],
  ];
  const f = [[0, 2, 1], [3, 4, 5], [0, 1, 4], [0, 4, 3], [1, 2, 5], [1, 5, 4], [0, 3, 5], [0, 5, 2]];
  const pos = [];
  for (const t of f) for (const i of t) pos.push(...v[i]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/** Segment count scaled by opt.detail (1 = full), never below a readable minimum. */
const seg = (n, k, min = 6) => Math.max(min, Math.round(n * k));

/**
 * Painted gores on a big fabric shell: alternate panels a shade apart and a
 * hairline at each seam, so a dome reads as a sewn shape, not one pale tone.
 * The shell is drawn a hair inside its radius so the seams sit on it.
 */
const SEAM_MIN_R = 1.2;
function goreShell(geo, color, r, n) {
  const g = geo.toNonIndexed();
  const pos = g.attributes.position, cols = new Float32Array(pos.count * 3);
  const a = new THREE.Color(color), b = a.clone().multiplyScalar(0.9);
  for (let i = 0; i < pos.count; i += 3) {
    let x = 0, z = 0;
    for (let k = 0; k < 3; k++) { x += pos.getX(i + k); z += pos.getZ(i + k); }
    const gore = Math.floor(((Math.atan2(z, x) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2 / n));
    const c = gore % 2 ? b : a;
    for (let k = 0; k < 3; k++) cols.set([c.r, c.g, c.b], (i + k) * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  geo.dispose();
  return new THREE.Mesh(g, material('#ffffff', { vertexColors: true }));
}
function seamLines(r, n, y0, y1, profile) {
  const pts = [];
  const steps = 16;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    for (let k = 0; k < steps; k++) {
      const t0 = k / steps, t1 = (k + 1) / steps;
      const [r0, h0] = profile(t0), [r1, h1] = profile(t1);
      pts.push(c * r0, y0 + (y1 - y0) * h0, s * r0, c * r1, y0 + (y1 - y0) * h1, s * r1);
    }
  }
  const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const l = new THREE.LineSegments(geo, lineMat(PALETTE.ink, 0.28));
  l.raycast = noRaycast;
  return l;
}

function mesh(geometry, color, withEdges, extra) {
  const m = new THREE.Mesh(geometry, material(color, extra));
  if (withEdges) m.add(edgeLines(geometry));
  return m;
}

function plate(w, h, d, color, x, y, z, withEdges) {
  const m = mesh(new THREE.BoxGeometry(w, h, d), color, withEdges);
  m.position.set(x, y, z);
  return m;
}

/** Hairlines across a packed fabric box, so it reads as folded cloth, not a crate. */
function foldLines(x, y, z) {
  const pts = [], n = Math.max(2, Math.min(7, Math.round(y / 0.07)));
  for (let i = 1; i < n; i++) {
    const yy = -y / 2 + (i * y) / n, k = 0.5 - 0.012 * (i % 2);
    pts.push(-x * k, yy, z / 2 + 0.002, x * k, yy, z / 2 + 0.002, -x * k, yy, -z / 2 - 0.002, x * k, yy, -z / 2 - 0.002);
    pts.push(x / 2 + 0.002, yy, -z * k, x / 2 + 0.002, yy, z * k, -x / 2 - 0.002, yy, -z * k, -x / 2 - 0.002, yy, z * k);
  }
  const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const l = new THREE.LineSegments(geo, lineMat(PALETTE.ink, 0.3));
  l.raycast = noRaycast;
  return l;
}

/**
 * A fission reactor as reactorGeometry() sizes it: a squat core with cooling
 * fins below, the square radiator directly above, heat pipes fanning out
 * across it. Centred on its envelope, like every other part.
 */
function reactorPart(p, g, E) {
  const r = reactorGeometry(p);
  const h = r.size[1], R = r.body_diameter_m / 2, bh = r.body_height_m, t = r.radiator_thickness_m, side = r.radiator_side_m;
  const y0 = -h / 2;
  const core = p.color || '#a9aeb6';
  const body = mesh(new THREE.CylinderGeometry(R * 0.92, R, bh, 24), core, E);
  body.position.y = y0 + bh / 2; g.add(body);
  // two dark bands and a pale cap mark it as a pressure vessel, not a tank
  for (const f of [0.22, 0.62]) {
    const band = mesh(new THREE.CylinderGeometry(R * 1.02 - f * 0.08 * R, R * 1.03 - f * 0.08 * R, bh * 0.07, 24), '#2b2d33', false);
    band.position.y = y0 + bh * f; g.add(band);
  }
  const cap = mesh(new THREE.CylinderGeometry(R * 0.6, R * 0.9, Math.min(bh * 0.08, 0.12), 24), PALETTE.paper, false);
  cap.position.y = y0 + bh - Math.min(bh * 0.04, 0.06); g.add(cap);
  // cooling fins standing out from the core, still inside the radiator's square
  const fin = new THREE.BoxGeometry(R * 0.42, bh * 0.62, Math.max(0.01, R * 0.05));
  for (let i = 0; i < 8; i++) {
    const a = ((i + 0.5) / 8) * Math.PI * 2, m = mesh(fin, '#6d727c', false);
    m.position.set(Math.cos(a) * R * 1.0, y0 + bh * 0.42, Math.sin(a) * R * 1.0); m.rotation.y = -a; g.add(m);
  }
  // the radiation mark, painted on two sides of the vessel
  const d = Math.min(bh * 0.15, R * 0.5);
  for (const side of [0, Math.PI]) {
    const mark = new THREE.Group();
    mark.add(mesh(new THREE.CircleGeometry(d, 32), '#f0c534', false));
    for (let k = 0; k < 3; k++) {
      const blade = mesh(new THREE.RingGeometry(d * 0.24, d * 0.86, 16, 1, Math.PI / 6 + (k * 2 * Math.PI) / 3, Math.PI / 3), '#1c1a17', false);
      blade.position.z = 0.002; mark.add(blade);
    }
    const dot = mesh(new THREE.CircleGeometry(d * 0.15, 16), '#1c1a17', false); dot.position.z = 0.002; mark.add(dot);
    mark.position.set(Math.cos(side) * (R * 0.96 + 0.004), y0 + bh * 0.42, -Math.sin(side) * (R * 0.96 + 0.004));
    mark.rotation.y = side + Math.PI / 2;
    g.add(mark);
  }
  // radiator: pale plate, dark frame, heat pipes from the centre out to the edge
  // the plate is a little thinner than its slot so the pipes drawn on it stay inside the part
  const plateY = h / 2 - t / 2, plateC = '#e9e6df', inset = Math.min(0.004, t * 0.1);
  const plate = mesh(new THREE.BoxGeometry(side, t - 2 * inset, side), plateC, E);
  plate.position.y = plateY; g.add(plate);
  const pts = [], n = Math.max(8, Math.min(24, Math.round(side * 4)));
  for (let i = 0; i < n; i++) {
    const u = -side / 2 + ((i + 0.5) * side) / n;
    for (const yy of [t / 2 - inset * 0.25, -t / 2 + inset * 0.25]) pts.push(0, plateY + yy, 0, u, plateY + yy, side / 2, 0, plateY + yy, 0, u, plateY + yy, -side / 2, 0, plateY + yy, 0, side / 2, plateY + yy, u, 0, plateY + yy, 0, -side / 2, plateY + yy, u);
  }
  const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const pipes = new THREE.LineSegments(lg, lineMat('#2b2d33', 0.45));
  pipes.raycast = noRaycast; g.add(pipes);
  // the hub is flush with the plate's top and stands proud below it, into the core
  const hub = mesh(new THREE.CylinderGeometry(Math.min(R * 0.5, side * 0.12), Math.min(R * 0.5, side * 0.12), t * 1.6, 16), '#2b2d33', false);
  hub.position.y = h / 2 - t * 0.8; g.add(hub);
}

function buildPart(p, out, opt) {
  const E = opt.edges, k = opt.detail;
  const mat = MATERIALS[p.material];
  const color = p.color || mat?.color;
  const g = new THREE.Group();
  switch (p.type) {
    case 'box': {
      g.add(mesh(new THREE.BoxGeometry(...p.size), color, E));
      if (p.folded) g.add(foldLines(...p.size));
      break;
    }
    case 'reactor': reactorPart(p, g, E); break;
    case 'fabricator': g.add(mesh(new THREE.BoxGeometry(...p.size), color ?? FABRICATOR.color, E)); break;
    case 'co2_capture': case 'water_extractor': case 'electrolyzer': case 'sabatier_reactor': case 'smelter':
      g.add(mesh(new THREE.BoxGeometry(...p.size), color ?? ISRU_APPARATUS[p.type].color, E)); break;
    case 'wedge': g.add(mesh(wedgeGeometry(...p.size), color, E)); break;
    case 'cylinder': g.add(mesh(new THREE.CylinderGeometry(p.radius_top ?? p.radius, p.radius, p.height, seg(28, k), 1, !!p.open), color, E, p.open ? { side: THREE.DoubleSide } : undefined)); break;
    case 'sphere': g.add(mesh(new THREE.SphereGeometry(p.radius, seg(28, k), seg(18, k, 4)), color, false)); break;
    case 'hemisphere': {
      const r = p.radius;
      if (opt.seams && p.material === 'fabric' && r >= SEAM_MIN_R) {
        const n = Math.max(8, Math.min(24, 2 * Math.round(Math.PI * r / 1.4)));
        const shell = goreShell(new THREE.SphereGeometry(r * 0.996, n * 4, 14, 0, Math.PI * 2, 0, Math.PI / 2), color, r, n);
        g.add(shell);
        g.add(seamLines(r, n, 0, r, (t) => [r * Math.cos(t * Math.PI / 2), Math.sin(t * Math.PI / 2)]));
        const base = mesh(new THREE.CircleGeometry(r, 48), color, false);
        base.rotation.x = Math.PI / 2; g.add(base);
        break;
      }
      // pos is the centre of the flat base (shared/design.js partCenterOffset)
      g.add(mesh(new THREE.SphereGeometry(r, seg(32, k), seg(14, k, 4), 0, Math.PI * 2, 0, Math.PI / 2), color, false));
      const base = mesh(new THREE.CircleGeometry(r, seg(32, k)), color, false);
      base.rotation.x = Math.PI / 2; g.add(base);
      break;
    }
    case 'capsule': g.add(mesh(new THREE.CapsuleGeometry(p.radius, Math.max(0.001, (p.height ?? 2 * p.radius) - 2 * p.radius), seg(8, k, 3), seg(24, k)), color, false)); break;
    case 'battery': {
      const chem = BATTERY_CHEM[p.chem] || BATTERY_CHEM.nmc;
      const c = p.color || chem.color;
      if (p.radius) g.add(mesh(new THREE.CylinderGeometry(p.radius, p.radius, p.height, 24), c, E));
      else {
        // the terminal strip stands proud of a body a little lower than the part
        const [x, y, z] = p.size, th = Math.min(0.02, y * 0.1);
        const body = mesh(new THREE.BoxGeometry(x, y - th / 2, z), c, E);
        body.position.y = -th / 4; g.add(body);
        g.add(plate(x * 0.9, th, z * 0.12, PALETTE.paper, 0, y / 2 - th / 2, 0, false));
      }
      break;
    }
    case 'motor': {
      const m = motorGeometry(p);
      // can and shaft together fill the motor's length
      const can = mesh(new THREE.CylinderGeometry(m.radius, m.radius, m.length * 0.8, seg(20, k)), p.color || MOTOR.color, E);
      can.position.y = -m.length * 0.1; g.add(can);
      const shaft = mesh(new THREE.CylinderGeometry(m.radius * 0.25, m.radius * 0.25, m.length * 0.25, 10), PALETTE.steel, false);
      shaft.position.y = m.length * 0.375; g.add(shaft);
      break;
    }
    case 'wheel': {
      // treads stand out of a slightly smaller tyre, so their tips are the wheel's radius
      const r = p.radius, w = p.width, rt = r * 0.94;
      const spin = new THREE.Group();
      const tireGeo = new THREE.CylinderGeometry(rt, rt, w * 0.96, seg(22, k)); tireGeo.rotateX(Math.PI / 2);
      spin.add(mesh(tireGeo, p.color || (mat ? mat.color : '#55565c'), false));
      const hubGeo = new THREE.CylinderGeometry(r * 0.45, r * 0.45, w, 14); hubGeo.rotateX(Math.PI / 2);
      spin.add(mesh(hubGeo, PALETTE.paper, false));
      const n = Math.max(8, Math.round(r * 30 * Math.min(1, k)));
      const tread = new THREE.BoxGeometry(r * 0.09, r * 0.12, w);
      // the box's outer corners must also stay inside the radius
      const rc = Math.sqrt(r * r - (r * 0.045) ** 2) - r * 0.06;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const t = mesh(tread, PALETTE.ink, false);
        t.position.set(Math.cos(a) * rc, Math.sin(a) * rc, 0); t.rotation.z = a + Math.PI / 2;
        spin.add(t);
      }
      g.add(spin);
      out.wheels.push({ pivot: g, spin, part: p });
      break;
    }
    case 'rotor': {
      const r = p.radius, blades = Math.max(2, Math.min(8, Math.floor(p.blades || 2))), chord = p.chord || 0.12 * r;
      const spin = new THREE.Group();
      spin.add(mesh(new THREE.CylinderGeometry(r * 0.08, r * 0.08, r * 0.1 + 0.03, 12), MOTOR.color, false));
      for (let i = 0; i < blades; i++) {
        const b = mesh(new THREE.BoxGeometry(r * 0.94, Math.max(0.006, chord * 0.08), chord), PALETTE.ink, false);
        const pivot = new THREE.Group(); pivot.rotation.y = (i / blades) * Math.PI * 2;
        b.position.x = r * 0.5; b.rotation.x = 0.18; pivot.add(b); spin.add(pivot);
      }
      g.add(spin);
      out.rotors.push({ pivot: g, spin, part: p });
      break;
    }
    case 'scoop': {
      const w = p.width, d = p.depth * 1.5, c = color || MATERIALS.steel.color, t = Math.max(0.01, d * 0.06);
      g.add(plate(d * 1.6, t, w, c, 0, -d / 2, 0, E));
      g.add(plate(t, d, w, c, -d * 0.8, 0, 0, E));
      g.add(plate(d * 1.6, d, t, c, 0, 0, w / 2 - t / 2, E));
      g.add(plate(d * 1.6, d, t, c, 0, 0, -w / 2 + t / 2, E));
      const teeth = Math.max(3, Math.round(w / 0.2));
      for (let i = 0; i < teeth; i++) g.add(plate(d * 0.35, t * 1.5, w / teeth * 0.4, PALETTE.ink, d * 0.8, -d / 2, -w / 2 + (i + 0.5) * w / teeth, false));
      out.scoops.push({ object: g, part: p });
      break;
    }
    case 'hopper': {
      const [x, y, z] = p.size, c = color || MATERIALS.aluminum.color, t = Math.max(0.01, p.shell || 0.01);
      // Offset the wall faces from the Mule's bed rails by a millimetre.
      const w = x - 0.002, d = z - 0.002;
      g.add(plate(w, t, d, c, 0, -y / 2 + t / 2, 0, E));
      const inside = Math.max(0.001, d - 2 * t);
      g.add(plate(t, y, inside, c, -w / 2 + t / 2, 0, 0, E));
      g.add(plate(t, y, inside, c, w / 2 - t / 2, 0, 0, E));
      g.add(plate(w, y, t, c, 0, 0, -d / 2 + t / 2, E));
      g.add(plate(w, y, t, c, 0, 0, d / 2 - t / 2, E));
      const fill = mesh(new THREE.BoxGeometry(Math.max(0.001, w - 2 * t), 0.01, inside), PALETTE.marsDust, false);
      fill.visible = false; fill.position.y = -y / 2 + t; g.add(fill);
      out.hoppers.push({ object: g, fill, part: p, height: y - t });
      break;
    }
    case 'solar_panel': {
      const tech = SOLAR_TECH[p.tech] || SOLAR_TECH.silicon;
      const [x, z] = p.size;
      const inset = Math.min(0.05, x * 0.02, z * 0.02);
      g.add(mesh(new THREE.BoxGeometry(x, 0.032, z), p.color || tech.color, false));
      const frame = new THREE.BoxGeometry(x, 0.034, z);
      g.add(edgeLines(frame, PALETTE.paper, 0.7));
      frame.dispose();
      const cols = Math.min(12, Math.max(1, Math.round(x / 0.5))), rows = Math.min(12, Math.max(1, Math.round(z / 0.5)));
      const pts = [];
      for (let i = 1; i < cols; i++) { const xx = -x / 2 + (i * x) / cols; pts.push(xx, 0.0175, -z / 2 + inset, xx, 0.0175, z / 2 - inset); }
      for (let j = 1; j < rows; j++) { const zz = -z / 2 + (j * z) / rows; pts.push(-x / 2 + inset, 0.0175, zz, x / 2 - inset, 0.0175, zz); }
      if (pts.length) {
        const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
        const lines = new THREE.LineSegments(lg, lineMat(PALETTE.paper, 0.35));
        lines.raycast = noRaycast; g.add(lines);
      }
      break;
    }
    case 'tank': {
      const h = Math.max(p.height ?? 2 * p.radius, 2 * p.radius);
      g.add(mesh(new THREE.CapsuleGeometry(p.radius, Math.max(0.001, h - 2 * p.radius), seg(8, k, 3), seg(24, k)), color || MATERIALS.aluminum.color, false));
      break;
    }
    case 'computer': {
      const [x, y, z] = p.size;
      // the lamps stand on the front face of a case a little shallower than the part
      const lx = Math.min(0.012, x * 0.1);
      const box = mesh(new THREE.BoxGeometry(x - lx, y, z), p.color || '#23262b', E);
      box.position.x = -lx / 2; g.add(box);
      const rows = Math.min(10, Math.max(2, Math.round(y / 0.25)));
      for (let i = 0; i < rows; i++) {
        const led = new THREE.Mesh(new THREE.BoxGeometry(lx, 0.02, z * 0.7), glowMat(i % 3 ? '#7fe0c0' : PALETTE.accent));
        led.position.set(x / 2 - lx / 2, -y / 2 + ((i + 0.5) * y) / rows, 0); g.add(led);
      }
      break;
    }
    case 'light': {
      const r = p.radius || 0.08;
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(r, 12, 8), glowMat(p.color || '#ffe2b0'));
      g.add(bulb);
      out.lights.push({ object: g, part: p });
      break;
    }
    case 'starlink': {
      const [x, z] = Array.isArray(p.size) ? p.size : [0.59, 0.38];
      // the part is 6 cm tall: a dish face on top, its stem below, both inside
      const H = 0.03, t = Math.min(0.02, Math.max(0.012, Math.min(x, z) * 0.04));
      const face = mesh(new THREE.BoxGeometry(x, t, z), p.color || PALETTE.paper, E);
      face.position.y = H - t / 2; g.add(face);
      const r = Math.max(0.012, Math.min(x, z) * 0.05);
      const stem = mesh(new THREE.CylinderGeometry(r, r, 2 * H - t, 8), PALETTE.ink, false);
      stem.position.y = -t / 2; g.add(stem);
      out.links.push({ object: g, part: p });
      break;
    }
    case 'antenna': {
      const r = p.radius;
      const pts = [];
      // The feed reaches the mount while the reflector clears the mast behind it.
      for (let i = 0; i <= 10; i++) {
        const t = i / 10;
        pts.push(new THREE.Vector2(t * r * 0.94, r * (-0.1 + t * t * 0.35)));
      }
      g.add(mesh(new THREE.LatheGeometry(pts, seg(28, k)), p.color || PALETTE.paper, false, { side: THREE.DoubleSide }));
      const feed = mesh(new THREE.CylinderGeometry(r * 0.03, r * 0.03, r * 0.5, 6), PALETTE.ink, false);
      g.add(feed);
      break;
    }
    default: break;
  }
  g.position.set(...p.pos);
  g.rotation.set(p.rot[0] * D2R, p.rot[1] * D2R, p.rot[2] * D2R, 'XYZ');
  g.userData.part = p;
  return g;
}

// ---- adf/1 articulated client mesh adapter (V3 Orch 1) ----

function buildSketchShape2D(sketch) {
  const shape = new THREE.Shape();
  const cx = sketch?.center?.[0] ?? 0;
  const cy = sketch?.center?.[1] ?? 0;
  if (!sketch) return shape;
  switch (sketch.kind) {
    case 'rect': {
      const [w, h] = sketch.size;
      shape.moveTo(cx - w / 2, cy - h / 2);
      shape.lineTo(cx + w / 2, cy - h / 2);
      shape.lineTo(cx + w / 2, cy + h / 2);
      shape.lineTo(cx - w / 2, cy + h / 2);
      shape.closePath();
      break;
    }
    case 'rounded_rect': {
      const [w, h] = sketch.size;
      const r = Math.max(0.001, Math.min(sketch.radius, w / 2 - 1e-4, h / 2 - 1e-4));
      const x0 = cx - w / 2, y0 = cy - h / 2, x1 = cx + w / 2, y1 = cy + h / 2;
      shape.moveTo(x0 + r, y0);
      shape.lineTo(x1 - r, y0);
      shape.absarc(x1 - r, y0 + r, r, -Math.PI / 2, 0, false);
      shape.lineTo(x1, y1 - r);
      shape.absarc(x1 - r, y1 - r, r, 0, Math.PI / 2, false);
      shape.lineTo(x0 + r, y1);
      shape.absarc(x0 + r, y1 - r, r, Math.PI / 2, Math.PI, false);
      shape.lineTo(x0, y0 + r);
      shape.absarc(x0 + r, y0 + r, r, Math.PI, Math.PI * 1.5, false);
      shape.closePath();
      break;
    }
    case 'circle': {
      shape.absarc(cx, cy, sketch.radius, 0, Math.PI * 2, false);
      break;
    }
    case 'polygon': {
      const pts = sketch.points ?? [];
      if (pts.length >= 3) {
        shape.moveTo(pts[0][0] + cx, pts[0][1] + cy);
        for (let i = 1; i < pts.length; i++) shape.lineTo(pts[i][0] + cx, pts[i][1] + cy);
        shape.closePath();
      }
      break;
    }
    case 'path': {
      const st = sketch.start ?? [0, 0];
      shape.moveTo(st[0] + cx, st[1] + cy);
      for (const s of sketch.segments ?? []) {
        if (Array.isArray(s.to)) shape.lineTo(s.to[0] + cx, s.to[1] + cy);
      }
      if (sketch.closed !== false) shape.closePath();
      break;
    }
    default:
      break;
  }
  return shape;
}

function buildCadNodeFallback(cad, color, opt) {
  const g = new THREE.Group();
  if (!cad || typeof cad !== 'object') return g;
  const E = opt.edges, k = opt.detail;

  switch (cad.op) {
    case 'box':
      g.add(mesh(new THREE.BoxGeometry(...cad.size), color, E));
      break;
    case 'wedge':
      g.add(mesh(wedgeGeometry(...cad.size), color, E));
      break;
    case 'cylinder':
      g.add(mesh(new THREE.CylinderGeometry(cad.radius_top ?? cad.radius, cad.radius, cad.height, seg(20, k)), color, E));
      break;
    case 'capsule':
      g.add(mesh(new THREE.CapsuleGeometry(cad.radius, Math.max(0.001, cad.height - 2 * cad.radius), seg(6, k, 3), seg(18, k)), color, false));
      break;
    case 'sphere':
      g.add(mesh(new THREE.SphereGeometry(cad.radius, seg(20, k), seg(12, k, 4)), color, false));
      break;
    case 'hemisphere': {
      const r = cad.radius;
      g.add(mesh(new THREE.SphereGeometry(r, seg(20, k), seg(10, k, 4), 0, Math.PI * 2, 0, Math.PI / 2), color, false));
      const base = mesh(new THREE.CircleGeometry(r, seg(20, k)), color, false);
      base.rotation.x = Math.PI / 2;
      g.add(base);
      break;
    }
    case 'extrude': {
      const shape = buildSketchShape2D(cad.sketch);
      const geo = new THREE.ExtrudeGeometry(shape, { depth: cad.depth, bevelEnabled: false, curveSegments: seg(10, k, 4) });
      geo.translate(0, 0, -cad.depth / 2);
      const plane = cad.plane ?? 'XZ';
      if (plane === 'XZ') geo.rotateX(Math.PI / 2);
      else if (plane === 'YZ') geo.rotateY(Math.PI / 2);
      g.add(mesh(geo, color, E));
      break;
    }
    case 'revolve': {
      const pts = [];
      const sk = cad.sketch;
      if (sk?.kind === 'polygon' && Array.isArray(sk.points)) {
        for (const p of sk.points) pts.push(new THREE.Vector2(Math.max(0, p[0]), p[1]));
        if (sk.points.length) pts.push(new THREE.Vector2(Math.max(0, sk.points[0][0]), sk.points[0][1]));
      } else if (sk?.kind === 'rect' || sk?.kind === 'rounded_rect') {
        const [w, h] = sk.size;
        const cx = sk.center?.[0] ?? w / 2, cy = sk.center?.[1] ?? 0;
        const r0 = Math.max(0, cx - w / 2), r1 = Math.max(0.001, cx + w / 2);
        pts.push(new THREE.Vector2(r0, cy - h / 2), new THREE.Vector2(r1, cy - h / 2), new THREE.Vector2(r1, cy + h / 2), new THREE.Vector2(r0, cy + h / 2), new THREE.Vector2(r0, cy - h / 2));
      } else {
        const r = sk?.radius ?? 0.2;
        pts.push(new THREE.Vector2(0, -r), new THREE.Vector2(r, -r), new THREE.Vector2(r, r), new THREE.Vector2(0, r));
      }
      const angleRad = ((cad.angle ?? 360) * D2R);
      const geo = new THREE.LatheGeometry(pts, seg(20, k), 0, angleRad);
      if (cad.axis === 'X') geo.rotateZ(-Math.PI / 2);
      else if (cad.axis === 'Z') geo.rotateX(Math.PI / 2);
      g.add(mesh(geo, color, false));
      break;
    }
    case 'loft': {
      const secs = [...(cad.sections ?? [])].sort((a, b) => a.offset - b.offset);
      const h = secs.length >= 2 ? Math.max(0.01, secs[secs.length - 1].offset - secs[0].offset) : 0.2;
      const mid = secs.length >= 2 ? 0.5 * (secs[0].offset + secs[secs.length - 1].offset) : 0;
      const sizeOf = (sk) => {
        if (sk?.kind === 'circle') return sk.radius;
        if (sk?.size) return 0.5 * Math.max(sk.size[0], sk.size[1]);
        return 0.2;
      };
      const rBot = sizeOf(secs[0]?.sketch);
      const rTop = sizeOf(secs[secs.length - 1]?.sketch);
      const geo = new THREE.CylinderGeometry(rTop, rBot, h, seg(16, k));
      const plane = cad.plane ?? 'XZ';
      if (plane === 'XY') { geo.rotateX(Math.PI / 2); geo.translate(0, 0, mid); }
      else if (plane === 'YZ') { geo.rotateZ(-Math.PI / 2); geo.translate(mid, 0, 0); }
      else { geo.translate(0, mid, 0); }
      g.add(mesh(geo, color, E));
      break;
    }
    case 'boolean': {
      if (cad.a) g.add(buildCadNodeFallback(cad.a, color, opt));
      if (cad.mode === 'union') {
        const bs = Array.isArray(cad.b) ? cad.b : [cad.b];
        for (const b of bs) if (b) g.add(buildCadNodeFallback(b, color, opt));
      }
      break;
    }
    case 'shell':
    case 'fillet':
    case 'chamfer':
    case 'transform': {
      if (cad.target) g.add(buildCadNodeFallback(cad.target, color, opt));
      break;
    }
    default:
      break;
  }

  if (Array.isArray(cad.pos)) g.position.set(cad.pos[0], cad.pos[1], cad.pos[2]);
  if (Array.isArray(cad.rot)) g.rotation.set(cad.rot[0] * D2R, cad.rot[1] * D2R, cad.rot[2] * D2R, 'XYZ');
  return g;
}

function buildTessellatedSolidMesh(solidMesh, fallbackColor, withEdges) {
  const geo = new THREE.BufferGeometry();
  const verts = solidMesh.vertices instanceof Float32Array ? solidMesh.vertices : new Float32Array(solidMesh.vertices);
  geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
  if (solidMesh.normals && solidMesh.normals.length === verts.length) {
    const norms = solidMesh.normals instanceof Float32Array ? solidMesh.normals : new Float32Array(solidMesh.normals);
    geo.setAttribute('normal', new THREE.BufferAttribute(norms, 3));
  }
  if (solidMesh.triangles && solidMesh.triangles.length >= 3) {
    const idx = solidMesh.triangles instanceof Uint32Array ? solidMesh.triangles : new Uint32Array(solidMesh.triangles);
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
  }
  if (!geo.attributes.normal) geo.computeVertexNormals();
  const color = solidMesh.color || fallbackColor || MATERIALS[solidMesh.material]?.color || '#8a8f96';
  // Keep edge overlays fast & within client triangle budget
  const triCount = (solidMesh.triangles?.length ?? verts.length / 3) / 3;
  return mesh(geo, color, withEdges && triCount <= 1500);
}

function inferWheelDims(comp, link) {
  let r = Number.isFinite(comp.radius) && comp.radius > 0 ? comp.radius : null;
  let w = Number.isFinite(comp.width) && comp.width > 0 ? comp.width : null;
  if (r === null || w === null) {
    for (const s of link.solids ?? []) {
      const cad = s?.cad;
      if (cad?.op === 'cylinder') {
        if (r === null && Number.isFinite(cad.radius) && cad.radius > 0) r = cad.radius;
        if (w === null && Number.isFinite(cad.height) && cad.height > 0) w = cad.height;
      }
    }
  }
  return { r: r ?? 0.28, w: w ?? 0.18 };
}

function buildWheelDriveDetail(comp, link, resolved, opt) {
  const { r, w } = inferWheelDims(comp, link);
  const g = new THREE.Group();
  g.name = `${link.id}_wheel_detail`;
  const proud = Math.min(0.01, Math.max(0.003, w * 0.03));

  // Central pale hub cap and dark axle nut, proud of both side faces so wheel spin reads cleanly.
  const hubGeo = new THREE.CylinderGeometry(r * 0.34, r * 0.34, w + proud * 2, seg(14, opt.detail, 8));
  hubGeo.rotateX(Math.PI / 2);
  g.add(mesh(hubGeo, PALETTE.paper, false));

  const nutGeo = new THREE.CylinderGeometry(r * 0.13, r * 0.13, w + proud * 3, 8);
  nutGeo.rotateX(Math.PI / 2);
  g.add(mesh(nutGeo, PALETTE.ink, false));

  // Three radial spokes plus an asymmetric index bar stay strictly inside wheel radius `r`
  // so ground contact and bounding-box height remain exact while rotation is unmistakable.
  const spokeLen = r * 0.54;
  const spokeThick = Math.max(0.014, r * 0.11);
  const spokeMid = r * 0.52;
  const spokeGeo = new THREE.BoxGeometry(spokeLen, spokeThick, w + proud * 1.4);
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    const spoke = mesh(spokeGeo, PALETTE.paper, false);
    spoke.position.set(Math.cos(a) * spokeMid, Math.sin(a) * spokeMid, 0);
    spoke.rotation.z = a;
    g.add(spoke);
  }

  const indexGeo = new THREE.BoxGeometry(r * 0.26, Math.max(0.016, r * 0.12), w + proud * 2.2);
  const indexBar = mesh(indexGeo, PALETTE.ink, false);
  indexBar.position.set(r * 0.66, 0, 0);
  g.add(indexBar);

  // Align local +Z with the driving joint axis (default +Z).
  const joint = (resolved.joints ?? []).find((j) => j.id === comp.joint);
  const axis = Array.isArray(joint?.axis) && joint.axis.length === 3
    ? new THREE.Vector3(joint.axis[0], joint.axis[1], joint.axis[2])
    : new THREE.Vector3(0, 0, 1);
  if (axis.lengthSq() > 1e-8) {
    axis.normalize();
    if (Array.isArray(joint?.child_rot) && joint.child_rot.length === 3) {
      axis.applyEuler(new THREE.Euler(joint.child_rot[0] * D2R, joint.child_rot[1] * D2R, joint.child_rot[2] * D2R, 'XYZ'));
    }
    if (axis.z < -0.9999) g.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI);
    else g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), axis);
  }

  if (Array.isArray(comp.pos) && comp.pos.length === 3) {
    g.position.set(comp.pos[0], comp.pos[1], comp.pos[2]);
  }
  return g;
}

function _alignUpToDir(group, dir) {
  const up = new THREE.Vector3(0, 1, 0);
  if (dir.y < -0.9999) group.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI);
  else group.quaternion.setFromUnitVectors(up, dir);
}

function buildDamperDetail(comp, resolved, opt) {
  const g = new THREE.Group();
  const k = opt.detail ?? 0.85;
  const bodyColor = comp.color || '#d97706';
  const joint = typeof comp.joint === 'string' && comp.joint
    ? (resolved.joints ?? []).find((j) => j.id === comp.joint)
    : null;

  let p1Local;
  if (Array.isArray(comp.pos) && comp.pos.length === 3) {
    p1Local = new THREE.Vector3(comp.pos[0], comp.pos[1], comp.pos[2]);
  } else if (joint && comp.link === joint.child && Array.isArray(joint.child_pos) && joint.child_pos.length === 3) {
    p1Local = new THREE.Vector3(joint.child_pos[0], joint.child_pos[1], joint.child_pos[2]);
  } else if (joint && comp.link === joint.parent && Array.isArray(joint.parent_pos) && joint.parent_pos.length === 3) {
    p1Local = new THREE.Vector3(joint.parent_pos[0], joint.parent_pos[1], joint.parent_pos[2]);
  } else {
    p1Local = new THREE.Vector3(0, 0, 0);
  }

  // Mode A: rotary/joint damper cartridge collar aligned to the joint axis at its anchor
  const collar = mesh(new THREE.CylinderGeometry(0.048, 0.048, 0.056, seg(16, k, 8)), bodyColor, opt.edges);
  g.add(collar);
  const core = mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.068, seg(12, k, 6)), PALETTE.steel, false);
  g.add(core);
  g.position.copy(p1Local);

  if (joint && Array.isArray(joint.axis) && joint.axis.length === 3) {
    const axis = new THREE.Vector3(joint.axis[0], joint.axis[1], joint.axis[2]);
    if (axis.lengthSq() > 1e-8) {
      axis.normalize();
      if (comp.link === joint.child && Array.isArray(joint.child_rot) && joint.child_rot.length === 3) {
        axis.applyEuler(new THREE.Euler(joint.child_rot[0] * D2R, joint.child_rot[1] * D2R, joint.child_rot[2] * D2R, 'XYZ'));
      }
      _alignUpToDir(g, axis);
    }
  }
  return g;
}

const _dmP1 = new THREE.Vector3();
const _dmP2 = new THREE.Vector3();
const _dmDelta = new THREE.Vector3();
const _dmDir = new THREE.Vector3();

function updateDynamicDamper(entry, links, syncWorld = false) {
  const link1 = links[entry.link1];
  const link2 = links[entry.link2];
  const strut = entry.strut;
  if (!link1 || !link2 || !strut) return;

  _dmP1.copy(entry.pos1).applyQuaternion(link1.quaternion).add(link1.position);
  _dmP2.copy(entry.pos2).applyQuaternion(link2.quaternion).add(link2.position);
  _dmDelta.subVectors(_dmP2, _dmP1);
  const len = _dmDelta.length();

  if (len <= 1e-4) {
    entry.cyl.visible = false;
    entry.rod.visible = false;
    entry.eye2.visible = false;
    for (let i = 0; i < entry.coils.length; i++) entry.coils[i].visible = false;
    // Keep eye1 visible at zero scale so Three.js still fires its onBeforeRender hook if the strut extends again.
    entry.eye1.visible = true;
    entry.eye1.scale.setScalar(0);
    entry.eye1.updateMatrix();
    entry.eye1.updateMatrixWorld(true);
    entry.lastP1.copy(link1.position);
    entry.lastQ1.copy(link1.quaternion);
    entry.lastP2.copy(link2.position);
    entry.lastQ2.copy(link2.quaternion);
    entry.initialized = true;
    return;
  }
  strut.visible = true;
  entry.cyl.visible = true;
  entry.rod.visible = true;
  entry.eye1.visible = true;
  entry.eye1.scale.setScalar(1);
  entry.eye2.visible = true;
  for (let i = 0; i < entry.coils.length; i++) entry.coils[i].visible = true;
  _dmDir.copy(_dmDelta).divideScalar(len);
  strut.position.copy(_dmP1);
  _alignUpToDir(strut, _dmDir);

  const cylLen = Math.max(0.01, Math.min(entry.bodyLen, len * 0.85));
  entry.cyl.scale.set(1, cylLen, 1);
  entry.cyl.position.y = cylLen * 0.5;

  const rodLen = Math.max(0.01, Math.min(entry.rodLen, len));
  entry.rod.scale.set(1, rodLen, 1);
  entry.rod.position.y = len - rodLen * 0.5;

  entry.eye1.position.y = 0;
  entry.eye2.position.y = len;

  const coils = entry.coils;
  const nCoils = coils.length;
  for (let i = 0; i < nCoils; i++) {
    const frac = 0.14 + (i / Math.max(1, nCoils - 1)) * 0.68;
    coils[i].position.y = len * frac;
  }

  entry.lastP1.copy(link1.position);
  entry.lastQ1.copy(link1.quaternion);
  entry.lastP2.copy(link2.position);
  entry.lastQ2.copy(link2.quaternion);
  entry.initialized = true;

  if (syncWorld && strut.parent) {
    strut.updateMatrix();
    strut.matrixWorld.multiplyMatrices(strut.parent.matrixWorld, strut.matrix);
    for (let i = 0; i < strut.children.length; i++) {
      const ch = strut.children[i];
      ch.updateMatrix();
      ch.matrixWorld.multiplyMatrices(strut.matrixWorld, ch.matrix);
    }
  }
}

function attachDynamicDamperHooks(entry, links) {
  const onBefore = () => {
    const l1 = links[entry.link1];
    const l2 = links[entry.link2];
    if (!l1 || !l2) return;
    if (
      entry.initialized &&
      entry.lastP1.equals(l1.position) &&
      entry.lastQ1.equals(l1.quaternion) &&
      entry.lastP2.equals(l2.position) &&
      entry.lastQ2.equals(l2.quaternion)
    ) {
      return;
    }
    updateDynamicDamper(entry, links, true);
  };
  for (const ch of entry.strut.children) {
    if (ch.isMesh) {
      ch.frustumCulled = false;
      ch.userData.adfSkipOutline = true;
      ch.onBeforeRender = onBefore;
    }
  }
}

function buildDynamicDamperAssembly(comp, links, opt) {
  const link1 = links[comp.link];
  const link2 = links[comp.link2];
  if (!link1 || !link2) return null;

  const k = opt.detail ?? 0.85;
  const bodyColor = comp.color || '#d97706';
  const pos1 = Array.isArray(comp.pos) && comp.pos.length === 3
    ? new THREE.Vector3(comp.pos[0], comp.pos[1], comp.pos[2])
    : new THREE.Vector3(0, 0, 0);
  const pos2 = Array.isArray(comp.pos2) && comp.pos2.length === 3
    ? new THREE.Vector3(comp.pos2[0], comp.pos2[1], comp.pos2[2])
    : new THREE.Vector3(0, 0, 0);

  const restP1 = pos1.clone().applyQuaternion(link1.quaternion).add(link1.position);
  const restP2 = pos2.clone().applyQuaternion(link2.quaternion).add(link2.position);
  const restLen = Math.max(0.08, restP1.distanceTo(restP2));
  const rBody = Math.min(0.045, Math.max(0.022, restLen * 0.055));
  const rRod = rBody * 0.48;
  const bodyLen = restLen * 0.56;
  const rodLen = restLen * 0.56;
  const eyeR = rBody * 0.85;

  const strut = new THREE.Group();
  strut.name = `${comp.id || 'damper'}_strut`;

  // Unit-height cylinders scaled dynamically along local +Y so shared template geometries never reallocate
  const cylGeo = new THREE.CylinderGeometry(rBody, rBody, 1.0, seg(14, k, 8));
  const cyl = mesh(cylGeo, bodyColor, false);
  strut.add(cyl);

  const rodGeo = new THREE.CylinderGeometry(rRod, rRod, 1.0, seg(10, k, 6));
  const rod = mesh(rodGeo, PALETTE.steel, false);
  strut.add(rod);

  const eyeGeo = new THREE.SphereGeometry(eyeR, seg(10, k, 6), seg(8, k, 4));
  const eye1 = mesh(eyeGeo, PALETTE.ink, false);
  const eye2 = mesh(eyeGeo, PALETTE.ink, false);
  strut.add(eye1, eye2);

  const coils = [];
  if (Number(comp.stiffness) > 0) {
    const nCoils = Math.max(4, Math.min(8, Math.round(restLen / 0.09)));
    const rCoil = rBody * 1.32;
    const tubeR = Math.max(0.005, rBody * 0.16);
    const coilGeo = new THREE.TorusGeometry(rCoil, tubeR, 6, seg(14, k, 8));
    coilGeo.rotateX(Math.PI / 2);
    for (let i = 0; i < nCoils; i++) {
      const ring = mesh(coilGeo, PALETTE.ink, false);
      strut.add(ring);
      coils.push(ring);
    }
  }

  strut.traverse((child) => {
    if (child.isMesh) {
      child.castShadow = true;
      child.receiveShadow = true;
      child.frustumCulled = false;
      child.userData.adfSkipOutline = true;
    }
  });

  const entry = {
    id: comp.id || strut.name,
    link1: comp.link,
    link2: comp.link2,
    pos1,
    pos2,
    bodyLen,
    rodLen,
    strut,
    cyl,
    rod,
    eye1,
    eye2,
    coils,
    lastP1: new THREE.Vector3(),
    lastQ1: new THREE.Quaternion(),
    lastP2: new THREE.Vector3(),
    lastQ2: new THREE.Quaternion(),
    initialized: false,
  };
  attachDynamicDamperHooks(entry, links);
  updateDynamicDamper(entry, links, false);
  return entry;
}

function cloneDynamicDamperAssembly(srcEntry, links) {
  const strut = new THREE.Group();
  strut.name = srcEntry.strut.name;
  strut.raycast = noRaycast;

  const clonePart = (m) => {
    const c = new THREE.Mesh(m.geometry, m.material);
    c.raycast = noRaycast;
    c.castShadow = true;
    c.receiveShadow = true;
    c.frustumCulled = false;
    c.userData.adfSkipOutline = true;
    strut.add(c);
    return c;
  };

  const cyl = clonePart(srcEntry.cyl);
  const rod = clonePart(srcEntry.rod);
  const eye1 = clonePart(srcEntry.eye1);
  const eye2 = clonePart(srcEntry.eye2);
  const coils = srcEntry.coils.map(clonePart);

  const entry = {
    id: srcEntry.id,
    link1: srcEntry.link1,
    link2: srcEntry.link2,
    pos1: srcEntry.pos1.clone(),
    pos2: srcEntry.pos2.clone(),
    bodyLen: srcEntry.bodyLen,
    rodLen: srcEntry.rodLen,
    strut,
    cyl,
    rod,
    eye1,
    eye2,
    coils,
    lastP1: new THREE.Vector3(),
    lastQ1: new THREE.Quaternion(),
    lastP2: new THREE.Vector3(),
    lastQ2: new THREE.Quaternion(),
    initialized: false,
  };
  attachDynamicDamperHooks(entry, links);
  updateDynamicDamper(entry, links, false);
  return entry;
}

function buildDrillDetail(comp, opt) {
  const g = new THREE.Group();
  const k = opt.detail ?? 0.85;
  const radius = Math.max(0.04, Math.min(0.50, Number(comp.radius) || 0.125));
  const length = Math.max(0.25, Math.min(4.0, Number(comp.length) || 0.80));
  const pos = Array.isArray(comp.pos) && comp.pos.length === 3
    ? new THREE.Vector3(comp.pos[0], comp.pos[1], comp.pos[2])
    : new THREE.Vector3(0, 0, 0);
  const rawAxis = Array.isArray(comp.axis) && comp.axis.length === 3
    ? new THREE.Vector3(comp.axis[0], comp.axis[1], comp.axis[2])
    : new THREE.Vector3(0, -1, 0);
  const dir = rawAxis.lengthSq() > 1e-8 ? rawAxis.normalize() : new THREE.Vector3(0, -1, 0);

  g.position.copy(pos);
  _alignUpToDir(g, dir);

  // Mounting chuck collar at base
  const chuckH = Math.min(0.10, length * 0.14);
  const chuck = mesh(new THREE.CylinderGeometry(radius * 1.12, radius * 1.12, chuckH, seg(16, k, 8)), PALETTE.ink, false);
  chuck.position.y = chuckH * 0.5;
  g.add(chuck);

  // Central auger shaft
  const tipH = Math.min(radius * 1.4, length * 0.22);
  const shaftLen = Math.max(0.05, length - tipH * 0.8);
  const shaft = mesh(new THREE.CylinderGeometry(radius * 0.42, radius * 0.42, shaftLen, seg(14, k, 8)), comp.color || PALETTE.steel, false);
  shaft.position.y = shaftLen * 0.5;
  g.add(shaft);

  // Conical carbide cutting tip
  const tip = mesh(new THREE.CylinderGeometry(radius * 0.08, radius * 0.96, tipH, seg(16, k, 8)), '#383b42', opt.edges);
  tip.position.y = length - tipH * 0.5;
  g.add(tip);

  // Helical auger flighting segments along the bit
  const flightStart = chuckH + 0.02;
  const flightEnd = Math.max(flightStart + 0.04, length - tipH);
  const flightSpan = flightEnd - flightStart;
  const nFlights = Math.max(4, Math.min(20, Math.round(flightSpan / Math.max(0.055, radius * 0.7))));
  const bladeT = Math.max(0.008, radius * 0.12);
  const bladeW = radius * 0.62;
  const bladeD = radius * 0.36;
  const fluteGeo = new THREE.BoxGeometry(bladeW, bladeT, bladeD);
  for (let i = 0; i < nFlights; i++) {
    const frac = (i + 0.5) / nFlights;
    const angle = frac * Math.PI * 6.0;
    const y = flightStart + frac * flightSpan;
    for (const side of [0, Math.PI]) {
      const a = angle + side;
      const flute = mesh(fluteGeo, comp.color || '#8c949e', false);
      flute.position.set(Math.cos(a) * radius * 0.66, y, Math.sin(a) * radius * 0.66);
      flute.rotation.set(0.32, -a, 0.24, 'YXZ');
      g.add(flute);
    }
  }

  return g;
}

function buildAdf1DesignObject(design, opt = {}) {
  const state = opt.state === 'stowed' ? 'stowed' : 'deployed';
  const paramRes = resolveAdf1Params(design);
  const resolved = paramRes.ok && paramRes.resolved ? paramRes.resolved : design;
  const linkMeshes = opt.linkMeshes ?? design.link_meshes ?? design._linkMeshes ?? null;
  const poses = computeForwardKinematics(resolved, state);

  const linksList = resolved.links ?? [];
  const rootLinkId = (linksList.find((l) => l.root) ?? linksList[0])?.id ?? null;

  const out = {
    group: new THREE.Group(),
    links: {},
    linkOrder: linksList.map((l) => l.id),
    rootLinkId,
    isAdf1: true,
    wheels: [],
    rotors: [],
    scoops: [],
    hoppers: [],
    lights: [],
    dampers: [],
    box: new THREE.Box3(),
    parts: [],
    nodes: [],
  };
  const o = { edges: opt.edges ?? (resolved.links?.length ?? 0) <= 32, detail: opt.detail ?? 0.85, seams: false };

  const compsByLink = new Map();
  const modeBDampers = [];
  for (const c of resolved.components ?? []) {
    if (c.type === 'damper' && typeof c.link2 === 'string' && c.link2) {
      modeBDampers.push(c);
      continue;
    }
    if (!compsByLink.has(c.link)) compsByLink.set(c.link, []);
    compsByLink.get(c.link).push(c);
  }

  for (const link of resolved.links ?? []) {
    const linkGroup = new THREE.Group();
    linkGroup.name = link.id;
    linkGroup.userData.link = link;

    const pose = poses.get(link.id);
    if (pose) {
      linkGroup.position.set(pose.pos[0], pose.pos[1], pose.pos[2]);
      linkGroup.quaternion.set(pose.quat[1], pose.quat[2], pose.quat[3], pose.quat[0]);
    }
    // Store deployed/stowed FK rest pose so live MuJoCo world-pose mode can hand back cleanly.
    linkGroup.userData.restPos = linkGroup.position.clone();
    linkGroup.userData.restQuat = linkGroup.quaternion.clone();

    const prebuilt = linkMeshes?.[link.id];
    if (Array.isArray(prebuilt) && prebuilt.length > 0) {
      for (let i = 0; i < prebuilt.length; i++) {
        const solidSpec = link.solids?.[i];
        const fallbackColor = solidSpec?.color || MATERIALS[solidSpec?.material]?.color;
        linkGroup.add(buildTessellatedSolidMesh(prebuilt[i], fallbackColor, o.edges));
      }
    } else {
      for (const solid of link.solids ?? []) {
        const color = solid.color || MATERIALS[solid.material]?.color || '#8a8f96';
        linkGroup.add(buildCadNodeFallback(solid.cad, color, o));
      }
    }

    // Lightweight visual cues for mounted components on this link
    for (const comp of compsByLink.get(link.id) ?? []) {
      const cPos = comp.pos ?? [0, 0, 0];
      const cRot = comp.rot ?? [0, 0, 0];
      if (comp.type === 'wheel_drive') {
        linkGroup.add(buildWheelDriveDetail(comp, link, resolved, o));
      } else if (comp.type === 'damper') {
        linkGroup.add(buildDamperDetail(comp, resolved, o));
      } else if (comp.type === 'drill') {
        linkGroup.add(buildDrillDetail(comp, o));
      } else if (
        comp.type === 'battery' || comp.type === 'computer' || comp.type === 'starlink' ||
        comp.type === 'solar_panel' || comp.type === 'tank' || comp.type === 'light' ||
        comp.type === 'antenna' || comp.type === 'reactor' || comp.type === 'fabricator' ||
        (comp.type in ISRU_APPARATUS)
      ) {
        const partOut = { wheels: [], rotors: [], scoops: [], hoppers: [], lights: out.lights, links: [] };
        linkGroup.add(buildPart({ ...comp, pos: cPos, rot: cRot }, partOut, o));
      } else if (comp.type === 'radiator') {
        const s = comp.size ?? [1.0, 0.03, 0.8];
        const rad = plate(s[0], s[1], s[2], PALETTE.paper, cPos[0], cPos[1], cPos[2], o.edges);
        rad.rotation.set(cRot[0] * D2R, cRot[1] * D2R, cRot[2] * D2R, 'XYZ');
        linkGroup.add(rad);
      } else if (comp.type === 'lidar') {
        const lid = mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.1, 12), PALETTE.ink, false);
        lid.position.set(cPos[0], cPos[1], cPos[2]);
        linkGroup.add(lid);
      }
    }

    linkGroup.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });

    out.group.add(linkGroup);
    out.links[link.id] = linkGroup;
    out.nodes.push(linkGroup);
  }

  // Mode B point-to-point dampers live directly on out.group so they articulate smoothly
  // between link1 and link2 under live poses and are never baked rigidly into link1.
  for (const comp of modeBDampers) {
    const entry = buildDynamicDamperAssembly(comp, out.links, o);
    if (entry) {
      out.group.add(entry.strut);
      out.dampers.push(entry);
    }
  }
  out.updateDampers = () => {
    for (const entry of out.dampers) updateDynamicDamper(entry, out.links, false);
  };

  out.group.name = resolved.name || 'adf1_design';
  out.group.updateMatrixWorld(true);
  out.box.setFromObject(out.group);
  return out;
}

/**
 * opt.state: 'deployed' (default, as on Mars) or 'stowed' (as it ships).
 * opt.edges: draw the thin edge lines (default when the design is small).
 * opt.detail: 0..1, fewer segments on round parts (default 1, full).
 * opt.seams: gores and seam lines on big fabric shells (default off).
 * opt.linkMeshes: optional pre-tessellated B-Rep link meshes map for `adf/1` designs.
 * @returns {{ group: THREE.Group, wheels: Array, rotors: Array, scoops: Array, hoppers: Array, lights: Array, links: Array | Record<string, THREE.Object3D>, box: THREE.Box3, parts: Array, nodes: Array }}
 */
export function buildDesignObject(design, opt = {}) {
  if (isAdf1(design)) {
    return buildAdf1DesignObject(design, opt);
  }
  const state = opt.state === 'stowed' ? 'stowed' : 'deployed';
  const parts = expandParts(design, state);
  if (state === 'stowed') {
    // a fabric part packed into its stowed box comes back as a box
    for (const p of parts) if (p.type === 'box' && design.parts?.[p.index]?.stowed?.size) p.folded = true;
  }
  const out = { group: new THREE.Group(), wheels: [], rotors: [], scoops: [], hoppers: [], lights: [], links: [], box: new THREE.Box3(), parts, nodes: [] };
  // detail < 1 lowers segment counts (dense loads in the factory); seams paints gores on big fabric shells
  const o = { edges: opt.edges ?? parts.length <= 250, detail: opt.detail ?? 1, seams: !!opt.seams };
  for (const p of parts) { const n = buildPart(p, out, o); out.nodes.push(n); out.group.add(n); }
  out.group.name = design.name || 'design';
  out.box.setFromObject(out.group);
  return out;
}

// ---- adf/1 templates: one built design, many copies drawn from its buffers
//
// A fleet of one adf/1 design is built once. Each copy is a group a link (so
// live poses can move them) holding the template's own geometry and
// materials: no buffer is uploaded twice. Everything on a link moves with it,
// so the template bakes each link to one mesh a material and one line set a
// line material: a copy costs a few draw calls a link, not one a part. The
// built tree is kept as it was (never drawn) for what needs the parts apart,
// such as the ink hulls (gfx/light.js buildOutlineHulls). The template is
// counted: the last release frees its geometry.
const adf1Templates = new Map();
const _one = new THREE.Vector3(1, 1, 1);

/** The parts of each link as a few meshes in the link's own frame: [{ kind, geometry, material, matrix? }] a link id. */
function bakeLinks(template, geometries) {
  const out = new Map(), inv = new THREE.Matrix4(), m = new THREE.Matrix4();
  template.group.updateMatrixWorld(true);
  for (const id of template.linkOrder) {
    const link = template.links[id];
    if (!link) continue;
    inv.copy(link.matrixWorld).invert();
    const groups = new Map(), loose = [];
    link.traverse((o) => {
      if (o === link || !o.geometry || !o.material || Array.isArray(o.material) || !(o.isMesh || o.isLineSegments)) return;
      for (let p = o; p && p !== link; p = p.parent) if (!p.visible) return;
      m.multiplyMatrices(inv, o.matrixWorld);
      const kind = o.isMesh ? 'mesh' : 'lines';
      const keep = kind === 'lines' ? ['position'] : o.material.vertexColors ? ['position', 'normal', 'color'] : ['position', 'normal'];
      if (keep.some((k) => k !== 'normal' && !o.geometry.attributes[k])) { loose.push({ kind, geometry: o.geometry, material: o.material, matrix: m.clone() }); return; }
      const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
      for (const name of Object.keys(g.attributes)) if (!keep.includes(name)) g.deleteAttribute(name);
      for (const name of Object.keys(g.morphAttributes)) delete g.morphAttributes[name];
      g.clearGroups();
      if (kind === 'mesh' && !g.attributes.normal) g.computeVertexNormals();
      g.applyMatrix4(m);
      // (A mirroring transform turns the faces inside out once it is baked in: they are wound back.)
      if (kind === 'mesh' && m.determinant() < 0) {
        for (const a of Object.values(g.attributes)) {
          const n = a.itemSize, arr = a.array;
          for (let i = 0; i + 2 < a.count; i += 3) for (let k = 0; k < n; k++) { const t = arr[(i + 1) * n + k]; arr[(i + 1) * n + k] = arr[(i + 2) * n + k]; arr[(i + 2) * n + k] = t; }
        }
      }
      const key = kind + ':' + o.material.uuid + ':' + o.renderOrder;
      if (!groups.has(key)) groups.set(key, { kind, material: o.material, renderOrder: o.renderOrder, list: [] });
      groups.get(key).list.push(g);
    });
    const entries = [];
    for (const { kind, material, renderOrder, list } of groups.values()) {
      const merged = list.length === 1 ? list[0] : mergeGeometries(list, false);
      // (Parts that cannot be merged, their attributes differing, are drawn one by one, already in the link's frame.)
      const parts = merged ? [merged] : list;
      if (merged && merged !== list[0]) list.forEach((g) => g.dispose());
      for (const g of parts) {
        g.computeBoundingSphere();
        geometries.add(g);
        entries.push({ kind, geometry: g, material, renderOrder });
      }
    }
    for (const e of loose) { geometries.add(e.geometry); entries.push(e); }
    out.set(id, entries);
  }
  return out;
}

const linkMeshIds = new WeakMap();
let nextLinkMeshId = 1;
function linkMeshKey(lm) {
  if (!lm || typeof lm !== 'object') return '-';
  let id = linkMeshIds.get(lm);
  if (!id) { id = nextLinkMeshId++; linkMeshIds.set(lm, id); }
  return String(id);
}

/**
 * The shared template of an adf/1 design. `key` names the design (its file, or
 * its id): two different designs must not share one. opt as buildDesignObject.
 * Returns { key, cacheKey, refCount, box, linkOrder, rootLinkId, rootRestMatrix,
 * rootRestInvMatrix, template, geometries }. rootRestInvMatrix takes the root
 * link's world pose (as the physics streams it) to where the whole design stands:
 * M_group = M_root * rootRestInvMatrix. Call releaseAdf1Template when done.
 */
export function acquireAdf1Template(design, key, opt = {}) {
  const state = opt.state === 'stowed' ? 'stowed' : 'deployed';
  const cacheKey = `${key}|${state}|${opt.edges ?? '-'}|${opt.detail ?? '-'}|${linkMeshKey(opt.linkMeshes)}`;
  let t = adf1Templates.get(cacheKey);
  if (t) { t.refCount++; return t; }
  const template = buildAdf1DesignObject(design, opt);
  const geometries = new Set();
  template.group.traverse((o) => {
    o.raycast = noRaycast;
    if (o.geometry) geometries.add(o.geometry);
  });
  const baked = bakeLinks(template, geometries);
  for (const g of geometries) g.userData.adfShared = true;
  const rootLinkId = template.rootLinkId ?? template.linkOrder[0] ?? null;
  const root = rootLinkId ? template.links[rootLinkId] : null;
  const rootRestMatrix = new THREE.Matrix4();
  if (root?.userData?.restPos) rootRestMatrix.compose(root.userData.restPos, root.userData.restQuat, _one);
  t = {
    key, cacheKey, refCount: 1,
    box: template.box.isEmpty() ? new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5)) : template.box.clone(),
    linkOrder: [...template.linkOrder],
    rootLinkId,
    rootRestMatrix, rootRestInvMatrix: rootRestMatrix.clone().invert(),
    template, baked, geometries: [...geometries],
  };
  adf1Templates.set(cacheKey, t);
  return t;
}

function bareCopy(src) {
  const dst = new THREE.Group();
  dst.name = src.name;
  dst.position.copy(src.position); dst.quaternion.copy(src.quaternion); dst.scale.copy(src.scale);
  dst.visible = src.visible; dst.layers.mask = src.layers.mask;
  dst.raycast = noRaycast;
  // (Shallow: the link spec is read, never changed; the rest pose is each copy's own.)
  dst.userData = { ...src.userData };
  if (src.userData.restPos) dst.userData.restPos = src.userData.restPos.clone();
  if (src.userData.restQuat) dst.userData.restQuat = src.userData.restQuat.clone();
  return dst;
}

/**
 * A copy of a template to draw: the same shape as buildDesignObject returns for
 * adf/1 ({ group, links, linkOrder, rootLinkId, nodes, box, ... }), each link
 * holding the template's baked meshes (its geometry and materials, nothing new
 * on the GPU). disposeDesignObject on it frees nothing shared.
 */
export function cloneAdf1Instance(t) {
  const src = t.template, group = bareCopy(src.group), links = {}, byNode = new Map();
  for (const id of src.linkOrder) {
    const from = src.links[id];
    if (!from) { links[id] = null; continue; }
    const link = bareCopy(from);
    for (const e of t.baked.get(id) ?? []) {
      const o = e.kind === 'mesh' ? new THREE.Mesh(e.geometry, e.material) : new THREE.LineSegments(e.geometry, e.material);
      if (e.matrix) e.matrix.decompose(o.position, o.quaternion, o.scale);
      o.renderOrder = e.renderOrder ?? 0;
      o.raycast = noRaycast;
      if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; }
      link.add(o);
    }
    group.add(link);
    links[id] = link;
    byNode.set(from, link);
  }
  const dampers = [];
  for (const srcEntry of src.dampers ?? []) {
    const entry = cloneDynamicDamperAssembly(srcEntry, links);
    group.add(entry.strut);
    dampers.push(entry);
  }
  const updateDampers = () => {
    for (const entry of dampers) updateDynamicDamper(entry, links, false);
  };
  // (A lamp and such were parts of a link: on a copy they are its link.)
  const linkOf = (o) => { for (let p = o; p; p = p.parent) if (byNode.has(p)) return byNode.get(p); return group; };
  const pick = (list) => list.map((e) => ({ ...e, object: linkOf(e.object) }));
  return {
    group, links, linkOrder: [...src.linkOrder], rootLinkId: t.rootLinkId ?? src.rootLinkId ?? src.linkOrder[0] ?? null, isAdf1: true,
    wheels: pick(src.wheels), rotors: pick(src.rotors), scoops: pick(src.scoops), hoppers: pick(src.hoppers), lights: pick(src.lights),
    dampers, updateDampers,
    box: t.box.clone(), parts: src.parts, nodes: src.linkOrder.map((id) => links[id]).filter(Boolean),
  };
}

/** Lets go of a template (or its cacheKey). The last one out frees its geometry. */
export function releaseAdf1Template(templateOrCacheKey) {
  const t = typeof templateOrCacheKey === 'string' ? adf1Templates.get(templateOrCacheKey) : templateOrCacheKey;
  if (!t || --t.refCount > 0) return;
  if (adf1Templates.get(t.cacheKey) === t) adf1Templates.delete(t.cacheKey);
  for (const g of t.geometries) g.dispose();
  t.geometries.length = 0;
}

/** Free GPU memory for an object built here. Shared materials, and the geometry of a shared adf/1 template, are kept. */
export function disposeDesignObject(group) {
  const seen = new Set();
  group.traverse((o) => {
    const g = o.geometry;
    if (g && g.userData?.adfShared !== true && !seen.has(g)) {
      seen.add(g);
      g.dispose();
    }
  });
}
