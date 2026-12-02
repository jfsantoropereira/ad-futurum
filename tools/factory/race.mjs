#!/usr/bin/env node
// Leaves the factory while it is still loading and checks that nothing from
// the factory runs late: the hash, the HUD crumb and the scene must be the
// next scene's.   node tools/factory/race.mjs <origin> [token]
import { chromium } from 'playwright';
const [origin, token] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let bad = 0;
for (const first of ['#/factory', '#/factory/bay']) {
  for (const delay of [50, 200, 400, 800, 1500]) {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    if (token) {
      const me = await fetch(origin + '/api/me', { headers: { Authorization: 'Bearer ' + token } }).then((r) => r.json());
      await page.addInitScript((s) => localStorage.setItem('adf.session', JSON.stringify(s)), { token, player: me.player });
    }
    // slow the API down so the factory is mid-load when we leave
    await page.route('**/api/**', async (r) => { await new Promise((res) => setTimeout(res, 700)); r.continue().catch(() => {}); });
    await page.goto(origin + '/#/starbase');
    await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 90000 });
    await page.evaluate((h) => { location.hash = h; }, first);
    await page.waitForTimeout(delay);
    await page.evaluate(() => { location.hash = '#/starbase'; });
    await page.waitForTimeout(6000);
    const s = await page.evaluate(() => ({ hash: location.hash, route: window.__adf.route?.name, crumb: document.querySelector('.hud .crumb b')?.textContent || '', ready: window.__adf.ready }));
    const ok = s.hash === '#/starbase' && s.route === 'starbase' && !/factory/i.test(s.crumb);
    if (!ok) bad++;
    console.log(ok ? 'ok ' : 'BAD', first, delay + 'ms', JSON.stringify(s));
    await page.close();
  }
}
await browser.close();
process.exit(bad ? 1 : 0);
