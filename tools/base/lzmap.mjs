// Debug picture of part of a base: the final ground shaded, with graded outlines, roads, blast berms and ships.
//   node tools/base/lzmap.mjs <site> <x0> <z0> <size m> [out.png]
import fs from 'node:fs';
import sharp from 'sharp';
import { loadTerrainModel } from '../../shared/terrain/node.js';
const [site, x0, z0, size] = [process.argv[2], +process.argv[3], +process.argv[4], +process.argv[5]];
const out = process.argv[6] || `/tmp/adf-r2/fix2a/lead/lz-${site}.png`;
const m = await loadTerrainModel(site);
const L = JSON.parse(fs.readFileSync(`/tmp/adf-r2/merge/content/season0/site-${site}.json`));
const N = 600, px = size / N;
const buf = Buffer.alloc(N * N * 3);
let lo = Infinity, hi = -Infinity; const H = new Float64Array(N * N);
for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const h = m.heightAt(x0 + i * px, z0 + j * px); H[j * N + i] = h; lo = Math.min(lo, h); hi = Math.max(hi, h); }
for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
  const h = H[j * N + i], t = (h - lo) / (hi - lo + 1e-9);
  const hx = i + 1 < N ? H[j * N + i + 1] : h, hz = j + 1 < N ? H[(j + 1) * N + i] : h, sl = Math.hypot(hx - h, hz - h) / px;
  const shade = Math.max(0, 1 - sl * 1.2);
  const c = Math.floor(h / 2) % 2 ? 0.9 : 1;
  buf[(j * N + i) * 3] = 80 + 150 * t * shade * c; buf[(j * N + i) * 3 + 1] = 60 + 100 * t * shade * c; buf[(j * N + i) * 3 + 2] = 50 + 60 * shade * c;
}
const X = (x) => ((x - x0) / px).toFixed(1), Z = (z) => ((z - z0) / px).toFixed(1);
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${N}" height="${N}">`;
for (const g of L.graded.filter((g) => g.polygon && g.kind !== 'reactor_pit')) svg += `<polygon points="${g.polygon.map((p) => X(p[0]) + ',' + Z(p[1])).join(' ')}" fill="none" stroke="#9cf" stroke-width="1"/>`;
for (const l of L.links.filter((l) => l.type === 'road')) svg += `<polyline points="${l.points.map((p) => X(p[0]) + ',' + Z(p[1])).join(' ')}" fill="none" stroke="#fff" stroke-width="${Math.max(1, l.width_m / px)}" stroke-opacity="0.8"/><text x="${X(l.points.at(-1)[0])}" y="${Z(l.points.at(-1)[1])}" fill="#ff0" font-size="10">${l.id}</text>`;
for (const b of L.berms.filter((b) => b.kind === 'blast')) svg += `<polyline points="${b.points.map((p) => X(p[0]) + ',' + Z(p[1])).join(' ')}" stroke="#f60" stroke-width="3" fill="none"/>`;
for (const p of L.placements.filter((p) => p.file === 'starship.json')) svg += `<circle cx="${X(p.pos[0])}" cy="${Z(p.pos[1])}" r="4" fill="#fff"/><text x="${+X(p.pos[0]) + 5}" y="${Z(p.pos[1])}" fill="#fff" font-size="10">${p.key}</text>`;
svg += `<text x="5" y="15" fill="#fff" font-size="12">${site} ${x0},${z0} ${size} m; heights ${lo.toFixed(0)}..${hi.toFixed(0)}</text></svg>`;
await sharp(buf, { raw: { width: N, height: N, channels: 3 } }).composite([{ input: Buffer.from(svg) }]).png().toFile(out);
console.log(out);
