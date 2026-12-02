#!/usr/bin/env node
// Draw calls and triangles of Mars views, as the renderer counts them.
//   node tools/base/info.mjs <jobs.json | '[{...}]'> [--port 4410]
// A job: { name, hash, mobile?, orbit?, ltst?, eval? }. Prints one row per job:
// calls and triangles of the picture itself (shadow passes are counted apart,
// they are drawn only when something changed), and with the base hidden.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const src = args[0];
const jobs = JSON.parse(src.trim().startsWith('[') ? src : readFileSync(src, 'utf8'));
const port = opt('port', '4410');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const pages = new Map();
async function pageFor(mobile) {
  if (pages.has(mobile)) return pages.get(mobile);
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('  pageerror:', e.message.slice(0, 400)); });
  pages.set(mobile, page);
  return page;
}
const ready = (page) => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 }).catch(() => console.log('  timeout waiting for ready'));
const rows = [];
try {
  for (const job of jobs) {
    const page = await pageFor(!!job.mobile);
    const url = `http://localhost:${port}/${job.hash}`;
    if (page.url() === 'about:blank') { await page.goto(url, { waitUntil: 'load', timeout: 300000 }); await ready(page); }
    else if (page.url() !== url) { await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; }, job.hash); await ready(page); }
    const row = await page.evaluate(async (job) => {
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      const { scene: sc, renderer } = window.__adf;
      if (job.orbit) Object.assign(sc.orbit, job.orbit, { ty: 0 });
      if (job.eval) await (0, eval)(job.eval);
      for (let i = 0; i < 400; i++) {
        await frame();
        if (sc.light?.look) sc.light.heightShadow.flush();
        if (i >= 20 && !(sc.terrain?.stats?.pending > 0) && sc.light?.busy !== true) break;
      }
      // One picture alone: the maps are settled, so a render is the main pass only.
      const count = () => {
        const auto = renderer.info.autoReset;
        renderer.info.autoReset = false;
        renderer.info.reset();
        sc.render(renderer);
        const r = { calls: renderer.info.render.calls, tris: renderer.info.render.triangles };
        renderer.info.autoReset = auto;
        return r;
      };
      for (let i = 0; i < 6; i++) await frame();
      const all = count();
      const base = sc.base?.group;
      let ground = null;
      if (base) { base.visible = false; ground = count(); base.visible = true; }
      return { view: job.name, calls: all.calls, tris: all.tris, 'ground calls': ground?.calls, 'ground tris': ground?.tris, 'base calls': ground ? all.calls - ground.calls : null, 'base tris': ground ? all.tris - ground.tris : null, ...(sc.base?.stats?.() || {}), geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures };
    }, job);
    rows.push(row);
    console.log(JSON.stringify(row));
  }
} finally { await browser.close(); }
console.table(rows);
