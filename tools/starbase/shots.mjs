#!/usr/bin/env node
// Several screenshots of the Starbase scene from one browser session.
//   node tools/starbase/shots.mjs <baseUrl> <outDir> [--mobile] name=js name=js ...
// Each js runs in the page before its shot; `d` is window.__adf.scene.debug.
// `cam(x, y, z, tx, ty, tz, fov)` holds the camera at a point looking at
// another (scene frame: x east, y up, z south), for close-ups the orbit
// controls cannot reach; `cam()` lets go.
import { chromium } from 'playwright';
const args = process.argv.slice(2);
const mobile = args.includes('--mobile');
const [base, outDir, ...rest] = args.filter((a) => a !== '--mobile');
const width = mobile ? 390 : 1280, height = mobile ? 844 : 800;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) console.log('console:', m.text()); });
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(base + '/#/starbase', { waitUntil: 'load' });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 90000 });
await page.evaluate(() => {
  const s = window.__adf.scene, update = s.update, fov = () => s.camera.fov;
  let hold = null, was = fov();
  s.update = (dt, t) => {
    update(dt, t);
    if (!hold) return;
    s.camera.position.set(hold[0], hold[1], hold[2]); s.camera.lookAt(hold[3], hold[4], hold[5]);
    if (s.camera.fov !== hold[6]) { s.camera.fov = hold[6]; s.camera.updateProjectionMatrix(); }
  };
  window.__cam = (...a) => {
    if (a.length) { if (!hold) was = fov(); hold = [...a.slice(0, 6), a[6] ?? was]; return; }
    hold = null; s.camera.fov = was; s.camera.updateProjectionMatrix();
  };
});
for (const spec of rest) {
  const i = spec.indexOf('='), name = spec.slice(0, i), js = spec.slice(i + 1);
  const r = await page.evaluate(`(() => { const d = window.__adf.scene.debug, cam = window.__cam; ${js} })()`).catch((e) => 'eval error: ' + e.message);
  if (r !== undefined) console.log(name, r);
  await page.waitForTimeout(1400);
  await page.screenshot({ path: `${outDir}/${name}.png` });
  console.log('saved', `${outDir}/${name}.png`);
}
await browser.close();
