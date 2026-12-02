// Tap the factory from several views on a 390x844 touch page.
import { chromium } from 'playwright';
const [base] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
await page.goto(base + '/#/starbase', { waitUntil: 'load' });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 400000, polling: 500 });
const views = [['default', null], ['far', [1.73, 0.5, 5200]], ['north', [0.2, 0.3, 1510]], ['west', [4.4, 0.3, 1510]], ['top', [1.73, 1.4, 2500]], ['near', [1.73, 0.35, 300]], ['low', [1.0, 0.02, 600]]];
for (const [name, v] of views) {
  const info = await page.evaluate((v) => {
    const s = window.__adf.scene; if (v) s.debug.view(...v);
    window.__adf.flight.step(0.5);
    const THREE_box = s.debug.factoryTarget; const pts = [];
    THREE_box.updateMatrixWorld(true);
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const c of THREE_box.children) { c.geometry.computeBoundingBox(); const b = c.geometry.boundingBox; const v3 = b.min.clone();
      for (const cx of [b.min.x, b.max.x]) for (const cy of [b.min.y, b.max.y]) for (const cz of [b.min.z, b.max.z]) { v3.set(cx, cy, cz).applyMatrix4(c.matrixWorld).project(s.camera); const X = (v3.x + 1) / 2 * innerWidth, Y = (1 - v3.y) / 2 * innerHeight; x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y); } }
    const c = THREE_box.children[1].getWorldPosition(THREE_box.position.clone()).project(s.camera);
    return { bbox: [x0, y0, x1, y1].map(Math.round), centre: [(c.x + 1) / 2 * innerWidth, (1 - c.y) / 2 * innerHeight] };
  }, v);
  const [cx, cy] = info.centre;
  const onScreen = cx > 0 && cx < 390 && cy > 0 && cy < 844;
  let result = 'offscreen';
  if (onScreen) {
    await page.touchscreen.tap(cx, cy); await page.waitForTimeout(400);
    result = await page.evaluate(() => location.hash);
    if (result !== '#/starbase') { await page.evaluate(() => { location.hash = '#/starbase'; }); await page.waitForFunction(() => window.__adf?.ready && window.__adf.route.name === 'starbase', null, { timeout: 400000, polling: 500 }); await page.evaluate(() => window.__adf.flight.pause()); }
  }
  console.log(name, JSON.stringify(info), result);
  if (name === 'default') await page.evaluate(() => window.__adf.flight.pause());
}
// Tower 2 in front of the factory: tap the tower's screen position
const t = await page.evaluate(() => { const s = window.__adf.scene; s.debug.view(1.0, 0.02, 600); window.__adf.flight.step(0.5); const THREE = s.camera.position.constructor; const p = new THREE(-277, 90, -27).project(s.camera); return [(p.x + 1) / 2 * innerWidth, (1 - p.y) / 2 * innerHeight]; });
await page.touchscreen.tap(t[0], t[1]); await page.waitForTimeout(400);
console.log('tap tower2 at', t.map(Math.round), await page.evaluate(() => location.hash));
await browser.close();
