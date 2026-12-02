#!/usr/bin/env node
// Set SITE_BASELINE to a directory with mars-before.js, starbase-before.js
// and siteCamera-before.js to measure the reviewed controls in the same app.
// Pass the baseline JSON as the second argument when measuring the fix.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';

const [output, comparison] = process.argv.slice(2);
const baseline = process.env.SITE_BASELINE;
const origin = 'http://localhost:' + (process.env.PORT || 4460);
const routes = [
  { name: 'jezero', hash: '#/mars/jezero?look=old', distances: [9000, 420, 6], pitches: [16, 65] },
  { name: 'korolev', hash: '#/mars/korolev?look=old', distances: [9000, 440, 6], pitches: [16, 65] },
  { name: 'starbase', hash: '#/starbase', distances: [5200, 1200, 195], pitches: [16, 65] },
].filter(({ name }) => !process.env.SITE || name === process.env.SITE);
const width = 390, height = 844, start = { x: 189, y: 595 };
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true });
const cdp = await page.context().newCDPSession(page);

// Observe Starbase's private parameters via the existing dev view fixture so
// that distance and yaw can be measured independently of where the target moved.
await page.route('**/src/scenes/starbase/index.js*', async (route) => {
  const response = await route.fetch();
  let source = await response.text();
  if (baseline) {
    source = await restoreBaseline(source, 'starbase', 'const HOME');
  } else if (process.env.SITE_ORIGINALS) {
    const original = await readFile(process.env.SITE_ORIGINALS + '/starbase-before.js', 'utf8');
    source = replaceBlock(source, original, '  // ---- orbit and pan', '  let enterToken')
      .replace('controls.listen(true);', 'for (const [k, f] of Object.entries(on)) canvas.addEventListener(k, f, opts);')
      .replace('controls.listen(false);', 'for (const [k, f] of Object.entries(on)) canvas.removeEventListener(k, f, opts);')
      .replace('controls.reset(); canvas.style.cursor', 'pointers.clear(); down = null; canvas.style.cursor');
  }
  const debug = 'debug: {';
  if (!source.includes(debug)) throw new Error('Starbase debug fixture missing');
  await route.fulfill({ response, body: source.replace(debug, debug + ' get orbit() { return orbit; }, resetTarget() { TARGET.copy(HOME); targetGoal.copy(HOME); }, get target() { return TARGET; },') });
});

await page.route('**/src/scenes/mars/index.js*', async (route) => {
  const response = await route.fetch();
  let source = await response.text();
  if (baseline) {
    source = await restoreBaseline(source, 'mars', "// Views of each site's base");
  } else if (process.env.SITE_ORIGINALS) {
    const original = await readFile(process.env.SITE_ORIGINALS + '/mars-before.js', 'utf8');
    source = replaceBlock(source, original, '  // ---- orbit camera', '  async function loadDesign')
      .replace('if (!testing && !controls.active)', 'if (!testing)');
  }
  await route.fulfill({ response, body: source.replace('scene, camera, state,', 'scene, camera, state, checkGoTo: goTo,') });
});
if (baseline) {
  await page.route('**/src/scenes/mars/siteCamera.js*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await restoreBaseline(await response.text(), 'siteCamera', 'const { clamp') });
  });
}

async function restoreBaseline(source, scene, start) {
  const original = await readFile(baseline + '/' + scene + '-before.js', 'utf8');
  assert.ok(source.includes(start) && original.includes(start), 'Missing source marker in ' + scene);
  return source.slice(0, source.indexOf(start)) + original.slice(original.indexOf(start));
}

function replaceBlock(source, original, start, end) {
  const bounds = (code) => [code.indexOf(start), code.indexOf(end)];
  const [a, b] = bounds(source), [x, y] = bounds(original);
  if (a < 0 || b <= a || x < 0 || y <= x) throw new Error('Camera source markers missing');
  return source.slice(0, a) + original.slice(x, y) + source.slice(b);
}

const rows = [], shots = [];
const evidence = process.env.SITE_EVIDENCE_DIR;
const revision = baseline || process.env.SITE_ORIGINALS ? 'before' : 'after';
const round = (n) => Number(n.toFixed(3));
const angleDelta = (a, b) => ((b - a + 540) % 360) - 180;
const touch = (type, points = []) => cdp.send('Input.dispatchTouchEvent', {
  type, touchPoints: points.map(({ x, y }, id) => ({ x, y, id })),
});
const flush = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
const frames = (count) => page.evaluate((count) => {
  const { scene } = window.__adf;
  for (let i = 0; i < count; i++) scene.update(0.1, performance.now() / 1000);
  scene.camera.updateMatrixWorld();
}, count);
const settings = () => page.evaluate(() => {
  const { orbit, debug } = window.__adf.scene;
  return orbit
    ? { dist: orbit.dist, yaw: orbit.yaw }
    : { dist: debug.orbit.dist, yaw: debug.orbit.az * 180 / Math.PI };
});
async function open(hash) {
  const url = origin + '/' + hash;
  if (page.url() === 'about:blank') await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 180000 });
  else await page.evaluate((hash) => { window.__adf.ready = false; location.hash = hash; }, hash);
  await page.waitForFunction((hash) => window.__adf?.ready && location.hash === hash, hash, { timeout: 180000 });
  await page.evaluate(() => window.__adf.flight.pause());
}
async function reset(distance, pitch) {
  await page.evaluate(({ distance, pitch }) => {
    const scene = window.__adf.scene;
    if (scene.orbit) {
      scene.show();
      Object.assign(scene.orbit, { dist: distance, pitch, goal: null });
    } else {
      scene.debug.resetTarget();
      scene.debug.view(-1.11, pitch * Math.PI / 180, distance);
    }
  }, { distance, pitch });
  // Settle the near plane after a jump between preset distances.
  await frames(12);
}
async function ground(point) {
  return page.evaluate(({ x, y }) => {
    const { camera, terrain, orbit } = window.__adf.scene;
    const canvas = document.querySelector('canvas');
    const o = camera.position, d = o.clone().set(x / canvas.clientWidth * 2 - 1, 1 - y / canvas.clientHeight * 2, 0.5)
      .unproject(camera).sub(o).normalize();
    const heightAt = terrain ? (orbit.dist <= 30 ? terrain.heightOnce : terrain.heightApprox) : () => 0;
    const p = o.clone();
    const above = (t) => {
      p.copy(o).addScaledVector(d, t);
      return p.y - heightAt(p.x, p.z);
    };
    for (let lo = 0; lo < camera.far;) {
      let hi = Math.min(camera.far, lo + Math.max(0.2, above(lo) * 0.5));
      if (above(hi) > 0) { lo = hi; continue; }
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) / 2;
        if (above(mid) > 0) lo = mid; else hi = mid;
      }
      above(hi);
      return p.toArray();
    }
    throw new Error('No ground under benchmark point at ' + x + ', ' + y);
  }, point);
}
async function project(anchor) {
  return page.evaluate((anchor) => {
    const { camera } = window.__adf.scene;
    const canvas = document.querySelector('canvas');
    camera.updateMatrixWorld();
    const p = camera.position.clone().fromArray(anchor).project(camera);
    return { x: (p.x + 1) * canvas.clientWidth / 2, y: (1 - p.y) * canvas.clientHeight / 2 };
  }, anchor);
}
async function drift(anchor, point) {
  const p = await project(anchor);
  return Math.hypot(p.x - point.x, p.y - point.y);
}
function fingers(center, spread, degrees = 0) {
  const angle = degrees * Math.PI / 180;
  const dx = spread / 2 * Math.cos(angle), dy = spread / 2 * Math.sin(angle);
  return [{ x: center.x - dx, y: center.y - dy }, { x: center.x + dx, y: center.y + dy }];
}
async function movePair(samples) {
  for (const points of samples) {
    await touch('touchMove', points);
    await flush();
  }
}

const pose = () => page.evaluate(() => {
  const { camera, orbit, debug } = window.__adf.scene;
  return { position: camera.position.toArray(), target: orbit ? [orbit.tx, orbit.tz] : debug.target.toArray() };
});
const meters = (a, b) => Math.hypot(...a.map((n, i) => n - b[i]));
const checks = [];
function record(scene, scenario, result) {
  checks.push({ scene, scenario, ...result });
  console.log(JSON.stringify(checks.at(-1)));
}
async function grip(scene, scenario, distance, pitch, from, to, steps = 20) {
  await reset(distance, pitch);
  const anchor = await ground(from);
  await touch('touchStart', [from]);
  let max = 0;
  for (let i = 1; i <= steps; i++) {
    const point = { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps };
    await touch('touchMove', [point]);
    await flush();
    max = Math.max(max, await drift(anchor, point));
  }
  const endPx = round(await drift(anchor, to));
  await touch('touchEnd');
  record(scene, scenario, { maxPx: round(max), endPx });
  if (revision === 'after') assert.ok(endPx < 2, `${scene} ${scenario} drifted ${endPx} px`);
  if (evidence) {
    await page.evaluate(() => window.__adf.flight.step(0));
    const slug = scenario.toLowerCase().replaceAll(' ', '-');
    await page.screenshot({ path: evidence + '/' + revision + '-' + slug + '.png', timeout: 120000 });
  }
}
async function interrupt(scene) {
  if (scene === 'jezero') {
    await reset(420, 12);
    await page.evaluate(() => window.__adf.scene.checkGoTo('solar'));
    await frames(5);
  } else {
    await reset(2670, 20);
    await page.keyboard.press('ArrowRight');
    await frames(1);
  }
  const point = { x: 195, y: 600 }, end = { x: 203, y: 605 };
  const atLand = await pose();
  await touch('touchStart', [point]);
  await frames(12);
  const beforeMove = await pose(), anchor = await ground(point);
  await touch('touchMove', [end]);
  await flush();
  await frames(1);
  const afterMove = await pose();
  await touch('touchEnd');
  const result = {
    heldM: round(meters(atLand.position, beforeMove.position)),
    firstMoveM: round(meters(beforeMove.target, afterMove.target)),
    firstMovePx: round(await drift(anchor, end)),
  };
  if (revision === 'after') {
    assert.equal(result.heldM, 0);
    assert.ok(result.firstMovePx < 1, `${scene} first move drifted ${result.firstMovePx} px`);
  }
  record(scene, scene === 'jezero' ? 'touch during SOLAR flight' : 'touch after arrow pan', result);
}
async function orbitDrag(scene, distance, shift) {
  await reset(distance, 24);
  const point = { x: 195, y: 720 }, anchor = await ground(point);
  if (shift) await page.keyboard.down('Shift');
  const button = shift ? 'left' : 'right';
  await page.mouse.move(145, 520);
  await page.mouse.down({ button });
  await page.mouse.move(245, 520, { steps: 10 });
  await page.mouse.up({ button });
  if (shift) await page.keyboard.up('Shift');
  await frames(18);
  const dxPx = round((await project(anchor)).x - point.x);
  record(scene, shift ? 'shift-drag right' : 'right-drag right', { dxPx });
  if (revision === 'after') assert.ok(dxPx > 0, `${scene} ground turned left`);
}

try {
  for (const { name, hash, distances, pitches } of routes) {
    await open(hash);
    for (const distance of distances) for (const pitch of pitches) {
      await reset(distance, pitch);
      const end = { x: start.x + 27, y: start.y - 24 };
      const anchor = await ground(start);
      await touch('touchStart', [start]);
      for (let i = 1; i <= 4; i++) await touch('touchMove', [{ x: start.x + 27 * i / 4, y: start.y - 24 * i / 4 }]);
      await flush();
      await frames(18); // Older Starbase eases the pose even while the finger is held.
      const drag = round(await drift(anchor, end));
      await touch('touchEnd');

      // Zoom inward except at the minimum, where the same unit gain can be measured zooming outward.
      await reset(distance, pitch);
      const a = 108, b = distance === distances.at(-1) ? 81 : 144;
      const middle = { x: start.x + 10, y: start.y + 8 };
      const pinchAnchor = await ground(start);
      const initial = await settings();
      await touch('touchStart', fingers(start, a));
      await movePair(Array.from({ length: 4 }, (_, i) => {
        const t = (i + 1) / 4;
        return fingers({ x: start.x + 10 * t, y: start.y + 8 * t }, a + (b - a) * t);
      }));
      await frames(18);
      const pinchRatio = round((await settings()).dist / initial.dist);
      const pinch = round(await drift(pinchAnchor, middle));
      await touch('touchEnd');
      if (evidence && distance === distances[1] && pitch === pitches[0]) {
        const out = revision + '-pinch-' + name + '.png';
        if (name === 'starbase') {
          await page.evaluate(() => {
            window.__adf.scene.debug.setDate('2026-11-27T21:30:00Z');
            window.__adf.flight.step(0);
          });
          await page.screenshot({ path: evidence + '/' + out, timeout: 120000 });
        } else {
          const orbit = await page.evaluate(() => {
            const { tx, tz, yaw, pitch, dist } = window.__adf.scene.orbit;
            return { tx, tz, yaw, pitch, dist };
          });
          shots.push({ out, hash: '#/mars/' + name, mobile: true, dpr: 1, ltst: 16.667, orbit });
        }
      }

      await reset(distance, pitch);
      const twistStart = await settings();
      const twistAnchor = await ground(start);
      await touch('touchStart', fingers(start, a));
      await movePair(Array.from({ length: 4 }, (_, i) => fingers(start, a, 6 * (i + 1))));
      await frames(18);
      const yaw = round(angleDelta(twistStart.yaw, (await settings()).yaw));
      const twist = round(await drift(twistAnchor, start));
      await touch('touchEnd');

      rows.push({ scene: name, distance, pitch, drag, fingerRatio: round(a / b), pinchRatio, pinch, twistAngle: 24, yaw, twist });
      console.log(JSON.stringify(rows.at(-1)));
    }
    if (name === 'jezero') {
      await grip(name, 'arrival upward toward upper third', 420, 12, { x: 195, y: height * 0.5 }, { x: 195, y: height * 0.35 });
      await grip(name, 'arrival from upper third', 420, 12, { x: 140, y: height * 0.33 }, { x: 250, y: height * 0.33 });
      await grip(name, 'street level down from centre', 6, 3, { x: 195, y: height * 0.5 }, { x: 195, y: height * 0.75 });
      await grip(name, 'street level 100 px in one event', 6, 3, { x: 195, y: height * 0.5 }, { x: 195, y: height * 0.5 + 100 }, 1);
    }
    if (name === 'starbase') {
      await grip(name, 'Starbase arrival upward', 2670, 0.235 * 180 / Math.PI, { x: 195, y: height * 0.5 }, { x: 195, y: height * 0.35 });
    }
    if (name === 'jezero' || name === 'starbase') {
      await interrupt(name);
      await orbitDrag(name, distances[1], false);
      await orbitDrag(name, distances[1], true);
    }
  }
} finally {
  await browser.close();
}
if (evidence) await writeFile(evidence + '/' + revision + '-pinch-shots.json', JSON.stringify(shots) + '\n');
if (output) await writeFile(output, JSON.stringify({ rows, checks }, null, 2) + '\n');
if (comparison) {
  const data = JSON.parse(await readFile(comparison, 'utf8'));
  const previous = data.rows ?? data;
  console.table(rows.map((row) => {
    const before = previous.find(({ scene, distance, pitch }) => scene === row.scene && distance === row.distance && pitch === row.pitch);
    const pair = (key) => before ? before[key] + ' → ' + row[key] : row[key];
    return {
      scene: row.scene, distance: row.distance, pitch: row.pitch, 'drag px': pair('drag'), 'expected distance ratio': row.fingerRatio,
      'measured distance ratio': pair('pinchRatio'), 'pinch drift px': pair('pinch'), 'finger twist °': row.twistAngle,
      'camera yaw °': pair('yaw'), 'twist drift px': pair('twist'),
    };
  }));
  console.table(checks.map(({ scene, scenario, ...metrics }) => {
    const before = data.checks?.find((row) => row.scene === scene && row.scenario === scenario);
    return { scene, scenario, ...Object.fromEntries(Object.entries(metrics).map(([key, n]) => [key, before ? `${before[key]} → ${n}` : n])) };
  }));
}
