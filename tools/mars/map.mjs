#!/usr/bin/env node
// Top-down map of a site's ground, straight from terrain.js (no browser):
// hillshade, slope tint, material tint, and a labelled grid. For finding
// buildable flats and checking formations.
//   node tools/mars/map.mjs <site> <cx> <cz> <span_m> <out.png> [--px 900] [--cell 0] [--grid 500] [--sun 300,25]
//        [--mark x,z,label ...] [--flat] [--base]   (--flat tints slope < 5 deg green; --base loads the base, grades its pads and outlines them)
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';

const args = process.argv.slice(2);
const pos = args.filter((a, i) => !a.startsWith('--') && !/^--(px|cell|grid|sun|mark|terrain)$/.test(args[i - 1] || ''));
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const all = (n) => args.flatMap((a, i) => (a === '--' + n ? [args[i + 1]] : []));
const [site, cxS, czS, spanS, out] = pos;
const cx = Number(cxS), cz = Number(czS), span = Number(spanS);
const px = Number(opt('px', 900)), grid = Number(opt('grid', 500));
const root = new URL('../../', import.meta.url);

const realFetch = globalThis.fetch;
globalThis.fetch = async (path) => {
  const rel = String(path).startsWith('/mars/') ? `client/public${path}` : String(path).slice(1);
  try { return new Response(await readFile(new URL(rel, root))); } catch { return new Response(null, { status: 404 }); }
};
let terrain, pads = [];
if (args.includes('--base')) {
  // With the base's pads set, as in the game (at Korolev the ice cliff stands back from them).
  const { loadSite } = await import('./_site.mjs');
  const loaded = await loadSite(site);
  terrain = loaded.terrain; pads = loaded.base.pads;
} else {
  const { createTerrain } = await import(opt('terrain', '../../client/src/scenes/mars/terrain.js'));
  terrain = await createTerrain(site);
}
globalThis.fetch = realFetch;

const m = span / px, cell = Number(opt('cell', 0)) || m;
const h = new Float32Array((px + 2) * (px + 2));
const g = terrain.groundAt;
for (let j = 0; j < px + 2; j++) for (let i = 0; i < px + 2; i++) h[j * (px + 2) + i] = g(cx - span / 2 + (i - 0.5) * m, cz - span / 2 + (j - 0.5) * m, cell);
const [saz, sel] = opt('sun', '300,28').split(',').map(Number);
const sx = Math.sin(saz * Math.PI / 180) * Math.cos(sel * Math.PI / 180), sz = -Math.cos(saz * Math.PI / 180) * Math.cos(sel * Math.PI / 180), sy = Math.sin(sel * Math.PI / 180);
const buf = Buffer.alloc(px * px * 3);
let lo = Infinity, hi = -Infinity, flat = 0;
for (let j = 0; j < px; j++) for (let i = 0; i < px; i++) {
  const o = (j + 1) * (px + 2) + i + 1;
  const dx = (h[o + 1] - h[o - 1]) / (2 * m), dz = (h[o + px + 2] - h[o - px - 2]) / (2 * m);
  const l = Math.hypot(dx, 1, dz), nx = -dx / l, ny = 1 / l, nz = -dz / l;
  const slope = Math.atan(Math.hypot(dx, dz)) * 57.2958;
  let s = Math.max(0, nx * sx + ny * sy + nz * sz) / sy * 0.62;
  s = Math.min(1.25, 0.25 + s);
  const x = cx - span / 2 + (i + 0.5) * m, z = cz - span / 2 + (j + 0.5) * m;
  let r = 205, gg = 150, b = 110;
  if (terrain._field.iceAt(x, z) > 0.5) { r = 200; gg = 225; b = 240; }
  else if (slope > 30) { r = 120; gg = 60; b = 60; } else if (slope > 18) { r = 165; gg = 100; b = 80; }
  else if (args.includes('--flat') && slope < 5) { r = 150; gg = 190; b = 120; }
  if (slope < 5) flat++;
  const p = (j * px + i) * 3;
  buf[p] = Math.min(255, r * s); buf[p + 1] = Math.min(255, gg * s); buf[p + 2] = Math.min(255, b * s);
  if (h[o] < lo) lo = h[o]; if (h[o] > hi) hi = h[o];
}
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" font-family="monospace" font-size="11">`;
const X = (x) => (x - (cx - span / 2)) / m, Z = (z) => (z - (cz - span / 2)) / m;
for (let v = Math.ceil((cx - span / 2) / grid) * grid; v < cx + span / 2; v += grid) svg += `<line x1="${X(v)}" y1="0" x2="${X(v)}" y2="${px}" stroke="#000" stroke-opacity="${v === 0 ? 0.6 : 0.22}"/><text x="${X(v) + 2}" y="11" fill="#000">${v}</text>`;
for (let v = Math.ceil((cz - span / 2) / grid) * grid; v < cz + span / 2; v += grid) svg += `<line x1="0" y1="${Z(v)}" x2="${px}" y2="${Z(v)}" stroke="#000" stroke-opacity="${v === 0 ? 0.6 : 0.22}"/><text x="2" y="${Z(v) - 2}" fill="#000">${v}</text>`;
for (const mk of all('mark')) { const [x, z, label] = mk.split(','); svg += `<circle cx="${X(+x)}" cy="${Z(+z)}" r="5" fill="none" stroke="#06f" stroke-width="2"/><text x="${X(+x) + 7}" y="${Z(+z) + 4}" fill="#03c">${label || ''}</text>`; }
for (const p of pads) svg += `<rect x="${X(p.x) - p.hx / m}" y="${Z(p.z) - p.hz / m}" width="${2 * p.hx / m}" height="${2 * p.hz / m}" transform="rotate(${-p.rot * 57.2958} ${X(p.x)} ${Z(p.z)})" fill="none" stroke="#c00" stroke-width="1"/>`;
svg += '</svg>';
await sharp(buf, { raw: { width: px, height: px, channels: 3 } }).composite([{ input: Buffer.from(svg) }]).png().toFile(out);
console.log(out, `height ${lo.toFixed(0)}..${hi.toFixed(0)} m, flat(<5deg) ${(100 * flat / px / px).toFixed(0)}%`, `${m.toFixed(1)} m/px`);
