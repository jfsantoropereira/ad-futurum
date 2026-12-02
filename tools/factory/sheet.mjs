#!/usr/bin/env node
// Contact sheet: node tools/factory/sheet.mjs out.png w h a.png b.png ...
import sharp from 'sharp';
const [out, w, h, ...files] = process.argv.slice(2);
const W = Number(w), H = Number(h), cols = Math.min(files.length, 4), rows = Math.ceil(files.length / cols);
const tiles = await Promise.all(files.map((f) => sharp(f).resize(W, H).toBuffer()));
await sharp({ create: { width: cols * W + (cols - 1) * 6, height: rows * H + (rows - 1) * 6, channels: 3, background: '#ffffff' } })
  .composite(tiles.map((input, i) => ({ input, left: (i % cols) * (W + 6), top: Math.floor(i / cols) * (H + 6) })))
  .png().toFile(out);
