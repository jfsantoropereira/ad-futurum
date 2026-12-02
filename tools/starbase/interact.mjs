#!/usr/bin/env node
// Checks the Starbase controls in a headless browser: drag, wheel, pinch, tap on the factory.
//   node tools/starbase/interact.mjs <baseUrl> <outDir>
import { chromium } from 'playwright';
const [base, outDir] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const cam = (page) => page.evaluate(() => { const c = window.__adf.scene.camera.position; return [c.x, c.y, c.z].map(Math.round); });
const errors = [];
for (const mobile of [false, true]) {
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) errors.push(e.message); });
  page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) errors.push(m.text()); });
  await page.goto(base + '/#/starbase', { waitUntil: 'load' });
  await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 90000 });
  const tag = mobile ? 'mobile' : 'desktop';
  console.log(tag, 'start', await cam(page), await page.evaluate(() => document.querySelector('.crumb')?.innerText.replace(/\n/g, ' | ')));
  const w = mobile ? 390 : 1280, h = mobile ? 844 : 800;
  if (!mobile) {
    await page.mouse.move(w / 2, h * 0.7); await page.mouse.down(); await page.mouse.move(w / 2 + 200, h * 0.7 - 60, { steps: 8 }); await page.mouse.up();
    await page.waitForTimeout(900); console.log(tag, 'after drag', await cam(page));
    await page.mouse.wheel(0, -600); await page.waitForTimeout(900); console.log(tag, 'after wheel in', await cam(page));
  } else {
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
    await touch('touchStart', [[200, 600]]); for (let i = 1; i <= 8; i++) await touch('touchMove', [[200 + i * 15, 600 - i * 5]]); await touch('touchEnd', []);
    await page.waitForTimeout(900); console.log(tag, 'after one-finger drag', await cam(page));
    await touch('touchStart', [[150, 600], [250, 600]]); for (let i = 1; i <= 8; i++) await touch('touchMove', [[150 - i * 8, 600], [250 + i * 8, 600]]); await touch('touchEnd', []);
    await page.waitForTimeout(900); console.log(tag, 'after pinch out', await cam(page));
  }
  // Tap empty sky: must stay. Then tap the factory: must go to #/factory.
  if (mobile) await page.touchscreen.tap(w / 2, 150); else await page.mouse.click(w / 2, 150);
  await page.waitForTimeout(500); console.log(tag, 'after sky tap', await page.evaluate(() => location.hash));
  const pt = await page.evaluate(() => { const s = window.__adf.scene; const v = s.scene.children.find((c) => c.children?.some((k) => k.material?.visible === false)); const p = v.children.find((k) => k.material?.visible === false).getWorldPosition(new v.position.constructor()).project(s.camera); return [(p.x + 1) / 2 * innerWidth, (1 - p.y) / 2 * innerHeight]; });
  console.log(tag, 'factory on screen at', pt.map(Math.round));
  await page.screenshot({ path: `${outDir}/interact-${tag}.png` });
  if (mobile) await page.touchscreen.tap(pt[0], pt[1]); else await page.mouse.click(pt[0], pt[1]);
  await page.waitForTimeout(1500); console.log(tag, 'after factory tap', await page.evaluate(() => location.hash));
  // Back again: listeners must have been removed on exit and restored on enter.
  await page.evaluate(() => { location.hash = '#/starbase'; }); await page.waitForFunction(() => window.__adf?.ready === true && window.__adf.route.name === 'starbase', null, { timeout: 30000 });
  console.log(tag, 'back', await page.evaluate(() => location.hash));
  await page.close();
}
console.log(errors.length ? 'ERRORS\n' + errors.join('\n') : 'no page errors');
await browser.close();
