#!/usr/bin/env node
// The server and the browser must stand on the same ground, to the bit.
// Builds the shared terrain model as the client build would (bundled and
// minified), runs it in headless browsers on the site's own files, runs the
// same questions in this Node, and compares every byte of the answers:
// lattice heights, materials, the raw field at four levels of detail with its
// tags, slopes, the stones, the version string, and the functions of
// shared/terrain/math.js on their own.
//
//   node tools/mars/equal.mjs [--browsers chromium,firefox,webkit] [--out /tmp/dir]
//
// A browser that is not installed is skipped and named. Also says whether each
// engine's own Math.sin, cos, atan2, hypot and pow agree with Node's on the
// same arguments: they need not, which is why the model does not use them.
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import * as playwright from 'playwright';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { probe, probeMath } from '../../shared/terrain/probe.js';
import { engineMath } from './equal-entry.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2), opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const outDir = opt('out', '/tmp/adf-terrain/equal');
const browsers = opt('browsers', 'chromium,firefox,webkit').split(',');
const sites = ['jezero', 'korolev'];
await mkdir(outDir, { recursive: true });
await build({ configFile: false, logLevel: 'warn', root, build: { outDir, emptyOutDir: false, minify: true, target: 'es2022',
  lib: { entry: path.join(root, 'tools/mars/equal-entry.js'), formats: ['iife'], name: 'adfEqual', fileName: () => 'equal.js' } } });
const script = await readFile(path.join(outDir, 'equal.js'), 'utf8');

const b64 = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
const here = { math: b64(probeMath()), engineMath: b64(engineMath()), sites: {} };
for (const site of sites) {
  const model = await loadTerrainModel(site), set = probe(model);
  here.sites[site] = { version: model.version, digest: set.digest };
  for (const k of ['heights', 'materials', 'raw', 'stones', 'between']) here.sites[site][k] = b64(set[k]);
  console.log(`node ${process.version} ${site}: version ${model.version}, answers ${set.digest} (${set.heights.length} node heights, ${set.materials.length} materials, ${set.raw.length} field values, ${set.stones.length / 4} stones)`);
}
/** How many of the values two base64 arrays hold differ, as [count, of]. */
function differ(a, b, width) {
  const x = Buffer.from(a, 'base64'), y = Buffer.from(b, 'base64');
  if (x.length !== y.length) return [Math.max(x.length, y.length) / width, Math.max(x.length, y.length) / width];
  let n = 0;
  for (let i = 0; i < x.length; i += width) if (x.compare(y, i, i + width, i, i + width) !== 0) n++;
  return [n, x.length / width];
}
let bad = 0, ran = 0;
for (const name of browsers) {
  let browser;
  try { browser = await playwright[name].launch(); }
  catch (e) { console.log(`${name}: not run (${String(e.message).split('\n')[0]})`); continue; }
  try {
    const page = await browser.newPage();
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/mars/')) {
        try { return await route.fulfill({ body: await readFile(path.join(root, 'client/public', url.pathname)) }); }
        catch { return route.fulfill({ status: 404, body: '' }); }
      }
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>equal</title>' });
    });
    await page.goto('http://adf.test/');
    await page.addScriptTag({ content: script });
    const there = await page.evaluate((s) => globalThis.adfEqual.run('/mars/', s), sites);
    ran++;
    const [mathN, mathOf] = differ(here.math, there.math, 8), [engN, engOf] = differ(here.engineMath, there.engineMath, 8);
    console.log(`${name} (${there.agent.replace(/^Mozilla\/5.0 /, '')}):`);
    console.log(`  shared/terrain/math.js: ${mathN} of ${mathOf} values differ from Node's; the engine's own Math on the same arguments: ${engN} of ${engOf} differ`);
    if (mathN) bad++;
    for (const site of sites) {
      const a = here.sites[site], b = there.sites[site];
      const parts = [['heights', 4], ['materials', 1], ['raw', 8], ['stones', 8], ['between', 8]].map(([k, w]) => { const [n, of] = differ(a[k], b[k], w); if (n) bad++; return `${k} ${n}/${of}`; });
      const same = a.version === b.version && a.digest === b.digest;
      if (!same) bad++;
      console.log(`  ${site}: differing ${parts.join(', ')}; version ${b.version} ${a.version === b.version ? 'same' : 'DIFFERENT'}; answers ${b.digest} ${a.digest === b.digest ? 'same' : 'DIFFERENT'}${b.problems ? '; problems ' + b.problems.join('; ') : ''}`);
    }
  } finally { await browser.close(); }
}
if (!ran) { console.log('no browser could be run'); process.exit(2); }
console.log(bad ? 'DIFFERENT' : `same in Node and ${ran} browser${ran > 1 ? 's' : ''}, bit for bit`);
process.exit(bad ? 1 : 0);
