#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { flatness, until } from '../review-space/lib.mjs';

const url = process.env.ADF_URL ?? 'http://127.0.0.1:4413/';
const out = process.env.ADF_SHOTS ?? '/tmp/adf-r2/space2';
const tasks = new Set(process.argv.slice(2));
const all = tasks.size === 0;
const wanted = (name) => all || tasks.has(name);
const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const desktop = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 };
const opts = { timeout: 120000 };
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

async function open(settings, hash = '', before) {
  const page = await browser.newPage(settings);
  page.errors = [];
  page.on('pageerror', (err) => {
    if (!err.stack?.includes('/@vite/client')) page.errors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/vite|WebSocket|24678/i.test(msg.text())) page.errors.push(msg.text());
  });
  if (before) await before(page);
  await page.goto(url + hash, { waitUntil: 'load', ...opts });
  await page.waitForFunction(() => window.__adf?.ready, null, opts);
  await page.evaluate(() => {
    window.__adf.flight.pause();
    for (const el of document.querySelectorAll('#veil, .hud')) el.style.transition = 'none';
  });
  return page;
}

async function step(page, seconds) {
  await page.evaluate((value) => window.__adf.flight.step(value), seconds);
}

async function shot(page) {
  return page.screenshot({ animations: 'disabled', scale: 'css', ...opts });
}

async function save(page, name) {
  await sharp(await shot(page)).png().toFile(join(out, name + '.png'));
  console.log(name);
}

async function strip(name, frames, columns, labels = []) {
  const info = await sharp(frames[0]).metadata();
  const width = info.width > info.height ? 310 : 170;
  const height = Math.round(info.height / info.width * width);
  const gap = 4, row = height + (labels.length ? 22 : 0) + gap;
  const input = (await Promise.all(frames.map(async (frame, i) => {
    const left = i % columns * (width + gap), top = Math.floor(i / columns) * row;
    const layers = [{ input: await sharp(frame).resize(width, height).png().toBuffer(), left, top }];
    if (labels[i]) layers.push({
      input: Buffer.from(`<svg width="${width}" height="22"><text x="4" y="15" fill="#d9e0f0" font-size="11" font-family="monospace">${labels[i]}</text></svg>`),
      left, top: top + height,
    });
    return layers;
  }))).flat();
  await sharp({ create: {
    width: columns * (width + gap) - gap, height: Math.ceil(frames.length / columns) * row - gap,
    channels: 3, background: '#080b12',
  } }).composite(input).png().toFile(join(out, name + '.png'));
  console.log(name);
}

async function checkFit(page) {
  const marks = await page.evaluate(() => {
    const point = (id) => {
      const el = document.querySelector(`[data-target="${id}"]`);
      if (!el || el.hidden) throw new Error('Missing ' + id);
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return [box.left + parseFloat(style.getPropertyValue('--mark-x')), box.top + parseFloat(style.getPropertyValue('--mark-y'))];
    };
    return { earth: point('earth'), mars: point('mars'), w: innerWidth, h: innerHeight };
  });
  const x = Math.abs(marks.earth[0] - marks.mars[0]), y = Math.abs(marks.earth[1] - marks.mars[1]);
  assert.ok(marks.w < marks.h ? x < 3 && y > 100 : y < 3 && x > 100, JSON.stringify(marks));
  for (const [x, y] of [marks.earth, marks.mars]) assert.ok(x > 40 && x < marks.w - 40 && y > 65 && y < marks.h - 45);
}

async function opening(settings, type) {
  const page = await open(settings);
  try {
    await page.getByPlaceholder('Callsign').waitFor(opts);
    const frames = [await shot(page)];
    await page.getByRole('button', { name: 'Spectate' }).click(opts);
    for (const t of [.35, .38, .38, .35, .40, .40, .37, .45, .48, .55, .50]) {
      await step(page, t);
      frames.push(await shot(page));
    }
    await checkFit(page);
    await strip('opening-' + type, frames, 6);
    await save(page, 'framing-' + type);
    if (type === 'portrait') {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForFunction(() => window.__adf.scene.camera.aspect > 1, null, opts);
      await step(page, 1.35);
      await checkFit(page);
      await save(page, 'framing-landscape');
    }
  } finally { await page.close(); }
}

const phase = (page, name) => page.waitForFunction((value) => window.__adf.flight.phase === value, name, opts);

async function record(page, name) {
  const frames = [], labels = [], stats = [];
  for (let i = 0; i <= 60; i++) {
    if (i) await step(page, .15);
    const frame = await shot(page);
    const { sd, grad } = await flatness(frame);
    const { phase, ready } = await page.evaluate(() => ({
      phase: window.__adf.flight.phase, ready: window.__adf.ready,
    }));
    const seconds = (i * .15).toFixed(2);
    frames.push(frame);
    labels.push(`${seconds}s  SD ${sd.toFixed(2)}`);
    stats.push({ seconds, phase, sd, grad });
    if (!phase && ready) break;
  }
  await strip(name, frames, 8, labels);
  await writeFile(join(out, name + '.json'), JSON.stringify(stats, null, 2));
  let run = 0, longest = 0;
  for (const { sd } of stats) {
    run = sd < 5 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  console.log(name, { flat: stats.filter(({ sd }) => sd < 1).length, longestBelowFive: longest, min: Math.min(...stats.map(({ sd }) => sd)) });
  assert.deepEqual(page.errors, []);
}

async function descent(site) {
  const body = site === 'starbase' ? 'earth' : 'mars';
  const query = body === 'mars' ? '?look=ac' : '';
  const page = await open(mobile, '#/space/' + body + query);
  try {
    const point = page.locator(`[data-target="${site}"]`);
    for (let i = 0; i < 40 && !(await point.isVisible()); i++) await step(page, .5);
    await point.click(opts);
    await phase(page, 'dive');
    await page.waitForFunction(() => window.__adf.flight.prepared, null, opts);
    await record(page, 'descent-' + site);
    assert.equal(await page.evaluate(() => window.__adf.route.hash), (body === 'mars' ? '#/mars/' : '#/') + site + query);
    if (query) assert.ok(await page.evaluate(() => window.__adf.scene.light?.look));
    await step(page, 3);
    await ascent(page, site);
    assert.equal(await page.evaluate(() => window.__adf.route.hash), '#/space/' + body + query);
  } finally { await page.close(); }
}

async function ascent(page, site) {
  await page.getByRole('button', { name: 'Back' }).click(opts);
  await page.waitForFunction(() => !window.__adf.ready, null, opts);
  await record(page, 'ascent-' + site);
  await page.waitForFunction(() => window.__adf.ready, null, opts);
}

async function stall() {
  const page = await open(mobile, '#/space/mars?look=ac', (page) => page.route('**/mars/jezero.bin', () => {}));
  try {
    await page.locator('[data-target="jezero"]').click(opts);
    await phase(page, 'dive');
    await step(page, 7.5);
    assert.equal(await page.locator('#veil').getAttribute('class'), 'progress');
    assert.equal(await page.locator('.hud .br').evaluate((el) => getComputedStyle(el).visibility), 'hidden');
    await save(page, 'stall-wait');
    await step(page, 11.5);
    assert.ok(await page.locator('#veil').evaluate((el) => el.classList.contains('on')));
    await save(page, 'stall-fallback');
    await page.getByRole('button', { name: 'Back' }).click(opts);
    assert.ok(await until(page, null));
    assert.equal(await page.evaluate(() => window.__adf.route.hash), '#/space/mars?look=ac');
  } finally { await page.close(); }
}

async function routes() {
  const login = await open(mobile);
  try {
    await login.getByPlaceholder('Callsign').fill('Flight' + Date.now().toString(36));
    await login.getByPlaceholder('Password 10+').fill('isolated flight review');
    await login.getByRole('button', { name: 'Create' }).click(opts);
    await login.waitForFunction(() => !window.__adf.session.spectator, null, opts);
    await step(login, 4.5);
    await checkFit(login);
    await login.goto(url);
    await login.waitForFunction(() => window.__adf?.ready, null, opts);
    await login.evaluate(() => window.__adf.flight.pause());
    assert.equal(await login.getByPlaceholder('Callsign').count(), 0);
    await step(login, 1.45);
    await checkFit(login);
  } finally { await login.close(); }

  let unhold;
  const held = new Promise((resolve) => { unhold = resolve; });
  const slow = await open(mobile, '#/space/mars?look=ac', (page) =>
    page.route('**/mars/jezero.bin', async (route) => { await held; await route.continue().catch(() => {}); }),
  );
  try {
    await slow.locator('[data-target="jezero"]').click(opts);
    await phase(slow, 'dive');
    await step(slow, 3.1);
    const before = await slow.evaluate(() => window.__adf.scene.camera.quaternion.toArray());
    await step(slow, 1.2);
    const waiting = await slow.evaluate(() => ({
      phase: window.__adf.flight.phase,
      prepared: window.__adf.flight.prepared,
      linger: window.__adf.flight.linger,
      view: window.__adf.scene.camera.quaternion.toArray(),
      veil: document.querySelector('#veil').classList.contains('on'),
    }));
    assert.equal(waiting.phase, 'dive');
    assert.equal(waiting.prepared, false);
    assert.equal(waiting.veil, false);
    assert.ok(waiting.linger > 1);
    assert.ok(waiting.view.some((value, i) => Math.abs(value - before[i]) > .005));
    unhold();
    await slow.waitForFunction(() => window.__adf.flight.prepared, null, opts);
    await step(slow, 3.6);
    await slow.waitForFunction(() => window.__adf.ready, null, opts);
    assert.equal(await slow.evaluate(() => window.__adf.route.hash), '#/mars/jezero?look=ac');
    console.log('callsign, returning player, slow terrain and query passed');
  } finally { unhold(); await slow.close(); }
}


try {
  if (wanted('portrait')) await opening(mobile, 'portrait');
  if (wanted('desktop')) await opening(desktop, 'desktop');
  if (wanted('jezero')) await descent('jezero');
  if (wanted('korolev')) await descent('korolev');
  if (wanted('starbase')) await descent('starbase');
  if (tasks.has('ascent')) {
    const page = await open(mobile, '#/mars/jezero?look=ac');
    try {
      assert.equal(await page.evaluate(() => window.__adf.flight.phase), null);
      assert.ok(await page.evaluate(() => window.__adf.scene.light?.look));
      await ascent(page, 'jezero');
    } finally { await page.close(); }
  }
  if (wanted('stall')) await stall();
  if (tasks.has('routes')) await routes();
} finally {
  await browser.close();
}
