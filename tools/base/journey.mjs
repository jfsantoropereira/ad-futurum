#!/usr/bin/env node
// A walk through the base scene's behaviour, on a phone-sized page:
//   - a tap on a place flies to its view, and the BASE action flies back;
//   - switching between the sites and leaving for space gives back what the
//     base held on the GPU (geometries and textures counted by the renderer);
//   - the test range puts a design down on open ground beside the base.
//
//   node tools/base/journey.mjs [--port 4410] [--out /tmp/adf-base/shots]
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const port = opt('port', '4410'), out = opt('out', '/tmp/adf-base/shots');
const T = { timeout: 600000 };
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--js-flags=--expose-gc'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) errors.push(e.message.slice(0, 300)); });
page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/vite|WebSocket|24678|403/i.test(m.text())) errors.push(m.type() + ': ' + m.text().slice(0, 300)); });
const go = async (hash) => {
  if (page.url() === 'about:blank') await page.goto(`http://localhost:${port}/${hash}`, { waitUntil: 'load', ...T });
  else await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; }, hash);
  await page.waitForFunction(() => window.__adf?.ready === true, null, T);
};
const settle = () => page.evaluate(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  const sc = window.__adf.scene;
  for (let i = 0; i < 300; i++) { await frame(); if (i > 20 && !sc.orbit?.goal && !(sc.terrain?.stats?.pending > 0)) break; }
});
const memory = () => page.evaluate(() => {
  globalThis.gc?.();
  const { renderer } = window.__adf;
  return { geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures, heapMB: Math.round((performance.memory?.usedJSHeapSize || 0) / 1e6) };
});
try {
  // ---- taps
  await go('#/mars/jezero?at=15');
  await settle();
  const at = () => page.evaluate(() => { const o = window.__adf.scene.orbit; return { place: o.place, tx: Math.round(o.tx), tz: Math.round(o.tz), dist: Math.round(o.dist) }; });
  console.log('opens at', JSON.stringify(await at()));
  // Stand back until the whole plan is in the frame, as a pinch would, then tap the landing zone.
  await page.evaluate(() => { const sc = window.__adf.scene; Object.assign(sc.orbit, { tx: 600, tz: -2400, yaw: 180, pitch: 60, dist: 6000, place: null, goal: null }); });
  await settle();
  const spot = await page.evaluate(() => {
    const sc = window.__adf.scene, s = sc.views.jezero.landing, v = sc.camera.position.clone().set(s.at[0], sc.terrain.heightApprox(s.at[0], s.at[1]), s.at[1]).project(sc.camera);
    return { x: (v.x + 1) / 2 * innerWidth, y: (1 - v.y) / 2 * innerHeight };
  });
  await page.touchscreen.tap(spot.x, spot.y);
  await page.waitForFunction(() => window.__adf.scene.orbit.place === 'landing' && !window.__adf.scene.orbit.goal, null, T);
  await settle();
  const actions = () => page.evaluate(() => [...document.querySelectorAll('.hud .br .btn')].map((b) => b.textContent));
  console.log('after a tap on the landing zone', JSON.stringify(await at()), 'actions', JSON.stringify(await actions()));
  await page.screenshot({ path: `${out}/journey-landing.png`, ...T });
  await page.locator('.hud .br .btn', { hasText: 'BASE' }).tap(T);
  await page.waitForFunction(() => window.__adf.scene.orbit.place === 'base' && !window.__adf.scene.orbit.goal, null, T);
  console.log('after BASE', JSON.stringify(await at()), 'actions', JSON.stringify(await actions()));

  // ---- memory
  const rows = [['jezero, first visit', await memory()]];
  for (let i = 0; i < 3; i++) {
    await go('#/mars/korolev?at=15'); await settle();
    if (i === 0) rows.push(['korolev', await memory()]);
    await go('#/mars/jezero?at=15'); await settle();
  }
  rows.push(['jezero, after three round trips', await memory()]);
  // (The shell lets a scene go three minutes after it was left: here it is asked to at once.)
  await page.evaluate(() => { window.__mars = window.__adf.scene; });
  await go('#/space/mars');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { window.__mars.release(); window.__mars = null; });
  rows.push(['in space, the site left', await memory()]);
  for (const [name, m] of rows) console.log(name.padEnd(34), JSON.stringify(m));

  // ---- the test range
  for (const site of ['jezero', 'korolev']) {
    await go(`#/mars/${site}?file=/content/season0/hauler.json&at=15`);
    await page.waitForTimeout(3000);
    const where = await page.evaluate(() => {
      const sc = window.__adf.scene, p = sc.rover.object.position;
      const inside = (poly, x, z) => { let hit = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit; } return hit; };
      const L = sc.base.layout, areas = [...L.graded, ...L.areas.filter((a) => a.kind !== 'landing_zone')].filter((g) => g.polygon && inside(g.polygon, p.x, p.z)).map((g) => g.id);
      let nearest = Infinity;
      for (const o of sc.base.obstacles) nearest = Math.min(nearest, Math.hypot(o.center.x - p.x, o.center.z - p.z));
      return { x: Math.round(p.x), z: Math.round(p.z), 'inside areas': areas, 'nearest thing m': Math.round(nearest) };
    });
    console.log(`test range at ${site}:`, JSON.stringify(where));
    await page.screenshot({ path: `${out}/journey-range-${site}.png`, ...T });
  }
  if (errors.length) console.log('errors:', [...new Set(errors)].join(' | '));
} finally {
  await browser.close();
}
