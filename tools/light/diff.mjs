#!/usr/bin/env node
// Pixel difference of two PNGs: node tools/light/diff.mjs a.png b.png [y0 y1]
// Optional row range skips the HUD text. Prints differing pixels and the largest channel difference.
import sharp from 'sharp';
const [a, b, y0 = '0', y1] = process.argv.slice(2);
const A = await sharp(a).raw().toBuffer({ resolveWithObject: true }), B = await sharp(b).raw().toBuffer({ resolveWithObject: true });
if (A.info.width !== B.info.width || A.info.height !== B.info.height) { console.log('sizes differ'); process.exit(1); }
const { width, height, channels } = A.info;
let n = 0, max = 0;
for (let y = Number(y0); y < Number(y1 ?? height); y++) for (let x = 0; x < width; x++) {
  const o = (y * width + x) * channels;
  let d = 0;
  for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(A.data[o + c] - B.data[o + c]));
  if (d > 0) n++;
  if (d > max) max = d;
}
console.log(`${width}x${height}: ${n} pixels differ, largest difference ${max}/255`);
