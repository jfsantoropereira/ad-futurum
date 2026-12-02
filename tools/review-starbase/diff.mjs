// node diff.mjs a.png b.png out.png : amplified absolute difference
import sharp from 'sharp';
const [a, b, out] = process.argv.slice(2);
const A = await sharp(a).raw().toBuffer({ resolveWithObject: true }), B = await sharp(b).raw().toBuffer();
const d = Buffer.alloc(A.data.length); let big = 0;
for (let i = 0; i < d.length; i++) { const v = Math.abs(A.data[i] - B[i]); d[i] = Math.min(255, v * 4); if (v > 40) big++; }
await sharp(d, { raw: A.info }).png().toFile(out); console.log(out, 'px>40:', big);
