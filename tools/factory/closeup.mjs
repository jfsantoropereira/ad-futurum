#!/usr/bin/env node
// Renders the active scene once from a camera you choose, to look closely at
// something the orbit camera does not frame (e.g. how bay items are stood).
//   node tools/factory/closeup.mjs <url> <out.png> --token k-test --eye x,y,z --at x,y,z [--fov 40] [--step js]
import { chromium } from 'playwright';
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const steps = args.flatMap((a, i) => (a === '--step' ? [args[i + 1]] : []));
const [url, out] = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] || '').startsWith('--'));
const token = opt('token');
const eye = opt('eye', '0,5,-80').split(',').map(Number), at = opt('at', '0,1,-96').split(',').map(Number);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
if (token) {
  const me = await fetch(new URL(url).origin + '/api/me', { headers: { Authorization: 'Bearer ' + token } }).then((r) => r.json()).catch(() => null);
  if (me?.player) await page.addInitScript((s) => localStorage.setItem('adf.session', JSON.stringify(s)), { token, player: me.player });
}
await page.goto(url, { waitUntil: 'load', timeout: 90000 });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 90000 });
await page.waitForTimeout(2500);
for (const s of steps) await page.evaluate(s);
await page.waitForTimeout(300);
const data = await page.evaluate(({ eye, at, fov }) => {
  const { renderer, scene: sc } = window.__adf;
  const cam = sc.camera.clone();
  cam.clearViewOffset(); cam.fov = fov; cam.aspect = 1000 / 700;
  cam.position.set(...eye); cam.lookAt(...at); cam.updateProjectionMatrix();
  renderer.setAnimationLoop(null);
  renderer.render(sc.scene, cam);
  return renderer.domElement.toDataURL('image/png');
}, { eye, at, fov: Number(opt('fov', 40)) });
fs.writeFileSync(out, Buffer.from(data.split(',')[1], 'base64'));
console.log('saved', out);
await browser.close();
