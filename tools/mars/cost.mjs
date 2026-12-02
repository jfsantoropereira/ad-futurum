#!/usr/bin/env node
// What the terrain costs the main thread, without a browser (so without the
// texture uploads, which are small): time per terrain.update() over scripted
// camera moves, the load before the first frame, and memory over a long run.
//
//   node tools/mars/cost.mjs [jezero|korolev|both] [--quality phone|full] [--only load,orbit,pan,dig,long] [--minutes 10]
//        [--whole]   build the whole first view before the first frame, as the game did before round 3
//        [--no-layout]   the ground without the site's graded pads (what this tool measured before the pads came with the site's data)
//
// orbit  the reviewer's: the opening view, turned 0.45 deg a frame for 360 frames
// pan    the same while moving forward at the speed of the W key
// dig    a pit dug and a pile dumped every frame beside a parked vehicle
// long   the reviewer's ten minutes of movement round a 2.1 km circle at Korolev
//        (20 frames a sample); prints heap and buffer memory along the way
import { readFile } from 'node:fs/promises';
import * as THREE from 'three';

const root = new URL('../../', import.meta.url);
globalThis.fetch = async (path) => { try { return new Response(await readFile(new URL(`client/public${path}`, root))); } catch { return new Response(null, { status: 404 }); } };
const { createTerrain } = await import('../../client/src/scenes/mars/terrain.js');
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const which = args[0] && !args[0].startsWith('--') ? args[0] : 'both';
const only = opt('only', 'load,orbit,pan,dig').split(',');
const quality = opt('quality', 'phone');
const renderer = { copyTextureToTexture() {} };
const cam = new THREE.PerspectiveCamera(72, 0.462, 0.3, 400000);
const dist = (a) => { a.sort((x, y) => x - y); return { p50: +a[Math.floor(a.length * 0.5)].toFixed(2), p95: +a[Math.floor(a.length * 0.95)].toFixed(2), max: +a.at(-1).toFixed(2) }; };
// Wall time on a busy machine includes waiting for a core; CPU time (user + system of this process) does not.
const cpu = () => { const c = process.cpuUsage(); return (c.user + c.system) / 1000; };
// The opening views (index.js SHOTS). --old-shots measures from the ones before round 3, to compare like with like.
const SHOT = args.includes('--old-shots') ? { jezero: { tx: 4, tz: -4, yaw: 255, pitch: 9, dist: 225 }, korolev: { tx: -4, tz: -8, yaw: 104, pitch: 9, dist: 225 } }
  : { jezero: { tx: 50, tz: -10, yaw: 138, pitch: 7.5, dist: 225 }, korolev: { tx: -100, tz: -80, yaw: 140, pitch: 7.5, dist: 250 } };

// The scene's orbit camera (index.js placeCamera), near enough.
function place(t, o) {
  const ty = t.heightApprox(o.tx, o.tz) + 2, yaw = o.yaw * Math.PI / 180, p = o.pitch * Math.PI / 180, ch = Math.cos(p) * o.dist;
  const x = o.tx + Math.sin(yaw) * ch, z = o.tz - Math.cos(yaw) * ch;
  cam.position.set(x, Math.max(ty + Math.sin(p) * o.dist, t.heightApprox(x, z) + 1.6), z);
  cam.lookAt(o.tx, ty, o.tz);
}
const mem = () => { globalThis.gc?.(); const m = process.memoryUsage(); return { heapMiB: +(m.heapUsed / 1048576).toFixed(1), buffersMiB: +(m.arrayBuffers / 1048576).toFixed(1) }; };

for (const site of which === 'both' ? ['jezero', 'korolev'] : [which]) {
  let t0 = performance.now();
  const t = await createTerrain(site, { renderer, camera: cam, quality, ...(args.includes('--no-layout') && { layout: false }) });
  const o = { ...SHOT[site] };
  place(t, o);
  const made = performance.now() - t0;
  t0 = performance.now();
  // The first view as the game builds it (stops when the picture is close), then the rest of it.
  let c0 = cpu();
  await t.warm(cam, { first: !args.includes('--whole') });
  const firstMs = performance.now() - t0, firstCpu = cpu() - c0, firstBuilt = t.stats.built, firstLag = t.stats.lag, firstSamples = t.stats.samples;
  c0 = cpu();
  await t.warm(cam);
  if (only.includes('load')) console.log(`${site} ${quality} load: create ${made.toFixed(0)} ms, first view ${firstMs.toFixed(0)} ms (${(firstSamples / 1000).toFixed(0)}k height samples, ${firstBuilt} patches, drawn as if ${firstLag.toFixed(0)} m further off), the whole view ${(t.stats.samples / 1000).toFixed(0)}k samples (${t.stats.built} patches, ${t.stats.rocks} stones drawn, ${t.stats.nodes} instances, ${t.stats.tris} triangles)`, JSON.stringify(mem()));
  for (const pan of [false, true]) {
    if (!only.includes(pan ? 'pan' : 'orbit')) continue;
    const times = [], cpus = []; let built = t.stats.built, lagMax = 0;
    for (let i = 0; i < 360; i++) {
      o.yaw += 0.45;
      if (pan) { const k = Math.max(4, o.dist * 0.7) / 60, yaw = o.yaw * Math.PI / 180; o.tx -= Math.sin(yaw) * k; o.tz += Math.cos(yaw) * k; }
      place(t, o);
      const b = performance.now(), c = cpu();
      t.update(cam.position, 1 / 60, cam, null);
      times.push(performance.now() - b); cpus.push(cpu() - c);
      lagMax = Math.max(lagMax, t.stats.lag);
    }
    console.log(`${site} ${quality} ${pan ? 'orbit + pan' : 'orbit'}: terrain.update ms`, JSON.stringify(dist(times)), 'cpu ms', JSON.stringify(dist(cpus)), `patches built ${t.stats.built - built}, largest lag ${lagMax.toFixed(1)} m, kept ${t.stats.kept}`);
  }
  if (only.includes('dig')) {
    const focus = new THREE.Vector3(30, t.heightAt(30, -20) + 1, -20);
    cam.position.set(36, focus.y + 4, -12); cam.lookAt(focus);
    for (let i = 0; i < 200; i++) { t.update(cam.position, 0, cam, focus, 50); if (!t.stats.pending) break; }
    const times = [];
    const v0 = t._digVolume();
    for (let i = 0; i < 300; i++) {
      const b = performance.now();
      const dug = t.dig(30 + i * 0.01, -20, 0.6, 0.02);
      t.dump(32.5 + i * 0.01, -19, dug.volume_m3);
      t.update(cam.position, 1 / 60, cam, focus);
      times.push(performance.now() - b);
    }
    console.log(`${site} ${quality} dig + dump + update every frame: ms`, JSON.stringify(dist(times)), `net volume ${((t._digVolume() - v0) * 1000).toFixed(3)} L over 300 digs`);
  }
  if (only.includes('long') && site === 'korolev') {
    const minutes = Number(opt('minutes', 10)), frames = Math.round(minutes * 60 / 1.2) * 20;
    console.log('long run start', JSON.stringify(mem()));
    const times = [];
    for (let k = 0; k < frames; k++) {
      Object.assign(o, { tx: Math.cos(k / 75) * 2100, tz: Math.sin(k / 75) * 2100, dist: 280 + 215 * Math.cos(k / 47), yaw: (k * 1.0) % 360, pitch: 3 + Math.sin(k / 52) ** 2 * 38 });
      place(t, o);
      const b = performance.now();
      t.update(cam.position, 1 / 60, cam, null);
      times.push(performance.now() - b);
      if (k % Math.round(frames / 10) === 0 || k === frames - 1) console.log(`  frame ${k}/${frames}`, JSON.stringify(mem()), JSON.stringify({ kept: t.stats.kept, tiles: t.stats.tiles, built: t.stats.built }), JSON.stringify(dist(times.splice(0))));
    }
  }
  t.dispose();
}
