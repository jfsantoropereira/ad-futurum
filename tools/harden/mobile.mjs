import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const origin = 'http://127.0.0.1:4480';
const out = process.argv[2] ?? '/tmp/adf-r3/harden/mobile';
await mkdir(out, { recursive: true });
const design = JSON.parse(await readFile(new URL('../../content/season0/pathfinder-rover.json', import.meta.url)));
design.name = 'Mobile rover ' + Date.now().toString(36);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-webgl'] });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(120000);
  const errors = [];
  page.on('pageerror', (error) => {
    // Vite's development HMR client tries a WebSocket even with HMR disabled.
    if (error.message !== 'WebSocket closed without opened.') errors.push(error.message);
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const response = (path, method) => page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === method);
  const ready = (name) => page.waitForFunction((name) => window.__adf?.ready && window.__adf.route?.name === name, name);
  const shot = (name) => page.screenshot({ path: out + '/' + name + '.png' });
  const go = async (hash, name) => {
    await page.evaluate((hash) => window.__adf.nav(hash), hash);
    await ready(name);
  };
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Callsign').fill('Mobile ' + Date.now().toString(36));
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  const signup = response('/api/auth/signup', 'POST');
  await button('Create').tap();
  assert.equal((await signup).status(), 201);
  await page.waitForFunction(() => !!window.__adf?.session.player);
  await go('#/factory', 'factory');
  await button('Paste').tap();
  await page.locator('textarea').fill(JSON.stringify(design));
  const save = response('/api/designs', 'POST');
  await button('Save').tap();
  const saved = await save;
  assert.equal(saved.status(), 200);
  const { id } = await saved.json();
  await page.waitForFunction((id) => window.__adf.scene?.test.state().design === id, id);
  await shot('01-design');
  const load = response('/api/manifest/items', 'POST');
  await page.getByRole('button', { name: /^load(?: |$)/i }).first().tap();
  const loaded = await load;
  assert.equal(loaded.status(), 200);
  const manifest = await loaded.json();
  assert.ok(manifest.fits && manifest.items.some((item) => item.design_id === id));
  await button('Ship').tap();
  await page.waitForFunction(() => window.__adf.scene.test.state().focus === 'ship');
  await page.waitForTimeout(1800);
  await shot('02-loaded');
  await go('#/mars/jezero?test=' + id, 'mars');
  await page.waitForFunction(() => !!window.__adf.scene?.rover);
  await shot('03-draft-test');
  let refused = 0, snapshots = 0;
  await page.route('**/api/sites/jezero/events?**', (route) => {
    refused++;
    return route.fulfill({ status: 503, json: { error: 'streams_full' } });
  });
  page.on('response', (r) => { if (r.ok() && r.url().includes('/api/sites/jezero/snapshot?')) snapshots++; });
  await go('#/mars/jezero', 'mars');
  await page.waitForFunction(() => window.__adf.scene?.machines?.stats.state === 'polling');
  await page.evaluate(() => window.__adf.scene.show('quarry'));
  const positions = () => page.evaluate(() => Object.fromEntries(window.__adf.scene.machines.list.filter((m) => m.known).map((m) => [m.id, [m.x, m.z]])));
  const before = await positions();
  for (let i = 0; snapshots < 2 && i < 15; i++) await page.waitForTimeout(1000);
  const after = await positions();
  const moving = Object.entries(after).filter(([id, pos]) => before[id] && Math.hypot(...pos.map((v, i) => v - before[id][i])) > 0.1);
  assert.ok(refused && snapshots >= 2 && moving.length, JSON.stringify({ refused, snapshots, moving, before, after }));
  await shot('04-jezero-polling');
  assert.deepEqual(errors, []);
  const spectator = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  const hidden = spectator.waitForResponse((r) => new URL(r.url()).pathname === '/api/designs/' + id);
  await spectator.goto(origin + '/render.html?id=' + id);
  assert.equal((await hidden).status(), 404);
  await spectator.waitForFunction(() => window.__ready === true);
  assert.equal(await spectator.evaluate(() => window.__error), 'design not found');
  console.log(JSON.stringify({ design: id, loaded: manifest.items.length, refused, snapshots, moving: moving.length, draftRender: 404 }));
} finally {
  await browser.close();
}
