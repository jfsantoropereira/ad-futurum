#!/usr/bin/env node
// Heap and live-object counts across navigations, to find what a scene keeps.
//
//   node tools/mars/leak.mjs swap [laps] [--port 4410]     Jezero <-> Korolev round trips
//   node tools/mars/leak.mjs test [laps]                   test range in and out (a Season 0 file)
//   node tools/mars/leak.mjs exit [laps]                   Mars <-> space
//   node tools/mars/leak.mjs mixed [laps]                  site, range, other site, space
//   ... --who                                             after the laps, describe every geometry and object made since the start
//   ... --look quarry                                     go to one of the site's views after each arrival (the ground is read there)
//
// After a warm-up lap, prints the JS heap (after a forced collection) and the
// number of live BufferGeometry, Material, Object3D and Texture objects per
// lap, the renderer's own GPU counts and the page's listener counts.
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const mode = args[0] || 'swap', laps = Number(args[1] && !args[1].startsWith('--') ? args[1] : 10);
const base = `http://127.0.0.1:${opt('port', '4410')}`;
const FILE = '/content/season0/starter-buggy.json';

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--js-flags=--expose-gc'] });
const context = await browser.newContext({ viewport: { width: 195, height: 422 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('  pageerror:', e.message.slice(0, 300)));
const cdp = await context.newCDPSession(page);
const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 900000, polling: 250 });
const lookAt = opt('look', '');
const nav = async (hash) => {
  await page.evaluate((h) => { window.__adf.ready = false; window.__adf.nav(h); }, hash);
  await ready();
  if (lookAt && hash.startsWith('#/mars')) await page.evaluate((v) => window.__adf.scene.show?.(v), lookAt);
  await page.waitForTimeout(lookAt ? 4000 : 1200);
};
/** Marks everything alive now (mark = true), or describes what is alive and not marked. */
async function who(mark) {
  await cdp.send('HeapProfiler.collectGarbage');
  const out = {};
  for (const name of ['BufferGeometry', 'Object3D']) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: PROTOS[name] });
    const q = await cdp.send('Runtime.queryObjects', { prototypeObjectId: result.objectId });
    const { result: r } = await cdp.send('Runtime.callFunctionOn', { objectId: q.objects.objectId, returnByValue: true, arguments: [{ value: mark }], functionDeclaration: `function(mark){
      if (mark) { for (const o of this) o.__adfSeen = true; return []; }
      const path = (o) => { const p = []; for (let n = o; n; n = n.parent) p.push((n.type || '?') + (n.name ? ':' + n.name : '')); return p.join(' < '); };
      return this.filter((o) => !o.__adfSeen).map((o) => o.isBufferGeometry
        ? 'geometry ' + Object.entries(o.attributes).map(([k, a]) => k + ':' + a.count).join(' ') + (o.index ? ' indexed' : '')
        : 'object ' + path(o) + (o.geometry ? ' [' + Object.entries(o.geometry.attributes).map(([k, a]) => k + ':' + a.count).join(' ') + ']' : '') + (o.material ? ' mat:' + (o.material.type || 'array') : '') + (o.userData && Object.keys(o.userData).length ? ' ' + JSON.stringify(o.userData).slice(0, 80) : ''));
    }` });
    out[name] = r.value;
    await cdp.send('Runtime.releaseObject', { objectId: q.objects.objectId });
  }
  return out;
}
const PROTOS = {
  BufferGeometry: 'window.__adfDebug.THREE.BufferGeometry.prototype', Material: 'window.__adfDebug.THREE.Material.prototype',
  Object3D: 'window.__adfDebug.THREE.Object3D.prototype', Texture: 'window.__adfDebug.THREE.Texture.prototype',
};
async function count() {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const out = {};
  for (const [name, expr] of Object.entries(PROTOS)) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: expr });
    if (!result.objectId) { out[name] = -1; continue; }
    const q = await cdp.send('Runtime.queryObjects', { prototypeObjectId: result.objectId });
    const { result: r } = await cdp.send('Runtime.callFunctionOn', { objectId: q.objects.objectId, functionDeclaration: 'function(){return this.length}', returnByValue: true });
    out[name] = r.value;
    await cdp.send('Runtime.releaseObject', { objectId: q.objects.objectId });
  }
  const heap = (await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576;
  const gpu = await page.evaluate(() => { const m = window.__adf.renderer.info.memory; return `${m.geometries}/${m.textures}/${window.__adf.renderer.info.programs.length}`; });
  let ls = 0;
  for (const expr of ['window', 'document', 'document.getElementById("gl")', 'document.body']) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: expr });
    ls += (await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })).listeners.length;
  }
  return { heap, ...out, gpu, listeners: ls };
}
const line = (label, c) => `${label.padEnd(9)} heap ${c.heap.toFixed(1).padStart(6)} MB  geometries ${String(c.BufferGeometry).padStart(6)}  materials ${String(c.Material).padStart(5)}  objects ${String(c.Object3D).padStart(6)}  textures ${String(c.Texture).padStart(4)}  gpu geo/tex/prog ${c.gpu}  listeners ${c.listeners}`;

const LAP = {
  swap: ['#/mars/korolev', '#/mars/jezero'],
  test: [`#/mars/jezero?file=${FILE}`, '#/mars/jezero'],
  exit: ['#/space/mars', '#/mars/jezero'],
  mixed: [`#/mars/jezero?file=${FILE}`, '#/mars/korolev', `#/mars/korolev?file=${FILE}`, '#/space/mars', '#/mars/jezero'],
}[mode];
await page.addInitScript(() => { window.__adfWantDebug = true; });
await page.goto(base + '/#/mars/jezero', { waitUntil: 'load' });
await ready();
// three is bundled: reach its classes through an object the page already holds.
await page.evaluate(() => {
  const sc = window.__adf.scene.scene;
  const mesh = window.__adf.scene.terrain.group.getObjectByName('terrain');
  const tex = mesh.material.gradientMap;
  const find = (o, test) => { let p = Object.getPrototypeOf(o), last = null; while (p && p !== Object.prototype) { if (test(p)) last = p; p = Object.getPrototypeOf(p); } return last?.constructor; };
  window.__adfDebug = { THREE: {
    Object3D: find(sc, (p) => Object.hasOwn(p, 'traverse')), BufferGeometry: find(mesh.geometry, (p) => Object.hasOwn(p, 'setAttribute')),
    Material: find(mesh.material, (p) => Object.hasOwn(p, 'setValues')), Texture: find(tex, (p) => Object.hasOwn(p, 'updateMatrix')),
  } };
});
for (const h of LAP) await nav(h);      // warm-up: every scene and site has been built once
const start = await count();
console.log(line('start', start));
if (args.includes('--who')) await who(true);
let last = start;
for (let i = 1; i <= laps; i++) {
  for (const h of LAP) await nav(h);
  last = await count();
  console.log(line(`lap ${i}`, last));
}
if (args.includes('--who')) { const made = await who(false); for (const list of Object.values(made)) for (const l of list) console.log('  new:', l); }
console.log(`${mode}: ${laps} laps, heap ${start.heap.toFixed(1)} -> ${last.heap.toFixed(1)} MB (${(last.heap - start.heap >= 0 ? '+' : '') + (last.heap - start.heap).toFixed(1)} MB), geometries ${last.BufferGeometry - start.BufferGeometry >= 0 ? '+' : ''}${last.BufferGeometry - start.BufferGeometry}, materials ${last.Material - start.Material >= 0 ? '+' : ''}${last.Material - start.Material}, objects ${last.Object3D - start.Object3D >= 0 ? '+' : ''}${last.Object3D - start.Object3D}`);
await browser.close();
