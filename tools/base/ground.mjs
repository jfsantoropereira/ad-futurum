// The ground as the game draws it, for siting and checks: the shared height
// model (shared/terrain, the same bits as the browser and the server) made
// without the site's layout file, so that a base being fitted is not biased
// by the pads of the base it replaces; plus cached height grids.
//   const g = await ground('korolev'); g.h(x, z); g.grid(x0, z0, x1, z1, cell)
//   g.mat(x, z): the model's material (dust, loose, regolith, ice_cemented, rock, ice)
// ADF_TERRAIN_SRC=<dir holding shared/terrain> loads the model from a frozen
// copy instead of this tree (while the tree's copy is being worked on).
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DATA_DIR = fileURLToPath(new URL('../../client/public/mars', import.meta.url));
const SRC = process.env.ADF_TERRAIN_SRC ? pathToFileURL(path.join(process.env.ADF_TERRAIN_SRC, 'shared/terrain/node.js')).href : new URL('../../shared/terrain/node.js', import.meta.url).href;
const cache = new Map();

/** Ground a blade, a bucket, a plough or a paver can work. */
export const DIGGABLE = new Set(['dust', 'loose', 'regolith']);
/** Rock allowed under worked ground: the scattered outcrops of the plains (about 4% of the building flats). */
export const ROCK_SPECKS = 0.08;
/** The sampling step for a worked polygon of this area (m2): the same in the fit and in the checks. */
export const sampleStep = (area) => (area > 20000 ? 10 : area > 2000 ? 5 : 2.5);

export async function ground(site) {
  if (cache.has(site)) return cache.get(site);
  const { loadTerrainModel } = await import(SRC);
  const model = await loadTerrainModel(site, { layout: false, dir: DATA_DIR });
  const F = model.field;
  const buttes = F.cfg.buttes || [];
  const g = {
    site, model, source: SRC,
    flats: (F.cfg.flats || []).map((f) => ({ x: f.x, z: f.z, hx: f.hx, hz: f.hz })),
    features: buttes.map((b) => ({ name: b.name, x: b.x, z: b.z, r: b.r, h: b.h })),
    /** Ground height at this cell size (the drawing's level of detail; 0.25 is the lattice). */
    h: (x, z, cell = 2) => F.H(x, z, cell),
    /** Signed distance to the ice edge: positive on the ice, negative off it (m). */
    ice: (x, z) => F.iceDist(x, z),
    /** Height a landmark (butte) adds here; > 0 inside its foot. */
    landmark: (x, z) => { let m = 0; for (let i = 0; i < buttes.length; i++) m = Math.max(m, F.landmarkAt(i, x, z)); return m; },
    /** Material at the nearest lattice node, on the ungraded ground. */
    mat: (x, z) => model.materialAt(x, z),
    /**
     * Ground under a polygon, sampled on a grid of `step` m (and its corners):
     * share not diggable, and of that the share that is ice or ice-cemented
     * (sheets no blade cuts) and the share that is rock (on the flats, small
     * outcrops a bucket breaks out or a floor is filled over).
     */
    hard(poly, step = 6) {
      const pts = [...polySamples(poly, step), ...poly];
      let bad = 0, ice = 0, rock = 0; const seen = {};
      for (const [x, z] of pts) {
        const m = model.materialAt(x, z);
        if (DIGGABLE.has(m)) continue;
        bad++; seen[m] = (seen[m] || 0) + 1;
        if (m === 'rock') rock++; else ice++;
      }
      const n = pts.length || 1;
      return { share: bad / n, ice: ice / n, rock: rock / n, n: pts.length, seen };
    },
    /** Ground a blade can work: no ice or ice-cemented sample, rock no more than `rock` of it. */
    workable(poly, step = 6, rock = ROCK_SPECKS) { const h = g.hard(poly, step); return h.ice === 0 && h.rock <= rock; },
    /** Heights on a regular grid: { x0, z0, cell, nx, nz, a: Float32Array, at(x,z) bilinear, slope(x,z) degrees }. */
    grid(x0, z0, x1, z1, cell = 4) {
      const nx = Math.ceil((x1 - x0) / cell) + 1, nz = Math.ceil((z1 - z0) / cell) + 1;
      const a = new Float32Array(nx * nz);
      for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) a[j * nx + i] = F.H(x0 + i * cell, z0 + j * cell, cell);
      const at = (x, z) => {
        const fx = Math.min(nx - 1.001, Math.max(0, (x - x0) / cell)), fz = Math.min(nz - 1.001, Math.max(0, (z - z0) / cell));
        const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, o = j * nx + i;
        return (a[o] * (1 - u) + a[o + 1] * u) * (1 - v) + (a[o + nx] * (1 - u) + a[o + nx + 1] * u) * v;
      };
      const slope = (x, z) => {
        const d = cell;
        const gx = (at(x + d, z) - at(x - d, z)) / (2 * d), gz = (at(x, z + d) - at(x, z - d)) / (2 * d);
        return Math.atan(Math.hypot(gx, gz)) * 180 / Math.PI;
      };
      return { x0, z0, cell, nx, nz, a, at, slope };
    },
  };
  cache.set(site, g);
  return g;
}

// ---------- polygons ----------
export const rect = (cx, cz, hx, hz, deg = 0) => {
  // corners of a rectangle centred (cx, cz), half sizes along its own axes,
  // rotated deg counter-clockwise seen from above (+X east, +Z south): the
  // same sense as a placement's rot_y.
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  return [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]].map(([u, v]) => [r2(cx + u * c + v * s), r2(cz - u * s + v * c)]);
};
export const r2 = (v) => Math.round(v * 100) / 100;
export function inPoly([x, z], poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
export function polyBox(poly) {
  const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
}
export function polyArea(poly) {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += (poly[j][0] + poly[i][0]) * (poly[j][1] - poly[i][1]);
  return Math.abs(a / 2);
}
/** Sample points inside a polygon on a grid of this spacing. */
export function polySamples(poly, step) {
  const [x0, z0, x1, z1] = polyBox(poly), out = [];
  for (let z = z0 + step / 2; z < z1; z += step) for (let x = x0 + step / 2; x < x1; x += step) if (inPoly([x, z], poly)) out.push([x, z]);
  return out;
}
/** Distance from a point to a segment. */
export function segDist([px, pz], [ax, az], [bx, bz]) {
  const dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / L)) : 0;
  return Math.hypot(px - ax - t * dx, pz - az - t * dz);
}
export function polyDist(p, poly) {
  if (inPoly(p, poly)) return 0;
  let d = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) d = Math.min(d, segDist(p, poly[j], poly[i]));
  return d;
}

/**
 * Earthwork to grade a polygon to a plane with at most `maxFall` (rise/run)
 * in any direction: least-squares plane through the ground, tilt clamped,
 * then cut and fill against it. Returns the plane and volumes.
 */
export function gradePlane(G, poly, { step = 4, maxFall = 0.05, tol = 0 } = {}) {
  const pts = polySamples(poly, step);
  if (!pts.length) return null;
  let sx = 0, sz = 0, sh = 0;
  const hs = pts.map(([x, z]) => G.at(x, z));
  pts.forEach(([x, z], i) => { sx += x; sz += z; sh += hs[i]; });
  const n = pts.length, mx = sx / n, mz = sz / n, mh = sh / n;
  let cxx = 0, czz = 0, cxz = 0, cxh = 0, czh = 0;
  pts.forEach(([x, z], i) => { const dx = x - mx, dz = z - mz, dh = hs[i] - mh; cxx += dx * dx; czz += dz * dz; cxz += dx * dz; cxh += dx * dh; czh += dz * dh; });
  const det = cxx * czz - cxz * cxz;
  let gx = det ? (cxh * czz - czh * cxz) / det : 0, gz = det ? (czh * cxx - cxh * cxz) / det : 0;
  const fall = Math.hypot(gx, gz);
  if (fall > maxFall) { gx *= maxFall / fall; gz *= maxFall / fall; }
  // level that balances cut and fill
  const res = pts.map(([x, z], i) => hs[i] - (gx * (x - mx) + gz * (z - mz)));
  const sorted = res.slice().sort((a, b) => a - b);
  const h0 = sorted[Math.floor(n / 2)];
  let cut = 0, fill = 0, worst = 0;
  for (const r of res) { const d = r - h0, e = Math.max(0, Math.abs(d) - tol); if (d > 0) cut += e; else fill += e; worst = Math.max(worst, Math.abs(d)); }
  const cell = step * step;
  return { origin: [r2(mx), r2(mz)], h0: +(h0).toFixed(2), grad: [+gx.toFixed(4), +gz.toFixed(4)], fall: +Math.hypot(gx, gz).toFixed(4),
    cut_m3: Math.round(cut * cell), fill_m3: Math.round(fill * cell), area_m2: Math.round(n * cell), worst_m: +worst.toFixed(2),
    heightAt: (x, z) => h0 + gx * (x - mx) + gz * (z - mz) };
}

// ---------- craters ----------
// The two large crater populations of terrain.js (same hash and size law,
// copied so siting can name them), kept only where the drawn ground really
// has a bowl: inside the building flats the terrain suppresses large craters.
function hash(ix, iz, seed) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return h ^ (h >>> 16);
}
const u01 = (h, k) => (((Math.imul(h ^ Math.imul(k, 0x9e3779b1), 0x85ebca6b) >>> 8) & 0xffff) / 65536);
const C_CS = [420, 70], C_DENS = [0.55, 0.5], C_MIN = [18, 3.5], C_MAX = [110, 20], C_SEED = [11, 12];
export function craters(g, [x0, z0, x1, z1], rMin = 8) {
  const out = [];
  for (let p = 0; p < 2; p++) {
    const cs = C_CS[p];
    for (let gz = Math.floor(z0 / cs) - 1; gz <= Math.floor(z1 / cs) + 1; gz++) for (let gx = Math.floor(x0 / cs) - 1; gx <= Math.floor(x1 / cs) + 1; gx++) {
      const h = hash(gx, gz, C_SEED[p]);
      if (u01(h, 1) > C_DENS[p]) continue;
      const r = C_MIN[p] * (C_MAX[p] / C_MIN[p]) ** (u01(h, 2) ** 1.7);
      if (r < rMin) continue;
      const x = (gx + u01(h, 3)) * cs, z = (gz + u01(h, 4)) * cs;
      if (x < x0 - r || x > x1 + r || z < z0 - r || z > z1 + r) continue;
      // keep it if the drawn ground has a bowl here
      const c = g.h(x, z, 2);
      let ring = 0; for (let k = 0; k < 12; k++) { const a = k * Math.PI / 6; ring += g.h(x + r * Math.cos(a), z + r * Math.sin(a), 2); }
      const depth = ring / 12 - c;
      if (depth > 0.06 * r) out.push({ x: r2(x), z: r2(z), r: r2(r), depth: r2(depth) });
    }
  }
  return out;
}
