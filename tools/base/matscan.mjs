// Material scan for siting (shared model's materials, shaded, ice setback darkened): node tools/base/matscan.mjs site x0 z0 x1 z1 mpp out.png
import sharp from 'sharp';
import { ground } from './ground.mjs';
const [site, ...r] = process.argv.slice(2);
const [x0, z0, x1, z1, mpp] = r.slice(0, 5).map(Number), out = r[5];
const g = await ground(site);
const W = Math.round((x1 - x0) / mpp), H = Math.round((z1 - z0) / mpp);
const buf = Buffer.alloc(W * H * 3);
const C = { dust: [230, 200, 160], loose: [215, 140, 80], regolith: [175, 105, 80], ice_cemented: [100, 130, 180], rock: [60, 45, 40], ice: [235, 240, 245] };
for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
  const x = x0 + (i + 0.5) * mpp, z = z0 + (j + 0.5) * mpp;
  let c = C[g.mat(x, z)] || [255, 0, 255];
  const hx = g.h(x + mpp, z, 4) - g.h(x - mpp, z, 4), hz = g.h(x, z + mpp, 4) - g.h(x, z - mpp, 4);
  const sh = 0.85 + 0.25 * (-hx + hz) / mpp;
  if (g.ice(x, z) > -150 && g.ice(x, z) < 0) c = c.map((v) => v * 0.8);
  const o = (j * W + i) * 3; for (let k = 0; k < 3; k++) buf[o + k] = Math.max(0, Math.min(255, c[k] * sh));
}
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="monospace" font-size="12">`;
const step = 250;
for (let v = Math.ceil(x0 / step) * step; v < x1; v += step) svg += `<line x1="${(v - x0) / mpp}" y1="0" x2="${(v - x0) / mpp}" y2="${H}" stroke="#000" stroke-opacity="0.3"/><text x="${(v - x0) / mpp + 2}" y="12">${v}</text>`;
for (let v = Math.ceil(z0 / step) * step; v < z1; v += step) svg += `<line x1="0" y1="${(v - z0) / mpp}" x2="${W}" y2="${(v - z0) / mpp}" stroke="#000" stroke-opacity="0.3"/><text x="2" y="${(v - z0) / mpp - 2}">${v}</text>`;
for (const f of g.flats) svg += `<rect x="${(f.x - f.hx - x0) / mpp}" y="${(f.z - f.hz - z0) / mpp}" width="${2 * f.hx / mpp}" height="${2 * f.hz / mpp}" fill="none" stroke="#fff" stroke-dasharray="6 4"/>`;
svg += '</svg>';
await sharp(buf, { raw: { width: W, height: H, channels: 3 } }).composite([{ input: Buffer.from(svg) }]).png().toFile(out);
console.log(out, W, H);
