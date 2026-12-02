// Season 0 v2: the roads' vertical design, as one network.
//
// Every road is profiled after everything it meets has its height, in the
// order the ground model applies them (shared/terrain/works.js workRank): the
// avenue first, then wider roads before narrower. Along each road, every 2 m:
//   - where its centre lies on a road profiled before it (one that runs
//     through it at a crossing), or inside a graded plane (floor, plaza, apron,
//     platform, slab), its height is pinned to that work's;
//   - near a plane (within its half width and 5 m more: a district floor that
//     lines a street, the floors beside the avenue) it is drawn toward the
//     planes' height there;
//   - elsewhere toward the ground, averaged over 60 m.
// Then the design grade is enforced: no more than ROAD_GRADE between any two
// points, and no more than JOIN_GRADE within JOIN_RUN of a pin, so that the
// ground model's join (7.5 in 100 over 8 m, works.js) never has to bend the road.
// Grade breaks are rounded by vertical curves (a moving mean over 24 m, kept
// inside the same limits). What it costs in cut and fill is reported, and
// stretches cut or filled more than DEEP_M are named.
//
// Grade: the fleet's steepest loaded climb on graded ground is the Mule's
// with a full bed, about 24 in 100 (shared/sim/model.js slopeLimit: its
// tipping margin). Roads are designed to 8.5 in 100 (the inner edge of a bend and a join add to it); tools/content/roadaudit.mjs
// fails anything over 12 in 100 on the final ground.
import { workRank } from '../../shared/terrain/works.js';

export const ROAD_GRADE = 0.085;
export const JOIN_GRADE = 0.055;
export const JOIN_RUN = 10;
export const DEEP_M = 6;
const STEP = 2, NEAR = 5, CURVE = 6;   // samples, metres; planes this far beyond the edge pull; vertical curve half window in samples

const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const r2 = (v) => Math.round(v * 100) / 100;
function segProj(p, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz, t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2)) : 0;
  return { d: Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dz * t), t, x: a[0] + dx * t, z: a[1] + dz * t };
}
export function inPoly(p, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}
/** Distance to a polygon (0 inside) and the nearest point of it. */
function polyNear(p, poly) {
  if (inPoly(p, poly)) return { d: 0, x: p[0], z: p[1] };
  let best = null;
  for (let i = 0; i < poly.length; i++) { const q = segProj(p, poly[i], poly[(i + 1) % poly.length]); if (!best || q.d < best.d) best = q; }
  return best;
}
export const planeAt = (gr, x, z) => gr.plane.h0 + gr.plane.grad[0] * (x - gr.plane.origin[0]) + gr.plane.grad[1] * (z - gr.plane.origin[1]);
/** Samples every STEP metres along a polyline: { x, z, s }. */
export function samples(pts, step = STEP) {
  const S = [];
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], L = dist(a, b), n = Math.max(1, Math.ceil(L / step));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) S.push({ x: a[0] + (b[0] - a[0]) * k / n, z: a[1] + (b[1] - a[1]) * k / n, s: len + L * k / n });
    len += L;
  }
  return S;
}
/** A profiled road's height at the point of its centre line nearest p. */
function roadHeight(R, p) {
  let best = null;
  for (let i = 1; i < R.S.length; i++) {
    const q = segProj(p, [R.S[i - 1].x, R.S[i - 1].z], [R.S[i].x, R.S[i].z]);
    if (!best || q.d < best.d) best = { d: q.d, y: R.t[i - 1] + (R.t[i] - R.t[i - 1]) * q.t };
  }
  return best;
}
/** Douglas-Peucker on (s, y): the profile points that keep it within tol. */
function keepPoints(S, t, tol = 0.02) {
  const keep = new Uint8Array(S.length);
  keep[0] = keep[S.length - 1] = 1;
  const stack = [[0, S.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = 0, at = -1;
    for (let i = a + 1; i < b; i++) {
      const y = t[a] + (t[b] - t[a]) * (S[i].s - S[a].s) / (S[b].s - S[a].s), e = Math.abs(t[i] - y);
      if (e > worst) { worst = e; at = i; }
    }
    if (worst > tol) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return keep;
}

/**
 * Profiles every road in `links` (type 'road', with points and width_m) over the natural ground G
 * (G.at(x, z)) and the graded planes in `graded` (with polygon and plane). Writes each road's
 * profile, cut_m3, fill_m3, deep (stretches over DEEP_M) and max_grade. Returns notes.
 */
export function profileNetwork(G, links, graded, { grade = ROAD_GRADE, hard = null } = {}) {
  const notes = [];
  const roads = links.map((l, i) => ({ l, i })).filter((o) => o.l.type === 'road');
  const rankOf = (l) => workRank({ t: 'road', kind: l.id === 'avenue' ? 'avenue' : 'road', w: l.width_m });
  // The winners first: highest rank, and of equal rank the one later in the file.
  roads.sort((a, b) => rankOf(b.l) - rankOf(a.l) || b.i - a.i);
  const planes = graded.filter((g) => g.plane && g.polygon?.length >= 3 && g.kind !== 'reactor_pit');
  const done = [];
  const cone = (ds) => JOIN_GRADE * Math.min(ds, JOIN_RUN) + grade * Math.max(0, ds - JOIN_RUN);
  for (const { l } of roads) {
    const S = samples(l.points), n = S.length, hw = l.width_m / 2;
    // Curve compensation: on a bend of radius R the inner edge is shorter than the centre line by (R - hw) / R, and
    // steeper by as much; the centre line's grade is cut to keep the inner edge at the design grade.
    const gAt = new Float64Array(n).fill(grade);
    for (let i = 3; i < n - 3; i++) {
      const a = S[i - 3], b = S[i], c = S[i + 3], A = Math.hypot(b.x - a.x, b.z - a.z), B = Math.hypot(c.x - b.x, c.z - b.z), C = Math.hypot(c.x - a.x, c.z - a.z);
      const area = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x)) / 2, R = area > 1e-9 ? A * B * C / (4 * area) : Infinity;
      if (R < Infinity) gAt[i] = grade * Math.max(0.5, Math.min(1, (R - hw) / R));
    }
    const ground = S.map((p) => G.at(p.x, p.z));
    const w = Math.round(30 / STEP);
    const smooth = ground.map((_, i) => { let a = 0, k = 0; for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w); j++) { a += ground[j]; k++; } return a / k; });
    const pin = new Float64Array(n).fill(NaN), target = smooth.slice(), why = new Array(n).fill('');
    // Bands: near a work that wins over this road the ground model holds the road within its join of it
    // (works.js: 8 in 100 for 8 m, then a bank), so the profile is kept inside that, with a margin.
    const bandLo = new Float64Array(n).fill(-Infinity), bandHi = new Float64Array(n).fill(Infinity);
    const band = (i, y, e) => {
      const r = e < 8 ? JOIN_GRADE * e : e < 12 ? JOIN_GRADE * 8 + 0.6 * (e - 8) : Infinity;
      if (y - r > bandLo[i]) bandLo[i] = y - r;
      if (y + r < bandHi[i]) bandHi[i] = y + r;
    };
    const myRank = rankOf(l);
    for (let i = 0; i < n; i++) {
      const p = [S[i].x, S[i].z];
      // on a road that runs through this one, or beside one
      for (const R of done) {
        const q = roadHeight(R, p);
        if (!q) continue;
        if (q.d < R.hw + 0.5) { if (pin[i] !== pin[i]) { pin[i] = q.y; why[i] = R.id; } }
        else band(i, q.y, Math.max(0, q.d - R.hw - hw));   // (from this road's near edge: that is where the ground model holds it)
      }
      // planes: inside one, its height (the latest-ranked one is what the ground will be there); near
      // one laid after roads (a platform, a slab), within its band; near a floor, drawn toward it
      let inside = null, sum = 0, wsum = 0;
      for (const gr of planes) {
        const q = polyNear(p, gr.polygon), later = workRank({ t: 'plane', kind: kindOf(gr) }) > myRank;
        if (q.d === 0) { if (!inside || (workRank({ t: 'plane', kind: kindOf(gr) }) >= workRank({ t: 'plane', kind: kindOf(inside) }))) inside = gr; }
        else if (later && q.d < hw + 12) band(i, planeAt(gr, q.x, q.z), Math.max(0, q.d - hw));
        else if (q.d < hw + NEAR) { const wt = 1 / (0.5 + q.d); sum += wt * planeAt(gr, q.x, q.z); wsum += wt; }
      }
      if (pin[i] === pin[i]) continue;
      if (inside) { pin[i] = planeAt(inside, p[0], p[1]); why[i] = inside.id; }
      else if (wsum > 0) target[i] = sum / wsum;
    }
    // over ground no blade cuts (ice-cemented) the road is carried on fill: never below the ground across it there
    if (hard) {
      const floor = new Float64Array(n).fill(-Infinity);
      for (let i = 0; i < n; i++) {
        const a = S[Math.max(0, i - 1)], b = S[Math.min(n - 1, i + 1)], L = Math.hypot(b.x - a.x, b.z - a.z) || 1, nx = -(b.z - a.z) / L, nz = (b.x - a.x) / L;
        for (const f of [-0.5, 0, 0.5]) {
          const x = S[i].x + nx * f * l.width_m, z = S[i].z + nz * f * l.width_m;
          if (hard(x, z)) floor[i] = Math.max(floor[i], G.at(x, z) + 0.05);
        }
      }
      // (the highest of it within 8 m either way: a floor that follows every hummock of the ground would give the
      // road a hummock every few metres)
      for (let i = 0; i < n; i++) {
        let y = -Infinity;
        for (let j = Math.max(0, i - 4); j <= Math.min(n - 1, i + 4); j++) if (floor[j] > y) y = floor[j];
        if (y > bandLo[i]) bandLo[i] = y;
      }
    }
    // a pin is held inside the bands too (what wins over the road there decides)
    for (let i = 0; i < n; i++) {
      if (bandLo[i] > bandHi[i]) { const m = (bandLo[i] + bandHi[i]) / 2; bandLo[i] = bandHi[i] = m; }
      if (pin[i] === pin[i]) pin[i] = Math.min(bandHi[i], Math.max(bandLo[i], pin[i]));
    }
    // the bounds every free sample keeps: within the cone of the nearest pin on each side
    const lo = new Float64Array(n).fill(-Infinity), hi = new Float64Array(n).fill(Infinity);
    let last = -1;
    for (let i = 0; i < n; i++) {
      if (pin[i] === pin[i]) { lo[i] = hi[i] = pin[i]; last = i; continue; }
      if (last >= 0) { const c = cone(S[i].s - S[last].s); lo[i] = Math.max(lo[i], pin[last] - c); hi[i] = Math.min(hi[i], pin[last] + c); }
    }
    last = -1;
    for (let i = n - 1; i >= 0; i--) {
      if (pin[i] === pin[i]) { last = i; continue; }
      if (last >= 0) { const c = cone(S[last].s - S[i].s); lo[i] = Math.max(lo[i], pin[last] - c); hi[i] = Math.min(hi[i], pin[last] + c); }
    }
    for (let i = 0; i < n; i++) if (pin[i] !== pin[i]) { lo[i] = Math.max(lo[i], bandLo[i]); hi[i] = Math.min(hi[i], bandHi[i]); }
    // (the bounds made reachable at the design grade: a floor that rises abruptly, over a patch of ice-cemented
    // ground or beside a later work, is approached on the grade from either side, not met with a step)
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < n; i++) if (pin[i] !== pin[i]) { const d = Math.min(gAt[i], gAt[i - 1]) * (S[i].s - S[i - 1].s); lo[i] = Math.max(lo[i], lo[i - 1] - d); hi[i] = Math.min(hi[i], hi[i - 1] + d); }
      for (let i = n - 2; i >= 0; i--) if (pin[i] !== pin[i]) { const d = Math.min(gAt[i], gAt[i + 1]) * (S[i + 1].s - S[i].s); lo[i] = Math.max(lo[i], lo[i + 1] - d); hi[i] = Math.min(hi[i], hi[i + 1] + d); }
    }
    for (let i = 0; i < n; i++) if (lo[i] > hi[i]) { const m = (lo[i] + hi[i]) / 2; lo[i] = hi[i] = m; }
    const free = (i) => pin[i] !== pin[i];
    const t = target.map((v, i) => (free(i) ? Math.min(hi[i], Math.max(lo[i], v)) : pin[i]));
    const clampGrade = () => {
      for (let pass = 0; pass < 3; pass++) {
        for (let i = 1; i < n; i++) if (free(i)) { const d = Math.min(gAt[i], gAt[i - 1]) * (S[i].s - S[i - 1].s); t[i] = Math.min(hi[i], Math.max(lo[i], Math.min(t[i - 1] + d, Math.max(t[i - 1] - d, t[i])))); }
        for (let i = n - 2; i >= 0; i--) if (free(i)) { const d = Math.min(gAt[i], gAt[i + 1]) * (S[i + 1].s - S[i].s); t[i] = Math.min(hi[i], Math.max(lo[i], Math.min(t[i + 1] + d, Math.max(t[i + 1] - d, t[i])))); }
      }
    };
    clampGrade();
    // vertical curves: grade breaks rounded off over 2 CURVE samples either side
    for (let it = 0; it < 3; it++) {
      const m = t.slice();
      for (let i = 0; i < n; i++) {
        if (!free(i)) continue;
        let a = 0, k = 0;
        for (let j = Math.max(0, i - CURVE); j <= Math.min(n - 1, i + CURVE); j++) { a += t[j]; k++; }
        m[i] = Math.min(hi[i], Math.max(lo[i], a / k));
      }
      for (let i = 0; i < n; i++) t[i] = m[i];
      clampGrade();
    }
    // what is left steeper than the design grade (pins that cannot all be met)
    let maxG = 0, at = null;
    for (let i = 1; i < n; i++) { const g = Math.abs(t[i] - t[i - 1]) / (S[i].s - S[i - 1].s); if (g > maxG) { maxG = g; at = S[i]; } }
    if (maxG > grade + 1e-6) notes.push(`${l.id}: ${(maxG * 100).toFixed(1)} in 100 at ${r2(at.x)}, ${r2(at.z)}: the works it meets (${[...new Set(why.filter(Boolean))].join(', ')}) are too far apart in height for the design grade`);
    // cut and fill, three lines across, as before; and the deep stretches
    let cut = 0, fill = 0;
    const deep = [];
    for (let i = 0; i < n; i++) {
      const a = S[Math.max(0, i - 1)], b = S[Math.min(n - 1, i + 1)], L = Math.hypot(b.x - a.x, b.z - a.z) || 1, nx = -(b.z - a.z) / L, nz = (b.x - a.x) / L;
      let worst = 0;
      for (const f of [-0.5, 0, 0.5]) {
        const d = G.at(S[i].x + nx * f * l.width_m, S[i].z + nz * f * l.width_m) - t[i], e = Math.max(0, Math.abs(d) - 0.1);
        if (d > 0) cut += e * STEP * l.width_m / 3; else fill += e * STEP * l.width_m / 3;
        if (Math.abs(d) > Math.abs(worst)) worst = d;
      }
      if (free(i) && Math.abs(worst) > DEEP_M) {
        const lastD = deep.at(-1);
        if (lastD && S[i].s - lastD.to <= 2 * STEP) { lastD.to = r2(S[i].s); lastD.worst_m = Math.abs(worst) > Math.abs(lastD.worst_m) ? r2(worst) : lastD.worst_m; }
        else deep.push({ from: r2(S[i].s), to: r2(S[i].s), worst_m: r2(worst) });
      }
    }
    for (const d of deep) notes.push(`${l.id}: ${d.worst_m > 0 ? 'cut' : 'fill'} of ${Math.abs(d.worst_m)} m from ${d.from} to ${d.to} m along`);
    const keep = keepPoints(S, t);
    l.profile = S.map((p, i) => [r2(p.x), r2(p.z), r2(t[i])]).filter((_, i) => keep[i]);
    l.cut_m3 = Math.round(cut); l.fill_m3 = Math.round(fill); l.max_grade = r2(maxG * 100) / 100;
    l.design_grade = grade;
    if (deep.length) l.deep = deep;
    l.pinned_to = [...new Set(why.filter(Boolean))];
    done.push({ id: l.id, hw, S, t });
  }
  return notes;
}
function kindOf(gr) {
  return { district_floor: 'floor', plaza: 'plaza', apron: 'apron', platform: 'platform', sintered_floor: 'slab', pad: 'slab' }[gr.kind] ?? 'floor';
}
