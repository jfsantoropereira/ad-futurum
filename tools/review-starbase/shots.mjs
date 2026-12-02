#!/usr/bin/env node
// Reviewer's batch screenshots of #/starbase. node shots.mjs <base> <outDir> <spec.json> [--mobile|--w W --h H]
// spec: [{name, js}] ; js runs with d = scene.debug, cam(x,y,z,tx,ty,tz,fov) holds camera, cam() releases.
import { chromium } from 'playwright';
import fs from 'node:fs';
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const mobile = args.includes('--mobile');
const [base, outDir, specFile] = args.filter((a, i) => !a.startsWith('--') && !/^--(w|h|dpr)$/.test(args[i - 1] || ''));
const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
const width = Number(opt('w', mobile ? 390 : 1280)), height = Number(opt('h', mobile ? 844 : 800));
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: Number(opt('dpr', mobile ? 2 : 1)), isMobile: mobile, hasTouch: mobile });
page.on('console', (m) => { if (['warning', 'error'].includes(m.type()) && !/vite|WebSocket|24678/i.test(m.text())) console.log('console:', m.text().slice(0, 300)); });
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('pageerror:', e.message); });
await page.goto(base + '/#/starbase', { waitUntil: 'load' });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 400000, polling: 500 });
await page.evaluate(() => {
  window.__adf.flight.pause();
  const s = window.__adf.scene, update = s.update;
  let hold = null, was = s.camera.fov;
  s.update = (dt, t) => {
    update(dt, t);
    if (!hold) return;
    s.camera.position.set(hold[0], hold[1], hold[2]); s.camera.lookAt(hold[3], hold[4], hold[5]);
    if (s.camera.fov !== hold[6]) { s.camera.fov = hold[6]; s.camera.updateProjectionMatrix(); }
  };
  window.__cam = (...a) => { if (a.length) { if (!hold) was = s.camera.fov; hold = [...a.slice(0, 6), a[6] ?? was]; return; } hold = null; s.camera.fov = was; s.camera.updateProjectionMatrix(); };
});
for (const { name, js, step = 1.5 } of spec) {
  const r = await page.evaluate(`(() => { const d = window.__adf.scene.debug, cam = window.__cam, S = window.__adf.scene; ${js || ''} })()`).catch((e) => 'eval error: ' + e.message);
  if (r !== undefined) console.log(name, 'js:', JSON.stringify(r));
  await page.evaluate((s) => window.__adf.flight.step(s), step);
  await page.evaluate(() => window.__adf.renderer.info.reset && 0);
  // one clean frame for metrics
  const info = await page.evaluate(() => { const R = window.__adf.renderer; R.info.autoReset = false; R.info.reset(); window.__adf.flight.step(0.034); R.info.autoReset = true; const { render, memory, programs } = R.info; const c = window.__adf.scene.camera.position; return { calls: render.calls, tris: render.triangles, geos: memory.geometries, tex: memory.textures, progs: programs?.length, cam: [c.x, c.y, c.z].map(Math.round) }; });
  await page.screenshot({ path: `${outDir}/${name}.png`, timeout: 300000 });
  console.log(name, JSON.stringify(info));
}
await browser.close();
