// Shared helpers for the space hand-over review. Read-only against the game.
import { chromium } from 'playwright';
import sharp from 'sharp';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export const URL0 = process.env.ADF_URL ?? 'http://127.0.0.1:4416/';
export const OUT = '/tmp/adf-r2/review-space';
export const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
export const small = { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
export const desktop = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 };
export const T = { timeout: 180000 };
await mkdir(OUT, { recursive: true });

export async function launch() {
  return chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
}

export async function open(browser, settings, hash = '', { pause = true, before } = {}) {
  const ctx = await browser.newContext(settings);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => { if (!String(e.stack).includes('/@vite/client')) page.errors.push('pageerror: ' + e.message); });
  page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) page.errors.push('console: ' + m.text()); });
  // Count renderer.render calls per draw and every RT allocation.
  await page.addInitScript(() => {
    window.__rv = { renders: 0, rt: 0 };
  });
  if (before) await before(page);
  await page.goto(URL0 + hash, { waitUntil: 'load', ...T });
  await page.waitForFunction(() => window.__adf?.ready, null, T);
  await page.evaluate((p) => {
    const r = window.__adf.renderer;
    const orig = r.render.bind(r);
    r.render = (...a) => { window.__rv.renders++; return orig(...a); };
    if (p) window.__adf.flight.pause();
    for (const el of document.querySelectorAll('#veil, .hud')) el.style.transition = 'none';
  }, pause);
  page.cdp = await ctx.newCDPSession(page);
  return page;
}

export const step = (page, s) => page.evaluate((v) => window.__adf.flight.step(v), s);
export const phase = (page) => page.evaluate(() => window.__adf.flight.phase);

// Step until the crossing reaches `name` (or until done when name is null).
export async function until(page, name, { dt = .2, max = 400, realWait = 40 } = {}) {
  for (let i = 0; i < max; i++) {
    const s = await page.evaluate(() => ({ p: window.__adf.flight.phase, prepared: window.__adf.flight.prepared, ready: window.__adf.ready }));
    if (name === null ? (s.p === null && s.ready) : s.p === name) return true;
    await step(page, dt);
    if (realWait) await page.waitForTimeout(realWait);
  }
  return false;
}

export async function listeners(page) {
  const out = {};
  for (const [name, expr] of [['window', 'window'], ['document', 'document'], ['canvas', 'document.getElementById("gl")'], ['ui', 'document.getElementById("ui")']]) {
    const { result } = await page.cdp.send('Runtime.evaluate', { expression: expr });
    const { listeners: ls } = await page.cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId, depth: name === 'ui' ? -1 : 0 });
    out[name] = ls.length;
    if (name === 'window') out.windowTypes = ls.map((l) => l.type).sort().join(',');
  }
  return out;
}

export async function snapshot(page) {
  return page.evaluate(() => {
    const a = window.__adf, r = a.renderer;
    const before = window.__rv.renders;
    a.flight.step(0.05);
    const per = window.__rv.renders - before;
    const sc = a.scene;
    const kind = sc?.prepareTransfer ? 'space' : sc?.orbitSite ? (sc.orbit ? 'mars' : 'starbase') : sc ? 'other' : 'none';
    return {
      hash: location.hash, route: a.route?.hash, ready: a.ready, phase: a.flight.phase, kind,
      crumb: document.querySelector('.hud .crumb b')?.textContent ?? '',
      back: !!document.querySelector('.hud .back'),
      hudVis: document.querySelector('.hud').style.visibility || 'visible',
      hudOpacity: document.querySelector('.hud').style.opacity,
      canvasPE: document.getElementById('gl').style.pointerEvents || 'auto',
      veil: document.getElementById('veil').classList.contains('on'),
      layers: [...document.querySelectorAll('#ui > .layer > .layer')].map((l) => l.hidden ? 0 : 1).join(''),
      mem: { ...r.info.memory }, programs: r.info.programs?.length,
      rendersPerDraw: per, calls: r.info.render.calls,
    };
  });
}

export async function shot(page) { return page.screenshot({ animations: 'disabled', scale: 'css', ...T }); }

export async function strip(name, frames, columns, label = []) {
  const info = await sharp(frames[0]).metadata();
  const width = info.width > info.height ? 310 : 170;
  const height = Math.round(info.height / info.width * width);
  const gap = 4;
  const input = await Promise.all(frames.map(async (frame, i) => ({
    input: await sharp(frame).resize(width, height).png().toBuffer(),
    left: i % columns * (width + gap), top: Math.floor(i / columns) * (height + gap),
  })));
  const file = join(OUT, name + '.png');
  await sharp({ create: { width: columns * (width + gap) - gap, height: Math.ceil(frames.length / columns) * (height + gap) - gap, channels: 3, background: '#080b12' } })
    .composite(input).png().toFile(file);
  return file;
}

// How featureless is a frame: std-dev of luminance on a 64px-wide thumbnail, centre 80%.
export async function flatness(buf) {
  const img = sharp(buf);
  const m = await img.metadata();
  const { data, info } = await img.extract({ left: Math.round(m.width * .1), top: Math.round(m.height * .1), width: Math.round(m.width * .8), height: Math.round(m.height * .8) })
    .resize(64).greyscale().raw().toBuffer({ resolveWithObject: true });
  let s = 0, s2 = 0; for (const v of data) { s += v; s2 += v * v; }
  const n = data.length, mean = s / n;
  // Edge energy too: mean abs horizontal+vertical gradient.
  let g = 0; const w = info.width;
  for (let y = 0; y < info.height - 1; y++) for (let x = 0; x < w - 1; x++) { const i = y * w + x; g += Math.abs(data[i] - data[i + 1]) + Math.abs(data[i] - data[i + w]); }
  return { mean: +mean.toFixed(1), sd: +Math.sqrt(s2 / n - mean * mean).toFixed(2), grad: +(g / ((w - 1) * (info.height - 1))).toFixed(2) };
}

export async function meanColor(buf, box) {
  const img = sharp(buf);
  const m = await img.metadata();
  const b = box ?? { left: Math.round(m.width * .3), top: Math.round(m.height * .4), width: Math.round(m.width * .4), height: Math.round(m.height * .3) };
  const { channels } = await img.extract(b).stats();
  return channels.slice(0, 3).map((c) => Math.round(c.mean));
}
