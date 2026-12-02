#!/usr/bin/env node
// Base maps from the v2 site files over shaded relief of the ground as
// terrain.js draws it now. The approved gate-2 plan is drawn dashed beneath,
// so what moved is visible.
//   node tools/base/render2.mjs [jezero|korolev ...]
// Writes <OUT_DIR>/<site>-{overview,core}.png (1170 x 2080, portrait)
// and <site>-moved.md. Labels are SVG drawn in headless Chromium in the
// game's typeface (IBM Plex Mono).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { ground } from './ground.mjs';
import { OUT_DIR } from './config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const OUT = OUT_DIR;
const font = fs.readFileSync(path.join(root, 'node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2')).toString('base64');
const INK = '#f4efe6', DIM = 'rgba(244,239,230,0.66)', ACCENT = '#ff7a45', OLD = 'rgba(160,220,255,0.75)';
const COL = { power: '#f2c14e', solar: '#5b7fc0', industry: '#e0703a', storage: '#b38ad6', compute: '#58b4d6', vehicles: '#8cc26f', cargo: '#d8c39a', reactors: '#e2504a' };
const W = 1170, H = 2080;

export const MOVED = {
  jezero: [
    'Town as approved, its floors, plaza and verges one graded platform; every road profiled to 8.5 in 100.',
    'Landing zone: a spine and a spur to each ship; four battery banks at its hub charge the pavers.',
    'A fill stock in the zone takes the quarry surplus; the quarry road runs on down the pit ramp.',
  ],
  korolev: [
    'Landing zone 700 m west-south-west, on the smooth floor: no road reached the table-top ships.',
    'Every road profiled to 8.5 in 100; the town one graded platform; the solar hub where the road meets it level.',
    'Four battery banks at the zone hub charge the pavers; a fill stock in the zone takes the quarry surplus.',
  ],
};

function bboxOf(pts, m = 0) { const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]); return [Math.min(...xs) - m, Math.min(...zs) - m, Math.max(...xs) + m, Math.max(...zs) + m]; }
function fitBox(b, aspect, pad = 0.05) {
  let [x0, z0, x1, z1] = b; let w = (x1 - x0) * (1 + 2 * pad), h = (z1 - z0) * (1 + 2 * pad);
  if (w / h > aspect) h = w / aspect; else w = h * aspect;
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2; return [cx - w / 2, cz - h / 2, cx + w / 2, cz + h / 2];
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const centroid = (poly) => [poly.reduce((a, p) => a + p[0], 0) / poly.length, poly.reduce((a, p) => a + p[1], 0) / poly.length];

/** Shaded relief with cel bands and contours, as relief.py drew it, from terrain.js. */
async function relief(g, box, interval, out, ice) {
  const [x0, z0, x1] = box, mpp = (x1 - x0) / W;
  const h = new Float32Array((W + 2) * (H + 2));
  const cell = Math.max(2, mpp);
  for (let j = 0; j < H + 2; j++) for (let i = 0; i < W + 2; i++) h[j * (W + 2) + i] = g.h(x0 + (i - 0.5) * mpp, z0 + (j - 0.5) * mpp, cell);
  let lo = Infinity, hi = -Infinity; for (const v of h) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const buf = Buffer.alloc(W * H * 3);
  const Lx = -0.55, Ly = 0.55, Lz = 0.63, Ln = Math.hypot(Lx, Ly, Lz);
  const ex = mpp > 3 ? 2.5 : 3.5;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const o = (j + 1) * (W + 2) + i + 1;
    const gx = (h[o + 1] - h[o - 1]) / (2 * mpp), gz = (h[o + W + 2] - h[o - W - 2]) / (2 * mpp);
    let nx = -gx * ex, ny = gz * ex, nz = 1; const nl = Math.hypot(nx, ny, nz); nx /= nl; ny /= nl; nz /= nl;
    const shade = Math.max(0, (nx * Lx + ny * Ly + nz * Lz) / Ln), rel = shade - Lz / Ln;
    const band = Math.round(rel * 10) / 10, t = Math.min(1, Math.max(0, 0.5 + band * 1.4));
    const loC = [44, 31, 27], mid = [92, 62, 48], hiC = [150, 104, 76];
    let c = t < 0.5 ? loC.map((v, k) => v + (mid[k] - v) * t / 0.5) : mid.map((v, k) => v + (hiC[k] - v) * (t - 0.5) / 0.5);
    const hn = (h[o] - lo) / Math.max(1e-6, hi - lo); c = c.map((v) => v * (0.9 + 0.18 * hn));
    if (ice) {
      const d = g.ice(x0 + (i + 0.5) * mpp, z0 + (j + 0.5) * mpp);
      const a = Math.min(1, Math.max(0, d / (3 * mpp) + 0.5));
      if (a > 0) { const ic = [196, 214, 226].map((v) => v * (0.78 + 0.35 * Math.max(-0.4, Math.min(0.4, rel)))); c = c.map((v, k) => v * (1 - a) + ic[k] * a); }
    }
    const gm = Math.hypot(gx, gz) + 1e-9;
    const frac = Math.abs(((h[o] / interval) + 0.5) % 1 - 0.5) * interval, dpx = frac / gm / mpp;
    const idx = Math.abs(((h[o] / (interval * 5)) + 0.5) % 1 - 0.5) * interval * 5 / gm / mpp;
    const line = Math.max(Math.max(0, 1 - dpx / 0.7) * 0.3, Math.max(0, 1.4 - idx / 0.9) * 0.5);
    const p = (j * W + i) * 3;
    for (let k = 0; k < 3; k++) buf[p + k] = Math.max(0, Math.min(255, c[k] * (1 - line) + [236, 214, 190][k] * line));
  }
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } }).png().toFile(out);
}

function svgFor(V, old, view) {
  const { box, mode } = view, core = mode === 'core';
  const [x0, z0, x1] = box, mpp = (x1 - x0) / W;
  const X = (x) => ((x - x0) / mpp).toFixed(1), Z = (z) => ((z - z0) / mpp).toFixed(1);
  const P = (p) => `${X(p[0])},${Z(p[1])}`;
  const fs1 = 34, fs2 = 24, fs3 = 20, line = 2;
  const L = [], T = [];
  const byKey = Object.fromEntries(V.placements.map((p) => [p.key, p]));
  // the approved plan, dashed
  if (old) {
    for (const d of old.districts) L.push(`<polygon points="${d.polygon.map(P).join(' ')}" fill="none" stroke="${OLD}" stroke-width="${line}" stroke-dasharray="7 6"/>`);
    if (!core) for (const s of old.landing_zone.ships) L.push(`<circle cx="${X(s[0])}" cy="${Z(s[1])}" r="5" fill="none" stroke="${OLD}" stroke-width="1.5"/>`);
    if (!core) for (const r of old.reactors) L.push(`<rect x="${+X(r.pos[0]) - 4}" y="${+Z(r.pos[1]) - 4}" width="8" height="8" fill="none" stroke="${OLD}" stroke-width="1.5"/>`);
  }
  // areas
  for (const a of V.areas) {
    const c = COL[a.id] || INK;
    if (a.id === 'avenue' || a.id === 'cargo-yard') continue;
    if (a.reserve) { L.push(`<polygon points="${a.polygon.map(P).join(' ')}" fill="none" stroke="${INK}" stroke-opacity="0.6" stroke-width="${line}" stroke-dasharray="3 9"/>`); continue; }
    if (a.kind === 'landing_zone') L.push(`<polygon points="${a.polygon.map(P).join(' ')}" fill="${a.id.startsWith('fleet') ? 'url(#hatch)' : INK}" fill-opacity="${a.id.startsWith('fleet') ? 1 : 0.06}" stroke="${INK}" stroke-opacity="0.7" stroke-width="${line}" ${a.id.startsWith('fleet') ? 'stroke-dasharray="10 8"' : ''}/>`);
    else if (a.kind === 'quarry') L.push(`<polygon points="${a.polygon.map(P).join(' ')}" fill="#1a110d" fill-opacity="0.6" stroke="${COL.industry}" stroke-width="${line}"/>`);
    else if (a.kind === 'stockpile') { if (core) L.push(`<polygon points="${a.polygon.map(P).join(' ')}" fill="none" stroke="${COL.storage}" stroke-width="${line}" stroke-dasharray="4 4"/>`); }
    else if (a.id === 'reactors') L.push(`<polygon points="${a.polygon.map(P).join(' ')}" fill="${COL.reactors}" fill-opacity="0.05" stroke="${COL.reactors}" stroke-width="${line}" stroke-dasharray="3 5"/>`);
    else L.push(`<polygon points="${a.polygon.map(P).join(' ')}" fill="${c}" fill-opacity="${core ? 0.16 : 0.3}" stroke="${c}" stroke-width="${line}"/>`);
  }
  // the laydown grid and the heaps
  if (core) for (const m of V.marks || []) for (const q of m.slots || []) L.push(`<circle cx="${X(q[0])}" cy="${Z(q[1])}" r="${(4 / mpp).toFixed(1)}" fill="none" stroke="${INK}" stroke-opacity="0.35" stroke-width="1"/>`);
  if (core) for (const h of V.heaps || []) L.push(`<circle cx="${X(h.centre[0])}" cy="${Z(h.centre[1])}" r="${Math.max(2, h.radius_m / mpp).toFixed(1)}" fill="${h.material === 'tailings' ? '#d9cbb8' : h.material === 'spoil' ? '#a0785c' : '#7a5040'}" stroke="#120c0a" stroke-width="1"/>`);
  if (V.quarry?.pit && core) L.push(`<polygon points="${V.quarry.pit.polygon.map(P).join(' ')}" fill="#0d0806" fill-opacity="0.8" stroke="none"/>`);
  // graded floors and aprons, faintly
  if (core) for (const gr of V.graded.filter((g) => ['platform', 'sintered_floor'].includes(g.kind))) L.push(`<polygon points="${gr.polygon.map(P).join(' ')}" fill="#e8d9c4" fill-opacity="0.18" stroke="none"/>`);
  // roads
  for (const l of V.links.filter((l) => l.type === 'road')) {
    const wpx = Math.max(l.width_m / mpp, l.id === 'avenue' ? 6 : 3);
    L.push(`<polyline points="${l.points.map(P).join(' ')}" fill="none" stroke="#e8d9c4" stroke-opacity="0.9" stroke-width="${wpx.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  // berms
  for (const b of V.berms) {
    if (b.points) {
      const wpx = Math.max(b.base_m / mpp, 5);
      L.push(`<polyline points="${b.points.map(P).join(' ')}" fill="none" stroke="#120c0a" stroke-width="${(wpx + 2).toFixed(1)}" stroke-linecap="round"/><polyline points="${b.points.map(P).join(' ')}" fill="none" stroke="#8a6a52" stroke-width="${(wpx * 0.45).toFixed(1)}" stroke-linecap="round"/>`);
    } else if (core || mpp < 3) L.push(`<circle cx="${X(b.ring.centre[0])}" cy="${Z(b.ring.centre[1])}" r="${Math.max(3, b.ring.radius_m / mpp).toFixed(1)}" fill="none" stroke="#8a6a52" stroke-width="${Math.max(2, b.base_m / mpp).toFixed(1)}"/>`);
  }
  // cables
  const resolve = (pt) => (Array.isArray(pt) ? pt : byKey[pt.placement]?.pos);
  for (const l of V.links.filter((l) => l.type === 'cable')) {
    if (!core && l.id.startsWith('feed-reactor')) continue;
    const pts = l.points.map(resolve).filter(Boolean), main = l.id.startsWith('trunk');
    L.push(`<polyline points="${pts.map(P).join(' ')}" fill="none" stroke="${ACCENT}" stroke-width="${main ? line * 1.4 : line}" stroke-dasharray="${main ? '' : '5 4'}" stroke-linejoin="round" transform="translate(3,3)"/>`);
  }
  // reactor keep-outs
  for (const r of V.placements.filter((p) => p.file === 'reactor-unit.json')) L.push(`<circle cx="${X(r.pos[0])}" cy="${Z(r.pos[1])}" r="${(200 / mpp).toFixed(1)}" fill="${COL.reactors}" fill-opacity="0.025" stroke="${COL.reactors}" stroke-opacity="0.5" stroke-width="1" stroke-dasharray="5 5"/>`);
  // placements
  const designSize = view.sizes;
  for (const p of V.placements) {
    const key = p.file.replace(/\.json$/, '');
    if (key === 'starship') { L.push(`<circle cx="${X(p.pos[0])}" cy="${Z(p.pos[1])}" r="${Math.max(9 / mpp, 7).toFixed(1)}" fill="${INK}" stroke="#120c0a" stroke-width="${line}"/>`); continue; }
    if (key === 'landing-pad') { const s = Math.max(36.4 / mpp, 10); L.push(`<rect x="${(+X(p.pos[0]) - s / 2).toFixed(1)}" y="${(+Z(p.pos[1]) - s / 2).toFixed(1)}" width="${s.toFixed(1)}" height="${s.toFixed(1)}" fill="#cbb79c" stroke="#120c0a" stroke-width="${line}"/>`); continue; }
    if (key === 'reactor-unit') { const s = Math.max(5.5 / mpp, 8); L.push(`<rect x="${(+X(p.pos[0]) - s / 2).toFixed(1)}" y="${(+Z(p.pos[1]) - s / 2).toFixed(1)}" width="${s.toFixed(1)}" height="${s.toFixed(1)}" fill="${COL.reactors}" stroke="#120c0a" stroke-width="1"/>`); continue; }
    if (key === 'beacon' || key === 'lamp-post') { if (core || key === 'beacon') L.push(`<circle cx="${X(p.pos[0])}" cy="${Z(p.pos[1])}" r="2.4" fill="${ACCENT}"/>`); continue; }
    if (!core && key !== 'fold-array') continue;
    const [sx, sz] = designSize[key] || [4, 4];
    const fill = key === 'fold-array' ? '#27406e' : COL[p.district] || INK;
    const wpx = Math.max(sx / mpp, 3), hpx = Math.max(sz / mpp, key === 'fold-array' ? 1.2 : 3);
    L.push(`<rect x="${(-wpx / 2).toFixed(1)}" y="${(-hpx / 2).toFixed(1)}" width="${wpx.toFixed(1)}" height="${hpx.toFixed(1)}" fill="${fill}" fill-opacity="0.95" stroke="#120c0a" stroke-width="${key === 'fold-array' ? 0.3 : 0.8}" transform="translate(${X(p.pos[0])},${Z(p.pos[1])}) rotate(${-(p.rot_y || 0)})"/>`);
  }
  if (!core) for (const s of V.landing.fleet_spots) L.push(`<rect x="${+X(s[0]) - 3}" y="${+Z(s[1]) - 3}" width="6" height="6" fill="#d8c39a" stroke="#120c0a" stroke-width="1"/>`);
  // labels
  const label = (txt, x, z, { size = fs1, color = INK, anchor = 'middle', sub, dy = 0 } = {}) => {
    const px = +X(x), py = +Z(z) + dy;
    if (px < 10 || px > W - 10 || py < 160 || py > H - 160) return;
    for (const cls of ['halo', '']) T.push(`<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" font-size="${size}" fill="${color}" text-anchor="${anchor}" class="${cls}">${esc(txt)}</text>`);
    if (sub) for (const cls of ['halo', '']) T.push(`<text x="${px.toFixed(1)}" y="${(py + size * 1.05).toFixed(1)}" font-size="${size * 0.68}" fill="${DIM}" text-anchor="${anchor}" class="${cls}">${esc(sub)}</text>`);
  };
  const A = Object.fromEntries(V.areas.map((a) => [a.id, a]));
  const I = V.power.installed;
  if (core) {
    for (const id of ['industry', 'storage', 'compute', 'cargo', 'vehicles', 'power']) {
      const c = centroid(A[id].polygon);
      label(id.toUpperCase(), c[0], c[1], { size: fs2, sub: id === 'power' ? `${(I.battery_Wh / 1e6).toFixed(0)} MWH` : id === 'compute' ? `${(I.compute_W / 1e3).toFixed(0)} KW` : undefined });
    }
    const q = centroid(A.quarry.polygon); label('QUARRY', q[0], q[1], { size: fs2, dy: -40 });
    if (A.plaza) { const pz = centroid(A.plaza.polygon); label('PLAZA', pz[0], pz[1], { size: fs3, color: DIM, dy: 4 }); }
    if (A.reserve) { const rz = centroid(A.reserve.polygon); label('RESERVE', rz[0], rz[1], { size: fs3, color: DIM, sub: 'STAKED' }); }
    const s = centroid(A.solar.polygon); label('SOLAR', s[0], s[1], { size: fs2, sub: `${(I.solar_peak_W / 1e6).toFixed(1)} MW PEAK` });
  } else {
    const cc = centroid(A.avenue.polygon); label('CORE', cc[0], cc[1], { dy: -60 });
    const s = centroid(A.solar.polygon); label('SOLAR', s[0], s[1], { size: fs2, sub: `${(I.solar_peak_W / 1e6).toFixed(1)} MW`, dy: 50 });
    const r = centroid(A.reactors.polygon); label('REACTORS', r[0], r[1], { sub: `${I.reactors_W / 40000} × 40 KWE`, dy: 330 / mpp > 60 ? 0 : 70 });
    const lz = centroid(A['landing-zone'].polygon); label('LANDING ZONE', lz[0], lz[1], { sub: `${V.landing.ships.length} SHIPS`, dy: 40 });
    const fc = centroid(V.landing.fleet_spots); label('FLEET FIELD', fc[0], fc[1], { sub: `${V.landing.fleet_spots.length} SPOTS` });
    // nearest ship to the nearest building
    const ships = V.landing.ships.map((s) => s.pos);
    const bld = V.placements.filter((p) => !['starship.json', 'beacon.json', 'landing-pad.json'].includes(p.file) && !['landing-zone', 'fleet-field'].includes(p.district)).map((p) => p.pos);
    let best = null;
    for (const s of ships) for (const b of bld) { const d = Math.hypot(s[0] - b[0], s[1] - b[1]); if (!best || d < best.d) best = { d, s, b }; }
    T.push(`<line x1="${X(best.s[0])}" y1="${Z(best.s[1])}" x2="${X(best.b[0])}" y2="${Z(best.b[1])}" stroke="${INK}" stroke-width="${line}" stroke-dasharray="2 5"/>`);
    label(`${(best.d / 1000).toFixed(2)} KM`, (best.s[0] + best.b[0]) / 2, (best.s[1] + best.b[1]) / 2, { size: fs3, anchor: 'start', dy: -8 });
  }
  if (V.site === 'jezero' && core) label('DELTA FRONT', box[0] + (box[2] - box[0]) * 0.2, box[1] + (box[3] - box[1]) * 0.14, { size: fs2, color: DIM });
  if (V.site === 'korolev' && !core) label('ICE DOME', box[0] + (box[2] - box[0]) * 0.3, box[1] + (box[3] - box[1]) * 0.2, { color: '#2a3a48' });
  for (const f of view.features) label(f.name.toUpperCase(), f.x, f.z, { size: fs3, color: DIM, dy: 6 });
  // north arrow, scale, title, legend for the dashed plan, the note
  const nx = W - 70, ny = 120;
  T.push(`<path d="M${nx},${ny + 46} L${nx},${ny} M${nx - 9},${ny + 14} L${nx},${ny} L${nx + 9},${ny + 14}" stroke="${INK}" stroke-width="${line}" fill="none"/><text x="${nx}" y="${ny - 12}" font-size="${fs2}" fill="${INK}" text-anchor="middle">N</text>`);
  const steps = [50, 100, 200, 250, 500, 1000, 2000, 2500, 5000]; let sm = steps[0]; for (const s of steps) if (s <= mpp * 360) sm = s;
  const spx = sm / mpp, sx0 = 60, sy0 = H - 250;
  T.push(`<path d="M${sx0},${sy0 - 10} v10 h${spx.toFixed(1)} v-10" stroke="${INK}" stroke-width="${line}" fill="none"/><text x="${sx0}" y="${sy0 - 18}" font-size="${fs3}" fill="${INK}">${sm >= 1000 ? sm / 1000 + ' KM' : sm + ' M'}</text>`);
  T.push(`<text x="60" y="92" font-size="44" fill="${INK}">${V.site.toUpperCase()}</text>`);
  T.push(`<text x="60" y="132" font-size="${fs3}" fill="${DIM}">${core ? 'CORE' : 'BASE'} V2 · ${view.interval} M CONTOURS · OPENING DAY</text>`);
  T.push(`<line x1="60" y1="${H - 200}" x2="110" y2="${H - 200}" stroke="${OLD}" stroke-width="${line}" stroke-dasharray="7 6"/><text x="122" y="${H - 193}" font-size="${fs3}" fill="${OLD}">APPROVED PLAN</text>`);
  V.moved.forEach((m, i) => T.push(`<text x="60" y="${H - 150 + i * 30}" font-size="17" fill="${INK}" class="halo">${esc(m)}</text><text x="60" y="${H - 150 + i * 30}" font-size="17" fill="${INK}">${esc(m)}</text>`));
  const defs = `<defs><pattern id="hatch" width="16" height="16" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="16" stroke="${INK}" stroke-opacity="0.2" stroke-width="2"/></pattern></defs>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${defs}<image href="${view.reliefUrl}" x="0" y="0" width="${W}" height="${H}"/>${L.join('\n')}${T.join('\n')}</svg>`;
}

const sites = process.argv.slice(2).length ? process.argv.slice(2) : ['jezero', 'korolev'];
const browser = await chromium.launch();
const page = await browser.newPage();
for (const site of sites) {
  const V = JSON.parse(fs.readFileSync(path.join(root, `content/season0/site-${site}.json`), 'utf8'));
  V.moved = MOVED[site];
  let old = null; try { old = JSON.parse(fs.readFileSync(`/tmp/adf-r2/maps/plan-${site}.json`, 'utf8')); } catch { /* no plan */ }
  const g = await ground(site);
  const sizes = {};
  for (const f of new Set(V.placements.map((p) => p.file))) { const d = JSON.parse(fs.readFileSync(path.join(root, 'content/season0', f), 'utf8')); const { computeDesign } = await import('../../shared/design.js'); const s = computeDesign(d); sizes[f.replace('.json', '')] = [s.bbox.size[0], s.bbox.size[2]]; }
  const A = Object.fromEntries(V.areas.map((a) => [a.id, a]));
  const corePts = ['industry', 'storage', 'compute', 'cargo', 'vehicles', 'power', 'plaza', 'quarry', 'solar', 'reserve'].filter((k) => A[k]).flatMap((k) => A[k].polygon);
  const allPts = [...V.areas.filter((a) => !a.id.startsWith('fleet')).flatMap((a) => a.polygon), ...V.landing.fleet_spots];
  const views = [
    { name: 'overview', box: fitBox(bboxOf(allPts), W / (H - 420), 0.04), mode: 'overview', interval: site === 'jezero' ? 10 : 20 },
    { name: 'core', box: fitBox(bboxOf(corePts), W / (H - 420), 0.04), mode: 'core', interval: site === 'jezero' ? 2 : 5 },
  ];
  for (const v of views) {
    // leave room for the title and the note: shift the box so the map sits between them
    const mpp = (v.box[2] - v.box[0]) / W; v.box = [v.box[0], v.box[1] - 170 * mpp, v.box[2], v.box[1] - 170 * mpp + H * mpp];
    const rel = `${OUT}/_relief-${site}-${v.name}.png`;
    await relief(g, v.box, v.interval, rel, site === 'korolev');
    v.reliefUrl = 'data:image/png;base64,' + fs.readFileSync(rel).toString('base64');
    v.sizes = sizes;
    v.features = g.features.filter((f) => f.x > v.box[0] && f.x < v.box[2] && f.z > v.box[1] && f.z < v.box[3]);
    const svg = svgFor(V, old, v);
    const html = `<!doctype html><html><head><style>@font-face { font-family: Plex; src: url(data:font/woff2;base64,${font}) format('woff2'); }
      html, body { margin: 0; background: #1c1a17; } text { font-family: Plex; letter-spacing: 0.06em; }
      text.halo { stroke: #120c0a; stroke-width: 5px; stroke-opacity: 0.75; stroke-linejoin: round; }</style></head><body>${svg}</body></html>`;
    await page.setViewportSize({ width: W, height: H });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const out = `${OUT}/${site}-${v.name}.png`;
    await page.screenshot({ path: out, clip: { x: 0, y: 0, width: W, height: H } });
    console.log('wrote', out);
  }
  fs.writeFileSync(`${OUT}/${site}-moved.md`, `# ${site}: what moved since the approved plan\n\n${MOVED[site].map((m) => `- ${m}`).join('\n')}\n`);
}
await browser.close();
