#!/usr/bin/env node
// Top-down density picture of a base core, without the game: every
// placement's footprint filled, graded floors outlined, platforms, roads,
// cables, stockpiles and heaps, pallet decks, lamps, beacons and machines,
// at 1 px per 0.5 m, turned so the avenue runs left to right. Two layouts
// at the same scale, one above the other, so the difference is plain.
//   node tools/base/density.mjs <site> <old.json> <new.json> <out.png> [--mpp 0.5]
// A layout is a site file (content/season0/site-<site>.json) or layout2.mjs's
// intermediate; both carry core { a0, phi }.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { computeDesign } from '../../shared/design.js';
import { polyArea, inPoly } from './ground.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = path.resolve(here, '../../content/season0');
const a = process.argv.slice(2);
const opt = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; };
const [site, oldFile, newFile, out] = a;
const mpp = Number(opt('mpp', 0.5));
const COL = { industry: '#e0703a', storage: '#b38ad6', compute: '#58b4d6', vehicles: '#8cc26f', cargo: '#d8c39a', power: '#f2c14e', plaza: '#cfc3b0', avenue: '#cfc3b0', reserve: '#9a8f80' };
const sizes = {};
const bbox = (file) => (sizes[file] ??= (() => { const s = computeDesign(JSON.parse(fs.readFileSync(path.join(CONTENT, file), 'utf8'))); return s.bbox; })());

/** Built-to-graded per district: footprints of what stands on the floor plus marked working areas (platforms, sintered floors, stockpiles), over the floor. */
export function density(V) {
  const floors = (V.graded || []).filter((g) => g.kind === 'district_floor' && g.district && g.district !== 'solar');
  const res = {};
  for (const f of floors) {
    const id = f.district, poly = f.polygon, A = polyArea(poly);
    // sample the floor on a 1 m grid: covered if inside a platform, sintered floor, stockpile, or a footprint
    const marked = [...(V.graded || []).filter((g) => ['platform', 'sintered_floor'].includes(g.kind)).map((g) => g.polygon),
      ...(V.areas || []).filter((x) => x.kind === 'stockpile' && x.id !== 'cargo-yard').map((x) => x.polygon)];
    const feet = (V.placements || []).filter((p) => p.district === id).map((p) => footprint(p));
    const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
    let n = 0, cov = 0, built = 0;
    for (let z = Math.min(...zs) + 0.5; z < Math.max(...zs); z += 1) for (let x = Math.min(...xs) + 0.5; x < Math.max(...xs); x += 1) {
      if (!inPoly([x, z], poly)) continue;
      n++;
      const onFoot = feet.some((q) => inPoly([x, z], q));
      if (onFoot) built++;
      if (onFoot || marked.some((q) => inPoly([x, z], q))) cov++;
    }
    res[id] = { floor_m2: Math.round(A), built_m2: built, covered_m2: cov, built_share: +(built / n).toFixed(3), covered_share: +(cov / n).toFixed(3) };
  }
  return res;
}
export function footprint(p) {
  const b = bbox(p.file), r = (p.rot_y || 0) * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [[b.min[0], b.min[2]], [b.max[0], b.min[2]], [b.max[0], b.max[2]], [b.min[0], b.max[2]]].map(([u, v]) => [p.pos[0] + u * c + v * s, p.pos[1] - u * s + v * c]);
}

function picture(V, title) {
  // (a site file without core: the avenue's first point and heading)
  const av = (V.links || []).find((l) => l.id === 'avenue').points;
  const { a0, phi } = V.core || { a0: av[0], phi: Math.atan2(-(av.at(-1)[1] - av[0][1]), av.at(-1)[0] - av[0][0]) * 180 / Math.PI };
  const ph = phi * Math.PI / 180, d = [Math.cos(ph), -Math.sin(ph)], n = [Math.sin(ph), Math.cos(ph)];
  const uv = ([x, z]) => { const dx = x - a0[0], dz = z - a0[1]; return [dx * d[0] + dz * d[1], dx * n[0] + dz * n[1]]; };
  // extent: the core's districts, plaza, avenue and reserve
  const ids = ['industry', 'storage', 'compute', 'cargo', 'vehicles', 'power', 'plaza', 'avenue', 'reserve'];
  const pts = V.areas.filter((x) => ids.includes(x.id)).flatMap((x) => x.polygon).map(uv);
  const u0 = Math.min(...pts.map((p) => p[0])) - 20, u1 = Math.max(...pts.map((p) => p[0])) + 20, v0 = Math.min(...pts.map((p) => p[1])) - 20, v1 = Math.max(...pts.map((p) => p[1])) + 20;
  const W = Math.ceil((u1 - u0) / mpp), H = Math.ceil((v1 - v0) / mpp) + 70;
  const X = (p) => ((uv(p)[0] - u0) / mpp).toFixed(1), Y = (p) => ((uv(p)[1] - v0) / mpp + 70).toFixed(1);
  const P = (poly) => poly.map((p) => `${X(p)},${Y(p)}`).join(' ');
  const L = [`<rect width="${W}" height="${H}" fill="#2a211d"/>`];
  const inView = (poly) => poly.some((p) => { const [u, v] = uv(p); return u > u0 - 200 && u < u1 + 200 && v > v0 - 200 && v < v1 + 200; });
  // founder areas of the core, faint
  for (const ar of V.areas) if (ids.includes(ar.id) && ar.id !== 'avenue') L.push(`<polygon points="${P(ar.polygon)}" fill="${COL[ar.id] || '#fff'}" fill-opacity="0.05" stroke="${COL[ar.id] || '#fff'}" stroke-opacity="0.5" stroke-width="1.5" ${ar.reserve ? 'stroke-dasharray="8 8"' : ''}/>`);
  // graded floors outlined, platforms and sintered floors filled pale
  for (const g of V.graded || []) {
    if (!inView(g.polygon)) continue;
    if (g.kind === 'district_floor' && g.district !== 'solar') L.push(`<polygon points="${P(g.polygon)}" fill="#8a6a52" fill-opacity="0.35" stroke="#f4efe6" stroke-width="2"/>`);
    else if (g.kind === 'plaza') L.push(`<polygon points="${P(g.polygon)}" fill="#a58a72" fill-opacity="0.5" stroke="#f4efe6" stroke-width="2"/>`);
    else if (g.kind === 'platform') L.push(`<polygon points="${P(g.polygon)}" fill="#c9b49a" fill-opacity="0.45" stroke="#e8d9c4" stroke-width="1"/>`);
    else if (g.kind === 'sintered_floor') L.push(`<polygon points="${P(g.polygon)}" fill="#5f4c48" fill-opacity="0.9" stroke="none"/>`);
  }
  // roads
  for (const l of (V.links || []).filter((x) => x.type === 'road')) L.push(`<polyline points="${P(l.points)}" fill="none" stroke="#b49a80" stroke-opacity="0.85" stroke-width="${(l.width_m / mpp).toFixed(1)}" stroke-linejoin="round"/>`);
  // stockpiles and heaps
  for (const ar of V.areas.filter((x) => x.kind === 'stockpile' && x.id !== 'cargo-yard')) L.push(`<polygon points="${P(ar.polygon)}" fill="none" stroke="#e0703a" stroke-width="1.5" stroke-dasharray="4 4"/>`);
  for (const h of V.heaps || []) { const [u, v] = uv(h.centre); L.push(`<ellipse cx="${((u - u0) / mpp).toFixed(1)}" cy="${((v - v0) / mpp + 70).toFixed(1)}" rx="${(h.radius_m / mpp).toFixed(1)}" ry="${((h.radius_w_m ?? h.radius_m) / mpp).toFixed(1)}" fill="${h.material === 'tailings' ? '#d9cbb8' : h.material === 'spoil' ? '#a0785c' : '#7a5040'}" stroke="#1a110d" stroke-width="1"/>`); }
  // laydown grid and bays
  for (const m of V.marks || []) {
    if (m.slots) for (const s of m.slots) L.push(`<polygon points="${P([[-5, -5], [5, -5], [5, 5], [-5, 5]].map(([a2, b2]) => [s[0] + a2 * d[0] + b2 * n[0], s[1] + a2 * d[1] + b2 * n[1]]))}" fill="none" stroke="#f4efe6" stroke-opacity="0.5" stroke-width="1"/>`);
  }
  // cables
  const byKey = Object.fromEntries((V.placements || []).map((p) => [p.key, p]));
  for (const l of (V.links || []).filter((x) => x.type === 'cable')) {
    const ps = l.points.map((q) => (Array.isArray(q) ? q : byKey[q.placement]?.pos)).filter(Boolean);
    L.push(`<polyline points="${P(ps)}" fill="none" stroke="#ff7a45" stroke-width="2" stroke-dasharray="${l.trench ? '' : '4 3'}"/>`);
  }
  // footprints
  for (const p of V.placements || []) {
    if (!inView([p.pos])) continue;
    const f = p.file.replace('.json', '');
    if (f === 'lamp-post' || f === 'beacon') { L.push(`<circle cx="${X(p.pos)}" cy="${Y(p.pos)}" r="${f === 'beacon' ? 5 : 3.5}" fill="${f === 'beacon' ? '#ff7a45' : '#fff2a8'}" stroke="#1a110d"/>`); continue; }
    const fill = f === 'pallet-stack' ? '#8d9197' : f === 'cable-reel' ? '#ff7a45' : COL[p.district] || '#f4efe6';
    L.push(`<polygon points="${P(footprint(p))}" fill="${fill}" fill-opacity="0.95" stroke="#120c0a" stroke-width="1"/>`);
  }
  for (const m of V.machines || []) { if (!inView([m.pos])) continue; L.push(`<polygon points="${P(footprint(m))}" fill="#f4efe6" stroke="#ff7a45" stroke-width="1.5"/>`); }
  // labels: per district the share of its graded floor that is built or marked
  const D = density(V);
  const T = [`<text x="16" y="34" font-size="26" fill="#f4efe6">${title}</text>`,
    `<text x="16" y="60" font-size="16" fill="#c9bfb0">avenue ${Math.round(len(V))} m. Per district: graded floor, and the share of it built or marked (footprints, platforms, sintered floors, stockpiles). 1 px = ${mpp} m</text>`];
  for (const [id, r] of Object.entries(D)) {
    const ar = V.areas.find((x) => x.id === id); if (!ar) continue;
    const c = ar.polygon.map(uv).reduce((s, q) => [s[0] + q[0] / 4, s[1] + q[1] / 4], [0, 0]);
    const x = ((c[0] - u0) / mpp).toFixed(0), y = ((c[1] - v0) / mpp + 70).toFixed(0);
    T.push(`<text x="${x}" y="${y}" font-size="22" fill="#fff" stroke="#120c0a" stroke-width="4" paint-order="stroke" text-anchor="middle">${id.toUpperCase()}</text>`);
    T.push(`<text x="${x}" y="${+y + 24}" font-size="18" fill="#fff" stroke="#120c0a" stroke-width="4" paint-order="stroke" text-anchor="middle">${Math.round(r.floor_m2 / 100) * 100} m2 · ${Math.round(100 * r.covered_share)}%</text>`);
  }
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="DejaVu Sans Mono, monospace">${L.join('')}${T.join('')}</svg>`, W, H, D };
}
function len(V) { const av = (V.links || []).find((l) => l.id === 'avenue'); return av?.length_m ?? 0; }

if (import.meta.url === `file://${process.argv[1]}`) {
  const A = JSON.parse(fs.readFileSync(oldFile, 'utf8')), B = JSON.parse(fs.readFileSync(newFile, 'utf8'));
  const pa = picture(A, `${site.toUpperCase()} · BEFORE`), pb = picture(B, `${site.toUpperCase()} · AFTER`);
  const W = Math.max(pa.W, pb.W), H = pa.H + pb.H + 20;
  const imgs = await Promise.all([pa, pb].map((p) => sharp(Buffer.from(p.svg)).png().toBuffer()));
  await sharp({ create: { width: W, height: H, channels: 3, background: '#1c1a17' } }).composite([{ input: imgs[0], left: 0, top: 0 }, { input: imgs[1], left: 0, top: pa.H + 20 }]).png().toFile(out);
  console.log(out, W, H);
  console.log('before', JSON.stringify(pa.D));
  console.log('after ', JSON.stringify(pb.D));
}
