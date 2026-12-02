// A plan picture of a patch of a site, for working out and checking machine programs:
// the shared terrain's heights (shade and half-metre contours) and worked surfaces,
// placements with the keep-out the engine gives them, and tracks from a sampled run.
//   node tools/machines/map.mjs jezero -790,-1530,-630,-1290 out.png [--scale 4] [--tracks tracks.json]
// tracks.json: { "<id>": [[x, z, activity], ...] } as tools/machines/check.mjs writes it.
import fs from 'node:fs';
import sharp from 'sharp';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { computeDesign } from '../../shared/design.js';
import { machineModel } from '../../shared/sim/model.js';
import { ROOT } from './lab.mjs';

const [site, boxArg, out] = process.argv.slice(2);
const opt = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const [x0, z0, x1, z1] = boxArg.split(',').map(Number), scale = Number(opt('scale', 4));
const W = Math.round((x1 - x0) * scale), H = Math.round((z1 - z0) * scale);
const model = await loadTerrainModel(site);
const layout = JSON.parse(fs.readFileSync(`${ROOT}content/season0/site-${site}.json`));
const SURF = { floor: [150, 140, 125], plaza: [160, 150, 135], apron: [150, 135, 120], platform: [170, 160, 150], slab: [190, 190, 195], road: [200, 185, 160], avenue: [210, 195, 170],
  pit: [90, 80, 75], quarry: [120, 85, 60], berm: [140, 100, 70], heap: [175, 120, 80], backfill: [130, 100, 80], fill: [150, 110, 80], cut: [110, 80, 60] };
const img = Buffer.alloc(W * H * 3);
let lo = Infinity, hi = -Infinity;
const hs = new Float32Array(W * H);
for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
  const h = model.heightAt(x0 + (i + 0.5) / scale, z0 + (j + 0.5) / scale);
  hs[j * W + i] = h; if (h < lo) lo = h; if (h > hi) hi = h;
}
for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
  const x = x0 + (i + 0.5) / scale, z = z0 + (j + 0.5) / scale, h = hs[j * W + i];
  const s = model.surfaceAt(x, z), m = model.materialAt(x, z);
  let c = SURF[s] ?? (m === 'ice' ? [220, 235, 245] : m === 'rock' ? [95, 85, 85] : m === 'dust' ? [165, 105, 75] : m === 'loose' ? [160, 115, 85] : m === 'ice_cemented' ? [150, 140, 150] : [140, 90, 62]);
  const e = hs[j * W + Math.min(W - 1, i + 1)], sth = hs[Math.min(H - 1, j + 1) * W + i];
  const shade = Math.max(0.55, Math.min(1.3, 1 + ((h - e) + (h - sth)) * scale * 0.35));
  const contour = Math.floor(h * 2) !== Math.floor(e * 2) || Math.floor(h * 2) !== Math.floor(sth * 2);
  const o = (j * W + i) * 3;
  for (let k = 0; k < 3; k++) img[o + k] = Math.max(0, Math.min(255, c[k] * shade * (contour ? 0.8 : 1)));
}
const px = (x) => ((x - x0) * scale).toFixed(1), pz = (z) => ((z - z0) * scale).toFixed(1);
const svg = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="monospace" font-size="10">`];
const radii = new Map();
const radiusOf = (file) => {
  if (!radii.has(file)) { const d = JSON.parse(fs.readFileSync(`${ROOT}content/season0/${file}`)); const st = computeDesign(d); radii.set(file, machineModel(st, d)); }
  return radii.get(file);
};
for (const a of layout.areas) svg.push(`<polygon points="${a.polygon.map((p) => px(p[0]) + ',' + pz(p[1])).join(' ')}" fill="none" stroke="#7cf" stroke-dasharray="4 3" stroke-width="1"/>`);
for (const p of layout.placements) {
  if (p.pos[0] < x0 - 30 || p.pos[0] > x1 + 30 || p.pos[1] < z0 - 30 || p.pos[1] > z1 + 30 || p.file === 'reactor-unit.json') continue;
  const r = radiusOf(p.file).structure_radius_m;
  svg.push(`<circle cx="${px(p.pos[0])}" cy="${pz(p.pos[1])}" r="${(r * scale).toFixed(1)}" fill="rgba(0,0,0,0.25)" stroke="#000" stroke-width="0.6"/>`);
  if (p.key && p.file !== 'fold-array.json' && p.file !== 'lamp-post.json') svg.push(`<text x="${px(p.pos[0])}" y="${pz(p.pos[1])}" fill="#fff" text-anchor="middle">${p.key}</text>`);
}
for (const m of layout.machines) {
  svg.push(`<circle cx="${px(m.pos[0])}" cy="${pz(m.pos[1])}" r="${(radiusOf(m.file).radius_m * scale).toFixed(1)}" fill="none" stroke="#ff0" stroke-width="1"/>`);
  svg.push(`<text x="${px(m.pos[0])}" y="${(Number(pz(m.pos[1])) - 6).toFixed(1)}" fill="#ff0" text-anchor="middle">${m.key}</text>`);
}
const tracksFile = opt('tracks');
if (tracksFile) {
  const tracks = JSON.parse(fs.readFileSync(tracksFile));
  const COL = { drive: '#fff', dig: '#f33', dump: '#fa0', transfer: '#0f0', load: '#0c8', grade: '#f6f', sinter: '#f80', charge: '#0ff', wait: '#888', waiting: '#66f', paused: '#444', idle: '#999' };
  let n = 0;
  for (const [id, pts] of Object.entries(tracks)) {
    if (!pts.length) continue;
    const hue = (n++ * 67) % 360;
    svg.push(`<polyline points="${pts.map((p) => px(p[0]) + ',' + pz(p[1])).join(' ')}" fill="none" stroke="hsl(${hue},90%,70%)" stroke-width="1" opacity="0.8"/>`);
    for (const p of pts) if (p[2] !== 'drive') svg.push(`<circle cx="${px(p[0])}" cy="${pz(p[1])}" r="2.2" fill="${COL[p[2]] ?? '#fff'}"/>`);
    const e = pts.at(-1);
    svg.push(`<text x="${px(e[0])}" y="${(Number(pz(e[1])) + 12).toFixed(1)}" fill="hsl(${hue},90%,80%)" text-anchor="middle">${id.replace(/^season0-\w+-machine-/, '')}</text>`);
  }
}
for (let x = Math.ceil(x0 / 20) * 20; x < x1; x += 20) svg.push(`<line x1="${px(x)}" y1="0" x2="${px(x)}" y2="${H}" stroke="rgba(255,255,255,0.12)"/><text x="${px(x)}" y="10" fill="#fff">${x}</text>`);
for (let z = Math.ceil(z0 / 20) * 20; z < z1; z += 20) svg.push(`<line y1="${pz(z)}" x1="0" y2="${pz(z)}" x2="${W}" stroke="rgba(255,255,255,0.12)"/><text y="${pz(z)}" x="2" fill="#fff">${z}</text>`);
svg.push('</svg>');
await sharp(img, { raw: { width: W, height: H, channels: 3 } }).composite([{ input: Buffer.from(svg.join('')) }]).png().toFile(out);
console.log(out, W, H, 'heights', lo.toFixed(2), hi.toFixed(2));
