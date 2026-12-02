#!/usr/bin/env node
// Contact sheet of one or more designs: iso, side, front and top in one PNG.
//   node tools/content/sheet.mjs <port> <outDir> <slug> [<slug> ...] [--views iso,side]
// Needs a running dev server (see AGENTS.md).
import { chromium } from 'playwright';
import sharp from 'sharp';
import path from 'node:path';

const args = process.argv.slice(2);
const vi = args.indexOf('--views');
const views = vi >= 0 ? args.splice(vi, 2)[1].split(',') : ['iso', 'side', 'front', 'top'];
const [port, outDir, ...slugs] = args;
if (!port || !outDir || !slugs.length) { console.error('usage: sheet.mjs <port> <outDir> <slug> [...]'); process.exit(2); }

const W = 640, H = 480;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: W, height: H } });
page.on('pageerror', (e) => console.log('pageerror:', e.message));
try {
  for (const slug of slugs) {
    const tiles = [];
    for (const view of views) {
      await page.goto(`http://localhost:${port}/render.html?file=/content/season0/${slug}.json&view=${view}`, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
      const err = await page.evaluate(() => window.__error);
      if (err) console.log(`${slug} ${view}: ${err}`);
      await page.waitForTimeout(250);
      tiles.push(await page.screenshot());
    }
    const cols = Math.min(2, tiles.length), rows = Math.ceil(tiles.length / cols);
    const out = path.join(outDir, `${slug}.png`);
    await sharp({ create: { width: W * cols, height: H * rows, channels: 3, background: '#e9e2d6' } })
      .composite(tiles.map((input, i) => ({ input, left: (i % cols) * W, top: Math.floor(i / cols) * H })))
      .png().toFile(out);
    console.log('saved', out);
  }
} finally { await browser.close(); }
