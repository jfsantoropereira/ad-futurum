#!/usr/bin/env node
// How long the Mars scene takes to be ready, in the running game.
//   node tools/mars/arrive.mjs [--port 4410] [--paths phone,full] [--sites jezero,korolev] [--prewarm 0|1]
// For each quality path (phone = touch, 390x844; full = desktop) and site:
//   deep     from the factory straight to the site: the whole first view is built before it shows
//   descent  from the Mars globe down to the site (the dive the player sees)
// Prints wall time to ready, main-thread script time (CDP ScriptDuration, which
// a busy machine does not inflate) and the scene's own stage marks.
import { chromium } from 'playwright';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const base = `http://127.0.0.1:${opt('port', '4410')}`;
const paths = opt('paths', 'phone,full').split(','), sites = opt('sites', 'jezero,korolev').split(',');
const prewarm = opt('prewarm', '0') === '1';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
for (const path of paths) {
  const phone = path === 'phone';
  const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('  pageerror:', e.message.slice(0, 300)); });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const script = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'ScriptDuration').value * 1000;
  const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 900000, polling: 50 });
  const nav = async (hash) => { await page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav(h); }, hash); await ready(); };
  await page.goto(base + '/#/factory', { waitUntil: 'load' });
  await ready();
  for (const site of sites) {
    const other = site === 'jezero' ? 'korolev' : 'jezero';
    for (const mode of ['deep', 'descent']) {
      // The other site first, so this arrival builds its ground from nothing.
      await nav('#/mars/' + other);
      await page.evaluate(() => { window.adfMars = window.__adf.scene; });
      await nav(mode === 'deep' ? '#/factory' : '#/space/mars');
      await page.waitForTimeout(800);
      let warmed = '';
      if (prewarm) {
        // What the shell does when the globe opens: ask the scene to get the site ready. Here it is left to finish.
        warmed = await page.evaluate(async (id) => {
          let worst = 0, last = performance.now(), on = true;
          const tick = () => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; if (on) requestAnimationFrame(tick); };
          requestAnimationFrame(tick);
          const t0 = performance.now();
          await window.adfMars.prewarm({ name: 'mars', args: [id], query: {}, hash: '#/mars/' + id });
          on = false;
          return `  prewarm took ${Math.round(performance.now() - t0)} ms, longest stretch of its own work ${window.adfMars.prewarmed?.longest} ms (longest gap between frames, drawing included, ${Math.round(worst)} ms)`;
        }, site);
      }
      const s0 = await script(), t0 = Date.now();
      await nav('#/mars/' + site);
      const wall = Date.now() - t0, cpu = await script() - s0;
      const info = await page.evaluate(() => { const sc = window.__adf.scene, t = sc.terrain; return { timing: sc.timing, quality: t.quality, built: t.stats.built }; });
      console.log(`${path.padEnd(5)} ${site.padEnd(8)} ${mode.padEnd(7)} ready in ${String(wall).padStart(6)} ms, script ${cpu.toFixed(0).padStart(6)} ms  quality ${info.quality}  patches ${info.built}  stages ${JSON.stringify(info.timing)}${warmed}`);
    }
  }
  await context.close();
}
await browser.close();
