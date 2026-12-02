#!/usr/bin/env node
// Writes a site's terrain layout: the worked ground of its base, as data the
// browser and the server both load with the elevation files
// (client/public/mars/{site}-layout.json; shared/terrain/data.js describes the
// shapes, shared/terrain/works.js turns them into ground).
//
//   node tools/mars/layout.mjs [jezero] [korolev]      write the files
//   node tools/mars/layout.mjs --check                 say whether they are up to date (exit 1 if not)
//   node tools/mars/layout.mjs --list                  print what each work came from
//
// Everything comes from content/season0/site-{site}.json and the designs it
// places; nothing is positioned here. What is taken, and how:
//   graded[]   status done: a plane over its polygon. partial with `done`: over
//              that share of it, from the first edge. planned: nothing.
//              plaza, district_floor, apron, platform -> graded ground;
//              sintered_floor -> a slab; reactor_pit -> a pit at its plane's height;
//              pad (no plane in the file): a level slab at the mean height of the
//              ground it covers; a partial pad is graded whole and slabbed in part.
//   links[]    road: a ribbon along its points at the heights of its profile.
//              cable with trench: a backfilled line through its points
//              (a point given as a placement is that placement's position).
//   berms[]    blast: a bank along its points, and the borrow ditch its volume
//              came from on the landing zone's side. shield: a ring, open toward
//              +X of the unit it guards.
//   quarry.pit a benched pit at floor_y with its ramp down the first edge.
//   areas[]    kind stockpile, id stockpile-*: tipped heaps of volume_m3 if the
//              area gives one; else feed = quarry.pit.feed_m3_to_date, spoil =
//              quarry.pit.borrow_m3_to_date, and failing those a quarter of what
//              the area could hold (said in the file's note).
//   placements[]  each one's footprint (from its design) is kept clear of stones;
//              each lamp of each design lights the ground at night.
// Heights that the site file does not give (pads, the ramp's top, how far a
// batter may reach) are measured on the ground as it lies before any work.
//
// Run this again whenever the site file or a placed design changes. New works
// are new ground: the terrain's version changes, and a server with works
// stored on the old ground must be re-based (ADF_TERRAIN_REBASE=reset, or
// tools/mars/rebase.mjs).
import { readFile, writeFile } from 'node:fs/promises';
import { LAYOUT_FORMAT, loadSite } from '../../shared/terrain/data.js';
import { fileReader } from '../../shared/terrain/node.js';
import { createTerrainModel } from '../../shared/terrain/index.js';
import { FILL_SLOPE, CUT_SLOPE, heapShape } from '../../shared/terrain/works.js';
import { hasher } from '../../shared/terrain/version.js';
import { computeDesign, expandParts } from '../../shared/design.js';

const root = new URL('../../', import.meta.url);
const args = process.argv.slice(2), check = args.includes('--check'), list = args.includes('--list');
const sites = args.filter((a) => !a.startsWith('--'));
const r3 = (v) => Math.round(v * 1000) / 1000;
const D2R = Math.PI / 180;
const hash01 = (a, b) => { let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };

const designs = new Map();
async function designOf(file) {
  if (!designs.has(file)) {
    let d = null;
    try {
      const design = JSON.parse(await readFile(new URL(`content/season0/${file}`, root), 'utf8'));
      const box = computeDesign(design).bbox;
      d = { box, lights: expandParts(design).filter((p) => p.type === 'light').map((p) => ({ pos: p.pos, power: p.power_w || 40 })) };
    } catch { /* a placement whose design cannot be read has no footprint */ }
    designs.set(file, d);
  }
  return designs.get(file);
}

function convex(poly) {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], c = poly[(i + 2) % poly.length];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cr) < 1e-9) continue;
    if (sign && Math.sign(cr) !== sign) return false;
    sign = Math.sign(cr);
  }
  return poly.length >= 3;
}
/** Points along a closed outline every `step` metres, each with the outward normal of its edge. */
function* around(poly, step) {
  let area = 0;
  for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; area += a[0] * b[1] - b[0] * a[1]; }
  const out = area > 0 ? 1 : -1;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k < n; k++) yield [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n, out * (b[1] - a[1]) / len, -out * (b[0] - a[0]) / len];
  }
}
/** How far outside an outline the ground may have to be battered to meet a surface that is `dev` off it at the edge. */
const reachFor = (dev) => r3(Math.min(40, Math.max(3, dev / FILL_SLOPE / 0.6 + 1.5)));

async function make(site) {
  const text = await readFile(new URL(`content/season0/site-${site}.json`, root), 'utf8');
  const L = JSON.parse(text);
  const data = await loadSite(site, fileReader(), { layout: false });
  const natural = createTerrainModel(site, data);
  const nat = (x, z) => natural.heightAt(x, z);
  const works = [], notes = [], skipped = [], from = [];
  const add = (w, why) => { works.push(w); from.push(`${w.t} ${w.kind || ''} ${w.id}: ${why}`); };
  const placed = new Map((L.placements || []).map((p) => [p.key, p]));
  const P = (p) => [r3(p[0]), r3(p[1])];

  // ---- planes, slabs and reactor pits
  const KIND = { plaza: 'plaza', district_floor: 'floor', apron: 'apron', platform: 'platform', sintered_floor: 'slab' };
  for (const g of L.graded || []) {
    const poly0 = g.polygon;
    if (!Array.isArray(poly0) || poly0.length < 3 || !convex(poly0)) { skipped.push(`${g.id}: no convex polygon`); continue; }
    if (g.status === 'planned') continue;
    const share = g.status === 'partial' ? Math.min(1, Math.max(0, g.done ?? 0)) : g.status === 'done' ? 1 : 0;
    if (!(share > 0)) { skipped.push(`${g.id}: status ${g.status}`); continue; }
    // The part done so far: from the first edge, across.
    const part = (f) => (f >= 1 || poly0.length !== 4 ? poly0 : [poly0[0], [poly0[0][0] + (poly0[1][0] - poly0[0][0]) * f, poly0[0][1] + (poly0[1][1] - poly0[0][1]) * f],
      [poly0[3][0] + (poly0[2][0] - poly0[3][0]) * f, poly0[3][1] + (poly0[2][1] - poly0[3][1]) * f], poly0[3]]);
    let plane = g.plane ? [g.plane.origin[0], g.plane.origin[1], g.plane.h0, g.plane.grad[0], g.plane.grad[1]] : null;
    if (!plane) {
      // A pad: level, at the mean of the ground under it.
      let sum = 0, n = 0;
      const cx = poly0.reduce((s, p) => s + p[0], 0) / poly0.length, cz = poly0.reduce((s, p) => s + p[1], 0) / poly0.length;
      for (let v = 0.05; v < 1; v += 0.1) for (let u = 0.05; u < 1; u += 0.1) {
        const x = poly0[0][0] + (poly0[1][0] - poly0[0][0]) * u + (poly0[3 % poly0.length][0] - poly0[0][0]) * v, z = poly0[0][1] + (poly0[1][1] - poly0[0][1]) * u + (poly0[3 % poly0.length][1] - poly0[0][1]) * v;
        sum += nat(x, z); n++;
      }
      plane = [cx, cz, sum / n, 0, 0];
    }
    plane = plane.map((v, i) => (i < 3 ? r3(v) : Math.round(v * 1e6) / 1e6));
    const T = (x, z) => plane[2] + plane[3] * (x - plane[0]) + plane[4] * (z - plane[1]);
    const devOf = (poly) => { let d = 0; for (const [x, z, nx, nz] of around(poly, 2)) d = Math.max(d, Math.abs(nat(x, z) - T(x, z)), Math.abs(nat(x + nx * 3, z + nz * 3) - T(x, z)) - 3 * FILL_SLOPE); return d; };
    const dirOf = (poly) => { let a = Math.atan2(-(poly[1][1] - poly[0][1]), poly[1][0] - poly[0][0]) % (Math.PI / 2); if (a < 0) a += Math.PI / 2; return r3(a); };
    if (g.kind === 'reactor_pit') {
      let top = -Infinity;
      for (const [x, z] of around(poly0, 1)) top = Math.max(top, nat(x, z));
      const shield = (L.berms || []).find((b) => b.id === g.id.replace('pit-', 'shield-'));
      add({ t: 'pit', id: g.id, kind: 'reactor', poly: poly0.map(P), floor: plane[2], reach: r3(Math.min(40, (Math.max(top, shield?.crest_y ?? -Infinity) - plane[2]) / CUT_SLOPE + 1.5)) }, `graded ${g.status}`);
    } else if (g.kind === 'pad') {
      const whole = part(1), done = part(share);
      if (share < 1) add({ t: 'plane', id: g.id + '-bed', kind: 'apron', poly: whole.map(P), plane, reach: reachFor(devOf(whole)) }, `graded partial: the whole pad graded, ${Math.round(share * 100)}% of it slab`);
      add({ t: 'plane', id: g.id, kind: 'slab', poly: done.map(P), plane, reach: share < 1 ? 3 : reachFor(devOf(done)), dir: dirOf(poly0) }, `graded ${g.status}${share < 1 ? ' ' + share : ''}, level at the mean ground`);
    } else if (KIND[g.kind]) {
      const poly = part(share), w = { t: 'plane', id: g.id, kind: KIND[g.kind], poly: poly.map(P), plane, reach: reachFor(devOf(poly)) };
      if (w.kind === 'slab' || w.kind === 'platform') w.dir = dirOf(poly0);
      add(w, `graded ${g.status}${share < 1 ? ' ' + share : ''}`);
    } else skipped.push(`${g.id}: kind ${g.kind} is not ground this tool knows`);
  }

  // ---- roads and trenches
  const along = (pts) => { const s = [0]; for (let i = 1; i < pts.length; i++) s.push(s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])); return s; };
  for (const l of L.links || []) {
    if (l.status && l.status !== 'done') continue;
    if (l.type === 'road') {
      const pts = l.points, s = along(pts), len = s.at(-1);
      // The profile's points, by how far along the line they lie; the line's own corners are added at the height between.
      const prof = (l.profile || []).map((q) => {
        let best = Infinity, at = 0;
        for (let i = 0; i + 1 < pts.length; i++) {
          const dx = pts[i + 1][0] - pts[i][0], dz = pts[i + 1][1] - pts[i][1], l2 = dx * dx + dz * dz;
          const t = Math.min(1, Math.max(0, ((q[0] - pts[i][0]) * dx + (q[1] - pts[i][1]) * dz) / l2)), d = Math.hypot(q[0] - pts[i][0] - dx * t, q[1] - pts[i][1] - dz * t);
          if (d < best) { best = d; at = s[i] + t * Math.sqrt(l2); }
        }
        return [at, q[2]];
      }).sort((a, b) => a[0] - b[0]);
      if (prof.length < 2) { skipped.push(`${l.id}: a road with no profile`); continue; }
      const yAt = (d) => { let i = 0; while (i + 2 < prof.length && prof[i + 1][0] < d) i++; const a = prof[i], b = prof[i + 1], t = b[0] > a[0] ? Math.min(1, Math.max(0, (d - a[0]) / (b[0] - a[0]))) : 0; return a[1] + (b[1] - a[1]) * t; };
      const xzAt = (d) => { let i = 0; while (i + 2 < pts.length && s[i + 1] < d) i++; const t = s[i + 1] > s[i] ? (d - s[i]) / (s[i + 1] - s[i]) : 0; return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t]; };
      const stops = [...new Set([...s, ...prof.map((q) => q[0])].map((d) => r3(Math.min(len, Math.max(0, d)))))].sort((a, b) => a - b).filter((d, i, a) => i === 0 || d - a[i - 1] > 0.05);
      const line = stops.map((d) => [...P(xzAt(d)), r3(yAt(d))]);
      let dev = 0;
      for (let d = 0; d <= len; d += 3) {
        const [x, z] = xzAt(d), [x2, z2] = xzAt(Math.min(len, d + 0.5)), tl = Math.hypot(x2 - x, z2 - z) || 1, nx = -(z2 - z) / tl, nz = (x2 - x) / tl, y = yAt(d);
        for (const e of [-1, 1]) dev = Math.max(dev, Math.abs(nat(x + nx * e * l.width_m / 2, z + nz * e * l.width_m / 2) - y));
      }
      add({ t: 'road', id: l.id, kind: l.id === 'avenue' ? 'avenue' : 'road', w: l.width_m, pts: line, reach: reachFor(dev) }, `link road, ${line.length} points`);
    } else if (l.type === 'cable' && l.trench) {
      const pts = l.points.map((p) => (Array.isArray(p) ? p : placed.get(p.placement)?.pos)).filter(Boolean).map(P);
      if (pts.length >= 2) add({ t: 'trench', id: l.id, pts, w: 2.2, crown: 0.06 }, 'link cable, trenched');
    }
  }

  // ---- banks
  const zone = (L.areas || []).find((a) => a.id === L.landing?.zone);
  const zoneMid = zone ? [zone.polygon.reduce((s, p) => s + p[0], 0) / zone.polygon.length, zone.polygon.reduce((s, p) => s + p[1], 0) / zone.polygon.length] : null;
  for (const b of L.berms || []) {
    if (b.status && b.status !== 'done') continue;
    if (b.kind === 'blast' && b.points?.length >= 2) {
      const w = { t: 'berm', id: b.id, pts: b.points.map(P), h: b.height_m, base: b.base_m };
      const deep = Number(/([\d.]+) m deep/.exec(b.borrow || '')?.[1]);
      if (deep > 0 && zoneMid && b.volume_m3 > 0 && b.length_m > 0) {
        const a = b.points[0], e = b.points.at(-1), side = (e[0] - a[0]) * (zoneMid[1] - a[1]) - (e[1] - a[1]) * (zoneMid[0] - a[0]) >= 0 ? 1 : -1;
        // Wide enough, with its banks at the fill slope, to have given the berm its volume.
        w.ditch = [side, deep, r3(b.volume_m3 / (b.length_m * deep) + deep / FILL_SLOPE)];
      }
      add(w, `berm blast${w.ditch ? ', borrow ditch ' + w.ditch[2] + ' m wide' : ''}`);
    } else if (b.kind === 'shield' && b.ring) {
      const unit = placed.get(b.id.replace('shield-', '')), rot = (unit?.rot_y ?? 0) * D2R;
      add({ t: 'ring', id: b.id, c: P(b.ring.centre), r: b.ring.radius_m, h: b.height_m, base: b.base_m, crest: r3(b.crest_y), gap: [r3(Math.cos(rot)), r3(-Math.sin(rot)), r3(Math.cos(0.36))] }, 'berm shield');
    } else skipped.push(`${b.id}: a berm this tool cannot place`);
  }

  // ---- the quarry
  const pit = L.quarry?.pit;
  if (pit?.polygon?.length >= 3 && convex(pit.polygon) && Number.isFinite(pit.floor_y)) {
    const poly = pit.polygon;
    let top = -Infinity;
    for (const [x, z] of around(poly, 1)) top = Math.max(top, nat(x, z));
    const w = { t: 'pit', id: 'quarry-pit', kind: 'quarry', poly: poly.map(P), floor: r3(pit.floor_y), reach: r3(Math.min(40, Math.max(2, Math.ceil(Math.max(0, top - pit.floor_y) / 2) * 3 + 1.5))) };
    if (pit.ramp?.from && pit.ramp.grade > 0) {
      const a = pit.ramp.from, b = poly[1], len = Math.hypot(b[0] - a[0], b[1] - a[1]), wide = Math.hypot(poly[poly.length - 1][0] - poly[0][0], poly[poly.length - 1][1] - poly[0][1]);
      w.ramp = [r3(a[0]), r3(a[1]), r3((b[0] - a[0]) / len), r3((b[1] - a[1]) / len), r3(nat(a[0], a[1])), r3(pit.ramp.grade), r3(Math.min(4, wide * 0.45))];
    }
    add(w, `quarry.pit, ${r3(top - pit.floor_y)} m below its highest edge`);
  }

  // ---- stockpiles
  for (const a of L.areas || []) {
    if (a.kind !== 'stockpile' || !String(a.id).startsWith('stockpile-') || a.polygon?.length !== 4) continue;
    const [p0, p1, , p3] = a.polygon, lu = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), lv = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    const kind = a.id.includes('feed') ? 'feed' : a.id.includes('tailings') ? 'tailings' : 'spoil';
    // The long way of the area, and across it.
    const longU = lu >= lv, Lg = Math.max(lu, lv), Sh = Math.min(lu, lv);
    const at = (s, t) => { const u = longU ? s / lu : t / lu, v = longU ? t / lv : s / lv; return [p0[0] + (p1[0] - p0[0]) * u + (p3[0] - p0[0]) * v, p0[1] + (p1[1] - p0[1]) * u + (p3[1] - p0[1]) * v]; };
    // Tipped from a hauler: heaps no higher than its bed lifts (4 m), in rows across the area, filled
    // from the far end forward. Each a little off its place and of its own size.
    const r0 = Math.min(4 / FILL_SLOPE, Sh * 0.42), da = 1.15 * r0, dc = 1.3 * r0;
    const na = Math.max(1, Math.floor((Lg - 2.2 * r0) / da) + 1), nc = Math.max(1, Math.floor((Sh - 2.2 * r0) / dc) + 1);
    const spots = [];
    for (let i = 0; i < na; i++) for (let j = 0; j < nc; j++) spots.push([i, j]);
    const row = (n, f = 1) => spots.slice(0, n).map(([i, j]) => {
      const k = hash01(i * 7 + a.id.length, j * 13 + 5), rr = r0 * f * (0.8 + 0.25 * k);
      return [...at(Lg / 2 - (na - 1) * da / 2 + i * da + (hash01(i, j + 91) - 0.5) * 0.3 * r0, Sh / 2 - (nc - 1) * dc / 2 + j * dc + (hash01(j, i + 17) - 0.5) * 0.3 * r0), rr, rr * FILL_SLOPE];
    });
    const volume = (cones) => {
      let v = 0;
      const st = 0.5;
      for (let t = st / 2; t < Sh; t += st) for (let s = st / 2; s < Lg; s += st) {
        const [x, z] = at(s, t);
        let up = 0;
        for (const c of cones) { const d = Math.hypot(x - c[0], z - c[1]); if (d < c[2]) up = Math.max(up, c[3] * heapShape(1 - d / c[2])); }
        v += up;
      }
      return v * st * st;
    };
    const full = volume(row(spots.length));
    let want = a.volume_m3, how = 'the area\'s volume_m3';
    if (!(want > 0) && kind === 'feed' && pit?.feed_m3_to_date > 0) { want = pit.feed_m3_to_date; how = 'quarry.pit.feed_m3_to_date'; }
    if (!(want > 0) && kind === 'spoil' && pit?.borrow_m3_to_date > 0) { want = pit.borrow_m3_to_date; how = 'quarry.pit.borrow_m3_to_date'; }
    if (!(want > 0)) { want = full * 0.25; how = 'no volume given: a quarter of what the area holds'; notes.push(`${a.id}: ${how} (${Math.round(want)} m3)`); }
    if (want > full) { notes.push(`${a.id}: ${Math.round(want)} m3 asked, the area holds ${Math.round(full)} m3 in heaps 4 m high`); want = full; }
    // As many heaps as it takes, then all of them shrunk a little to the volume.
    let n = 1;
    while (n < spots.length && volume(row(n)) < want) n++;
    let lo = 0.3, hi = 1;
    for (let k = 0; k < 20; k++) { const mid = (lo + hi) / 2; if (volume(row(n, mid)) < want) lo = mid; else hi = mid; }
    const cones = row(n, (lo + hi) / 2).map((c) => c.map(r3));
    add({ t: 'heap', id: a.id, kind, cones }, `area stockpile, ${Math.round(volume(cones))} m3 (${how})`);
  }

  // ---- placements: footprints kept clear, and their lamps
  const clear = [], lamps = [];
  const layout = { format: LAYOUT_FORMAT, site, works, clear: [], lamps: [] };
  for (const p of L.placements || []) {
    const d = await designOf(p.file);
    if (!d || !Array.isArray(p.pos)) continue;
    const rot = (p.rot_y || 0) * D2R, c = Math.cos(rot), s = Math.sin(rot), b = d.box;
    const mx = (b.min[0] + b.max[0]) / 2, mz = (b.min[2] + b.max[2]) / 2;
    clear.push([r3(p.pos[0] + mx * c + mz * s), r3(p.pos[1] - mx * s + mz * c), r3(rot), r3((b.max[0] - b.min[0]) / 2 + 0.6), r3((b.max[2] - b.min[2]) / 2 + 0.6)]);
  }
  layout.clear = clear;
  const worked = createTerrainModel(site, { ...data, layout });
  for (const p of L.placements || []) {
    const d = await designOf(p.file);
    if (!d || !d.lights.length || !Array.isArray(p.pos)) continue;
    const rot = (p.rot_y || 0) * D2R, c = Math.cos(rot), s = Math.sin(rot), y0 = worked.heightAt(p.pos[0], p.pos[1]);
    for (const l of d.lights) {
      // The pool a bulb throws, as the base scene sizes it: illuminance falls with the square of the distance.
      const range = Math.min(18, 1.2 * Math.sqrt(l.power));
      if (l.pos[1] >= range) continue;                      // too high on its mast to light the ground
      lamps.push([r3(p.pos[0] + l.pos[0] * c + l.pos[2] * s), r3(y0 + l.pos[1]), r3(p.pos[1] - l.pos[0] * s + l.pos[2] * c), r3(range)]);
    }
  }
  layout.lamps = lamps;
  const count = {};
  for (const w of works) count[w.t] = (count[w.t] || 0) + 1;
  const out = {
    format: LAYOUT_FORMAT, site,
    note: 'The worked ground of the base. Written by tools/mars/layout.mjs from the site file; do not edit by hand. Shapes: shared/terrain/data.js.',
    source: { file: `content/season0/site-${site}.json`, hash: hasher().text(text).hex(), designs: hasher().text(JSON.stringify([...designs.entries()])).hex() },
    assumed: notes, left_out: skipped,
    works, clear, lamps,
  };
  // One work, one footprint, one lamp a line: a change to the base shows as the lines it changed.
  const lines = (arr) => (arr.length ? '[\n' + arr.map((w) => '  ' + JSON.stringify(w)).join(',\n') + '\n ]' : '[]');
  const head = JSON.stringify({ format: out.format, site: out.site, note: out.note, source: out.source, assumed: out.assumed, left_out: out.left_out }, null, 1).replace(/\n}$/, '');
  const json = `${head},\n "works": ${lines(works)},\n "clear": ${lines(clear)},\n "lamps": ${lines(lamps)}\n}\n`;
  return { json, count, clear: clear.length, lamps: lamps.length, notes, skipped, from, version: worked.version };
}

let stale = 0;
for (const site of sites.length ? sites : ['jezero', 'korolev']) {
  const file = new URL(`client/public/mars/${site}-layout.json`, root);
  const made = await make(site);
  let had = null;
  try { had = await readFile(file, 'utf8'); } catch { /* none yet */ }
  const what = `${Object.entries(made.count).map(([k, v]) => `${v} ${k}`).join(', ')}; ${made.clear} footprints, ${made.lamps} lamps`;
  if (list) for (const l of made.from) console.log('  ' + l);
  for (const n of made.notes) console.log(`  assumed  ${n}`);
  for (const n of made.skipped) console.log(`  left out ${n}`);
  if (check) {
    const same = had === made.json;
    console.log(`${site}: ${what}; layout file ${had === null ? 'missing' : same ? 'up to date' : 'out of date'}`);
    if (!same) stale++;
    continue;
  }
  await writeFile(file, made.json);
  console.log(`${site}: ${what}; written to client/public/mars/${site}-layout.json${had === made.json ? ' (unchanged)' : ''}; terrain ${made.version}`);
}
process.exit(stale ? 1 : 0);
