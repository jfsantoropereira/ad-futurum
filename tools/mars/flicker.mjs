#!/usr/bin/env node
// Flicker hunt: draw the same view several times with the camera turned by a
// fraction of a pixel between frames, and count pixels that jump. A stable
// picture changes only a little along edges; z-fighting and hard thresholds on
// noisy data flip whole pixels.
//
//   node tools/mars/flicker.mjs <jobs.json | '[{...}]'> [--port 4412] [--out /tmp/adf-terrain/flicker]
//
// A job: { name, hash, orbit, ltst?, frames? (6), dyaw? (deg, 0.004), dzoom? (share per frame), near?, mobile? (true), dpr?, eval? }
//   near   force camera.near (m) for the run, to test depth precision
// Prints, per job: share of pixels whose brightness jumped more than 10% and
// more than 25% between consecutive frames, split into ice-coloured and other
// pixels. Writes <name>.png (first frame) and <name>-heat.png (largest jump).
import { chromium } from 'playwright';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { localSolarTime } from '../../shared/marstime.js';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const src = args[0];
const jobs = JSON.parse(src.trim().startsWith('[') ? src : readFileSync(src, 'utf8'));
const port = opt('port', '4412'), outDir = opt('out', '/tmp/adf-terrain/flicker');
mkdirSync(outDir, { recursive: true });
const LON = { jezero: 77.4508, korolev: 165.3487 };
function timeFor(hours, site) {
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
const ready = (page) => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 }).catch(() => console.log('  timeout waiting for ready'));
let page = null, pageKey = '';
try {
  for (const job of jobs) {
    const mobile = job.mobile !== false, dpr = job.dpr || (mobile ? 2 : 1);
    const key = `${mobile}/${dpr}`;
    if (key !== pageKey) {
      await page?.close();
      page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, deviceScaleFactor: dpr, isMobile: mobile, hasTouch: mobile });
      page.on('pageerror', (e) => console.log('  pageerror:', e.message.slice(0, 400)));
      pageKey = key;
    }
    const url = `http://localhost:${port}/${job.hash}`;
    if (page.url() === 'about:blank') { await page.goto(url, { waitUntil: 'load', timeout: 300000 }); await ready(page); }
    else if (page.url() !== url) { await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; }, job.hash); await ready(page); }
    const site = job.hash.split('/')[2]?.split('?')[0];
    const r = await page.evaluate(async (s) => {
      const A = window.__adf, sc = A.scene, R = A.renderer, gl = R.getContext();
      const frame = () => new Promise((res) => requestAnimationFrame(res));
      sc.state.timeOverride = s.time;
      Object.assign(sc.orbit, s.orbit, { ty: 0 });
      if (s.eval) (0, eval)(s.eval);
      for (let i = 0; i < 300; i++) {
        await frame();
        if (sc.light?.look) sc.light.heightShadow.flush();
        if (!((sc.terrain?.stats?.pending || 0) > 0 || sc.light?.busy === true) && i >= 12) break;
      }
      R.setAnimationLoop(null);
      await frame();
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const draw = () => {
        sc.update(0.016);
        if (s.near) { sc.camera.near = s.near; sc.camera.updateProjectionMatrix(); sc.terrain.update(sc.camera.position, 0.016, sc.camera); }
        if (sc.render) sc.render(R); else R.render(sc.scene, sc.camera);
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return px;
      };
      // Let the eased camera target settle before measuring.
      for (let i = 0; i < 30; i++) sc.update(0.016);
      let prev = draw(); const first = prev;
      const heat = new Uint8Array(w * h);
      const cnt = { ice10: 0, ice25: 0, oth10: 0, oth25: 0, ice: 0, oth: 0, iceOsc: 0, othOsc: 0 };
      const yaw0 = sc.orbit.yaw, dist0 = sc.orbit.dist;
      // osc: pixels that went one way and straight back (bright, dark, bright) by more
      // than 10% each way: the signature of sparkle, as opposed to things sliding past.
      const osc = new Uint8Array(w * h), last = new Float32Array(w * h).fill(1e9);
      for (let f = 1; f < s.frames; f++) {
        sc.orbit.yaw = yaw0 + f * s.dyaw;
        sc.orbit.dist = dist0 * Math.pow(1 + (s.dzoom || 0), f);
        const cur = draw();
        for (let i = 0; i < w * h; i++) {
          const o = i * 4;
          const a = 0.299 * prev[o] + 0.587 * prev[o + 1] + 0.114 * prev[o + 2], b = 0.299 * cur[o] + 0.587 * cur[o + 1] + 0.114 * cur[o + 2];
          const d = Math.abs(a - b);
          if (d > heat[i]) heat[i] = d;
          if (last[i] < 1e8 && (b - a) * last[i] < 0 && Math.min(Math.abs(b - a), Math.abs(last[i])) > 25) osc[i] = 1;
          last[i] = b - a;
        }
        prev = cur;
      }
      for (let i = 0; i < w * h; i++) {
        const o = i * 4, icy = first[o + 2] > first[o] * 0.92 && first[o + 2] > 90;
        if (icy) cnt.ice++; else cnt.oth++;
        if (heat[i] > 25) { if (icy) cnt.ice10++; else cnt.oth10++; }
        if (heat[i] > 64) { if (icy) cnt.ice25++; else cnt.oth25++; }
        if (osc[i]) { if (icy) cnt.iceOsc++; else cnt.othOsc++; }
      }
      sc.orbit.yaw = yaw0; sc.orbit.dist = dist0;
      // Pack both pictures as PNG data URLs (flipped the right way up).
      const can = document.createElement('canvas'); can.width = w; can.height = h;
      const ctx = can.getContext('2d'), img = ctx.createImageData(w, h);
      const put = (fn) => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) fn((h - 1 - y) * w + x, (y * w + x) * 4); ctx.putImageData(img, 0, 0); return can.toDataURL('image/png'); };
      const a = put((i, o) => { img.data[o] = first[i * 4]; img.data[o + 1] = first[i * 4 + 1]; img.data[o + 2] = first[i * 4 + 2]; img.data[o + 3] = 255; });
      const b = put((i, o) => { const v = Math.min(255, heat[i] * 3); img.data[o] = v; img.data[o + 1] = v > 75 ? v : 0; img.data[o + 2] = osc[i] ? 255 : 0; img.data[o + 3] = 255; });
      R.setAnimationLoop(null);
      return { cnt, a, b, w, h, nodes: sc.terrain.stats.nodes, near: sc.camera.near, depthBits: gl.getParameter(gl.DEPTH_BITS), camY: sc.camera.position.y };
    }, { time: job.ltst == null ? null : timeFor(job.ltst, site), orbit: job.orbit, frames: job.frames || 6, dyaw: job.dyaw ?? 0.004, near: job.near || 0, eval: job.eval || '', dzoom: job.dzoom || 0 });
    writeFileSync(resolve(outDir, job.name + '.png'), Buffer.from(r.a.split(',')[1], 'base64'));
    writeFileSync(resolve(outDir, job.name + '-heat.png'), Buffer.from(r.b.split(',')[1], 'base64'));
    const c = r.cnt, pc = (n, d) => (d ? (100 * n / d).toFixed(3) : '0') + '%';
    console.log(`${job.name}: near ${r.near.toFixed(2)} depthBits ${r.depthBits} | ice px ${c.ice}: >10% ${pc(c.ice10, c.ice)} >25% ${pc(c.ice25, c.ice)} osc ${pc(c.iceOsc, c.ice)} | other px ${c.oth}: >10% ${pc(c.oth10, c.oth)} >25% ${pc(c.oth25, c.oth)} osc ${pc(c.othOsc, c.oth)} | patches ${r.nodes}`);
    // The loop was stopped for the measurement: reload for the next job.
    await page.goto('about:blank');
  }
} finally {
  await browser.close();
}
