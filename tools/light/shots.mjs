#!/usr/bin/env node
// Batch screenshots for the lighting work: one browser, one page per viewport,
// many frames. Much faster than one process per shot on software GL.
//
//   node tools/light/shots.mjs <jobs.json | '[{...}]'> [--port 4410] [--out /tmp/adf-r2/light]
//
// A job: { out, hash, mobile?, ltst?, orbit?, eval?, wait?, w?, h?, dpr? }
//   hash   route, e.g. "#/mars/jezero?look=a"
//   ltst   local solar time in hours at Jezero (16.667 = 16:40); sets scene.state.timeOverride
//   orbit  { tx, tz, yaw, pitch, dist } for the orbit camera
//   eval   js run in the page after the route is ready (may return a value to print)
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { localSolarTime } from '../../shared/marstime.js';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const src = args[0];
const jobs = JSON.parse(src.trim().startsWith('[') ? src : readFileSync(src, 'utf8'));
const port = opt('port', '4410'), outDir = opt('out', '/tmp/adf-r2/light');
const LON = { jezero: 77.4508, korolev: 164.58 };

// First moment after a fixed date when the local solar time at the site is `hours`.
function timeFor(hours, site = 'jezero') {
  let t = Date.UTC(2026, 10, 26, 2, 0, 0);
  const lon = LON[site] ?? LON.jezero;
  for (let i = 0; i < 6; i++) {
    let d = hours - localSolarTime(lon, t);
    if (i === 0) d = ((d % 24) + 24) % 24; else if (d > 12) d -= 24; else if (d < -12) d += 24;
    t += d * 3698968.5;
  }
  return Math.round(t);
}

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const pages = new Map();
async function pageFor(job) {
  const mobile = !!job.mobile;
  const w = job.w || (mobile ? 390 : 1280), h = job.h || (mobile ? 844 : 800);
  const dpr = job.dpr || (mobile ? 2 : 1);
  const key = `${mobile}/${w}/${h}/${dpr}`;
  if (pages.has(key)) return pages.get(key);
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: dpr, isMobile: mobile, hasTouch: mobile });
  page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) console.log('  console:', m.text().slice(0, 600)); });
  page.on('pageerror', (e) => console.log('  pageerror:', e.message.slice(0, 600)));
  pages.set(key, page);
  return page;
}
const ready = (page, timeout = 240000) => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout }).catch(() => console.log('  timeout waiting for ready'));

try {
  for (const job of jobs) {
    const t0 = Date.now();
    const page = await pageFor(job);
    const url = `http://localhost:${port}/${job.hash}`;
    if (page.url() === 'about:blank') { await page.goto(url, { waitUntil: 'load', timeout: 240000 }); await ready(page); }
    else if (page.url() !== url) {
      await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; }, job.hash);
      await ready(page);
    }
    const site = job.hash.split('/')[2]?.split('?')[0];
    const setup = { time: job.ltst == null ? null : timeFor(job.ltst, site), orbit: job.orbit || null };
    await page.evaluate((s) => {
      const sc = window.__adf.scene;
      if (sc?.state) sc.state.timeOverride = s.time;
      if (s.orbit && sc?.orbit) Object.assign(sc.orbit, s.orbit, { ty: 0 });
    }, setup);
    if (job.eval) { const r = await page.evaluate(job.eval).catch((e) => 'eval error: ' + e.message); if (r !== undefined) console.log('  eval:', typeof r === 'string' ? r : JSON.stringify(r)); }
    // Let the scene settle: terrain patches built, light baked, a few frames drawn.
    const settled = await page.evaluate(async () => {
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      const sc = window.__adf.scene;
      let i = 0, waitedFor = '';
      for (; i < 400; i++) {
        await frame();
        if (sc?.light?.look) sc.light.heightShadow.flush();
        const pending = (sc?.terrain?.stats?.pending || 0) > 0, baking = sc?.light?.busy === true;
        if (i > 60) waitedFor = `${pending ? 'terrain ' : ''}${baking ? 'bake' : ''}`;
        // 14 frames: the crumb clock refreshes once a second of scene time, 0.1 s a frame at most.
        if (!pending && !baking && i >= 14) break;
      }
      // Stones that came into range late get their shadows now, not in a second.
      sc?.light?.invalidate?.();
      for (let k = 0; k < 5; k++) await frame();
      return i > 60 ? `${i} frames to settle (${waitedFor.trim() || 'nothing'})` : '';
    });
    if (settled) console.log('  ', settled);
    if (job.wait) await page.waitForTimeout(job.wait);
    const out = resolve(outDir, job.out);
    // Software GL on a busy machine can take minutes for one frame: be patient, try twice.
    await page.screenshot({ path: out, timeout: 240000 }).catch(() => page.screenshot({ path: out, timeout: 240000 }));
    console.log('saved', out, `${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
} finally {
  await browser.close();
}
