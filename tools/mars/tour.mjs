#!/usr/bin/env node
// The step-through of a base's places, as a visitor on a phone does it: the HUD's
// one action is tapped, the flight watched, and a frame taken at each place.
//
//   node tools/mars/tour.mjs [--site jezero] [--at 13.5] [--port 4410] [--out /tmp/adf-r2/fix2b/shots] [--name tour]
//
// Writes <site>-<name>.png: the opening view, then each place in the order the
// action offers them, each frame marked with the word that was tapped, how long
// the flight took and what the action says next. Then it goes back to the
// opening view and taps the first marker it finds on the screen, to show that
// the markers answer a finger (the last frame). Exits 1 if a tap did not arrive.
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const site = opt('site', 'jezero'), port = opt('port', '4410'), out = opt('out', '/tmp/adf-r2/fix2b/shots'), at = opt('at', '13.5'), name = opt('name', 'tour');
const W = 390, H = 844, DPR = 1.5;
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: DPR, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('  pageerror:', e.message.slice(0, 300)); });
await page.goto(`http://localhost:${port}/#/mars/${site}?at=${at}`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
const settle = () => page.evaluate(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(r)), sc = window.__adf.scene;
  for (let i = 0; i < 300; i++) { await frame(); if (sc.light?.look) sc.light.heightShadow.flush(); if (i >= 14 && !(sc.terrain?.stats?.pending > 0) && sc.light?.busy !== true && !sc.orbit.goal) break; }
  sc.light?.invalidate?.();
  for (let k = 0; k < 5; k++) await frame();
});
const actions = () => page.evaluate(() => [...document.querySelectorAll('.hud .br .btn')].map((b) => b.textContent));
const shots = [];
const take = async (text) => { await settle(); shots.push({ png: await page.screenshot({ timeout: 240000 }), text }); console.log(' ', text); };
let failed = 0;
await take(`OPENING   NEXT: ${(await actions()).join(' / ')}`);
const seen = new Set();
for (let i = 0; i < 8; i++) {
  const word = (await actions())[0];
  if (!word || seen.has(word)) break;
  seen.add(word);
  const t0 = Date.now();
  await page.locator('.hud .br .btn').first().tap();
  // The flight, as the scene's own clock counts it (headless frames are slow: the wall clock says nothing).
  const flown = await page.evaluate(async () => {
    const sc = window.__adf.scene, frame = () => new Promise((r) => requestAnimationFrame(r));
    let frames = 0, high = 0;
    while (sc.orbit.goal && frames < 2000) { await frame(); frames++; high = Math.max(high, sc.camera.position.y - sc.terrain.heightApprox(sc.camera.position.x, sc.camera.position.z)); }
    return { frames, place: sc.orbit.place, high: Math.round(high) };
  });
  if (!flown.place) { failed++; console.log(`  the tap on ${word} did not arrive`); }
  await take(`${word}   ${flown.frames} FRAMES, ${flown.high} M UP AT MOST   NEXT: ${(await actions()).join(' / ')}`);
  if (flown.place === 'base') break;
}
// A marker answers a finger: from the first view that has one on the screen (the opening view first), tap it.
let marker = null;
for (const from of ['base', 'solar', 'quarry', 'landing']) {
  await page.evaluate((v) => window.__adf.scene.show(v), from);
  await settle();
  marker = await findMarker();
  if (marker) { marker.from = from; break; }
}
async function findMarker() { return page.evaluate(() => {
  const sc = window.__adf.scene, cam = sc.camera, el = document.querySelector('canvas'), r = el.getBoundingClientRect();
  const V = cam.position.constructor;
  for (const m of sc.markers.shown) {
    const p = new V(m.x, (m.y0 + m.y1) / 2, m.z).project(cam);
    const x = r.left + (p.x + 1) / 2 * r.width, y = r.top + (1 - p.y) / 2 * r.height;
    if (p.z < 1 && x > 12 && x < r.width - 12 && y > 60 && y < r.height - 110) return { name: m.name, x, y };
  }
  return null;
}); }
if (marker) {
  await page.touchscreen.tap(marker.x, marker.y);
  const arrived = await page.evaluate(async () => {
    const sc = window.__adf.scene, frame = () => new Promise((r) => requestAnimationFrame(r));
    for (let i = 0; i < 20 && !sc.orbit.goal; i++) await frame();
    let frames = 0;
    while (sc.orbit.goal && frames < 2000) { await frame(); frames++; }
    return sc.orbit.place;
  });
  if (arrived !== marker.name) { failed++; console.log(`  the tap on the ${marker.name} marker arrived at ${arrived}`); }
  await take(`FROM ${marker.from.toUpperCase()}, A TAP ON THE ${marker.name.toUpperCase()} MARKER   NEXT: ${(await actions()).join(' / ')}`);
} else console.log('  no marker on the screen from any view');
const w = Math.round(W * DPR), h = Math.round(H * DPR), gap = 6, bar = 34;
const label = (text) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${bar}"><rect width="${w}" height="${bar}" fill="#14110f"/><text x="8" y="22" font-family="monospace" font-size="13" fill="#f4efe6">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text></svg>`);
const file = path.join(out, `${site}-${name}.png`);
await sharp({ create: { width: shots.length * (w + gap) - gap, height: h + bar, channels: 3, background: '#14110f' } })
  .composite(shots.flatMap((s, i) => [{ input: s.png, left: i * (w + gap), top: bar }, { input: label(s.text), left: i * (w + gap), top: 0 }])).png().toFile(file);
console.log(file);
await browser.close();
process.exit(failed ? 1 : 0);
