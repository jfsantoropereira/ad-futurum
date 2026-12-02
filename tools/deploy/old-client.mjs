// A browser that loaded the page before the deploy, against the new server:
//   node tools/deploy/old-client.mjs <port> <page path> <out dir>
// Walks the routes the deploy smoke walks (spectate, factory, Mars globe, Jezero), and records
// console errors, page errors and every failed request (status 400 or more), with screenshots.
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const [port, page_path = '/', out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
const problems = [], requests = [];
page.on('console', (m) => { if (m.type() === 'error') problems.push('console: ' + m.text().slice(0, 200)); });
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message.slice(0, 200)));
page.on('response', (r) => { const u = new URL(r.url()); requests.push(u.pathname); if (r.status() >= 400) problems.push(`${r.status()} ${r.request().method()} ${u.pathname}${u.search}`); });
const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 180000 }).catch(() => problems.push('timeout waiting for ready at ' + page.url()));
const shot = (name) => page.screenshot({ path: `${out}/${name}.png`, timeout: 120000 }).catch((e) => problems.push('shot ' + name + ': ' + e.message.slice(0, 80)));
await page.goto(`http://127.0.0.1:${port}${page_path}`, { waitUntil: 'load', timeout: 120000 });
await page.waitForTimeout(2500);
await shot('01-open');
await page.getByRole('button', { name: /spectate/i }).click({ timeout: 8000 }).catch(() => problems.push('no SPECTATE button'));
await page.waitForTimeout(8000);
await shot('02-spectate');
for (const [hash, name, wait] of [['#/factory', '03-factory', 4000], ['#/space/mars', '04-mars-globe', 4000], ['#/mars/jezero', '05-jezero', 14000]]) {
  await page.evaluate((h) => { if (window.__adf) window.__adf.ready = false; window.__adf?.nav ? window.__adf.nav(h) : (location.hash = h); }, hash);
  await ready();
  await page.waitForTimeout(wait);
  await shot(name);
}
const scripts = await page.evaluate(() => [...document.scripts].map((s) => s.src).filter(Boolean));
console.log(JSON.stringify({ page: page_path, scripts, api: [...new Set(requests.filter((p) => p.startsWith('/api') || p.startsWith('/mcp')))].sort(), problems }, null, 1));
await browser.close();
