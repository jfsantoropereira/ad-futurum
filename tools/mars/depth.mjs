#!/usr/bin/env node
// Depth precision on the ice: draws the same view of the Korolev ice into a
// target with a 16-bit depth buffer and one with 24 bits and counts the pixels
// that differ, then again with the camera moved 5 cm. Seams, skirts and
// coplanar faces that depth cannot separate show as pixels that flip. This is
// the reviewer's test (tools/review-terrain/stability.mjs) with the port and
// the output folder as arguments; the camera's near plane is 0.3 m, far 400 km.
//
//   node tools/mars/depth.mjs [--port 4412] [--out /tmp/adf-r2/terrain2] [--only ledge-far] [--base]
// --base: the same on the worked ground of the base instead (along the avenue at a rover's height, across
// a district floor, from the air), with the base scene's own ground paint hidden (?overlay=0): floors,
// roads and slabs are the terrain's own surface, and must not fight anything.
import { chromium } from 'playwright';
import sharp from 'sharp';
import { mkdirSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const root = `http://127.0.0.1:${opt('port', '4412')}`, out = opt('out', '/tmp/adf-r2/terrain2'), only = opt('only', '');
mkdirSync(out, { recursive: true });
const threePath = (await (await fetch(root + '/src/render.js')).text()).match(/import \* as THREE from "([^"]+)"/)[1];
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) console.log('page error', e.message); });
  const base = args.includes('--base');
  await page.goto(root + `/#/mars/korolev?look=ac&at=12${base ? '&overlay=0' : ''}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__adf?.ready && window.__adf.scene.terrain.meta.site === 'korolev', null, { timeout: 600000, polling: 200 });
  await page.evaluate(() => window.__adf.flight?.pause?.());
  const works = base ? await page.evaluate(() => window.__adf.scene.terrain.model.layout.works) : [];
  const ave = works.find((w) => w.t === 'road' && w.kind === 'avenue'), floor = works.find((w) => w.kind === 'floor'), slab = works.find((w) => w.kind === 'slab');
  const mid = (pts) => [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];
  for (const run of base ? [
    { name: 'base-avenue', xz: ave.pts[2].slice(0, 2), target: ave.pts[ave.pts.length - 2].slice(0, 2), eye: 1.6 },
    { name: 'base-floor', xz: floor.poly[0].map((v, i) => v + (mid(floor.poly)[i] - v) * 0.15), target: mid(floor.poly), eye: 1.6 },
    { name: 'base-slab', xz: slab.poly[0].map((v, i) => v + (v - mid(slab.poly)[i]) * 1.5), target: mid(slab.poly), eye: 2.5 },
    { name: 'base-air', xz: [mid(floor.poly)[0] + 500, mid(floor.poly)[1] + 400], target: mid(floor.poly), eye: 420 },
  ] : [
    { name: 'level-near', xz: [1378, -1005], target: [1300, -1114], eye: 1.3 },
    { name: 'level-far', xz: [1460, -470], target: [1300, -1114], eye: 1.3 },
    { name: 'ledge-far', xz: [1540, -390], target: [1300, -1114], eye: 70 },
    { name: 'scarp-distance', xz: [2490, 640], target: [1300, -1114], eye: 85 },
  ].filter((r) => !only || only.split(',').includes(r.name))) {
    const res = await page.evaluate(async ({ threePath, run }) => {
      const { scene: s, renderer: r } = window.__adf, t = s.terrain, camera = s.camera;
      const THREE = await import(threePath);
      const gl = r.getContext(), w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const { xz, target, eye } = run;
      const [x, z] = xz, point = new THREE.Vector3(target[0], t.heightAt(...target) + 12, target[1]);
      Object.assign(s.orbit, { tx: target[0], tz: target[1], yaw: 150, pitch: 6, dist: Math.hypot(target[0] - x, target[1] - z), ty: 0 });
      s.update(1 / 60);
      const setup = (shift = 0) => {
        camera.position.set(x + shift, t.heightAt(x + shift, z) + eye, z);
        camera.lookAt(point);
        camera.near = 0.3;
        camera.updateProjectionMatrix();
        t.update(camera.position, 0, camera);
      };
      for (let i = 0; i < 400; i++) { setup(); if (i > 2 && !t.stats.pending) break; }
      s.light.heightShadow.flush();
      const frames = [];
      const rt = (bits) => new THREE.WebGLRenderTarget(w, h, { colorSpace: THREE.SRGBColorSpace, depthTexture: new THREE.DepthTexture(w, h, bits === 16 ? THREE.UnsignedShortType : THREE.UnsignedIntType) });
      const targets = { 16: rt(16), 24: rt(24) };
      async function draw(id, bits) {
        r.setRenderTarget(targets[bits]);
        r.clear(true, true, true);
        s.render(r);
        const bytes = new Uint8Array(w * h * 4), px = new Uint8Array(bytes.length);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        for (let j = 0; j < h; j++) px.set(bytes.subarray(j * w * 4, (j + 1) * w * 4), (h - j - 1) * w * 4);
        const depth = gl.getParameter(gl.DEPTH_BITS);
        const data = await new Promise((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.readAsDataURL(new Blob([px])); });
        return { id, bits: depth, rocks: t.stats.rocks, nodes: t.stats.nodes, data };
      }
      frames.push(await draw('16', 16), await draw('24', 24));
      setup(0.05);
      frames.push(await draw('16-shift', 16), await draw('24-shift', 24));
      r.setRenderTarget(null);
      Object.values(targets).forEach((x) => x.dispose());
      return { w, h, frames };
    }, { threePath, run });
    const read = new Map();
    for (const f of res.frames) {
      const px = Buffer.from(f.data, 'base64'); read.set(f.id, px);
      if (f.id === '16' || f.id === '24') await sharp(px, { raw: { width: res.w, height: res.h, channels: 4 } }).png().toFile(`${out}/depth-${run.name}-${f.id}.png`);
    }
    console.log(run.name, 'depth bits', res.frames.map((f) => f.bits).join('/'), 'instances', res.frames[0].nodes, 'stones', res.frames[0].rocks);
    for (const [k1, k2] of [['16', '24'], ['16', '16-shift'], ['24', '24-shift']]) {
      const a = read.get(k1), b = read.get(k2);
      const heat = Buffer.alloc(res.w * res.h * 3);
      const lum = (p, i) => p[i] * 0.299 + p[i + 1] * 0.587 + p[i + 2] * 0.114;
      let delta25 = 0, delta64 = 0, strongIce = 0, ice = 0;
      for (let i = 0; i < a.length; i += 4) {
        const d = Math.abs(lum(a, i) - lum(b, i));
        delta25 += +(d > 25); delta64 += +(d > 64);
        const blue = a[i + 2] > a[i] * 0.96 && a[i + 2] > 120 && b[i + 2] > b[i] * 0.96 && b[i + 2] > 120;
        ice += +blue; if (blue && d > 25) strongIce++;
        const o = i / 4 * 3;
        heat[o] = Math.min(255, d * 5); heat[o + 1] = Math.min(255, d * 2);
      }
      console.log('  diff', run.name, k1, 'against', k2, JSON.stringify({ over25: delta25, over64: delta64, iceOver25: strongIce, icePixels: ice }));
      if (k1 === '16' && k2 === '24') await sharp(heat, { raw: { width: res.w, height: res.h, channels: 3 } }).png().toFile(`${out}/depth-${run.name}-16-24-diff.png`);
    }
  }
} finally { await browser.close(); }
