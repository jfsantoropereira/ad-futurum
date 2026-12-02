import { chromium } from 'playwright';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message.slice(0, 300)));
await page.goto('http://127.0.0.1:4410/render.html?file=/content/season0/lamp-post.json&view=iso');
const files = process.argv.slice(2);
const out = await page.evaluate(async (files) => {
  const K = await import('/src/scenes/mars/baseKits.js');
  const res = {};
  for (const f of files) {
    const design = await (await fetch('/content/season0/' + f)).json();
    const kit = await K.makeKit(design, async () => {}, {});
    const P = kit.far.pos; let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], P[i + k]); hi[k] = Math.max(hi[k], P[i + k]); }
    res[f] = { tris: kit.tris, farTris: kit.far.count / 3, box: [kit.box.min.toArray().map((v) => +v.toFixed(2)), kit.box.max.toArray().map((v) => +v.toFixed(2))], far: [lo.map((v) => +v.toFixed(2)), hi.map((v) => +v.toFixed(2))], rows: kit.rows };
  }
  return res;
}, files);
for (const [f, r] of Object.entries(out)) console.log(f, JSON.stringify(r));
await browser.close();
