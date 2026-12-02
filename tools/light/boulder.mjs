#!/usr/bin/env node
// Drives a design into the nearest large boulder on the test range and takes a
// picture of it standing there.
//
//   node tools/light/boulder.mjs [--port 4410] [--site jezero] [--design starter-truck] [--out /tmp/adf-r2/light3/rover-at-boulder.png]
//        [--min 1.6] [--max 4] [--frames 90] [--desktop]
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const port = opt('port', '4410'), site = opt('site', 'jezero'), design = opt('design', 'starter-truck');
const out = opt('out', '/tmp/adf-r2/light3/rover-at-boulder.png');
const mobile = !args.includes('--desktop');

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('  pageerror:', e.message.slice(0, 400)); });
const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 600000 });
const frames = (n) => page.evaluate(async (n) => { for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r)); }, n);

try {
  await page.goto(`http://localhost:${port}/#/mars/${site}?at=16.667`, { waitUntil: 'load', timeout: 600000 });
  await ready();
  // The nearest boulder of a good size with open ground on the side we come from.
  const pick = await page.evaluate(([lo, hi]) => {
    const sc = window.__adf.scene, t = sc.terrain;
    const blocked = (x, z) => (sc.base?.obstacles || []).some((o) => Math.hypot(o.center.x - x, o.center.z - z) < Math.hypot(o.half.x, o.half.z) + 12);
    const list = t.rocksNear(0, 0, 900).filter((r) => r.radius >= lo && r.radius <= hi).sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z));
    for (const r of list) {
      const d = Math.hypot(r.x, r.z) || 1, back = r.radius + 9;
      const x = r.x - r.x / d * back, z = r.z - r.z / d * back;
      if (blocked(x, z) || blocked(r.x, r.z)) continue;
      // Level enough, and nothing else big in the way.
      if (Math.abs(t.heightAt(x, z) - t.heightAt(r.x, r.z)) > 1.5) continue;
      if (t.rocksNear((x + r.x) / 2, (z + r.z) / 2, back / 2).some((o) => o !== r && o.radius > 0.5 && Math.hypot(o.x - r.x, o.z - r.z) > 0.1)) continue;
      return { rock: r, x, z, heading: Math.atan2(-(r.z - z), r.x - x) * 180 / Math.PI };
    }
    return null;
  }, [Number(opt('min', 1.6)), Number(opt('max', 4))]);
  if (!pick) throw new Error('no boulder found');
  console.log('boulder', JSON.stringify(pick));
  await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; },
    `#/mars/${site}?at=16.667&file=/content/season0/${design}.json&spawn=${pick.x.toFixed(1)},${pick.z.toFixed(1)},${pick.heading.toFixed(1)}`);
  await ready();
  await frames(10);
  // Walking pace: a rover driven flat out into a rock climbs it and rolls over,
  // which is honest but not the picture wanted here.
  const total = Number(opt('frames', 150)), pace = Number(opt('pace', 1.1));
  let held = false, best = Infinity, stalled = 0;
  for (let i = 0; i < total; i += 3) {
    await frames(3);
    const s = await page.evaluate(() => { const r = window.__adf.scene.rover.state; return { x: r.x, z: r.z, v: r.speed_mps }; });
    const gap = Math.hypot(s.x - pick.rock.x, s.z - pick.rock.z) - pick.rock.radius;
    if (i % 12 === 0) console.log(`  frame ${i + 3}: ${gap.toFixed(2)} m from the stone's edge, ${(s.v * 3.6).toFixed(1)} km/h`);
    const want = s.v < pace;
    if (want !== held) { await page.keyboard[want ? 'down' : 'up']('KeyW'); held = want; }
    // Against the stone: pushing, and no nearer than a moment ago.
    stalled = gap > best - 0.02 && gap < pick.rock.radius + 6 && i > 30 ? stalled + 1 : 0;
    best = Math.min(best, gap);
    if (stalled >= 4) { console.log(`  stopped ${gap.toFixed(2)} m from the stone's edge (centre of the vehicle), throttle held`); break; }
  }
  if (held) await page.keyboard.up('KeyW');
  // Swing the chase camera round to the side so the gap shows.
  const vp = page.viewportSize();
  await page.mouse.move(vp.width * 0.75, vp.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(vp.width * 0.75 - Number(opt('swing', 95)), vp.height * 0.5 + 30, { steps: 6 });
  await page.mouse.up();
  await page.evaluate(async () => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const sc = window.__adf.scene;
    for (let i = 0; i < 60; i++) { await frame(); if (!((sc.terrain.stats.pending || 0) > 0 || sc.light?.busy) && i >= 20) break; }
    sc.light?.invalidate?.();
    for (let i = 0; i < 5; i++) await frame();
  });
  await page.screenshot({ path: out, timeout: 600000 });
  console.log('saved', out);
} finally {
  await browser.close();
}
