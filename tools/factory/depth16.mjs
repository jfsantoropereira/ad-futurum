#!/usr/bin/env node
// Depth fighting on a 16-bit depth buffer (some phones), across the hall
// (review item 8). Each view is drawn into a 16-bit and a 24-bit depth
// attachment, then again with the camera nudged 3.5 cm; pixels that change by
// more than 8 levels are counted. Edges move a little under any nudge, so the
// figure that matters is how far 16-bit exceeds 24-bit.
//   node tools/factory/depth16.mjs        writes depth16-<view>-*.png to OUT
import sharp from 'sharp';
import { launch, open, log, OUT, founderId } from './lib.mjs';

const VIEWS = {
  door: { pos: [-7, 2, 0], at: [220, 15, 75] },          // the reviewer's view: the hangar door from the stand
  doorFar: { pos: [-60, 30, -40], at: [230, 30, 0] },
  endWall: { pos: [10, 3, 5], at: [-230, 20, 0] },
  sideWall: { pos: [0, 4, 0], at: [40, 25, -170] },
  otherSide: { pos: [0, 4, 0], at: [-40, 25, 170] },
  roof: { pos: [0, 2, 0], at: [120, 96, 120] },
  rack: { pos: [-6, 6, 14], at: [2.5, 7, -16] },
};
const W = 390, H = 844;
const browser = await launch();
const p = await open(browser, '/#/factory/' + await founderId('Pup'));
const rows = [];
try {
  for (const [name, v] of Object.entries(VIEWS)) {
    const frames = await p.evaluate(({ v, W, H }) => {
      const { scene, renderer } = window.__adf;
      const T = scene.test.THREE;
      const cam = scene.camera, out = {};
      for (const bits of [16, 24]) {
        const depth = new T.DepthTexture(W, H, bits === 16 ? T.UnsignedShortType : T.UnsignedIntType);
        const rt = new T.WebGLRenderTarget(W, H, { depthTexture: depth, depthBuffer: true });
        for (const d of [0, 0.035]) {
          cam.position.set(v.pos[0], v.pos[1], v.pos[2] + d);
          cam.lookAt(v.at[0], v.at[1], v.at[2]);
          cam.updateMatrixWorld();
          renderer.setRenderTarget(rt);
          scene.render(renderer);
          const px = new Uint8Array(W * H * 4);
          renderer.readRenderTargetPixels(rt, 0, 0, W, H, px);
          let s = ''; for (let i = 0; i < px.length; i += 8192) s += String.fromCharCode(...px.subarray(i, i + 8192));
          out[bits + '-' + d] = btoa(s);
        }
        renderer.setRenderTarget(null); rt.dispose(); depth.dispose();
      }
      return out;
    }, { v, W, H });
    const img = Object.fromEntries(Object.entries(frames).map(([k, b]) => [k, Buffer.from(b, 'base64')]));
    const row = { view: name };
    for (const bits of [16, 24]) {
      const a = img[bits + '-0'], b = img[bits + '-0.035'], diff = Buffer.alloc(a.length);
      let n = 0;
      for (let i = 0; i < a.length; i += 4) {
        const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
        if (d > 8) n++;
        diff[i] = diff[i + 1] = diff[i + 2] = Math.min(255, d * 8); diff[i + 3] = 255;
      }
      row['changed' + bits] = n;
      if (bits === 16) {
        await sharp(a, { raw: { width: W, height: H, channels: 4 } }).flip().png().toFile(`${OUT}/depth16-${name}.png`);
        await sharp(diff, { raw: { width: W, height: H, channels: 4 } }).flip().png().toFile(`${OUT}/depth16-${name}-diff.png`);
      }
    }
    row.excess = row.changed16 - row.changed24;
    rows.push(row);
    log('depth', row);
  }
} finally {
  await browser.close();
}
const worst = Math.max(...rows.map((r) => r.excess));
console.log(worst <= 150 ? `16-bit within 150 px of 24-bit in every view (worst ${worst})` : `16-bit fights in some view (worst excess ${worst} px)`);
process.exit(worst <= 150 ? 0 : 1);
