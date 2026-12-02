import { chromium } from 'playwright';
const port = process.argv[2] || '4312', out = process.argv[3] || '/tmp/adf-r2/deploy-shots';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 200)); });
page.on('pageerror', (e) => errs.push('pageerror: ' + e.message.slice(0, 200)));
const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 }).catch(() => errs.push('timeout waiting ready at ' + page.url()));
const shot = async (name) => { await page.screenshot({ path: `${out}/${name}.png`, timeout: 240000 }).catch((e) => errs.push('shot ' + name + ': ' + e.message.slice(0, 80))); console.log('shot', name, await page.evaluate(() => location.hash)); };
await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load', timeout: 120000 }); await page.waitForTimeout(2500); await shot('01-open');
// spectate, then walk the journey by route
await page.getByRole('button', { name: /spectate/i }).click({ timeout: 8000 }).catch(() => errs.push('no SPECTATE'));
await page.waitForTimeout(9000); await shot('02-framing');
const go = async (hash, name, wait = 4000) => { await page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav ? window.__adf.nav(h) : (location.hash = h); }, hash); await ready(); await page.waitForTimeout(wait); await shot(name); };


await go('#/factory', '05-factory');
await go('#/space/mars', '06-mars-globe');
await go('#/mars/jezero', '07-jezero-from-orbit', 14000);


console.log(errs.length ? errs.join('\n') : 'no errors');
await browser.close();
