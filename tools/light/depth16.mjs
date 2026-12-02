#!/usr/bin/env node
// 16-bit against 24-bit depth on the base, as a phone with a 16-bit depth buffer
// would draw it: the same view into a target of each kind, and the pixels that differ.
//   node tools/light/depth16.mjs [--port 4410] [--site korolev] [--view tx,tz,yaw,pitch,dist] [--ltst 14]
//        [--out /tmp/adf-r2/fix-mars/shots] [--name depth] [--no-ink] [--crop x,y,w,h]
// --no-ink hides the ink hulls, to see how much of the difference is theirs.
import { chromium } from 'playwright';
import sharp from 'sharp';
import { localSolarTime } from '../../shared/marstime.js';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const site = opt('site', 'korolev'), out = opt('out', '/tmp/adf-r2/fix-mars/shots'), name = opt('name', 'depth');
const [tx, tz, yaw, pitch, dist] = opt('view', '-60,-106,150,10,500').split(',').map(Number);
const LON = { jezero: 77.4508, korolev: 164.58 };
let t = Date.UTC(2026, 10, 26, 2, 0, 0);
for (let i = 0; i < 6; i++) { let d = Number(opt('ltst', 14)) - localSolarTime(LON[site], t); if (i === 0) d = ((d % 24) + 24) % 24; else if (d > 12) d -= 24; else if (d < -12) d += 24; t += d * 3698968.5; }
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await page.goto(`http://127.0.0.1:${opt('port', '4410')}/#/mars/${site}`, { waitUntil: 'load', timeout: 240000 });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 600000 });
const shots = await page.evaluate(async (o) => {
  const A = window.__adf, r = A.renderer, s = A.scene;
  s.state.timeOverride = o.time;
  Object.assign(s.orbit, { tx: o.tx, tz: o.tz, yaw: o.yaw, pitch: o.pitch, dist: o.dist, ty: 0 });
  const frame = () => new Promise((res) => requestAnimationFrame(res));
  for (let i = 0; i < 300; i++) { await frame(); if (s.light?.look) s.light.heightShadow.flush(); if (i > 20 && !(s.terrain.stats.pending > 0) && !s.light?.busy) break; }
  if (o.noInk) s.scene.traverse((m) => { if (m.userData?.adfInk) m.visible = false; });
  const RT = s.light.targets.shadow.constructor, DT = s.light.targets.shadow.depthTexture.constructor;
  const w = r.domElement.width, h = r.domElement.height;
  const grab = (type) => {
    const rt = new RT(w, h, { depthTexture: new DT(w, h, type), depthBuffer: true, samples: 0 });
    rt.texture.colorSpace = 'srgb';
    const prev = r.getRenderTarget();
    r.setRenderTarget(rt); s.render(r); r.setRenderTarget(prev);
    const buf = new Uint8Array(w * h * 4);
    r.readRenderTargetPixels(rt, 0, 0, w, h, buf);
    rt.depthTexture.dispose(); rt.dispose();
    let bin = ''; for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 32768));
    return btoa(bin);
  };
  return { w, h, d24: grab(1014), d16: grab(1012), near: s.camera.near };
}, { time: t, tx, tz, yaw, pitch, dist, noInk: args.includes('--no-ink') });
await browser.close();
const a = Buffer.from(shots.d24, 'base64'), b = Buffer.from(shots.d16, 'base64'), { w, h } = shots;
const crop = (opt('crop') || `0,0,${w},${h}`).split(',').map(Number);
let n = 0, inCrop = 0;
const diff = Buffer.alloc(w * h * 4);
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
  const i = (y * w + x) * 4, d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  const yy = h - 1 - y;      // the readback is bottom up
  if (d > 24) { n++; if (x >= crop[0] && x < crop[0] + crop[2] && yy >= crop[1] && yy < crop[1] + crop[3]) inCrop++; }
  diff[i] = diff[i + 1] = diff[i + 2] = Math.min(255, d * 4); diff[i + 3] = 255;
}
const img = (buf) => sharp(buf, { raw: { width: w, height: h, channels: 4 } }).flip();
// Where they differ, as bright dots on the 16-bit picture dimmed (whole frame, half size).
{
  const mark = Buffer.from(b);
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let i = 0; i < mark.length; i += 4) { const hit = diff[i] > 96; mark[i] = hit ? 255 : mark[i] >> 1; mark[i + 1] = hit ? 0 : mark[i + 1] >> 1; mark[i + 2] = hit ? 255 : mark[i + 2] >> 1; if (hit) { const px = (i / 4) % w, py = h - 1 - Math.floor(i / 4 / w); x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py); } }
  await img(mark).resize({ width: w >> 1 }).png().toFile(`${out}/${name}_where.png`);
  if (n) console.log(`  they lie within x ${x0}..${x1}, y ${y0}..${y1} of ${w} x ${h}`);
}
await img(a).extract({ left: crop[0], top: crop[1], width: crop[2], height: crop[3] }).png().toFile(`${out}/${name}_24.png`);
await img(b).extract({ left: crop[0], top: crop[1], width: crop[2], height: crop[3] }).png().toFile(`${out}/${name}_16.png`);
console.log(`${name}: ${site} view ${[tx, tz, yaw, pitch, dist]} near plane ${shots.near.toFixed(2)} m${args.includes('--no-ink') ? ', ink hulls hidden' : ''}: ${n} of ${w * h} pixels differ between 16- and 24-bit depth (${(100 * n / (w * h)).toFixed(3)}%)${opt('crop') ? `, ${inCrop} of them in the crop` : ''}`);
