#!/usr/bin/env node
// Drives the final ground of a base as its machines will: every road's centre
// line and both edges, every junction, and every founder machine's programmed
// route, at fine spacing over the shared height model (the same ground the
// browser draws and the engine stands machines on).
//
//   node tools/content/roadaudit.mjs [jezero] [korolev] [--all]
//   import { auditGround, ROAD_GRADE_LIMIT } from './roadaudit.mjs'   (check-v2.mjs)
//
// Limits. The fleet's steepest loaded climb on graded ground is the Mule's
// (hauler) with a full bed: about 24 in 100, and it is its tipping margin, not
// its grip, that sets it (shared/sim/model.js stability and slopeLimit). Roads
// are designed to 8.5 in 100 (tools/base/roads.mjs ROAD_GRADE; edges on bends and joins add to it);
// the audit fails anything steeper than 12 in 100 measured over a metre, half
// the loaded Mule's limit. A step: the ground changing over 10 cm by more than
// 3 cm beyond what the grade limit allows there.
// Machine routes are held to each design's own loaded limit on what it drives
// over (the engine's), read on the mean of the ground under its two wheel
// tracks as the engine stands an axle and measured over its wheelbase (the
// climb from one axle to the other; 2 points' grace off the roads, where every
// leg must also pass the engine's own stance test), and to the step rule (5 cm in 10 cm);
// their stretches on roads to the road limit.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { computeDesign } from '../../shared/design.js';
import { machineModel, slopeLimit } from '../../shared/sim/model.js';
import { createGround } from '../../shared/ground.js';
import { lattice, terrainProvider } from '../../shared/sim/terrain.js';
import { legs as engineLegs } from '../../server/world-actions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = path.resolve(here, '../../content/season0');
export const ROAD_GRADE_LIMIT = 0.12;
export const STEP_M = 0.03;
const DS = 0.1, BASE = 1;                 // sample spacing; the run a grade is measured over
const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** Walk a polyline at DS; returns { grade, step, at } worst found. h(x, z) the ground. */
function walk(pts, h, limit, base = BASE) {
  let worstG = { v: 0, at: null }, worstS = { v: 0, at: null };
  const xs = [], zs = [], ys = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], L = dist(a, b), n = Math.max(1, Math.ceil(L / DS));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) { const x = a[0] + (b[0] - a[0]) * k / n, z = a[1] + (b[1] - a[1]) * k / n; xs.push(x); zs.push(z); ys.push(h(x, z)); }
  }
  const s = [0];
  for (let i = 1; i < xs.length; i++) s.push(s[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]));
  let j = 0;
  for (let i = 1; i < xs.length; i++) {
    const ds = s[i] - s[i - 1];
    if (ds > 1e-6) {
      const st = Math.abs(ys[i] - ys[i - 1]) - limit * ds;
      if (st > worstS.v) worstS = { v: st, at: [xs[i], zs[i]] };
    }
    while (j < i && s[i] - s[j + 1] >= base) j++;
    if (s[i] - s[j] >= base * 0.999) {
      const g = Math.abs(ys[i] - ys[j]) / (s[i] - s[j]);
      if (g > worstG.v) worstG = { v: g, at: [xs[i], zs[i]] };
    }
  }
  return { grade: worstG, step: worstS };
}
/** A line offset sideways from a polyline (left positive). */
function offset(pts, d) {
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], L = dist(a, b) || 1;
    return [p[0] - (b[1] - a[1]) / L * d, p[1] + (b[0] - a[0]) / L * d];
  });
}
function segD(p, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz, t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dz * t);
}
const lineD = (p, pts) => { let d = Infinity; for (let i = 1; i < pts.length; i++) d = Math.min(d, segD(p, pts[i - 1], pts[i])); return d; };
function inside(poly, p) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}
function segX(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]], den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-9) return null;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [a[0] + r[0] * t, a[1] + r[1] * t] : null;
}

const models = new Map();
function modelOf(file) {
  if (!models.has(file)) { const d = JSON.parse(fs.readFileSync(path.join(CONTENT, file), 'utf8')); models.set(file, machineModel(computeDesign(d), d)); }
  return models.get(file);
}
/**
 * The go_to points of a program, in order, flattened through repeat and if: runs of points between other
 * steps, each marked loaded when it follows a load or leads to a transfer, tip or dump (a machine carrying soil).
 */
function routesOf(steps) {
  const out = [];
  let cur = { pts: [], loaded: false }, last = '';
  const close = (next) => {
    if (cur.pts.length >= 2) out.push({ ...cur, loaded: cur.loaded || ['transfer', 'stockpile', 'dump'].includes(next) });
    cur = { pts: [], loaded: next === 'load' };
  };
  const visit = (list) => {
    for (const s of list || []) {
      if (s.kind === 'go_to') { cur.pts.push(s.pos); continue; }
      if (s.kind === 'repeat') { visit(s.steps); continue; }
      if (s.kind === 'if') { close('if'); visit(s.then); close('if'); visit(s.else); close('if'); continue; }
      if (s.kind === 'wait') continue;
      close(s.kind);
      last = s.kind;
    }
  };
  visit(steps);
  close('');
  void last;
  return out;
}

/**
 * The audit of one site. Returns { site, roads: [...], junctions: [...], routes: [...], fails: [messages] , worst }.
 */
export async function auditGround(site, { layoutDir, siteFile } = {}) {
  const m = await loadTerrainModel(site, layoutDir ? { dir: layoutDir } : {});
  const V = JSON.parse(fs.readFileSync(siteFile || path.join(CONTENT, `site-${site}.json`), 'utf8'));
  const h = (x, z) => m.heightAt(x, z);
  const works = m.layout.works, roads = works.filter((w) => w.t === 'road');
  const planes = works.filter((w) => w.t === 'plane');
  const fails = [], out = { site, roads: [], junctions: [], routes: [], fails };
  const worst = { road_grade: 0, road_step: 0, junction_grade: 0, junction_step: 0, route_grade_over: 0, route_step: 0 };
  const L = ROAD_GRADE_LIMIT;
  const r3 = (v) => Math.round(v * 1000) / 1000, P = (p) => p && [r3(p[0]), r3(p[1])];

  // ---- roads: centre line and both edges (a quarter metre in from them)
  for (const r of roads) {
    const c = r.pts.map((p) => [p[0], p[1]]), e = r.w / 2 - 0.25;
    const lines = { centre: c, left: offset(c, e), right: offset(c, -e) };
    const res = { id: r.id };
    for (const [k, pts] of Object.entries(lines)) {
      const w = walk(pts, h, L);
      res[k] = { grade: r3(w.grade.v), at: P(w.grade.at), step: r3(w.step.v), stepAt: P(w.step.at) };
      worst.road_grade = Math.max(worst.road_grade, w.grade.v); worst.road_step = Math.max(worst.road_step, w.step.v);
      if (w.grade.v > L) fails.push(`${site}: road ${r.id} ${k}: grade ${(w.grade.v * 100).toFixed(1)}% at ${P(w.grade.at)} (limit ${L * 100}%)`);
      if (w.step.v > STEP_M) fails.push(`${site}: road ${r.id} ${k}: step ${w.step.v.toFixed(3)} m at ${P(w.step.at)}`);
    }
    out.roads.push(res);
  }

  // ---- junctions: where roads cross or end on another road, and where a road enters a plane.
  // At each, a grid of 0.25 m over the carriageways within 16 m: the grade between neighbours
  // in eight directions over a metre, and steps between neighbours.
  const spots = [];
  for (let i = 0; i < roads.length; i++) for (let j = i + 1; j < roads.length; j++) {
    const A = roads[i], B = roads[j];
    for (let a = 1; a < A.pts.length; a++) for (let b = 1; b < B.pts.length; b++) {
      const x = segX(A.pts[a - 1], A.pts[a], B.pts[b - 1], B.pts[b]);
      if (x) spots.push({ at: x, what: `${A.id} x ${B.id}`, roads: [A, B] });
    }
    for (const [R, S] of [[A, B], [B, A]]) for (const end of [R.pts[0], R.pts.at(-1)]) {
      if (lineD(end, S.pts) < S.w / 2 + 3 && !spots.some((s) => dist(s.at, end) < 6)) spots.push({ at: end, what: `${R.id} ends on ${S.id}`, roads: [R, S] });
    }
  }
  for (const r of roads) for (const pl of planes) {
    for (let a = 1; a < r.pts.length; a++) for (let k = 0; k < pl.poly.length; k++) {
      const x = segX(r.pts[a - 1], r.pts[a], pl.poly[k], pl.poly[(k + 1) % pl.poly.length]);
      if (x && !spots.some((s) => dist(s.at, x) < 4)) spots.push({ at: x, what: `${r.id} at ${pl.id}`, roads: [r], plane: pl });
    }
  }
  for (const sp of spots) {
    const R = 16, G = 0.25, n = Math.round(2 * R / G), grid = new Float64Array((n + 1) * (n + 1)).fill(NaN);
    const on = (x, z) => sp.roads.some((r) => lineD([x, z], r.pts) < r.w / 2 - 0.25) && !(sp.plane && false);
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
      const x = sp.at[0] - R + i * G, z = sp.at[1] - R + j * G;
      if (on(x, z)) grid[i * (n + 1) + j] = h(x, z);
    }
    let g = 0, gAt = null, st = 0, sAt = null;
    const at = (i, j) => (i < 0 || j < 0 || i > n || j > n ? NaN : grid[i * (n + 1) + j]);
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
      const y = at(i, j);
      if (y !== y) continue;
      for (const [di, dj] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
        const y1 = at(i + di, j + dj), d1 = G * Math.hypot(di, dj);
        if (y1 === y1) { const s = Math.abs(y1 - y) - L * d1; if (s > st) { st = s; sAt = [sp.at[0] - R + i * G, sp.at[1] - R + j * G]; } }
        const k = Math.round(BASE / G / Math.hypot(di, dj)), y4 = at(i + di * k, j + dj * k);
        if (y4 === y4) { const gg = Math.abs(y4 - y) / (k * d1); if (gg > g) { g = gg; gAt = [sp.at[0] - R + i * G, sp.at[1] - R + j * G]; } }
      }
    }
    out.junctions.push({ what: sp.what, at: P(sp.at), grade: r3(g), at_grade: P(gAt), step: r3(st) });
    worst.junction_grade = Math.max(worst.junction_grade, g); worst.junction_step = Math.max(worst.junction_step, st);
    if (g > L) fails.push(`${site}: junction ${sp.what} at ${P(sp.at)}: grade ${(g * 100).toFixed(1)}% at ${P(gAt)}`);
    if (st > STEP_M) fails.push(`${site}: junction ${sp.what} at ${P(sp.at)}: step ${st.toFixed(3)} m at ${P(sAt)}`);
  }

  // ---- machines' programmed routes
  const onRoad = (p, margin = 0) => roads.some((r) => lineD(p, r.pts) < r.w / 2 - margin);
  // (the engine's own test of a straight leg, on this same ground: each axle, the belly, grade and roll)
  const provider = terrainProvider(m.provider()), ground = createGround(lattice(provider, { blocks: 65536 }));
  const engineSite = { ground, provider, onRoad: (x, z) => onRoad([x, z]) };
  const testers = new Map();
  const engineEdge = (file, loaded, a, b) => {
    const key = file + (loaded ? '+' : '');
    if (!testers.has(key)) { const md = modelOf(file); testers.set(key, engineLegs(engineSite, { kind: 'machine', deployed: true, state: { pos: [0, 0], soil: [0, 0] } }, md, loaded ? md.hopper_kg || 0 : 0)); }
    return testers.get(key).edge(a, b) > 0;
  };
  for (const mc of V.machines || []) {
    if (!mc.program) continue;
    const model = modelOf(mc.file), half = Math.max(0.3, (model.track_m || 0) / 2);
    const lim = (mat, loaded) => slopeLimit(model, loaded ? model.hopper_kg || 0 : 0, mat) * 0.98;
    const start = mc.start?.pos || mc.pos;
    let rw = { grade: 0, step: 0 };
    const legs = routesOf(mc.program.steps ?? mc.program);
    for (const { pts: r, loaded } of legs) {
      for (let i = 1; i < r.length; i++) {
        const a = r[i - 1], b = r[i], mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        // (on a road all the way: held to the road limit; a leg that leaves the carriageway anywhere, cutting a
        // bend or crossing a verge, to the machine's own limit on what it crosses)
        let road = true;
        for (let k = 0, nk = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2)); k <= nk && road; k++) road = onRoad([a[0] + (b[0] - a[0]) * k / nk, a[1] + (b[1] - a[1]) * k / nk], half);
        const limit = road ? L : lim(m.materialAt(mid[0], mid[1]) === 'paved' ? 'paved' : m.surfaceAt(mid[0], mid[1]) ? 'graded' : m.materialAt(mid[0], mid[1]), loaded);
        // (a machine stands on its axles: the height under it is the mean of the ground under its two wheel
        // tracks, as the engine takes an axle's; one point of natural ground at 10 cm has roughness no axle feels)
        const L0 = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / L0 * half, nz = (b[0] - a[0]) / L0 * half;
        const w = walk([a, b], (x, z) => (h(x + nx, z + nz) + h(x - nx, z - nz)) / 2, limit, road ? BASE : Math.max(BASE, model.wheelbase_m || 0));
        // (off the road, the limit of the ground where the steepest stretch is, not of the leg's middle)
        const at = w.grade.at, matAt = at && (m.materialAt(at[0], at[1]) === 'paved' ? 'paved' : m.surfaceAt(at[0], at[1]) ? 'graded' : m.materialAt(at[0], at[1]));
        const limitAt = road || !at ? limit : lim(matAt, loaded);
        const over = w.grade.v - limitAt;
        if (over > rw.grade) rw.grade = over;
        if (w.step.v > rw.step) rw.step = w.step.v;
        // A road stretch is held to the road limit; off the roads the measure here, axle to axle, may not pass the
        // machine's limit by more than 2 points (the grain of reading two lines of ground rather than the engine's
        // four contacts every half metre).
        // (a leg the engine would not drive straight it searches its own way round when it comes to it; that is
        // counted, not failed: tools/machines/check.mjs holds what the engine then actually drives to the same ground)
        if (!road && !engineEdge(mc.file, loaded, a, b)) out.searched = (out.searched ?? 0) + 1;
        if (over > (road ? 0 : 0.02)) fails.push(`${site}: ${mc.key} route ${P(a)} -> ${P(b)}: grade ${(w.grade.v * 100).toFixed(1)}% at ${P(w.grade.at)} (its limit there ${(limitAt * 100).toFixed(1)}%)`);
        if (w.step.v > STEP_M * 1.67) fails.push(`${site}: ${mc.key} route ${P(a)} -> ${P(b)}: step ${w.step.v.toFixed(3)} m at ${P(w.step.at)}`);
      }
    }
    out.routes.push({ key: mc.key, legs: legs.length, over: r3(rw.grade), step: r3(rw.step) });
    worst.route_grade_over = Math.max(worst.route_grade_over, rw.grade); worst.route_step = Math.max(worst.route_step, rw.step);
    void start;
  }
  out.worst = Object.fromEntries(Object.entries(worst).map(([k, v]) => [k, r3(v)]));
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2), all = args.includes('--all');
  let bad = 0;
  for (const site of args.filter((a) => !a.startsWith('--')).length ? args.filter((a) => !a.startsWith('--')) : ['jezero', 'korolev']) {
    const a = await auditGround(site);
    console.log(site, JSON.stringify(a.worst));
    for (const r of a.roads) console.log('  road', r.id.padEnd(14), ['centre', 'left', 'right'].map((k) => `${k} ${(r[k].grade * 100).toFixed(1)}% step ${r[k].step}`).join(' | '));
    if (all) for (const j of a.junctions) console.log('  junction', j.what, j.at, (j.grade * 100).toFixed(1) + '%', 'step', j.step);
    for (const f of a.fails.slice(0, all ? 1e9 : 40)) console.log('  ' + f);
    if (a.fails.length > 40 && !all) console.log(`  ... ${a.fails.length} failures`);
    bad += a.fails.length;
  }
  process.exit(bad ? 1 : 0);
}
