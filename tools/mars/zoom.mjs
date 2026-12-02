#!/usr/bin/env node
// Looks for pops while zooming: the orbit camera is brought in a little a frame
// and each frame is compared with the one before. A smooth zoom changes a few
// percent of the picture per frame; a pop is a frame that changes far more than
// its neighbours.
//   node tools/mars/zoom.mjs <site> [--port 4410] [--from 260] [--to 90] [--step 0.985] [--ltst 14]
//        [--target x,z] [--yaw 150] [--pitch 6] [--out strip.png]
import { chromium } from 'playwright';
import sharp from 'sharp';
import { localSolarTime } from '../../shared/marstime.js';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const site = args[0] || 'korolev', port = opt('port', '4410');
const LON = { jezero: 77.4508, korolev: 164.58 };
let t = Date.UTC(2026, 10, 26, 2, 0, 0);
for (let i = 0; i < 6; i++) { let d = Number(opt('ltst', 14)) - localSolarTime(LON[site], t); if (i === 0) d = ((d % 24) + 24) % 24; else if (d > 12) d -= 24; else if (d < -12) d += 24; t += d * 3698968.5; }
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
await page.goto(`http://127.0.0.1:${port}/#/mars/${site}`, { waitUntil: 'load', timeout: 240000 });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 600000 });
const [tx, tz] = opt('target', '-60,-106').split(',').map(Number);
const frames = await page.evaluate(async (o) => {
  const s = window.__adf.scene, orbit = s.orbit;
  s.state.timeOverride = o.time;
  Object.assign(orbit, { tx: o.tx, tz: o.tz, yaw: o.yaw, pitch: o.pitch, dist: o.from, ty: 0 });
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  // Everything the first position needs is built and baked before the zoom starts.
  for (let i = 0; i < 300; i++) { await frame(); if (s.light?.look) s.light.heightShadow.flush(); if (i > 20 && !(s.terrain.stats.pending > 0) && !s.light?.busy) break; }
  const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true }), cv = document.getElementById('gl');
  c.width = 130; c.height = Math.round(130 * cv.height / cv.width);
  let prev = null; const out = [];
  for (let d = o.from; d >= o.to; d *= o.step) {
    orbit.dist = d;
    // Two frames a step: the maps are drawn one a frame, and the terrain is given its time.
    await frame(); await frame();
    for (let i = 0; i < 40 && (s.terrain.stats.pending > 0); i++) await frame();
    g.drawImage(cv, 0, 0, c.width, c.height);
    const px = g.getImageData(0, 0, c.width, c.height).data;
    let big = 0;
    if (prev) for (let i = 0; i < px.length; i += 4) if (Math.abs(px[i] - prev[i]) + Math.abs(px[i + 1] - prev[i + 1]) + Math.abs(px[i + 2] - prev[i + 2]) > 60) big++;
    out.push({ dist: +d.toFixed(1), changed: +(100 * big / (px.length / 4)).toFixed(2), img: c.toDataURL('image/png'), radius: s.light?.area?.shadow.radius });
    prev = px;
  }
  return out;
}, { time: t, tx, tz, yaw: Number(opt('yaw', 150)), pitch: Number(opt('pitch', 6)), from: Number(opt('from', 260)), to: Number(opt('to', 90)), step: Number(opt('step', 0.985)) });
await browser.close();
const vals = frames.slice(1).map((f) => f.changed), sorted = [...vals].sort((a, b) => a - b), median = sorted[sorted.length >> 1];
const pops = frames.slice(1).filter((f) => f.changed > Math.max(3 * median, median + 4));
console.log(`${site}: ${frames.length} frames from ${frames[0].dist} to ${frames.at(-1).dist} m, median ${median}% of pixels change a frame, largest ${Math.max(...vals)}%`);
console.log(pops.length ? 'pops: ' + pops.map((f) => `${f.dist} m (${f.changed}%, shadow map radius ${f.radius?.toFixed(0)})`).join(', ') : 'no frame stands out');
console.log('per frame: ' + frames.slice(1).map((f) => `${f.dist}:${f.changed}`).join(' '));
if (opt('out')) {
  // The frames round the largest change, side by side.
  const worst = frames.indexOf(frames.slice(1).reduce((a, b) => (b.changed > a.changed ? b : a)));
  const pick = frames.slice(Math.max(0, worst - 3), worst + 3);
  const bufs = pick.map((f) => Buffer.from(f.img.split(',')[1], 'base64'));
  const meta = await sharp(bufs[0]).metadata();
  await sharp({ create: { width: meta.width * pick.length, height: meta.height, channels: 3, background: '#000' } }).composite(bufs.map((b, i) => ({ input: b, left: i * meta.width, top: 0 }))).png().toFile(opt('out'));
  console.log('strip', opt('out'), pick.map((f) => f.dist).join(' '));
}
