#!/usr/bin/env node
// How everything of a base stands on its ground, as the scene has put it: for each
// thing, the bottom corners of its box against the terrain under them. Prints
// the worst that hang in the air and the worst that are buried, by key.
//   node tools/base/seat.mjs [jezero] [korolev] [--port 4410] [--over 0.25]
import { chromium } from 'playwright';
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const sites = args.filter((a) => /^(jezero|korolev)$/.test(a)), port = opt('port', '4410'), over = Number(opt('over', '0.25'));
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('pageerror:', e.message.slice(0, 300)); });
  for (const site of sites.length ? sites : ['jezero', 'korolev']) {
    if (page.url() === 'about:blank') await page.goto(`http://localhost:${port}/#/mars/${site}?at=14`, { waitUntil: 'load', timeout: 600000 });
    else await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; }, `#/mars/${site}?at=14`);
    await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 600000 });
    const rows = await page.evaluate(() => {
      const sc = window.__adf.scene, T = sc.terrain, B = sc.base, out = [];
      B.obstacles.forEach((o, i) => {
        const p = B.placements[i], q = o.rotation, h = o.half;
        // the box's bottom corners, in the world
        const ax = (x, y, z) => { const ix = q.x, iy = q.y, iz = q.z, iw = q.w, tx = 2 * (iy * z - iz * y), ty = 2 * (iz * x - ix * z), tz = 2 * (ix * y - iy * x); return [x + iw * tx + iy * tz - iz * ty, y + iw * ty + iz * tx - ix * tz, z + iw * tz + ix * ty - iy * tx]; };
        let hi = -Infinity, lo = Infinity;
        for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, 0]]) {
          const d = ax(sx * h.x * 0.85, -h.y, sz * h.z * 0.85), x = o.center.x + d[0], y = o.center.y + d[1], z = o.center.z + d[2], gap = y - T.heightOnce(x, z);
          hi = Math.max(hi, gap); lo = Math.min(lo, gap);
        }
        out.push({ key: p.key, name: p.name, machine: !!p.machine, hi: +hi.toFixed(2), lo: +lo.toFixed(2), span: +(2 * Math.max(h.x, h.z)).toFixed(1), surf: T.model.surfaceAt(o.center.x, o.center.z) });
      });
      return out;
    });
    // (A design's box may reach below its feet: a blade, a plough. A ship's legs are inside its box. So: what stands out.)
    const floating = rows.filter((r) => r.lo > over).sort((a, b) => b.lo - a.lo), buried = rows.filter((r) => r.hi < -over).sort((a, b) => a.hi - b.hi), tilted = rows.filter((r) => r.hi - r.lo > Math.max(0.6, r.span * 0.12));
    console.log(`${site}: ${rows.length} things; ${floating.length} with every corner over ${over} m above the ground, ${buried.length} with every corner over ${over} m below it, ${tilted.length} on ground their box does not follow`);
    for (const [what, list] of [['above', floating], ['below', buried], ['across', tilted]]) for (const r of list.slice(0, 12)) console.log(`  ${what.padEnd(7)} ${String(r.key).padEnd(22)} ${r.name.padEnd(22)} corners ${r.lo} to ${r.hi} m  on ${r.surf || 'natural ground'}`);
  }
} finally { await browser.close(); }
