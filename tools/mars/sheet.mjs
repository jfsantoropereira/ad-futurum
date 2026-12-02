#!/usr/bin/env node
// Side-by-side sheet with a one-word caption under each picture.
//   node tools/mars/sheet.mjs out.png "BEFORE=a.png" "AFTER=b.png" ...
import sharp from 'sharp';
const [out, ...items] = process.argv.slice(2);
const list = items.map((s) => { const k = s.indexOf('='); return { label: s.slice(0, k), file: s.slice(k + 1) }; });
const metas = await Promise.all(list.map((i) => sharp(i.file).metadata()));
const h = Math.max(...metas.map((m) => m.height)), gap = 16, strip = 56;
let x = gap; const comps = []; let svg = '';
for (let i = 0; i < list.length; i++) {
  comps.push({ input: list[i].file, left: x, top: gap });
  svg += `<text x="${x}" y="${gap + h + 38}" font-family="monospace" font-size="26" letter-spacing="3" fill="#e9e2d6">${list[i].label}</text>`;
  x += metas[i].width + gap;
}
const W = x, H = h + gap + strip + gap;
comps.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${svg}</svg>`), left: 0, top: 0 });
await sharp({ create: { width: W, height: H, channels: 3, background: '#1b1a19' } }).composite(comps).png().toFile(out);
console.log('saved', out);
