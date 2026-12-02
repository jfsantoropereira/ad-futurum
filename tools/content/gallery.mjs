#!/usr/bin/env node
// One picture with every Season 0 design side by side (iso view).
//   node tools/content/gallery.mjs <port> <out.png> [--view iso] [--cols 6]
import fs from 'node:fs';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { dir } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args.splice(i, 2)[1] : d; };
const view = opt('view', 'iso'), cols = Number(opt('cols', 6));
const [port, out] = args;
if (!port || !out) { console.error('usage: gallery.mjs <port> <out.png>'); process.exit(2); }
const slugs = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('site-')).sort().map((f) => f.replace(/\.json$/, ''));
const W = 320, H = 260;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: W, height: H } });
const tiles = [];
try {
  for (const slug of slugs) {
    await page.goto(`http://localhost:${port}/render.html?file=/content/season0/${slug}.json&view=${view}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
    await page.waitForTimeout(200);
    tiles.push(await page.screenshot());
  }
} finally { await browser.close(); }
const rows = Math.ceil(tiles.length / cols);
await sharp({ create: { width: W * cols, height: H * rows, channels: 3, background: '#e9e2d6' } })
  .composite(tiles.map((input, i) => ({ input, left: (i % cols) * W, top: Math.floor(i / cols) * H })))
  .png().toFile(out);
console.log('saved', out, slugs.join(' '));
