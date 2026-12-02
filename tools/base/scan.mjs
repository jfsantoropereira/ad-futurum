#!/usr/bin/env node
// Slope-class map for siting: < 3, 3-5, 5-8, 8-12, > 12 degrees, the ice and
// its 150 m setback, landmark feet, the terrain's building flats, optional
// polygons from a JSON file. For choosing ground, not for the owner.
//   node tools/base/scan.mjs <site> <x0> <z0> <x1> <z1> <out.png> [--mpp 4] [--grid 250] [--poly file.json]
import fs from 'node:fs';
import sharp from 'sharp';
import { ground } from './ground.mjs';

const a = process.argv.slice(2);
const opt = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; };
const [site, ...rest] = a;
const [x0, z0, x1, z1] = rest.slice(0, 4).map(Number), out = rest[4];
const mpp = Number(opt('mpp', 4)), gridM = Number(opt('grid', 250));
const g = await ground(site);
const G = g.grid(x0 - mpp, z0 - mpp, x1 + mpp, z1 + mpp, mpp);
const W = Math.round((x1 - x0) / mpp), H = Math.round((z1 - z0) / mpp);
const buf = Buffer.alloc(W * H * 3);
const pal = [[120, 170, 100], [175, 190, 110], [205, 165, 105], [190, 115, 80], [120, 60, 55]];
for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
  const x = x0 + (i + 0.5) * mpp, z = z0 + (j + 0.5) * mpp;
  const s = G.slope(x, z);
  let c = pal[s < 3 ? 0 : s < 5 ? 1 : s < 8 ? 2 : s < 12 ? 3 : 4];
  const hx = (G.at(x + mpp, z) - G.at(x - mpp, z)) / (2 * mpp), hz = (G.at(x, z + mpp) - G.at(x, z - mpp)) / (2 * mpp);
  let shade = 0.85 + 0.5 * (-hx * 0.6 + hz * 0.6);
  if ((i + j) % 2 === 0 || true) {
    const d = g.ice(x, z);
    if (d > 0) c = [200, 220, 235];
    else if (d > -150) c = c.map((v, k) => v * 0.6 + [90, 140, 220][k] * 0.4);
  }
  if (g.landmark(x, z) > 0.01) c = c.map((v) => v * 0.55);
  const o = (j * W + i) * 3;
  for (let k = 0; k < 3; k++) buf[o + k] = Math.max(0, Math.min(255, c[k] * shade));
}
const X = (x) => ((x - x0) / mpp).toFixed(1), Z = (z) => ((z - z0) / mpp).toFixed(1);
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="monospace" font-size="12">`;
for (let v = Math.ceil(x0 / gridM) * gridM; v < x1; v += gridM) svg += `<line x1="${X(v)}" y1="0" x2="${X(v)}" y2="${H}" stroke="#000" stroke-opacity="0.25"/><text x="${+X(v) + 2}" y="12">${v}</text>`;
for (let v = Math.ceil(z0 / gridM) * gridM; v < z1; v += gridM) svg += `<line x1="0" y1="${Z(v)}" x2="${W}" y2="${Z(v)}" stroke="#000" stroke-opacity="0.25"/><text x="2" y="${+Z(v) - 2}">${v}</text>`;
for (const f of g.flats) svg += `<rect x="${X(f.x - f.hx)}" y="${Z(f.z - f.hz)}" width="${2 * f.hx / mpp}" height="${2 * f.hz / mpp}" fill="none" stroke="#fff" stroke-dasharray="6 4"/>`;
for (const f of g.features) svg += `<text x="${X(f.x)}" y="${Z(f.z)}" fill="#fff">${f.name}</text>`;
const pf = opt('poly', null);
if (pf) for (const p of JSON.parse(fs.readFileSync(pf, 'utf8'))) {
  if (p.circle) svg += `<circle cx="${X(p.circle[0])}" cy="${Z(p.circle[1])}" r="${p.circle[2] / mpp}" fill="none" stroke="${p.color || '#00f'}" stroke-width="1.5"/>`;
  else if (p.line) svg += `<polyline points="${p.line.map(([x, z]) => `${X(x)},${Z(z)}`).join(' ')}" fill="none" stroke="${p.color || '#00f'}" stroke-width="${p.w || 2}"/>`;
  else svg += `<polygon points="${p.poly.map(([x, z]) => `${X(x)},${Z(z)}`).join(' ')}" fill="${p.fill || 'none'}" fill-opacity="0.25" stroke="${p.color || '#00f'}" stroke-width="2"/>`;
  if (p.label) { const q = p.at || p.poly?.[0] || p.line?.[0] || p.circle; svg += `<text x="${X(q[0])}" y="${Z(q[1])}" fill="#003" font-size="13">${p.label}</text>`; }
}
svg += '</svg>';
await sharp(buf, { raw: { width: W, height: H, channels: 3 } }).composite([{ input: Buffer.from(svg) }]).png().toFile(out);
console.log(out, W, H);
