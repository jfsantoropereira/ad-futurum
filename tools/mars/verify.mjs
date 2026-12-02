// Run against a Mars dev server: node tools/mars/verify.mjs <url> <screenshot-dir>
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { sunAtSite } from '../../shared/marstime.js';

const [url, output] = process.argv.slice(2);
assert.ok(url && output, 'Expected the server URL and screenshot directory');
await mkdir(output, { recursive: true });

const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const sites = {
  jezero: [18.4447, 77.4508],
  korolev: [72.3653, 165.3487],
};
const modes = {
  desktop: { viewport: { width: 1280, height: 800 } },
  portrait: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  landscape: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};
const issues = [];
const ready = (page, hash) => page.waitForFunction((target) => (
  window.__adf?.ready && window.__adf.route.hash === target
), hash, { polling: 100, timeout: 120000 });
async function go(page, hash) {
  await page.evaluate((target) => window.__adf.nav(target), hash);
  await ready(page, hash);
}
async function open(mode) {
  const page = await browser.newPage(modes[mode]);
  page.on('pageerror', (error) => {
    if (error.message !== 'WebSocket closed without opened.') issues.push(error.message);
  });
  page.on('console', (message) => {
    if (/flatShading|THREE.WebGLProgram|Rover physics unavailable/.test(message.text())) issues.push(message.text());
  });
  const hash = '#/mars/jezero';
  await page.goto(new URL(hash, url).href);
  await ready(page, hash);
  await page.evaluate(() => window.__adf.renderer.setAnimationLoop(null));
  return page;
}
function timeOfDay(site, hours) {
  let date = Date.parse('2026-11-26T00:00:00Z');
  for (let i = 0; i < 3; i++) {
    const { ltst } = sunAtSite(...sites[site], date);
    date += ((hours - ltst + 36) % 24 - 12) * 1.0274912517 * 3600e3;
  }
  return date;
}
async function render(page, time) {
  return page.evaluate((date) => {
    const { scene, renderer } = window.__adf;
    scene.state.timeOverride = date;
    scene.update(1);
    renderer.render(scene.scene, scene.camera);
    return scene.scene.children.find((object) => object.isDirectionalLight).intensity;
  }, time);
}
async function screenshot(page, name) {
  await page.screenshot({ path: join(output, name + '.png'), timeout: 60000 });
  console.log(name);
}
async function hold(page, pattern) {
  let release, started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route(pattern, async (route) => {
    started();
    await gate;
    await route.continue();
  }, { times: 1 });
  return { waiting, release };
}

try {
  for (const mode of Object.keys(modes)) {
    const page = await open(mode);
    for (const site of Object.keys(sites)) {
      if (site !== 'jezero') await go(page, '#/mars/' + site);
      for (const [label, hours] of [['day', 12], ['night', 0]]) {
        const intensity = await render(page, timeOfDay(site, hours));
        if (label === 'day') assert.ok(intensity > 0);
        else assert.equal(intensity, 0);
        await screenshot(page, `${site}-${mode}-${label}`);
      }
    }
    if (mode === 'portrait') {
      for (const site of Object.keys(sites)) {
        const hash = `#/mars/${site}?file=/content/season0/pathfinder-rover.json`;
        await go(page, hash);
        assert.equal(await page.evaluate(() => window.__adf.scene.rover.object.position.length() < 2), true);
        const dig = page.getByRole('button', { name: 'DIG', exact: true });
        await dig.tap();
        assert.equal(await dig.getAttribute('aria-pressed'), 'true');
        for (const [label, hours] of [['day', 12], ['night', 0]]) {
          await render(page, timeOfDay(site, hours));
          assert.equal(await page.locator('body').evaluate((el) => el.classList.contains('theme-light')), label === 'day');
          await screenshot(page, `${site}-dig-${label}`);
        }
      }
    }
    await page.close();
  }

  const page = await open('desktop');
  let holdRequest = await hold(page, '**/mars/korolev.bin');
  await page.evaluate(() => {
    window.marsForCheck = window.__adf.scene;
    window.__adf.nav('#/mars/korolev');
  });
  await holdRequest.waiting;
  await go(page, '#/space/mars');
  const spaceHud = await page.locator('.hud').innerText();
  let response = page.waitForResponse('**/mars/korolev.bin');
  holdRequest.release();
  await response;
  await page.waitForTimeout(350);
  assert.equal(await page.locator('.hud').innerText(), spaceHud);
  assert.equal(await page.evaluate(() => window.marsForCheck.terrain), null);

  await go(page, '#/mars/korolev');
  const buggy = '/content/season0/starter-buggy.json';
  holdRequest = await hold(page, '**/content/season0/starter-buggy.json');
  await page.evaluate((file) => window.__adf.nav('#/mars/korolev?file=' + file), buggy);
  await holdRequest.waiting;
  await go(page, '#/mars/jezero');
  response = page.waitForResponse('**/content/season0/starter-buggy.json');
  holdRequest.release();
  await response;
  await page.waitForTimeout(350);
  assert.equal(await page.locator('.hud .crumb b').innerText(), 'MARS / JEZERO');
  assert.equal(await page.evaluate(() => window.__adf.scene.rover), null);

  const requests = [];
  page.on('request', (request) => requests.push(new URL(request.url())));
  await page.route('**/content/redirect.json', (route) => route.fulfill({ status: 302, headers: { location: '/outside-mars-test.json' } }));
  for (const file of ['https://example.com/offsite.json', '//example.com/offsite.json', '/content/../outside-mars-test.json',
    '/content/%2e%2e%2foutside-mars-test.json', '/content/redirect.json', '/content/season0/site-jezero.json']) {
    await go(page, '#/mars/jezero?file=' + encodeURIComponent(file));
    assert.equal(await page.evaluate(() => window.__adf.scene.rover), null, file);
  }
  assert.ok(!requests.some((request) => request.hostname === 'example.com' || request.pathname.endsWith('/outside-mars-test.json')));
  console.log('Delayed terrain and design responses, and file restrictions passed');

  const hash = '#/mars/jezero?file=/content/season0/pathfinder-rover.json';
  await go(page, hash);
  await render(page, timeOfDay('jezero', 0));
  const telemetry = await page.evaluate(() => {
    const { rover } = window.__adf.scene;
    const start = rover.state.battery_Wh;
    const step = 1 / 60;
    const chargeText = () => [...document.querySelectorAll('.hud .stat')]
      .find((row) => row.firstChild.textContent === 'CHARGE').lastChild.textContent;
    function drive(seconds) {
      let distance = 0, work = 0;
      for (let i = 0; i < seconds / step; i++) {
        const { x, z } = rover.state;
        rover.update(step);
        distance += Math.hypot(rover.state.x - x, rover.state.z - z);
        work += rover.state.power_W * step;
      }
      return { distance, work, charge: rover.state.battery_Wh, load: rover.state.hopper_kg, hud: chargeText() };
    }
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    const driven = drive(12);
    document.querySelector('.hud .br button').click();
    const dug = drive(16);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
    return { start, driven, dug };
  });
  assert.ok(telemetry.driven.distance > 15 && telemetry.dug.load > 100, JSON.stringify(telemetry));
  assert.ok(Math.abs((telemetry.start - telemetry.dug.charge) * 3600 - telemetry.driven.work - telemetry.dug.work) < 0.1);
  assert.match(telemetry.driven.hud, /^99\.9[1-9]%$/);
  console.log('Jezero battery and digging', JSON.stringify(telemetry));
  await page.close();
  assert.deepEqual(issues, []);
} finally {
  await browser.close();
}
