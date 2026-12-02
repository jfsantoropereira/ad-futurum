#!/usr/bin/env node
// Runs a snippet in the Mars scene and prints what it returns.
//   node tools/base/peek.mjs <site> '<js returning a value; sc = the scene>' [--port 4410] [--mobile]
import { chromium } from 'playwright';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const [site, code] = args, port = opt('port', '4410'), mobile = args.includes('--mobile');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
try {
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('pageerror:', e.message.slice(0, 500)); });
  page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678|403/i.test(m.text())) console.log('console:', m.text().slice(0, 500)); });
  await page.goto(`http://localhost:${port}/#/mars/${site}`, { waitUntil: 'load', timeout: 240000 });
  await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 240000 });
  const out = await page.evaluate(`(async () => { const sc = window.__adf.scene; ${code} })()`);
  console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 1));
} finally { await browser.close(); }
