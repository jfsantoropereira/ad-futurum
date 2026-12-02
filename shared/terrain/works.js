// Worked ground: what the founder machines have done to a site, as part of its
// height model. Graded planes, roads, sintered slabs, pits, berms, shield
// rings, stockpile heaps and backfilled trenches, all from the site's layout
// (client/public/mars/{site}-layout.json, written by tools/mars/layout.mjs).
// Nothing here is placed by hand.
//
//   const works = createWorks(layout)
//   works.apply(x, z, cf, h, tag)   the ground at (x, z), given the natural ground h there as drawn on a
//                                   grid of cell cf. Leaves in tag.wk what lies on top (a SURFACE code,
//                                   0 on natural ground) and in tag.lift how far the ground was moved.
//   works.clear(x, z, r)            true where no stone of radius r may lie: on worked ground and under placements
//   works.keep(x, z)                metres to the nearest worked ground or placement (the ice cliff stands back by it)
//   works.paint(x, z, out)          what the surface painter needs: distances into each class of work
//   works.occupied(x0, z0, x1, z1)  whether any work reaches into the box
//
// How the ground is made. The works are applied in order, each to the ground
// the ones before it left:
//   plane    inside its outline the ground is the plane. Outside, the ground is
//            brought to within a slope of it: no higher than a cut bank rising
//            from the edge, no lower than a fill bank falling from it. Where
//            that leaves the ground as it was, the batter has ended.
//   road     the same about a line with a width: level across, following its
//            profile along, with a shallow ditch at the foot of a cut side.
//   berm     a bank along a line, added to the ground, and the borrow ditch
//            it was dug from; ring: a bank round a point with a gap, to a crest height.
//   pit      cut to a floor inside its outline, with walls rising from it
//            (benched for a quarry), and its ramp: a lane cut down from its top
//            at the ramp's grade, inside the pit or outside it, walled at the cut slope.
//   heap     tipped cones at the angle of repose, added to the ground.
//   trench   a slight crown of backfill along a line.
// Who wins where works overlap (the order they are applied in, workRank):
//   graded planes (floor, plaza, apron) first; roads over them, narrow before
//            wide, then the avenue (at a crossing the wider road runs through);
//            then platforms and slabs over all of them.
//   Where an earlier graded work comes near a later one it is brought to the
//   later one's height at the joining grade (JOIN_SLOPE, inside the roads' design
//   grade) over JOIN_LEN, then a bank. So a road meets a road, a floor, the plaza,
//   an apron or a platform at the same height with a short transition, as long as
//   the plan gave them the same height there: tools/base/layout2.mjs profiles
//   every road through the heights of the works it runs over or meets, in this order.
//   berms:   a road keeps its profile through a berm. The berm stops either side
//            of the carriageway with a cleared shoulder, its ends battered at the
//            angle of repose, and turns along the road on its sheltered side
//            (returns), so that the gap gives no straight line through.
//   pits:    a pit's ramp is the pit's: cut wherever it runs, inside the pit or
//            outside it, and its top is at the height of the road that ends there
//            (the road's last point), so road and ramp meet level.
// Banks against natural ground stand at the slopes the engine's soil holds
// (soil.js): fill at the angle of repose of loose soil, cuts at the face
// crusted regolith stands at. Where one worked surface meets another (a road
// at a floor, a platform on it) they join at a slope a machine drives over.
//
// Everything is plain double arithmetic and Math.sqrt, so every engine gives
// the same bits. A lookup goes through a grid of 16 m cells that lists, per
// cell, the works reaching into it: ground with no works near costs two
// comparisons, and the cost near works does not grow with their number.
import { smooth, lw } from './field.js';
import { sin, cos } from './math.js';

export const WORKS_REV = 2;
/** tan 34 deg: loose soil at rest. */
export const FILL_SLOPE = 0.6745085168424267;
/** tan 45 deg: the face a cut in crusted regolith stands at. */
export const CUT_SLOPE = 1;
/** Where worked ground meets worked ground: within the roads' design grade (tools/content/roadaudit.mjs holds them to 12 in 100). */
export const JOIN_SLOPE = 0.075;
const SOFT = 3;                 // metres outside a work over which the ground still counts as worked
const JOIN_LEN = 8;             // a join is a ramp for this far, then a bank
const JOIN_MORE = 12;           // a join may run this much further than a batter (and still inside what the grid lists)
const LISTED = 14;              // the grid lists a work in every cell within its reach and this much more
const DITCH_W = 1.6, DITCH_D = 0.25;
const CREST = 1;                // width of a bank's top, m
const BENCH_RISE = 2, BENCH_RUN = 1, BENCH_STEP = 2;   // a quarry face: 2 m up in 1 m, then a 2 m shelf
const GAP_CLEAR = 1.5;          // a berm stands back this far from a road's edge where the road goes through it
const RETURN_LEN = 14;          // and turns along the road for this far (its returns)
const RAMP_JOIN = 3;            // a road's end this near a ramp's top sets the ramp's height
export const PAINT_REACH = 8;   // how far outside a work the painter is told the distance to it

/** What lies on top of worked ground. Index = the code in tag.wk. */
export const SURFACES = ['', 'floor', 'plaza', 'apron', 'platform', 'slab', 'road', 'avenue', 'pit', 'quarry', 'berm', 'heap', 'backfill', 'fill', 'cut'];
const S = Object.fromEntries(SURFACES.map((n, i) => [n, i]));
/** The engine's material under each surface; '' = whatever the natural ground is. */
export const SURFACE_MATERIAL = ['', 'graded', 'graded', 'graded', 'graded', 'paved', 'graded', 'graded', 'graded', '', 'loose', 'loose', 'loose', 'loose', ''];

/** A tipped heap: a cone at the angle of repose whose top has slumped round. f = 1 at the middle, 0 at the foot. */
export const heapShape = (f) => (f <= 0 ? 0 : f - 0.25 * f * f);
/** Height of a benched face d metres out from the floor's edge. */
function benchWall(d) {
  const u = d / (BENCH_RUN + BENCH_STEP), i = Math.floor(u), f = (u - i) * (BENCH_RUN + BENCH_STEP);
  return BENCH_RISE * (i + (f < BENCH_RUN ? f / BENCH_RUN : 1));
}

const PLANE = 1, ROAD = 2, BERM = 3, RING = 4, PIT = 5, HEAP = 6, TRENCH = 7;
const TYPES = { plane: PLANE, road: ROAD, berm: BERM, ring: RING, pit: PIT, heap: HEAP, trench: TRENCH };
// The order the works are applied in, which is who wins where they overlap: broad graded ground
// (floors, plaza, aprons), then roads over it (narrow first, so the wider runs through where they
// cross; the avenue last), then what is laid on them (platforms, slabs), then banks, pits, heaps,
// trenches. Exported for the generator, which profiles every road through the heights of the works
// it crosses or meets, so that where one wins the other is already at its height.
const RANK = { floor: 0, plaza: 0, apron: 1, platform: 4, slab: 5 };
export const workRank = (w) => (w.t === 'plane' ? RANK[w.kind] ?? 4 : w.t === 'road' ? (w.kind === 'avenue' ? 3.5 : 2 + Math.min(0.9, w.w / 100))
  : w.t === 'berm' ? 6 : w.t === 'ring' ? 6 : w.t === 'pit' ? 7 : w.t === 'heap' ? 8 : 9);
const orderOf = workRank;
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz, t = l2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2)) : 0;
  return Math.sqrt((p[0] - a[0] - dx * t) * (p[0] - a[0] - dx * t) + (p[1] - a[1] - dz * t) * (p[1] - a[1] - dz * t));
};
/** Where segment ab crosses segment cd: [x, z, t along ab, u along cd], or null. */
function crossing(a, b, c, d) {
  const rx = b[0] - a[0], rz = b[1] - a[1], sx = d[0] - c[0], sz = d[1] - c[1], den = rx * sz - rz * sx;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c[0] - a[0]) * sz - (c[1] - a[1]) * sx) / den, u = ((c[0] - a[0]) * rz - (c[1] - a[1]) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [a[0] + rx * t, a[1] + rz * t, t, u] : null;
}
/**
 * The berms' returns where roads go through them, as more berms: from each side of the gap, along
 * the road on the berm's sheltered side (away from its borrow ditch, which is dug on the side the
 * blast comes from; both sides when it has none). Plain data in, plain data out, in a fixed order.
 */
function returnsOf(works) {
  const roads = works.filter((w) => w.t === 'road'), out = [];
  for (const b of works) {
    if (b.t !== 'berm' || !(b.pts?.length >= 2)) continue;
    const hb = b.base / 2;
    let k = 0;
    for (let i = 0; i + 1 < b.pts.length; i++) for (const r of roads) for (let j = 0; j + 1 < r.pts.length; j++) {
      const x = crossing(b.pts[i], b.pts[i + 1], r.pts[j], r.pts[j + 1]);
      if (!x) continue;
      const bl = Math.hypot(b.pts[i + 1][0] - b.pts[i][0], b.pts[i + 1][1] - b.pts[i][1]), rl = Math.hypot(r.pts[j + 1][0] - r.pts[j][0], r.pts[j + 1][1] - r.pts[j][1]);
      const vx = (b.pts[i + 1][0] - b.pts[i][0]) / bl, vz = (b.pts[i + 1][1] - b.pts[i][1]) / bl, ux = (r.pts[j + 1][0] - r.pts[j][0]) / rl, uz = (r.pts[j + 1][1] - r.pts[j][1]) / rl;
      // Normal of the berm toward its sheltered side (+1 = left of its direction, as segAt counts sides).
      const sides = b.ditch ? [-b.ditch[0]] : [1, -1];
      const across = Math.abs(vx * -uz + vz * ux) || 1, off = (r.w / 2 + GAP_CLEAR + hb) / across;
      for (const side of sides) {
        const nx = -vz * side, nz = vx * side, dir = ux * nx + uz * nz >= 0 ? 1 : -1;
        for (const e of [-1, 1]) {
          const p0 = [x[0] + vx * off * e, x[1] + vz * off * e];
          out.push({ t: 'berm', id: `${b.id}-return-${k++}`, pts: [p0, [p0[0] + ux * dir * RETURN_LEN, p0[1] + uz * dir * RETURN_LEN]], h: b.h, base: b.base, ret: true });
        }
      }
    }
  }
  return out;
}

/** A convex outline, counter-clockwise or not, as edges ready for distance questions. */
function outline(poly) {
  let area = 0;
  const n = poly.length;
  for (let i = 0; i < n; i++) { const a = poly[i], b = poly[(i + 1) % n]; area += a[0] * b[1] - b[0] * a[1]; }
  const pts = area < 0 ? poly.slice().reverse() : poly;
  const e = new Float64Array(n * 6);
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n], dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz;
    e.set([a[0], a[1], dx, dz, l2 > 0 ? 1 / l2 : 0, Math.sqrt(l2)], i * 6);
    x0 = Math.min(x0, a[0]); x1 = Math.max(x1, a[0]); z0 = Math.min(z0, a[1]); z1 = Math.max(z1, a[1]);
  }
  return { n, e, box: [x0, z0, x1, z1] };
}
// The last outline question's answer: signed distance (negative inside) and the nearest point of the edge.
let oD = 0, oX = 0, oZ = 0;
function outlineAt(o, x, z) {
  const { n, e } = o;
  let best = Infinity, bx = x, bz = z, inside = true, depth = Infinity;
  for (let i = 0; i < n; i++) {
    const k = i * 6, ax = e[k], az = e[k + 1], dx = e[k + 2], dz = e[k + 3], px = x - ax, pz = z - az;
    // (Positive on the inner side of a counter-clockwise edge.)
    const cross = dx * pz - dz * px;
    if (cross < 0) inside = false;
    else { const dd = cross / e[k + 5]; if (dd < depth) depth = dd; }
    let t = (px * dx + pz * dz) * e[k + 4];
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = ax + dx * t, qz = az + dz * t, d2 = (x - qx) * (x - qx) + (z - qz) * (z - qz);
    if (d2 < best) { best = d2; bx = qx; bz = qz; }
  }
  if (inside) { oD = -depth; oX = x; oZ = z; } else { oD = Math.sqrt(best); oX = bx; oZ = bz; }
  return oD;
}
// The last line question's answer: distance to the segment, how far along it (0..1) and which side (+1 left of its direction).
let sD = 0, sT = 0, sSide = 0, sRaw = 0;
function segAt(g, k, x, z) {
  const ax = g[k], az = g[k + 1], dx = g[k + 2], dz = g[k + 3], px = x - ax, pz = z - az;
  const raw = (px * dx + pz * dz) * g[k + 4], t = raw < 0 ? 0 : raw > 1 ? 1 : raw;
  const qx = px - dx * t, qz = pz - dz * t;
  sD = Math.sqrt(qx * qx + qz * qz); sT = t; sRaw = raw; sSide = dx * pz - dz * px >= 0 ? 1 : -1;
  return sD;
}
/** A line of points as segments: [ax, az, dx, dz, 1 / len^2, len, ya, yb] each. */
function segments(pts) {
  const g = new Float64Array(Math.max(0, pts.length - 1) * 8);
  let n = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz;
    if (!(l2 > 1e-8)) continue;
    g.set([a[0], a[1], dx, dz, 1 / l2, Math.sqrt(l2), a[2] ?? 0, b[2] ?? 0], n++ * 8);
  }
  return { g, n };
}

/**
 * layout: { works: [...], clear: [[x, z, rot, hx, hz], ...] } as data.js hands it over.
 * opts.cell: the grid's cell, m (16). Returns null when there is nothing to do.
 */
export function createWorks(layout, opts = {}) {
  // (The cell size changes what a lookup costs and nothing else: the tests make the grid with others and compare.)
  const CELL = opts.cell || 16;
  const given = layout?.works || [];
  const src = given.concat(returnsOf(given)).map((w, i) => ({ w, i })).sort((a, b) => orderOf(a.w) - orderOf(b.w) || a.i - b.i).map((o) => o.w);
  const clearRects = layout?.clear || [];
  if (!src.length && !clearRects.length) return null;

  // ---- each work, made ready
  const W = src.map((w) => {
    const o = { t: TYPES[w.t], id: w.id, kind: w.kind, reach: 0, lam: 1e9, surf: 0, parts: 1 };
    if (o.t === PLANE) {
      o.out = outline(w.poly); o.p = w.plane; o.reach = w.reach;
      o.surf = S[w.kind] || S.floor;
      const b = o.out.box;
      o.lam = 2 * Math.min(b[2] - b[0], b[3] - b[1]) + 8;
      o.dir = w.dir ?? 0;
    } else if (o.t === ROAD) {
      o.seg = segments(w.pts); o.hw = w.w / 2; o.reach = w.reach; o.parts = o.seg.n;
      o.surf = w.kind === 'avenue' ? S.avenue : S.road;
      o.lam = 2 * w.w + 8;
      o.ditch = w.kind === 'avenue' ? 0 : 1;
    } else if (o.t === BERM) {
      o.seg = segments(w.pts); o.h = w.h; o.hb = w.base / 2; o.parts = o.seg.n;
      o.dSide = w.ditch ? w.ditch[0] : 0; o.dDepth = w.ditch ? w.ditch[1] : 0; o.dWidth = w.ditch ? w.ditch[2] : 0;
      o.reach = o.hb + (o.dSide ? 1.5 + o.dWidth : 0) + 0.5;
      o.surf = S.berm; o.lam = 4 * o.hb + 4;
      // The roads that go through it or pass so near that its bank would reach their shoulder: their
      // segments near it, and their half widths. (A return beside a road that bends toward it is cut back too.)
      o.gaps = [];
      for (const r of src) {
        if (r.t !== 'road') continue;
        let hit = false;
        const reachR = o.hb + r.w / 2 + GAP_CLEAR;
        for (let i = 0; i + 1 < w.pts.length && !hit; i++) for (let j = 0; j + 1 < r.pts.length && !hit; j++) {
          const a = w.pts[i], b = w.pts[i + 1], c = r.pts[j], d = r.pts[j + 1];
          hit = !!crossing(a, b, c, d) || Math.min(segDist(a, c, d), segDist(b, c, d), segDist(c, a, b), segDist(d, a, b)) < reachR;
        }
        if (!hit) continue;
        const near = [];
        for (let j = 0; j + 1 < r.pts.length; j++) {
          let d = Infinity;
          for (const p of w.pts) d = Math.min(d, segDist(p, r.pts[j], r.pts[j + 1]));
          for (const p of [r.pts[j], r.pts[j + 1]]) for (let i = 0; i + 1 < w.pts.length; i++) d = Math.min(d, segDist(p, w.pts[i], w.pts[i + 1]));
          if (d < o.reach + r.w / 2 + 40 || crossing(w.pts[0], w.pts.at(-1), r.pts[j], r.pts[j + 1])) near.push([r.pts[j][0], r.pts[j][1]], [r.pts[j + 1][0], r.pts[j + 1][1]]);
        }
        o.gaps.push({ hw: r.w / 2, segs: near });
      }
    } else if (o.t === RING) {
      o.cx = w.c[0]; o.cz = w.c[1]; o.r = w.r; o.hb = w.base / 2; o.crest = w.crest; o.slope = w.h / (o.hb - CREST / 2);
      o.gx = w.gap ? w.gap[0] : 1; o.gz = w.gap ? w.gap[1] : 0; o.gc = w.gap ? w.gap[2] : 2;
      o.reach = o.r + o.hb + 4; o.surf = S.berm; o.lam = 2 * (o.r + o.hb);
    } else if (o.t === PIT) {
      o.out = outline(w.poly); o.floor = w.floor; o.bench = w.kind === 'quarry'; o.reach = w.reach; o.ramp = w.ramp ? w.ramp.slice() : null;
      o.surf = w.kind === 'quarry' ? S.quarry : S.pit;
      const b = o.out.box;
      o.lam = 2 * Math.min(b[2] - b[0], b[3] - b[1]) + 8;
      if (o.ramp) {
        // The ramp's top is where the road to it ends, at the road's height there.
        const r = o.ramp;
        let best = RAMP_JOIN;
        for (const q of src) {
          if (q.t !== 'road') continue;
          for (const e of [q.pts[0], q.pts[q.pts.length - 1]]) {
            const d = Math.hypot(e[0] - r[0], e[1] - r[1]);
            if (d <= best && Number.isFinite(e[2])) { best = d; r[4] = e[2]; }
          }
        }
        // Its lane: from the top down to the floor, and the box it and its walls may reach.
        o.rampLen = Math.max(0, (r[4] - o.floor) / r[5]);
        const ex = r[0] + r[2] * o.rampLen, ez = r[1] + r[3] * o.rampLen, side = r[6] + o.reach;
        o.rampBox = [Math.min(r[0], ex) - side, Math.min(r[1], ez) - side, Math.max(r[0], ex) + side, Math.max(r[1], ez) + side];
      }
    } else if (o.t === HEAP) {
      o.cones = Float64Array.from(w.cones.flat()); o.parts = w.cones.length; o.tone = w.kind === 'feed' ? 1 : w.kind === 'tailings' ? 2 : 0;
      let big = 0;
      for (const cn of w.cones) big = Math.max(big, cn[2]);
      o.surf = S.heap; o.lam = 2 * big + 4;
    } else if (o.t === TRENCH) {
      o.seg = segments(w.pts); o.hw = w.w / 2; o.crown = w.crown; o.reach = o.hw + 0.5; o.parts = o.seg.n;
      o.surf = S.backfill; o.lam = 6;
    }
    return o;
  });
  const clears = clearRects.map((r) => {
    const c = cos(r[2]), s = sin(r[2]);
    return { x: r[0], z: r[1], c, s, hx: r[3], hz: r[4], rad: Math.sqrt(r[3] * r[3] + r[4] * r[4]) };
  });

  // ---- the grids. An item is a work, or one segment or cone of it: work index * 4096 + part.
  // Two lists a cell: the items that can move the ground somewhere in it (what apply() walks), and the
  // wider set the painter, the stones and the kept ground ask about.
  let bx0 = Infinity, bz0 = Infinity, bx1 = -Infinity, bz1 = -Infinity;
  const boxes = [];                 // per item: [item, x0, z0, x1, z1 (its extent), distance(x, z) to it, reach for the ground, reach listed]
  W.forEach((o, wi) => {
    if (o.t === PIT && o.ramp) {
      const b = o.out.box, rb = o.rampBox;
      boxes.push([wi * 4096, Math.min(b[0], rb[0] + o.reach), Math.min(b[1], rb[1] + o.reach), Math.max(b[2], rb[2] - o.reach), Math.max(b[3], rb[3] - o.reach),
        (x, z) => Math.min(outlineAt(o.out, x, z), rampDist(o, x, z)), o.reach, o.reach + LISTED]);
    } else if (o.t === PLANE || o.t === PIT) {
      const b = o.out.box;
      boxes.push([wi * 4096, b[0], b[1], b[2], b[3], (x, z) => outlineAt(o.out, x, z), o.reach + (o.t === PLANE ? JOIN_MORE : 0), o.reach + LISTED]);
    } else if (o.t === ROAD || o.t === BERM || o.t === TRENCH) {
      const { g, n } = o.seg;
      const tight = o.t === ROAD ? o.hw + o.reach + JOIN_MORE + SOFT : o.t === BERM ? o.reach : o.hw + 0.5;
      const wide = (o.t === BERM ? o.reach : o.hw + o.reach) + LISTED + (o.t === ROAD ? SOFT : 0);
      for (let k = 0; k < n; k++) {
        const ax = g[k * 8], az = g[k * 8 + 1], ex = ax + g[k * 8 + 2], ez = az + g[k * 8 + 3];
        boxes.push([wi * 4096 + k, Math.min(ax, ex), Math.min(az, ez), Math.max(ax, ex), Math.max(az, ez), (x, z) => segAt(g, k * 8, x, z), tight, wide]);
      }
    } else if (o.t === RING) {
      boxes.push([wi * 4096, o.cx, o.cz, o.cx, o.cz, (x, z) => Math.sqrt((x - o.cx) * (x - o.cx) + (z - o.cz) * (z - o.cz)), o.r + o.hb + 3, o.reach + LISTED]);
    } else if (o.t === HEAP) {
      const c = o.cones;
      for (let k = 0; k < o.parts; k++) {
        const x = c[k * 4], z = c[k * 4 + 1];
        boxes.push([wi * 4096 + k, x, z, x, z, (px, pz) => Math.sqrt((px - x) * (px - x) + (pz - z) * (pz - z)), c[k * 4 + 2], c[k * 4 + 2] + LISTED]);
      }
    }
  });
  const grow = (x0, z0, x1, z1) => { bx0 = Math.min(bx0, x0); bz0 = Math.min(bz0, z0); bx1 = Math.max(bx1, x1); bz1 = Math.max(bz1, z1); };
  for (const b of boxes) grow(b[1] - b[7], b[2] - b[7], b[3] + b[7], b[4] + b[7]);
  for (const c of clears) grow(c.x - c.rad - 12, c.z - c.rad - 12, c.x + c.rad + 12, c.z + c.rad + 12);
  const gx0 = Math.floor(bx0 / CELL), gz0 = Math.floor(bz0 / CELL), nx = Math.max(1, Math.floor(bx1 / CELL) - gx0 + 1), nz = Math.max(1, Math.floor(bz1 / CELL) - gz0 + 1);
  const HALF = CELL * Math.SQRT1_2;
  function build(list, cellsOf) {
    const count = new Int32Array(nx * nz + 1), hits = [];
    list.forEach((b, bi) => cellsOf(b, (c) => { count[c + 1]++; hits.push(c, bi); }));
    for (let i = 0; i < nx * nz; i++) count[i + 1] += count[i];
    const at = count.slice(0, nx * nz), items = new Int32Array(hits.length / 2);
    // (Items go in in the order of `list`, which is the order the works are applied in.)
    for (let i = 0; i < hits.length; i += 2) items[at[hits[i]]++] = hits[i + 1];
    return { start: count, items };
  }
  const cellsIn = (x0, z0, x1, z1, fn) => {
    const i0 = Math.max(0, Math.floor(x0 / CELL) - gx0), i1 = Math.min(nx - 1, Math.floor(x1 / CELL) - gx0);
    const j0 = Math.max(0, Math.floor(z0 / CELL) - gz0), j1 = Math.min(nz - 1, Math.floor(z1 / CELL) - gz0);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) fn(j * nx + i, (gx0 + i + 0.5) * CELL, (gz0 + j + 0.5) * CELL);
  };
  // A cell lists an item when the item comes within its reach of any point of the cell (measured from the cell's middle).
  const listed = (k) => build(boxes, (b, add) => cellsIn(b[1] - b[k], b[2] - b[k], b[3] + b[k], b[4] + b[k], (c, mx, mz) => { if (b[5](mx, mz) <= b[k] + HALF) add(c); }));
  const near = listed(6), wide = listed(7);
  const gItems = Int32Array.from(near.items, (bi) => boxes[bi][0]), gStart = near.start;
  // A cell is 16 m and a work's reach a few metres: most of what a cell lists cannot touch a given point
  // of it. Each entry's own box (its extent and its reach) says so in four comparisons.
  const gBox = near.items, bX0 = Float64Array.from(boxes, (b) => b[1] - b[6]), bZ0 = Float64Array.from(boxes, (b) => b[2] - b[6]), bX1 = Float64Array.from(boxes, (b) => b[3] + b[6]), bZ1 = Float64Array.from(boxes, (b) => b[4] + b[6]);
  const within = (q, x, z) => { const b = gBox[q]; return x >= bX0[b] && x <= bX1[b] && z >= bZ0[b] && z <= bZ1[b]; };
  const anyWithin = (i, j, x, z) => { for (let q = i; q < j; q++) if (within(q, x, z)) return true; return false; };
  const wItems = Int32Array.from(wide.items, (bi) => boxes[bi][0]), wStart = wide.start;
  const cgrid = build(clears, (c, add) => cellsIn(c.x - c.rad - 12, c.z - c.rad - 12, c.x + c.rad + 12, c.z + c.rad + 12, (k) => add(k)));
  const cStart = cgrid.start, cItems = cgrid.items;
  const cellOf = (x, z) => {
    const i = Math.floor(x / CELL) - gx0, j = Math.floor(z / CELL) - gz0;
    return i < 0 || j < 0 || i >= nx || j >= nz ? -1 : j * nx + i;
  };

  // ---- a road at a point: how far from its line, the line's height there, and the nearest point of its edge.
  // Where two of its segments are about as near (the inside of a bend), their heights are mixed, so the
  // height does not jump across the bisector.
  let rD = 0, rY = 0, rX = 0, rZ = 0;
  function lineAt(o, list, a, b, x, z) {
    const g = o.seg.g;
    let d = Infinity, cx = x, cz = z;
    for (let i = a; i < b; i++) {
      if (!within(i, x, z)) continue;
      const k = (list[i] & 4095) * 8, dd = segAt(g, k, x, z);
      if (dd < d) { d = dd; cx = g[k] + g[k + 2] * sT; cz = g[k + 1] + g[k + 3] * sT; }
    }
    let sw = 0, sy = 0;
    const last = o.seg.n - 1;
    for (let i = a; i < b; i++) {
      if (!within(i, x, z)) continue;
      const j = list[i] & 4095, k = j * 8, dd = segAt(g, k, x, z), u = 1 - (dd - d) / SOFT;
      if (u <= 0) continue;
      const wgt = u * u;
      // Each segment's height carried on past its ends at its own grade (not held at its end point), except at
      // the road's own two ends: where two meet, the mix of their heights then follows the profile and does
      // not sag or hump round every point of it.
      const tt = j === 0 && sRaw < 0 ? 0 : j === last && sRaw > 1 ? 1 : sRaw;
      sw += wgt; sy += wgt * (g[k + 6] + (g[k + 7] - g[k + 6]) * tt);
    }
    rD = d; rY = sy / sw;
    if (d > o.hw) { const f = o.hw / d; rX = cx + (x - cx) * f; rZ = cz + (z - cz) * f; } else { rX = x; rZ = z; }
  }
  // A plane or a road at a point: tD metres outside it (0 or less inside), tT its height at the nearest
  // point of it, (tX, tZ) that point.
  let tD = 0, tT = 0, tX = 0, tZ = 0;
  function targetAt(o, list, a, b, x, z) {
    if (o.t === PLANE) {
      tD = outlineAt(o.out, x, z); tX = oX; tZ = oZ;
      const p = o.p;
      tT = p[2] + p[3] * (oX - p[0]) + p[4] * (oZ - p[1]);
    } else { lineAt(o, list, a, b, x, z); tD = rD - o.hw; tT = rY; tX = rX; tZ = rZ; }
  }
  // A bound that holds out to six tenths of its reach lets go over the rest of it.
  // (It is seldom still holding there: a work's reach is measured from how far off the ground its edge is.)
  const loosen = (sd, reach) => { const t = (sd - 0.6 * reach) / (0.4 * reach); return t <= 0 ? 0 : 8 * t * t; };
  // How far a surface may stand off a later work d metres from it: the joining slope for the first
  // JOIN_LEN metres, a bank's slope beyond (two surfaces a metre or two apart in height cannot meet at a ramp).
  const joinRise = (d, bank) => (d < JOIN_LEN ? JOIN_SLOPE * d : JOIN_SLOPE * JOIN_LEN + bank * (d - JOIN_LEN));
  /**
   * The designed surface at a point of the graded ground: the plane or road that lies on top there,
   * brought to within the joining slope of every later work beside it. `force`: a work to count as
   * containing the point (a point of its own edge). nat: the natural ground, for works not wholly in
   * the mesh at this cell size. Leaves dTop (the work on top, -1 if the point is on none) and returns the height.
   */
  let dTop = -1;
  function designed(x, z, force, nat, cf) {
    dTop = -1;
    const c = cellOf(x, z);
    if (c < 0) return nat;
    let h = nat;
    for (let i = gStart[c], end = gStart[c + 1]; i < end;) {
      const wi = gItems[i] >> 12, o = W[wi];
      if (o.t > ROAD) break;
      let j = i + 1;
      while (j < end && gItems[j] >> 12 === wi) j++;
      const wl = wi === force || anyWithin(i, j, x, z) ? lw(o.lam, cf) : 0;
      if (wl > 0) {
        targetAt(o, gItems, i, j, x, z);
        const T = wl < 1 ? nat + (tT - nat) * wl : tT;
        if (tD <= 0 || wi === force) { h = T; dTop = wi; }
        else if (dTop >= 0 && tD < o.reach + JOIN_MORE) {
          const m = loosen(tD, o.reach + JOIN_MORE), lo = T - joinRise(tD, FILL_SLOPE) - m, hi = T + joinRise(tD, CUT_SLOPE) + m;
          h = h < lo ? lo : h > hi ? hi : h;
        }
      }
      i = j;
    }
    return h;
  }
  function rampFloor(o, x, z) {
    const r = o.ramp;
    if (!r) return o.floor;
    // Down from r[0..1] along (r[2], r[3]) at grade r[5], 2 r[6] wide; beside the lane it falls to the floor at the cut slope.
    const px = x - r[0], pz = z - r[1], s = px * r[2] + pz * r[3], t = Math.abs(-px * r[3] + pz * r[2]);
    const y = r[4] - r[5] * Math.max(0, s) - Math.max(0, t - r[6]) * CUT_SLOPE;
    return y > o.floor ? y : o.floor;
  }
  /**
   * The ramp's own cut, wherever it lies (outside the pit as much as in it): the lane at its grade,
   * walled at the cut slope beside it, and closed at the cut slope behind its top and beyond its foot.
   */
  function rampCut(o, x, z) {
    const r = o.ramp, px = x - r[0], pz = z - r[1], s = px * r[2] + pz * r[3], t = Math.abs(-px * r[3] + pz * r[2]);
    const lane = s <= 0 ? r[4] : s >= o.rampLen ? o.floor : r[4] - r[5] * s;
    return lane + (Math.max(0, t - r[6]) + Math.max(0, -s) + Math.max(0, s - o.rampLen)) * CUT_SLOPE;
  }
  /** Metres from the ramp's lane (0 on it), for the grid. */
  function rampDist(o, x, z) {
    const r = o.ramp, px = x - r[0], pz = z - r[1], s = px * r[2] + pz * r[3], t = Math.abs(-px * r[3] + pz * r[2]);
    const ds = s < 0 ? -s : s > o.rampLen ? s - o.rampLen : 0, dt = Math.max(0, t - r[6]);
    return Math.sqrt(ds * ds + dt * dt);
  }

  /**
   * The ground at (x, z) with the works on it. h: the natural ground there on a grid of cell cf.
   * tag.wk: what lies on top (SURFACES), tag.lift: metres the ground was raised (+) or cut (-).
   */
  function apply(x, z, cf, h, tag) {
    tag.wk = 0; tag.lift = 0;
    if (x < bx0 || x > bx1 || z < bz0 || z > bz1) return h;
    const c = cellOf(x, z);
    if (c < 0) return h;
    const end = gStart[c + 1];
    let i = gStart[c];
    if (i === end) return h;
    const h0 = h;
    let worked = 0, surf = 0;
    // The graded ground first. On it, the designed surface. Off it, the ground is brought within a
    // bank's slope of the designed surface at the nearest point of each work in reach.
    if (W[gItems[i] >> 12].t <= ROAD) {
      h = designed(x, z, -1, h0, cf);
      if (dTop >= 0) { worked = 1; if (lw(W[dTop].lam, cf) >= 1) surf = W[dTop].surf; }
      else {
        let lo = -Infinity, hi = Infinity, near = Infinity, next = Infinity, ditch = 0, edge = 0;
        for (let q = i; q < end;) {
          const wi = gItems[q] >> 12, o = W[wi];
          if (o.t > ROAD) break;
          let j = q + 1;
          while (j < end && gItems[j] >> 12 === wi) j++;
          if (anyWithin(q, j, x, z) && lw(o.lam, cf) > 0) {
            targetAt(o, gItems, q, j, x, z);
            const sd = tD;
            if (sd < near) { next = near; near = sd; } else if (sd < next) next = sd;
            if (sd < o.reach) {
              const E = designed(tX, tZ, wi, h0, cf), m = loosen(sd, o.reach), l = E - FILL_SLOPE * sd - m, u = E + CUT_SLOPE * sd + m;
              if (l > lo) lo = l;
              if (u < hi) hi = u;
              if (sd === near) { ditch = o.t === ROAD && o.ditch ? 1 : 0; edge = l; }
            }
          }
          q = j;
        }
        if (hi < Infinity) {
          let hn = lo > hi ? (lo + hi) / 2 : h < lo ? lo : h > hi ? hi : h;
          if (ditch && near < DITCH_W) {
            // A shallow ditch at a road's edge, wherever the ground beside it is not an embankment and no other work is at hand.
            const tri = 1 - Math.abs(2 * near / DITCH_W - 1);
            hn -= DITCH_D * tri * smooth(-0.3, 0, h0 - edge) * smooth(DITCH_W, DITCH_W + SOFT, next) * lw(2 * DITCH_W, cf);
          }
          h = hn;
        }
        if (near < SOFT) worked = smooth(SOFT, 0, near);
      }
    }
    while (i < end) {
      const wi = gItems[i] >> 12, o = W[wi];
      let j = i + 1;
      while (j < end && gItems[j] >> 12 === wi) j++;
      const wl = o.t <= ROAD || !anyWithin(i, j, x, z) ? 0 : lw(o.lam, cf);
      if (wl > 0) switch (o.t) {
        case BERM: {
          const g = o.seg.g, hb = o.hb;
          let up = 0, down = 0;
          for (let q = i; q < j; q++) {
            const k = (gItems[q] & 4095) * 8, d = segAt(g, k, x, z);
            if (d < hb) { const v = o.h * Math.min(1, (hb - d) / (hb - CREST / 2)); if (v > up) up = v; }
            else if (o.dSide && sSide === o.dSide && sRaw > 0 && sRaw < 1) {
              // The borrow ditch: flat-bottomed, banked at the fill slope, run out toward the berm's ends.
              const a = d - hb - 1.5, e = Math.min(a, o.dWidth - a) * FILL_SLOPE, endT = Math.min(sRaw, 1 - sRaw) * g[k + 5] / 8;
              const v = Math.min(o.dDepth, e > 0 ? e : 0) * Math.min(1, endT);
              if (v > down) down = v;
            }
          }
          // Where a road goes through: nothing on the carriageway and its shoulder, the ends battered.
          for (const gp of o.gaps) {
            if (up <= 0 && down <= 0) break;
            const sg = gp.segs;
            let dr = Infinity;
            for (let q = 0; q < sg.length; q += 2) { const dd = segDist([x, z], sg[q], sg[q + 1]); if (dd < dr) dr = dd; }
            const room = dr - gp.hw - GAP_CLEAR;
            const capUp = room <= 0 ? 0 : room * FILL_SLOPE, capDown = room <= 0 ? 0 : room * FILL_SLOPE;
            if (up > capUp) up = capUp;
            if (down > capDown) down = capDown;
          }
          h += (up - down) * wl;
          if (up > 0.05 && wl >= 1) surf = S.berm;
          else if (down > 0.05 && wl >= 1) surf = S.cut;
          if (up > 0) worked = Math.max(worked, wl * Math.min(1, up * 4));
          break;
        }
        case RING: {
          const dx = x - o.cx, dz = z - o.cz, r = Math.sqrt(dx * dx + dz * dz), a = Math.abs(r - o.r);
          if (a >= o.hb + 3) break;
          // Open toward the gap: the bank runs out over the last tenth of a turn before it.
          const cosang = r > 1e-6 ? (dx * o.gx + dz * o.gz) / r : 1, open = smooth(o.gc + 0.07, o.gc - 0.05, cosang);
          const T = o.crest - o.slope * Math.max(0, a - CREST / 2);
          if (T > h && open > 0) {
            const up = (T - h) * open * wl;
            h += up;
            if (up > 0.05 && wl >= 1) surf = S.berm;
            worked = Math.max(worked, wl * Math.min(1, up * 4));
          }
          break;
        }
        case PIT: {
          const sd = outlineAt(o.out, x, z);
          // (the ramp's cut reaches as far from its lane as the pit's walls reach from its outline, and no further:
          // that is what the grid lists it for)
          const lane = o.ramp && rampDist(o, x, z) < o.reach ? rampCut(o, x, z) : Infinity;
          if (sd >= o.reach && !(lane < h)) break;
          let T = sd >= o.reach ? Infinity : rampFloor(o, oX, oZ) + (sd <= 0 ? 0 : o.bench ? benchWall(sd) : sd * CUT_SLOPE);
          const onRamp = lane < T;
          if (onRamp) T = lane;
          if (T < h) {
            h += (T - h) * wl;
            // (A wall that is still above the ground as it lay is the bank's own soil, cut back.)
            if (wl >= 1) surf = sd <= 0 || (onRamp && rampDist(o, x, z) <= 0) ? o.surf : h > h0 + 0.05 ? S.berm : S.cut;
          } else if (sd <= 0 && wl >= 1) surf = o.surf;
          if (sd <= 0 || (onRamp && rampDist(o, x, z) <= 0)) worked = Math.max(worked, wl);
          break;
        }
        case HEAP: {
          const cn = o.cones;
          let up = 0;
          for (let q = i; q < j; q++) {
            const k = (gItems[q] & 4095) * 4, dx = x - cn[k], dz = z - cn[k + 1], d = Math.sqrt(dx * dx + dz * dz);
            if (d < cn[k + 2]) { const v = cn[k + 3] * heapShape(1 - d / cn[k + 2]); if (v > up) up = v; }
          }
          if (up > 0) { h += up * wl; if (up > 0.05 && wl >= 1) surf = S.heap; }
          break;
        }
        case TRENCH: {
          let d = Infinity;
          const g = o.seg.g;
          for (let q = i; q < j; q++) { const dd = segAt(g, (gItems[q] & 4095) * 8, x, z); if (dd < d) d = dd; }
          // (A trench under a road or a slab was closed and graded over: a line of paint there, no crown.)
          if (d < o.hw && worked < 1) { h += o.crown * smooth(o.hw, 0, d) * (1 - worked) * wl; if (!surf && wl >= 1) surf = S.backfill; }
          break;
        }
      }
      i = j;
    }
    const lift = h - h0;
    if (!surf && (lift > 0.03 || lift < -0.03)) surf = lift > 0 ? S.fill : S.cut;
    tag.wk = surf; tag.lift = lift;
    return h;
  }

  /** Distance from (x, z) to the footprint of work o (negative inside); parts a..b of the cell's list. */
  function footAt(o, list, a, b, x, z) {
    switch (o.t) {
      case PLANE: return outlineAt(o.out, x, z);
      case PIT: return o.ramp ? Math.min(outlineAt(o.out, x, z), rampDist(o, x, z)) : outlineAt(o.out, x, z);
      case ROAD: case TRENCH: case BERM: {
        let d = Infinity;
        for (let i = a; i < b; i++) { const dd = segAt(o.seg.g, (list[i] & 4095) * 8, x, z); if (dd < d) d = dd; }
        return d - (o.t === BERM ? o.hb : o.hw);
      }
      case RING: { const dx = x - o.cx, dz = z - o.cz; return Math.abs(Math.sqrt(dx * dx + dz * dz) - o.r) - o.hb; }
      case HEAP: {
        let d = Infinity;
        for (let i = a; i < b; i++) { const k = (list[i] & 4095) * 4, dx = x - o.cones[k], dz = z - o.cones[k + 1], dd = Math.sqrt(dx * dx + dz * dz) - o.cones[k + 2]; if (dd < d) d = dd; }
        return d;
      }
    }
    return Infinity;
  }
  const rectAt = (c, x, z) => {
    const dx = x - c.x, dz = z - c.z, u = Math.abs(dx * c.c - dz * c.s) - c.hx, v = Math.abs(dx * c.s + dz * c.c) - c.hz;
    return u > 0 || v > 0 ? Math.sqrt(Math.max(u, 0) * Math.max(u, 0) + Math.max(v, 0) * Math.max(v, 0)) : Math.max(u, v);
  };

  /** True where a stone of radius r may not lie: on any work's footprint, within a metre of it, or under a placement. */
  function clear(x, z, r = 0) {
    if (x < bx0 || x > bx1 || z < bz0 || z > bz1) return false;
    const c = cellOf(x, z);
    if (c < 0) return false;
    const m = Math.min(r, PAINT_REACH - 1) + 1;
    for (let i = wStart[c], end = wStart[c + 1]; i < end;) {
      const wi = wItems[i] >> 12;
      let j = i + 1;
      while (j < end && wItems[j] >> 12 === wi) j++;
      if (footAt(W[wi], wItems, i, j, x, z) < m) return true;
      i = j;
    }
    for (let i = cStart[c], end = cStart[c + 1]; i < end; i++) if (rectAt(clears[cItems[i]], x, z) < Math.min(r, 10) + 0.6) return true;
    return false;
  }

  // ---- metres to the nearest work or placement, from a grid of 32 m cells filled in as asked.
  const KC = 32, kx0 = Math.floor(bx0 / KC) - 12, kz0 = Math.floor(bz0 / KC) - 12, knx = Math.floor(bx1 / KC) - kx0 + 13, knz = Math.floor(bz1 / KC) - kz0 + 13;
  const kept = new Float32Array(knx * knz).fill(NaN);
  const whole = W.map((o) => (o.seg ? Int32Array.from({ length: o.seg.n }, (_, k) => k) : o.cones ? Int32Array.from({ length: o.parts }, (_, k) => k) : new Int32Array(1)));
  const wbox = W.map((o, wi) => { let b = null; for (const q of boxes) if (q[0] >> 12 === wi) b = b ? [Math.min(b[0], q[1] - q[7]), Math.min(b[1], q[2] - q[7]), Math.max(b[2], q[3] + q[7]), Math.max(b[3], q[4] + q[7])] : [q[1] - q[7], q[2] - q[7], q[3] + q[7], q[4] + q[7]]; return b; });
  function keepNode(i, j) {
    const o = j * knx + i;
    let d = kept[o];
    if (d === d) return d;
    const x = (kx0 + i) * KC, z = (kz0 + j) * KC;
    d = 400;
    for (let k = 0; k < W.length; k++) {
      const b = wbox[k];
      // (The boxes are already wider than the works: a work further than d from its box is further than d.)
      if (!b || x < b[0] - d || x > b[2] + d || z < b[1] - d || z > b[3] + d) continue;
      const f = footAt(W[k], whole[k], 0, whole[k].length, x, z);
      if (f < d) d = f;
    }
    for (const c of clears) { if (Math.abs(x - c.x) > d + c.rad || Math.abs(z - c.z) > d + c.rad) continue; const f = rectAt(c, x, z); if (f < d) d = f; }
    return (kept[o] = d);
  }
  /** Metres from (x, z) to the nearest worked ground or placement, 400 at most. Continuous; good to a few metres. */
  function keep(x, z) {
    const fx = x / KC - kx0, fz = z / KC - kz0, i = Math.floor(fx), j = Math.floor(fz);
    if (i < 0 || j < 0 || i >= knx - 1 || j >= knz - 1) return 400;
    const ax = fx - i, az = fz - j;
    return (keepNode(i, j) * (1 - ax) + keepNode(i + 1, j) * ax) * (1 - az) + (keepNode(i, j + 1) * (1 - ax) + keepNode(i + 1, j + 1) * ax) * az;
  }

  /**
   * For the painter. out: Float32Array(8):
   *   0 metres inside graded ground (floor, plaza, apron), negative outside, down to -PAINT_REACH
   *   1 metres inside a road, from its edge
   *   2 metres inside what is laid or cut (platform, slab, pit floor, quarry floor)
   *   3 metres inside earth (bank, heap, backfill)
   *   4 the road there: its half width in quarter metres (127 at most), plus 128 for the avenue
   *   5 the laid kind (1 platform, 2 slab, 3 pit, 4 quarry)
   *   6 the earth's kind (1 backfill, 2 bank, 3 spoil heap, 4 feed heap, 5 tailings heap)
   *   7 the direction strips were laid in, radians in 0..pi/2
   * Returns false where nothing is within PAINT_REACH.
   */
  function paint(x, z, out) {
    out[0] = out[1] = out[2] = out[3] = -PAINT_REACH; out[4] = out[5] = out[6] = out[7] = 0;
    const c = x < bx0 || x > bx1 || z < bz0 || z > bz1 ? -1 : cellOf(x, z);
    if (c < 0) return false;
    let any = false;
    for (let i = wStart[c], end = wStart[c + 1]; i < end;) {
      const wi = wItems[i] >> 12, o = W[wi];
      let j = i + 1;
      while (j < end && wItems[j] >> 12 === wi) j++;
      let d = -footAt(o, wItems, i, j, x, z);
      if (o.t === RING && d > -PAINT_REACH) {
        const dx = x - o.cx, dz = z - o.cz, r = Math.sqrt(dx * dx + dz * dz);
        d = Math.min(d, (o.gc - (r > 1e-6 ? (dx * o.gx + dz * o.gz) / r : 1)) * o.r);
      }
      if (d > -PAINT_REACH) {
        any = true;
        if (o.t === ROAD) { if (d > out[1]) { out[1] = d; out[4] = Math.min(127, Math.round(o.hw * 4)) + (o.surf === S.avenue ? 128 : 0); } }
        else if (o.t === PLANE && (o.surf === S.floor || o.surf === S.plaza || o.surf === S.apron)) { if (d > out[0]) out[0] = d; }
        else if (o.t === PLANE || o.t === PIT) { if (d > out[2]) { out[2] = d; out[5] = o.surf === S.platform ? 1 : o.surf === S.slab ? 2 : o.surf === S.pit ? 3 : 4; out[7] = o.dir || 0; } }
        else if (d > out[3]) { out[3] = d; out[6] = o.t === TRENCH ? 1 : o.t === HEAP ? 3 + o.tone : 2; }
      }
      i = j;
    }
    return any;
  }

  function occupied(x0, z0, x1, z1) {
    if (x1 < bx0 || x0 > bx1 || z1 < bz0 || z0 > bz1) return false;
    const i0 = Math.max(0, Math.floor(x0 / CELL) - gx0), i1 = Math.min(nx - 1, Math.floor(x1 / CELL) - gx0);
    const j0 = Math.max(0, Math.floor(z0 / CELL) - gz0), j1 = Math.min(nz - 1, Math.floor(z1 / CELL) - gz0);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (wStart[j * nx + i + 1] > wStart[j * nx + i]) return true;
    return false;
  }

  return {
    apply, clear, keep, paint, occupied, list: src, count: given.length, returns: W.length - given.length, clears: clears.length,
    box: [bx0, bz0, bx1, bz1], cells: nx * nz, listed: gItems.length, listedWide: wItems.length,
  };
}
