// Uniform-time strips of descent and ascent, with a flatness score per frame.
import { writeFile } from 'node:fs/promises';
import { launch, open, mobile, step, until, shot, strip, flatness, meanColor, OUT, T } from './lib.mjs';

const site = process.argv[2] ?? 'jezero';
const dt = Number(process.argv[3] ?? .15);
const at = process.argv[4]; // optional ?at= hour for Mars
const body = site === 'starbase' ? 'earth' : 'mars';
const q = body === 'mars' ? '?look=ac' + (at ? '&at=' + at : '') : '';
const browser = await launch();
try {
  const page = await open(browser, mobile, `#/space/${body}${q}`);
  const tag = page.locator(`[data-target="${site}"]`);
  for (let k = 0; k < 40 && !(await tag.isVisible()); k++) await step(page, .5);
  await tag.click(T);
  await page.waitForFunction(() => !window.__adf.ready, null, T);
  await until(page, 'dive', { dt: 0 });
  // Let the site load without moving the camera, so frames are on a uniform clock.
  await page.waitForFunction(() => window.__adf.flight.prepared, null, T);
  const rec = async (frames, log, label) => {
    const b = await shot(page);
    const ph = await page.evaluate(() => window.__adf.flight.phase);
    const f = await flatness(b);
    frames.push(b); log.push(`${label} ${ph ?? '-'} sd=${f.sd} grad=${f.grad} rgb=${(await meanColor(b)).join(',')}`);
  };
  const frames = [], log = [];
  let t = 0;
  await rec(frames, log, '0.00');
  while (t < 7.2) {
    await step(page, dt); t += dt;
    await rec(frames, log, t.toFixed(2));
    if (await page.evaluate(() => window.__adf.flight.phase === null && window.__adf.ready)) break;
  }
  console.log(log.join('\n'));
  console.log(await strip(`mine-descent-${site}${at ? '-' + at : ''}`, frames, 8));
  for (let k = 0; k < 10; k++) await step(page, .3);
  // Ascent
  const up = [], ulog = [];
  await page.locator('.hud .back').click(T);
  await page.waitForFunction(() => !window.__adf.ready, null, T);
  t = 0;
  await rec(up, ulog, '0.00');
  while (t < 8) {
    await step(page, dt); t += dt;
    await rec(up, ulog, t.toFixed(2));
    if (await page.evaluate(() => window.__adf.flight.phase === null && window.__adf.ready)) break;
  }
  console.log(ulog.join('\n'));
  console.log(await strip(`mine-ascent-${site}${at ? '-' + at : ''}`, up, 8));
  console.log('errors', page.errors);
} finally { await browser.close(); }
