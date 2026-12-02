import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';

const base = process.env.ADF_URL ?? 'http://127.0.0.1:4413';
const review = '/tmp/adf-r2/review-client';
const out = process.env.ADF_SHOTS ?? '/tmp/adf-r2/fix-shell';
const jobs = process.argv.slice(2);
const wanted = (job) => !jobs.length || jobs.includes(job);
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ready = (page) => page.waitForFunction(() => window.__adf?.ready, null, { timeout: 150000 });
const files = {
  'jezero-down': 'plain', 'jezero-up': 'ascplain', 'korolev-down': 'korplain', 'korolev-up': 'korascplain',
  'starbase-down': 'sbplain', 'starbase-up': 'sbascplain',
};
const jobsBySite = {
  jezero: { globe: '#/space/mars?at=19.3', ground: '#/mars/jezero?at=19.3', date: '2026-11-26T09:15:00Z' },
  korolev: { globe: '#/space/mars?at=1.2', ground: '#/mars/korolev?at=1.2', date: '2026-11-26T09:16:00Z' },
  starbase: { globe: '#/space/earth', ground: '#/starbase', date: '2026-11-26T06:00:00Z' },
};

async function open(hash, { date, full = false, before, url = base } = {}) {
  const page = await browser.newPage({
    viewport: full ? { width: 390, height: 844 } : { width: 195, height: 422 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 1,
  });
  page.errors = [];
  page.on('pageerror', (error) => { if (!error.stack?.includes('/@vite/client')) page.errors.push(error.message); });
  page.on('console', (message) => { if (message.type() === 'error' && message.text().includes('THREE.')) page.errors.push(message.text()); });
  if (date) await page.clock.setFixedTime(new Date(date));
  if (before) await before(page);
  await page.goto(url + '/' + hash, { waitUntil: 'load', timeout: 60000 });
  await ready(page);
  await page.evaluate(() => {
    window.__adf.flight?.pause();
    for (const el of document.querySelectorAll('#veil, .hud')) el.style.transition = 'none';
  });
  return page;
}
async function step(page, t) { await page.evaluate((t) => window.__adf.flight.step(t), t); }
async function nav(page, hash) {
  await page.evaluate((hash) => window.__adf.nav(hash), hash);
  await ready(page);
}
async function shot(page, name) { await page.screenshot({ path: join(out, name + '.png'), scale: 'css', timeout: 60000 }); }
async function sheet(name, frames) {
  const chosen = new Set(frames.map((_, i) => i).filter((i) => frames[i].sd < 15));
  for (let i = 0; i < frames.length; i += Math.max(1, Math.ceil(frames.length / 25))) chosen.add(i);
  chosen.add(frames.length - 1);
  const columns = 10, width = 72, height = 156, row = height + 15;
  const input = [...chosen].sort((a, b) => a - b).flatMap((i, k) => {
    const { img, sd, phase } = frames[i];
    const left = (k % columns) * width, top = Math.floor(k / columns) * row;
    const color = sd < 15 ? '#ae2635' : '#28323e';
    return [
      { input: Buffer.from(img.split(',')[1], 'base64'), left, top },
      { input: Buffer.from(`<svg width="${width}" height="15"><rect width="100%" height="100%" fill="${color}"/><text x="2" y="11" font-family="monospace" font-size="9" fill="white">${i} ${phase?.[0] ?? ''} ${sd.toFixed(1)}</text></svg>`), left, top: top + height },
    ];
  });
  await sharp({ create: { width: columns * width, height: Math.ceil(chosen.size / columns) * row, channels: 3, background: '#10141a' } })
    .composite(input).png().toFile(join(out, name + '.png'));
}
async function flight(site) {
  const { globe, ground, date } = jobsBySite[site];
  const page = await open(globe, { date });
  try {
    const phases = { down: 'dive', up: 'rise' };
    for (const [dir, name] of Object.entries(phases)) {
      const file = site + '-' + dir;
      if (dir === 'down') await page.evaluate((id) => document.querySelector(`[data-target="${id}"]`).click(), site);
      else await page.evaluate(() => document.querySelector('.hud .back').click());
      await page.waitForFunction((phase) => {
        const f = window.__adf.flight;
        return f.phase === phase && f.prepared;
      }, name, { timeout: 150000 });
      const frames = [];
      while (frames.length < 120) {
        const next = await page.evaluate(() => {
          window.__measure ??= (() => {
            const canvas = document.createElement('canvas');
            const gl = document.getElementById('gl');
            canvas.width = 72;
            canvas.height = Math.round(canvas.width * gl.height / gl.width);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            return () => {
              ctx.drawImage(gl, 0, 0, canvas.width, canvas.height);
              const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
              let sum = 0, sumSquares = 0;
              for (let i = 0; i < data.length; i += 4) {
                const y = data[i] * .2126 + data[i + 1] * .7152 + data[i + 2] * .0722;
                sum += y; sumSquares += y * y;
              }
              const n = data.length / 4, mean = sum / n;
              const sd = Math.sqrt(Math.max(0, sumSquares / n - mean * mean));
              return { mean: +mean.toFixed(1), sd: +sd.toFixed(1), img: canvas.toDataURL('image/jpeg', .7) };
            };
          })();
          const batch = [];
          for (let i = 0; i < 5; i++) {
            const f = window.__adf.flight;
            f.step(1 / 15);
            batch.push({ ...window.__measure(), phase: f.phase });
            if (f.phase === 'done' || !f.phase) break;
          }
          return batch;
        });
        frames.push(...next);
        if (!next.at(-1).phase || next.at(-1).phase === 'done') break;
      }
      await ready(page);
      assert.equal(await page.evaluate(() => location.hash), dir === 'down' ? ground : globe);
      const before = JSON.parse(await readFile(join(review, 'out', `stall_${files[file]}_strip.json`))).filter((f) => f.img);
      await copyFile(join(review, 'out', `stall_${files[file]}_strip.png`), join(out, file + '-before.png'));
      await sheet(file + '-after', frames);
      const counts = (data) => ({ total: data.length, under15: data.filter((f) => f.sd < 15).length });
      const row = { site, direction: dir, before: counts(before), after: counts(frames), errors: page.errors };
      console.log(JSON.stringify(row));
      await writeFile(join(out, file + '.json'), JSON.stringify({ ...row, frames: frames.map(({ img, ...rest }) => rest) }, null, 2));
      if (dir === 'down') await shot(page, `${site}-arrival`);
    }
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
}

async function starbase() {
  const page = await open('#/starbase', { full: true });
  try {
    const times = { day: '18:00', dusk: '23:40', dawn: '12:45', night: '06:00' };
    await page.evaluate(() => window.__adf.scene.debug.setShips(7));
    for (const [phase, time] of Object.entries(times)) {
      await page.evaluate((date) => window.__adf.scene.debug.setDate(date), `2026-11-26T${time}:00Z`);
      await step(page, .1);
      await shot(page, 'starbase-' + phase);
    }
    await page.evaluate(() => window.__adf.scene.debug.setDate('2026-11-26T18:00:00Z'));
    for (const ships of [434, 1000, 2000]) {
      await page.evaluate((n) => {
        const s = window.__adf.scene;
        s.debug.setShips(n);
        s.debug.view(-.95, .62, 2700);
      }, ships);
      await step(page, .1);
      await shot(page, 'fleet-' + ships);
      const info = await page.evaluate(() => {
        const { scene, renderer } = window.__adf;
        const { count } = scene.scene.getObjectByName('fleet ships');
        return { count, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles };
      });
      assert.equal(info.count, ships);
      console.log('fleet', ships, info);
    }
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
}

async function waiting() {
  let unblock;
  const hold = new Promise((resolve) => { unblock = resolve; });
  const page = await open(jobsBySite.jezero.globe, { ...jobsBySite.jezero, full: true, before: (page) =>
    page.route('**/mars/jezero.bin', async (route) => { await hold; await route.continue().catch(() => {}); }),
  });
  try {
    await page.evaluate(() => document.querySelector('[data-target="jezero"]').click());
    await step(page, 7.5);
    const check = () => page.evaluate(() => ({
      phase: window.__adf.flight.phase, linger: window.__adf.flight.linger,
      veil: document.getElementById('veil').className, actions: getComputedStyle(document.querySelector('.hud .br')).visibility,
      camera: window.__adf.scene.camera.quaternion.toArray(),
    }));
    const a = await check();
    await step(page, 1.4);
    const b = await check();
    assert.ok(a.phase === 'dive' && b.linger > a.linger);
    assert.equal(b.veil, 'progress');
    assert.equal(b.actions, 'hidden');
    assert.notDeepEqual(a.camera, b.camera);
    await shot(page, 'graceful-wait');
    await step(page, 11);
    assert.match((await check()).veil, /on/);
    await page.evaluate(() => document.querySelector('.hud .back').click());
    await ready(page);
    assert.equal(await page.evaluate(() => location.hash), jobsBySite.jezero.globe);
    unblock();
    await page.evaluate(() => document.querySelector('[data-target="jezero"]').click());
    await page.waitForFunction(() => window.__adf.flight.prepared, null, { timeout: 150000 });
    await step(page, 7);
    await ready(page);
    assert.equal(await page.evaluate(() => location.hash), jobsBySite.jezero.ground);
    await writeFile(join(out, 'wait.json'), JSON.stringify({ a, b, retry: true }, null, 2));
  } finally { unblock(); await page.close(); }
}

async function historyTrace() {
  const page = await open('#/space');
  const logs = [];
  try {
    const trace = async (what) => {
      const state = await page.evaluate(() => ({
        hash: location.hash, route: window.__adf.route.hash, length: history.length,
        index: window.navigation.currentEntry.index, hud: document.querySelector('.hud .tl').innerText,
      }));
      assert.equal(state.hash, state.route);
      logs.push({ what, ...state });
      return state;
    };
    async function travel(what, trigger, expected) {
      await page.evaluate(trigger);
      await page.waitForFunction((hash) => location.hash === hash && window.__adf.route.hash === hash, expected);
      if (await page.evaluate(() => !!window.__adf.flight.phase)) {
        await page.waitForFunction(() => window.__adf.flight.prepared, null, { timeout: 150000 });
        await step(page, 8);
      }
      await ready(page);
      const result = await trace(what);
      assert.equal(result.hash, expected);
      return result;
    }
    const api = await (await fetch(base + '/api/designs?published=1&limit=100')).json();
    const design = api.designs.find(({ name }) => name === 'Badger') ?? api.designs.find(({ kind }) => kind === 'vehicle');
    const factory = '#/factory/' + design.id, test = '#/mars/jezero?test=' + design.id;
    const go = async (hash) => travel('open ' + hash, () => window.__adf.nav(window.__historyTarget), hash);
    async function openRoute(hash) {
      await page.evaluate((hash) => { window.__historyTarget = hash; }, hash);
      return go(hash);
    }
    const hudBack = () => document.querySelector('.hud .back').click();
    const phoneBack = () => history.back();
    const phoneForward = () => history.forward();
    await trace('start');
    for (const hash of ['#/space/earth', '#/starbase', factory, test]) await openRoute(hash);
    const length = logs.at(-1).length;
    for (const hash of [factory, '#/starbase', '#/space/earth', '#/space']) {
      assert.equal((await travel('HUD Back', hudBack, hash)).length, length);
    }
    for (const hash of ['#/space/earth', '#/starbase', factory, test]) await travel('phone Forward', phoneForward, hash);
    for (const hash of [factory, '#/starbase', '#/space/earth', '#/space']) {
      assert.equal((await travel('phone Back', phoneBack, hash)).length, length);
    }

    const roundTrip = ['#/space/earth', '#/starbase', factory, test, factory, '#/space', '#/space/mars', '#/mars/jezero', '#/space/mars', '#/mars/korolev'];
    for (const hash of roundTrip) await openRoute(hash);
    for (const hash of ['#/space', ...roundTrip.slice(0, -1)].reverse()) await travel('phone Back', phoneBack, hash);
    for (const hash of roundTrip) await travel('phone Forward', phoneForward, hash);
    assert.deepEqual(page.errors, []);
    await writeFile(join(out, 'history.json'), JSON.stringify(logs, null, 2));

    const deep = await open(test, { full: true });
    try {
      const original = await deep.evaluate(() => history.length);
      await deep.evaluate(hudBack);
      await deep.waitForFunction((hash) => location.hash === hash && window.__adf.ready, factory, { timeout: 150000 });
      assert.equal(await deep.evaluate(() => history.length), original);
      await deep.reload();
      await ready(deep);
      assert.equal(await deep.evaluate(() => window.__adf.scene.test.state().design), design.id);
      await deep.evaluate(() => window.__adf.scene.test.focus('ship'));
      await step(deep, 3);
      await shot(deep, 'factory-ship');
      const responses = [];
      deep.on('response', (res) => { if (res.status() === 404) responses.push(res.url()); });
      await nav(deep, '#/factory/invalid-design-for-review');
      assert.equal(await deep.evaluate(() => location.hash), await deep.evaluate(() => '#/factory/' + window.__adf.scene.test.state().design));
      assert.ok(!responses.some((url) => url.includes('/content/season0/index.json')));
      const after = await deep.evaluate(() => ({ hash: location.hash, route: window.__adf.route.hash, length: history.length }));
      await writeFile(join(out, 'history-deep.json'), JSON.stringify({ test, factory, original, invalid: after, responses }, null, 2));
    } finally { await deep.close(); }
  } finally { await page.close(); }
}

async function memory() {
  const values = {};
  for (const [key, url] of [['before', 'http://127.0.0.1:4311'], ['after', base]]) {
    const page = await open('#/starbase', {
      url, full: true, date: '2026-11-26T18:00:00Z',
      before: (page) => page.addInitScript({ path: join(review, 'glmem.js') }),
    });
    try {
      const records = values[key] = [];
      for (const hash of ['#/starbase', '#/factory', '#/space', '#/mars/jezero', '#/starbase', '#/factory']) {
        if (hash !== await page.evaluate(() => location.hash)) await nav(page, hash);
        if (key === 'after') await step(page, .1);
        const row = await page.evaluate(() => ({
          route: location.hash, memory: window.__glmemSummary(), layers: document.querySelectorAll('#ui > .layer > .layer').length,
        }));
        records.push(row);
        console.log(key, row.route, row.memory.texMB, row.memory.count, row.layers);
      }
    } finally { await page.close(); }
  }
  await writeFile(join(out, 'gpu-memory.json'), JSON.stringify(values, null, 2));
}

async function regressions() {
  const outputs = [];
  const date = jobsBySite.starbase.date;
  const page = await open('#/space', { date, full: true });
  try {
    const trace = async (action) => outputs.push({
      action, ...await page.evaluate(() => ({
        hash: location.hash, phase: window.__adf.flight.phase,
        ready: window.__adf.ready, aspect: window.__adf.scene.camera.aspect,
      })),
    });
    const phase = (phase) => page.waitForFunction((value) => window.__adf.flight.phase === value, phase);
    const tap = (site) => page.evaluate((id) => document.querySelector(`[data-target="${id}"]`).click(), site);
    const prepared = () => page.waitForFunction(() => window.__adf.flight.prepared, null, { timeout: 150000 });
    await nav(page, '#/space/earth');
    await step(page, 2);
    const listenerCounts = async () => {
      const cdp = await page.context().newCDPSession(page);
      try {
        const counts = [];
        for (const expression of ['window', 'document', 'document.getElementById("gl")']) {
          const { result } = await cdp.send('Runtime.evaluate', { expression });
          counts.push((await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })).listeners.length);
        }
        return counts;
      } finally { await cdp.detach(); }
    };
    const before = await listenerCounts();
    for (const t of [.12, 1.45, 3.65]) {
      await tap('starbase');
      await phase('dive');
      if (t > 2.85) await prepared();
      await step(page, t);
      await trace('phone back during descent ' + t);
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => location.hash === '#/space/earth');
      await step(page, 5);
      await ready(page);
      assert.equal(await page.evaluate(() => location.hash), '#/space/earth');
    }
    assert.deepEqual(await listenerCounts(), before);
    await tap('starbase');
    await prepared();
    await step(page, 1.35);
    await page.setViewportSize({ width: 844, height: 390 });
    await trace('rotate during descent');
    await step(page, 6);
    await ready(page);
    const orbitLanding = await page.evaluate(() => window.__adf.scene.camera.position.toArray());
    await page.reload();
    await ready(page);
    await page.evaluate(() => window.__adf.flight.pause());
    await step(page, .1);
    assert.deepEqual(await page.evaluate(() => window.__adf.scene.camera.position.toArray()), orbitLanding);
    await trace('deep link and orbit landing match');
    await page.evaluate(() => document.querySelector('.hud .back').click());
    await prepared();
    await step(page, 1.5);
    await trace('phone back during ascent');
    await page.evaluate(() => history.back());
    await page.waitForFunction(() => location.hash === '#/space');
    await ready(page);
    await trace('ascent canceled');
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }

  const failed = await open('#/space/mars', { before: (page) =>
    page.route('**/mars/jezero.json', (route) => route.fulfill({ status: 500, body: '' })),
  });
  try {
    await failed.evaluate(() => document.querySelector('[data-target="jezero"]').click());
    await failed.waitForFunction(() => window.__adf.flight.prepared, null, { timeout: 150000 });
    await step(failed, 7);
    await ready(failed);
    const problems = await failed.evaluate(() => window.__adf.scene.terrain.meta.problems);
    assert.ok(problems.includes('jezero.json: HTTP 500'));
    outputs.push({ action: 'failed terrain falls back to the site plain', problems });
  } finally { await failed.close(); }
  const chunk = await open('#/space/mars', { before: (page) =>
    page.route('**/scenes/mars/index.js*', (route) => route.abort()),
  });
  try {
    await chunk.evaluate(() => document.querySelector('[data-target="jezero"]').click());
    await chunk.waitForFunction(() => window.__adf.ready && location.hash === '#/space/mars');
    outputs.push({ action: 'failed scene module returns to orbit', hash: await chunk.evaluate(() => location.hash) });
  } finally { await chunk.close(); }
  await writeFile(join(out, 'regressions.json'), JSON.stringify(outputs, null, 2));
}

async function account() {
  const name = ('Shell' + Date.now().toString(36)).slice(0, 20);
  const password = 'isolated shell review';
  const account = await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }),
  });
  assert.equal(account.status, 201);
  const log = [];
  for (const hash of ['#/space/mars', '#/starbase', '#/factory/7480f9208eee', '#/mars/jezero', '#/mars/jezero?test=f4d46fc38c9c']) {
    const page = await open(hash, { full: true });
    try {
      const accountButton = page.locator('.hud .tr button');
      const signIn = async () => {
        await accountButton.click();
        await page.locator('.login input[name=username]').fill(name);
        await page.locator('.login input[type=password]').fill(password);
        await page.locator('.login button.primary').click();
        await page.waitForFunction(() => !window.__adf.session.spectator);
        await page.waitForFunction(() => !document.getElementById('ui').classList.contains('login-open'));
      };
      await signIn();
      const token = await page.evaluate(() => window.__adf.session.token);
      const revoke = await fetch(base + '/api/auth/signout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
      assert.equal(revoke.status, 204);
      await page.evaluate(() => window.__adf.session.refresh());
      await page.waitForFunction(() => window.__adf.session.spectator);
      await signIn();
      await accountButton.click();
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.waitForFunction(() => window.__adf.session.spectator);
      assert.equal(await page.evaluate(() => location.hash), hash);
      assert.deepEqual(page.errors, []);
      log.push({ hash, signIn: true, revoked: true, signOut: true });
      console.log('account', hash, 'passed');
    } finally { await page.close(); }
  }
  await writeFile(join(out, 'account.json'), JSON.stringify(log, null, 2));
}

async function rotation() {
  const data = [];
  for (const hash of ['#/space', '#/space/earth', '#/space/mars', '#/starbase', '#/factory', '#/factory/bay',
    '#/factory/7480f9208eee', '#/mars/jezero', '#/mars/korolev', '#/mars/jezero?test=f4d46fc38c9c']) {
    const page = await open(hash, { full: true });
    try {
      const probe = () => page.evaluate(() => ({
        hash: location.hash, route: window.__adf.route.hash, aspect: window.__adf.scene.camera.aspect,
      }));
      const portrait = await probe();
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForFunction(() => window.__adf.scene.camera.aspect > 1);
      await step(page, .2);
      const wide = await probe();
      await page.reload();
      await ready(page);
      const reload = await probe();
      assert.deepEqual(wide, reload);
      assert.ok(portrait.aspect < 1 && wide.aspect > 1);
      assert.equal(portrait.hash, wide.hash);
      assert.equal(wide.route, wide.hash);
      assert.deepEqual(page.errors, []);
      data.push({ requested: hash, portrait, wide, reload });
      console.log('reload and rotation', hash, 'passed');
    } finally { await page.close(); }
  }
  await writeFile(join(out, 'rotation.json'), JSON.stringify(data, null, 2));
}

async function prewarmCosts() {
  const page = await open('#/space', { full: true, before: (page) => page.addInitScript(() => {
    const yieldNative = scheduler.yield.bind(scheduler);
    let started = 0;
    window.__prewarmSlices = [];
    scheduler.yield = async (...args) => {
      const stack = new Error().stack;
      const prep = stack.includes('/starbase/index.js');
      if (prep && started) window.__prewarmSlices.push({ ms: performance.now() - started, next: stack.split('\n')[3].trim() });
      await yieldNative(...args);
      if (prep) started = performance.now();
    };
  }) });
  try {
    await nav(page, '#/space/earth');
    await page.waitForFunction(() => window.__prewarmSlices.length >= 12);
    await page.waitForTimeout(250);
    const warm = await page.evaluate(() => ({
      slices: window.__prewarmSlices, hash: location.hash, visibleLayers: document.querySelectorAll('#ui > .layer > .layer:not([hidden])').length,
      actions: document.querySelector('.hud .br').innerText,
    }));
    assert.equal(warm.hash, '#/space/earth');
    assert.equal(warm.visibleLayers, 1);
    assert.match(warm.actions, /moons/i);
    const max = Math.max(...warm.slices.map(({ ms }) => ms));
    console.log('Starbase prewarm ran with the Earth view and HUD active', warm.slices.length, 'slices, longest', max.toFixed(1), 'ms');
    await writeFile(join(out, 'prewarm.json'), JSON.stringify({ ...warm, max }, null, 2));
  } finally { await page.close(); }
}

try {
  for (const site of Object.keys(jobsBySite)) if (wanted(site)) await flight(site);
  if (wanted('looks')) await starbase();
  if (wanted('wait')) await waiting();
  if (wanted('history')) await historyTrace();
  if (wanted('memory')) await memory();
  if (wanted('regressions')) await regressions();
  if (wanted('account')) await account();
  if (wanted('rotation')) await rotation();
  if (wanted('prewarm')) await prewarmCosts();
} finally { await browser.close(); }
