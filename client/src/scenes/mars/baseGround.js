// What a base leaves on its ground that is neither ground nor a design.
//
// The worked ground itself (graded floors, roads, slabs, berms, rings, pits,
// heaps, the backfill over a trench, the lamp light on all of it) is the
// terrain's: shared/terrain makes it, worked.js paints it. What is left here:
//   marks   the lines painted on a pad: the cargo yard's laydown grid, the
//           depot apron's parking bays. Thin strips on the ground's own
//           heights, drawn straight after the terrain and before anything that
//           stands on it; they test depth a little toward the camera and write
//           none, so they never fight the pad under them.
//   wires   cables that run above ground, on low posts, with the posts; the
//           marker posts along a trench (the trench is the terrain's); the
//           stakes round the reserve.
// Everything stands on terrain.heightOnce: the ground as it really is.
import * as THREE from 'three';
import { soup, soupGeometry } from './baseKits.js';

const toByte = (linear) => {
  const c = Math.min(1, Math.max(0, linear));
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
};
const bytes = (hex) => { const c = new THREE.Color(hex); return [toByte(c.r), toByte(c.g), toByte(c.b)]; };
const mix = (a, b, t) => [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * t));

// The ground's own paints (terrain.js), which the marks are worn toward.
export const PAINT = {
  jezero: { pale: '#eab788', dust: '#dc9a6c', regolith: '#c98155' },
  korolev: { pale: '#e0b596', dust: '#cf9a78', regolith: '#b98466' },
};
const CABLE = bytes('#ff7a45'), STEEL = bytes('#8d9197'), STAKE = bytes('#f1ece1');
const CELL_M = 800;             // wires are cut into squares this wide, so a cable run out of view is not drawn
const UPX = [1, 0, 0], UPY = [0, 1, 0], UPZ = [0, 0, 1];

export async function buildGround({ site, layout, terrain, lamps = [], placed = new Map(), pause }) {
  const C0 = PAINT[site] || PAINT.jezero;
  const line = mix(mix(bytes(C0.pale), [244, 239, 230], 0.6), bytes(C0.regolith), 0.12);
  const read = terrain.heightOnce || terrain.heightAt;

  // Lamp light on the marks, as the terrain lays it on the pad under them: each lamp a pool.
  const pools = new Map();
  for (const l of lamps) {
    if (!(l.range > 0)) continue;
    const r = l.range * 1.6;
    for (let gx = Math.floor((l.x - r) / 48); gx <= Math.floor((l.x + r) / 48); gx++) for (let gz = Math.floor((l.z - r) / 48); gz <= Math.floor((l.z + r) / 48); gz++) {
      const k = gx + ',' + gz;
      if (!pools.has(k)) pools.set(k, []);
      pools.get(k).push({ x: l.x, z: l.z, r });
    }
  }
  const lampAt = (x, z) => {
    const list = pools.get(Math.floor(x / 48) + ',' + Math.floor(z / 48));
    if (!list) return 0;
    let sum = 0;
    for (const l of list) { const d = Math.hypot(x - l.x, z - l.z) / l.r; if (d < 1) sum += (1 - d) * (1 - d); }
    return Math.min(1, sum);
  };

  // ---- marks
  const paint = soup();
  const P9 = new Float32Array(9), N9 = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]);
  /** A painted strip from a to b, `w` wide, in pieces short enough to lie on a pad that falls a little. */
  function stripe(a, b, w, rgb) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.05) return;
    const n = Math.max(1, Math.ceil(len / 6)), tx = (b[0] - a[0]) / len, tz = (b[1] - a[1]) / len, nx = -tz * w / 2, nz = tx * w / 2;
    let prev = null;
    for (let i = 0; i <= n; i++) {
      const x = a[0] + (b[0] - a[0]) * i / n, z = a[1] + (b[1] - a[1]) * i / n;
      const cur = [[x + nx, read(x + nx, z + nz) + 0.03, z + nz], [x - nx, read(x - nx, z - nz) + 0.03, z - nz]];
      if (prev) {
        const glow = Math.round(255 * lampAt(x - tx * len / n / 2, z - tz * len / n / 2));
        for (const tri of [[prev[0], prev[1], cur[1]], [prev[0], cur[1], cur[0]]]) {
          // (wound so the strip faces up whichever way it was drawn)
          const up = (tri[1][0] - tri[0][0]) * (tri[2][2] - tri[0][2]) - (tri[1][2] - tri[0][2]) * (tri[2][0] - tri[0][0]) < 0;
          const q = up ? tri : [tri[0], tri[2], tri[1]];
          for (let c = 0; c < 3; c++) { P9[c * 3] = q[c][0]; P9[c * 3 + 1] = q[c][1]; P9[c * 3 + 2] = q[c][2]; }
          paint.add(P9, N9, [rgb[0], rgb[1], rgb[2], glow], 0);
        }
      }
      prev = cur;
    }
  }
  const phi = (layout.core?.phi || 0) * Math.PI / 180, du = [Math.cos(phi), -Math.sin(phi)], dv = [Math.sin(phi), Math.cos(phi)];
  const at = (p, u, v) => [p[0] + du[0] * u + dv[0] * v, p[1] + du[1] * u + dv[1] * v];
  for (const m of layout.marks || []) {
    if (m.kind === 'grid' && Array.isArray(m.slots)) {
      // The laydown grid: a square for each deck, its corners only where a stack stands on it would hide the rest anyway.
      const h = (m.slot_m || 10) / 2 - 0.25;
      for (const s of m.slots) {
        for (const [a, b] of [[[-h, -h], [h, -h]], [[h, -h], [h, h]], [[h, h], [-h, h]], [[-h, h], [-h, -h]]]) stripe(at(s, a[0], a[1]), at(s, b[0], b[1]), 0.22, line);
      }
    } else if (m.kind === 'bays' && Array.isArray(m.bays)) {
      // Parking bays: a line down each side, a stop bar at the head.
      const a = (m.heading || 0) * Math.PI / 180, f = [Math.cos(a), -Math.sin(a)], s = [-f[1], f[0]];
      const w = (m.bay_m?.[0] || 6) / 2, half = Math.min(5, (m.bay_m?.[1] || 12) / 2);
      const to = (p, x, y) => [p[0] + f[0] * x + s[0] * y, p[1] + f[1] * x + s[1] * y];
      for (const b of m.bays) {
        for (const e of [-1, 1]) stripe(to(b, -half, e * w), to(b, half, e * w), 0.18, line);
        stripe(to(b, half, -w * 0.6), to(b, half, w * 0.6), 0.18, line);
      }
    }
    await pause();
  }

  // ---- wires
  const wires = new Map();
  const into = (x, z) => {
    const key = Math.floor(x / CELL_M) + '|' + Math.floor(z / CELL_M);
    if (!wires.has(key)) wires.set(key, soup());
    return wires.get(key);
  };
  const post = (x, z, h, w, rgb) => { const y = read(x, z); into(x, z).box([x, y + h / 2 - 0.05, z], [w / 2, h / 2 + 0.05, w / 2], [UPX, UPY, UPZ], [...rgb, 0]); return y + h; };
  /** A straight length of cable between two points in the air. */
  function span(a, b, rgb = CABLE, thick = 0.05) {
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], len = Math.hypot(dx, dy, dz);
    if (len < 0.05) return;
    const ax = [dx / len, dy / len, dz / len], side = [-ax[2], 0, ax[0]], sl = Math.hypot(side[0], side[2]) || 1;
    side[0] /= sl; side[2] /= sl;
    const up = [ax[1] * side[2], ax[2] * side[0] - ax[0] * side[2], -ax[1] * side[0]];
    into((a[0] + b[0]) / 2, (a[2] + b[2]) / 2).box([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], [len / 2, thick, thick], [ax, side, up], [...rgb, 0]);
  }
  /** A polyline as [{ x, z, tx, tz, nx, nz, s }] every `step` metres. */
  function walk(points, step) {
    const out = [];
    let s = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const [x0, z0] = points[i], [x1, z1] = points[i + 1], len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 1e-6) continue;
      const n = Math.max(1, Math.round(len / step));
      for (let k = i ? 1 : 0; k <= n; k++) out.push({ x: x0 + (x1 - x0) * k / n, z: z0 + (z1 - z0) * k / n, tx: (x1 - x0) / len, tz: (z1 - z0) / len, nx: -(z1 - z0) / len, nz: (x1 - x0) / len, s: s + len * k / n });
      s += len;
    }
    return out;
  }
  /** Cable on low posts along a walked path, the cable from top to top. Returns the first and last tops. */
  function onPosts(path) {
    let prev = null, first = null;
    for (const p of path) {
      const top = post(p.x, p.z, 1.3, 0.14, STEEL);
      into(p.x, p.z).box([p.x, top, p.z], [0.08, 0.05, 0.4], [[p.tx, 0, p.tz], UPY, [-p.tz, 0, p.tx]], [...STEEL, 0]);
      const cur = [p.x, top - 0.02, p.z];
      if (prev) span(prev, cur);
      prev = cur; first = first || cur;
    }
    return [first, prev];
  }
  // Where the town is: there the trench markers stand close, as a street's edge posts do.
  const core = layout.core?.outline, inTown = (x, z) => {
    if (!core) return false;
    let sign = 0;
    for (let i = 0; i < core.length; i++) {
      const a = core[i], b = core[(i + 1) % core.length], c = (b[0] - a[0]) * (z - a[1]) - (b[1] - a[1]) * (x - a[0]);
      if (sign && Math.sign(c) !== sign) return false;
      if (c) sign = Math.sign(c);
    }
    return true;
  };
  const ends = (l) => l.points.map((p) => (Array.isArray(p) ? { at: p, thing: null } : { at: placed.get(p.placement) || null, thing: placed.get(p.placement) || null })).filter((p) => p.at);
  for (const l of layout.links || []) {
    if (l.type !== 'cable') continue;
    const E = ends(l), pts = E.map((e) => e.at);
    if (pts.length < 2) continue;
    if (l.trench) {
      // Ploughed in: the backfill is the terrain's; a marker post beside it now and then.
      // Where the plough could not go (ice-cemented ground) the same cable comes up onto posts.
      const up = l.posts || [], above = (s) => up.some(([a, b]) => s >= a && s <= b);
      let last = -1e9;
      for (const p of walk(pts, 10)) {
        if (above(p.s)) continue;
        if (p.s - last < (inTown(p.x, p.z) ? 9.5 : 39.5)) continue;
        last = p.s;
        const x = p.x + p.nx * 1.5, z = p.z + p.nz * 1.5, top = post(x, z, 0.9, 0.12, STAKE);
        into(x, z).box([x, top - 0.1, z], [0.075, 0.1, 0.075], [UPX, UPY, UPZ], [...CABLE, 0]);
      }
      if (up.length) {
        const path = walk(pts, 12);
        for (const [a, b] of up) onPosts(path.filter((p) => p.s >= a - 6 && p.s <= b + 6));
      }
    } else {
      // On posts all the way. Out of a reactor's pit the cable climbs from the unit's stub, through the gap in its ring.
      const from = E[0], pit = from.thing && /^reactor/.test(l.points[0].placement || '');
      const path = walk(pts, 15).filter((p, i, all) => (!pit || p.s >= 9) && p.s <= all[all.length - 1].s - 3);
      const [first] = onPosts(path);
      if (pit && first) {
        const a = pts[0], b = pts[1], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, x = a[0] + (b[0] - a[0]) / len * 3.1, z = a[1] + (b[1] - a[1]) / len * 3.1;
        span([x, read(a[0], a[1]) + 0.9, z], first);
      }
    }
    await pause();
  }
  // The reserve: staked round, a stake every 20 m.
  for (const a of layout.areas || []) {
    if (!a.reserve || !Array.isArray(a.polygon)) continue;
    for (const p of walk([...a.polygon, a.polygon[0]], 20)) {
      const top = post(p.x, p.z, 1.1, 0.1, STAKE);
      into(p.x, p.z).box([p.x, top - 0.12, p.z], [0.06, 0.12, 0.06], [UPX, UPY, UPZ], [...CABLE, 0]);
    }
  }
  await pause();

  // ---- meshes
  const group = new THREE.Group();
  group.name = 'base-marks';
  group.renderOrder = -1;                     // after the terrain (-2), before everything that stands on it (0): see index.js
  const paintMeshes = [], wireMeshes = [], geometries = [];
  let tris = 0;
  const meshOf = (s, role) => {
    const done = s.finish();
    if (!done.count) return null;
    const g = soupGeometry(done);
    geometries.push(g);
    tris += done.count / 3;
    const mesh = new THREE.Mesh(g);
    mesh.matrixAutoUpdate = false; mesh.raycast = () => {};
    mesh.userData.role = role;
    return mesh;
  };
  const marks = meshOf(paint, 'paint');
  if (marks) { paintMeshes.push(marks); group.add(marks); }
  const solids = new THREE.Object3D();
  for (const s of wires.values()) {
    const mesh = meshOf(s, 'object');
    if (mesh) { mesh.userData.cast = false; wireMeshes.push(mesh); solids.add(mesh); }
  }
  return {
    group, solids, paintMeshes, wireMeshes, tris,
    dispose() { for (const g of geometries) g.dispose(); geometries.length = 0; group.clear(); solids.clear(); },
  };
}
