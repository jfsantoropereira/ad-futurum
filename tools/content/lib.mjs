// Shared by check.mjs and manifest.mjs: loading Season 0, what counts as
// cargo, whether a thing fits a Starship bay, and where it stands on a site.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDesign, expandParts, partHalfExtents, eulerToMatrix } from '../../shared/design.js';
import { STARSHIP } from '../../shared/constants.js';

export const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../content/season0');
export const BAY = { radius: STARSHIP.bay_diameter_m / 2, height: STARSHIP.bay_height_m, payload: STARSHIP.payload_kg };

// Not cargo at all.
export const SHIP = 'starship.json';
export const BUILT_ON_SITE = { 'landing-pad.json': 'sintered in place from local regolith' };
// Too big for the bay as drawn, shipped folded or in pieces. Sizes are the
// largest piece as packed, [length, width, height] in metres; they are
// declared here, not derived, so keep them honest.
export const PACKED = {
  'solar-array.json': { size: [16, 4.2, 1.6], note: 'five panel rows stacked flat, posts bundled' },
  'aircraft.json': { size: [2.9, 1.7, 1.2], note: 'rotor arms unpinned, blades stacked' },
};
export const LIVED_IN = /^(habitat|greenhouse)/;

export function loadDesigns() {
  const out = {}, problems = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('site-')).sort()) {
    let design;
    try { design = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { problems.push(`${f}: not JSON (${e.message})`); continue; }
    const stats = computeDesign(design);
    if (!stats.ok) { problems.push(`${f}: ${stats.errors.join('; ')}`); continue; }
    if (design.format !== 'adf/0') problems.push(`${f}: format must be adf/0`);
    out[f] = { file: f, slug: f.replace(/\.json$/, ''), design, stats, shipped_kg: shippedMass(design, stats), fit: bayFit(design) };
  }
  return { designs: out, problems };
}

export function loadSites() {
  const out = {}, problems = [];
  for (const f of fs.readdirSync(dir).filter((f) => /^site-[a-z]+\.json$/.test(f)).sort()) {
    try { out[f] = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { problems.push(`${f}: not JSON (${e.message})`); }
  }
  return { sites: out, problems };
}

/** Mass that had to come from Earth: no tank contents (made on Mars) and no
 *  sintered-regolith parts (footings and ballast cast on site). */
export function shippedMass(design, stats) {
  const fluids = Object.values(stats.perf.tank_contents_kg || {}).reduce((a, b) => a + b, 0);
  const local = stats.parts.filter((p) => design.parts[p.index].material === 'regolith').reduce((a, p) => a + p.mass_kg, 0);
  return stats.mass_kg - fluids - local;
}

// ---------- bay fit ----------

function ring(r, y, k = 16) { const o = []; for (let i = 0; i < k; i++) { const a = (i / k) * Math.PI * 2; o.push([r * Math.cos(a), y, r * Math.sin(a)]); } return o; }

/** Points on the surface of one expanded part, in the design frame. */
function partPoints(p) {
  const h = partHalfExtents(p);
  let local;
  switch (p.type) {
    case 'cylinder': local = [...ring(p.radius, -h[1]), ...ring(p.radius_top ?? p.radius, h[1])]; break;
    case 'capsule': case 'tank': { const r = p.radius, s = h[1] - r; local = [...ring(r, -s), ...ring(r, s), ...ring(r * 0.71, s + r * 0.71), ...ring(r * 0.71, -s - r * 0.71), [0, h[1], 0], [0, -h[1], 0]]; break; }
    case 'sphere': case 'light': { const r = h[0]; local = [...ring(r, 0), ...ring(r * 0.71, r * 0.71), ...ring(r * 0.71, -r * 0.71), [0, r, 0], [0, -r, 0]]; break; }
    case 'hemisphere': { const r = p.radius; local = [...ring(r, 0), ...ring(r * 0.71, r * 0.71), [0, r, 0]]; break; }
    case 'motor': case 'rotor': case 'antenna': local = [...ring(h[0], -h[1]), ...ring(h[0], h[1])]; break;
    case 'battery': if (p.radius) { local = [...ring(h[0], -h[1]), ...ring(h[0], h[1])]; break; }
    // falls through
    default: {
      if (p.type === 'wheel') { local = [...ring(h[0], 0).map(([x, , z]) => [x, z, -h[2]]), ...ring(h[0], 0).map(([x, , z]) => [x, z, h[2]])]; break; }
      local = [];
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) local.push([sx * h[0], sy * h[1], sz * h[2]]);
    }
  }
  const m = eulerToMatrix(p.rot);
  return local.map(([x, y, z]) => [p.pos[0] + m[0] * x + m[1] * y + m[2] * z, p.pos[1] + m[3] * x + m[4] * y + m[5] * z, p.pos[2] + m[6] * x + m[7] * y + m[8] * z]);
}

/** Smallest circle around 2D points (Welzl, iterative). */
export function enclosingCircle(pts) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const inside = (c, p) => c && d(c, p) <= c[2] + 1e-9;
  const two = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d(a, b) / 2];
  const three = (a, b, c) => {
    const D = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    if (Math.abs(D) < 1e-12) return [two(a, b), two(a, c), two(b, c)].sort((x, y) => y[2] - x[2])[0];
    const A = a[0] ** 2 + a[1] ** 2, B = b[0] ** 2 + b[1] ** 2, C = c[0] ** 2 + c[1] ** 2;
    const x = (A * (b[1] - c[1]) + B * (c[1] - a[1]) + C * (a[1] - b[1])) / D, y = (A * (c[0] - b[0]) + B * (a[0] - c[0]) + C * (b[0] - a[0])) / D;
    return [x, y, d([x, y], a)];
  };
  let c = null;
  for (let i = 0; i < pts.length; i++) {
    if (inside(c, pts[i])) continue;
    c = [pts[i][0], pts[i][1], 0];
    for (let j = 0; j < i; j++) {
      if (inside(c, pts[j])) continue;
      c = two(pts[i], pts[j]);
      for (let k = 0; k < j; k++) if (!inside(c, pts[k])) c = three(pts[i], pts[j], pts[k]);
    }
  }
  return c || [0, 0, 0];
}

/** Does the design, as drawn, stand inside the bay cylinder on one of its
 *  three axes? Returns the best orientation. */
export function bayFit(design) {
  const pts = expandParts(design).flatMap(partPoints);
  let best = null;
  for (let axis = 0; axis < 3; axis++) {
    const along = pts.map((p) => p[axis]);
    const length = Math.max(...along) - Math.min(...along);
    const [u, v] = [0, 1, 2].filter((k) => k !== axis);
    const radius = enclosingCircle(pts.map((p) => [p[u], p[v]]))[2];
    const fits = length <= BAY.height + 1e-6 && radius <= BAY.radius + 1e-6;
    const cand = { axis: 'xyz'[axis], length, radius, fits };
    if (!best || (cand.fits && !best.fits) || (cand.fits === best.fits && cand.radius < best.radius)) best = cand;
  }
  return best;
}

// ---------- site geometry ----------

/** Footprint circle of a placement in the site frame: centre [x, z] and radius.
 *  rot_y is in degrees, counter-clockwise seen from above (three.js sense):
 *  at 0 the design's +X points east and +Z south. */
export function footprint(pl, stats) {
  const b = stats.bbox, cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2;
  const a = ((pl.rot_y || 0) * Math.PI) / 180;
  return {
    x: pl.pos[0] + cx * Math.cos(a) + cz * Math.sin(a),
    z: pl.pos[1] - cx * Math.sin(a) + cz * Math.cos(a),
    r: Math.hypot(b.size[0], b.size[2]) / 2,
    // half extents for a rotated-rectangle test
    hx: b.size[0] / 2, hz: b.size[2] / 2, a,
  };
}

/** True when two rotated footprint rectangles overlap (separating axes). */
export function overlaps(A, B) {
  const axes = (f) => [[Math.cos(f.a), -Math.sin(f.a)], [Math.sin(f.a), Math.cos(f.a)]];
  const corners = (f) => { const [ux, uz] = axes(f); return [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([s, t]) => [f.x + s * f.hx * ux[0] + t * f.hz * uz[0], f.z + s * f.hx * ux[1] + t * f.hz * uz[1]]); };
  const ca = corners(A), cb = corners(B);
  for (const ax of [...axes(A), ...axes(B)]) {
    const pa = ca.map((c) => c[0] * ax[0] + c[1] * ax[1]), pb = cb.map((c) => c[0] * ax[0] + c[1] * ax[1]);
    if (Math.max(...pa) < Math.min(...pb) || Math.max(...pb) < Math.min(...pa)) return false;
  }
  return true;
}

/** Everything check.mjs and manifest.mjs need to know about one site. */
export function surveySite(site, designs) {
  const problems = [], items = new Map(), feet = [];
  const list = Array.isArray(site.placements) ? site.placements : [];
  if (!list.length) problems.push('no placements');
  let ships = 0, cargo_kg = 0, far = 0, near = Infinity;
  list.forEach((pl, i) => {
    const d = designs[pl.file];
    const label = pl.name || pl.file;
    if (!d) { problems.push(`placements[${i}] names ${pl.file}, which is missing or invalid`); return; }
    if (!(Array.isArray(pl.pos) && pl.pos.length === 2 && pl.pos.every(Number.isFinite))) { problems.push(`placements[${i}].pos must be [x, z]`); return; }
    if (pl.rot_y !== undefined && !Number.isFinite(pl.rot_y)) problems.push(`placements[${i}].rot_y must be a number`);
    const f = { ...footprint(pl, d.stats), pl, label };
    feet.push(f);
    const dist = Math.hypot(f.x, f.z);
    far = Math.max(far, dist + f.r); near = Math.min(near, dist - f.r);
    if (dist - f.r < 60) problems.push(`${label} reaches inside the 60 m spawn circle (${(dist - f.r).toFixed(1)} m from the origin)`);
    if (pl.file === SHIP) { ships++; return; }
    const it = items.get(pl.file) || { ...d, qty: 0 };
    it.qty++; items.set(pl.file, it);
    if (!(pl.file in BUILT_ON_SITE)) cargo_kg += d.shipped_kg;
  });
  let gap = Infinity;
  for (const a of feet) if (a.pl.file === SHIP) for (const b of feet) if (LIVED_IN.test(b.pl.file)) gap = Math.min(gap, Math.hypot(a.x - b.x, a.z - b.z) - a.r - b.r);
  if (gap < 150) problems.push(`a ship stands ${gap.toFixed(0)} m from a habitat (minimum 150 m)`);
  for (let i = 0; i < feet.length; i++) for (let j = i + 1; j < feet.length; j++) {
    const a = feet[i], b = feet[j];
    // a ship may stand on a pad; nothing else shares ground
    const pad = (a.pl.file in BUILT_ON_SITE) !== (b.pl.file in BUILT_ON_SITE) && (a.pl.file === SHIP || b.pl.file === SHIP);
    if (!pad && Math.hypot(a.x - b.x, a.z - b.z) < a.r + b.r && overlaps(a, b)) problems.push(`${a.label} and ${b.label} overlap`);
  }
  for (const it of items.values()) {
    if (it.file in BUILT_ON_SITE) continue;
    if (it.shipped_kg > BAY.payload) problems.push(`${it.file} is heavier than one ship's payload`);
    const packed = PACKED[it.file];
    if (packed) {
      const [l, w, h] = packed.size;
      if (l > BAY.height || Math.hypot(w, h) / 2 > BAY.radius) problems.push(`${it.file}: declared packed size does not fit the bay`);
    } else if (!it.fit.fits) problems.push(`${it.file} does not fit the bay as drawn (best: ${it.fit.length.toFixed(1)} m long, ${(it.fit.radius * 2).toFixed(1)} m across) and has no packed size`);
  }
  if (cargo_kg > 5 * BAY.payload) problems.push(`cargo ${(cargo_kg / 1000).toFixed(0)} t does not fit five ships`);
  if (ships !== 5) problems.push(`${ships} ships placed, expected 5`);
  if (far > 300) problems.push(`something stands ${far.toFixed(0)} m from the origin (limit 300 m)`);
  return { problems, items: [...items.values()], ships, cargo_kg, far, near, ship_to_habitat: gap, placements: list.length, loads: packShips([...items.values()].filter((it) => !(it.file in BUILT_ON_SITE))) };
}

/** Split cargo over five ships by mass (first fit, heaviest first). Volume is
 *  not packed here; the per-item bay check is separate. */
export function packShips(items) {
  const units = items.flatMap((it) => Array.from({ length: it.qty }, () => it)).sort((a, b) => b.shipped_kg - a.shipped_kg);
  const ships = Array.from({ length: 5 }, () => ({ kg: 0, items: new Map() }));
  const left = [];
  for (const u of units) {
    const s = [...ships].sort((a, b) => a.kg - b.kg).find((s) => s.kg + u.shipped_kg <= BAY.payload);
    if (!s) { left.push(u); continue; }
    s.kg += u.shipped_kg; s.items.set(u.stats.name, (s.items.get(u.stats.name) || 0) + 1);
  }
  return { ships, left };
}
