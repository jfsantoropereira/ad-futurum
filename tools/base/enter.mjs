#!/usr/bin/env node
// Enters both Mars sites on a phone-sized page and prints how long each took,
// what the base is drawing, and any console message (a stale pads file warns here).
//   node tools/base/enter.mjs        (server on port 4410)
import { chromium } from 'playwright';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
page.on('console', (m) => { if (!/vite|WebSocket|403/.test(m.text())) console.log(m.type(), m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('pageerror', e.message.slice(0, 300)));
for (const site of ['jezero', 'korolev']) {
  const t = Date.now();
  if (page.url() === 'about:blank') await page.goto(`http://localhost:4410/#/mars/${site}?at=15`, { waitUntil: 'load', timeout: 240000 });
  else await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; }, `#/mars/${site}?at=15`);
  await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 240000 });
  console.log(site, 'ready in', Date.now() - t, 'ms', JSON.stringify(await page.evaluate(() => ({ timing: window.__adf.scene.timing, stats: window.__adf.scene.base?.stats(), pads: window.__adf.scene.base?.pads.length }))));
}
await browser.close();
