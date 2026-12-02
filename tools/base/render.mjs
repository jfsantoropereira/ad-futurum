#!/usr/bin/env node
// Base maps from the plan JSON over shaded relief of the real terrain.
//   node tools/base/render.mjs [jezero|korolev ...]
// Writes /tmp/adf-r2/maps/<site>-{overview,core}{,-portrait}.png and <site>-locator.png.
// Relief comes from relief.py (numpy); labels and lines are SVG drawn in
// headless Chromium so the game's typeface (IBM Plex Mono) is used.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const OUT = '/tmp/adf-r2/maps';
const TMP = path.join(OUT, '_relief');
fs.mkdirSync(TMP, { recursive: true });
const font = fs.readFileSync(path.join(root, 'node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2')).toString('base64');
const font4 = fs.readFileSync(path.join(root, 'node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2')).toString('base64');

const INK = '#f4efe6', DIM = 'rgba(244,239,230,0.62)', ACCENT = '#ff7a45';
const COL = {
  power: '#f2c14e', solar: '#5b7fc0', industry: '#e0703a', storage: '#b38ad6', compute: '#58b4d6',
  vehicles: '#8cc26f', cargo: '#d8c39a', reactors: '#e2504a', landing: '#f4efe6', fleet: '#f4efe6', plaza: '#f4efe6',
};

const args = process.argv.slice(2);
const sites = args.length ? args : ['jezero', 'korolev'];

function bboxOf(pts, m = 0) {
  const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
  return [Math.min(...xs) - m, Math.min(...zs) - m, Math.max(...xs) + m, Math.max(...zs) + m];
}
function fitBox(b, aspect, pad = 0.06) {
  // grow box b to aspect (w/h) with padding
  let [x0, z0, x1, z1] = b;
  let w = x1 - x0, h = z1 - z0;
  w *= 1 + 2 * pad; h *= 1 + 2 * pad;
  if (w / h > aspect) h = w / aspect; else w = h * aspect;
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  return [cx - w / 2, cz - h / 2, cx + w / 2, cz + h / 2];
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const centroid = (poly) => [poly.reduce((a, p) => a + p[0], 0) / poly.length, poly.reduce((a, p) => a + p[1], 0) / poly.length];

function niceScale(mpp, px) {
  const target = mpp * px;
  const steps = [50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000];
  let best = steps[0];
  for (const s of steps) if (s <= target) best = s;
  return best;
}

function svgFor(plan, budget, view) {
  const { box, w, h, mode, portrait } = view;
  const [x0, z0, x1] = box;
  const mpp = (x1 - x0) / w;
  const X = (x) => ((x - x0) / mpp).toFixed(1), Z = (z) => ((z - z0) / mpp).toFixed(1);
  const P = (p) => `${X(p[0])},${Z(p[1])}`;
  const fs1 = portrait ? 34 : 26, fs2 = portrait ? 24 : 18, fs3 = portrait ? 20 : 15;
  const line = portrait ? 2 : 1.5;
  const core = mode === 'core';
  const L = [];          // layers
  const T = [];          // text
  const byKey = Object.fromEntries(plan.placements.map((p) => [p.key, p]));
  const cat = budget.catalog;

  // districts
  for (const d of plan.districts) {
    const c = COL[d.id] || INK;
    if (d.id === 'fleet') {
      L.push(`<polygon points="${d.polygon.map(P).join(' ')}" fill="url(#hatch)" stroke="${INK}" stroke-opacity="0.55" stroke-width="${line}" stroke-dasharray="${portrait ? '10 8' : '8 6'}"/>`);
    } else if (d.id === 'landing' || d.id === 'plaza') {
      L.push(`<polygon points="${d.polygon.map(P).join(' ')}" fill="${INK}" fill-opacity="0.06" stroke="${INK}" stroke-opacity="0.7" stroke-width="${line}"/>`);
    } else if (d.id === 'reactors') {
      // drawn as keep-out circles below
    } else {
      L.push(`<polygon points="${d.polygon.map(P).join(' ')}" fill="${c}" fill-opacity="${core ? 0.16 : 0.32}" stroke="${c}" stroke-width="${line}"/>`);
    }
  }
  // quarry, stockpiles, pallet yard
  if (plan.quarry) L.push(`<polygon points="${plan.quarry.polygon.map(P).join(' ')}" fill="#1a110d" fill-opacity="0.75" stroke="${COL.industry}" stroke-width="${line}"/>`);
  if (core) {
    for (const s of plan.stockpiles || []) L.push(`<polygon points="${s.polygon.map(P).join(' ')}" fill="none" stroke="${COL.storage}" stroke-width="${line}" stroke-dasharray="4 4"/>`);
    if (plan.pallet_yard) L.push(`<polygon points="${plan.pallet_yard.polygon.map(P).join(' ')}" fill="url(#dots)" stroke="none"/>`);
  }
  // reactor keep-out circles
  for (const r of plan.reactors) {
    const rr = (r.keep_out_m / mpp).toFixed(1);
    L.push(`<circle cx="${X(r.pos[0])}" cy="${Z(r.pos[1])}" r="${rr}" fill="${COL.reactors}" fill-opacity="0.07" stroke="${COL.reactors}" stroke-width="${line}" stroke-dasharray="6 5"/>`);
  }
  // roads
  for (const l of plan.links.filter((l) => l.type === 'road')) {
    const wpx = Math.max(l.width_m / mpp, l.id === 'avenue' ? (portrait ? 6 : 5) : (portrait ? 3 : 2.4));
    L.push(`<polyline points="${l.points.map(P).join(' ')}" fill="none" stroke="#e8d9c4" stroke-opacity="0.9" stroke-width="${wpx.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  // berms
  for (const b of plan.landing_zone.berms) {
    const wpx = Math.max(b.base_m / mpp, portrait ? 5 : 4);
    L.push(`<polyline points="${b.points.map(P).join(' ')}" fill="none" stroke="#120c0a" stroke-width="${(wpx + 2).toFixed(1)}" stroke-linecap="round"/>`);
    L.push(`<polyline points="${b.points.map(P).join(' ')}" fill="none" stroke="#8a6a52" stroke-width="${(wpx * 0.45).toFixed(1)}" stroke-linecap="round"/>`);
  }
  // cables
  const resolve = (pt) => (Array.isArray(pt) ? pt : byKey[pt.placement]?.pos);
  for (const l of plan.links.filter((l) => l.type === 'cable')) {
    if (!core && l.id.startsWith('feed-reactor')) continue;
    const pts = l.points.map(resolve).filter(Boolean);
    const main = l.id.startsWith('trunk');
    L.push(`<polyline points="${pts.map(P).join(' ')}" fill="none" stroke="${ACCENT}" stroke-width="${main ? line * 1.4 : line}" stroke-dasharray="${main ? '' : '5 4'}" stroke-linejoin="round" transform="translate(${portrait ? 3 : 2.5},${portrait ? 3 : 2.5})"/>`);
  }
  // placements
  const halfMin = portrait ? 1.6 : 1.2;
  for (const p of plan.placements) {
    const c = cat[p.file.replace(/\.json$/, '')] || cat[Object.keys(cat).find((k) => cat[k].file === p.file)];
    if (!c) continue;
    let [sx, , sz] = c.size;
    const key = p.file.replace(/\.json$/, '');
    let fill = COL[p.district] || INK;
    if (key === 'starship') {
      const r = Math.max(9 / mpp, portrait ? 7 : 5);
      L.push(`<circle cx="${X(p.pos[0])}" cy="${Z(p.pos[1])}" r="${r.toFixed(1)}" fill="${INK}" stroke="#120c0a" stroke-width="${line}"/>`);
      continue;
    }
    if (key === 'landing-pad') {
      const s = Math.max(sx / mpp, portrait ? 10 : 8);
      L.push(`<rect x="${(+X(p.pos[0]) - s / 2).toFixed(1)}" y="${(+Z(p.pos[1]) - s / 2).toFixed(1)}" width="${s.toFixed(1)}" height="${s.toFixed(1)}" fill="#cbb79c" stroke="#120c0a" stroke-width="${line}"/>`);
      continue;
    }
    if (key === 'reactor-unit') {
      const s = Math.max(sx / mpp, portrait ? 9 : 7);
      L.push(`<rect x="${(+X(p.pos[0]) - s / 2).toFixed(1)}" y="${(+Z(p.pos[1]) - s / 2).toFixed(1)}" width="${s.toFixed(1)}" height="${s.toFixed(1)}" fill="${COL.reactors}" stroke="#120c0a" stroke-width="1"/>`);
      continue;
    }
    if (!core && key !== 'fold-array') continue;
    if (key === 'fold-array') fill = '#27406e';
    if (key === 'beacon' || key === 'lamp-post') { if (core) L.push(`<circle cx="${X(p.pos[0])}" cy="${Z(p.pos[1])}" r="${portrait ? 2.2 : 1.6}" fill="${ACCENT}"/>`); continue; }
    const wpx = Math.max(sx / mpp, halfMin * 2), hpx = Math.max(sz / mpp, halfMin * 2);
    const ang = -(p.rot_y || 0);   // rot_y CCW from east seen from above; SVG y down -> negate
    L.push(`<rect x="${(-wpx / 2).toFixed(1)}" y="${(-hpx / 2).toFixed(1)}" width="${wpx.toFixed(1)}" height="${hpx.toFixed(1)}" fill="${fill}" fill-opacity="${key === 'fold-array' ? 0.95 : 0.9}" stroke="#120c0a" stroke-width="${key === 'fold-array' ? 0.4 : 0.8}" transform="translate(${X(p.pos[0])},${Z(p.pos[1])}) rotate(${ang})"/>`);
  }

  // labels
  const label = (txt, x, z, { size = fs1, color = INK, anchor = 'middle', sub, subColor = DIM, dx = 0, dy = 0 } = {}) => {
    const px = +X(x) + dx, py = +Z(z) + dy;
    T.push(`<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" font-size="${size}" fill="${color}" text-anchor="${anchor}" class="halo">${esc(txt)}</text>`);
    T.push(`<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" font-size="${size}" fill="${color}" text-anchor="${anchor}">${esc(txt)}</text>`);
    if (sub) {
      T.push(`<text x="${px.toFixed(1)}" y="${(py + size * 1.05).toFixed(1)}" font-size="${size * 0.68}" fill="${subColor}" text-anchor="${anchor}" class="halo">${esc(sub)}</text>`);
      T.push(`<text x="${px.toFixed(1)}" y="${(py + size * 1.05).toFixed(1)}" font-size="${size * 0.68}" fill="${subColor}" text-anchor="${anchor}">${esc(sub)}</text>`);
    }
  };
  const inView = (q) => q[0] > box[0] && q[0] < box[2] && q[1] > box[1] && q[1] < box[3];
  const I = plan.installed;
  const sub = {
    power: core ? `${(budget.manifest['battery-bank'] * 1.638).toFixed(0)} MWH` : null,
    solar: `${(budget.installed.solar_tilt_W / 1e6).toFixed(1)} MW PEAK`,
    reactors: `${plan.reactors.length} × 40 KWE`,
    compute: core ? `${(budget.installed.compute_W / 1e3).toFixed(0)} KW` : null,
    landing: '20 SHIPS',
    fleet: '100 SPOTS',
    industry: null, storage: null, vehicles: null, cargo: null,
  };
  for (const d of plan.districts) {
    if (d.id === 'plaza') continue;
    if (!core && ['industry', 'storage', 'compute', 'vehicles', 'cargo', 'power'].includes(d.id)) continue;
    let c = centroid(d.polygon);
    const nearCore = Math.hypot(c[0] - plan.axis.origin[0], c[1] - plan.axis.origin[1]) < 1000;
    if (!core && d.id === 'solar' && nearCore && portrait) continue;
    if (!core && (d.id === 'solar' || d.id === 'reactors' || d.id === 'landing')) c = [c[0], Math.max(...d.polygon.map((p) => p[1])) + fs1 * 1.2 * mpp];
    if (!inView(c) && d.id === 'fleet') {
      const n0 = [(d.polygon[0][0] + d.polygon[3][0]) / 2, (d.polygon[0][1] + d.polygon[3][1]) / 2];
      const n1 = [(d.polygon[1][0] + d.polygon[2][0]) / 2, (d.polygon[1][1] + d.polygon[2][1]) / 2];
      c = [n0[0] + 0.3 * (n1[0] - n0[0]), n0[1] + 0.3 * (n1[1] - n0[1])];
    }
    if (!inView(c)) continue;
    const lab = d.label;
    label(lab, c[0], c[1], { size: ['landing', 'fleet', 'reactors', 'solar'].includes(d.id) && !core ? fs1 : fs2, sub: sub[d.id] || undefined, dy: -fs2 * 0.2 });
  }
  if (!core) {
    // the core as one block
    const cc = plan.axis.origin;
    const south = plan.site === 'korolev';
    const solarNear = portrait && plan.districts.some((d) => d.id === 'solar');
    label('CORE', cc[0], cc[1], { size: fs1, dy: south ? 420 / mpp + fs1 : -300 / mpp - fs1 * 0.9, sub: solarNear ? `+ SOLAR ${(budget.installed.solar_tilt_W / 1e6).toFixed(1)} MW` : 'AVENUE 1 KM' });
  }
  if (core && plan.quarry && inView(centroid(plan.quarry.polygon))) {
    const q = centroid(plan.quarry.polygon);
    label('QUARRY', q[0], q[1], { size: fs2, dy: -(55 / mpp) - 6 });
  }
  if (inView(plan.old_base)) {
    const [ox, oz] = plan.old_base;
    const s = portrait ? 12 : 9;
    T.push(`<path d="M${+X(ox) - s},${+Z(oz)} h${2 * s} M${X(ox)},${+Z(oz) - s} v${2 * s}" stroke="${DIM}" stroke-width="${line}"/>`);
    label('OLD BASE', ox, oz, { size: fs3, color: DIM, dy: s + fs3 + 2 });
  }
  if (plan.ice_toe && !core) {
    // ice label on the ice side
    const toe = plan.ice_toe.filter(inView);
    if (toe.length) {
      const q = toe[Math.floor(toe.length * 0.62)];
      label('ICE DOME', q[0] - 900 * 0.47, q[1] - 900 * 0.88, { size: fs1, color: '#2a3a48' });
    }
  }
  if (plan.site === 'jezero' && !core) {
    label('DELTA', -2600, -2600, { size: fs1, color: DIM });
  }
  if (plan.site === 'jezero' && core) {
    label('DELTA FRONT', box[0] + (box[2] - box[0]) * 0.14, box[1] + (box[3] - box[1]) * 0.2, { size: fs2, color: DIM });
  }
  // nearest ship to the nearest building: a dimension line
  if (!core) {
    const [a, b2] = plan.landing_zone.closest_pair;
    T.push(`<line x1="${X(a[0])}" y1="${Z(a[1])}" x2="${X(b2[0])}" y2="${Z(b2[1])}" stroke="${INK}" stroke-width="${line}" stroke-dasharray="2 5"/>`);
    const mx = (a[0] + b2[0]) / 2, mz = (a[1] + b2[1]) / 2;
    label(`${(plan.landing_zone.min_distance_to_core_m / 1000).toFixed(2)} KM`, mx, mz, { size: fs3, color: INK, anchor: 'start', dx: portrait ? 14 : 10 });
  }
  // north arrow and scale bar
  const nx = w - (portrait ? 70 : 60), ny = portrait ? 120 : 70;
  T.push(`<path d="M${nx},${ny + 46} L${nx},${ny} M${nx - 9},${ny + 14} L${nx},${ny} L${nx + 9},${ny + 14}" stroke="${INK}" stroke-width="${line}" fill="none"/>`);
  T.push(`<text x="${nx}" y="${ny - 12}" font-size="${fs2}" fill="${INK}" text-anchor="middle">N</text>`);
  const sm = niceScale(mpp, portrait ? 360 : 300);
  const spx = sm / mpp, sx0 = portrait ? 60 : 50, sy0 = h - (portrait ? 90 : 60);
  T.push(`<path d="M${sx0},${sy0 - 10} v10 h${spx.toFixed(1)} v-10 M${(sx0 + spx / 2).toFixed(1)},${sy0} v-6" stroke="${INK}" stroke-width="${line}" fill="none"/>`);
  T.push(`<text x="${sx0}" y="${sy0 - 18}" font-size="${fs3}" fill="${INK}">${sm >= 1000 ? sm / 1000 + ' KM' : sm + ' M'}</text>`);
  // title
  const ty = portrait ? 92 : 64;
  T.push(`<text x="${portrait ? 60 : 50}" y="${ty}" font-size="${portrait ? 44 : 32}" fill="${INK}">${plan.site.toUpperCase()}</text>`);
  T.push(`<text x="${portrait ? 60 : 50}" y="${ty + (portrait ? 40 : 30)}" font-size="${fs3}" fill="${DIM}">${core ? 'CORE' : 'BASE PLAN'}  ·  ${mode === 'core' ? '' : ''}${(plan.contour_m || view.interval)} M CONTOURS</text>`);

  const defs = `<defs>
    <pattern id="hatch" width="${portrait ? 16 : 12}" height="${portrait ? 16 : 12}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="${portrait ? 16 : 12}" stroke="${INK}" stroke-opacity="0.22" stroke-width="${line}"/></pattern>
    <pattern id="dots" width="12" height="12" patternUnits="userSpaceOnUse"><circle cx="6" cy="6" r="1.6" fill="${COL.cargo}" fill-opacity="0.7"/></pattern>
  </defs>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${defs}
    <image href="${view.reliefUrl}" x="0" y="0" width="${w}" height="${h}"/>
    ${L.join('\n')}
    ${T.join('\n')}
  </svg>`;
}

function locatorSvg(plan, view) {
  const { box, w, h } = view;
  const [x0, z0, x1] = box;
  const mpp = (x1 - x0) / w;
  const X = (x) => (x - x0) / mpp, Z = (z) => (z - box[1]) / mpp;
  const T = [];
  const lab = (t, x, z, size, color = INK, dy = 0, anchor = 'middle') => {
    T.push(`<text x="${X(x).toFixed(1)}" y="${(Z(z) + dy).toFixed(1)}" font-size="${size}" fill="${color}" text-anchor="${anchor}" class="halo">${esc(t)}</text>`);
    T.push(`<text x="${X(x).toFixed(1)}" y="${(Z(z) + dy).toFixed(1)}" font-size="${size}" fill="${color}" text-anchor="${anchor}">${esc(t)}</text>`);
  };
  const ob = plan.old_base, nb = plan.axis.origin;
  T.push(`<circle cx="${X(ob[0])}" cy="${Z(ob[1])}" r="9" fill="none" stroke="${DIM}" stroke-width="2"/>`);
  T.push(`<circle cx="${X(nb[0])}" cy="${Z(nb[1])}" r="11" fill="${ACCENT}" stroke="#120c0a" stroke-width="2"/>`);
  const ov = view.overviewBox;
  T.push(`<rect x="${X(ov[0])}" y="${Z(ov[1])}" width="${(ov[2] - ov[0]) / mpp}" height="${(ov[3] - ov[1]) / mpp}" fill="none" stroke="${INK}" stroke-width="2" stroke-dasharray="6 5"/>`);
  const right = nb[0] > ob[0];
  lab('NEW BASE', nb[0], nb[1], 30, ACCENT, -26);
  lab('OLD BASE', ob[0], ob[1], 24, DIM, 44);
  for (const [t, x, z, s, c] of view.labels) lab(t, x, z, s, c || INK);
  const sm = niceScale(mpp, 300), spx = sm / mpp;
  T.push(`<path d="M50,${h - 70} v10 h${spx} v-10" stroke="${INK}" stroke-width="2" fill="none"/>`);
  T.push(`<text x="50" y="${h - 84}" font-size="22" fill="${INK}">${sm / 1000} KM</text>`);
  T.push(`<path d="M${w - 60},${116} L${w - 60},${70} M${w - 69},${84} L${w - 60},${70} L${w - 51},${84}" stroke="${INK}" stroke-width="2" fill="none"/>`);
  T.push(`<text x="${w - 60}" y="58" font-size="24" fill="${INK}" text-anchor="middle">N</text>`);
  T.push(`<text x="50" y="80" font-size="40" fill="${INK}">${plan.site.toUpperCase()}</text>`);
  T.push(`<text x="50" y="116" font-size="22" fill="${DIM}">WHERE THE BASE MOVES</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><image href="${view.reliefUrl}" x="0" y="0" width="${w}" height="${h}"/>${T.join('\n')}</svg>`;
}

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  for (const site of sites) {
    const plan = JSON.parse(fs.readFileSync(`${OUT}/plan-${site}.json`, 'utf8'));
    const budget = JSON.parse(fs.readFileSync(`${OUT}/budget-${site}.json`, 'utf8'));
    plan.installed = budget.installed;
    const allPts = [
      ...plan.districts.flatMap((d) => d.polygon),
      ...plan.reactors.flatMap((r) => [[r.pos[0] - r.keep_out_m, r.pos[1] - r.keep_out_m], [r.pos[0] + r.keep_out_m, r.pos[1] + r.keep_out_m]]),
    ];
    const ov = bboxOf(allPts);
    const cc = plan.view.core_centre, ch = plan.view.core_half;
    const coreBox = [cc[0] - ch, cc[1] - ch, cc[0] + ch, cc[1] + ch];
    const ice = site === 'korolev';
    const iv = site === 'jezero' ? { ov: 10, core: 2, loc: 100 } : { ov: 20, core: 5, loc: 200 };
    const views = [
      { name: 'overview', box: fitBox(ov, 1.5), w: 2400, h: 1600, mode: 'overview', interval: iv.ov },
      { name: 'overview-portrait', box: fitBox(site === 'korolev' ? bboxOf([...plan.districts.filter((d) => d.id !== 'fleet').flatMap((d) => d.polygon)]) : ov, 1170 / 2080, 0.08), w: 1170, h: 2080, mode: 'overview', portrait: true, interval: iv.ov },
      { name: 'core', box: fitBox(coreBox, 1.5, 0.0), w: 2400, h: 1600, mode: 'core', interval: iv.core },
      { name: 'core-portrait', box: fitBox(coreBox, 1170 / 2080, 0.0), w: 1170, h: 2080, mode: 'core', portrait: true, interval: iv.core },
    ];
    // locator
    const crater = site === 'jezero' ? { c: [7267, 3832], r: 22500 } : { c: [-13496, -24073], r: 41000 };
    const half = crater.r * 1.25;
    const loc = { name: 'locator', box: [crater.c[0] - half, crater.c[1] - half, crater.c[0] + half, crater.c[1] + half], w: 1170, h: 1170, interval: iv.loc, locator: true,
      labels: site === 'jezero'
        ? [['JEZERO CRATER', crater.c[0], crater.c[1] + 4000, 30], ['DELTA', -6000, -2000, 26, DIM], ['RIM', crater.c[0] + 24000, crater.c[1], 24, DIM]]
        : [['ICE DOME', crater.c[0], crater.c[1], 32, '#22303c'], ['KOROLEV CRATER', crater.c[0], crater.c[1] + 36000, 28]],
      overviewBox: views[0].box };
    const reliefViews = [...views, loc].map((v) => ({ site, box: v.box, w: v.w, h: v.h, interval: v.interval, ice, out: `${TMP}/${site}-${v.name}.png`,
      exaggerate: v.locator ? (site === 'jezero' ? 6 : 4) : (v.mode === 'core' ? 4 : (site === 'jezero' ? 3 : 2)), smooth: site === 'korolev' && !v.locator ? (v.mode === 'core' ? 6 : 3) : 0 }));
    fs.writeFileSync(`${TMP}/views-${site}.json`, JSON.stringify(reliefViews));
    console.log(execFileSync('python3', ['-I', path.join(here, 'relief.py'), `${TMP}/views-${site}.json`]).toString().trim());
    for (const v of [...views, loc]) {
      v.reliefUrl = 'data:image/png;base64,' + fs.readFileSync(`${TMP}/${site}-${v.name}.png`).toString('base64');
      plan.contour_m = v.interval;
      const svg = v.locator ? locatorSvg(plan, v) : svgFor(plan, budget, v);
      const html = `<!doctype html><html><head><style>
        @font-face { font-family: Plex; src: url(data:font/woff2;base64,${font}) format('woff2'); font-weight: 500; }
        @font-face { font-family: Plex; src: url(data:font/woff2;base64,${font4}) format('woff2'); font-weight: 400; }
        html, body { margin: 0; background: #1c1a17; }
        text { font-family: Plex; font-weight: 500; letter-spacing: 0.08em; }
        text.halo { stroke: #120c0a; stroke-width: 5px; stroke-opacity: 0.75; stroke-linejoin: round; }
      </style></head><body>${svg}</body></html>`;
      await page.setViewportSize({ width: v.w, height: v.h });
      await page.setContent(html, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready);
      const out = `${OUT}/${site}-${v.name}.png`;
      await page.screenshot({ path: out, clip: { x: 0, y: 0, width: v.w, height: v.h } });
      console.log('wrote', out, v.box.map((n) => Math.round(n)).join(','));
    }
  }
  await browser.close();
}
main();
