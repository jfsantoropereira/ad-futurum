// N descent/ascent round trips; watch listeners, GPU memory, renders per draw.
import { launch, open, mobile, step, until, listeners, snapshot, T } from './lib.mjs';

const N = Number(process.argv[2] ?? 20);
const site = process.argv[3] ?? 'jezero';
const body = site === 'starbase' ? 'earth' : 'mars';
const q = body === 'mars' ? '?look=ac' : '';
const browser = await launch();
try {
  const page = await open(browser, mobile, `#/space/${body}${q}`);
  for (let k = 0; k < 30 && !(await page.locator(`[data-target="${site}"]`).isVisible()); k++) await step(page, .5);
  const base = { ...(await snapshot(page)), ls: await listeners(page) };
  console.log('start', JSON.stringify(base));
  for (let i = 0; i < N; i++) {
    const t0 = Date.now();
    await page.locator(`[data-target="${site}"]`).click(T);
    await page.waitForFunction(() => !window.__adf.ready, null, T);
    if (!await until(page, null)) throw new Error('descent never finished ' + JSON.stringify(await snapshot(page)));
    const down = { ...(await snapshot(page)), ls: await listeners(page) };
    await page.locator('.hud .back').click(T);
    await page.waitForFunction(() => !window.__adf.ready, null, T);
    if (!await until(page, null)) throw new Error('ascent never finished ' + JSON.stringify(await snapshot(page)));
    for (let k = 0; k < 30 && !(await page.locator(`[data-target="${site}"]`).isVisible()); k++) await step(page, .5);
    const up = { ...(await snapshot(page)), ls: await listeners(page) };
    console.log(i, ((Date.now() - t0) / 1000).toFixed(0) + 's',
      'ground', down.kind, down.hash, down.crumb, 'mem', JSON.stringify(down.mem), 'r/d', down.rendersPerDraw, 'ls', JSON.stringify(down.ls),
      '| space', up.kind, up.hash, up.crumb, 'mem', JSON.stringify(up.mem), 'prog', up.programs, 'r/d', up.rendersPerDraw, 'ls', JSON.stringify(up.ls));
  }
  console.log('errors', page.errors.slice(0, 10));
} finally { await browser.close(); }
