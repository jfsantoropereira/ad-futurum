#!/usr/bin/env node
// Several screenshots of one page in one browser session (software GL is slow
// to start). Each view is "name=js"; the js runs, then the page settles and
// is captured to <outdir>/<name>.png.
//   node tools/mars/views.mjs <url> <outdir> [--mobile] [--settle 2500] "top=..." "night=..."
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const pos = args.filter((a, i) => !a.startsWith('--') && !/^--(settle)$/.test(args[i - 1] || ''));
const [url, outdir, ...views] = pos;
mkdirSync(outdir, { recursive: true });
const mobile = flag('mobile');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1280, height: mobile ? 844 : 800 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
page.on('pageerror', (e) => console.log('pageerror:', e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/404|vite|WebSocket/.test(m.text())) console.log('console:', m.text()); });
await page.goto(url, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 180000 });
for (const v of views.length ? views : ['view=0']) {
  const k = v.indexOf('='), name = v.slice(0, k), js = v.slice(k + 1);
  const r = await page.evaluate(js).catch((e) => 'eval error: ' + e.message);
  if (r !== undefined) console.log(name, 'eval:', typeof r === 'string' ? r : JSON.stringify(r));
  // Let patches build: wait until nothing is pending, then a little more.
  await page.waitForFunction(() => (window.__adf.scene?.terrain?.stats.pending ?? 0) === 0, null, { timeout: 60000 }).catch(() => console.log(name, 'still building'));
  await page.waitForTimeout(Number(opt('settle', 1500)));
  await page.screenshot({ path: `${outdir}/${name}.png` });
  const st = await page.evaluate(() => JSON.stringify(window.__adf.scene?.terrain?.stats));
  console.log('saved', name, st);
}
await browser.close();
