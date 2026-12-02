#!/usr/bin/env node
// The arrival from orbit with no `look` on the route: checks that the site is
// drawn with the lighting rig when the camera lands, counts how often the rig
// drew its shadow and contact maps on the way down, and saves a strip of frames.
//
//   node tools/light/arrival.mjs [--port 4410] [--site jezero] [--out /tmp/adf-r2/light3/arrival-jezero.png]
import { chromium } from 'playwright';
import sharp from 'sharp';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const port = opt('port', '4410'), site = opt('site', 'jezero'), out = opt('out', `/tmp/adf-r2/light3/arrival-${site}.png`);
const T = { timeout: 900000 };

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) errors.push(e.message.slice(0, 300)); });
page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) errors.push(m.text().slice(0, 300)); });
try {
  await page.goto(`http://localhost:${port}/#/space/mars`, { waitUntil: 'load', ...T });
  await page.waitForFunction(() => window.__adf?.ready, null, T);
  await page.evaluate(() => { window.__frames = 0; const tick = () => { window.__frames++; requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
  const point = page.locator(`[data-target="${site}"]`);
  await point.waitFor({ state: 'visible', ...T });
  await point.click(T);
  const from = await page.evaluate(() => window.__frames);
  const frames = [];
  for (let i = 0; i < 400; i++) {
    const s = await page.evaluate(() => ({ hash: window.__adf.route?.hash, ready: window.__adf.ready, phase: window.__adf.flight?.phase ?? null, frames: window.__frames }));
    if (i % 3 === 0 && frames.length < 12) frames.push(await page.screenshot({ scale: 'css', ...T }));
    if (s.hash?.startsWith('#/mars/') && s.ready && !s.phase) break;
    await page.waitForTimeout(1500);
  }
  frames.push(await page.screenshot({ scale: 'css', ...T }));
  const end = await page.evaluate(async () => {
    const sc = window.__adf.scene, frame = () => new Promise((r) => requestAnimationFrame(r));
    for (let i = 0; i < 8; i++) await frame();
    // Where the arrival came to rest, against the site's opening view put up afresh.
    const at = sc.camera.position.clone(), q = sc.camera.quaternion.clone(), fov = sc.camera.fov, place = sc.orbit.place;
    sc.show('base');
    for (let i = 0; i < 8; i++) await frame();
    return { hash: window.__adf.route.hash, look: sc.light?.look?.id ?? null, draws: sc.light?.stats ?? null, frames: window.__frames,
      place, off: at.distanceTo(sc.camera.position), turn: q.angleTo(sc.camera.quaternion) * 180 / Math.PI, fov, openFov: sc.camera.fov };
  });
  console.log(`arrived at ${end.hash}: look ${end.look}; ${end.frames - from} frames from the click; map draws since the site was made: shadow ${end.draws?.shadow}, contact ${end.draws?.contact}`);
  console.log(`came to rest on the view '${end.place}': ${end.off.toFixed(2)} m and ${end.turn.toFixed(2)} deg from the opening view, lens ${end.fov.toFixed(1)} against ${end.openFov.toFixed(1)} deg`);
  if (end.off > 1 || end.turn > 0.5 || Math.abs(end.fov - end.openFov) > 0.1) process.exitCode = 1;
  if (errors.length) console.log('errors:', errors.join(' | '));
  const w = 195, h = 422, gap = 4;
  await sharp({ create: { width: frames.length * (w + gap) - gap, height: h, channels: 3, background: '#080b12' } })
    .composite(await Promise.all(frames.map(async (f, i) => ({ input: await sharp(f).resize(w, h).png().toBuffer(), left: i * (w + gap), top: 0 }))))
    .png().toFile(out);
  console.log('saved', out);
  if (end.look !== 'ac' || end.hash !== `#/mars/${site}`) process.exitCode = 1;
} finally {
  await browser.close();
}
