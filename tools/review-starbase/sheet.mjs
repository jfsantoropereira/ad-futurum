// node sheet.mjs out.png w a.png b.png ... : side-by-side contact sheet, each scaled to height h
import sharp from 'sharp';
const [out, h, ...files] = process.argv.slice(2);
const H = Number(h);
const imgs = await Promise.all(files.map(async (f) => { const b = await sharp(f).resize({ height: H }).png().toBuffer(); const m = await sharp(b).metadata(); return { b, w: m.width }; }));
const W = imgs.reduce((s, i) => s + i.w + 6, -6);
let x = 0; const comp = imgs.map((i) => { const c = { input: i.b, left: x, top: 0 }; x += i.w + 6; return c; });
await sharp({ create: { width: W, height: H, channels: 3, background: '#222' } }).composite(comp).png().toFile(out);
console.log(out, W, H);
