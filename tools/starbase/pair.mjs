#!/usr/bin/env node
// Puts two screenshots side by side for a before/after check.
//   node tools/starbase/pair.mjs <left.png> <right.png> <out.png> [--crop x,y,w,h]
import sharp from 'sharp';
const args = process.argv.slice(2), i = args.indexOf('--crop');
const crop = i >= 0 ? args.splice(i, 2)[1].split(',').map(Number) : null;
const [left, right, out] = args;
const load = async (f) => {
  let s = sharp(f);
  if (crop) s = s.extract({ left: crop[0], top: crop[1], width: crop[2], height: crop[3] });
  return s.png().toBuffer({ resolveWithObject: true });
};
const a = await load(left), b = await load(right), gap = 8;
await sharp({ create: { width: a.info.width + b.info.width + gap, height: Math.max(a.info.height, b.info.height), channels: 3, background: '#ffffff' } })
  .composite([{ input: a.data, left: 0, top: 0 }, { input: b.data, left: a.info.width + gap, top: 0 }])
  .png().toFile(out);
console.log('saved', out);
