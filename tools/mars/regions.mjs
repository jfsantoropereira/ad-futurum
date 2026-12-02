#!/usr/bin/env node
// The ground the scene holds from the engine as the camera moves about a working place.
//   node tools/mars/regions.mjs [--site jezero] [--port 4410]
// Looks at the quarry, moves the view a hundred metres off and back, then on through six
// regions, and prints for each stop: the ground reads made (the /tiles requests), the volume
// of dug ground held, and whether the quarry's ground was ever put back to bare ground on the way.
// Fails if going there and back reads the first region again, if the ground held at the quarry
// drops while it is within the last four regions, or if more than four regions' worth is held.
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const site = opt('site', 'jezero'), port = opt('port', '4410');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
let reads = 0;
page.on('request', (r) => { if (/\/api\/sites\/[^/]+\/tiles\?/.test(r.url()) && !/after=/.test(r.url())) reads++; });
await page.goto(`http://localhost:${port}/#/mars/${site}?at=13.5`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.machines?.ready, null, { timeout: 300000 });
await page.waitForFunction(() => window.__adf.scene.machines.stats.state === 'live', null, { timeout: 60000 });
const at = await page.evaluate(() => { const s = window.__adf.scene; s.show('quarry'); return [s.orbit.tx, s.orbit.tz]; });
// The dug ground within 40 m of the quarry view's target: what a visitor is looking at there.
const held = () => page.evaluate(([x, z]) => {
  const t = window.__adf.scene.terrain;
  let sum = 0;
  for (let dz = -40; dz <= 40; dz += 2) for (let dx = -40; dx <= 40; dx += 2) sum += Math.abs(t.heightAt(x + dx, z + dz) - t.model.heightAt(x + dx, z + dz));
  return { quarry: sum * 4, all: Math.abs(t._digVolume()) };
}, at);
const go = async (dx, dz, label) => {
  await page.evaluate(([x, z, dx, dz]) => { const o = window.__adf.scene.orbit; Object.assign(o, { tx: x + dx, tz: z + dz, goal: null, place: null, dist: Math.min(o.dist, 200) }); }, [...at, dx, dz]);
  await page.waitForTimeout(6000);
  const h = await held();
  console.log(`${label.padEnd(34)} ground reads so far ${String(reads).padStart(2)}   dug ground near the quarry ${h.quarry.toFixed(1).padStart(8)} m3`);
  return { reads, ...h };
};
let failed = 0;
const a = await go(0, 0, 'at the quarry');
const b = await go(110, 0, '110 m off');
const c = await go(0, 0, 'back at the quarry');
if (c.reads !== b.reads) { failed++; console.log('  FAIL: coming back read the quarry again'); }
if (a.quarry > 1 && c.quarry < 0.9 * a.quarry) { failed++; console.log('  FAIL: the quarry lost its ground'); }
const d = await go(110, 110, 'second region off');
const e = await go(-110, 110, 'third region off');
const f = await go(0, 0, 'back at the quarry (4 held)');
if (a.quarry > 1 && f.quarry < 0.9 * a.quarry) { failed++; console.log('  FAIL: the quarry lost its ground while among the last four'); }
for (const [dx, dz] of [[400, 0], [400, 300], [100, 500], [-300, 400], [-400, 0]]) await go(dx, dz, `on, ${dx}, ${dz}`);
const regions = await page.evaluate(() => window.__adf.scene.machines.stats.regions);
console.log(`regions held at the end: ${regions}`);
if (!(regions <= 4)) { failed++; console.log('  FAIL: more than four regions held'); }
await browser.close();
console.log(failed ? `${failed} failed` : 'all held');
process.exit(failed ? 1 : 0);
