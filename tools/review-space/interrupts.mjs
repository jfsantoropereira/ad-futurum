// Interrupt the hand-over at each phase and check the shell ends consistent.
import { writeFile } from 'node:fs/promises';
import { launch, open, mobile, step, until, listeners, snapshot, shot, OUT, T } from './lib.mjs';

const which = new Set(process.argv.slice(2));
const browser = await launch();
const SPACE = '#/space/mars?look=ac';
const tag = (page, s = 'jezero') => page.locator(`[data-target="${s}"]`);
async function showTag(page, s = 'jezero') {
  for (let k = 0; k < 40 && !(await tag(page, s).isVisible()); k++) await step(page, .5);
}
async function settle(page, secs = 6) {
  // Let async work finish and the shell settle, stepping frames meanwhile.
  for (let i = 0; i < secs * 4; i++) { await step(page, .25); await page.waitForTimeout(60); }
}
async function report(name, page, extra = {}) {
  const s = await snapshot(page);
  const ls = await listeners(page);
  const file = `${OUT}/int-${name}.png`;
  await writeFile(file, await shot(page));
  console.log(name, JSON.stringify({ ...s, ls: { w: ls.window, c: ls.canvas, ui: ls.ui, types: ls.windowTypes.replace(/__playwright[^,]*,|auxclick,|beforeunload,|dblclick,|error,|mousedown,|mousemove,|mouseup,|touch\w+,|unhandledrejection,?/g, '') }, ...extra, errors: page.errors.slice(0, 5) }));
}
async function down(page, s = 'jezero') {
  await showTag(page, s);
  await tag(page, s).click(T);
  await page.waitForFunction(() => !window.__adf.ready, null, T);
}

const scenarios = {
  async diveBack(page) { // back before the site has loaded
    let release; const held = new Promise((r) => { release = r; });
    await page.route('**/mars/jezero.bin', async (f) => { await held; await f.continue(); });
    await down(page); await until(page, 'dive'); await step(page, 1.2);
    await page.evaluate(() => history.back());
    await settle(page, 3);
    await report('diveBack-a', page);
    release(); await settle(page, 6);
    await report('diveBack-b-after-late-load', page);
    await down(page); await until(page, null);
    await report('diveBack-c-redo', page);
  },
  async blendBack(page) { await down(page); await until(page, 'blend'); await step(page, .25); await page.evaluate(() => history.back()); await settle(page); await report('blendBack', page); },
  async settleBack(page) { await down(page); await until(page, 'settle'); await step(page, .4); await page.evaluate(() => history.back()); await settle(page); await report('settleBack', page); },
  async diveFactory(page) { await down(page); await until(page, 'dive'); await step(page, 1); await page.evaluate(() => { location.hash = '#/factory'; }); await settle(page, 8); await report('diveFactory', page); },
  async diveStarbase(page) { await down(page); await until(page, 'dive'); await step(page, 1); await page.evaluate(() => { location.hash = '#/starbase'; }); await settle(page, 8); await report('diveStarbase', page); },
  async fetchFail(page) {
    await page.route('**/mars/jezero.bin', (f) => f.abort());
    await down(page); await settle(page, 8);
    await report('fetchFail', page, { len: await page.evaluate(() => history.length) });
  },
  async fetchStall(page) {
    await page.route('**/mars/jezero.bin', () => { /* never answer */ });
    await down(page); await settle(page, 20);
    await report('fetchStall', page, { linger: await page.evaluate(() => window.__adf.flight.linger) });
  },
  async rapid(page) {
    await down(page); await step(page, .3);
    for (let i = 0; i < 5; i++) { await page.evaluate(() => history.back()); await page.waitForTimeout(120); await page.evaluate(() => history.forward()); await page.waitForTimeout(120); }
    await settle(page, 4); await until(page, null); await settle(page, 2);
    await report('rapid', page);
  },
  async riseBack(page) { await down(page); await until(page, null); await page.locator('.hud .back').click(T); await page.waitForFunction(() => !window.__adf.ready, null, T); await until(page, 'rise'); await step(page, .8); await page.evaluate(() => history.back()); await settle(page); await report('riseBack', page); },
  async upBlendBack(page) { await down(page); await until(page, null); await page.locator('.hud .back').click(T); await page.waitForFunction(() => !window.__adf.ready, null, T); await until(page, 'blend'); await step(page, .25); await page.evaluate(() => history.back()); await settle(page); await report('upBlendBack', page); },
  async orbitBack(page) { await down(page); await until(page, null); await page.locator('.hud .back').click(T); await page.waitForFunction(() => !window.__adf.ready, null, T); await until(page, 'orbit'); await step(page, .5); await page.evaluate(() => history.back()); await settle(page); await report('orbitBack', page); },
  async riseFactory(page) { await down(page); await until(page, null); await page.locator('.hud .back').click(T); await page.waitForFunction(() => !window.__adf.ready, null, T); await until(page, 'rise'); await step(page, .5); await page.evaluate(() => { location.hash = '#/factory'; }); await settle(page, 8); await report('riseFactory', page); },
  async rotateBlend(page) {
    await down(page); await until(page, 'blend'); await step(page, .2);
    await page.setViewportSize({ width: 844, height: 390 }); await page.waitForTimeout(300);
    await step(page, .2); await writeFile(`${OUT}/int-rotateBlend-mid.png`, await shot(page));
    await until(page, null); await settle(page, 2); await report('rotateBlend', page);
  },
  async rotateDive(page) {
    await down(page); await until(page, 'dive'); await step(page, 1.5);
    await page.setViewportSize({ width: 844, height: 390 }); await page.waitForTimeout(300);
    await until(page, null); await settle(page, 2); await report('rotateDive', page);
    await page.locator('.hud .back').click(T); await page.waitForFunction(() => !window.__adf.ready, null, T); await until(page, 'blend'); await step(page, .2);
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(300);
    await until(page, null); await settle(page, 2); await report('rotateRise', page);
  },
  async chunkFail(page) {
    await page.route(/scenes\/mars\/index\.js/, (f) => f.abort());
    await down(page); await page.waitForTimeout(8000);
    await page.waitForFunction(() => window.__adf?.ready !== undefined, null, T).catch(() => {});
    await page.waitForTimeout(8000);
    await report('chunkFail', page);
  },
};

try {
  for (const [name, fn] of Object.entries(scenarios)) {
    if (which.size && !which.has(name)) continue;
    const page = await open(browser, mobile, SPACE);
    try { await fn(page); } catch (e) { console.log(name, 'THREW', e.message.split('\n')[0]); await report(name + '-threw', page).catch(() => {}); }
    finally { await page.context().close(); }
  }
} finally { await browser.close(); }
