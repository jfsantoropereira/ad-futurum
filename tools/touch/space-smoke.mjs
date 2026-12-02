#!/usr/bin/env node
// Checks that the rest of the space scene still works around the planet-view
// controls: taps, the opening, a descent and the way back, moons, the Sun,
// the hand-over between system view and planet view, rotation of the phone,
// and mouse, wheel and keys on a desktop. Headless software GL, stepped at a
// fixed 30 frames a second through window.__adf.flight (dev server only).
//
//   node tools/touch/space-smoke.mjs [--base http://localhost:4450] [--shots dir]
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const base = opt('base', 'http://localhost:4450');
const shots = opt('shots', '/tmp/adf-r3/touch/space');
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};
const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const fix = (v, digits = 2) => (Number.isFinite(v) ? v.toFixed(digits) : String(v));

async function session(settings) {
  const context = await browser.newContext(settings);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const errors = [];
  page.on('pageerror', (e) => { if (!/WebSocket/i.test(e.message)) errors.push('pageerror: ' + e.message); });
  page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678|Failed to load resource/i.test(m.text())) errors.push('console: ' + m.text()); });
  const api = {
    page, cdp, errors, context,
    step: (n = 1) => page.evaluate((count) => { for (let i = 0; i < count; i++) window.__adf.flight.step(1 / 30); }, n),
    state: () => page.evaluate(() => ({ ...window.__adf.scene.probe.state(), hash: location.hash, view: window.__adf.scene.camera.quaternion.toArray() })),
    ground: (p) => page.evaluate(({ x, y }) => window.__adf.scene.probe.ground(x, y), p),
    pixel: (v) => page.evaluate((local) => window.__adf.scene.probe.pixel(local), v),
    // Chrome hands input to the page at the start of its next frame: wait
    // for two real frames so it has arrived before the scene is stepped.
    frames: () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))),
    async touch(type, points) {
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id, radiusX: 8, radiusY: 8, force: 1 })) });
      await api.frames();
    },
    async wheel(dy, x, y) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy });
      await api.frames();
    },
    async open(hash, pause = true) {
      await page.goto('about:blank');
      await page.goto(base + '/' + hash, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 120000 });
      if (pause) await page.evaluate(() => window.__adf.flight.pause(true));
      await api.step(4);
    },
    // Step until the scene is idle (no flight, no crossing) on the wanted route.
    async idle(want, limit = 600) {
      for (let i = 0; i < limit; i++) {
        const s = await page.evaluate(() => ({
          ready: window.__adf.ready, phase: window.__adf.flight.phase, hash: location.hash,
          busy: window.__adf.scene?.probe ? window.__adf.scene.probe.state().busy : false,
        }));
        if (s.ready && s.phase === null && !s.busy && (!want || s.hash.startsWith(want))) return true;
        await page.evaluate(() => window.__adf.flight.step(.2));
        await page.waitForTimeout(30);
      }
      return false;
    },
    async slip(local, finger) {
      if (!local) return Infinity;
      const at = await api.pixel(local);
      return at.front ? gap(at, finger) : Infinity;
    },
    async drag(a, b, frames = 20) {
      const anchor = await api.ground(a);
      await api.touch('touchStart', [a]);
      await api.step(2);
      let worst = 0;
      for (let i = 1; i <= frames; i++) {
        const p = mix(a, b, i / frames);
        await api.touch('touchMove', [p]);
        await api.step(1);
        if (gap(a, p) > 5) worst = Math.max(worst, await api.slip(anchor, p));
      }
      await api.touch('touchEnd', []);
      await api.step(20);
      return worst;
    },
    async tagCentre(id) {
      const box = await page.locator(`[data-target="${id}"]`).boundingBox();
      return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    },
  };
  return api;
}
const turn = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3])));
const altitude = (s) => s.distance - s.radius;

try {
  // ---------------- phone ----------------
  const phone = await session({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const { page } = phone;

  // Opening: bare link, spectate, fly in to the fitted system view.
  await phone.open('', false);
  await page.getByText('Spectate', { exact: true }).click();
  await page.evaluate(() => window.__adf.flight.pause(true));
  // A finger down through the opening must not disturb it.
  await phone.touch('touchStart', [{ x: 120, y: 500 }]);
  await phone.touch('touchMove', [{ x: 180, y: 430 }]);
  await phone.step(10);
  await phone.touch('touchEnd', []);
  const opened = await phone.idle('#/space');
  let s = await phone.state();
  check('opening ends in the fitted system view', opened && s.fitted && s.route === null, `fitted ${s.fitted} distance ${fix(s.distance / 1.496e11)} AU`);
  await page.screenshot({ path: join(shots, 'smoke-opening.png') });

  // System view keeps its controls: fixed turn rate, eased; pinch gain 1.55.
  let before = await phone.state();
  await phone.touch('touchStart', [{ x: 100, y: 600 }]);
  for (let i = 1; i <= 10; i++) { await phone.touch('touchMove', [{ x: 100 + 10 * i, y: 600 }]); await phone.step(1); }
  await phone.touch('touchEnd', []);
  await phone.step(40);
  s = await phone.state();
  // The first event of a drag is spent on the 5 px tap margin, as before.
  const wantTurn = 90 * 3.2 / 390;
  check('system view: one-finger drag turns at the old fixed rate', Math.abs(turn(before.view, s.view) / wantTurn - 1) < .03, `${fix(turn(before.view, s.view), 4)} rad for 90 px, old law ${fix(wantTurn, 4)}`);
  before = s;
  const pair = (size) => [{ x: 195 - size / 2, y: 300 }, { x: 195 + size / 2, y: 300 }];
  await phone.touch('touchStart', [pair(100)[0]]);
  await phone.touch('touchStart', pair(100));
  await phone.step(1);
  for (let i = 1; i <= 10; i++) { await phone.touch('touchMove', pair(100 - 3 * i)); await phone.step(1); }
  await phone.touch('touchEnd', []);
  await phone.step(60);
  s = await phone.state();
  const systemGain = Math.log(s.distance / before.distance) / Math.log(100 / 70);
  check('system view: pinch keeps gain 1.55', Math.abs(systemGain - 1.55) < .03 && s.focus === null, `gain ${fix(systemGain)}`);

  // Taps on planet tags.
  await phone.open('#/space');
  let at = await phone.tagCentre('earth');
  await page.touchscreen.tap(at.x, at.y);
  check('tap on the Earth tag opens the Earth view', await phone.idle('#/space/earth') && (await phone.state()).route === 'earth');
  s = await phone.state();
  check('arrives at the usual distance', Math.abs(s.distance / s.radius - 2.7 / (390 / 844)) < .05, `${fix(s.distance / s.radius)} radii`);

  // A drag that starts on a site tag turns the globe and does not open the site.
  await phone.step(30);
  at = await phone.tagCentre('starbase');
  check('Starbase tag is shown', !!at, at ? `at ${fix(at.x, 0)},${fix(at.y, 0)}` : '');
  before = await phone.state();
  await phone.touch('touchStart', [at]);
  for (let i = 1; i <= 6; i++) { await phone.touch('touchMove', [{ x: at.x + 4 * i, y: at.y - 3 * i }]); await phone.step(1); }
  await phone.touch('touchEnd', []);
  await phone.step(20);
  s = await phone.state();
  check('30 px drag from a site tag turns the globe, opens nothing', s.hash === '#/space/earth' && turn(before.view, s.view) > .01, `turned ${fix(turn(before.view, s.view) * 180 / Math.PI)} deg`);

  // A tap with 3 px of jitter still counts as a tap: descent to Starbase.
  at = await phone.tagCentre('starbase');
  before = await phone.state();
  await phone.touch('touchStart', [at]);
  await phone.touch('touchMove', [{ x: at.x + 3, y: at.y + 2 }]);
  await phone.step(2);
  s = await phone.state();
  check('3 px of jitter does not move the view', turn(before.view, s.view) < 1e-9);
  await phone.touch('touchEnd', []);
  await page.waitForFunction(() => location.hash.startsWith('#/starbase'), null, { timeout: 15000 }).catch(() => {});
  const landed = await phone.idle('#/starbase');
  check('jittery tap on the site tag descends to Starbase', landed && await page.evaluate(() => window.__adf.route.name === 'starbase'), await page.evaluate(() => location.hash));
  await page.screenshot({ path: join(shots, 'smoke-starbase.png') });

  // And back up: the globe view must take over cleanly.
  await page.locator('.hud .back').click();
  const up = await phone.idle('#/space/earth');
  await phone.step(20);
  s = await phone.state();
  check('ascent returns to the Earth view', up && s.route === 'earth' && !s.busy, `${fix(s.distance / s.radius)} radii`);
  const reach = { a: { x: 150, y: 470 }, b: { x: 240, y: 380 } };
  let worst = await phone.drag(reach.a, reach.b);
  check('drag holds the ground after the ascent', worst < 1, `worst slip ${fix(worst)} px`);

  // Planet view to system view and back with two fingers about the middle of
  // the screen, where a zoom turns nothing: any swing here would be a jump.
  const logs = [];
  const sample = async () => { const v = await phone.state(); logs.push(v); return v; };
  const squeeze = async (from, to, y = 422, frames = 12) => {
    const two = (size) => [{ x: 195 - size / 2, y }, { x: 195 + size / 2, y }];
    await phone.touch('touchStart', [two(from)[0]]);
    await phone.touch('touchStart', two(from));
    await phone.step(1);
    await sample();
    for (let i = 1; i <= frames; i++) { await phone.touch('touchMove', two(from * (to / from) ** (i / frames))); await phone.step(1); await sample(); }
    await phone.touch('touchEnd', []);
    for (let i = 0; i < 6; i++) { await phone.step(1); await sample(); }
  };
  const largest = () => {
    let distance = 0, swing = 0;
    for (let i = 1; i < logs.length; i++) {
      distance = Math.max(distance, Math.abs(Math.log(logs[i].distance / logs[i - 1].distance)));
      swing = Math.max(swing, turn(logs[i].view, logs[i - 1].view));
    }
    logs.length = 0;
    return { distance, swing };
  };
  for (let i = 0; i < 9 && (await phone.state()).distance < 4e10; i++) await squeeze(240, 60);
  s = await phone.state();
  check('pinching out leaves the planet view for the system view', s.route === null && s.hash === '#/space', `${fix(s.distance / s.radius, 0)} radii`);
  for (let i = 0; i < 14 && (await phone.state()).route !== 'earth'; i++) await squeeze(60, 240);
  s = await phone.state();
  check('pinching in on Earth comes back to the planet view', s.route === 'earth' && s.hash === '#/space/earth', `${fix(s.distance / s.radius)} radii`);
  let step = largest();
  // 12 frames for a 4x pinch is .12 a frame at unit gain and .18 at 1.55.
  check('no jump in distance or direction across the hand-over', step.distance < .3 && step.swing < .003, `largest frame step: ${fix(step.distance, 3)} in log distance, ${fix(step.swing, 5)} rad`);

  // The same about a point well off the middle: the zoom may turn the globe
  // to keep that ground under the fingers, but gently, and never flip it.
  await phone.open('#/space/earth');
  await phone.step(20);
  await squeeze(240, 60, 300);
  await squeeze(60, 240, 300);
  await squeeze(60, 240, 300);
  await squeeze(240, 60, 300);
  step = largest();
  // Bringing ground from 120 px off the middle of the arrival view to the
  // middle is a turn of about 40 degrees; at this speed that is 3 to 5 a frame.
  check('pinch about a point off the middle turns the globe without a lurch', step.swing < .11, `largest frame swing ${fix(step.swing * 180 / Math.PI)} deg at a 4x pinch in 0.4 s`);

  // Fingers coming and going: one finger drags, a second joins and pinches,
  // the first lifts, the second drags on. No change of fingers may move the view.
  await phone.open('#/space/earth');
  await phone.step(20);
  const one = { x: 150, y: 470 }, two = { x: 250, y: 380 };
  const turns = [];
  const moveTo = async (points, note) => {
    const was = await phone.state();
    await phone.touch(note === 'down' ? 'touchStart' : note === 'up' ? 'touchEnd' : 'touchMove', points);
    await phone.step(1);
    turns.push({ note, swing: turn(was.view, (await phone.state()).view) });
  };
  await moveTo([one], 'down');
  for (let i = 1; i <= 6; i++) await moveTo([{ x: one.x + 5 * i, y: one.y - 4 * i }], 'drag');
  const first = { x: one.x + 30, y: one.y - 24 };
  await moveTo([first, two], 'down');
  for (let i = 1; i <= 6; i++) await moveTo([{ x: first.x - 3 * i, y: first.y + 3 * i }, { x: two.x + 3 * i, y: two.y - 3 * i }], 'pinch');
  const second = { x: two.x + 18, y: two.y - 18 };
  // CDP's touchEnd names the touch that lifts: the first finger (id 0).
  await phone.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: first.x - 18, y: first.y + 18, id: 0 }] });
  await phone.frames();
  before = await phone.state();
  await phone.step(1);
  turns.push({ note: 'up', swing: turn(before.view, (await phone.state()).view) });
  const lone = await phone.ground(second);
  let stray = 0;
  for (let i = 1; i <= 6; i++) {
    const p = { x: second.x - 6 * i, y: second.y + 5 * i };
    await phone.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: p.x, y: p.y, id: 1 }] });
    await phone.frames();
    await phone.step(1);
    stray = Math.max(stray, await phone.slip(lone, p));
  }
  await phone.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: second.x - 36, y: second.y + 30, id: 1 }] });
  await phone.frames();
  await phone.step(10);
  const changes = Math.max(...turns.filter(({ note }) => note !== 'drag' && note !== 'pinch').map(({ swing }) => swing));
  check('adding or lifting a finger does not move the view', changes < 1e-6, `largest swing on a change ${fix(changes, 7)} rad`);
  check('the finger left after a pinch holds the ground under it', stray < 1, `worst slip ${fix(stray)} px`);

  // Moons.
  await phone.open('#/space/mars');
  await page.getByText('Moons', { exact: true }).tap();
  await phone.idle('#/space/mars');
  await phone.step(20);
  at = await phone.tagCentre('phobos');
  check('Phobos tag is shown in the moons view', !!at);
  await page.touchscreen.tap(at.x, at.y);
  check('tap on Phobos opens it', await phone.idle('#/space/mars/phobos') && (await phone.state()).focus === 'phobos');
  await phone.step(20);
  worst = await phone.drag({ x: 170, y: 440 }, { x: 225, y: 400 });
  check('drag holds the ground on Phobos', worst < 1, `worst slip ${fix(worst)} px`);
  for (let i = 0; i < 30; i++) { await phone.wheel(-150, 195, 422); await phone.step(2); }
  await phone.step(60);
  s = await phone.state();
  check('Phobos keeps its floor', Math.abs(s.distance / s.radius - 1.045) < 1e-3, `${fix(s.distance / s.radius, 4)} radii`);
  await page.screenshot({ path: join(shots, 'smoke-phobos-closest.png') });

  // The Sun: no body in focus, floor at 2.7 radii.
  await phone.open('#/space');
  await phone.touch('touchStart', [{ x: 60, y: 700 }]);
  await phone.touch('touchMove', [{ x: 70, y: 700 }]);
  await phone.step(2);
  await phone.touch('touchEnd', []);
  await phone.step(60);
  for (let i = 0; i < 80; i++) { await phone.wheel(-200, 195, 760); await phone.step(2); }
  await phone.step(90);
  s = await phone.state();
  check('Sun keeps its floor', s.focus === null && Math.abs(s.distance / s.radius - 2.7) < 1e-3, `${fix(s.distance / s.radius, 3)} radii, focus ${s.focus}`);
  worst = await phone.drag({ x: 150, y: 470 }, { x: 240, y: 380 });
  check('drag holds the surface of the Sun', worst < 1, `worst slip ${fix(worst)} px`);
  await page.screenshot({ path: join(shots, 'smoke-sun-closest.png') });

  // Turn the phone on its side in the Earth view.
  await phone.open('#/space/earth');
  await phone.step(20);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(300);
  await phone.step(40);
  s = await phone.state();
  check('landscape: the view refits', s.width === 844 && s.height === 390 && Math.abs(s.distance / s.radius - 3.15) < .05, `${s.width}x${s.height}, ${fix(s.distance / s.radius)} radii`);
  worst = await phone.drag({ x: 380, y: 230 }, { x: 470, y: 160 });
  check('landscape: drag holds the ground', worst < 1, `worst slip ${fix(worst)} px`);
  await page.screenshot({ path: join(shots, 'smoke-landscape.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await phone.step(40);
  s = await phone.state();
  check('portrait again: the view refits', s.width === 390 && Math.abs(s.distance / s.radius - 2.7 / (390 / 844)) < .05, `${fix(s.distance / s.radius)} radii`);
  check('phone: no page errors', phone.errors.length === 0, [...new Set(phone.errors)].slice(0, 5).join(' | '));
  await phone.context.close();

  // ---------------- desktop ----------------
  const desk = await session({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const mouse = desk.page.mouse;
  await desk.open('#/space');
  at = await desk.tagCentre('mars');
  await mouse.click(at.x, at.y);
  check('desktop: click on the Mars tag opens the Mars view', await desk.idle('#/space/mars') && (await desk.state()).route === 'mars');
  await desk.step(30);

  // Mouse drag holds the ground.
  const a = { x: 560, y: 470 }, b = { x: 760, y: 330 };
  let anchor = await desk.ground(a);
  await mouse.move(a.x, a.y);
  await mouse.down();
  await desk.frames();
  await desk.step(1);
  worst = 0;
  for (let i = 1; i <= 20; i++) {
    const p = mix(a, b, i / 20);
    await mouse.move(p.x, p.y);
    await desk.frames();
    await desk.step(1);
    if (gap(a, p) > 5) worst = Math.max(worst, await desk.slip(anchor, p));
  }
  await mouse.up();
  await desk.frames();
  await desk.step(20);
  check('desktop: mouse drag holds the ground', worst < 1 && await desk.slip(anchor, b) < 1, `worst slip ${fix(worst)} px`);

  // Wheel: one notch scales the altitude by the same factor far and near,
  // and the ground under the cursor stays there.
  for (const where of ['arrival distance', 'close in']) {
    if (where === 'close in') { for (let i = 0; i < 12; i++) { await desk.wheel(-100, 640, 400); await desk.step(3); } await desk.step(60); await desk.wheel(100, 640, 400); await desk.step(60); }
    const cursor = { x: 700, y: 350 };
    before = await desk.state();
    anchor = await desk.ground(cursor);
    await mouse.move(cursor.x, cursor.y);
    await desk.wheel(-100, cursor.x, cursor.y);
    await desk.step(60);
    s = await desk.state();
    const ratio = altitude(before) / altitude(s);
    check(`desktop wheel, ${where}: one notch in divides the altitude by e^.45`, Math.abs(ratio - Math.exp(.45)) < .01, `${fix(before.distance / before.radius, 3)} to ${fix(s.distance / s.radius, 3)} radii, altitude / ${fix(ratio, 3)}`);
    check(`desktop wheel, ${where}: ground under the cursor stays`, await desk.slip(anchor, cursor) < 1, `slip ${fix(await desk.slip(anchor, cursor))} px`);
    await desk.wheel(100, cursor.x, cursor.y);
    await desk.step(60);
    s = await desk.state();
    check(`desktop wheel, ${where}: one notch out undoes it`, Math.abs(altitude(s) / altitude(before) - 1) < .002 && await desk.slip(anchor, cursor) < 1);
  }

  // Keys.
  before = await desk.state();
  await desk.page.keyboard.press('-');
  await desk.step(60);
  s = await desk.state();
  check('desktop: - key raises the altitude by e^.46', Math.abs(altitude(s) / altitude(before) - Math.exp(.46)) < .01, `x ${fix(altitude(s) / altitude(before), 3)}`);
  await desk.page.keyboard.press('+');
  await desk.step(60);
  s = await desk.state();
  check('desktop: + key undoes it', Math.abs(altitude(s) / altitude(before) - 1) < .002);
  before = s;
  await desk.page.keyboard.press('ArrowLeft');
  await desk.step(60);
  s = await desk.state();
  check('desktop: arrow key turns the view', turn(before.view, s.view) > 1e-4 && turn(before.view, s.view) < .1, `${fix(turn(before.view, s.view) * 180 / Math.PI, 3)} deg`);

  // Click on the bare canvas beside a site marker still opens the site.
  await desk.open('#/space/mars');
  await desk.step(30);
  at = await desk.tagCentre('jezero');
  check('desktop: Jezero tag is shown', !!at);
  if (at) {
    await mouse.click(at.x, at.y);
    await desk.page.waitForFunction(() => location.hash.startsWith('#/mars/jezero'), null, { timeout: 15000 }).catch(() => {});
    check('desktop: click on the Jezero tag starts the descent', await desk.page.evaluate(() => location.hash.startsWith('#/mars/jezero')));
    const down = await desk.idle('#/mars/jezero');
    check('desktop: descent reaches Jezero', down && await desk.page.evaluate(() => window.__adf.route.name === 'mars'));
    await desk.page.screenshot({ path: join(shots, 'smoke-jezero.png') });
  }
  check('desktop: no page errors', desk.errors.length === 0, [...new Set(desk.errors)].slice(0, 5).join(' | '));
} finally {
  await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
