#!/usr/bin/env node
// The test range may not damage the founder's base, and its own spot has room to dig.
//   node tools/mars/range-keep.mjs [--port 4410] [--out /tmp/adf-r2/fix2b/shots] [--site jezero]
// 1. A Badger put down on the avenue (?spawn), blade down, driven for four seconds of simulation:
//    no ground changes, the hopper stays empty, the hint says why. A picture is taken.
// 2. The same on a floor, a slab, beside a heap and beside a placement.
// 3. The same on the range's own spot: it digs; the spot is natural ground with nothing of the base within 45 m.
// Exits 1 if any of that fails.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const port = opt('port', '4410'), out = opt('out', '/tmp/adf-r2/fix2b/shots'), site = opt('site', 'jezero');
const here = path.dirname(fileURLToPath(import.meta.url));
const layout = JSON.parse(readFileSync(path.resolve(here, `../../client/public/mars/${site}-layout.json`), 'utf8'));
const plan = JSON.parse(readFileSync(path.resolve(here, `../../content/season0/site-${site}.json`), 'utf8'));
const mid = (pts) => [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];
const avenue = layout.works.find((w) => w.kind === 'avenue'), a = avenue.pts[3], b = avenue.pts[4];
const heading = Math.atan2(a[1] - b[1], b[0] - a[0]) * 180 / Math.PI;
const floor = layout.works.find((w) => w.kind === 'floor'), slab = layout.works.find((w) => w.kind === 'slab'), heap = layout.works.find((w) => w.t === 'heap');
const thing = plan.placements.find((p) => p.file === 'power-hub.json');
const spots = [
  ['avenue', [a[0], a[1], heading]],
  ['floor', [...mid(floor.poly), heading]],
  ...(slab ? [['slab', [...mid(slab.poly), heading]]] : []),
  ...(heap ? [['beside a heap', [heap.cones[0][0] + heap.cones[0][2] + 4, heap.cones[0][1], 180]]] : []),
  ['beside a placement', [thing.pos[0] + 9, thing.pos[1], 180]],
  ['the range', null],
];
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => console.log('  pageerror:', e.message.slice(0, 300)));
let failed = 0;
try {
  for (const [name, spawn] of spots) {
    const hash = `#/mars/${site}?at=13.5&file=/content/season0/excavator.json${spawn ? '&spawn=' + spawn.map((v) => Math.round(v * 100) / 100).join(',') : ''}`;
    if (page.url() === 'about:blank') await page.goto(`http://127.0.0.1:${port}/${hash}`);
    else await page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav('#/factory'); setTimeout(() => window.__adf.nav(h), 600); }, hash);
    await page.waitForFunction(() => window.__adf?.ready && window.__adf.scene?.rover, null, { timeout: 240000, polling: 200 });
    const r = await page.evaluate(() => {
      const s = window.__adf.scene, t = s.terrain, rv = s.rover, pre = t._digVolume(), start = [rv.object.position.x, rv.object.position.z];
      const key = (type, code) => window.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true }));
      let cut = 0, asked = 0;
      const dig = t.dig;
      t.dig = (...q) => { const res = dig(...q); asked++; cut += res.volume_m3; return res; };
      key('keydown', 'Space'); key('keyup', 'Space'); key('keydown', 'KeyW');
      for (let i = 0; i < 120; i++) s.update(1 / 30);
      key('keyup', 'KeyW');
      t.dig = dig;
      const load = rv.state.hopper_kg;
      // and the hopper tipped where it stands
      key('keydown', 'KeyE'); key('keyup', 'KeyE'); s.update(1 / 30);
      const w = t.model.works;
      return {
        start, end: [rv.object.position.x, rv.object.position.z], asked, cut, changed: t._digVolume() - pre, load_kg: load, after_tip_kg: rv.state.hopper_kg,
        kept: t.kept(...start), keep_m: w.keep(...start), material: t.materialAt(...start), surface: t.model.surfaceAt(...start),
        hint: document.querySelector('.hud .hint')?.classList.contains('on') ? document.querySelector('.hud .hint').textContent : '',
      };
    });
    const moved = Math.hypot(r.end[0] - r.start[0], r.end[1] - r.start[1]);
    let ok;
    // (On a slab the blade asks for nothing: sintered ground is not soil. Anywhere else of the founder's a bite is asked and refused.)
    if (spawn) ok = r.cut === 0 && Math.abs(r.changed) < 1e-9 && r.load_kg === 0 && (r.asked ? r.hint === 'RESERVED' : r.material === 'paved');
    else ok = r.cut > 0.05 && !r.kept && r.keep_m >= 45 && r.surface === '' && r.hint !== 'RESERVED';
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: at ${r.start.map((v) => v.toFixed(1))} (${r.surface || 'natural'}, ${r.material}; base ${r.keep_m.toFixed(0)} m off), drove ${moved.toFixed(1)} m, ${r.asked} bites asked, cut ${r.cut.toFixed(3)} m3, ground changed ${r.changed.toFixed(4)} m3, load ${r.load_kg.toFixed(0)} kg, hint "${r.hint}"`);
    if (name === 'avenue' || name === 'the range') {
      await page.evaluate(async () => { for (let i = 0; i < 30; i++) await new Promise((f) => requestAnimationFrame(f)); });
      if (name === 'avenue') {
        // The picture: still driving with the blade down, taken while the hint is up.
        await page.waitForTimeout(3200);
        await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', bubbles: true })));
        await page.waitForFunction(() => document.querySelector('.hud .hint')?.classList.contains('on'), null, { timeout: 60000, polling: 50 }).catch(() => {});
      } else await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(out, `${site}-range-${name === 'avenue' ? 'refused-dig-on-avenue' : 'own-spot-dug'}.png`), timeout: 120000 });
    }
  }
} finally { await browser.close(); }
console.log(failed ? `${failed} failed` : 'all held');
process.exit(failed ? 1 : 0);
