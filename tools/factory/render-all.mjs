#!/usr/bin/env node
// Renders every Season 0 design through /render.html (iso), and with --diff
// compares against an earlier run: prints the share of pixels that changed.
//   node tools/factory/render-all.mjs http://localhost:4415 /tmp/out [--diff /tmp/before]
import { chromium } from 'playwright';
import { readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const [base, out] = process.argv.slice(2);
const di = process.argv.indexOf('--diff');
const before = di > 0 ? process.argv[di + 1] : null;
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../content/season0');
const files = (await readdir(root)).filter((f) => f.endsWith('.json') && !f.startsWith('site-')).sort();
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 480, height: 360 } });
const rows = [];
for (const f of files) {
  const png = path.join(out, f.replace('.json', '.png'));
  for (const view of ['iso']) {
    await page.goto(`${base}/render.html?file=/content/season0/${f}&view=${view}`);
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
    await page.waitForTimeout(150);
    await page.screenshot({ path: png });
  }
  if (before && existsSync(path.join(before, path.basename(png)))) {
    const a = await sharp(path.join(before, path.basename(png))).raw().toBuffer();
    const b = await sharp(png).raw().toBuffer();
    let changed = 0;
    for (let i = 0; i < a.length; i += 3) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 6) changed++;
    rows.push([f, changed]);
  }
}
await browser.close();
if (before) for (const [f, n] of rows) console.log(n ? 'CHANGED' : 'same   ', f, n, 'px');
console.log('rendered', files.length);
