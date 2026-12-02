// Enter/leave #/starbase N times; track renderer.info and listener counts. Then taps, resize, rotation.
import { chromium } from 'playwright';
const [base, outDir, N = '20'] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const errs = [];
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) errs.push(e.message); });
page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) errs.push(m.text().slice(0, 200)); });
await page.addInitScript(() => {
  const live = new Map(); window.__listeners = live;
  const wrap = (proto, tag) => {
    const add = proto.addEventListener, rem = proto.removeEventListener;
    proto.addEventListener = function (t, f, o) { const k = tag(this) + ':' + t; if (!live.has(k)) live.set(k, new Set()); live.get(k).add(f); return add.call(this, t, f, o); };
    proto.removeEventListener = function (t, f, o) { live.get(tag(this) + ':' + t)?.delete(f); return rem.call(this, t, f, o); };
  };
  wrap(EventTarget.prototype, (t) => t === window ? 'window' : t === document ? 'document' : t.tagName || t.constructor?.name);
});
await page.goto(base + '/#/starbase', { waitUntil: 'load' });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 400000, polling: 500 });
const snap = () => page.evaluate(() => {
  const R = window.__adf.renderer, L = {}; for (const [k, s] of window.__listeners) if (s.size && /CANVAS:|window:(key|resize)/.test(k)) L[k] = s.size;
  return { route: window.__adf.route?.name, geos: R.info.memory.geometries, tex: R.info.memory.textures, progs: R.info.programs.length, L };
});
const go = async (h, name) => { await page.evaluate((h) => { location.hash = h; }, h); await page.waitForFunction((n) => window.__adf?.ready === true && window.__adf.route?.name === n, name, { timeout: 400000, polling: 500 }); await page.waitForTimeout(500); };
console.log('start', JSON.stringify(await snap()));
for (let i = 0; i < Number(N); i++) {
  await go('#/factory', 'factory'); console.log('in factory', i, JSON.stringify(await snap()));
  await go('#/starbase', 'starbase'); console.log('back', i, JSON.stringify(await snap()));
}
// Rotation and resize
const cam = () => page.evaluate(() => { const s = window.__adf.scene; return { fov: s.camera.fov, aspect: +s.camera.aspect.toFixed(3), pos: s.camera.position.toArray().map(Math.round) }; });
await page.setViewportSize({ width: 844, height: 390 }); await page.waitForTimeout(1500); console.log('landscape', JSON.stringify(await cam()));
await page.screenshot({ path: outDir + '/rot-landscape.png', timeout: 300000 });
await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(1500); console.log('portrait', JSON.stringify(await cam()));
await page.screenshot({ path: outDir + '/rot-portrait.png', timeout: 300000 });
console.log('errors', JSON.stringify(errs));
await browser.close();
