#!/usr/bin/env node
// Season 0 base v2: the approved master plans fitted onto the ground as
// terrain.js draws it (without the pads of an earlier fit), with the real
// designs. The core is a compact town (town.mjs): each district sized to what
// stands in it, the plaza where the road from the landing zone comes in.
// Everything that is graded, trenched, dug or sintered is put on ground a
// blade can work (shared/terrain materials: dust, loose, regolith).
//   node tools/base/layout2.mjs [jezero|korolev]   -> <OUT_DIR>/layout-<site>.json
// works2.mjs then adds the works programme (what is built by the opening day)
// and writes content/season0/site-<site>.json.
//
// Site frame: origin at the site centre, +X east, +Z south, metres. rot_y is
// counter-clockwise seen from above; 0 points a design's +X east.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDesign } from '../../shared/design.js';
import { MATERIALS } from '../../shared/materials.js';
import { ground, rect, r2, gradePlane, inPoly, polyDist, polySamples, craters, sampleStep } from './ground.mjs';
import { masks, clearOf, coreFrame, fitRect, overlapsPoly, route, routeAny, tidy, relax, earthwork, ICE_SETBACK_M } from './fit.mjs';
import { installed, SPARES, OUT_DIR, EST } from './config.mjs';
import { plans, arrange, TOWN } from './town.mjs';
import { profileNetwork, ROAD_GRADE } from './roads.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = path.resolve(here, '../../content/season0');
export const OUT = OUT_DIR;

const D = {};   // design stats by key
const design = (k) => (D[k] ??= (() => { const d = JSON.parse(fs.readFileSync(path.join(CONTENT, k + '.json'), 'utf8')); const s = computeDesign(d); if (!s.ok) throw new Error(k); return { d, s }; })());

// ---------------------------------------------------------------- choices
export const RULES = {
  ship_pitch_m: 200,            // between landing spots (EST: dispersion plus debris)
  lz_from_core_m: 1500,         // approved: ships 1.5 km from the nearest building
  fleet_spots: 100,
  fleet_slope_deg: { jezero: 5, korolev: 7.5 },  // the player fleet's spots: pads are sintered level on them as they are needed
  ship_slope_deg: { jezero: 5, korolev: 5 },     // mean slope under a 44 m spot (EST: leg stroke; the apron is graded). Korolev was 7.5: a zone on a 6 degree slope left no spur road to its ships at the design grade
  reactor_keep_out_m: 200,      // reactor part at 40 kWe
  reactor_pitch_m: 60,
  // The pit: eight-sided, 9 m across the flats, 1.8 m deep, cut at 45 degrees. The shield ring stands
  // clear of it: its inner foot a ledge's width outside the pit's rim, its banks at the repose of
  // tipped soil (34 degrees) either side of a 1 m crest. (A ring whose foot lay in the cut, as first
  // drawn, lost its inner bank to the pit and stood 1.3 m, not 2.2 m.)
  reactor_pit: { across_m: 9, sides: 8, depth_m: 1.8, berm_h_m: 2.2, ledge_m: 0.5, crest_m: 1, repose_deg: 34 },
  berm: { height_m: 3, repose_deg: 35 },
  solar_aisle_m: 8,             // service aisle across the solar rows: a handler (5.5 m across) and 1.2 m each side
  array_pitch: { jezero: 5.0, korolev: 6.0 },   // row pitch, m: no shading at winter noon (Jezero), 17 deg sun (Korolev)
  arrays_per_row: { jezero: 15, korolev: 8 },   // Jezero: a field wider than deep, to lie between the way out to the ships and the south butte, against the town
  district_fall: 0.02, platform_fall: 0, road_grade: 0.06,
  road_max_grade: ROAD_GRADE,   // every road's design grade (tools/base/roads.mjs); the audit fails 12 in 100
  crater_clear: 1.3,            // building edge to crater centre, in crater radii (rim and ejecta)
};

const SITE = {
  jezero: {
    // plaza 'end': the road from the ships comes in at the east end; down the avenue to the west the delta front closes the view
    core: { a0s: grid([-1060, -400], [-1480, -1060], 20), phis: [-12, -8, -4, 0, 4], plaza: 'end', view_deg: 2.5, view_k: 6000,
      // the plaza (and power beside it) toward the even ground east of the flat, where the solar field can stand beside power
      prefer_plaza: [-330, -1180], prefer_k: 40 },
    names: { left: ['industry', 'storage', 'compute'], right: ['cargo', 'vehicles', 'power'] },
    box: [-2200, -6200, 4600, 200],
    quarry: { centers: grid([-1250, -700], [-1900, -1450], 25), size: [120, 80], phis: [0, 30, 60] },
    solar: { centers: grid([-1000, 450], [-1700, -600], 25), side: 'south-east', near_k: 400 },
    reactors: { centers: grid([-600, 400], [-5300, -4300], 50), cols: 5, rows: 2, phis: [0, 90], target_m: 3300, prefer: [150, -4400] },
    lz: { region: [300, -3700, 2600, -1900], prefer: [1422.5, -2697.5] },
    fleet: { region: [600, -5200, 4400, -1900] },
    concept: [
      'A short avenue runs east from the foot of the delta front across the building flat; looking west down it from the plaza, the scarp closes the view.',
      'Industry and the quarry sit downwind (west) by the delta; compute, power and the solar field sit upwind (east and south-east), the plaza between power and compute where the road from the ships comes in.',
      'The 20 ships stand 1.5 km north-east behind blast berms; 100 spots for player ships lie beyond them. Ten reactors stand 3 km north.',
    ],
  },
  korolev: {
    // plaza 'start': the road from the ships comes in at the south-west end; up the avenue the ice cliff closes the view
    // reserve 'left': the staked ground for the next blocks lies west of storage and compute, so that the
    // solar field can stand at the head of the avenue, against the power and compute districts
    // (kept on the ground the approved map shows it on: within 100 m of the base 4 town, heading within 5 degrees of it)
    core: { a0s: grid([1500, 1700], [-420, -220], 20), phis: [70, 75, 80], plaza: 'start', reserve: 'left', view_deg: 2.5, view_k: 6000 },
    names: { left: ['industry', 'storage', 'compute'], right: ['cargo', 'vehicles', 'power'] },
    box: [-3400, -4200, 7200, 4800],
    quarry: { centers: grid([950, 1600], [-800, -150], 25), size: [100, 70], phis: [0, 25, 50, 65] },
    // near_k: how many m3 of earthwork a metre nearer the power district is worth. High here: the smooth
    // ground lies 190 m further up the slope, and a field that far off is a separate place, not the town's
    solar: { centers: grid([1600, 3400], [-1900, 200], 30), side: 'north-east', near_k: 400 },
    reactors: { centers: grid([2000, 4600], [-3000, -600], 100), cols: 5, rows: 4, phis: [0, 30, 60, 90], target_m: 2200, prefer: [3400, -1750] },
    lz: { region: [-3200, 200, 2600, 3400], prefer: [-197.5, 1277.5] },
    fleet: { region: [-3400, -600, 2400, 4600] },
    concept: [
      'A linear town on the bare ground between the ice dome and the south table, its avenue climbing north-north-east toward the ice cliff; nothing stands within 150 m of the ice.',
      'Upwind to the north-east: the solar field beside the power district, then 20 reactors that carry the base through the polar night, all on ground that can be dug (the ice-cemented patches are left alone).',
      'Downwind to the south-west: the plaza where the road from the ships comes in, the quarry, then the landing zone and the fleet field 1.5 km out behind berms.',
    ],
  },
};
function grid([x0, x1], [z0, z1], s) { const o = []; for (let x = x0; x <= x1; x += s) for (let z = z0; z <= z1; z += s) o.push([x, z]); return o; }

// ---------------------------------------------------------------- helpers
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const centroid = (p) => [r2(p.reduce((a, q) => a + q[0], 0) / p.length), r2(p.reduce((a, q) => a + q[1], 0) / p.length)];
const round = (v) => Math.round(v * 100) / 100;

/** Footprint rectangle of a placement from its design's bounding box. */
export function footprintPoly(key, pos, rot) {
  const { s } = design(key), b = s.bbox;
  const cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2, a = rot * Math.PI / 180;
  return rect(pos[0] + cx * Math.cos(a) + cz * Math.sin(a), pos[1] - cx * Math.sin(a) + cz * Math.cos(a), b.size[0] / 2, b.size[2] / 2, rot);
}

/** A graded surface: a polygon and the plane it is cut or filled to. */
const TOL = { district_floor: 0.15, platform: 0.05, plaza: 0.05, sintered_floor: 0.03, apron: 0.15 };
function graded(G, id, kind, poly, { fall = RULES.district_fall, step = 4, extra = {}, tol = TOL[kind] ?? 0.1 } = {}) {
  const gp = gradePlane(G, poly, { step: Math.min(step, Math.max(1, Math.sqrt(polyArea(poly)) / 6)), maxFall: fall, tol });
  return {
    id, kind, polygon: poly,
    // target height at each corner (site height datum: terrain.js ground, ungraded)
    y: poly.map(([x, z]) => round(gp.heightAt(x, z))),
    plane: { origin: gp.origin, h0: gp.h0, grad: gp.grad },
    area_m2: Math.round(polyArea(poly)), tolerance_m: tol, cut_m3: gp.cut_m3, fill_m3: gp.fill_m3, worst_m: gp.worst_m, ...extra,
  };
}
/**
 * A pad inside a district floor: trimmed to its own tolerance on the floor's plane, so that it
 * neither stands proud of the floor nor lies in a hollow of it. (A level pad on a floor that falls
 * 2 in 100 was up to a metre off the floor at its ends.) Its fall is the floor's.
 */
function onFloor(G, id, kind, poly, floor, { extra = {}, tol = TOL[kind] ?? 0.05 } = {}) {
  const [ox, oz] = floor.plane.origin, [gx, gz] = floor.plane.grad;
  const at = (x, z) => floor.plane.h0 + gx * (x - ox) + gz * (z - oz);
  const c = centroid(poly), step = Math.min(2, Math.max(1, Math.sqrt(polyArea(poly)) / 6));
  let cut = 0, fill = 0, worst = 0;
  for (const [x, z] of polySamples(poly, step)) { const d = G.at(x, z) - at(x, z), e = Math.max(0, Math.abs(d) - tol); if (d > 0) cut += e; else fill += e; worst = Math.max(worst, Math.abs(d)); }
  return { id, kind, polygon: poly, y: poly.map(([x, z]) => round(at(x, z))), plane: { origin: c, h0: round(at(c[0], c[1])), grad: [gx, gz] }, on_floor: floor.id,
    area_m2: Math.round(polyArea(poly)), tolerance_m: tol, cut_m3: Math.round(cut * step * step), fill_m3: Math.round(fill * step * step), worst_m: round(worst), ...extra };
}
function polyArea(poly) { let a = 0; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += (poly[j][0] + poly[i][0]) * (poly[j][1] - poly[i][1]); return Math.abs(a / 2); }

let roadHard = null;   // set by build(): the ground a road must cross on fill
/** A road as a polyline whose target heights follow the ground smoothed to a grade limit. */
function roadProfile(G, id, pts, width, { grade = RULES.road_grade, smooth = 40, step = 4, hard = roadHard } = {}) {
  // resample
  const S = [];
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], L = dist(a, b), n = Math.max(1, Math.ceil(L / step));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) S.push({ x: a[0] + (b[0] - a[0]) * k / n, z: a[1] + (b[1] - a[1]) * k / n, s: len + L * k / n });
    len += L;
  }
  const h = S.map((p) => G.at(p.x, p.z));
  // moving average, then clamp the grade forward and back
  const w = Math.max(1, Math.round(smooth / step));
  let t = h.map((_, i) => { let a = 0, n = 0; for (let k = Math.max(0, i - w); k <= Math.min(h.length - 1, i + w); k++) { a += h[k]; n++; } return a / n; });
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < t.length; i++) t[i] = Math.min(t[i], t[i - 1] + grade * step), t[i] = Math.max(t[i], t[i - 1] - grade * step);
    for (let i = t.length - 2; i >= 0; i--) t[i] = Math.min(t[i], t[i + 1] + grade * step), t[i] = Math.max(t[i], t[i + 1] - grade * step);
  }
  // over ground no blade cuts (ice-cemented) the road is carried on fill: its profile is raised
  // to the ground there, and the grade is kept by raising its neighbours, never by cutting
  if (hard) {
    let any = false;
    for (let i = 0; i < S.length; i++) {
      const across = [-0.5, 0, 0.5].map((f) => { const a2 = S[Math.max(0, i - 1)], b2 = S[Math.min(S.length - 1, i + 1)], L2 = Math.hypot(b2.x - a2.x, b2.z - a2.z) || 1; return [S[i].x - (b2.z - a2.z) / L2 * f * width, S[i].z + (b2.x - a2.x) / L2 * f * width]; });
      for (const [x, z] of across) if (hard(x, z)) { t[i] = Math.max(t[i], G.at(x, z) + 0.05); any = true; }
    }
    if (any) for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < t.length; i++) t[i] = Math.max(t[i], t[i - 1] - grade * step);
      for (let i = t.length - 2; i >= 0; i--) t[i] = Math.max(t[i], t[i + 1] - grade * step);
    }
  }
  // cross-section: the ground across the road also varies; sample three lines
  let cut = 0, fill = 0;
  for (let i = 0; i < S.length; i++) {
    const a = S[Math.max(0, i - 1)], b = S[Math.min(S.length - 1, i + 1)];
    const L = Math.hypot(b.x - a.x, b.z - a.z) || 1, nx = -(b.z - a.z) / L, nz = (b.x - a.x) / L;
    for (const f of [-0.4, 0, 0.4]) {
      const d = G.at(S[i].x + nx * f * width, S[i].z + nz * f * width) - t[i], e = Math.max(0, Math.abs(d) - 0.1);
      if (d > 0) cut += e * step * width / 3; else fill += e * step * width / 3;
    }
  }
  // keep one profile point every ~40 m
  const keep = S.map((p, i) => [round(p.x), round(p.z), round(t[i])]).filter((_, i) => i % 10 === 0 || i === S.length - 1);
  return { id, type: 'road', width_m: width, points: pts.map((p) => [round(p[0]), round(p[1])]), length_m: round(len), profile: keep,
    cut_m3: Math.round(cut), fill_m3: Math.round(fill), trim_m2: Math.round(len * width) };
}

// ---------------------------------------------------------------- the build
export async function build(site) {
  const C = SITE[site];
  const g = await ground(site);
  const G = g.grid(...C.box, 4);
  const M = masks(g, C.box, 8);
  const pits = craters(g, C.box, 10);
  const craterHit = (poly, k = RULES.crater_clear) => pits.find((c) => polyDist([c.x, c.z], poly) < c.r * k);
  const hardAt = (x, z) => { const m = g.mat(x, z); return m === 'ice_cemented' || m === 'ice'; };
  roadHard = hardAt;
  // A searched road made fit to drive: hairpins and stub legs taken out where the shortcut is clear and
  // no steeper than the router allowed, then every corner rounded (30 m radius where the legs allow).
  // (the radius: 30 m, or six half widths for a wide road, so that its inner edge is not much steeper than its centre line)
  const drivable = (pts, blocked = () => false, keep = [], hw = 5) => relax(tidy(pts, (x, z) => blocked(x, z) || M.ice(x, z) > -ICE_SETBACK_M + 20 || M.foot(x, z) < 25, { G, minLeg: 15 }), Math.max(30, 6 * hw), { keep });
  const placements = [], links = [], areas = [], gradedList = [], berms = [], notes = [], marks = [];
  const add = (key, file, pos, rot, extra = {}) => {
    const p = { key, file: file + '.json', pos: [round(pos[0]), round(pos[1])], rot_y: round(((rot % 360) + 360) % 360), ...extra };
    placements.push(p);
    return p;
  };
  const man = installed(site), spares = SPARES[site] || {};

  // ---------- the core: the town plan, then the best place and heading for it
  // Four of the six battery banks stand at the landing zone as the pavers' charging point (see below), the rest in
  // town. (The town is planned with all of them, so that it keeps its size and place; their two places on
  // the batteries' pad are left empty.)
  const LZ_BANKS = Math.min(4, man['battery-bank'] || 0);
  const plan = plans(man, spares);
  {
    const items = plan.power.items, banks = items.filter((it) => it.file === 'battery-bank');
    for (const it of banks.slice(banks.length - LZ_BANKS)) items.splice(items.indexOf(it), 1);
  }
  const T = arrange(plan, C.names, C.core.plaza, C.core.reserve);
  const uMin = Math.min(T.plaza.u[0], T.avenue[0], T.reserve.u[0]), uMax = Math.max(T.plaza.u[1], T.avenue[1], T.reserve.u[1]);
  const floorBox = (F, id) => { const d = T.D[id]; return d.sg < 0 ? F.box(d.u0, d.u1, -T.V0 - d.depth, -T.V0) : F.box(d.u0, d.u1, T.V0, T.V0 + d.depth); };
  const polysOf = (F) => ({
    floors: Object.fromEntries(Object.keys(T.D).map((id) => [id, floorBox(F, id)])),
    plaza: F.box(T.plaza.u[0], T.plaza.u[1], T.plaza.v[0], T.plaza.v[1]),
    avenue: F.box(T.avenue[0], T.avenue[1], -TOWN.avenue_w / 2, TOWN.avenue_w / 2),
    built: F.box(Math.min(T.plaza.u[0], T.avenue[0]), Math.max(T.plaza.u[1], T.avenue[1]), T.vSpan[0] - 6, T.vSpan[1] + 6),
    outline: F.box(uMin, uMax, T.vSpan[0] - 10, T.vSpan[1] + 10),
    reserve: F.box(T.reserve.u[0], T.reserve.u[1], T.reserve.v[0], T.reserve.v[1]),
  });
  const plazaMid = (F) => F.at((T.plaza.u[0] + T.plaza.u[1]) / 2, 0);
  const lookDir = C.core.plaza === 'end' ? -1 : 1;      // from the plaza down the avenue
  const view = (F) => {
    const [px, pz] = plazaMid(F), eye = G.at(px, pz) + 1.7, d = F.d;
    let best = -90, at = null;
    for (let s = 250; s <= 4000; s += 25) {
      const x = px + lookDir * d[0] * s, z = pz + lookDir * d[1] * s, h = g.h(x, z, 4);
      const a = Math.atan2(h - eye, s) * 180 / Math.PI;
      if (a > best) { best = a; at = [Math.round(x), Math.round(z), Math.round(s)]; }
    }
    return { deg: best, at };
  };
  const cands = [];
  for (const phi of C.core.phis) for (const a0 of C.core.a0s) {
    const F = coreFrame(a0, phi), Q = polysOf(F);
    if (!clearOf(M, Q.outline, { step: 20 }).ok || !clearOf(M, Q.reserve, { step: 20 }).ok) continue;
    if (!clearOf(M, Q.built, { step: 16, foot: 60 }).ok) continue;
    const parts = [...Object.values(Q.floors), Q.plaza, Q.avenue];
    if (parts.some((p) => craterHit(p, 1.1))) continue;
    const ew = earthwork(G, parts, { step: 8 });
    const v = view(F);
    const score = ew.total + C.core.view_k * Math.max(0, C.core.view_deg - v.deg) + (C.core.prefer_plaza ? C.core.prefer_k * dist(plazaMid(F), C.core.prefer_plaza) : 0);
    cands.push({ a0, phi, F, Q, ew, v, score });
  }
  cands.sort((a, b) => a.score - b.score);
  let core0 = null;
  for (const c of cands) {
    const parts = [...Object.values(c.Q.floors), c.Q.plaza, c.Q.avenue];
    if (!parts.every((p) => g.workable(p, 8) && g.workable(p, sampleStep(polyArea(p))))) continue;
    // every platform of the plan on ground a blade can level (sampled as the checks sample it)
    const pads = Object.entries(plan).flatMap(([id, p]) => p.platforms.map((q) => { const d = T.D[id]; const at = (du, dv) => c.F.at(d.u0 + du, d.sg * (T.V0 + dv)); return [at(q.du0, q.dv0), at(q.du1, q.dv0), at(q.du1, q.dv1), at(q.du0, q.dv1)]; }));
    // (and the depots' sintered floors, which are their footprints)
    const slabs = Object.entries(plan).flatMap(([id, p]) => (p.sintered || []).map((sn) => { const it = p.items.find((x) => x.key === sn.key), d = T.D[id]; return footprintPoly('depot', c.F.at(d.u0 + it.du, d.sg * (T.V0 + it.dv)), c.phi + it.r); }));
    if ([...pads, ...slabs].every((p) => g.workable(p, sampleStep(polyArea(p))))) { core0 = c; break; }
  }
  if (!core0) throw new Error(`${site}: no ground for the core (${cands.length} candidates)`);
  const { a0, phi, F, Q } = core0;
  console.log(site, 'core', JSON.stringify({ a0, phi, earth_m3: Math.round(core0.ew.total), view: core0.v, candidates: cands.length }));
  const core = { a0: a0.map(round), phi, plaza_at: C.core.plaza, length_m: round(uMax - uMin), avenue_m: round(T.avenue[1] - T.avenue[0]),
    gate: F.at(C.core.plaza === 'end' ? T.plaza.u[1] : T.plaza.u[0], 0).map(round), plaza: plazaMid(F).map(round), outline: Q.outline,
    view: { from: plazaMid(F).map(round), toward: [round(lookDir * F.d[0]), round(lookDir * F.d[1])], skyline_deg: round(core0.v.deg), skyline_at: core0.v.at } };

  // areas: districts (the whole block, for the land rules), plaza, avenue, reserve
  const areaBox = (d) => d.sg < 0 ? F.box(d.area[0], d.area[1], -d.area[3], -d.area[2]) : F.box(d.area[0], d.area[1], d.area[2], d.area[3]);
  for (const [id, d] of Object.entries(T.D)) areas.push({ id, kind: 'district', name: id[0].toUpperCase() + id.slice(1), polygon: areaBox(d) });
  areas.push({ id: 'plaza', kind: 'district', name: 'Plaza', polygon: Q.plaza });
  areas.push({ id: 'avenue', kind: 'district', name: 'Avenue', polygon: F.box(T.avenue[0], T.avenue[1], -T.V0, T.V0) });
  const reservePoly = Q.reserve;
  areas.push({ id: 'reserve', kind: 'district', name: 'Reserve', polygon: reservePoly, reserve: true,
    note: 'surveyed and staked for the next blocks of the town: beacons at the corners, no grading, no paint' });

  // roads of the core, graded along their length
  links.push(roadProfile(G, 'avenue', [F.at(T.avenue[0], 0), F.at(T.avenue[1], 0)], TOWN.avenue_w, { grade: 0.04 }));
  for (const s of T.streets) links.push(roadProfile(G, s.id, [F.at(s.u, s.v[0]), F.at(s.u, s.v[1])], TOWN.street_w, { grade: 0.05 }));
  for (const s of T.streets) areas.push({ id: s.id, kind: 'district', name: 'Street', polygon: F.box(s.u - TOWN.street_w / 2, s.u + TOWN.street_w / 2, s.v[0] - 2, s.v[1] + 2) });
  gradedList.push(graded(G, 'plaza', 'plaza', Q.plaza, { fall: 0.02 }));
  for (const [id, poly] of Object.entries(Q.floors)) gradedList.push(graded(G, `floor-${id}`, 'district_floor', poly, { extra: { district: id } }));
  // the verges between the avenue's kerbs and the districts (the feeder trench and the lamp posts stand in
  // them): graded with the town too, or the ground between two embankments sags into a ditch there
  for (const sg of [-1, 1]) gradedList.push(graded(G, `verge-${sg < 0 ? 'left' : 'right'}`, 'district_floor', F.box(T.avenue[0], T.avenue[1], sg < 0 ? -T.V0 : TOWN.avenue_w / 2, sg < 0 ? -TOWN.avenue_w / 2 : T.V0), { extra: { verge: 'avenue', note: 'the avenue\'s verge, graded with the town' } }));
  townPlane(G, gradedList.filter((x) => x.kind === 'plaza' || (x.kind === 'district_floor' && (x.verge || x.district !== 'solar'))));

  // ---------- what stands in the districts
  const D = (id) => {
    const d = T.D[id];
    return { at: (du, dv) => F.at(d.u0 + du, d.sg * (T.V0 + dv)), d };
  };
  const hubs = {};
  for (const [id, p] of Object.entries(plan)) {
    const L = D(id);
    for (const it of p.items) {
      const pl = add(it.key, it.file, L.at(it.du, it.dv), phi + it.r, { district: id, ...it.extra });
      if (it.file === 'power-hub' && it.key.startsWith('hub-')) hubs[it.key === 'hub-main' ? 'main' : it.key.slice(4)] = pl;
    }
    for (const q of p.platforms) {
      const poly = [L.at(q.du0, q.dv0), L.at(q.du1, q.dv0), L.at(q.du1, q.dv1), L.at(q.du0, q.dv1)].map(([x, z]) => [r2(x), r2(z)]);
      gradedList.push(onFloor(G, q.id, 'platform', orient(poly), gradedList.find((x) => x.id === `floor-${id}`), { extra: { district: id, ...(q.note ? { note: q.note } : {}) } }));
    }
    for (const s of p.sintered || []) {
      const pl = placements.find((x) => x.key === s.key);
      gradedList.push(onFloor(G, s.id, 'sintered_floor', footprintPoly('depot', pl.pos, pl.rot_y), gradedList.find((x) => x.id === `floor-${id}`), { extra: { district: id, sintered_m: 0.14 } }));
    }
    for (const s of p.piles) {
      const poly = orient([L.at(s.du0, s.dv0), L.at(s.du1, s.dv0), L.at(s.du1, s.dv1), L.at(s.du0, s.dv1)].map(([x, z]) => [r2(x), r2(z)]));
      areas.push({ id: s.id, kind: 'stockpile', name: s.name, polygon: poly, material: s.material, district: id });
    }
  }
  // the cargo yard: slots of the laydown grid (works2 puts the decks on them)
  const yardSlots = plan.cargo.slots.map((s) => D('cargo').at(s.du, s.dv).map(r2));
  const yardPad = gradedList.find((x) => x.id === 'pad-yard');
  areas.push({ id: 'cargo-yard', kind: 'stockpile', name: 'Cargo yard', polygon: yardPad.polygon, district: 'cargo' });
  marks.push({ id: 'laydown-grid', kind: 'grid', district: 'cargo', slots: yardSlots, slot_m: 10, deck_m: 8, note: 'painted 10 m squares for 8 m pallet decks' });
  // parking bays on the depot apron
  const apron = gradedList.find((x) => x.id === 'pad-apron');
  {
    const L = D('vehicles'), q = plan.vehicles.platforms.find((x) => x.id === 'pad-apron'), bays = [];
    for (const dv of [19, 8]) for (let du = q.du0 + 4; du + 3 <= q.du1 - 1; du += 6) bays.push(L.at(du, dv).map(r2));
    marks.push({ id: 'parking-bays', kind: 'bays', district: 'vehicles', bays, bay_m: [6, 12], heading: round(phi + (T.D.vehicles.sg > 0 ? 270 : 90)), note: 'painted 6 m bays in two rows facing the depots; the depots hold the chargers (four 100 kW bays each), the apron is where machines queue for them' });
    void apron;
  }

  // lamps: along the avenue on both verges, staggered, at a street's spacing;
  // none within the tank farm's 20 m. What is left lights the plaza's corners.
  const tanks = placements.filter((p) => /^tank-(lox|ch4)/.test(p.file.replace('.json', '')));
  const nearTank = (p) => tanks.some((t) => dist(t.pos, p) < TOWN.tank_clear_m + 4);
  const lampAt = [];
  const lampV = T.V0 - 1.5;
  // the fall of the ground under a post's 1.8 m foot, degrees, as tools/content/check-v2.mjs measures it
  const postSlope = ([x, z]) => { const hs = [[-0.9, -0.45], [0.9, -0.45], [0.9, 0.45], [-0.9, 0.45], [0, 0]].map(([a, b]) => g.h(x + a * F.d[0] + b * F.n[0], z + a * F.d[1] + b * F.n[1], 2)); return Math.atan((Math.max(...hs) - Math.min(...hs)) / 2) * 180 / Math.PI; };
  for (let u = T.avenue[0] + 12, k = 0; u <= T.avenue[1] - 8; u += TOWN.lamp_pitch / 2, k++) {
    if (u > T.plaza.u[0] - 4 && u < T.plaza.u[1] + 4) continue;
    const side = k % 2 ? 1 : -1;
    // (not in the mouth of a cross-street: a post due there stands at the street's corner instead)
    const st = T.streets.find((x) => Math.abs(u - x.u) < TOWN.street_w / 2 + 2.5), uu = st ? st.u + (u < st.u ? -1 : 1) * (TOWN.street_w / 2 + 2.5) : u;
    let p = F.at(uu, side * lampV);
    if (nearTank(p)) p = F.at(uu, -side * lampV);
    // (and not on a bank: along the verge a little, away from the street, until the ground under its foot is fit for a post)
    for (let k2 = 1; k2 <= 4 && postSlope(p) > 8; k2++) { const q = F.at(uu + (st ? (u < st.u ? -1 : 1) : (k2 % 2 ? 1 : -1)) * 2.5 * k2, (nearTank(F.at(uu, side * lampV)) ? -side : side) * lampV); if (postSlope(q) <= 8 && !nearTank(q)) p = q; }
    if (!nearTank(p)) lampAt.push(p);
  }
  for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1]]) lampAt.push(F.at(T.plaza.u[a] + (a ? -4 : 4), T.plaza.v[b] + (b ? -4 : 4)));
  // then the mouths of the cross-streets
  for (const st of T.streets) for (const sg of [-1, 1]) { const p = F.at(st.u + (st.id === 'street-end' && C.core.plaza === 'start' ? -1 : 1) * (TOWN.street_w / 2 + 2), sg * lampV); if (!nearTank(p) && !lampAt.some((q) => dist(q, p) < 8)) lampAt.push(p); }
  // and, if posts are left, one a little way down each cross-street
  for (const st of T.streets) for (const sg of [-1, 1]) { const p = F.at(st.u + TOWN.street_w / 2 + 1, sg * (T.V0 + 26)); if (!nearTank(p) && !lampAt.some((q) => dist(q, p) < 8)) lampAt.push(p); }
  lampAt.slice(0, man['lamp-post']).forEach((p, i) => add(`lamp-${i + 1}`, 'lamp-post', p, phi + (i % 2 ? 180 : 0), { district: inPoly(p, Q.plaza) ? 'plaza' : 'avenue' }));
  if (lampAt.length < man['lamp-post']) notes.push(`only ${lampAt.length} lamp places for ${man['lamp-post']} lamp posts`);

  // ---------- quarry: toward the delta (Jezero), beside the town's industry end
  const Qz = C.quarry;
  const yardIn = D('industry').at(plan.industry.yard.du, plan.industry.yard.dv);
  const qb = fitRect(G, M, { centers: Qz.centers, phis: Qz.phis, hx: Qz.size[0] / 2, hz: Qz.size[1] / 2, avoid: [Q.outline, Q.reserve], maxFall: 0.15,
    extra: (c, ph, poly) => (craterHit(poly, 1.1) ? 1e9 : 0) + (g.workable(poly, 10) ? 0 : 1e9) + 40 * dist(c, yardIn) });
  if (!qb) throw new Error(`${site}: no quarry ground`);
  areas.push({ id: 'quarry', kind: 'quarry', name: 'Quarry', polygon: qb.poly });
  const qc = centroid(qb.poly);
  const yardEdge = D('industry').at(plan.industry.yard.du, plan.industry.depth);
  // The quarry road ends where the pit's ramp begins (works2.mjs carries it on down into the pit): on
  // the quarry's long axis at its near end, on the side nearer the town, after a straight run along that
  // axis so that road and ramp are one line.
  {
    const qp = qb.poly, e01 = dist(qp[0], qp[1]), e03 = dist(qp[0], qp[3]);
    const [qa, qz2, lenQ, widQ] = e01 >= e03 ? [qp[0], qp[1], e01, e03] : [qp[0], qp[3], e03, e01];
    let qd = [(qz2[0] - qa[0]) / lenQ, (qz2[1] - qa[1]) / lenQ];
    if ((yardEdge[0] - qc[0]) * qd[0] + (yardEdge[1] - qc[1]) * qd[1] > 0) qd = [-qd[0], -qd[1]];     // pointing away from the town
    let qn = [-qd[1], qd[0]];
    if ((yardEdge[0] - qc[0]) * qn[0] + (yardEdge[1] - qc[1]) * qn[1] < 0) qn = [-qn[0], -qn[1]];     // toward the town's side
    const sIn = lenQ / 2 - 10, tIn = widQ / 2 - 10;
    const rampTop = [r2(qc[0] - qd[0] * sIn + qn[0] * tIn), r2(qc[1] - qd[1] * sIn + qn[1] * tIn)];
    const before = [r2(rampTop[0] - qd[0] * 20), r2(rampTop[1] - qd[1] * 20)];
    links.push(roadProfile(G, 'quarry-road', [yardIn, yardEdge, before, rampTop], 10));
  }

  // ---------- solar field beside the power district
  const S = C.solar, nArr = man['fold-array'], perRow = RULES.arrays_per_row[site], pitch = RULES.array_pitch[site];
  const arrLen = 33.77 + 0.6, rows = Math.ceil(nArr / perRow);
  // Service aisles across the rows, every few columns, wide enough for a handler to drive down and stand at
  // the ends of the arrays either side (the engine keeps a machine off a circle round each array's middle as
  // long as the array, so without them the field was one closed block)
  const AISLE_W = RULES.solar_aisle_m, every = perRow > 10 ? 5 : 4, nAisles = Math.floor((perRow - 1) / every);
  const colX = (c) => arrLen * (c + 0.5) + AISLE_W * Math.floor(c / every);
  const fw = perRow * arrLen + nAisles * AISLE_W, fd = rows * pitch;
  const powerPoly = Q.floors.power;
  // the field keeps off the way out of the town: the first 600 m from the plaza's gate toward the landing zone
  const wayOut = (() => { const to = C.lz.prefer, L0 = dist(core.gate, to) || 1; return Array.from({ length: 25 }, (_, i) => [core.gate[0] + (to[0] - core.gate[0]) * i * 25 / L0, core.gate[1] + (to[1] - core.gate[1]) * i * 25 / L0]); })();
  const onWayOut = (poly) => wayOut.some((q) => polyDist(q, poly) < 40);
  const sb = fitRect(G, M, { centers: S.centers, phis: [0], hx: fw / 2 + 14, hz: fd / 2 + 24, avoid: [Q.outline, Q.reserve, qb.poly], maxFall: 0.08, step: 12, tol: 0.3,
    extra: (c, ph, poly) => (pits.some((q) => q.r >= 30 && polyDist([q.x, q.z], poly) < q.r * 1.1) ? 1e9 : 0) + (g.workable(poly, 12) ? 0 : 1e9) + (S.near_k ?? 150) * polyDist(c, powerPoly) + (onWayOut(poly) ? 1e9 : 0) });
  if (!sb) throw new Error(`${site}: no solar ground`);
  areas.push({ id: 'solar', kind: 'district', name: 'Solar field', polygon: sb.poly });
  gradedList.push(graded(G, 'floor-solar', 'district_floor', sb.poly, { fall: 0.08, step: 8, tol: 0.3, extra: { district: 'solar', note: 'trimmed: arrays stand on posts, so only bumps over 0.3 m are cut' } }));
  const [sx, sz] = sb.c;
  let n = 0;
  for (let r = 0; r < rows && n < nArr; r++) for (let c = 0; c < perRow && n < nArr; c++) {
    const x = sx - fw / 2 + colX(c), z = sz - fd / 2 + pitch * (r + 0.5);
    add(`array-${String(++n).padStart(3, '0')}`, 'fold-array', [x, z], 0, { district: 'solar', row: r + 1 });
  }
  const nearCorner = sb.poly.slice().sort((a, b) => polyDist(a, powerPoly) - polyDist(b, powerPoly))[0];
  // street ends at the back of the blocks, where the long roads leave the town
  const pw = T.D.power, powerBack = F.at((pw.u0 + pw.u1) / 2, pw.sg * (T.V0 + pw.depth + 2));
  const ends = [];
  for (const u of [T.streets[0].u, T.streets[1].u, T.far]) for (const sg of [-1, 1]) ends.push({ u, sg, at: F.at(u, sg * (T.V0 + T.depth[sg < 0 ? 'left' : 'right'])) });
  // the field's hub: along the field's edge from the corner nearest power, far enough that no row is over
  // 480 m of cable away, and where the field's graded floor is at a height the solar road can reach from
  // the nearest street end at 6 in 100 (the field falls 8 in 100 at most, the town 2: at Korolev the
  // corner itself stood 1.7 m above the street end 25 m off it)
  const solarFloor = gradedList.find((x) => x.id === 'floor-solar'), townFloor = gradedList.find((x) => x.town_plane);
  const planeH = (gr, q) => gr.plane.h0 + gr.plane.grad[0] * (q[0] - gr.plane.origin[0]) + gr.plane.grad[1] * (q[1] - gr.plane.origin[1]);
  const hubMin = Math.max(7, fw + 28 - Math.sqrt(Math.max(0, 480 * 480 - (fd + 16) * (fd + 16))));
  let hubSolarPos = null, solEnd0 = null;
  let leastBad = null;
  for (let hubIn = hubMin; hubIn <= Math.max(hubMin, fw - 12) && !hubSolarPos; hubIn += 5) {
    const q = [r2(nearCorner[0] + Math.sign(sx - nearCorner[0]) * hubIn), r2(nearCorner[1] + Math.sign(sz - nearCorner[1]) * 12)];
    const e = ends.slice().sort((a, b) => dist(a.at, q) - dist(b.at, q))[0];
    const over = Math.abs(planeH(solarFloor, q) - planeH(townFloor, e.at)) - 0.06 * Math.max(0, dist(e.at, q) - 20);
    if (over <= 0) { hubSolarPos = q; solEnd0 = e; }
    else if (!leastBad || over < leastBad.over) leastBad = { q, e, over };
  }
  if (!hubSolarPos && leastBad) { hubSolarPos = leastBad.q; solEnd0 = leastBad.e; notes.push(`the solar field's hub: the road to it is ${r2(leastBad.over)} m short of the height it must climb at 6 in 100`); }
  if (!hubSolarPos) {
    hubSolarPos = [r2(nearCorner[0] + Math.sign(sx - nearCorner[0]) * hubMin), r2(nearCorner[1] + Math.sign(sz - nearCorner[1]) * 12)];
    solEnd0 = ends.slice().sort((a, b) => dist(a.at, hubSolarPos) - dist(b.at, hubSolarPos))[0];
    notes.push('no place on the solar field\'s edge for its hub that the solar road reaches at the design grade');
  }
  const hubSolarAt = hubSpot(hubSolarPos, 0, [sb.poly]);
  hubSolarPos[0] = hubSolarAt[0]; hubSolarPos[1] = hubSolarAt[1];
  // (the solar hub is as many power-hub modules as the field's clean-panel peak needs, config.mjs EST.hub
  // and EST.solar_peak_share: the first here, the others along the same edge a block's width apart, so
  // each takes the rows of its own block of the field and the field's 1.5 kV wiring stays short)
  const solarPeakW = nArr * design('fold-array').s.perf.solar_W * EST.solar_peak_share[site] * (1 - EST.soiling / 2);
  // (blocks: the field's width in nSolarHub equal parts; the first module stays where the road reaches it and
  // takes the block it stands in, the others stand at the middle of the other blocks' edge)
  const nSolarHub = Math.ceil(solarPeakW / EST.hub.rating_W), blockW = fw / nSolarHub;
  const blockX = Array.from({ length: nSolarHub }, (_, k) => sx - fw / 2 + (k + 0.5) * blockW);
  const firstBlock = blockX.reduce((b, x, k) => (Math.abs(x - hubSolarPos[0]) < Math.abs(blockX[b] - hubSolarPos[0]) ? k : b), 0);
  const solarAt = [hubSolarPos[0], ...blockX.filter((_, k) => k !== firstBlock).sort((x1, x2) => Math.abs(x1 - hubSolarPos[0]) - Math.abs(x2 - hubSolarPos[0]))];
  const solarRow = [];
  for (let i = 0; i < nSolarHub; i++) {
    // (the first where the road reaches it; the others at their block's middle, or the nearest ground a blade can level)
    const q = i ? hubSpot([r2(solarAt[i]), hubSolarPos[1]], 0, [sb.poly], () => false, 40) : [r2(solarAt[i]), hubSolarPos[1]];
    solarRow.push(add(i ? `hub-solar-${i + 1}` : 'hub-solar', 'power-hub', q, 0, { district: 'solar', module: `${i + 1} of ${nSolarHub}`, rated_W: EST.hub.rating_W }));
    if (i && !g.workable(rect(q[0], q[1], 5, 4, 0), 2.5)) notes.push(`hub-solar-${i + 1} stands on ground a blade cannot level`);
    gradedList.push(levelOn(graded(G, i ? `pad-hub-solar-${i + 1}` : 'pad-hub-solar', 'platform', rect(q[0], q[1], 5, 4, 0), { fall: 0, extra: { district: 'solar' } }), solarFloor));
  }
  hubs.solar = solarRow[0];
  // the solar road: from that street end to the hub's pad
  const solEnd = hubSolarPos.slice();
  const solStart = solEnd0.at;
  void powerBack;
  // (kept off the field's graded floor until it reaches the hub: across the floor the road would be pinned to the
  // floor's plane, which at Korolev lay 3 m below the street end 30 m in)
  const offField = (x, z) => inPoly([x, z], grow(sb.poly, 4)) && dist([x, z], solEnd) > 14;
  const solPath = route(G, M, pits, solStart, solEnd, { box: C.box, hard: hardAt, wall: offField, ...LONG_ROAD }) || [solStart, solEnd];
  // every other road goes round the solar field and the quarry
  const taken = (x, z) => polyDist([x, z], sb.poly) < 24 || polyDist([x, z], qb.poly) < 16;
  links.push(roadProfile(G, 'solar-road', drivable(solPath, offField, [solEnd]), 8, { grade: 0.08, smooth: 60 }));

  /** A hub of n power-hub modules on 6 m centres along its own x from `at` (the first, keyed `key`, is
   *  the one the cables reach), running toward `dir` (-1 or 1). The others are key-2, key-3... */
  function hubRow(key, at, rot, n, dir, extra) {
    const a = rot * Math.PI / 180, out = [];
    for (let i = 0; i < n; i++) out.push(add(i ? `${key}-${i + 1}` : key, 'power-hub', [r2(at[0] + dir * 6 * i * Math.cos(a)), r2(at[1] - dir * 6 * i * Math.sin(a))], rot,
      { ...extra, module: `${i + 1} of ${n}`, rated_W: EST.hub.rating_W }));
    return out;
  }
  /** A hub's pad (10 x 8 m for one module): the nearest spot to `p` (inside one of `within`) a blade can level. */
  function hubScarp(q) { const h0 = g.h(q[0], q[1], 2); for (let dz = -22; dz <= 22; dz += 2) for (let dx = -22; dx <= 22; dx += 2) { const h = g.h(q[0] + dx, q[1] + dz, 2); if (Math.abs(h - g.h(q[0] + dx + 2, q[1] + dz, 2)) > 1.68 || Math.abs(h - g.h(q[0] + dx, q[1] + dz + 2, 2)) > 1.68 || Math.abs(h - h0) > 6) return true; } return false; }
  function hubSpot(p, rot, within, off = () => false, rMax = 80, half = [5, 4]) {
    for (let r = 0; r <= rMax; r += 4) for (let k = 0; k < (r ? 16 : 1); k++) {
      const q = [r2(p[0] + r * Math.cos(k * Math.PI / 8)), r2(p[1] + r * Math.sin(k * Math.PI / 8))];
      if (!within.some((a) => inPoly(q, a)) || M.ice(q[0], q[1]) > -ICE_SETBACK_M - 10 || off(q)) continue;
      if (g.workable(rect(q[0], q[1], half[0], half[1], rot), 2.5) && G.slope(q[0], q[1]) < 6 && !hubScarp(q)) return q;
    }
    notes.push(`no workable ground for a hub near ${p.map(Math.round)}`);
    return p;
  }

  // ---------- reactors: as approved, far out on their own cable run; on ground a pit can be dug in
  const R = C.reactors, keep = RULES.reactor_keep_out_m, rp = RULES.reactor_pitch_m;
  // The units need not stand on a strict grid: 20 pit spots at least 60 m
  // apart, each on ground a bucket can dig (no ice-cemented patch), chosen
  // nearest the middle of the field from a 15 m lattice.
  let best = null;
  const coreC = F.at((uMin + uMax) / 2, 0);
  const pitOk = new Map(), LS = 15;
  const spotAt = (i, j) => { const k = i + ',' + j; if (!pitOk.has(k)) pitOk.set(k, g.workable(rect(i * LS, j * LS, 6.5, 6.5, 0), 2) && g.workable(rect(i * LS, j * LS, 5, 5, 0), 1.5, 0.04) && g.workable(rect(i * LS, j * LS, 4, 4, 45), 1.5, 0.04)); return pitOk.get(k); };
  const nUnits = R.cols * R.rows, hxF = (R.cols - 1) * rp / 2 + 40, hzF = (R.rows - 1) * rp / 2 + 40;
  for (const phiR of R.phis) for (const c of R.centers) {
    const poly = rect(c[0], c[1], hxF, hzF, phiR);
    const zone = rect(c[0], c[1], hxF - 20 + keep, hzF - 20 + keep, phiR);
    if (!clearOf(M, poly, { step: 20 }).ok) continue;
    if ([Q.outline, Q.reserve, sb.poly, qb.poly].some((t) => overlapsPoly(zone, t))) continue;
    if (craterHit(poly, 1.2)) continue;
    const gp = gradePlane(G, poly, { step: 10, maxFall: 0.08 });
    const d = dist(c, coreC);
    const score0 = gp.cut_m3 + gp.fill_m3 + Math.abs(d - R.target_m) * 20 + (R.prefer ? 10 * dist(c, R.prefer) : 0);
    if (best && score0 >= best.score) continue;
    const [bx0, bz0, bx1, bz1] = [Math.min(...poly.map((q) => q[0])), Math.min(...poly.map((q) => q[1])), Math.max(...poly.map((q) => q[0])), Math.max(...poly.map((q) => q[1]))];
    const cand = [];
    for (let j = Math.ceil(bz0 / LS); j <= Math.floor(bz1 / LS); j++) for (let i = Math.ceil(bx0 / LS); i <= Math.floor(bx1 / LS); i++) {
      const q = [i * LS, j * LS];
      if (!inPoly(q, grow(poly, -12)) || craterHit(rect(q[0], q[1], 10, 10, 0), 1.2)) continue;
      cand.push(q);
    }
    cand.sort((a, b) => dist(a, c) - dist(b, c));
    const pick = [];
    for (const q of cand) { if (pick.length >= nUnits) break; if (pick.some((o) => dist(o, q) < rp)) continue; if (spotAt(Math.round(q[0] / LS), Math.round(q[1] / LS))) pick.push(q); }
    if (pick.length < nUnits) continue;
    const spread = pick.reduce((a2, q) => a2 + dist(q, c), 0) / nUnits;
    const score = score0 + 30 * spread;
    if (!best || score < best.score) best = { c, phiR, poly, zone, score, d, pick };
  }
  if (!best) throw new Error(`${site}: no reactor ground`);
  const RF = coreFrame(best.c, best.phiR);
  const reactors = [];
  const ordered = best.pick.slice().sort((a, b) => { const ua = RF.n[0] * (a[0] - best.c[0]) + RF.n[1] * (a[1] - best.c[1]), ub = RF.n[0] * (b[0] - best.c[0]) + RF.n[1] * (b[1] - best.c[1]); return Math.round(ua / 30) - Math.round(ub / 30) || (RF.d[0] * (a[0] - b[0]) + RF.d[1] * (a[1] - b[1])); });
  const rField = rect(best.c[0], best.c[1], hxF - 20 + keep + 40, hzF - 20 + keep, best.phiR);
  areas.push({ id: 'reactors', kind: 'district', name: 'Reactor field', polygon: rField, closed: true });
  const toward = dist(RF.at(-1, 0), coreC) < dist(RF.at(1, 0), coreC) ? -1 : 1;
  const hubRPos = hubSpot(RF.at(toward * (hxF - 20 + keep + 15), 0).map(r2), best.phiR, [rField]);
  // the pit's outline and the ring round it (see RULES.reactor_pit)
  const RP = RULES.reactor_pit, apo = RP.across_m / 2, tanR = Math.tan(RP.repose_deg * Math.PI / 180);
  const rimR = (apo + RP.depth_m) / Math.cos(Math.PI / RP.sides);                    // the corners of the pit's rim
  const bermBase = r2(RP.crest_m + 2 * RP.berm_h_m / tanR), ringR = r2(Math.ceil((rimR + RP.ledge_m + bermBase / 2) * 2) / 2);
  const pitArea = (a) => RP.sides * a * a * Math.tan(Math.PI / RP.sides);
  const pitVolume = () => { const A1 = pitArea(apo), A2 = pitArea(apo + RP.depth_m); return RP.depth_m / 3 * (A1 + A2 + Math.sqrt(A1 * A2)); };
  const gapShare = 0.36 / Math.PI;                                                    // the ring is open 0.36 rad either side of the unit's +X
  for (const q of ordered) {
    const pos = q.map(r2);
    const key = `reactor-${reactors.length + 1}`;
    // each unit faces the field's hub: its cable stub (+X) and the gap in its ring look down the feeder's line
    const face = round((Math.atan2(-(hubRPos[1] - pos[1]), hubRPos[0] - pos[0]) * 180 / Math.PI + 360) % 360);
    reactors.push(add(key, 'reactor-unit', pos, face, { district: 'reactors', keep_out_m: keep }));
    const a0p = (face + 180 / RP.sides) * Math.PI / 180;
    const pit = Array.from({ length: RP.sides }, (_, k) => { const a = a0p + k * 2 * Math.PI / RP.sides, rr = apo / Math.cos(Math.PI / RP.sides); return [r2(pos[0] + rr * Math.cos(a)), r2(pos[1] - rr * Math.sin(a))]; });
    const h = G.at(pos[0], pos[1]);
    gradedList.push({ id: `pit-${key}`, kind: 'reactor_pit', polygon: pit, y: pit.map(() => round(h - RP.depth_m)),
      plane: { origin: pos, h0: round(h - RP.depth_m), grad: [0, 0] }, area_m2: Math.round(pitArea(apo)), depth_m: RP.depth_m,
      cut_m3: Math.round(pitVolume()), fill_m3: 0, note: 'pit floor; the unit\'s skid stands on it, the spoil is heaped round as the shield berm' });
    berms.push({ id: `shield-${key}`, kind: 'shield', ring: { centre: pos, radius_m: ringR },
      // (the crest set out to an eighth of a metre: a height the terrain's 32-bit ground holds exactly)
      height_m: RP.berm_h_m, base_m: bermBase, crest_y: Math.round((h + RP.berm_h_m) * 8) / 8,
      volume_m3: Math.round(2 * Math.PI * ringR * (1 - gapShare) * RP.berm_h_m * (RP.crest_m + bermBase) / 2), gap: 'toward the cable stub (+X of the unit), which faces the field\'s hub',
      borrow: 'the pit\'s spoil, the rest scraped from the ground round the ring' });
  }
  hubs.reactors = add('hub-reactors', 'power-hub', hubRPos, best.phiR, { district: 'reactors' });
  gradedList.push(graded(G, 'pad-hub-reactors', 'platform', rect(hubRPos[0], hubRPos[1], 5, 4, best.phiR), { fall: 0, extra: { district: 'reactors' } }));
  const gateR = RF.at(toward * (hxF - 20 + keep + 30), 0);
  // (not the end the solar road leaves from: two roads leaving one street end side by side pull each other off grade)
  const rEnd0 = ends.filter((e) => e !== solEnd0).sort((a, b) => dist(a.at, gateR) - dist(b.at, gateR))[0];
  const rStart = rEnd0.at;
  links.push(roadProfile(G, 'reactor-road', drivable(route(G, M, pits, rStart, gateR, { box: C.box, hard: hardAt, wall: taken, ...LONG_ROAD }) || routeTo(G, M, rStart, gateR, pits), taken), 8, { grade: 0.10, smooth: 60 }));

  // ---------- landing zone: 20 ship spots on a lattice of acceptable ground
  // (slope, craters, ice, butte feet, ground a blade can grade), as compact as
  // possible, at least 1.5 km from every building. Then 100 fleet spots beyond.
  const Lz = C.lz, sp = RULES.ship_pitch_m;
  const outlineAll = [Q.outline, sb.poly, qb.poly];
  const lattice = [];
  for (let x = Lz.region[0]; x <= Lz.region[2]; x += sp / 4) for (let z = Lz.region[1]; z <= Lz.region[3]; z += sp / 4) lattice.push([x, z]);
  const groundOk = new Map();
  const diggableSpot = (s) => {
    const k = s.join(',');
    if (!groundOk.has(k)) groundOk.set(k, g.workable(rect(s[0], s[1], 30, 30, 0), sampleStep(3600)) && g.workable(rect(s[0], s[1], 18.2, 18.2, 0), sampleStep(1325)));
    return groundOk.get(k);
  };
  // no cliff or scarp at the apron: nowhere within 16 m of its edge does the ground stand steeper than a
  // cut bank (40 degrees over 2 m). A bank cannot meet such ground: the terrain is left with a step there,
  // and a ship stood with its apron against a 76 degree wall of the west table.
  const steepAt = new Map();
  const scarpNear = (x0, z0, half, step = 2, rise = step * Math.tan(40 * Math.PI / 180)) => {
    const n = Math.ceil(2 * half / step) + 1, row = new Float64Array(n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const h = g.h(x0 - half + i * step, z0 - half + j * step, 2);
      if ((i && Math.abs(h - row[i - 1]) > rise) || (j && Math.abs(h - row[i]) > rise)) return true;
      row[i] = h;
    }
    return false;
  };
  const cliffBy = (s) => { const k = s.join(','); if (!steepAt.has(k)) steepAt.set(k, scarpNear(s[0], s[1], 46)); return steepAt.get(k); };
  const spotOk = (s, iceM = 100, slope = RULES.ship_slope_deg[site]) => M.ice(s[0], s[1]) <= -ICE_SETBACK_M - iceM && M.foot(s[0], s[1]) >= 100 &&
    !reactors.some((r) => dist(r.pos, s) < keep + 300) && !pits.some((p) => dist([p.x, p.z], s) < p.r * 1.5 + 25) &&
    meanSlope(G, s, 22) <= slope && diggableSpot(s) && !cliffBy(s);
  const coreD = (s) => Math.min(...outlineAll.map((o) => polyDist(s, o)));
  const good = lattice.filter((s) => coreD(s) >= RULES.lz_from_core_m && spotOk(s));
  // Every ship must be reachable from the zone's middle by a road at the design grade: the ground on the
  // straight line from the seed to a spot nowhere steeper than 8 in 100 over 20 m (at Korolev the spots
  // first chosen lay on table tops and in hollows 70 m apart in height, and no spine joined them).
  const lineOk = new Map();
  const gentleLine = (a, b) => {
    const k = a.join(',') + '|' + b.join(',');
    if (!lineOk.has(k)) {
      const n = Math.max(1, Math.round(dist(a, b) / 20));
      let ok = true, prev = G.at(a[0], a[1]);
      for (let i = 1; i <= n && ok; i++) { const h = G.at(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n); ok = Math.abs(h - prev) <= 0.10 * dist(a, b) / n; prev = h; }
      lineOk.set(k, ok);
    }
    return lineOk.get(k);
  };
  const pick = (seed, pool, k, minD = sp - 1, gentle = false) => {
    const out = [];
    // (joined as a tree: each spot by a gentle line to one already taken, no more than 450 m off)
    for (const s of pool.slice().sort((a, b) => dist(a, seed) - dist(b, seed))) {
      if (out.length >= k || dist(s, seed) > 1600) break;
      if (out.every((o) => dist(o, s) >= minD) && (!gentle || (out.length ? out.some((o) => dist(o, s) <= 450 && gentleLine(o, s)) : true))) out.push(s);
    }
    return out;
  };
  let lzBest = null;
  for (const seed of good) {
    const spots = pick(seed, good, 20, sp - 1, true);
    if (spots.length < 20) continue;
    const rad = Math.max(...spots.map((s) => dist(s, seed)));
    const near = Math.min(...spots.map(coreD));
    const score = rad + 0.6 * (near - RULES.lz_from_core_m) + (Lz.prefer ? 0.3 * dist(centroid(spots), Lz.prefer) : 0);
    if (lzBest && score >= lzBest.score) continue;
    // the zone's outline keeps off the ice setback (a butte may stand inside it: every ship keeps 100 m off a butte's foot)
    if (!clearOf(M, grow(hull(spots), 90), { step: 30, foot: -Infinity }).ok) continue;
    lzBest = { seed, spots, rad, near, score };
  }
  if (!lzBest) {
    const most = good.map((seed) => { const sp2 = pick(seed, good, 20, sp - 1, true); return [seed, sp2.length, sp2.length >= 20 ? clearOf(M, grow(hull(sp2), 90), { step: 30, foot: -Infinity }) : null]; }).sort((a, b) => b[1] - a[1]).slice(0, 5);
    throw new Error(`${site}: no landing zone (${good.length} spots fit for a ship; at most ${JSON.stringify(most)} on gentle lines from one seed)`);
  }
  const lzC = centroid(lzBest.spots);
  const lzZone = grow(hull(lzBest.spots), 90);
  if (!clearOf(M, lzZone, { step: 30, foot: -Infinity }).ok) notes.push('the landing zone outline reaches the ice setback');
  areas.push({ id: 'landing-zone', kind: 'landing_zone', name: 'Landing zone', polygon: lzZone, closed: true });
  const toCore = core.gate;
  // The zone's gate: where on its outline a road from the town arrives most cheaply, among the points
  // whose ground is fit for one: no steeper than 8 in 100 out to 70 m beyond it (where the road comes in
  // through the berms) and 60 m into the zone. (The nearest point of the outline stood at Korolev on a
  // 20 m scarp.)
  const outFrom = (q) => { const L0 = dist(q, lzC) || 1; return [(q[0] - lzC[0]) / L0, (q[1] - lzC[1]) / L0]; };
  const gentle = (q) => {
    const o = outFrom(q);
    let prev = null;
    for (let d = -60; d <= 70; d += 10) {
      const x = q[0] + o[0] * d, z = q[1] + o[1] * d, h = G.at(x, z);
      if (M.ice(x, z) > -ICE_SETBACK_M || M.foot(x, z) < 30) return false;
      if (prev !== null && Math.abs(h - prev) > 0.8) return false;
      prev = h;
    }
    return true;
  };
  const gateCands = [];
  for (let i = 0; i < lzZone.length; i++) {
    const a = lzZone[i], b = lzZone[(i + 1) % lzZone.length], L0 = dist(a, b);
    for (let d = 0; d < L0; d += 20) { const q = [a[0] + (b[0] - a[0]) * d / L0, a[1] + (b[1] - a[1]) * d / L0]; if (gentle(q)) gateCands.push(q); }
  }
  const nearestGate = nearestOnPoly(lzZone, toCore);
  let gateLz = nearestGate;
  if (gateCands.length) {
    const arrive = gateCands.map((q) => { const o = outFrom(q); return [q[0] + o[0] * 62, q[1] + o[1] * 62]; });
    const found = routeAny(G, M, pits, toCore, arrive, { box: C.box, hard: hardAt, wall: (x, z) => polyDist([x, z], sb.poly) < 24 || polyDist([x, z], qb.poly) < 16, ...LONG_ROAD, pad: 900 });
    if (found) gateLz = gateCands[found.index].map(r2);
    else notes.push('no road found to any gentle point of the landing zone\'s outline: the gate is the nearest point');
  } else notes.push('no point of the landing zone\'s outline has ground fit for its road: the gate is the nearest point');
  const lzSpots = lzBest.spots.slice().sort((a, b) => dist(a, gateLz) - dist(b, gateLz));
  const ships = lzSpots.map((s, i) => {
    const head = Math.atan2(-(gateLz[1] - s[1]), gateLz[0] - s[0]) * 180 / Math.PI;   // the bay door (+X) faces the gate
    return add(`ship-${String(i + 1).padStart(2, '0')}`, 'starship', s.map(r2), round(head), { district: 'landing-zone', ship: i + 1 });
  });
  // (square to the site frame: the ground each spot was chosen on)
  // (falling with the ground up to 6 in 100: an apron is driven on, and a ship's legs take more; graded to
  // 4 in 100, as first drawn, an apron on Korolev's slope stood 2 m off the ground at its edges, where its spur road meets it)
  ships.forEach((s) => gradedList.push(graded(G, `apron-${s.key}`, 'apron', rect(s.pos[0], s.pos[1], 30, 30, 0), { fall: 0.06, step: 6 })));
  const out = [gateLz[0] - lzC[0], gateLz[1] - lzC[1]].map((v, _, a) => v / Math.hypot(...a));
  const across = [-out[1], out[0]];
  const width = Math.max(...lzZone.map((q) => Math.abs((q[0] - lzC[0]) * across[0] + (q[1] - lzC[1]) * across[1])));
  const bermMid = [gateLz[0] + out[0] * 40, gateLz[1] + out[1] * 40];
  const gap = 30;
  for (const [id, s0, s1] of [['berm-west', -width - 40, -gap], ['berm-east', gap, width + 40]]) {
    const p0 = [bermMid[0] + across[0] * s0, bermMid[1] + across[1] * s0], p1 = [bermMid[0] + across[0] * s1, bermMid[1] + across[1] * s1];
    berms.push(blastBerm(G, id, [p0, p1]));
  }
  const gp0 = [bermMid[0] + out[0] * 60 - across[0] * 70, bermMid[1] + out[1] * 60 - across[1] * 70];
  const gp1 = [bermMid[0] + out[0] * 60 + across[0] * 70, bermMid[1] + out[1] * 60 + across[1] * 70];
  berms.push(blastBerm(G, 'berm-gate', [gp0, gp1]));
  // The road comes in through the gap between the two long berms from the space behind the gate berm (no
  // straight line from a pad to the town): the search keeps it off every berm and finds its own way up
  // onto the zone's ground, which at Korolev stands on a scarp 20 m above the plain.
  const lzFrom = core.gate;
  const bermLines = berms.filter((b) => b.kind === 'blast').map((b) => ({ a: b.points[0], b: b.points[1], r: b.base_m / 2 + 12 }));
  const offBerms = (x, z) => taken(x, z) || bermLines.some((q) => segD([x, z], q.a, q.b) < q.r);
  const lzIn = [r2(bermMid[0] + out[0] * 22), r2(bermMid[1] + out[1] * 22)];
  const lzPath = route(G, M, pits, lzFrom, lzIn, { box: C.box, hard: hardAt, wall: offBerms, ...LONG_ROAD }) || routeTo(G, M, lzFrom, lzIn, pits);
  links.push(roadProfile(G, 'lz-road', drivable(lzPath.concat([bermMid, gateLz].map((p) => p.map(r2))), (x, z) => offBerms(x, z) && !(dist([x, z], bermMid) < 45), [bermMid.map(r2)], 7), 14, { grade: 0.10, smooth: 60 }));
  const midShip = lzSpots.slice().sort((a, b) => dist(a, lzC) - dist(b, lzC))[0];
  // The zone's roads: a spine from the gate to the middle ship, kept off every other ship's apron, and a
  // spur from it to each of the others (a carrier must reach any ship). Each ends 12 m inside its apron.
  const shipAt = new Map(ships.map((sh) => [sh.key, sh.pos]));
  const offAprons = (except) => (x, z) => ships.some((sh) => !(except && dist(sh.pos, except) < 1) && Math.abs(x - sh.pos[0]) < 40 && Math.abs(z - sh.pos[1]) < 40);
  const intoApron = (shipPos, from) => { const L0 = dist(shipPos, from) || 1, k = Math.min(18, L0); return [r2(shipPos[0] + (from[0] - shipPos[0]) / L0 * k), r2(shipPos[1] + (from[1] - shipPos[1]) / L0 * k)]; };
  const spineEnd = intoApron(midShip, gateLz);
  const spinePts = drivable(route(G, M, pits, gateLz, spineEnd, { box: C.box, hard: hardAt, wall: offAprons(midShip), ...LONG_ROAD }) || [gateLz, spineEnd], offAprons(midShip), [], 6);
  links.push(roadProfile(G, 'lz-spine', spinePts, 12, { grade: 0.08, smooth: 60 }));
  void shipAt;
  const apronOf = (pos) => gradedList.find((x) => x.kind === 'apron' && dist(centroid(x.polygon), pos) < 1);
  const planeY = (gr, q) => gr.plane.h0 + gr.plane.grad[0] * (q[0] - gr.plane.origin[0]) + gr.plane.grad[1] * (q[1] - gr.plane.origin[1]);
  for (const sh of ships) {
    if (dist(sh.pos, midShip) < 1) continue;
    // From the nearest point of the zone's roads to this ship's apron; the search finds a way at the ground's
    // grade. Spurs are 10 m, as the streets: a carrier with an 8 m pallet and a metre each side.
    const apron = apronOf(sh.pos);
    // An apron that a zone road already passes within 20 m of is driven onto from that road: no spur.
    const lzRoads = links.filter((q) => q.id === 'lz-road' || q.id === 'lz-spine' || q.id.startsWith('lz-spur-'));
    const beside = lzRoads.find((q) => q.points.some((a, i) => i && [[-30, -30], [30, -30], [30, 30], [-30, 30], [0, -30], [30, 0], [0, 30], [-30, 0]].some(([u, v]) => segD([sh.pos[0] + u, sh.pos[1] + v], q.points[i - 1], a) < q.width_m / 2 + 20)));
    if (beside) { notes.push(`${sh.key}: its apron lies beside ${beside.id}, which serves it`); continue; }
    let from = null, bd = Infinity;
    // (the spine, or a spur already laid to a ship nearer the gate: the zone's roads are a tree, and where a
    // spur leaves another the one it leaves runs through: each is a centimetre narrower than its parent,
    // which is what the ground model ranks by)
    let parent = null;
    for (const l of links.filter((q) => q.id === 'lz-spine' || q.id.startsWith('lz-spur-'))) for (let i = 1; i < l.points.length; i++) {
      const a = l.points[i - 1], b = l.points[i], L0 = dist(a, b), n = Math.max(1, Math.ceil(L0 / 10));
      for (let k = 0; k <= n; k++) {
        const q = [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n], d = dist(q, sh.pos);
        if (d >= bd || offAprons(null)(q[0], q[1])) continue;
        const edge = [sh.pos[0] + (q[0] - sh.pos[0]) / d * 30, sh.pos[1] + (q[1] - sh.pos[1]) / d * 30];
        // (far enough that the spur can climb or fall from the road's height, about the ground's there, to the apron's at its edge)
        if (apron && Math.abs(G.at(q[0], q[1]) - planeY(apron, edge)) > 0.06 * Math.max(0, d - 30 - 12)) continue;
        bd = d; from = q.map(r2); parent = l;
      }
    }
    if (!from) { notes.push(`no point of the spine from which a road reaches ${sh.key}'s apron at the design grade`); continue; }
    if (!from) continue;
    const end = intoApron(sh.pos, from);
    // (and off the other roads: a spur that crossed another met it at a height neither could keep)
    const others = links.filter((q) => q.type === 'road' && (q.id.startsWith('lz-spur-') || q.id === 'lz-road' || q.id === 'lz-spine'));
    const offRoads = (x, z) => dist([x, z], from) > 30 && others.some((q) => q.points.some((a, i) => i && segD([x, z], q.points[i - 1], a) < q.width_m / 2 + 10));
    const wall = (x, z) => offAprons(sh.pos)(x, z) || offRoads(x, z);
    const path = route(G, M, pits, from, end, { box: C.box, hard: hardAt, wall, ...LONG_ROAD, pad: 300 });
    if (!path) { notes.push(`no spur road found to ${sh.key}`); continue; }
    links.push(roadProfile(G, `lz-spur-${sh.key.slice(5)}`, drivable(path, wall), parent.id === 'lz-spine' ? 10 : r2(parent.width_m - 0.01), { grade: 0.10, smooth: 40 }));
  }

  // The zone's fill stock: where the quarry's surplus is tipped, for the berms' returns and raising, the
  // aprons still to grade and the fleet field's pads (each 36 m pad is graded and sintered on fill). A flat
  // 140 x 90 m of the zone near its gate, off every apron and road: about 50,000 m3 in 4 m heaps, a few
  // months of the quarry crews' surplus at the rate they dig (tools/machines/check.mjs).
  {
    const roadsLz = links.filter((q) => q.type === 'road' && q.id.startsWith('lz-'));
    const fits = (c) => {
      const poly = rect(c[0], c[1], 70, 45, 0);
      if (!clearOf(M, poly, { step: 15 }).ok || !poly.every((q) => inPoly(q, lzZone))) return false;
      if (ships.some((sh) => Math.abs(sh.pos[0] - c[0]) < 70 + 30 + 15 && Math.abs(sh.pos[1] - c[1]) < 45 + 30 + 15)) return false;
      if (roadsLz.some((q) => q.points.some((a, i) => i && polyDist(a, poly) < q.width_m / 2 + 12 || i && segD(c, q.points[i - 1], a) < 45 + q.width_m / 2 + 12))) return false;
      let lo = Infinity, hi = -Infinity;
      for (const [x, z] of polySamples(poly, 10)) { const h = G.at(x, z); lo = Math.min(lo, h); hi = Math.max(hi, h); }
      return hi - lo < 7 && g.workable(poly, 10);
    };
    let at = null;
    for (let r = 0; r <= 900 && !at; r += 20) for (let k = 0; k < (r ? Math.ceil(2 * Math.PI * r / 40) : 1) && !at; k++) {
      const a2 = k * 2 * Math.PI / Math.max(1, Math.ceil(2 * Math.PI * r / 40)), c = [r2(gateLz[0] + r * Math.cos(a2)), r2(gateLz[1] + r * Math.sin(a2))];
      if (fits(c)) at = c;
    }
    if (at) areas.push({ id: 'fill-stock', kind: 'stockpile', name: 'Fill stock', polygon: rect(at[0], at[1], 70, 45, 0), material: 'fill', district: 'landing-zone', height_m: 4,
      note: 'the quarry\'s surplus, tipped here for the zone\'s berms, aprons and the fleet field\'s pads; empty on the opening day' });
    else notes.push('no ground in the landing zone for its fill stock');
  }

  // fleet field: 100 spots beyond the zone, greedy from it outward
  const fleet = [];
  const farther = (s) => dist(s, toCore) > dist(lzC, toCore) - 150;
  const fpool = [];
  for (let x = C.fleet.region[0]; x <= C.fleet.region[2]; x += sp / 4) for (let z = C.fleet.region[1]; z <= C.fleet.region[3]; z += sp / 4) fpool.push([x, z]);
  // grown as connected fields: the next spot is the nearest acceptable one
  // beside a spot already taken (within 1.45 pitches), a new field only when none is
  const okSpots = fpool.filter((s) => !inPoly(s, lzZone) && polyDist(s, lzZone) >= 70 && farther(s) && coreD(s) >= RULES.lz_from_core_m + 200 && spotOk(s, 70, RULES.fleet_slope_deg[site]));
  while (fleet.length < RULES.fleet_spots) {
    const free = okSpots.filter((s) => fleet.every((f) => dist(f, s) >= sp - 1));
    if (!free.length) break;
    const beside = free.filter((s) => fleet.some((f) => dist(f, s) <= sp * 1.45));
    const pool = beside.length ? beside : free;
    pool.sort((a, b) => dist(a, lzC) - dist(b, lzC));
    fleet.push(pool[0].map(r2));
  }
  if (fleet.length < RULES.fleet_spots) notes.push(`only ${fleet.length} fleet spots found`);
  // The fleet road: from the zone's roads out to the first fleet spots, the pads the pavers sinter first (works2.mjs
  // takes the spots nearest the gate in turn), ending among the first six; the pavers, graders and Badgers that
  // work there drive it to the zone's charging point. Searched round the berms and the aprons.
  {
    const first = fleet.slice().sort((a, b) => dist(a, gateLz) - dist(b, gateLz)).slice(0, 6), fc = centroid(first);
    const endAt = first.slice().sort((a, b) => dist(a, fc) - dist(b, fc))[0];
    const zoneRoads = links.filter((q) => q.type === 'road' && q.id.startsWith('lz-'));
    let from = null, bd = Infinity;
    for (const l of zoneRoads) for (let i = 1; i < l.points.length; i++) {
      const a = l.points[i - 1], b = l.points[i], L0 = dist(a, b), n = Math.max(1, Math.ceil(L0 / 10));
      for (let k = 0; k <= n; k++) { const q = [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n], d = dist(q, endAt); if (d < bd && !offAprons(null)(q[0], q[1])) { bd = d; from = q.map(r2); } }
    }
    // (it ends 24 m short of the spot's 36 m pad, on the side it comes from: a pad is levelled to the mean of its
    // ground when it is built, and a road end within a join's length of it would be pulled to that height)
    const end = towards(endAt, from ?? gateLz, 42);
    const wall = (x, z) => offBerms(x, z) && dist([x, z], from) > 30 || offAprons(null)(x, z) || fleet.some((f) => Math.abs(x - f[0]) < 24 && Math.abs(z - f[1]) < 24);
    const path = from && route(G, M, pits, from, end, { box: C.box, hard: hardAt, wall, ...LONG_ROAD, pad: 500 });
    if (path) links.push(roadProfile(G, 'fleet-road', drivable(path, wall, [], 5), 10, { grade: 0.10, smooth: 40 }));
    else notes.push('no fleet road found from the zone to the first fleet spots');
  }
  const clusters = [];
  for (const s of fleet) {
    const near = clusters.filter((c) => c.some((q) => dist(q, s) <= sp * 1.45));
    if (!near.length) clusters.push([s]);
    else { near[0].push(s); for (const c of near.slice(1)) { near[0].push(...c); clusters.splice(clusters.indexOf(c), 1); } }
  }
  clusters.sort((a, b) => b.length - a.length);
  const fleetAreas = clusters.map((c) => {
    const poly = c.length >= 3 ? grow(hull(c), 60) : rect(...centroid(c), (c.length > 1 ? Math.abs(c[0][0] - c[1][0]) / 2 : 0) + 60, (c.length > 1 ? Math.abs(c[0][1] - c[1][1]) / 2 : 0) + 60, 0);
    // (Not an area of the site: the fleet field is open ground that ships' plots are registered on. The
    // ground the exhibit's crews work in it is given to them by tools/base/workareas.mjs, from their programs.)
    return poly;
  });

  // beacons: the town's gates (the plaza's outer corners, the avenue's far end),
  // the reserve's corners, the landing-zone gate and corners, the fleet field's
  // corners, then beside the first fleet spots.
  const fine = ([x, z]) => { const hs = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => g.h(x + a, z + b, 2)); return Math.atan((Math.max(...hs) - Math.min(...hs)) / 2) * 180 / Math.PI; };
  // (clear of anything already placed and of the 40 m squares the fleet pads will take)
  const freeAt = (q) => placements.every((o) => dist(o.pos, q) > 6) && fleet.every((f) => Math.abs(f[0] - q[0]) > 21 || Math.abs(f[1] - q[1]) > 21);
  const settle = (p, within, rMax = 40) => { for (let r = 0; r <= rMax; r += 4) for (let k = 0; k < (r ? 12 : 1); k++) { const q = [p[0] + r * Math.cos(k * Math.PI / 6), p[1] + r * Math.sin(k * Math.PI / 6)]; if (G.slope(q[0], q[1]) < 8 && fine(q) < 8 && M.foot(q[0], q[1]) > 20 && M.ice(q[0], q[1]) < -ICE_SETBACK_M - 5 && within.some((a) => inPoly(q, a)) && freeAt(q)) return q; } return null; };
  const outerU = C.core.plaza === 'end' ? T.plaza.u[1] - 3 : T.plaza.u[0] + 3;
  const farAv = C.core.plaza === 'end' ? T.avenue[0] + 3 : T.avenue[1] - 3;
  const avPoly = areas.find((a) => a.id === 'avenue').polygon;
  const beaconPlan = [
    ...[-1, 1].map((s) => ({ at: F.at(outerU, s * (T.plaza.v[1] - 3)), within: [Q.plaza], district: 'plaza', role: 'gate' })),
    ...[-1, 1].map((s) => ({ at: F.at(farAv, s * (TOWN.avenue_w / 2 + 2)), within: [avPoly], district: 'avenue', role: 'gate' })),
    ...[[0, 0], [1, 0], [1, 1], [0, 1]].map(([a, b]) => ({ at: F.at(T.reserve.u[a] + (a ? -2 : 2), T.reserve.v[b] + (b ? -2 : 2)), within: [reservePoly], district: 'reserve', role: 'stake', r: 8 })),
    ...[-1, 1].map((s) => ({ at: [gateLz[0] + across[0] * s * 22, gateLz[1] + across[1] * s * 22], within: [lzZone], district: 'landing-zone', role: 'gate', r: 160 })),
    ...extremes(grow(lzZone, -12)).map((p) => ({ at: p, within: [lzZone], district: 'landing-zone', role: 'corner', r: 90 })),
    ...extremes(grow(hull(fleet), 0)).map((p) => ({ at: p, within: fleetAreas, district: 'fleet-field', role: 'corner' })),
    ...fleet.slice(0, 30).map((s) => ({ at: [s[0] + 26, s[1]], within: fleetAreas, district: 'fleet-field', role: 'spot' })),
  ];
  let nb = 0;
  for (const b of beaconPlan) {
    if (nb >= man.beacon) break;
    const q = settle(b.at, b.within, b.r ?? 40);
    if (!q) { if (b.role !== 'spot') notes.push(`no ground for a ${b.role} beacon near ${b.at.map(Math.round)}`); continue; }
    add(`beacon-${++nb}`, 'beacon', q, 0, { district: b.district, role: b.role });
  }

  // ---------- cables: two-core aluminium DC (config.mjs EST.cable). The hubs talk at +-10 kV (20 kV
  // between the cores); a reactor feeder runs at the unit's 1 kV, a lamp circuit off a hub's 1 kV bus.
  // A core is the larger of the size that holds the loss at the rated load to 3% and the size whose heat
  // the backfill can carry away (qMax, W per metre of route); then the next standard size.
  // In the core the feeders run in a trench along the avenue's verge (1.2 m off the kerb).
  const CB = EST.cable, MV = EST.hub.mv_V, LV = EST.hub.lv_V;
  const qMax = 2 * Math.PI * CB.k_soil * CB.dT_K / Math.log(2 * CB.depth_m / CB.bundle_r_m);
  const coreSize = (I, L, volts, loss = CB.loss_max, least = volts >= MV ? CB.mv_min_mm2 : CB.lv_min_mm2) => {
    const byLoss = CB.al_ohm_m * 2 * L * I / (loss * volts) * 1e6, byHeat = 2 * CB.al_ohm_m * I * I / qMax * 1e6;
    const need = Math.max(byLoss, byHeat, least), core = CB.sizes_mm2.find((x) => x >= need);
    if (!core) throw new Error(`${site}: a cable needs ${Math.round(need)} mm2 a core`);
    return { core, by: need === least ? 'minimum' : need === byHeat ? 'heat' : 'loss' };
  };
  const cable = (id, from, pts, to, watts, volts, extra = {}) => {
    const full = [from.pos, ...pts, to.pos];
    let L = 0; for (let i = 1; i < full.length; i++) L += dist(full[i - 1], full[i]);
    const I = watts / volts, { core, by } = coreSize(I, L, volts);
    const lossW = I * I * CB.al_ohm_m * 2 * L / (core * 1e-6), area = 2 * core;
    const width = Math.max(0.02, Math.ceil(2 * Math.sqrt(area / Math.PI) + 4) / 1000);
    links.push({ id, type: 'cable', width_m: width, points: [{ placement: from.key }, ...pts.map((p) => [r2(p[0]), r2(p[1])]), { placement: to.key }],
      conductor: { material: 'aluminum', area_mm2: area, cores: 2, core_mm2: core, sized_by: by }, length_m: round(L), mass_kg: Math.round(L * area * 1e-6 * MATERIALS.aluminum.density),
      load_W: Math.round(watts), volts, current_A: +I.toFixed(1), loss: +(lossW / watts).toFixed(4), loss_W: Math.round(lossW), heat_W_m: +(lossW / L).toFixed(2), ...trenchOf(full, watts), ...extra });
  };
  // a cable over 50 kW is ploughed in, unless its line crosses ice-cemented
  // ground (no plough cuts it): then it runs on low posts, as the scene draws an untrenched cable
  function trenchOf(full, watts) {
    if (watts < 50000) return { trench: false };
    let n = 0, hard = 0;
    for (let i = 1; i < full.length; i++) { const L2 = dist(full[i - 1], full[i]); for (let t = 0; t < L2; t += 5) { n++; const x = full[i - 1][0] + (full[i][0] - full[i - 1][0]) * t / L2, z = full[i - 1][1] + (full[i][1] - full[i - 1][1]) * t / L2; const m = g.mat(x, z); if (m === 'ice_cemented' || m === 'ice') hard++; } }
    if (!hard) return { trench: true };
    if (hard / n > 0.1) return { trench: false, note: `on posts: ${Math.round(100 * hard / n)}% of its line is ice-cemented ground` };
    // ploughed in, except where it crosses ice-cemented ground: there it runs on posts
    const posts = [];
    let s0 = 0;
    for (let i = 1; i < full.length; i++) {
      const L2 = dist(full[i - 1], full[i]);
      for (let t = 0; t < L2; t += 5) {
        const x = full[i - 1][0] + (full[i][0] - full[i - 1][0]) * t / L2, z = full[i - 1][1] + (full[i][1] - full[i - 1][1]) * t / L2, m = g.mat(x, z);
        if (m === 'ice_cemented' || m === 'ice') { const at = Math.round(s0 + t); const last = posts.at(-1); if (last && at - last[1] <= 15) last[1] = at + 5; else posts.push([at, at + 5]); }
      }
      s0 += L2;
    }
    return { trench: true, posts, note: `ploughed in, but on posts for ${posts.reduce((a, q) => a + q[1] - q[0], 0)} m where it crosses ice-cemented ground (posts: metres along it)` };
  }
  const uvOf = (p) => { const dx = p[0] - F.a0[0], dz = p[1] - F.a0[1]; return [dx * F.d[0] + dz * F.d[1], dx * F.n[0] + dz * F.n[1]]; };
  const trenchV = TOWN.avenue_w / 2 + 1.2;
  const verge = (from, to) => {
    // from a hub out to its verge, along the verge, across if need be, to the other hub
    const [ua, va] = uvOf(from.pos), [ub, vb] = uvOf(to.pos), sa = Math.sign(va), sb2 = Math.sign(vb);
    const pts = [F.at(ua, sa * trenchV)];
    if (sa !== sb2) pts.push(F.at(ua, sb2 * trenchV));
    pts.push(F.at(ub, sb2 * trenchV));
    return pts;
  };
  const unitW = design('reactor-unit').s.perf.reactor_W, rW = reactors.length * unitW;
  if (rW > EST.hub.rating_W) notes.push(`the reactors' ${rW / 1e6} MW is more than one hub module takes`);
  reactors.forEach((r) => cable(`feed-${r.key}`, r, [], hubs.reactors, unitW, LV));
  const rRoad = links.find((l) => l.id === 'reactor-road').points;
  // into the town down a street to the avenue's verge, then along it to the main hub
  const [uMain, vMain] = uvOf(hubs.main.pos), sMain = Math.sign(vMain);
  const inTown = (e) => [F.at(e.u, sMain * trenchV), F.at(uMain, sMain * trenchV)];
  cable('trunk-reactors', hubs.reactors, [...rRoad.slice().reverse().slice(1), ...inTown(rEnd0)], hubs.main, rW, MV);
  const solarW = nArr * design('fold-array').s.perf.solar_W;
  // (rated for what the solar hub's converters can pass; the modules of a hub are joined by a short bus)
  cable('trunk-solar', hubs.solar, [...solPath.slice().reverse(), ...inTown(solEnd0)], hubs.main, Math.min(solarW, nSolarHub * EST.hub.rating_W), MV);
  // (each module joins the next one in toward the first, along the field's edge; a bus carries the modules beyond it)
  {
    const x0 = solarRow[0].pos[0], off = (q) => q.pos[0] - x0;
    for (const h of solarRow.slice(1)) {
      const side = Math.sign(off(h)), sameSide = solarRow.filter((q) => Math.sign(off(q)) === side);
      const parent = sameSide.filter((q) => Math.abs(off(q)) < Math.abs(off(h))).sort((a, b) => Math.abs(off(b)) - Math.abs(off(a)))[0] ?? solarRow[0];
      const beyond = sameSide.filter((q) => Math.abs(off(q)) >= Math.abs(off(h))).length;
      cable(`bus-${h.key}`, parent, [], h, beyond * EST.hub.rating_W, MV, { note: 'between two modules of the solar hub, along the field\'s edge' });
    }
  }
  const comp = man['data-centre'] * design('data-centre').s.perf.compute_W;
  // (a district's feeder is rated for its whole plant at nameplate and 10% over, for lamps, controls and keep-warm)
  const drawOf = (k) => { const { d, s: st } = design(k); return d.parts.filter((p) => p.type === 'motor').reduce((a, p) => a + p.power_w, 0) + st.perf.compute_W; };
  cable('feed-compute', hubs.main, verge(hubs.main, hubs.compute), hubs.compute, comp * 1.1, MV);
  const procW = ['regolith-intake', 'regolith-kiln', 'regolith-condenser', 'feed-bin', 'prop-electrolyser', 'prop-sabatier', 'prop-liquefier', 'tank-lox', 'tank-ch4'].reduce((a, k) => a + (man[k] || 0) * drawOf(k), 0);
  cable('feed-industry', hubs.main, verge(hubs.main, hubs.industry), hubs.industry, procW * 1.1, MV);
  cable('feed-vehicles', hubs.main, verge(hubs.main, hubs.vehicles), hubs.vehicles, man.depot * 400000, MV);
  for (const [k, w] of [['compute', comp * 1.1], ['industry', procW * 1.1], ['vehicles', man.depot * 400000]]) if (w > EST.hub.rating_W) notes.push(`hub-${k}: ${(w / 1e6).toFixed(2)} MW is more than one module takes`);
  // the lamps: one circuit each way along each verge from the main hub's 1 kV bus, in the feeder
  // trench; a plaza lamp is reached across the plaza from the verge
  {
    const lampW = design('lamp-post').s.perf.light_W ?? 60, groups = {};
    for (const lp of placements.filter((p) => p.file === 'lamp-post.json')) {
      const [u, v] = uvOf(lp.pos);
      (groups[`${v < 0 ? 'left' : 'right'}-${u < uMain ? 'a' : 'b'}`] ??= []).push({ lp, u, v });
    }
    for (const [key, list] of Object.entries(groups)) {
      list.sort((p, q) => Math.abs(p.u - uMain) - Math.abs(q.u - uMain));
      const sg = Math.sign(list[0].v), pts = [F.at(uMain, sMain * trenchV)], far = (x) => Math.abs(x.v) > trenchV + 4;
      if (sg !== sMain) pts.push(F.at(uMain, sg * trenchV));
      list.forEach((x, i) => {
        if (!far(x) || !list[i - 1] || !far(list[i - 1])) pts.push(F.at(x.u, sg * trenchV));
        if (far(x) && i < list.length - 1) pts.push(x.lp.pos);
      });
      cable(`light-${key}`, hubs.main, pts, list.at(-1).lp, list.length * lampW, LV, { trench: true, lamps: list.length, note: 'lamp circuit, in the feeder trench along the verge' });
    }
  }
  const lzRoad = links.find((l) => l.id === 'lz-road').points;
  // the landing-zone trunk and hub: half the pavers sintering at once (EST.paver_draw_W each)
  const paverW = Math.ceil(man.paver / 2) * EST.paver_draw_W, nLzHub = Math.ceil(paverW / EST.hub.rating_W);
  // (clear of every ship's apron and of the roads: a pad inside an apron stood up to 2.75 m off it)
  const lzWays = links.filter((l) => l.id === 'lz-road' || l.id === 'lz-spine');
  const offLz = (q) => ships.some((sh) => Math.max(Math.abs(q[0] - sh.pos[0]), Math.abs(q[1] - sh.pos[1])) < 30 + 14) ||
    lzWays.some((l) => l.points.some((a, i) => i && segD(q, l.points[i - 1], a) < l.width_m / 2 + 10));
  const lzHubC = hubSpot(towards(gateLz, lzC, 20), 0, [lzZone], offLz, 240, [3 * nLzHub + 2, 4]);
  const lzDir = Math.sign(lzC[0] - lzHubC[0]) || 1, lzHubPos = [r2(lzHubC[0] - lzDir * 3 * (nLzHub - 1)), lzHubC[1]];
  const lzRow = hubRow('hub-lz', lzHubPos, 0, nLzHub, lzDir, { district: 'landing-zone' });
  hubs.lz = lzRow[0];
  gradedList.push(graded(G, 'pad-hub-lz', 'platform', rect(lzHubC[0], lzHubC[1], 3 * nLzHub + 2, 4, 0), { fall: 0, extra: { district: 'landing-zone' } }));
  cable('trunk-lz', hubs.main, [...verge(hubs.main, { pos: core.gate }).slice(0, -1), ...lzRoad.slice(0, -1)], hubs.lz, paverW, MV);
  lzRow.slice(1).forEach((h, i) => cable(`bus-${h.key}`, lzRow[i], [], h, (nLzHub - 1 - i) * EST.hub.rating_W, MV, { trench: true, note: 'bus between the modules of one hub' }));
  // The pavers' charging point: battery banks beside the landing-zone hub, charged over the trunk and
  // charging the pavers that sinter the pads a few hundred metres off, instead of a 3.5 km drive to town
  // (a paver heats at about 600 kW and empties its battery in a quarter of an hour). Side by side on one
  // pad, a machine charges at either end of each.
  if (LZ_BANKS) {
    // (the pad holds the banks, a machine charging at either end of each and room to turn: 36 x 26 m)
    // (and on ground within a metre of the zone road's height nearest it: the pad is set level with that road, and
    // at Korolev a pad 5 m up on fill left no room to turn on it)
    const zoneProfiles = links.filter((q) => q.id === 'lz-road' || q.id === 'lz-spine').flatMap((q) => q.profile);
    const roadNear = (q) => zoneProfiles.reduce((best, p) => (dist(p, q) < dist(best, q) ? p : best));
    const nearHub = (q) => offLz(q) || Math.abs(q[0] - lzHubC[0]) < 3 * nLzHub + 2 + 18 && Math.abs(q[1] - lzHubC[1]) < 4 + 12 ||
      [[0, 0], [-14, -10], [14, -10], [14, 10], [-14, 10]].some(([dx, dz]) => Math.abs(G.at(q[0] + dx, q[1] + dz) - roadNear(q)[2]) > 1.2) || dist(roadNear(q), q) > 70 ||
      // (its edge 12 m or more off every zone road, beyond the join a platform holds a road to)
      lzWays.some((l) => l.points.some((a, i) => i && segD(q, l.points[i - 1], a) < l.width_m / 2 + 18 + 12));
    const bc = hubSpot(towards(lzHubC, lzC, 30), 0, [lzZone], nearHub, 400, [18, 3 * LZ_BANKS + 7]);
    // and a short road onto it from the nearest of the zone's roads (a platform's banks are no way on); the pad is
    // levelled to the zone road's height where the way leaves it, so that the way is level
    let from = null, bd = Infinity;
    for (const l of links.filter((q) => q.type === 'road' && (q.id === 'lz-road' || q.id === 'lz-spine'))) for (let i = 1; i < l.points.length; i++) {
      const a = l.points[i - 1], b = l.points[i], L0 = dist(a, b), n = Math.max(1, Math.ceil(L0 / 5));
      for (let k = 0; k <= n; k++) { const q = [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n], d = dist(q, bc); if (d < bd) { bd = d; from = q.map(r2); } }
    }
    const pad = graded(G, 'pad-lz-banks', 'platform', rect(bc[0], bc[1], 18, 3 * LZ_BANKS + 7, 0), { fall: 0, extra: { district: 'landing-zone', note: 'the pavers\' charging point, level with the zone road its way leaves' } });
    if (from) { const roadAt = links.filter((q) => q.id === 'lz-road' || q.id === 'lz-spine').map((q) => q.profile.reduce((best, p) => (dist(p, from) < dist(best, from) ? p : best))).sort((p, q) => dist(p, from) - dist(q, from))[0]; pad.plane = { origin: bc.map(r2), h0: round(roadAt?.[2] ?? G.at(from[0], from[1])), grad: [0, 0] }; pad.y = pad.polygon.map(() => pad.plane.h0); }
    gradedList.push(pad);
    if (from) links.push(roadProfile(G, 'lz-banks-way', [from, bc.map(r2)], 10, { grade: 0.08 }));
    for (let i = 0; i < LZ_BANKS; i++) {
      const b = add(`battery-lz-${i + 1}`, 'battery-bank', [bc[0], r2(bc[1] + (i - (LZ_BANKS - 1) / 2) * 6)], 0, { district: 'landing-zone', group: 'charging point' });
      cable(`feed-${b.key}`, hubs.lz, [], b, EST.paver_draw_W, LV, { trench: true, note: 'the charging point\'s feed from the landing-zone hub' });
    }
  }
  {
    const placedHubs = placements.filter((p) => p.file === 'power-hub.json' && p.stored !== 'spare').length;
    if (placedHubs !== man['power-hub']) notes.push(`${placedHubs} hub modules placed, ${man['power-hub']} installed in the manifest (config.mjs)`);
  }
  // the solar field's own wiring (not links): in each row, the arrays of one block on a row bus at
  // EST.field_V (1% loss, tapped evenly along it, so a third of the end current's loss), then a home run
  // along the field to that block's hub module (2%); each core the larger of the loss and heat sizes, as
  // for the links, 10 mm2 at least
  const field = { mass_kg: 0, loss_W: 0, length_m: 0 };
  {
    const rowsOf = {};
    for (const a of placements.filter((p) => p.file === 'fold-array.json')) {
      const m = solarRow.reduce((b, h, i) => (Math.abs(h.pos[0] - a.pos[0]) < Math.abs(solarRow[b].pos[0] - a.pos[0]) ? i : b), 0);
      (rowsOf[`${a.row}-${m}`] ??= { h: solarRow[m].pos, list: [] }).list.push(a);
    }
    const aW = design('fold-array').s.perf.solar_W, Vf = EST.field_V;
    for (const { h, list } of Object.values(rowsOf)) {
      const xs = list.map((a) => a.pos[0]), I = list.length * aW / Vf, x0 = Math.min(...xs), x1 = Math.max(...xs), Lb = x1 - x0;
      const xEnd = Math.abs(x0 - h[0]) < Math.abs(x1 - h[0]) ? x0 : x1, Lh = Math.abs(xEnd - h[0]) + Math.abs(list[0].pos[1] - h[1]);
      const cb = Lb > 0 ? coreSize(I, Lb, Vf, 3 * 0.01, 10).core : 0, ch = coreSize(I, Lh, Vf, 0.02, 10).core;
      field.mass_kg += 2 * (cb * Lb + ch * Lh) * 1e-6 * MATERIALS.aluminum.density;
      field.loss_W += I * I * CB.al_ohm_m * 2 * ((cb ? Lb / cb / 3 : 0) + Lh / ch) * 1e6;
      field.length_m += Lb + Lh;
    }
    Object.assign(field, { mass_kg: Math.round(field.mass_kg), loss_W: Math.round(field.loss_W), length_m: Math.round(field.length_m), at_W: Math.round(solarW), volts: Vf });
  }

  // ---------- pads that touch share one height, so no step is left where their banks meet
  levelTouching(gradedList, G);
  // ---------- the roads' vertical design, as one network through the heights of everything they meet
  profileNetwork(G, links, gradedList, { hard: hardAt });
  // A pad that stands on its own (a hub's, the charging point's) where a road comes to it is set level with that road
  // there, and the roads profiled again: a pad levelled to its own ground stood a metre off the road on fill over
  // ice-cemented ground at Korolev's reactor field.
  for (const pad of gradedList.filter((x) => x.kind === 'platform' && !x.on_floor && !x.levelled_with && x.plane)) {
    const c = centroid(pad.polygon), reach = Math.max(...pad.polygon.map((q) => dist(q, c))) + 12;
    let best = null;
    for (const l of links.filter((q) => q.type === 'road')) for (const q of l.profile) { const d = dist(q, c); if (d < reach && (!best || d < best.d)) best = { d, y: q[2] }; }
    if (best && Math.abs(best.y - pad.plane.h0) > 0.05) { pad.plane = { ...pad.plane, h0: round(best.y), grad: [0, 0] }; pad.y = pad.polygon.map(() => round(best.y)); pad.note = (pad.note ? pad.note + '; ' : '') + 'level with the road that comes to it'; }
  }
  for (const n of profileNetwork(G, links, gradedList, { hard: hardAt })) notes.push(n);

  let spoil = { surplus_m3: 0, to_berms_m3: 0, heaped_m3: 0 };
  // ---------- spoil: when the earthworks cut more than they fill, the rest is
  // tipped in a stockpile beside the quarry, on its side away from the town
  {
    const bal = gradedList.reduce((x, gr) => x + gr.fill_m3 - gr.cut_m3, 0) + links.filter((l) => l.type === 'road').reduce((x, l) => x + l.fill_m3 - l.cut_m3, 0);
    // the surplus first raises whole blast berms (hauled out on the landing-zone road), the smallest first;
    // a berm the surplus does not cover is raised from its own borrow ditch as before
    let surplus = Math.max(0, -bal), toBerms = 0;
    for (const b of berms.filter((x) => x.kind === 'blast').sort((x, y) => x.volume_m3 - y.volume_m3)) {
      if (surplus < b.volume_m3) continue;
      surplus -= b.volume_m3; toBerms += b.volume_m3;
      b.borrow = 'raised from the earthworks\' surplus cut (the solar field\'s trimmed bumps and the roads), hauled out from the town';
      b.from_spoil_m3 = b.volume_m3;
    }
    spoil = { surplus_m3: Math.round(Math.max(0, -bal)), to_berms_m3: Math.round(toBerms), heaped_m3: Math.round(surplus) };
    if (surplus > 200) {
      // loose (a quarter more than in the bank), at about 0.9 m3 a square metre in 4 m heaps as tools/mars/layout.mjs
      // lays them in rows, and half as much again for what the quarry crews tip here after the opening
      const need = 1.5 * surplus * 1.25 / 0.9;
      const qp = qb.poly, edges = qp.map((p, i) => [p, qp[(i + 1) % 4]]).sort((e1, e2) => dist(centroid(e2), yardIn) - dist(centroid(e1), yardIn));
      let placed = null;
      for (const [p, q] of edges) {
        const L2 = dist(p, q), out0 = [(p[0] + q[0]) / 2 - qc[0], (p[1] + q[1]) / 2 - qc[1]], ol = Math.hypot(...out0), o = [out0[0] / ol, out0[1] / ol];
        const depth = Math.max(24, Math.min(110, need / L2)), len = Math.min(L2, need / depth + 4);
        const a2 = towards(p, q, (L2 - len) / 2), b2 = towards(q, p, (L2 - len) / 2);
        const poly = [[a2[0] + o[0] * 6, a2[1] + o[1] * 6], [b2[0] + o[0] * 6, b2[1] + o[1] * 6], [b2[0] + o[0] * (6 + depth), b2[1] + o[1] * (6 + depth)], [a2[0] + o[0] * (6 + depth), a2[1] + o[1] * (6 + depth)]].map((v) => v.map(r2));
        if (!clearOf(M, poly, { step: 8 }).ok || overlapsPoly(poly, Q.outline) || overlapsPoly(poly, Q.reserve) || overlapsPoly(poly, sb.poly) || craterHit(poly, 1.0)) continue;
        placed = poly; break;
      }
      if (placed) areas.push({ id: 'stockpile-spoil', kind: 'stockpile', name: 'Spoil from the earthworks', polygon: placed, material: 'spoil', district: 'quarry' });
      else notes.push(`no ground beside the quarry for ${Math.round(surplus)} m3 of spoil`);
    }
  }

  // ---------- quantities
  const quantities = {
    district_floors: sum(gradedList.filter((x) => x.kind === 'district_floor' && x.district !== 'solar')),
    platforms: sum(gradedList.filter((x) => ['platform', 'plaza', 'sintered_floor'].includes(x.kind))),
    solar_floor: sum(gradedList.filter((x) => x.id === 'floor-solar')),
    aprons: sum(gradedList.filter((x) => x.kind === 'apron')),
    roads: links.filter((l) => l.type === 'road').reduce((a, l) => ({ cut_m3: a.cut_m3 + l.cut_m3, fill_m3: a.fill_m3 + l.fill_m3, area_m2: a.area_m2 + l.trim_m2, length_m: a.length_m + l.length_m }), { cut_m3: 0, fill_m3: 0, area_m2: 0, length_m: 0 }),
    blast_berms: { volume_m3: berms.filter((b) => b.kind === 'blast').reduce((a, b) => a + b.volume_m3, 0), length_m: berms.filter((b) => b.kind === 'blast').reduce((a, b) => a + b.length_m, 0) },
    reactor_pits: { volume_m3: gradedList.filter((x) => x.kind === 'reactor_pit').reduce((a, x) => a + x.cut_m3, 0), shield_m3: berms.filter((b) => b.kind === 'shield').reduce((a, b) => a + b.volume_m3, 0) },
    cables: { field, length_m: links.filter((l) => l.type === 'cable').reduce((a, l) => a + l.length_m, 0), mass_kg: links.filter((l) => l.type === 'cable').reduce((a, l) => a + l.mass_kg, 0),
      trench_m: links.filter((l) => l.type === 'cable' && l.trench).reduce((a, l) => a + l.length_m - (l.posts || []).reduce((b, q) => b + q[1] - q[0], 0), 0) },
  };
  return {
    site, concept: C.concept, rules: RULES, town: TOWN, core, hubs: Object.fromEntries(Object.entries(hubs).map(([k, v]) => [k, v.key])),
    placements, links, areas, graded: gradedList, berms, marks,
    landing: { centre: lzC, gate: gateLz.map(r2), spots: lzSpots.map((s) => s.map(r2)), mean_slope_deg: round(lzSpots.reduce((a, s) => a + meanSlope(G, s, 22), 0) / lzSpots.length), nearest_building_m: round(lzBest.near), fleet_spots: fleet },
    reactor_field: { centre: best.c, angle_deg: best.phiR, distance_from_core_m: Math.round(best.d) },
    quarry: { polygon: qb.poly, centre: qc, ground: qb.gp },
    solar: { polygon: sb.poly, rows, per_row: perRow, pitch_m: pitch, arrays: nArr, peak_W: Math.round(solarW),
      aisles: Array.from({ length: nAisles }, (_, k) => { const x = r2(sx - fw / 2 + arrLen * every * (k + 1) + AISLE_W * (k + 0.5)); return { x, from_z: r2(sz - fd / 2 - 21), to_z: r2(sz + fd / 2 + 21), width_m: AISLE_W }; }) },
    yard_slots: yardSlots, craters: pits.filter((c) => c.r >= 15), quantities, notes,
    spares, installed: man, spoil,
  };

}

/**
 * The town's floors and its plaza graded as one platform: one plane (falling at most 2 in 100, at the
 * height that balances cut and fill) under all of them, so that across a street or the avenue one
 * district's floor meets the next at the same height and the roads between lie on it. (Graded each on
 * its own plane, two floors either side of a street stood up to 2.7 m apart: no street joins that.)
 * Costs about 8,000 m3 of cut, used as the fill, at each site; the most any floor is cut or filled is 2.7 m.
 */
function townPlane(G, list) {
  const pts = [];
  for (const x of list) for (const [px, pz] of polySamples(x.polygon, 4)) pts.push([px, pz, G.at(px, pz)]);
  const n = pts.length;
  let mx = 0, mz = 0, mh = 0;
  for (const p of pts) { mx += p[0] / n; mz += p[1] / n; mh += p[2] / n; }
  let cxx = 0, czz = 0, cxz = 0, cxh = 0, czh = 0;
  for (const [x, z, h] of pts) { const dx = x - mx, dz = z - mz, dh = h - mh; cxx += dx * dx; czz += dz * dz; cxz += dx * dz; cxh += dx * dh; czh += dz * dh; }
  const det = cxx * czz - cxz * cxz;
  let gx = det ? (cxh * czz - czh * cxz) / det : 0, gz = det ? (czh * cxx - cxh * cxz) / det : 0;
  const fall = Math.hypot(gx, gz), maxFall = RULES.district_fall;
  if (fall > maxFall) { gx *= maxFall / fall; gz *= maxFall / fall; }
  const res = pts.map(([x, z, h]) => h - (gx * (x - mx) + gz * (z - mz))).sort((a, b) => a - b);
  const h0 = res[Math.floor(n / 2)];
  const at = (x, z) => h0 + gx * (x - mx) + gz * (z - mz);
  for (const x of list) {
    let cut = 0, fill = 0, worst = 0;
    for (const [px, pz] of polySamples(x.polygon, 4)) { const d = G.at(px, pz) - at(px, pz), e = Math.max(0, Math.abs(d) - x.tolerance_m); if (d > 0) cut += e * 16; else fill += e * 16; worst = Math.max(worst, Math.abs(d)); }
    Object.assign(x, { plane: { origin: [round(mx), round(mz)], h0: round(h0), grad: [+gx.toFixed(5), +gz.toFixed(5)] }, y: x.polygon.map(([px, pz]) => round(at(px, pz))),
      cut_m3: Math.round(cut), fill_m3: Math.round(fill), worst_m: round(worst), town_plane: true });
  }
}

/**
 * A level pad inside a floor that falls: set at the floor's height under its middle, so that the floor
 * meets it within the ground model's join (a hub pad 10 m across on a floor falling 8 in 100 is 0.4 m
 * off it at its edges) and a road that reaches both meets one height.
 */
function levelOn(pad, floor) {
  if (!floor) return pad;
  const c = centroid(pad.polygon), [ox, oz] = floor.plane.origin, [gx, gz] = floor.plane.grad, h = round(floor.plane.h0 + gx * (c[0] - ox) + gz * (c[1] - oz));
  return { ...pad, plane: { origin: c, h0: h, grad: [0, 0] }, y: pad.polygon.map(() => h), on_floor: floor.id, note: 'level, at the floor\'s height under its middle' };
}

/** Corners in the order that keeps a quad's first edge along u (as base.js reads a pad's turn). */
function orient(poly) { return poly; }

/**
 * Flat pads (platforms, sintered floors) whose rectangles with their banks
 * (3 m, as base.js grades them) touch are levelled to one height, the
 * area-weighted mean of their own, so the ground has no step where they meet.
 */
function levelTouching(list, G) {
  const flat = list.filter((x) => ['platform', 'sintered_floor'].includes(x.kind) && !x.on_floor);
  const grown = flat.map((x) => grow(x.polygon, 3 * Math.SQRT2 + 0.5));
  const parent = flat.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < flat.length; i++) for (let j = i + 1; j < flat.length; j++) if (overlapsPoly(grown[i], grown[j])) parent[find(i)] = find(j);
  const groups = new Map();
  flat.forEach((x, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(x); });
  for (const grp of groups.values()) {
    if (grp.length < 2) continue;
    const A = grp.reduce((a, x) => a + x.area_m2, 0), h = grp.reduce((a, x) => a + x.plane.h0 * x.area_m2, 0) / A;
    for (const x of grp) {
      const gp = gradePlane(G, x.polygon, { step: 2, maxFall: 0, tol: x.tolerance_m ?? 0 });
      const at = gp.heightAt(...gp.origin);
      x.plane = { origin: gp.origin, h0: round(h), grad: [0, 0] };
      x.y = x.polygon.map(() => round(h));
      // volumes against the shared height
      let cut = 0, fill = 0;
      for (const [px, pz] of polySamples(x.polygon, 2)) { const d = G.at(px, pz) - h; if (d > 0) cut += d * 4; else fill += -d * 4; }
      x.cut_m3 = Math.round(cut); x.fill_m3 = Math.round(fill); x.levelled_with = grp.filter((o) => o !== x).map((o) => o.id);
      void at;
    }
  }
}

const sum = (list) => list.reduce((a, g) => ({ cut_m3: a.cut_m3 + g.cut_m3, fill_m3: a.fill_m3 + g.fill_m3, area_m2: a.area_m2 + g.area_m2 }), { cut_m3: 0, fill_m3: 0, area_m2: 0 });
function nearestOnPoly(poly, p) {
  let best = null, bd = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], dx = b[0] - a[0], dz = b[1] - a[1], L = dx * dx + dz * dz;
    const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / L)) : 0;
    const q = [a[0] + t * dx, a[1] + t * dz], d = dist(q, p);
    if (d < bd) { bd = d; best = q; }
  }
  return best;
}
function segD([px, pz], [ax, az], [bx, bz]) {
  const dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz, t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / L)) : 0;
  return Math.hypot(px - ax - t * dx, pz - az - t * dz);
}
function towards(p, to, d) { const L = dist(p, to) || 1; return [r2(p[0] + (to[0] - p[0]) * d / L), r2(p[1] + (to[1] - p[1]) * d / L)]; }
function meanSlope(G, [x, z], r) {
  let s = 0, n = 0;
  for (let dz = -r; dz <= r; dz += r / 2) for (let dx = -r; dx <= r; dx += r / 2) { s += G.slope(x + dx, z + dz); n++; }
  return s / n;
}
function blastBerm(G, id, pts) {
  const { height_m, repose_deg } = RULES.berm;
  const base = 2 * height_m / Math.tan(repose_deg * Math.PI / 180);
  const L = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
  return { id, kind: 'blast', points: pts.map((p) => [r2(p[0]), r2(p[1])]), height_m, base_m: r2(base), length_m: Math.round(L),
    crest_y: pts.map(([x, z]) => round(G.at(x, z) + height_m)), volume_m3: Math.round(L * base * height_m / 2),
    borrow: 'cut from a 1 m deep ditch on the landing-zone side' };
}
/**
 * How the long roads are searched: on a 10 m lattice, any stretch of ground steeper than 6 in 100 heavily
 * penalised (the profile then has room for its vertical curves within the design grade, and little to cut
 * or fill), corners kept to within 4 m of the searched line.
 */
const LONG_ROAD = { cell: 10, maxGrade: 0.06, kGrade: 900, pad: 700, tol: 0.4 };
/** A road route: straight, bent round big craters and butte feet when needed. */
function routeTo(G, M, a, b, pits) {
  const pts = [a];
  const blocked = (p, q) => {
    for (let t = 0.02; t < 1; t += 0.02) {
      const x = p[0] + (q[0] - p[0]) * t, z = p[1] + (q[1] - p[1]) * t;
      if (M.foot(x, z) < 30 || M.ice(x, z) > -ICE_SETBACK_M || pits.some((c) => Math.hypot(c.x - x, c.z - z) < c.r * 1.3 && c.r >= 15)) return [x, z];
    }
    return null;
  };
  let cur = a;
  for (let k = 0; k < 6; k++) {
    const hit = blocked(cur, b);
    if (!hit) break;
    // step sideways from the obstacle, try both sides
    const dx = b[0] - cur[0], dz = b[1] - cur[1], L = Math.hypot(dx, dz), nx = -dz / L, nz = dx / L;
    let via = null;
    for (const off of [120, -120, 240, -240, 400, -400]) {
      const c = [hit[0] + nx * off, hit[1] + nz * off];
      if (!blocked(cur, c)) { via = c; break; }
    }
    if (!via) break;
    pts.push(via.map(r2)); cur = via;
  }
  pts.push(b.map(r2));
  return pts;
}
function hull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (const q of p.reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
function grow(poly, d) {
  const c = centroid(poly);
  return poly.map(([x, z]) => { const L = Math.hypot(x - c[0], z - c[1]) || 1; return [r2(x + (x - c[0]) / L * d), r2(z + (z - c[1]) / L * d)]; });
}
function extremes(poly) {
  const by = (f) => poly.slice().sort((a, b) => f(a) - f(b))[0];
  return [by((p) => p[0] + p[1]), by((p) => -p[0] + p[1]), by((p) => -p[0] - p[1]), by((p) => p[0] - p[1])];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fs.mkdirSync(OUT, { recursive: true });
  for (const site of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SITE)) {
    const t0 = Date.now();
    const L = await build(site);
    fs.writeFileSync(`${OUT}/layout-${site}.json`, JSON.stringify(L, null, 1));
    console.log(site, `${((Date.now() - t0) / 1000).toFixed(1)} s`, 'placements', L.placements.length, 'links', L.links.length, 'graded', L.graded.length,
      'lz', JSON.stringify(L.landing.centre), 'slope', L.landing.mean_slope_deg, 'near', L.landing.nearest_building_m, 'fleet', L.landing.fleet_spots.length,
      'reactors', JSON.stringify(L.reactor_field), 'solar', JSON.stringify(L.solar.polygon[0]), 'quarry', JSON.stringify(L.quarry.centre));
    console.log(' core', JSON.stringify({ a0: L.core.a0, phi: L.core.phi, length_m: L.core.length_m, avenue_m: L.core.avenue_m, view: L.core.view }));
    console.log(' quantities', JSON.stringify(L.quantities));
    if (L.notes.length) console.log(' notes', L.notes);
  }
}
