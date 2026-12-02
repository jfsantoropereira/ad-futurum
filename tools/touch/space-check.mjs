#!/usr/bin/env node
// Measures the planet-view camera controls of the space scene under touch
// emulation (390x844, two fingers through CDP). Headless software GL, not a
// phone: it checks the arithmetic of the controls, not how they feel.
//
//   node tools/touch/space-check.mjs [--base http://localhost:4450]
//        [--label new] [--save file.json] [--baseline tools/touch/space-old.json]
//        [--shots /tmp/adf-r3/touch/space] [--only earth] [--levels open,closest]
//        [--tests drag,pinch,pan,limb,live] [--profile]
//
// The page is stepped at a fixed 30 frames a second (window.__adf.flight, dev
// server only), so the numbers do not depend on how slow software GL is.
// For every body and zoom level it reports
//   drag   the distance in px between the finger and the ground point that was
//          under it at touch-down: worst during the drag (past the 5 px tap
//          margin) and with the finger held still; how far the view runs on
//          after release; and the turn against a 1:1 drag of the ground
//   pinch  how far the altitude moved against the finger spread (1 = unit
//          gain), how much the picture under the fingers grew against the
//          spread, and how far the ground under the midpoint slid
//   pan    two fingers moving together: slip of the ground under the midpoint
// and, on the default view, the turn per px as a finger crosses the limb.
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const base = opt('base', 'http://localhost:4450');
const label = opt('label', 'new');
const shots = opt('shots', '/tmp/adf-r3/touch/space');
const baselineFile = opt('baseline', join(here, 'space-old.json'));
const only = opt('only', null);
mkdirSync(shots, { recursive: true });

const W = 390, H = 844, CX = W / 2, CY = H / 2;
const FOCAL = H / 2 / Math.tan(47 / 2 * Math.PI / 180);
// Distances from the centre in radii. open is the view the scene arrives at;
// 1.045 is its floor; 15 is still inside the planet view, which hands back to
// the system view near 19.
const LEVELS = { open: null, far: 15, middle: 2, closest: 1.045 };
const BODIES = ['earth', 'mars'].filter((id) => !only || id === only);
const wantedLevels = opt('levels', null)?.split(',');
const wantedTests = opt('tests', 'drag,pinch,pan,limb,live').split(',');
const wants = (name) => wantedTests.includes(name);
for (const name of Object.keys(LEVELS)) if (wantedLevels && !wantedLevels.includes(name)) delete LEVELS[name];
// Each body is first turned to put a place with something to see under the
// middle of the screen (Starbase, Jezero), so the close pictures show ground.
const SPOTS = { earth: [25.9968, -97.1553], mars: [18.44, 77.45] };

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
const problems = [];
page.on('pageerror', (e) => { if (!/WebSocket/i.test(e.message)) problems.push('pageerror: ' + e.message); });
page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678|Failed to load resource/i.test(m.text())) problems.push('console: ' + m.text()); });

const step = (n = 1) => page.evaluate((count) => { for (let i = 0; i < count; i++) window.__adf.flight.step(1 / 30); }, n);
const state = () => page.evaluate(() => window.__adf.scene.probe.state());
const ground = (p) => page.evaluate(({ x, y }) => window.__adf.scene.probe.ground(x, y), p);
const pixel = (v) => page.evaluate((local) => window.__adf.scene.probe.pixel(local), v);
const facing = () => page.evaluate(() => window.__adf.scene.camera.quaternion.toArray());
const twist = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3])));
// Chrome hands touch moves to the page at the start of its next frame, so
// wait for two real frames: the event must have arrived before the scene is
// stepped, or every number here would carry one step of lag that is not there.
const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
const touch = async (type, points) => {
  await cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id, radiusX: 8, radiusY: 8, force: 1 })),
  });
  await frames();
};
const wheel = async (dy, x = CX, y = CY) => { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }); await frames(); };
const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const angle = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
const round = (v, digits = 2) => (Number.isFinite(v) ? Number(v.toFixed(digits)) : null);

// Px between a finger and where a remembered ground point is now drawn.
// Infinity when the point has gone over the horizon.
async function slip(local, finger) {
  if (!local) return Infinity;
  const at = await pixel(local);
  return at.front ? gap(at, finger) : Infinity;
}

async function open(id) {
  await page.goto('about:blank');
  await page.goto(`${base}/#/space/${id}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.probe, null, { timeout: 90000 });
  await page.evaluate(() => window.__adf.flight.pause(true));
  await step(20);
  const s = await state();
  if (s.route !== id || s.busy) throw new Error(`not in the ${id} view: ${JSON.stringify(s)}`);
}

// Same convention as surfaceNormal() in the scene's ephemeris.js.
function normalOf([latitude, longitude]) {
  const lat = latitude * Math.PI / 180, lon = longitude * Math.PI / 180;
  return [Math.cos(lat) * Math.cos(lon), Math.sin(lat), -Math.cos(lat) * Math.sin(lon)];
}

// Drag the place to the middle with one finger, a few times over: this has
// to work on any drag law, so it only assumes a drag moves the ground the
// way the finger goes.
async function centreOn(spot) {
  const local = normalOf(spot);
  for (let i = 0; i < 10; i++) {
    const at = await pixel(local);
    const off = { x: CX - at.x, y: CY - at.y };
    if (!at.front || Math.hypot(off.x, off.y) < 8) return;
    // Start beside the place, not on it: its marker takes taps.
    const from = { x: CX - off.x * .4 + 50, y: CY - off.y * .4 + 70 };
    const to = { x: from.x + off.x * .8, y: from.y + off.y * .8 };
    await touch('touchStart', [from]);
    await step(1);
    for (let k = 1; k <= 8; k++) { await touch('touchMove', [mix(from, to, k / 8)]); await step(1); }
    await touch('touchEnd', []);
    await step(40);
  }
}

async function settle() {
  for (let i = 0; i < 20; i++) {
    await step(6);
    const s = await state();
    if (Math.abs(Math.log(s.distance / s.wanted)) < 1e-6) return s;
  }
  return state();
}

// Wheel at the screen centre until the centre distance is `radii`. The step
// the wheel takes is measured as it goes, so this works on any zoom law.
async function setLevel(radii) {
  let s = await state();
  if (radii === null) return s;
  let gain = .0045;
  for (let i = 0; i < 60; i++) {
    const altitude = s.wanted / s.radius - 1;
    const error = Math.log(altitude / (radii - 1));
    if (Math.abs(error) < .003) break;
    const dy = Math.max(-150, Math.min(150, -error / gain * .9));
    await wheel(Math.abs(dy) < .02 ? Math.sign(dy) * .02 : dy);
    await step(1);
    const next = await state();
    const moved = Math.log((next.wanted / next.radius - 1) / altitude);
    if (!moved && radii <= 1.045) break;
    if (moved && Math.abs(dy) < 150) gain = Math.max(.0005, Math.min(.5, moved / dy));
    s = next;
  }
  return settle();
}

const limbPx = (s) => FOCAL * s.radius / Math.sqrt(s.distance ** 2 - s.radius ** 2);
const centreRate = (s) => (s.distance - s.radius) / (s.radius * FOCAL);

async function mark(points) {
  await page.evaluate((list) => {
    let layer = document.getElementById('touch-marks');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'touch-marks';
      layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:99';
      document.body.append(layer);
    }
    layer.innerHTML = list.map(({ x, y, kind }) => {
      const size = kind === 'finger' ? 26 : 14;
      const style = kind === 'finger' ? 'border:2px solid #fff;border-radius:50%' : 'border:2px solid #37e2ff';
      return `<div style="position:absolute;left:${x}px;top:${y}px;width:${size}px;height:${size}px;margin:${-size / 2 - 2}px;${style}"></div>`;
    }).join('');
  }, points);
}

// White ring: finger. Blue square: the ground that was under it at touch-down.
async function shot(name, fingers, grounds) {
  const marks = fingers.map((p) => ({ ...p, kind: 'finger' }));
  for (const local of grounds) {
    if (!local) continue;
    const at = await pixel(local);
    if (at.front) marks.push({ x: at.x, y: at.y, kind: 'ground' });
  }
  await mark(marks);
  await page.screenshot({ path: join(shots, `${label}-${name}.png`) });
  await mark([]);
}

async function dragTest(tag, picture) {
  const s = await state();
  const reach = Math.min(limbPx(s) * .6, 170);
  const a = { x: CX - .45 * reach, y: CY + .5 * reach }, b = { x: CX + .5 * reach, y: CY - .45 * reach };
  if (picture) await shot(`${tag}-drag-0`, [a], [await ground(a)]);
  // The planet turns in real time, also while a picture is taken, and the
  // scene only notices when it is stepped: step, then sample, then touch.
  await step(1);
  const anchor = await ground(a), under = await ground({ x: CX, y: CY });
  await touch('touchStart', [a]);
  await step(2);
  let during = 0;
  const count = 30;
  for (let i = 1; i <= count; i++) {
    const p = mix(a, b, i / count);
    await touch('touchMove', [p]);
    await step(1);
    // The first 5 px are the tap margin: nothing moves until the finger has left it.
    if (gap(a, p) > 5) during = Math.max(during, await slip(anchor, p));
  }
  await step(15);
  const held = await slip(anchor, b);
  const turned = angle(under, await ground({ x: CX, y: CY }));
  if (picture) await shot(`${tag}-drag-1`, [b], [anchor]);
  const before = await facing();
  await touch('touchEnd', []);
  await step(30);
  // How far the view runs on after the finger lifts, as px of ground at the screen centre.
  const coast = twist(before, await facing()) / centreRate(s);
  await step(12);
  return {
    fingerPx: round(gap(a, b), 0), duringPx: round(during), heldPx: round(held), coastPx: round(coast),
    turnDeg: round(turned * 180 / Math.PI, 3), turnGain: round(turned / (gap(a, b) * centreRate(s)), 2),
  };
}

async function pinchTest(tag, factor, picture) {
  const s = await state();
  const offset = Math.min(70, limbPx(s) * .45);
  const mid = { x: CX + .35 * offset, y: CY - .5 * offset };
  const spread = Math.min(120, limbPx(s) * .8);
  const fingers = (size) => [
    { x: mid.x - .5 * size * .5, y: mid.y - .866 * size * .5 },
    { x: mid.x + .5 * size * .5, y: mid.y + .866 * size * .5 },
  ];
  const start = fingers(spread);
  if (picture) await shot(`${tag}-pinch-0`, start, [await ground(start[0]), await ground(start[1])]);
  await step(1);
  const anchor = await ground(mid), under = [await ground(start[0]), await ground(start[1])];
  await touch('touchStart', [start[0]]);
  await touch('touchStart', start);
  await step(2);
  let during = 0;
  const count = 24;
  for (let i = 1; i <= count; i++) {
    await touch('touchMove', fingers(spread * factor ** (i / count)));
    await step(1);
    during = Math.max(during, await slip(anchor, mid));
  }
  await step(15);
  const held = await state();
  const drift = await slip(anchor, mid);
  const end = fingers(spread * factor);
  const drawn = under[0] && under[1] ? [await pixel(under[0]), await pixel(under[1])] : null;
  const grown = drawn && drawn[0].front && drawn[1].front ? gap(drawn[0], drawn[1]) / spread : NaN;
  if (picture) await shot(`${tag}-pinch-1`, end, under);
  await touch('touchEnd', []);
  await step(30);
  const rest = await state();
  const altitude = (v) => v.distance - v.radius;
  const result = {
    spreadRatio: round(factor, 3),
    altitudeRatio: round(altitude(s) / altitude(held), 3),
    // 1 means the altitude moved by exactly the finger spread.
    gain: round(Math.log(altitude(s) / altitude(held)) / Math.log(factor), 2),
    pictureRatio: round(grown, 3),
    midDuringPx: round(during), midHeldPx: round(drift),
    coast: round(altitude(held) / altitude(rest), 3),
    left: held.route === null ? 'left the planet view' : undefined,
  };
  // Put the altitude back for the next test.
  await setLevel(s.wanted / s.radius);
  return result;
}

async function panTest() {
  const s = await state();
  const reach = Math.min(limbPx(s) * .5, 120);
  const spread = Math.min(110, limbPx(s) * .6);
  const pair = (mid) => [{ x: mid.x - spread / 2, y: mid.y }, { x: mid.x + spread / 2, y: mid.y }];
  const a = { x: CX - .3 * reach, y: CY + .4 * reach }, b = { x: CX + .3 * reach, y: CY - .4 * reach };
  await step(1);
  const anchor = await ground(a);
  await touch('touchStart', [pair(a)[0]]);
  await touch('touchStart', pair(a));
  await step(2);
  let during = 0;
  const count = 24;
  for (let i = 1; i <= count; i++) {
    const p = mix(a, b, i / count);
    await touch('touchMove', pair(p));
    await step(1);
    during = Math.max(during, await slip(anchor, p));
  }
  await step(15);
  const held = await slip(anchor, b);
  const then = await state();
  await touch('touchEnd', []);
  await step(30);
  return {
    fingerPx: round(gap(a, b), 0), duringPx: round(during), heldPx: round(held),
    altitudeRatio: round((s.distance - s.radius) / (then.distance - then.radius), 3),
  };
}

// One finger straight across the limb, 3 px a frame. Reports the turn per px.
async function limbTest(outward) {
  const s = await state();
  const limb = limbPx(s);
  const inside = { x: CX, y: CY - limb * .35 }, outside = { x: CX, y: CY - Math.min(limb * 1.8, CY - 30) };
  const [a, b] = outward ? [inside, outside] : [outside, inside];
  const stepPx = 3, count = Math.round(gap(a, b) / stepPx);
  const first = await ground({ x: CX, y: CY });
  await touch('touchStart', [a]);
  await step(2);
  // Let the drag start before sampling, so the 5 px tap margin is not in it.
  const rates = [];
  let last = null, total = 0, turnedBack = false;
  for (let i = 1; i <= count; i++) {
    const p = mix(a, b, i / count);
    await touch('touchMove', [p]);
    await step(1);
    const now = await ground({ x: CX, y: CY });
    if (last && i > 4) rates.push({ r: (CY - p.y) / limb, rate: angle(last, now) / stepPx });
    const sum = angle(first, now);
    if (sum < total - 1e-4 && total < 3) turnedBack = true;
    total = Math.max(total, sum);
    last = now;
  }
  await touch('touchEnd', []);
  await step(40);
  const at = (lo, hi) => {
    const part = rates.filter(({ r }) => r >= lo && r < hi).map(({ rate }) => rate);
    return part.length ? round(part.reduce((x, y) => x + y, 0) / part.length * 1000, 2) : null;
  };
  let jump = 0;
  for (let i = 1; i < rates.length; i++) jump = Math.max(jump, Math.abs(rates[i].rate - rates[i - 1].rate));
  if (args.includes('--profile')) console.error(rates.map(({ r, rate }) => `${r.toFixed(2)}:${(rate * 1000).toFixed(1)}`).join(' '));
  return {
    limbPx: round(limb, 0),
    // mrad of turn per px of finger, by distance from the disc centre in limb radii
    inner: at(.35, .6), nearLimb: at(.85, .97), justOutside: at(1.0, 1.1), outside: at(1.4, 1.8),
    peak: round(Math.max(...rates.map(({ rate }) => rate)) * 1000, 2),
    biggestStep: round(jump * 1000, 2),
    turnedBack,
  };
}

// The same drag at the page's own frame rate, to show stepping hides nothing.
async function liveDrag() {
  await page.evaluate(() => window.__adf.flight.pause(false));
  const a = { x: CX - 70, y: CY + 80 }, b = { x: CX + 80, y: CY - 70 };
  await frames();
  const anchor = await ground(a);
  await touch('touchStart', [a]);
  let during = 0;
  for (let i = 1; i <= 20; i++) {
    const p = mix(a, b, i / 20);
    await touch('touchMove', [p]);
    await frames();
    during = Math.max(during, await slip(anchor, p));
  }
  await page.waitForTimeout(600);
  await frames();
  const held = await slip(anchor, b);
  await touch('touchEnd', []);
  await page.evaluate(() => window.__adf.flight.pause(true));
  await step(30);
  return { fingerPx: round(gap(a, b), 0), duringPx: round(during), heldPx: round(held) };
}

const results = { label, when: new Date().toISOString(), viewport: `${W}x${H} touch, software GL`, bodies: {} };
try {
  for (const id of BODIES) {
    await open(id);
    await centreOn(SPOTS[id]);
    const body = results.bodies[id] = {};
    for (const [name, radii] of Object.entries(LEVELS)) {
      const s = await setLevel(radii);
      const picture = name === 'closest';
      const level = body[name] = { radii: round(s.distance / s.radius, 3), limbPx: round(limbPx(s), 0) };
      if (wants('drag')) level.drag = await dragTest(`${id}-${name}`, picture);
      await setLevel(radii ?? s.wanted / s.radius);
      if (wants('pinch') && name !== 'closest') level.pinchIn = await pinchTest(`${id}-${name}`, 1.5, false);
      if (wants('pinch') && name !== 'far') level.pinchOut = await pinchTest(`${id}-${name}`, 1 / 1.5, picture);
      if (wants('pan')) level.pan = await panTest();
      if (wants('limb') && name === 'open') {
        await setLevel(s.wanted / s.radius);
        level.limbOut = await limbTest(true);
        level.limbIn = await limbTest(false);
      }
      if (wants('live') && picture) level.live = await liveDrag();
      console.error(`${label} ${id} ${name} done`);
    }
  }
} finally {
  await browser.close();
}
if (opt('save')) writeFileSync(opt('save'), JSON.stringify(results, null, 2) + '\n');

// ---------- report ----------
const old = existsSync(baselineFile) && label !== 'old' ? JSON.parse(readFileSync(baselineFile, 'utf8')) : null;
const show = (v) => (v === null || v === undefined ? (v === null ? 'lost' : '-') : String(v));
const rows = [];
const row = (name, a, b) => rows.push([name, show(a), show(b)]);
for (const id of BODIES) {
  for (const name of Object.keys(LEVELS)) {
    const now = results.bodies[id][name], was = old?.bodies[id]?.[name];
    rows.push([`${id} ${name}  (${now.radii} radii, limb ${now.limbPx} px)`, '', '']);
    for (const [test, keys] of Object.entries({
      drag: ['fingerPx', 'duringPx', 'heldPx', 'coastPx', 'turnGain'],
      pinchIn: ['spreadRatio', 'altitudeRatio', 'gain', 'pictureRatio', 'midDuringPx', 'midHeldPx', 'coast', 'left'],
      pinchOut: ['spreadRatio', 'altitudeRatio', 'gain', 'pictureRatio', 'midDuringPx', 'midHeldPx', 'coast', 'left'],
      pan: ['fingerPx', 'duringPx', 'heldPx', 'altitudeRatio'],
      limbOut: ['inner', 'nearLimb', 'justOutside', 'outside', 'peak', 'biggestStep', 'turnedBack'],
      limbIn: ['inner', 'nearLimb', 'justOutside', 'outside', 'peak', 'biggestStep', 'turnedBack'],
      live: ['fingerPx', 'duringPx', 'heldPx'],
    })) {
      if (!now[test]) continue;
      for (const key of keys) {
        if (now[test][key] === undefined && was?.[test]?.[key] === undefined) continue;
        row(`  ${test}.${key}`, was?.[test] ? was[test][key] : undefined, now[test][key]);
      }
    }
  }
}
const wide = Math.max(...rows.map(([name]) => name.length));
console.log(`${'px = CSS px; "lost" = the ground point went over the horizon'}\n${''.padEnd(wide)}  ${'old'.padStart(10)}  ${label.padStart(10)}`);
for (const [name, a, b] of rows) console.log(`${name.padEnd(wide)}  ${a.padStart(10)}  ${b.padStart(10)}`);
if (problems.length) console.log('\npage problems:\n' + [...new Set(problems)].slice(0, 20).join('\n'));
