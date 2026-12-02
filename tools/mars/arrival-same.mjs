#!/usr/bin/env node
// The settled picture is the same whether the site was reached by a deep link or
// by the dive from orbit: both are let settle (ground built, bake finished) at
// the same fixed hour and compared pixel by pixel.
//   node tools/mars/arrival-same.mjs [--port 4410] [--site jezero] [--out /tmp/adf-r2/fix-mars/shots]
import { chromium } from 'playwright';
import sharp from 'sharp';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const base = `http://127.0.0.1:${opt('port', '4410')}`, site = opt('site', 'jezero'), out = opt('out', '/tmp/adf-r2/fix-mars/shots');
const WHEN = Date.UTC(2026, 10, 26, 9, 0, 0);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
async function shoot(how) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('  pageerror:', e.message.slice(0, 300)); });
  const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 900000, polling: 100 });
  await page.goto(base + (how === 'deep' ? '/#/mars/' + site : '/#/space/mars'), { waitUntil: 'load', timeout: 240000 });
  await ready();
  if (how === 'orbit') { await page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav(h); }, '#/mars/' + site); await ready(); }
  const info = await page.evaluate(async (when) => {
    const s = window.__adf.scene;
    s.state.timeOverride = when;
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    let i = 0;
    for (; i < 600; i++) { await frame(); if (i > 30 && !(s.terrain.stats.pending > 0) && !s.light?.busy) break; }
    for (let k = 0; k < 6; k++) await frame();
    return { frames: i, orbit: { ...s.orbit }, camera: s.camera.position.toArray().map((v) => +v.toFixed(2)), fov: s.camera.fov, patches: s.terrain.stats.kept, hash: location.hash };
  }, WHEN);
  const file = `${out}/arrive_${site}_${how}.png`;
  await page.screenshot({ path: file, timeout: 240000 });
  await page.close();
  return { file, info };
}
const a = await shoot('deep'), b = await shoot('orbit');
await browser.close();
const A = await sharp(a.file).raw().toBuffer({ resolveWithObject: true }), B = await sharp(b.file).raw().toBuffer();
let big = 0;
const ch = A.info.channels;
for (let i = 0; i < A.data.length; i += ch) if (Math.abs(A.data[i] - B[i]) + Math.abs(A.data[i + 1] - B[i + 1]) + Math.abs(A.data[i + 2] - B[i + 2]) > 30) big++;
console.log(`${site}: deep link camera ${a.info.camera} (settled in ${a.info.frames} frames), from orbit ${b.info.camera} (${b.info.frames} frames)`);
console.log(`${site}: pixels differing by more than 30 between the two settled pictures: ${big} of ${A.data.length / ch} (${(100 * big / (A.data.length / ch)).toFixed(2)}%)`);
