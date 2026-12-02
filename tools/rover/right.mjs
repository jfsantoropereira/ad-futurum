#!/usr/bin/env node
// The RIGHT action, in the running game: a design is laid on its roof on the
// test range, the action appears after two seconds, and one press sets it back
// on its wheels. Once in the open, once wedged against a boulder.
//   node tools/rover/right.mjs [--port 4410] [--out /tmp/adf-r2/fix-mars] [--design starter-buggy]
import { chromium } from 'playwright';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const base = `http://127.0.0.1:${opt('port', '4410')}`, out = opt('out', '/tmp/adf-r2/fix-mars'), design = opt('design', 'starter-buggy');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('  pageerror:', e.message.slice(0, 300)); });
const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 900000, polling: 100 });
const frames = (n) => page.evaluate(async (n) => { for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r)); }, n);
const hud = () => page.evaluate(() => ({
  stats: [...document.querySelectorAll('.hud .bl .stat')].map((r) => r.innerText.replace(/\s+/g, ' ')).join(' | '),
  actions: [...document.querySelectorAll('.hud .br button')].map((b) => b.textContent + (b.disabled ? ' (off)' : '')).join(' '),
  upright: +window.__adf.scene.rover.object.up.clone().applyQuaternion(window.__adf.scene.rover.object.quaternion).y.toFixed(2),
  at: window.__adf.scene.rover.object.position.toArray().map((v) => +v.toFixed(2)),
  charge: +window.__adf.scene.rover.state.battery_Wh.toFixed(2),
}));
async function run(name, spawn) {
  const hash = `#/mars/jezero?file=/content/season0/${design}.json&at=15${spawn ? '&spawn=' + spawn : ''}`;
  if (page.url() === 'about:blank') await page.goto(base + '/' + hash, { waitUntil: 'load' });
  else await page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav('#/factory'); }, hash).then(ready).then(() => page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav(h); }, hash));
  await ready();
  await frames(20);
  console.log(`${name}: on its wheels   `, JSON.stringify(await hud()));
  await page.evaluate(() => window.__adf.scene.rover.upset());
  // Two seconds of game time on its roof (a frame counts for a tenth of a second at most).
  for (let i = 0; i < 40; i++) { await frames(3); if ((await hud()).actions.includes('RIGHT')) break; }
  await frames(6);
  const down = await hud();
  console.log(`${name}: on its roof      `, JSON.stringify(down));
  await page.screenshot({ path: `${out}/right_${name}_1_roof.png`, timeout: 240000 });
  const button = page.locator('.hud .br button', { hasText: 'RIGHT' });
  if (!(await button.count())) { console.log(`${name}: the RIGHT action did not appear`); return; }
  await button.tap();
  await frames(25);
  const up = await hud();
  console.log(`${name}: after RIGHT      `, JSON.stringify(up), `moved ${Math.hypot(up.at[0] - down.at[0], up.at[2] - down.at[2]).toFixed(2)} m, charge down by ${(down.charge - up.charge).toFixed(2)} Wh`);
  await page.screenshot({ path: `${out}/right_${name}_2_up.png`, timeout: 240000 });
}
await run('open', '');
// Beside the boulder at (-216.4, 19.8), radius 1.1 m: on its roof it lies against it.
await run('wedged', '-214.6,19.8,180');
await browser.close();
