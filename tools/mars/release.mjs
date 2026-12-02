#!/usr/bin/env node
// What the Mars scene holds while it is not on show, and what release() gives back.
//   node tools/mars/release.mjs [--port 4410]
// Phone portrait. Goes to Jezero, leaves for the factory, measures; calls the
// scene's release(), measures; goes back to Jezero and checks it is whole again.
// GPU bytes are counted by tools/mars/glmem.js (the reviewer's hook on the GL calls).
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const base = `http://127.0.0.1:${opt('port', '4410')}`;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--js-flags=--expose-gc'] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await context.newPage();
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('  pageerror:', e.message.slice(0, 300)); });
await page.addInitScript({ path: fileURLToPath(new URL('./glmem.js', import.meta.url)) });
const cdp = await context.newCDPSession(page);
const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 900000, polling: 100 });
const nav = async (hash) => { await page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav(h); }, hash); await ready(); await page.waitForTimeout(1500); };
const measure = async (label) => {
  await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('HeapProfiler.collectGarbage');
  const heap = (await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576;
  const m = await page.evaluate(() => { const r = window.__adf.renderer, g = window.__glmemSummary(); return { tex: g.texMB, rb: g.rbMB, count: g.count, geometries: r.info.memory.geometries, textures: r.info.memory.textures, programs: r.info.programs.length, buffers: performance.memory ? null : null }; });
  console.log(`${label.padEnd(34)} GPU textures ${String(m.tex).padStart(5)} MB in ${m.count} (+ ${m.rb} MB renderbuffers), three: ${m.geometries} geometries, ${m.textures} textures, ${m.programs} programs; JS heap ${heap.toFixed(1)} MB`);
  return m;
};
await page.goto(base + '/#/factory', { waitUntil: 'load' });
await ready();
await page.waitForTimeout(1500);
await measure('factory only');
await nav('#/mars/jezero');
await page.evaluate(() => { window.adfMars = window.__adf.scene; });
await measure('on Mars (Jezero)');
await nav('#/factory');
const held = await measure('factory, Mars left but kept');
await page.evaluate(() => window.adfMars.release());
await page.waitForTimeout(500);
const freed = await measure('factory, Mars released');
console.log(`release() gave back ${(held.tex - freed.tex).toFixed(1)} MB of textures, ${held.geometries - freed.geometries} geometries and ${held.textures - freed.textures} textures`);
const t0 = Date.now();
await nav('#/mars/jezero');
const back = await page.evaluate(() => { const s = window.__adf.scene; return { same: s === window.adfMars, site: s.terrain?.meta.site, patches: s.terrain?.stats.built, look: s.light?.look?.id }; });
console.log(`back on Mars in ${Date.now() - t0} ms:`, JSON.stringify(back));
await measure('on Mars again');
await page.screenshot({ path: opt('shot', '/tmp/adf-r2/fix-mars/shots/release_back.png'), timeout: 240000 });
await browser.close();
