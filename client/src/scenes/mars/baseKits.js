// Kits: a design turned into plain arrays, once, in the design's own frame.
//
// A base draws about thirty designs eight hundred times. Each design is built
// once with the shared design code (so it looks as it does everywhere else) and
// reduced to what the base needs to draw it cheaply:
//   lit     triangles with a colour per corner (one material draws every design)
//   lines   the thin drawn edges, dark and pale
//   ink     the big solid parts, for the lighting rig's outline
//   bulbs   where its lamps are (drawn by the base, switched on at night)
//   far     a stand-in: the design's own big parts, round ones with the fewest
//           sides they can have, everything small left off and anything thin
//           made thick enough to be seen from where a stand-in is seen. It
//           keeps the design's outline and colours (a tank stays a tank).
//   rows    for a design that is a row of solar panels: the row's box, for
//           the striped field that stands in for hundreds of them (base.js)
// Packed small: 20 bytes a corner (position, a byte normal, a byte colour in
// display steps with "glows" in its fourth byte, and how thin the part is).
import * as THREE from 'three';
import { buildDesignObject, disposeDesignObject } from '../../design/buildMesh.js';
import { partHalfExtents } from '@shared/design.js';

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const toByte = (linear) => {
  const c = Math.min(1, Math.max(0, linear));
  return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
};

/**
 * The solid parts of a design that can hide what lies inside them: plain
 * cylinders, boxes and spheres drawn opaque.
 */
function solids(b) {
  const out = [];
  b.nodes.forEach((node, i) => {
    const part = b.parts[i];
    if (!node || !part || !node.parent) return;
    const kind = part.type === 'cylinder' && part.radius_top == null && part.radius_bottom == null ? 1 : part.type === 'box' ? 2 : part.type === 'sphere' ? 3 : 0;
    if (!kind || part.hollow || part.open) return;
    let opaque = true, drawn = false;
    node.traverse((o) => { if (o.isMesh) { drawn = true; if (o.material.transparent || o.material.side === THREE.BackSide) opaque = false; } });
    if (!opaque || !drawn) return;
    const [hx, hy, hz] = partHalfExtents(part);
    const at = new THREE.Vector3().setFromMatrixPosition(node.matrixWorld);
    out.push({ node, kind, hx, hy, hz, inv: new THREE.Matrix4().copy(node.matrixWorld).invert(), x: at.x, y: at.y, z: at.z, r2: hx * hx + hy * hy + hz * hz });
  });
  return out;
}
const INSIDE = 0.004;           // m: how far inside a solid a point must lie to count as hidden by it
function inside(solid, x, y, z) {
  const e = solid.inv.elements;
  const lx = e[0] * x + e[4] * y + e[8] * z + e[12], ly = e[1] * x + e[5] * y + e[9] * z + e[13], lz = e[2] * x + e[6] * y + e[10] * z + e[14];
  if (solid.kind === 1) return Math.abs(ly) < solid.hy - INSIDE && lx * lx + lz * lz < (solid.hx - INSIDE) ** 2;
  if (solid.kind === 2) return Math.abs(lx) < solid.hx - INSIDE && Math.abs(ly) < solid.hy - INSIDE && Math.abs(lz) < solid.hz - INSIDE;
  return lx * lx + ly * ly + lz * lz < (solid.hx - INSIDE) ** 2;
}
/**
 * Takes away what lies inside other solid parts of the same design: it can
 * never be seen, it need not be drawn, and where a hull lies just under a
 * shield (the Starship) it is one surface fewer for the depth buffer to tell
 * apart from its neighbour. A triangle wholly inside is dropped; one with a
 * corner or two inside is cut where it goes in and the part outside kept.
 * Returns the kept positions and normals, or null for no change.
 */
function cull(pos, nrm, own, covers) {
  const others = covers.filter((c) => c.node !== own);
  if (!others.length) return null;
  const covered = (x, y, z) => {
    for (const c of others) { const dx = x - c.x, dy = y - c.y, dz = z - c.z; if (dx * dx + dy * dy + dz * dz < c.r2 && inside(c, x, y, z)) return true; }
    return false;
  };
  const P = [], N = [];
  let changed = false;
  const A = new Float32Array(6), B = new Float32Array(6), C = new Float32Array(6), U = new Float32Array(6), V = new Float32Array(6);
  const put = (v) => { P.push(v[0], v[1], v[2]); N.push(v[3], v[4], v[5]); };
  const cross = (out, into, at) => {
    let lo = 0, hi = 1;
    for (let k = 0; k < 14; k++) { const t = (lo + hi) / 2; if (covered(out[0] + (into[0] - out[0]) * t, out[1] + (into[1] - out[1]) * t, out[2] + (into[2] - out[2]) * t)) hi = t; else lo = t; }
    for (let k = 0; k < 6; k++) at[k] = out[k] + (into[k] - out[k]) * lo;
    const l = Math.hypot(at[3], at[4], at[5]) || 1; at[3] /= l; at[4] /= l; at[5] /= l;
  };
  for (let i = 0; i < pos.length; i += 9) {
    for (let k = 0; k < 3; k++) { A[k] = pos[i + k]; A[k + 3] = nrm[i + k]; B[k] = pos[i + 3 + k]; B[k + 3] = nrm[i + 3 + k]; C[k] = pos[i + 6 + k]; C[k + 3] = nrm[i + 6 + k]; }
    const a = covered(A[0], A[1], A[2]), b = covered(B[0], B[1], B[2]), c = covered(C[0], C[1], C[2]), n = a + b + c;
    if (n === 0) { put(A); put(B); put(C); continue; }
    if (n === 3) {
      const whole = covered((A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2) && covered((B[0] + C[0]) / 2, (B[1] + C[1]) / 2, (B[2] + C[2]) / 2)
        && covered((C[0] + A[0]) / 2, (C[1] + A[1]) / 2, (C[2] + A[2]) / 2) && covered((A[0] + B[0] + C[0]) / 3, (A[1] + B[1] + C[1]) / 3, (A[2] + B[2] + C[2]) / 3);
      if (whole) changed = true; else { put(A); put(B); put(C); }
      continue;
    }
    changed = true;
    const odd = n === 1 ? (a ? 0 : b ? 1 : 2) : (!a ? 0 : !b ? 1 : 2);
    const X = odd === 0 ? A : odd === 1 ? B : C, Y = odd === 0 ? B : odd === 1 ? C : A, Z = odd === 0 ? C : odd === 1 ? A : B;
    if (n === 1) { cross(Y, X, U); cross(Z, X, V); put(U); put(Y); put(Z); put(U); put(Z); put(V); }
    else { cross(X, Y, U); cross(X, Z, V); put(X); put(U); put(V); }
  }
  return changed ? { pos: new Float32Array(P), nrm: new Float32Array(N) } : null;
}

/** A growing set of packed corners. */
export function soup() {
  let cap = 3072, n = 0;
  let pos = new Float32Array(cap * 3), nrm = new Int8Array(cap * 3), col = new Uint8Array(cap * 4), thin = new Uint8Array(cap);
  const grow = (need) => {
    if (n + need <= cap) return;
    while (cap < n + need) cap *= 2;
    const p = new Float32Array(cap * 3), q = new Int8Array(cap * 3), c = new Uint8Array(cap * 4), t = new Uint8Array(cap);
    p.set(pos.subarray(0, n * 3)); q.set(nrm.subarray(0, n * 3)); c.set(col.subarray(0, n * 4)); t.set(thin.subarray(0, n));
    pos = p; nrm = q; col = c; thin = t;
  };
  return {
    get count() { return n; },
    /** Corners from float arrays, one colour (bytes r, g, b, glow) and one thinness for all. */
    add(P, N, rgba, th = 0) {
      const m = P.length / 3;
      grow(m);
      pos.set(P, n * 3);
      for (let i = 0; i < m * 3; i++) nrm[n * 3 + i] = Math.round(127 * N[i]);
      for (let i = 0; i < m; i++) col.set(rgba, (n + i) * 4);
      thin.fill(Math.round(255 * th), n, n + m);
      n += m;
    },
    /** An axis box (centre, half sizes, three unit axes): 12 triangles. */
    box(c, h, ax, rgba) {
      grow(36);
      const P = new Float32Array(108), N = new Float32Array(108);
      let o = 0;
      for (let a = 0; a < 3; a++) for (const s of [-1, 1]) {
        const u = ax[(a + 1) % 3], v = ax[(a + 2) % 3], w = ax[a], hu = h[(a + 1) % 3], hv = h[(a + 2) % 3], hw = h[a] * s;
        const quad = s > 0 ? [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]] : [[-1, -1], [1, 1], [1, -1], [-1, -1], [-1, 1], [1, 1]];
        for (const [i, j] of quad) {
          for (let k = 0; k < 3; k++) { P[o + k] = c[k] + w[k] * hw + u[k] * hu * i + v[k] * hv * j; N[o + k] = w[k] * s; }
          o += 3;
        }
      }
      this.add(P, N, rgba, 0);
    },
    /** Finished arrays (from finish()), moved by a matrix (a turn and a shift, never a scale). */
    append(src, matrix) {
      const s = src, m = s.count, e = matrix.elements;
      grow(m);
      const P = s.pos, Q = s.nrm;
      for (let i = 0, o = n * 3; i < m * 3; i += 3, o += 3) {
        const x = P[i], y = P[i + 1], z = P[i + 2];
        pos[o] = e[0] * x + e[4] * y + e[8] * z + e[12]; pos[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]; pos[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
        const a = Q[i], b = Q[i + 1], c = Q[i + 2];
        nrm[o] = Math.round(e[0] * a + e[4] * b + e[8] * c); nrm[o + 1] = Math.round(e[1] * a + e[5] * b + e[9] * c); nrm[o + 2] = Math.round(e[2] * a + e[6] * b + e[10] * c);
      }
      col.set(s.col.subarray(0, m * 4), n * 4); thin.set(s.thin.subarray(0, m), n);
      n += m;
    },
    /** The arrays, cut to size: { pos, nrm, col, thin, count, done: true }. */
    finish() { return { pos: pos.slice(0, n * 3), nrm: nrm.slice(0, n * 3), col: col.slice(0, n * 4), thin: thin.slice(0, n), count: n, done: true }; },
  };
}

/** A drawable geometry from finished soup arrays. */
export function soupGeometry(s) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(s.pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(s.nrm, 3, true));
  g.setAttribute('color', new THREE.BufferAttribute(s.col, 4, true));
  g.setAttribute('adfThin', new THREE.BufferAttribute(s.thin, 1, true));
  g.computeBoundingSphere();
  return g;
}

// ---- stand-ins.
const FAR_TRIS = 320;           // most a stand-in may have
const FAR_THICK = 0.24;         // m: a mast or a strut is drawn at least this thick in a stand-in

/**
 * The design built again with the fewest sides its round parts can have, and
 * of that only what makes its outline: the parts that cover a fair share of
 * it and the long ones (a mast, a boom, a leg), biggest first, up to FAR_TRIS
 * triangles. A rod thinner than FAR_THICK is drawn that thick: a stand-in is
 * seen from hundreds of metres, where the real rod is less than a pixel and
 * the lamp post it carries would be a bulb hanging in the air.
 * keep: the same parts filter as the kit's own. Returns finished soup arrays.
 */
function standIn(design, keep, span, high, limit = FAR_TRIS) {
  let b;
  try { b = buildDesignObject(design, { detail: 0, edges: false }); } catch { return soup().finish(); }
  if (keep) b.nodes.forEach((node, i) => { if (node && !keep(b.parts[i], i)) node.removeFromParent(); });
  b.group.updateMatrixWorld(true);
  const bulbNodes = new Set(b.lights.map((l) => l.object));
  // Coalesce flat multi-panel solar arrays into solid solar-blue decks so 30-225 panel
  // fields never get half-dropped by FAR_TRIS (which made them look clipped/Swiss-cheesed).
  const flatPanels = [];
  const mergedSolarNodes = new Set();
  const one = new THREE.Box3();
  b.nodes.forEach((node, i) => {
    const part = b.parts[i];
    if (!node?.parent || part?.type !== 'solar_panel') return;
    one.setFromObject(node);
    if (one.isEmpty() || one.max.y - one.min.y >= 0.45) return;
    let col = null;
    node.traverse((o) => { if (!col && o.isMesh && o.material && !o.material.transparent) col = o.material.color; });
    if (!col) return;
    flatPanels.push({
      node,
      minX: one.min.x, maxX: one.max.x, minY: one.min.y, maxY: one.max.y, minZ: one.min.z, maxZ: one.max.z,
      rgba: [toByte(col.r), toByte(col.g), toByte(col.b), 0],
    });
  });
  const solarDecks = [];
  if (flatPanels.length >= 4) {
    const n = flatPanels.length;
    const parent = Int32Array.from({ length: n }, (_, i) => i);
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const unite = (a, bIdx) => { const ra = find(a), rb = find(bIdx); if (ra !== rb) parent[ra] = rb; };
    const GAP_XZ = 1.2, GAP_Y = 0.35;
    for (let i = 0; i < n; i++) {
      const a = flatPanels[i];
      for (let j = i + 1; j < n; j++) {
        const q = flatPanels[j];
        if (Math.abs(a.rgba[0] - q.rgba[0]) > 4 || Math.abs(a.rgba[1] - q.rgba[1]) > 4 || Math.abs(a.rgba[2] - q.rgba[2]) > 4) continue;
        if (a.minX <= q.maxX + GAP_XZ && a.maxX + GAP_XZ >= q.minX &&
            a.minZ <= q.maxZ + GAP_XZ && a.maxZ + GAP_XZ >= q.minZ &&
            a.minY <= q.maxY + GAP_Y && a.maxY + GAP_Y >= q.minY) {
          unite(i, j);
        }
      }
    }
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const r = find(i), p = flatPanels[i];
      mergedSolarNodes.add(p.node);
      let g = groups.get(r);
      if (!g) { g = { minX: p.minX, maxX: p.maxX, minY: p.minY, maxY: p.maxY, minZ: p.minZ, maxZ: p.maxZ, rgba: p.rgba }; groups.set(r, g); }
      else {
        if (p.minX < g.minX) g.minX = p.minX; if (p.maxX > g.maxX) g.maxX = p.maxX;
        if (p.minY < g.minY) g.minY = p.minY; if (p.maxY > g.maxY) g.maxY = p.maxY;
        if (p.minZ < g.minZ) g.minZ = p.minZ; if (p.maxZ > g.maxZ) g.maxZ = p.maxZ;
      }
    }
    for (const g of groups.values()) solarDecks.push(g);
  }
  const size = new THREE.Vector3(), scale = new THREE.Vector3(), mid = new THREE.Vector3(), v = new THREE.Vector3(), n = new THREE.Vector3();
  const normal = new THREE.Matrix3();
  const parts = [];
  let total = 0;
  b.group.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.material.transparent || o.material.isMeshBasicMaterial) return;
    for (let q = o.parent; q; q = q.parent) if (bulbNodes.has(q) || mergedSolarNodes.has(q)) return;
    const g = o.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    g.boundingBox.getSize(size);
    g.boundingBox.getCenter(mid);
    scale.setFromMatrixScale(o.matrixWorld);
    const dims = [size.x * scale.x, size.y * scale.y, size.z * scale.z], long = Math.max(...dims);
    // Thin across one or two of its own axes and long along another: made thicker about its middle.
    const fat = dims.map((d) => (d < FAR_THICK && long >= 1.2 && d > 1e-4 ? FAR_THICK / d : 1));
    const pos = g.getAttribute('position'), nrm = g.getAttribute('normal'), own = g.getAttribute('color'), idx = g.index;
    const count = idx ? idx.count : pos.count, P = new Float32Array(count * 3), N = new Float32Array(count * 3);
    normal.getNormalMatrix(o.matrixWorld);
    let cr = 0, cg = 0, cb = 0;
    for (let i = 0; i < count; i++) {
      const k = idx ? idx.getX(i) : i;
      v.fromBufferAttribute(pos, k);
      v.set(mid.x + (v.x - mid.x) * fat[0], mid.y + (v.y - mid.y) * fat[1], mid.z + (v.z - mid.z) * fat[2]).applyMatrix4(o.matrixWorld);
      P[i * 3] = v.x; P[i * 3 + 1] = v.y; P[i * 3 + 2] = v.z;
      if (nrm) n.fromBufferAttribute(nrm, k).applyMatrix3(normal).normalize(); else n.set(0, 1, 0);
      N[i * 3] = n.x; N[i * 3 + 1] = n.y; N[i * 3 + 2] = n.z;
      if (own) { cr += own.getX(k); cg += own.getY(k); cb += own.getZ(k); }
    }
    let area = 0;
    for (let i = 0; i < P.length; i += 9) {
      const ux = P[i + 3] - P[i], uy = P[i + 4] - P[i + 1], uz = P[i + 5] - P[i + 2], wx = P[i + 6] - P[i], wy = P[i + 7] - P[i + 1], wz = P[i + 8] - P[i + 2];
      area += 0.5 * Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx);
    }
    const c = o.material.color, k = own ? 1 / count : 1;
    parts.push({ P, N, area, long, tris: count / 3, rgba: [toByte(c.r * (own ? cr * k : 1)), toByte(c.g * (own ? cg * k : 1)), toByte(c.b * (own ? cb * k : 1)), 0] });
    total += area;
  });
  disposeDesignObject(b.group);
  const out = soup();
  let tris = 0;
  for (const g of solarDecks) {
    const hx = Math.max(0.1, (g.maxX - g.minX) / 2);
    const hy = Math.max(FAR_THICK / 2, (g.maxY - g.minY) / 2);
    const hz = Math.max(0.1, (g.maxZ - g.minZ) / 2);
    out.box([(g.minX + g.maxX) / 2, (g.minY + g.maxY) / 2, (g.minZ + g.maxZ) / 2], [hx, hy, hz], STANCHION_AX, g.rgba);
    tris += 12;
  }
  // Long members first among equals: an outline is made of them.
  for (const part of parts.sort((x, y) => (y.area + 0.2 * y.long * y.long) - (x.area + 0.2 * x.long * x.long))) {
    // (left off: what is neither a fair share of the skin nor long against the design's length or its height)
    if (part.area < 0.006 * total && part.long < 0.3 * span && part.long < 0.7 * high) continue;
    if (tris + part.tris > limit) continue;
    out.add(part.P, part.N, part.rgba, 0);
    tris += part.tris;
  }
  return out.finish();
}

/**
 * Whether a design is a row of solar panels and nothing much else, and if so
 * the row: { x0, x1, z0, z1, top, low, lean, rgba } in the design's frame (the
 * panels' box seen from above, their upper and lower edges, which way they
 * lean: +1 when the high edge is at z1, and their colour).
 */
function panelRow(design, b) {
  const box = new THREE.Box3(), one = new THREE.Box3();
  let panels = 0, colour = null, lean = 0;
  const v = new THREE.Vector3();
  b.nodes.forEach((node, i) => {
    if (!node?.parent || b.parts[i]?.type !== 'solar_panel') return;
    panels++;
    box.union(one.setFromObject(node));
    // (which edge is the high one: whether height rises or falls across the panel)
    const mid = one.getCenter(new THREE.Vector3());
    node.traverse((o) => {
      const pos = o.isMesh && o.geometry?.getAttribute('position');
      for (let k = 0; pos && k < pos.count; k++) { v.fromBufferAttribute(pos, k).applyMatrix4(o.matrixWorld); lean += (v.y - mid.y) * (v.z - mid.z); }
    });
    // (the cells' colour: the darkest thing a panel is drawn with)
    node.traverse((o) => { if (o.isMesh && !o.material.transparent && (!colour || o.material.color.r + o.material.color.g + o.material.color.b < colour.r + colour.g + colour.b)) colour = o.material.color; });
  });
  if (panels < 3 || !colour) return null;
  const all = b.box.getSize(new THREE.Vector3()), mine = box.getSize(new THREE.Vector3());
  // The panels are the design: as long and as wide as all of it, near enough.
  if (mine.x < 0.85 * all.x || mine.z < 0.7 * all.z || mine.x < 3 * mine.z) return null;
  return { x0: box.min.x, x1: box.max.x, z0: box.min.z, z1: box.max.z, top: box.max.y, low: box.min.y, lean: lean >= 0 ? 1 : -1, rgba: [toByte(colour.r), toByte(colour.g), toByte(colour.b), 0] };
}

const STANCHION_AX = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const STANCHION_COL = [64, 68, 76, 0];

/**
 * Adds dark structural stanchion posts extending below `box.min.y` under solar
 * panels so arrays lifted clear of sloped/uneven Mars terrain look grounded on
 * racks rather than floating. Does not alter `box`.
 */
function addSolarStanchions(lit, b, box) {
  const panels = [];
  const panelBox = new THREE.Box3(), one = new THREE.Box3();
  b.nodes.forEach((node, i) => {
    const part = b.parts[i];
    if (!node?.parent || part?.type !== 'solar_panel') return;
    panels.push({ node, part });
    panelBox.union(one.setFromObject(node));
  });
  if (!panels.length) return 0;
  const bs = box.getSize(new THREE.Vector3()), ps = panelBox.getSize(new THREE.Vector3());
  // Skip tiny panels mounted high on a tall non-solar structure.
  if (panelBox.min.y > box.min.y + 2.5 && ps.x < bs.x * 0.5 && ps.z < bs.z * 0.5) return 0;
  const span = Math.max(bs.x, bs.z);
  const legDepth = Math.min(2.8, Math.max(2.0, 1.8 + span * 0.025));
  const yBot = box.min.y - legDepth;
  const placed = [];
  const p = new THREE.Vector3();
  let added = 0;
  const maxPosts = 64;
  for (const { node, part } of panels) {
    if (added >= maxPosts) break;
    const [px = 1, pz = 1] = Array.isArray(part.size) ? part.size : [1, 1];
    let nx, nz;
    if (panels.length === 1) {
      nx = Math.max(2, Math.min(6, Math.round(px / 6) + 1));
      nz = Math.max(2, Math.min(6, Math.round(pz / 6) + 1));
    } else {
      const per = Math.max(1, Math.floor(maxPosts / panels.length));
      if (per >= 4) {
        nx = Math.max(2, Math.min(4, Math.round(px / 7) + 1));
        nz = Math.max(2, Math.min(4, Math.round(pz / 7) + 1));
        while (nx * nz > per && (nx > 1 || nz > 1)) {
          if (nx >= nz && nx > 1) nx--; else nz--;
        }
      } else if (per >= 2) {
        nx = px >= pz ? 2 : 1;
        nz = pz > px ? 2 : 1;
      } else {
        nx = 1; nz = 1;
      }
    }
    const mx = nx > 1 ? Math.min(0.45, px * 0.12) : 0;
    const mz = nz > 1 ? Math.min(0.45, pz * 0.12) : 0;
    const w = Math.min(0.22, Math.max(0.10, Math.min(px, pz) * 0.03 + 0.08));
    for (let ix = 0; ix < nx && added < maxPosts; ix++) {
      const ux = nx === 1 ? 0 : (-px / 2 + mx) + (px - 2 * mx) * (ix / (nx - 1));
      for (let iz = 0; iz < nz && added < maxPosts; iz++) {
        const uz = nz === 1 ? 0 : (-pz / 2 + mz) + (pz - 2 * mz) * (iz / (nz - 1));
        p.set(ux, -0.018, uz).applyMatrix4(node.matrixWorld);
        const h = p.y - yBot;
        if (h <= 0.05) continue;
        if (placed.some(([qx, qz]) => Math.hypot(qx - p.x, qz - p.z) < 0.35)) continue;
        placed.push([p.x, p.z]);
        lit.box([p.x, (p.y + yBot) / 2, p.z], [w / 2, h / 2, w / 2], STANCHION_AX, STANCHION_COL);
        added++;
      }
    }
  }
  return added * 12;
}

/**
 * A design's kit. opt.detail: fewer segments on round parts (1 = full).
 * opt.keep(part, index): leave parts out. opt.clip(x, y, z): drop triangles
 * whose middle it accepts (the hole of an open door). opt.lines: keep the drawn
 * edges. opt.hide: take out faces that lie inside other parts.
 * opt.solarStanchions: add ground-embedding stanchion legs under solar panels.
 * Building the design is one piece of work; the rest is cut up with pause().
 */
export async function makeKit(design, pause, opt = {}) {
  let b;
  try { b = buildDesignObject(design, { detail: opt.detail ?? 1, edges: opt.lines !== false && (opt.detail ?? 1) >= 1 ? undefined : false }); } catch { return null; }
  if (b.box.isEmpty()) { disposeDesignObject(b.group); return null; }
  if (opt.keep) b.nodes.forEach((node, i) => { if (node && !opt.keep(b.parts[i], i)) node.removeFromParent(); });
  b.group.updateMatrixWorld(true);
  const box = opt.keep ? new THREE.Box3().setFromObject(b.group) : b.box;
  const rows = opt.keep ? null : panelRow(design, b);
  await pause();
  const bulbNodes = new Set(b.lights.map((l) => l.object));
  const lit = soup(), dark = [], pale = [], inkPos = [];
  const size = new THREE.Vector3(), scale = new THREE.Vector3(), v = new THREE.Vector3();
  const covers = opt.hide === false ? [] : solids(b), owner = new Map();
  b.nodes.forEach((node) => node?.traverse((o) => owner.set(o, node)));
  const s = box.getSize(size), span = Math.max(s.x, s.y, s.z), high = s.y, vehicle = design.kind === 'vehicle';
  // What counts as a big part for the ink outline: 0.7 m thick and 2.5 m long on a
  // building; on a parked vehicle the same share of its size as on one being
  // driven (see outlineObject in gfx/light.js), so both are drawn alike.
  const ink = vehicle ? [Math.min(0.7, Math.max(0.07, 0.05 * span)), Math.min(2.5, 0.16 * span)] : [0.7, 2.5];
  const drawn = [];
  b.group.traverse((o) => {
    if (!o.geometry) return;
    for (let p = o.parent; p; p = p.parent) if (bulbNodes.has(p)) return;
    if (o.isLineSegments || o.isMesh) drawn.push(o);
  });
  let tris = 0;
  for (let di = 0; di < drawn.length; di++) {
    const o = drawn[di];
    if (o.isLineSegments) {
      if (opt.lines === false) continue;
      const src = o.geometry.getAttribute('position'), c = o.material.color, to = c.r + c.g + c.b < 0.6 ? dark : pale;
      for (let i = 0; i < src.count; i++) { v.fromBufferAttribute(src, i).applyMatrix4(o.matrixWorld); to.push(v.x, v.y, v.z); }
      continue;
    }
    const mat = o.material;
    if (mat.transparent) continue;
    const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    const own = g.attributes.color ? g.attributes.color.clone() : null;
    for (const name of Object.keys(g.attributes)) if (name !== 'position' && name !== 'normal') g.deleteAttribute(name);
    if (!g.attributes.normal) g.computeVertexNormals();
    g.applyMatrix4(o.matrixWorld);
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    o.geometry.boundingBox.getSize(size).multiply(scale.setFromMatrixScale(o.matrixWorld));
    const d = [size.x, size.y, size.z].sort((x, y) => x - y);
    let P = g.attributes.position.array, N = g.attributes.normal.array;
    const glows = !!mat.isMeshBasicMaterial;
    const ownNode = owner.get(o);
    const skipCull = glows || own || ownNode?.userData?.part?.type === 'solar_panel';
    const seen = skipCull ? null : cull(P, N, ownNode, covers);
    if (seen) { P = seen.pos; N = seen.nrm; }
    if (opt.clip && !glows) {
      const kp = [], kn = [];
      for (let i = 0; i < P.length; i += 9) {
        if (opt.clip((P[i] + P[i + 3] + P[i + 6]) / 3, (P[i + 1] + P[i + 4] + P[i + 7]) / 3, (P[i + 2] + P[i + 5] + P[i + 8]) / 3)) continue;
        for (let k = 0; k < 9; k++) { kp.push(P[i + k]); kn.push(N[i + k]); }
      }
      P = new Float32Array(kp); N = new Float32Array(kn);
    }
    if (P.length) {
      const c = mat.color;
      // Masts, poles and struts: thinner than a shadow texel from far off. Marked
      // so the lighting rig widens them in its shadow pass (adfThin, gfx/light.js).
      const th = glows ? 0 : 1 - smooth(0.45, 1.0, d[1]);
      if (own && !seen) {
        // A part painted corner by corner (the gores of a fabric dome).
        for (let i = 0; i < P.length; i += 3) {
          const k = i / 3;
          lit.add(P.subarray(i, i + 3), N.subarray(i, i + 3), [toByte(c.r * own.getX(k)), toByte(c.g * own.getY(k)), toByte(c.b * own.getZ(k)), 0], th);
        }
      } else lit.add(P, N, [toByte(c.r), toByte(c.g), toByte(c.b), glows ? 255 : 0], th);
      tris += P.length / 9;
      if (!glows && mat.isMeshToonMaterial && d[0] >= ink[0] && d[2] >= ink[1]) for (let i = 0; i < P.length; i++) inkPos.push(P[i]);
    }
    g.dispose();
    if ((di & 7) === 7) await pause();
  }
  if (opt.solarStanchions && !vehicle) tris += addSolarStanchions(lit, b, box);
  const bulbs = b.lights.map((l) => {
    const at = new THREE.Vector3().setFromMatrixPosition(l.object.matrixWorld);
    return { x: at.x, y: at.y, z: at.z, r: l.part.radius || 0.08, color: l.part.color || null, power_w: l.part.power_w || 40 };
  });
  disposeDesignObject(b.group);
  await pause();
  const far = opt.far === false ? null : standIn(design, opt.keep, span, high, opt.farTris);
  await pause();
  return { box, lit: lit.finish(), dark: new Float32Array(dark), pale: new Float32Array(pale), ink: new Float32Array(inkPos), bulbs, far, rows, tris, span };
}

// Kits are kept between sites, which share most designs. The promise is what is
// kept, so two bases wanting one at once share the work.
const kits = new Map();
const KIT_LIMIT = 96;
export function kitFor(design, pause, opt = {}, variant = '') {
  const key = variant + '|' + (opt.detail ?? 1) + '|' + (opt.solarStanchions ? 's' : '') + '|' + JSON.stringify(design);
  if (kits.has(key)) return kits.get(key);
  if (kits.size >= KIT_LIMIT) kits.clear();
  const kit = makeKit(design, pause, opt).catch(() => null);
  kits.set(key, kit);
  return kit;
}
export function forgetKits() { kits.clear(); }
