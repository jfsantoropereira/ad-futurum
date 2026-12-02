#!/usr/bin/env node
// Two builds of the client must draw the same Mars: opens each (straight from
// its dist folder, no server), lets the ground, the stones and the light settle
// at a fixed hour from fixed cameras, and compares the pictures pixel by pixel.
//
//   node tools/mars/picture.mjs <old dist> <new dist> [--out /tmp/dir] [--site jezero|korolev|both] [--mobile]
//
// The content the base is built from (/content) comes from this tree for both.
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2), opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const dists = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] || '').startsWith('--')).slice(0, 2);
if (dists.length < 2) { console.log('usage: node tools/mars/picture.mjs <old dist> <new dist> [--out dir] [--site both] [--mobile]'); process.exit(2); }
const out = opt('out', '/tmp/adf-terrain/pictures'), which = opt('site', 'both'), mobile = args.includes('--mobile');
await mkdir(out, { recursive: true });
const WHEN = Date.UTC(2026, 10, 26, 9, 0, 0);
// null: the establishing shot. Then a cliff, the first base close to, open country, and at Korolev the ice front.
const VIEWS = {
  jezero: [null, { tx: -420, tz: -790, yaw: 200, pitch: 8, dist: 260 }, { tx: 150, tz: -100, yaw: 40, pitch: 14, dist: 120 }, { tx: 900, tz: 2600, yaw: 300, pitch: 6, dist: 90 }],
  korolev: [null, { tx: 720, tz: -180, yaw: 120, pitch: 8, dist: 280 }, { tx: -40, tz: -60, yaw: 20, pitch: 12, dist: 140 }, { tx: 150, tz: -620, yaw: 180, pitch: 7, dist: 220 }],
};
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.wasm': 'application/wasm', '.svg': 'image/svg+xml' };
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });

async function shoot(dist, tag, site) {
  const page = await browser.newPage(mobile ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true } : { viewport: { width: 1100, height: 700 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log(`  ${tag} pageerror:`, e.message.slice(0, 300)); });
  page.on('console', (m) => { if (m.type() === 'warning' && /terrain:/.test(m.text())) console.log(`  ${tag} console:`, m.text().slice(0, 300)); });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' });
    const file = url.pathname.startsWith('/content/') ? path.join(root, url.pathname) : path.join(dist, url.pathname === '/' ? 'index.html' : url.pathname);
    try { return await route.fulfill({ body: await readFile(file), contentType: TYPES[path.extname(file)] || 'application/octet-stream' }); }
    catch { return route.fulfill({ status: 404, body: '' }); }
  });
  await page.goto(`http://adf.test/#/mars/${site}`, { waitUntil: 'load', timeout: 240000 });
  await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 900000, polling: 200 });
  const files = [];
  for (let v = 0; v < VIEWS[site].length; v++) {
    const info = await page.evaluate(async ({ when, view }) => {
      const s = window.__adf.scene;
      s.state.timeOverride = when;
      if (view) Object.assign(s.orbit, view, { goal: null });
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      let i = 0;
      for (; i < 900; i++) { await frame(); if (i > 40 && !(s.terrain.stats.pending > 0) && !s.light?.busy) break; }
      // The orbit camera eases onto the height of the ground under its target, a fifth of the way a frame:
      // wait until it has stopped to the last bit, or two runs that settle in different numbers of frames
      // look from places a few hundredths of a millimetre apart and differ by a few pixels along sharp edges.
      let last = null;
      for (let k = 0; k < 400; k++) { await frame(); const now = s.camera.position.toArray().join(); if (now === last && k > 8) break; last = now; }
      return { frames: i, camera: s.camera.position.toArray().map((x) => +x.toFixed(3)), exact: s.camera.position.toArray().join(), kept: s.terrain.stats.kept, rocks: s.terrain.stats.rocks, tris: s.terrain.stats.tris };
    }, { when: WHEN, view: VIEWS[site][v] });
    const file = path.join(out, `${site}_${v}_${tag}${mobile ? '_m' : ''}.png`);
    await page.screenshot({ path: file, timeout: 240000 });
    files.push({ file, info });
  }
  await page.close();
  return files;
}
let bad = 0;
for (const site of which === 'both' ? ['jezero', 'korolev'] : [which]) {
  const a = await shoot(dists[0], 'old', site), b = await shoot(dists[1], 'new', site);
  for (let v = 0; v < a.length; v++) {
    const A = await sharp(a[v].file).raw().toBuffer({ resolveWithObject: true }), B = await sharp(b[v].file).raw().toBuffer();
    const ch = A.info.channels, n = A.data.length / ch;
    let any = 0, big = 0, worst = 0;
    for (let i = 0; i < A.data.length; i += ch) {
      const d = Math.abs(A.data[i] - B[i]) + Math.abs(A.data[i + 1] - B[i + 1]) + Math.abs(A.data[i + 2] - B[i + 2]);
      if (d) any++; if (d > 30) big++; if (d > worst) worst = d;
    }
    const same = a[v].info.exact === b[v].info.exact && a[v].info.tris === b[v].info.tris && a[v].info.rocks === b[v].info.rocks;
    console.log(`${site} view ${v}: camera ${a[v].info.camera} ${same ? '' : `(new: ${b[v].info.camera}, triangles ${a[v].info.tris}/${b[v].info.tris}, stones ${a[v].info.rocks}/${b[v].info.rocks}) `}settled in ${a[v].info.frames}/${b[v].info.frames} frames, ${a[v].info.tris} triangles, ${a[v].info.rocks} stones; pixels that differ at all ${any} of ${n} (${(100 * any / n).toFixed(3)}%), by more than 30: ${big}, largest difference ${worst}`);
    if (big || !same) bad++;
  }
}
await browser.close();
console.log(bad ? 'DIFFERENT' : 'same picture');
process.exit(bad ? 1 : 0);
