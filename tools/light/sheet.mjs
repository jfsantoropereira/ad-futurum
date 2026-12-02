#!/usr/bin/env node
// Contact sheet: node tools/light/sheet.mjs out.png cols a.png b.png ...
import sharp from 'sharp';
const [out, colsArg, ...files] = process.argv.slice(2);
const cols = Number(colsArg);
const metas = await Promise.all(files.map((f) => sharp(f).metadata()));
const w = Math.max(...metas.map((m) => m.width)), h = Math.max(...metas.map((m) => m.height));
const rows = Math.ceil(files.length / cols), gap = 8;
await sharp({ create: { width: cols * (w + gap) + gap, height: rows * (h + gap) + gap, channels: 3, background: '#202020' } })
  .composite(files.map((f, i) => ({ input: f, left: gap + (i % cols) * (w + gap), top: gap + Math.floor(i / cols) * (h + gap) })))
  .png().toFile(out);
console.log('saved', out);
