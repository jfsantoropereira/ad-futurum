#!/usr/bin/env node
// Two pictures side by side at the same height: the scene's top-down view
// beside the approved map of the same ground.
//   node tools/base/beside.mjs out.png left.png right.png [height]
import sharp from 'sharp';
const [out, left, right, height = '2080'] = process.argv.slice(2);
const h = Number(height), gap = 12;
const a = await sharp(left).resize({ height: h }).png().toBuffer(), b = await sharp(right).resize({ height: h }).png().toBuffer();
const wa = (await sharp(a).metadata()).width, wb = (await sharp(b).metadata()).width;
await sharp({ create: { width: wa + wb + gap, height: h, channels: 3, background: '#14110f' } })
  .composite([{ input: a, left: 0, top: 0 }, { input: b, left: wa + gap, top: 0 }]).png().toFile(out);
console.log('saved', out);
