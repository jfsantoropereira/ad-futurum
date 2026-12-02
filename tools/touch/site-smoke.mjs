#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = 'http://localhost:' + (process.env.PORT || 4460);
const opts = { timeout: 120000 };
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const mobile = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const desktop = { viewport: { width: 1100, height: 670 } };
const tests = new Set(process.argv.slice(2));
const run = (name) => !tests.size || tests.has(name);

async function visit(page, hash) {
  if (page.url() === 'about:blank') await page.goto(origin + '/' + hash, { waitUntil: 'domcontentloaded', ...opts });
  else await page.evaluate((hash) => window.__adf.nav(hash), hash);
  await ready(page, hash);
  await page.evaluate(() => window.__adf.flight.pause());
}
function ready(page, hash) {
  return page.waitForFunction((hash) => window.__adf?.ready && window.__adf.route?.hash === hash, hash, opts);
}
async function frames(page, count = 1) {
  await page.evaluate((count) => {
    const { scene } = window.__adf;
    for (let i = 0; i < count; i++) scene.update(0.1, performance.now() / 1000);
    scene.camera.updateMatrixWorld();
  }, count);
}
async function pose(page) {
  return page.evaluate(() => {
    const { orbit, camera, debug, terrain } = window.__adf.scene;
    camera.updateMatrixWorld();
    const { x, y, z } = camera.position;
    return {
      yaw: orbit?.yaw ?? debug.orbit.az * 180 / Math.PI, pitch: orbit?.pitch ?? debug.orbit.el * 180 / Math.PI,
      dist: orbit?.dist ?? debug.orbit.dist, target: orbit ? [orbit.tx, orbit.tz] : [debug.target.x, debug.target.z],
      position: camera.position.toArray(), aspect: camera.aspect, height: y - (terrain?.heightOnce(x, z) ?? 0),
    };
  });
}
async function setup(page, pitch = 45) {
  await page.evaluate((pitch) => {
    const { scene } = window.__adf;
    if (scene.orbit) {
      scene.show();
      scene.orbit.pitch = pitch;
    } else scene.debug.view(-1.11, pitch * Math.PI / 180, 1300);
  }, pitch);
  await frames(page, 10);
}
const delta = (a, b) => Math.hypot(...a.map((value, i) => value - b[i]));
const nearly = (a, b, tolerance = 0.02) => assert.ok(Math.abs(a - b) < tolerance, `${a} vs ${b}`);
const flush = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

function contacts(cdp) {
  return (type, points = []) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(([x, y, explicitId], id) => ({ x, y, id: explicitId ?? id })),
  });
}

async function touchSetup(hash) {
  const page = await browser.newPage(mobile);
  if (hash === '#/starbase') await starbaseFixture(page);
  await visit(page, hash);
  const touch = contacts(await page.context().newCDPSession(page));
  return { page, touch };
}

// Expose the coast orbit parameters only in this test tab.
async function starbaseFixture(page) {
  await page.route('**/src/scenes/starbase/index.js*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace('debug: {', 'debug: { get orbit() { return orbit; }, get target() { return TARGET; },'),
    });
  });
}

async function touchGestures() {
  for (const hash of ['#/mars/jezero?look=old', '#/starbase']) {
    const { page, touch } = await touchSetup(hash);
    try {
      await setup(page);
      const start = await pose(page);
      await touch('touchStart', [[125, 590], [247, 590]]);
      for (const dy of [-6, -12, -20, -30, -40]) {
        await touch('touchMove', [[125, 590 + dy], [247, 590 + dy]]);
        await flush(page);
      }
      const tilt = await pose(page);
      assert.ok(tilt.pitch < start.pitch - 4);
      nearly(tilt.yaw, start.yaw);
      nearly(tilt.dist, start.dist);
      // Lift one finger during the pinch/tilt, then drag with the one still down.
      await touch('touchEnd', [[247, 550, 1]]);
      await touch('touchMove', [[153, 550]]);
      await flush(page);
      const one = await pose(page);
      nearly(one.yaw, tilt.yaw);
      nearly(one.pitch, tilt.pitch);
      assert.ok(delta(one.target, tilt.target) > 1);
      await touch('touchEnd');

      await setup(page);
      const beforePinch = await pose(page);
      await touch('touchStart', [[125, 590], [247, 590]]);
      for (const y of [584, 578, 570, 558, 550]) {
        await touch('touchMove', [[125, y], [247, y]]);
        await flush(page);
      }
      const beforeSpread = await pose(page);
      assert.ok(beforeSpread.pitch < beforePinch.pitch - 4);
      for (const dx of [5, 15, 30, 45]) {
        await touch('touchMove', [[125 - dx, 550], [247 + dx, 550]]);
        await flush(page);
      }
      const afterSpread = await pose(page);
      nearly(afterSpread.dist / beforeSpread.dist, 122 / 212);
      nearly(afterSpread.pitch, beforeSpread.pitch);
      await touch('touchEnd');

      await setup(page, 3);
      const horizon = await pose(page);
      await touch('touchStart', [[175, 155]]);
      await touch('touchMove', [[183, 148]]);
      const fallback = await pose(page);
      await touch('touchEnd');
      const range = delta(horizon.target, fallback.target);
      assert.ok(range > 0 && range < horizon.dist * 0.04, `Horizon pan moved ${range} m`);
      console.log(hash, 'tilt, finger lift and horizon pan', range.toFixed(2) + ' m');

      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForFunction(() => window.__adf.scene.camera.aspect > 2, null, opts);
      await setup(page);
      const wide = await pose(page);
      await touch('touchStart', [[420, 252]]);
      await touch('touchMove', [[450, 241]]);
      await touch('touchEnd');
      const moved = await pose(page);
      nearly(wide.aspect, 844 / 390);
      nearly(wide.yaw, moved.yaw);
      assert.ok(delta(wide.target, moved.target) > 1);
      console.log(hash, 'landscape resize and touch drag');
    } finally { await page.close(); }
  }
}

async function projectGround(page, x, y, anchor) {
  return page.evaluate(({ x, y, anchor }) => {
    const { scene } = window.__adf, { camera, terrain } = scene;
    camera.updateMatrixWorld();
    const out = camera.position.clone();
    if (anchor) {
      out.fromArray(anchor).project(camera);
      return Math.hypot((out.x + 1) * innerWidth / 2 - x, (1 - out.y) * innerHeight / 2 - y);
    }
    const eye = camera.position;
    const dir = out.set(x / innerWidth * 2 - 1, 1 - y / innerHeight * 2, 0.5).unproject(camera).sub(eye).normalize();
    const sample = eye.clone();
    let a = 0, b = (scene.orbit?.dist ?? scene.debug.orbit.dist) * 4;
    for (let i = 0; i < 35; i++) {
      const mid = (a + b) / 2;
      sample.copy(eye).addScaledVector(dir, mid);
      if (sample.y > (terrain?.heightApprox(sample.x, sample.z) ?? 0)) a = mid;
      else b = mid;
    }
    return sample.toArray();
  }, { x, y, anchor });
}

async function mouseGestures() {
  for (const hash of ['#/mars/korolev?look=old', '#/starbase']) {
    const page = await browser.newPage(desktop);
    try {
      if (hash === '#/starbase') await starbaseFixture(page);
      await visit(page, hash);
      await setup(page);
      const { mouse, keyboard } = page;
      const x = 540, y = 435;
      let anchor = await projectGround(page, x, y);
      const initial = await pose(page);
      await mouse.move(x, y);
      await mouse.down();
      await mouse.move(x + 32, y - 25, { steps: 5 });
      await mouse.up();
      const dragged = await pose(page);
      nearly(dragged.yaw, initial.yaw);
      nearly(dragged.pitch, initial.pitch);
      nearly(await projectGround(page, x + 32, y - 25, anchor), 0, 2);
      anchor = await projectGround(page, x + 32, y - 25);
      await mouse.wheel(0, -150);
      await page.waitForFunction((dist) => {
        const s = window.__adf.scene;
        return (s.orbit?.dist ?? s.debug.orbit.dist) < dist;
      }, dragged.dist, opts);
      const zoomed = await pose(page);
      nearly(await projectGround(page, x + 32, y - 25, anchor), 0, 2);
      await mouse.down({ button: 'right' });
      await mouse.move(x + 5, y - 9, { steps: 4 });
      await mouse.up({ button: 'right' });
      const right = await pose(page);
      assert.ok(Math.abs(right.yaw - zoomed.yaw) > 2 && right.pitch > zoomed.pitch);
      nearly(delta(right.target, zoomed.target), 0);
      await keyboard.down('Shift');
      await mouse.down();
      await mouse.move(x - 25, y + 7, { steps: 4 });
      await mouse.up();
      await keyboard.up('Shift');
      const shift = await pose(page);
      assert.ok(Math.abs(shift.yaw - right.yaw) > 2 && shift.pitch > right.pitch);
      nearly(delta(shift.target, right.target), 0);
      await keyboard.down('ArrowUp');
      await frames(page, 5);
      await keyboard.up('ArrowUp');
      assert.ok(delta((await pose(page)).target, shift.target) > 1);
      console.log(hash, 'mouse grab, wheel, right/shift orbit and keyboard');
    } finally { await page.close(); }
  }
}

async function marsTaps() {
  const { page, touch } = await touchSetup('#/mars/jezero?look=old');
  try {
    await page.locator('.hud .br').getByRole('button', { name: 'LANDING' }).tap(opts);
    assert.equal(await page.evaluate(() => window.__adf.scene.orbit.goal?.place), 'landing');
    await frames(page, 65);
    assert.equal(await page.evaluate(() => window.__adf.scene.orbit.place), 'landing');
    await page.locator('.hud .br').getByRole('button', { name: 'BASE' }).tap(opts);
    await frames(page, 65);
    assert.equal(await page.evaluate(() => window.__adf.scene.orbit.place), 'base');
    const marker = await page.evaluate(() => {
      const { scene } = window.__adf, { camera, markers } = scene;
      for (const p of markers.shown) {
        const v = camera.position.clone().set(p.x, p.y1 - 2, p.z).project(camera);
        const x = (v.x + 1) * innerWidth / 2, y = (1 - v.y) * innerHeight / 2;
        if (v.z > 1 || x < 15 || x > innerWidth - 5 || y < 85 || y > innerHeight - 85) continue;
        if (markers.pick(x, y, innerWidth, innerHeight, camera) !== p.name || scene.machines.pick(v, camera)) continue;
        return { x, y, name: p.name };
      }
      return null;
    });
    assert.ok(marker, 'No unobstructed site marker');
    await page.touchscreen.tap(marker.x, marker.y);
    assert.equal(await page.evaluate(() => window.__adf.scene.orbit.goal?.place), marker.name);
    console.log('Jezero HUD place tour, home action and marker tap');

    await page.evaluate(() => window.__adf.scene.show('pavers'));
    await page.evaluate(() => window.__adf.scene.machines.built);
    const visibleMachine = () => page.evaluate(() => {
      const { scene } = window.__adf, { camera, machines } = scene;
      camera.updateMatrixWorld();
      for (const m of machines.list) {
        const p = m.at.clone().setY(m.y + 1.2).project(camera);
        if (p.z >= 1 || Math.abs(p.x) > 0.85 || Math.abs(p.y) > 0.68) continue;
        const x = Math.round((p.x + 1) * innerWidth / 2), y = Math.round((1 - p.y) * innerHeight / 2);
        const pickAt = (sx) => machines.pick({ x: sx * 2 / innerWidth - 1, y: 1 - y * 2 / innerHeight }, camera);
        if (pickAt(x) === m && pickAt(x + 3) === m) return { x, y, key: m.key };
      }
      return null;
    });
    let machine;
    for (let i = 0; i < 22 && !machine; i++) {
      await frames(page, 5);
      machine = await visibleMachine();
      if (!machine) await page.waitForTimeout(150);
    }
    const state = await page.evaluate(() => ({
      stats: { ...window.__adf.scene.machines.stats }, terrain: window.__adf.scene.terrain.model.version,
    }));
    assert.ok(machine, 'No live tappable machine ' + JSON.stringify(state));
    await page.evaluate(() => {
      const { machines } = window.__adf.scene;
      const follow = machines.follow;
      machines.follow = (machine) => {
        window.followedMachine = machine?.key ?? null;
        return follow(machine);
      };
    });
    const followed = async () => page.evaluate((key) => {
      const { orbit, machines } = window.__adf.scene;
      const m = machines.list.find((m) => m.key === key);
      // The machine advances after the camera reads its position each frame.
      return orbit.dist <= 70 && Math.hypot(orbit.tx - m.x, orbit.tz - m.z) < 2;
    }, machine.key);
    await touch('touchStart', [[machine.x, machine.y]]);
    await page.waitForTimeout(480);
    await touch('touchEnd');
    await frames(page);
    assert.ok(!(await followed()), 'A long press counted as a tap');
    machine = await visibleMachine();
    assert.ok(machine, 'No live machine after long-press test');
    await touch('touchStart', [[machine.x, machine.y]]);
    await touch('touchMove', [[machine.x + 3, machine.y]]);
    await touch('touchEnd');
    await frames(page);
    assert.ok(await followed(), 'The tap did not lock the target to the machine');
    const before = await pose(page);
    await touch('touchStart', [[175, 475]]);
    await touch('touchMove', [[201, 487]]);
    await touch('touchEnd');
    await frames(page);
    assert.ok(await followed(), 'Touch orbit lost the machine');
    const after = await pose(page);
    const yaw = ((after.yaw - before.yaw + 540) % 360) - 180;
    assert.ok(yaw > 5 && after.pitch > before.pitch);
    const followedKey = () => page.evaluate(() => window.followedMachine);
    for (const button of ['right', 'left']) {
      assert.equal(await followedKey(), machine.key);
      if (button === 'left') await page.keyboard.down('Shift');
      await page.mouse.move(175, 475);
      await page.mouse.down({ button });
      await page.mouse.move(205, 475);
      await page.mouse.up({ button });
      if (button === 'left') await page.keyboard.up('Shift');
      assert.equal(await followedKey(), null, button === 'left' ? 'Shift drag did not leave follow' : 'Right drag did not leave follow');
      if (button === 'right') {
        machine = await visibleMachine();
        assert.ok(machine, 'No live machine to follow again');
        await page.touchscreen.tap(machine.x, machine.y);
        await frames(page);
      }
    }
    console.log('Jezero machine tap and locked one-finger orbit', machine.key);
  } finally { await page.close(); }
}

async function factoryTap() {
  const { page, touch } = await touchSetup('#/starbase');
  try {
    const points = await page.evaluate(() => {
      const { debug, camera } = window.__adf.scene;
      camera.updateMatrixWorld();
      return debug.factoryTarget.children.map((mesh) => {
        const p = mesh.getWorldPosition(camera.position.clone()).project(camera);
        return [(p.x + 1) * innerWidth / 2, (1 - p.y) * innerHeight / 2];
      });
    });
    await page.touchscreen.tap(...points[1]);
    await page.waitForFunction(() => window.__adf.ready && window.__adf.route?.name === 'factory', null, opts);

    await visit(page, '#/starbase');
    const factory = page.locator('.hud .br').getByRole('button', { name: 'FACTORY' });
    const box = await factory.boundingBox();
    assert.ok(box);
    const button = [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), 1];
    await setup(page);
    await touch('touchStart', [[100, 650]]);
    await touch('touchMove', [[115, 665]]);
    const before = await pose(page);
    await touch('touchStart', [[115, 665], button]);
    await touch('touchMove', [[65, 665], button]);
    await flush(page);
    assert.ok((await pose(page)).dist < before.dist * 0.92, 'A finger on FACTORY did not join the pinch');
    await touch('touchEnd', [button]);
    await touch('touchEnd');
    await flush(page);
    assert.equal(await page.evaluate(() => location.hash), '#/starbase', 'Pinch released on FACTORY opened it');

    await factory.tap(opts);
    await page.waitForFunction(() => window.__adf.ready && window.__adf.route?.name === 'factory', null, opts);
    console.log('Starbase building and HUD opened Factory. HUD contact also joined the pinch.');
  } finally { await page.close(); }
}

async function testRange() {
  const hash = '#/mars/jezero?file=/content/season0/starter-buggy.json&look=old';
  const { page, touch } = await touchSetup(hash);
  try {
    const position = () => page.evaluate(() => window.__adf.scene.rover.object.position.toArray());
    const start = await position();
    await touch('touchStart', [[96, 570]]);
    await touch('touchMove', [[96, 496]]);
    await frames(page, 20);
    await touch('touchEnd');
    const driven = await position();
    assert.ok(delta(start, driven) > 0.6, 'Touch stick did not drive the rover');
    await page.keyboard.down('w');
    await frames(page, 15);
    await page.keyboard.up('w');
    assert.ok(delta(driven, await position()) > 0.6, 'Keyboard did not drive the rover');
    const before = await page.evaluate(() => window.__adf.scene.camera.quaternion.toArray());
    await touch('touchStart', [[275, 550]]);
    await touch('touchMove', [[305, 530]]);
    await touch('touchEnd');
    await frames(page, 8);
    const after = await page.evaluate(() => window.__adf.scene.camera.quaternion.toArray());
    assert.ok(delta(before, after) > 0.01, 'Right-side touch did not orbit the rover');
    console.log('Jezero test range, touch stick, keyboard and rover camera');
  } finally { await page.close(); }
}

async function descent(body, site) {
  const hash = body === 'mars' ? '#/mars/' + site + '?look=old' : '#/' + site;
  const page = await browser.newPage(mobile);
  try {
    if (site === 'starbase') await starbaseFixture(page);
    await visit(page, '#/space/' + body + (body === 'mars' ? '?look=old' : ''));
    const step = (seconds) => page.evaluate((seconds) => window.__adf.flight.step(seconds), seconds);
    const marker = page.locator(`[data-target="${site}"]`);
    for (let i = 0; i < 40 && !(await marker.isVisible()); i++) await step(0.5);
    await marker.tap(opts);
    await page.waitForFunction(() => window.__adf.flight.phase === 'dive', null, opts);
    await page.waitForFunction(() => window.__adf.flight.prepared, null, opts);
    const phases = [];
    for (let i = 0; i < 35; i++) {
      const phase = await page.evaluate(() => window.__adf.flight.phase);
      phases.push(phase);
      if (!phase) break;
      await step(0.35);
    }
    await ready(page, hash);
    assert.ok(phases.includes('blend') && phases.includes('settle'), JSON.stringify(phases));
    const before = await pose(page);
    const touch = contacts(await page.context().newCDPSession(page));
    await touch('touchStart', [[192, 582]]);
    await touch('touchMove', [[221, 577]]);
    await touch('touchEnd');
    const landed = await pose(page);
    nearly(landed.yaw, before.yaw);
    assert.ok(delta(landed.target, before.target) > 0.5);
    console.log(site, 'orbital dive, blend, ground arrival and drag');
  } finally { await page.close(); }
}

const cases = {
  touch: touchGestures, mouse: mouseGestures, marsTaps, factoryTap, testRange,
  marsDescent: () => descent('mars', 'jezero'), starbaseDescent: () => descent('earth', 'starbase'),
};
let failures = 0;
try {
  for (const [name, test] of Object.entries(cases)) {
    if (!run(name)) continue;
    try { await test(); }
    catch (error) { failures++; console.error(name, error); }
  }
} finally {
  await browser.close();
}
if (failures) process.exitCode = 1;
