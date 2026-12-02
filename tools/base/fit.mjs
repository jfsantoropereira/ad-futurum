// Fitting the master plan's pieces onto the ground as terrain.js draws it.
// Each piece is scored by the earthwork it needs (cut + fill to a plane with
// a limited fall) and refused when it reaches the ice setback, a butte's foot
// or another piece's keep-out. Used by layout2.mjs.
import { rect, gradePlane, polySamples, inPoly, polyBox } from './ground.mjs';

export const ICE_SETBACK_M = 150;
export const FOOT_CLEAR_M = 40;           // from a butte's foot (talus, rockfall)

/** Masks on a coarse grid: ice distance and landmark height. */
export function masks(g, box, cell = 8) {
  const [x0, z0, x1, z1] = box;
  const nx = Math.ceil((x1 - x0) / cell) + 1, nz = Math.ceil((z1 - z0) / cell) + 1;
  const ice = new Float32Array(nx * nz), foot = new Uint8Array(nx * nz);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const x = x0 + i * cell, z = z0 + j * cell;
    ice[j * nx + i] = g.ice(x, z);
    foot[j * nx + i] = g.landmark(x, z) > 0.01 ? 1 : 0;
  }
  // distance to the nearest foot cell, by a two-pass chamfer
  const fd = new Float32Array(nx * nz).fill(1e9);
  for (let k = 0; k < fd.length; k++) if (foot[k]) fd[k] = 0;
  const D = cell, D2 = cell * Math.SQRT2;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    if (i) fd[k] = Math.min(fd[k], fd[k - 1] + D);
    if (j) { fd[k] = Math.min(fd[k], fd[k - nx] + D); if (i) fd[k] = Math.min(fd[k], fd[k - nx - 1] + D2); if (i < nx - 1) fd[k] = Math.min(fd[k], fd[k - nx + 1] + D2); }
  }
  for (let j = nz - 1; j >= 0; j--) for (let i = nx - 1; i >= 0; i--) {
    const k = j * nx + i;
    if (i < nx - 1) fd[k] = Math.min(fd[k], fd[k + 1] + D);
    if (j < nz - 1) { fd[k] = Math.min(fd[k], fd[k + nx] + D); if (i < nx - 1) fd[k] = Math.min(fd[k], fd[k + nx + 1] + D2); if (i) fd[k] = Math.min(fd[k], fd[k + nx - 1] + D2); }
  }
  const idx = (x, z) => {
    const i = Math.round((x - x0) / cell), j = Math.round((z - z0) / cell);
    return i < 0 || j < 0 || i >= nx || j >= nz ? -1 : j * nx + i;
  };
  return {
    ice: (x, z) => { const k = idx(x, z); return k < 0 ? g.ice(x, z) : ice[k]; },
    foot: (x, z) => { const k = idx(x, z); return k < 0 ? (g.landmark(x, z) > 0.01 ? 0 : 1e9) : fd[k]; },
  };
}

/** True when every sample of the polygon keeps the ice setback and the butte clearance. */
export function clearOf(M, poly, { step = 12, ice = ICE_SETBACK_M, foot = FOOT_CLEAR_M } = {}) {
  const pts = [...polySamples(poly, step), ...poly];
  for (const [x, z] of pts) {
    if (M.ice(x, z) > -ice) return { ok: false, why: 'ice', at: [x, z] };
    if (M.foot(x, z) < foot) return { ok: false, why: 'butte', at: [x, z] };
  }
  return { ok: true };
}

/**
 * The core: an avenue of length L from its west/south-west end `a0` at angle
 * phi (degrees north of east), two rows of three districts either side, a
 * plaza at a0, streets between the columns and service lanes outside.
 * Frame: u along the avenue from a0, v across it, positive to the right of
 * the direction of travel (south when the avenue runs east).
 */
export const CORE = {
  L: 960, avenueW: 30, streetW: 20, laneW: 10,
  cols: [[60, 333], [363, 637], [667, 940]],
  rows: { left: [-195, -35], right: [35, 195] },
  lane: 205, plaza: [[-40, 20], [-40, 40]],
};

export function coreFrame(a0, phi) {
  const p = phi * Math.PI / 180, d = [Math.cos(p), -Math.sin(p)], n = [Math.sin(p), Math.cos(p)];
  const at = (u, v) => [a0[0] + u * d[0] + v * n[0], a0[1] + u * d[1] + v * n[1]];
  const box = (u0, u1, v0, v1) => [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)].map(([x, z]) => [Math.round(x * 100) / 100, Math.round(z * 100) / 100]);
  return { a0, phi, d, n, at, box, rot: phi };
}

/** District and road polygons of a core placed at (a0, phi). */
export function corePolys(a0, phi, names) {
  const F = coreFrame(a0, phi), C = CORE;
  const districts = {};
  C.cols.forEach(([u0, u1], i) => {
    districts[names.left[i]] = F.box(u0, u1, C.rows.left[0], C.rows.left[1]);
    districts[names.right[i]] = F.box(u0, u1, C.rows.right[0], C.rows.right[1]);
  });
  const roads = {
    avenue: F.box(-10, C.L, -C.avenueW / 2, C.avenueW / 2),
    'street-1': F.box(348 - C.streetW / 2, 348 + C.streetW / 2, -C.lane, C.lane),
    'street-2': F.box(652 - C.streetW / 2, 652 + C.streetW / 2, -C.lane, C.lane),
    'lane-left': F.box(C.cols[0][0], C.cols[2][1], -C.lane - C.laneW / 2, -C.lane + C.laneW / 2),
    'lane-right': F.box(C.cols[0][0], C.cols[2][1], C.lane - C.laneW / 2, C.lane + C.laneW / 2),
  };
  const plaza = F.box(C.plaza[0][0], C.plaza[0][1], C.plaza[1][0], C.plaza[1][1]);
  return { F, districts, roads, plaza, outline: F.box(-40, C.L, -C.lane - 10, C.lane + 10) };
}

/** Earthwork of a set of polygons (each graded to its own plane). */
export function earthwork(G, polys, { step = 6, maxFall = 0.05 } = {}) {
  let cut = 0, fill = 0, worst = 0;
  for (const poly of polys) {
    const gp = gradePlane(G, poly, { step, maxFall });
    if (!gp) continue;
    cut += gp.cut_m3; fill += gp.fill_m3; worst = Math.max(worst, gp.worst_m);
  }
  return { cut, fill, total: cut + fill, worst };
}

/** Roads graded in pieces along their length, each piece to its own plane. */
export function roadPieces(F, u0, u1, v0, v1, piece = 80) {
  const out = [];
  for (let u = u0; u < u1 - 1e-6; u += piece) out.push(F.box(u, Math.min(u1, u + piece), v0, v1));
  return out;
}

export function fitCore(G, M, { a0s, phis, names }) {
  let best = null;
  const tried = [];
  for (const phi of phis) for (const a0 of a0s) {
    const P = corePolys(a0, phi, names);
    const c = clearOf(M, P.outline, { step: 20 });
    if (!c.ok) { tried.push({ a0, phi, why: c.why }); continue; }
    const F = P.F;
    const polys = [...Object.values(P.districts), P.plaza, ...roadPieces(F, -10, CORE.L, -15, 15)];
    const ew = earthwork(G, polys, { step: 8 });
    const cand = { a0, phi, ...ew };
    tried.push(cand);
    if (!best || ew.total < best.total) best = cand;
  }
  return { best, tried };
}

/** A rectangle of given size near a point, at angle phi, minimising earthwork. */
export function fitRect(G, M, { centers, phis, hx, hz, avoid = [], maxFall = 0.05, step = 10, tol = 0, extra = () => 0 }) {
  let best = null;
  for (const phi of phis) for (const c of centers) {
    const poly = rect(c[0], c[1], hx, hz, phi);
    if (!clearOf(M, poly, { step: 25 }).ok) continue;
    if (avoid.some((a) => overlapsPoly(poly, a))) continue;
    const gp = gradePlane(G, poly, { step, maxFall, tol });
    const score = gp.cut_m3 + gp.fill_m3 + extra(c, phi, poly);
    if (!best || score < best.score) best = { c, phi, poly, score, gp };
  }
  return best;
}

/** Conservative polygon overlap: any vertex inside the other, or sampled edges inside. */
export function overlapsPoly(a, b) {
  const [ax0, az0, ax1, az1] = polyBox(a), [bx0, bz0, bx1, bz1] = polyBox(b);
  if (ax1 < bx0 || bx1 < ax0 || az1 < bz0 || bz1 < az0) return false;
  const edgePts = (p) => p.flatMap((q, i) => { const r = p[(i + 1) % p.length]; return Array.from({ length: 8 }, (_, k) => [q[0] + (r[0] - q[0]) * k / 8, q[1] + (r[1] - q[1]) * k / 8]); });
  return edgePts(a).some((q) => inPoly(q, b)) || edgePts(b).some((q) => inPoly(q, a));
}

/**
 * Road route by A* on a grid: cost is length times a slope penalty (and a
 * penalty on hard ground when `hard(x, z)` is given), the ice setback, butte
 * feet, big craters and whatever `wall(x, z)` names are walls. Returns a simplified polyline.
 */
export function route(G, M, pits, a, b, { cell = 20, box, slopeFree = 3, k = 0.08, maxGrade = 0.07, kGrade = 150, hard = null, kHard = 200, wall = null, pad = null, tol = 0.75 } = {}) {
  // (pad: search only within this far of the box round the two ends; a finer cell then costs no more)
  if (pad) box = [Math.max(box[0], Math.min(a[0], b[0]) - pad), Math.max(box[1], Math.min(a[1], b[1]) - pad), Math.min(box[2], Math.max(a[0], b[0]) + pad), Math.min(box[3], Math.max(a[1], b[1]) + pad)];
  const [x0, z0, x1, z1] = box;
  const nx = Math.ceil((x1 - x0) / cell) + 1, nz = Math.ceil((z1 - z0) / cell) + 1;
  const id = (i, j) => j * nx + i;
  const cost = new Float32Array(nx * nz), hgt = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const x = x0 + i * cell, z = z0 + j * cell;
    hgt[id(i, j)] = G.at(x, z);
    let c = 1;
    // (wall: ground that is taken, a field of solar rows or a quarry, which a road goes round)
    if (M.ice(x, z) > -ICE_SETBACK_M + 20 || M.foot(x, z) < 25 || pits.some((p) => p.r >= 12 && Math.hypot(p.x - x, p.z - z) < p.r * 1.25) || (wall && wall(x, z))) c = Infinity;
    else {
      let s = 0; for (const [dx, dz] of [[0, 0], [cell / 2, 0], [0, cell / 2], [-cell / 2, 0], [0, -cell / 2]]) s = Math.max(s, G.slope(x + dx, z + dz)); c += k * Math.max(0, s - slopeFree) ** 2;
      // ground no blade cuts (rock, ice-cemented): a road may cross it on fill, but a trench cannot
      if (hard && hard(x, z)) c += kHard;
    }
    cost[id(i, j)] = c;
  }
  const si = Math.round((a[0] - x0) / cell), sj = Math.round((a[1] - z0) / cell), ti = Math.round((b[0] - x0) / cell), tj = Math.round((b[1] - z0) / cell);
  cost[id(si, sj)] = Math.min(cost[id(si, sj)], 1); cost[id(ti, tj)] = Math.min(cost[id(ti, tj)], 1);
  const g = new Float64Array(nx * nz).fill(Infinity), from = new Int32Array(nx * nz).fill(-1);
  const heap = [];
  const push = (n, f) => { heap.push([f, n]); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  const h = (i, j) => Math.hypot(i - ti, j - tj) * cell;
  g[id(si, sj)] = 0; push(id(si, sj), h(si, sj));
  const steps = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 1], [1, 2], [-2, 1], [-1, 2], [2, -1], [1, -2], [-2, -1], [-1, -2]];
  while (heap.length) {
    const [, n] = pop();
    const i = n % nx, j = (n - i) / nx;
    if (i === ti && j === tj) break;
    for (const [di, dj] of steps) {
      const a2 = i + di, b2 = j + dj;
      if (a2 < 0 || b2 < 0 || a2 >= nx || b2 >= nz) continue;
      const m = id(a2, b2), c = (cost[m] + cost[n]) / 2;
      if (!Number.isFinite(c)) continue;
      // grade along the step: a road steeper than maxGrade has to be cut or filled
      const len = Math.hypot(di, dj) * cell;
      const grade = Math.abs(hgt[m] - hgt[n]) / len;
      const ng = g[n] + (c + kGrade * Math.max(0, grade - maxGrade)) * len;
      if (ng < g[m]) { g[m] = ng; from[m] = n; push(m, ng + h(a2, b2)); }
    }
  }
  if (!Number.isFinite(g[id(ti, tj)])) return null;
  const path = [];
  for (let n = id(ti, tj); n >= 0; n = from[n]) { const i = n % nx, j = (n - i) / nx; path.push([x0 + i * cell, z0 + j * cell]); }
  path.reverse();
  path[0] = a; path[path.length - 1] = b;
  return simplify(smoothLine(path, tol < 0.75 ? 4 : 0), cell * tol);
}
/**
 * The cheapest road (as route() costs it) from a to whichever of `targets` it reaches first: { path, index }.
 * One search outward from a; for choosing where a road should arrive at an area as much as how.
 */
export function routeAny(G, M, pits, a, targets, opts = {}) {
  const { cell = 20, slopeFree = 3, k = 0.08, maxGrade = 0.07, kGrade = 150, hard = null, kHard = 200, wall = null, pad = 600, tol = 0.75 } = opts;
  let box = opts.box;
  const xs = [a[0], ...targets.map((t) => t[0])], zs = [a[1], ...targets.map((t) => t[1])];
  box = [Math.max(box[0], Math.min(...xs) - pad), Math.max(box[1], Math.min(...zs) - pad), Math.min(box[2], Math.max(...xs) + pad), Math.min(box[3], Math.max(...zs) + pad)];
  const [x0, z0, x1, z1] = box;
  const nx = Math.ceil((x1 - x0) / cell) + 1, nz = Math.ceil((z1 - z0) / cell) + 1;
  const id = (i, j) => j * nx + i;
  const cost = new Float32Array(nx * nz), hgt = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const x = x0 + i * cell, z = z0 + j * cell;
    hgt[id(i, j)] = G.at(x, z);
    let c = 1;
    if (M.ice(x, z) > -ICE_SETBACK_M + 20 || M.foot(x, z) < 25 || pits.some((p) => p.r >= 12 && Math.hypot(p.x - x, p.z - z) < p.r * 1.25) || (wall && wall(x, z))) c = Infinity;
    else {
      let s = 0; for (const [dx, dz] of [[0, 0], [cell / 2, 0], [0, cell / 2], [-cell / 2, 0], [0, -cell / 2]]) s = Math.max(s, G.slope(x + dx, z + dz)); c += k * Math.max(0, s - slopeFree) ** 2;
      if (hard && hard(x, z)) c += kHard;
    }
    cost[id(i, j)] = c;
  }
  const si = Math.round((a[0] - x0) / cell), sj = Math.round((a[1] - z0) / cell);
  cost[id(si, sj)] = Math.min(cost[id(si, sj)], 1);
  const goal = new Map();
  targets.forEach((t, n) => { const i = Math.round((t[0] - x0) / cell), j = Math.round((t[1] - z0) / cell); if (i >= 0 && j >= 0 && i < nx && j < nz && Number.isFinite(cost[id(i, j)]) && !goal.has(id(i, j))) goal.set(id(i, j), n); });
  const g = new Float64Array(nx * nz).fill(Infinity), from = new Int32Array(nx * nz).fill(-1);
  const heap = [];
  const push = (n, f) => { heap.push([f, n]); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  g[id(si, sj)] = 0; push(id(si, sj), 0);
  const steps = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 1], [1, 2], [-2, 1], [-1, 2], [2, -1], [1, -2], [-2, -1], [-1, -2]];
  let hit = -1;
  while (heap.length) {
    const [f, n] = pop();
    if (f > g[n]) continue;
    if (goal.has(n)) { hit = n; break; }
    const i = n % nx, j = (n - i) / nx;
    for (const [di, dj] of steps) {
      const a2 = i + di, b2 = j + dj;
      if (a2 < 0 || b2 < 0 || a2 >= nx || b2 >= nz) continue;
      const m = id(a2, b2), c = (cost[m] + cost[n]) / 2;
      if (!Number.isFinite(c)) continue;
      const len = Math.hypot(di, dj) * cell, grade = Math.abs(hgt[m] - hgt[n]) / len;
      const ng = g[n] + (c + kGrade * Math.max(0, grade - maxGrade)) * len;
      if (ng < g[m]) { g[m] = ng; from[m] = n; push(m, ng); }
    }
  }
  if (hit < 0) return null;
  const path = [];
  for (let n = hit; n >= 0; n = from[n]) { const i = n % nx, j = (n - i) / nx; path.push([x0 + i * cell, z0 + j * cell]); }
  path.reverse();
  const index = goal.get(hit);
  path[0] = a; path[path.length - 1] = targets[index];
  return { path: simplify(smoothLine(path, tol < 0.75 ? 4 : 0), cell * tol), index, cost: g[hit] };
}
/**
 * A searched line made fit to drive: corners that turn back on themselves (more than `maxTurn` degrees)
 * or legs shorter than `minLeg` are taken out where the shortcut keeps clear of `blocked(x, z)`.
 */
export function tidy(pts, blocked = () => false, { maxTurn = 75, minLeg = 25, G = null, steep = 0.08 } = {}) {
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  // (and, given the ground, no stretch of the shortcut steeper than `steep` over 20 m, or than the way it replaces)
  const steepest = (line) => {
    let worst = 0;
    for (let k = 1; k < line.length; k++) {
      const a = line[k - 1], b = line[k], m = Math.max(1, Math.round(dist(a, b) / 20));
      let prev = G.at(a[0], a[1]);
      for (let i = 1; i <= m; i++) { const h = G.at(a[0] + (b[0] - a[0]) * i / m, a[1] + (b[1] - a[1]) * i / m); worst = Math.max(worst, Math.abs(h - prev) / (dist(a, b) / m || 1)); prev = h; }
    }
    return worst;
  };
  const clearLine = (a, b, was) => {
    const n = Math.ceil(dist(a, b) / 4);
    for (let i = 1; i < n; i++) if (blocked(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n)) return false;
    return !G || steepest([a, b]) <= Math.max(steep, steepest(was) + 0.01);
  };
  const out = pts.slice();
  for (let changed = true, guard = 0; changed && guard < 200; guard++) {
    changed = false;
    for (let i = 1; i < out.length - 1; i++) {
      const a = out[i - 1], b = out[i], c = out[i + 1];
      const u = [b[0] - a[0], b[1] - a[1]], v = [c[0] - b[0], c[1] - b[1]], lu = Math.hypot(...u), lv = Math.hypot(...v);
      const turn = lu && lv ? Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)))) * 180 / Math.PI : 180;
      if ((turn > maxTurn || lu < minLeg || lv < minLeg) && clearLine(a, c, [a, b, c])) { out.splice(i, 1); changed = true; break; }
    }
  }
  return out;
}
/**
 * A line relaxed until no bend is tighter than radius R: resampled every `step` m, then each point moved a
 * little toward the middle of its neighbours, again and again, its two ends (and the points `keep` names,
 * by position) held. Then thinned to the points that keep it within 0.3 m.
 */
export function relax(pts, R = 30, { step = 5, keep = [] } = {}) {
  const L = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const p = [pts[0].slice()];
  const held = new Set([0]);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.max(1, Math.round(L(a, b) / step));
    for (let k = 1; k <= n; k++) p.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
    if (keep.some((q) => L(q, b) < 0.01)) held.add(p.length - 1);
  }
  held.add(p.length - 1);
  const radius = (i) => { const a = p[i - 1], b = p[i], c = p[i + 1], A = L(a, b), B = L(b, c), C = L(a, c), ar = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2; return ar > 1e-9 ? A * B * C / (4 * ar) : Infinity; };
  for (let it = 0; it < 400; it++) {
    let tight = 0;
    for (let i = 1; i < p.length - 1; i++) {
      if (held.has(i) || radius(i) >= R) continue;
      tight++;
      // the point and its neighbours both ways, so the bend spreads rather than moves
      for (let j = Math.max(1, i - 2); j <= Math.min(p.length - 2, i + 2); j++) {
        if (held.has(j)) continue;
        const m = [(p[j - 1][0] + p[j + 1][0]) / 2, (p[j - 1][1] + p[j + 1][1]) / 2];
        p[j][0] += (m[0] - p[j][0]) * 0.5; p[j][1] += (m[1] - p[j][1]) * 0.5;
      }
    }
    if (!tight) break;
  }
  const out = simplify(p, 0.3).map((q) => [Math.round(q[0] * 100) / 100, Math.round(q[1] * 100) / 100]);
  return out;
}
/** A lattice path's staircase cut off: Chaikin's corner cutting, `rounds` times, the two ends kept. */
function smoothLine(pts, rounds) {
  let p = pts;
  for (let r = 0; r < rounds && p.length > 2; r++) {
    const q = [p[0]];
    for (let i = 0; i + 1 < p.length; i++) {
      const a = p[i], b = p[i + 1];
      if (i > 0) q.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
      if (i + 2 < p.length) q.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
    }
    q.push(p[p.length - 1]);
    p = q;
  }
  return p;
}
/**
 * Corners rounded: each turn of a polyline replaced by an arc of radius R (less where its legs are too
 * short to hold one), as points every `step` metres. A road's inner edge then never doubles back on itself.
 */
export function fillet(pts, R = 30, step = 5) {
  if (pts.length < 3) return pts;
  const L = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const out = [pts[0]];
  const cut = pts.map(() => 0);
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const u = [(b[0] - a[0]) / L(a, b), (b[1] - a[1]) / L(a, b)], v = [(c[0] - b[0]) / L(b, c), (c[1] - b[1]) / L(b, c)];
    const th = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
    cut[i] = th < 0.02 ? 0 : Math.min(R * Math.tan(th / 2), 0.45 * L(a, b), 0.45 * L(b, c));
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1], t = cut[i];
    if (!t) { out.push(b); continue; }
    const la = L(a, b), lc = L(b, c);
    const p0 = [b[0] + (a[0] - b[0]) * t / la, b[1] + (a[1] - b[1]) * t / la], p1 = [b[0] + (c[0] - b[0]) * t / lc, b[1] + (c[1] - b[1]) * t / lc];
    // a quadratic curve from p0 to p1 with b as its control point: tangent to both legs
    const n = Math.max(2, Math.ceil(2 * t / step));
    for (let k = 0; k <= n; k++) { const f = k / n, g = 1 - f; out.push([Math.round((g * g * p0[0] + 2 * g * f * b[0] + f * f * p1[0]) * 100) / 100, Math.round((g * g * p0[1] + 2 * g * f * b[1] + f * f * p1[1]) * 100) / 100]); }
  }
  out.push(pts[pts.length - 1]);
  return out;
}
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  let worst = 0, at = 0;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = segD(pts[i], a, b);
    if (d > worst) { worst = d; at = i; }
  }
  if (worst <= tol) return [a, b];
  return [...simplify(pts.slice(0, at + 1), tol).slice(0, -1), ...simplify(pts.slice(at), tol)];
}
function segD([px, pz], [ax, az], [bx, bz]) {
  const dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / L)) : 0;
  return Math.hypot(px - ax - t * dx, pz - az - t * dz);
}
