#!/usr/bin/env node
// Picture of a whole site layout, drawn by the game's own design renderer.
//   node tools/content/sitemap.mjs <port> <outDir> jezero [korolev] [--views top,iso]
// The placements are merged into one big design in memory and handed to
// /render.html; nothing is written into content/. Needs a running dev server.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { expandParts, eulerToMatrix } from '../../shared/design.js';
import { dir } from './lib.mjs';

const args = process.argv.slice(2);
const vi = args.indexOf('--views');
const views = vi >= 0 ? args.splice(vi, 2)[1].split(',') : ['top', 'iso'];
const [port, outDir, ...names] = args;
if (!port || !outDir || !names.length) { console.error('usage: sitemap.mjs <port> <outDir> <site> [...]'); process.exit(2); }

const R2D = 180 / Math.PI;
function mul(a, b) { const o = []; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o.push(a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]); return o; }
function toEuler(m) { // XYZ order, as three.js
  const y = Math.asin(Math.max(-1, Math.min(1, m[2])));
  return Math.abs(m[2]) < 0.99999 ? [Math.atan2(-m[5], m[8]) * R2D, y * R2D, Math.atan2(-m[1], m[0]) * R2D] : [Math.atan2(m[7], m[4]) * R2D, y * R2D, 0];
}

function merge(site) {
  const parts = [
    // the spawn circle, drawn as a pale disc so the clear ground can be judged
    { type: 'cylinder', radius: 60, height: 0.02, pos: [0, 0, 0], material: 'regolith', color: '#e6dccb' },
  ];
  for (const pl of site.placements) {
    const design = JSON.parse(fs.readFileSync(path.join(dir, pl.file), 'utf8'));
    const R = eulerToMatrix([0, pl.rot_y || 0, 0]);
    for (const p of expandParts(design)) {
      const q = { ...p }; delete q.index; delete q.mirrored;
      const [x, y, z] = p.pos;
      q.pos = [pl.pos[0] + R[0] * x + R[2] * z, y, pl.pos[1] + R[6] * x + R[8] * z];
      q.rot = toEuler(mul(R, eulerToMatrix(p.rot)));
      parts.push(q);
    }
  }
  return { format: 'adf/0', name: 'site', kind: 'structure', parts };
}

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('pageerror:', e.message); });
try {
  for (const name of names) {
    const merged = merge(JSON.parse(fs.readFileSync(path.join(dir, `site-${name}.json`), 'utf8')));
    await page.route('**/__site.json', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(merged) }));
    for (const view of views) {
      await page.goto(`http://localhost:${port}/render.html?file=/__site.json&view=${view}`, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
      const err = await page.evaluate(() => window.__error);
      if (err) console.log(`${name} ${view}: ${err}`);
      await page.waitForTimeout(500);
      const out = path.join(outDir, `site-${name}-${view}.png`);
      await page.screenshot({ path: out });
      console.log('saved', out, `(${merged.parts.length} parts)`);
    }
    await page.unroute('**/__site.json');
  }
} finally { await browser.close(); }
