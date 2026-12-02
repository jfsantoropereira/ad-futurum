#!/usr/bin/env node
// How long the main thread is held at a stretch while a site is got ready in the
// background (scene.prewarm): the same steps, without a browser, with every
// hand-back of the frame timed. GL uploads are not in it (there is no GL here).
//   node tools/mars/slices.mjs [jezero|korolev] [--quality phone]
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import * as THREE from 'three';
const root = new URL('../../', import.meta.url);
const args = process.argv.slice(2), site = args[0] && !args[0].startsWith('--') ? args[0] : 'jezero';
const quality = args.includes('--quality') ? args[args.indexOf('--quality') + 1] : 'phone';
const hooks = registerHooks({ resolve(name, context, next) { return next(name.startsWith('@shared/') ? new URL(name.slice(1), root).href : name, context); } });
const { createTerrain } = await import(new URL('client/src/scenes/mars/terrain.js', root).href);
const { loadBase } = await import(new URL('client/src/scenes/mars/base.js', root).href);
hooks.deregister();
let since = performance.now(), stage = 'start';
const spans = [];
const mark = () => { spans.push([performance.now() - since, stage, spans.length]); };
// Reading a file is waiting, not work: the clock starts again when the data is there.
globalThis.fetch = async (path) => {
  mark();
  let body;
  try { body = await readFile(new URL(String(path).startsWith('/mars/') ? `client/public${path}` : String(path).slice(1), root)); } catch { since = performance.now(); return new Response(null, { status: 404 }); }
  since = performance.now();
  return new Response(body);
};
const breathe = async () => { mark(); await new Promise((r) => setImmediate(r)); since = performance.now(); };
const cam = new THREE.PerspectiveCamera(72, 0.462, 0.3, 400000);
stage = 'terrain';
const terrain = await createTerrain(site, { renderer: { copyTextureToTexture() {} }, camera: cam, quality, breathe });
stage = 'base';
const base = await loadBase(site, { terrain, session: { get: async () => null }, breathe });
mark(); since = performance.now(); stage = 'pads';
terrain.setPads(base.pads);
mark(); since = performance.now(); stage = 'view';
const SHOT = { jezero: { tx: 50, tz: -10, yaw: 138, pitch: 7.5, dist: 225 }, korolev: { tx: -100, tz: -80, yaw: 140, pitch: 7.5, dist: 250 } }[site];
const ty = terrain.heightApprox(SHOT.tx, SHOT.tz) + 2, yaw = SHOT.yaw * Math.PI / 180, p = SHOT.pitch * Math.PI / 180, ch = Math.cos(p) * SHOT.dist;
cam.position.set(SHOT.tx + Math.sin(yaw) * ch, ty + Math.sin(p) * SHOT.dist, SHOT.tz - Math.cos(yaw) * ch); cam.lookAt(SHOT.tx, ty, SHOT.tz); cam.updateMatrixWorld();
await terrain.warm(cam, { slice: 5, breathe });
mark();
const by = {};
for (const [ms, st] of spans) { const b = by[st] || (by[st] = { n: 0, sum: 0, max: 0, over: 0 }); b.n++; b.sum += ms; b.max = Math.max(b.max, ms); if (ms > 12) b.over++; }
const all = spans.map((s) => s[0]).sort((a, b) => a - b);
console.log(`${site} ${quality}: ${spans.length} stretches of work, ${all.reduce((a, b) => a + b, 0).toFixed(0)} ms in all; median ${all[all.length >> 1].toFixed(1)} ms, 95th percentile ${all[Math.floor(all.length * 0.95)].toFixed(1)} ms, longest ${all.at(-1).toFixed(1)} ms`);
if (args.includes('--top')) console.log('  longest: ' + [...spans].sort((a, b) => b[0] - a[0]).slice(0, 10).map((s) => `${s[0].toFixed(0)} ms (${s[1]} #${s[2]})`).join(', '));
for (const [st, b] of Object.entries(by)) console.log(`  ${st.padEnd(8)} ${String(b.n).padStart(4)} stretches, ${b.sum.toFixed(0).padStart(5)} ms, longest ${b.max.toFixed(1)} ms, ${b.over} over 12 ms`);
