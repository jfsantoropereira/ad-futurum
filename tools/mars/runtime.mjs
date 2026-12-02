#!/usr/bin/env node
// The terrain's cost in the running game, phone portrait, software GL:
//   node tools/mars/runtime.mjs <mode> [--port 4412] [--out /tmp/adf-r2/terrain2] [--minutes 10]
// modes
//   load     time to ready at both sites, and the longest frames after it
//   orbit    the reviewer's: 360 frames turning 0.45 deg a frame, then the same while panning;
//            time in scene.update and in terrain.update, per quality path
//   paths    both quality paths side by side: draw calls, triangles, stones, reads per pixel, and a picture of each
//   memory   the reviewer's ten minutes of scripted movement at Korolev; JS heap along the way
// Adapted from tools/review-terrain/runtime.mjs and cost.mjs.
import { chromium } from 'playwright';
import { writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const mode = args[0] || 'orbit';
const url = `http://127.0.0.1:${opt('port', '4412')}`, out = opt('out', '/tmp/adf-r2/terrain2');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--js-flags=--expose-gc'] });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('page error', e.message); });
  page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) console.log('console:', m.text().slice(0, 900)); });
  const cdp = await page.context().newCDPSession(page);
  await page.addInitScript(() => {
    // Longest gaps between animation frames after the first one is drawn.
    window.adfFrames = []; let last = 0;
    const tick = (t) => { if (last) window.adfFrames.push(t - last); last = t; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  async function go(site, query = '') {
    const hash = '#/mars/' + site + '?look=ac&at=16.67' + query;
    const start = Date.now();
    if (page.url() === 'about:blank') await page.goto(url + '/' + hash);
    else await page.evaluate((h) => { location.hash = h; }, hash);
    await page.waitForFunction((h) => window.__adf?.ready && window.__adf.route.hash === h && window.__adf.scene.terrain.meta.site === h.split('/')[2].split('?')[0], hash, { timeout: 600000, polling: 100 });
    return Date.now() - start;
  }
  const pause = () => page.evaluate(() => window.__adf.flight?.pause?.());
  if (mode === 'load') {
    for (const site of ['jezero', 'korolev', 'jezero']) {
      const ms = await go(site);
      await page.waitForTimeout(4000);
      const info = await page.evaluate(() => { const f = window.adfFrames.splice(0).sort((a, b) => a - b), t = window.__adf.scene.terrain; return { quality: t.quality, stats: { ...t.stats }, framesAfter: f.length, frameP50: f[f.length >> 1], frameMax: f.at(-1), problems: t.meta.problems || null }; });
      console.log('ready', site, ms, 'ms', JSON.stringify(info));
    }
  } else if (mode === 'orbit') {
    for (const site of ['jezero', 'korolev']) {
      await go(site); await pause();
      for (const quality of ['phone', 'full']) {
        const result = await page.evaluate((quality) => {
          const { scene: s } = window.__adf, terrain = s.terrain;
          terrain.setQuality(quality);
          for (let i = 0; i < 400; i++) { s.update(1 / 60); if (i > 3 && !terrain.stats.pending) break; }
          const distribution = (x) => { x.sort((a, b) => a - b); return { p50: +x[Math.floor(x.length * 0.5)].toFixed(2), p95: +x[Math.floor(x.length * 0.95)].toFixed(2), max: +x.at(-1).toFixed(2) }; };
          return [false, true].map((pan) => {
            const t = [], terrainTimes = [];
            const raw = terrain.update;
            terrain.update = (...args) => { const before = performance.now(); const ret = raw(...args); terrainTimes.push(performance.now() - before); return ret; };
            if (pan) window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
            const built = terrain.stats.built; let lag = 0;
            for (let i = 0; i < 360; i++) { s.orbit.yaw += 0.45; const time = performance.now(); s.update(1 / 60); t.push(performance.now() - time); lag = Math.max(lag, terrain.stats.lag); }
            if (pan) window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
            terrain.update = raw;
            return { pan, sceneUpdate: distribution(t), terrainUpdate: distribution(terrainTimes), patchesBuilt: terrain.stats.built - built, largestLag: +lag.toFixed(1) };
          });
        }, quality);
        console.log('orbit cpu', site, quality, JSON.stringify(result));
      }
    }
  } else if (mode === 'paths') {
    const shots = { jezero: { tx: -520, tz: -1010, yaw: 150, pitch: 2, dist: 28 }, korolev: { tx: 1300, tz: -1085, yaw: 150, pitch: 2, dist: 150 } };
    for (const site of ['jezero', 'korolev']) {
      await go(site); await pause();
      const opening = await page.evaluate(() => { const o = window.__adf.scene.orbit; return { tx: o.tx, tz: o.tz, yaw: o.yaw, pitch: o.pitch, dist: o.dist }; });
      for (const quality of ['full', 'phone']) {
        for (const [view, orbit] of [['opening', opening], ['ground', shots[site]]]) {
          const r = await page.evaluate(async ({ quality, orbit }) => {
            const { scene: s, renderer: R } = window.__adf, t = s.terrain;
            t.setQuality(quality);
            if (orbit) Object.assign(s.orbit, orbit, { ty: 0 });
            for (let i = 0; i < 600; i++) { s.update(1 / 60); if (i > 3 && !t.stats.pending) break; }
            s.light.heightShadow.flush();
            R.info.autoReset = false; R.info.reset(); s.light.invalidate?.();
            s.render(R);
            const info = { ...R.info.render };
            R.info.reset(); R.info.autoReset = true;
            const reads = t.countReads(s.camera);
            s.render(R);
            return { calls: info.calls, triangles: info.triangles, ground: { instances: t.stats.nodes, triangles: t.stats.tris, vertices: t.stats.verts }, stones: t.stats.rocks, kept: t.stats.kept,
              readsPerGroundPixel: +reads.reads.toFixed(2), groundShare: +reads.share.toFixed(3), readsPerScreenPixel: +reads.screen.toFixed(2), readsMillions: +(reads.screen * reads.pixels[0] * reads.pixels[1] / 1e6).toFixed(2), most: reads.max };
          }, { quality, orbit });
          console.log('path', site, quality, view, JSON.stringify(r));
          await page.screenshot({ path: `${out}/path-${site}-${view}-${quality}.png`, timeout: 600000 });
        }
      }
    }
  } else if (mode === 'memory') {
    await go('korolev'); await pause();
    const minutes = Number(opt('minutes', 10)), samples = [];
    await cdp.send('HeapProfiler.collectGarbage');
    const start = Date.now();
    let j = 0;
    while (true) {
      const elapsed = Date.now() - start;
      const res = await page.evaluate(({ j, elapsed }) => {
        const { scene: s, renderer: r } = window.__adf, terrain = s.terrain, { orbit } = s, t = [];
        for (let i = 0; i < 20; i++) {
          const k = j * 20 + i;
          Object.assign(orbit, { tx: Math.cos(k / 75) * 2100, tz: Math.sin(k / 75) * 2100, dist: 280 + 215 * Math.cos(k / 47), yaw: k * 1.0 % 360, pitch: 3 + Math.sin(k / 52) ** 2 * 38 });
          const began = performance.now();
          s.update(1 / 60);
          t.push(performance.now() - began);
        }
        const tm = [...t].sort((a, b) => a - b);
        return { elapsed, p50: tm[10], p95: tm[18], max: tm.at(-1), stats: { ...terrain.stats }, memory: performance.memory.usedJSHeapSize, textures: r.info.memory.textures, geometries: r.info.memory.geometries };
      }, { j, elapsed });
      samples.push(res);
      if (j % 25 === 0 || elapsed >= minutes * 60000) { await cdp.send('HeapProfiler.collectGarbage'); res.gc = (await cdp.send('Runtime.getHeapUsage')).usedSize; console.log('memory', Math.round(elapsed / 1000), 's', JSON.stringify({ heapMiB: +(res.gc / 1048576).toFixed(1), usedJSHeapMiB: +(res.memory / 1048576).toFixed(1), p50: +res.p50.toFixed(1), p95: +res.p95.toFixed(1), kept: res.stats.kept, tiles: res.stats.tiles, built: res.stats.built, textures: res.textures, geometries: res.geometries })); }
      await writeFile(out + '/memory.json', JSON.stringify(samples));
      if (elapsed >= minutes * 60000) break;
      j++;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
} finally { await browser.close(); }
