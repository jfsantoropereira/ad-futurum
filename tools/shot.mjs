#!/usr/bin/env node
// Headless screenshot of the running game. Software GL, so it is slow but
// works without a GPU.
//   node tools/shot.mjs <url> <out.png> [--w 1280] [--h 800] [--mobile]
//        [--wait 1500] [--eval "js to run in the page"] [--click x,y]
//        [--key KeyW:800] [--timeout 60000] [--no-ready]
// Waits for window.__adf.ready (game) or window.__ready (render page).
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const pos = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] || '').match(/^--(w|h|wait|eval|click|key|timeout)$/));
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const all = (name) => args.flatMap((a, i) => (a === '--' + name ? [args[i + 1]] : []));
const has = (name) => args.includes('--' + name);
const [url, out] = pos;
if (!url || !out) { console.error('usage: shot.mjs <url> <out.png> [options]'); process.exit(2); }
const mobile = has('mobile');
const width = Number(opt('w', mobile ? 390 : 1280)), height = Number(opt('h', mobile ? 844 : 800));

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
const problems = [];
const noise = /vite|WebSocket|24678/i;
const note = (m) => { if (!noise.test(m)) problems.push(m); };
page.on('console', (m) => { if (m.type() === 'error') note('console: ' + m.text()); });
page.on('pageerror', (e) => note('pageerror: ' + e.message));
page.on('requestfailed', (r) => note('requestfailed: ' + r.url()));
try {
  await page.goto(url, { waitUntil: 'load', timeout: Number(opt('timeout', 60000)) });
  if (!has('no-ready')) await page.waitForFunction(() => window.__adf?.ready === true || window.__ready === true, null, { timeout: Number(opt('timeout', 60000)) }).catch(() => problems.push('timeout waiting for ready'));
  for (const js of all('eval')) { const r = await page.evaluate(js).catch((e) => 'eval error: ' + e.message); if (r !== undefined) console.log('eval:', typeof r === 'string' ? r : JSON.stringify(r)); }
  for (const c of all('click')) { const [x, y] = c.split(',').map(Number); await page.mouse.click(x, y); await page.waitForTimeout(300); }
  for (const k of all('key')) { const [key, ms = '300'] = k.split(':'); await page.keyboard.down(key); await page.waitForTimeout(Number(ms)); await page.keyboard.up(key); }
  await page.waitForTimeout(Number(opt('wait', 1200)));
  await page.screenshot({ path: out });
  console.log('saved', out, `${width}x${height}`);
} finally {
  if (problems.length) console.log(problems.slice(0, 20).join('\n'));
  await browser.close();
}
