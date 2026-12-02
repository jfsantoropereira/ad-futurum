#!/usr/bin/env node
// Contact sheet with captions, every picture scaled to one height.
//   node tools/base/sheet.mjs out.png [--h 844] [--cols 6] "LABEL=a.png" b.png ...
// A bare file name is captioned with its own name.
import sharp from 'sharp';
import path from 'node:path';

const args = process.argv.slice(2);
const take = (name, d) => { const i = args.indexOf('--' + name); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return Number(v); };
const H = take('h', 844), cols = take('cols', 6);
const [out, ...items] = args;
const list = items.map((s) => { const k = s.indexOf('='); return k > 0 ? { label: s.slice(0, k), file: s.slice(k + 1) } : { label: path.basename(s, '.png'), file: s }; });
const gap = 12, strip = 34;
const cells = [];
for (const it of list) {
  const m = await sharp(it.file).metadata();
  const w = Math.round(m.width * H / m.height);
  cells.push({ ...it, w, buf: await sharp(it.file).resize(w, H).png().toBuffer() });
}
const rows = [];
for (let i = 0; i < cells.length; i += cols) rows.push(cells.slice(i, i + cols));
const W = Math.max(...rows.map((r) => r.reduce((a, c) => a + c.w + gap, gap)));
const comps = [];
let svg = '', y = gap;
for (const r of rows) {
  let x = gap;
  for (const c of r) {
    comps.push({ input: c.buf, left: x, top: y });
    svg += `<text x="${x}" y="${y + H + 23}" font-family="monospace" font-size="15" letter-spacing="2" fill="#e9e2d6">${c.label.toUpperCase().replace(/&/g, '+')}</text>`;
    x += c.w + gap;
  }
  y += H + strip + gap;
}
comps.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${y}">${svg}</svg>`), left: 0, top: 0 });
await sharp({ create: { width: W, height: y, channels: 3, background: '#1b1a19' } }).composite(comps).png().toFile(out);
console.log('saved', out);
