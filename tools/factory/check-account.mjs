#!/usr/bin/env node
// Browser account, provider and cargo flows against an isolated dev server.
//   ADF_LIVE_COPY=/tmp/adf-r2/merge-data/live-copy node tools/factory/check-account.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../../server/index.js';
import { makeKey } from '../../server/auth.js';
import { launch, PASSWORD, step, tapButton, until } from './lib.mjs';

const parent = process.env.DATA_DIR || '/tmp/adf-r2/merge-data';
const out = process.env.OUT || '/tmp/adf-r2/account-shots';
const fontDir = fileURLToPath(new URL('../../node_modules/@fontsource/ibm-plex-mono/files/', import.meta.url));
await mkdir(parent, { recursive: true });
await mkdir(out, { recursive: true });
const dataDir = await mkdtemp(join(parent, 'account-browser-'));
const oldKey = makeKey();
const old = { id: randomUUID(), name: 'Old Pilot' };
const database = join(dataDir, 'adf.db');
if (process.env.ADF_LIVE_COPY) {
  for (const suffix of ['', '-wal', '-shm']) {
    try { await copyFile(join(process.env.ADF_LIVE_COPY, 'adf.db' + suffix), database + suffix); }
    catch (err) { if (!suffix || err.code !== 'ENOENT') throw err; }
  }
}
const db = new DatabaseSync(database);
db.exec(`CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  key_hash TEXT UNIQUE, balance_J REAL NOT NULL, site TEXT NOT NULL, has_ship INTEGER NOT NULL
) STRICT`);
db.prepare("INSERT INTO players (id, name, key_hash, balance_J, site, has_ship) VALUES (?, ?, ?, 0, 'jezero', 1)").run(old.id, old.name, oldKey.keyHash);
db.close();

// Real app OAuth endpoints with a local substitute for GitHub's consent,
// token and profile endpoints.
let consent;
const profiles = {
  scout: { id: 101, login: 'orbital-scout' },
  pilot: { id: 102, login: 'red-pilot' },
};
const providerFetch = async (url, options) => {
  if (url.endsWith('/access_token')) {
    const code = options.body.get('code');
    assert.equal(options.body.get('client_id'), 'browser-test');
    assert.equal(options.body.get('code_verifier').length, 43);
    return Response.json({ access_token: code });
  }
  assert.equal(url, 'https://api.github.com/user');
  return Response.json(profiles[options.headers.Authorization.slice('Bearer '.length)]);
};
const server = await startServer({
  port: 0, dev: true, dataDir, providerFetch,
  env: { ADF_GITHUB_CLIENT_ID: 'browser-test', ADF_GITHUB_CLIENT_SECRET: 'browser-test-secret' },
});
const base = `http://localhost:${server.port}`;
let browser;

async function api(path, { token, method = 'GET', body, status = 200 } = {}) {
  const response = await fetch(base + '/api/' + path, {
    method,
    headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  assert.equal(response.status, status, data?.error || path);
  return data;
}
const persisted = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('adf.session')));
const state = (page) => page.evaluate(() => window.__adf.scene.test.state());
const buttons = (page) => page.locator('.login');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const nameField = (page) => page.getByLabel('Callsign', { exact: true });
const passwordField = (page) => page.getByLabel('Password', { exact: true });
const expectShown = (locator) => locator.waitFor({ state: 'visible' });
const expectHidden = (locator) => locator.waitFor({ state: 'hidden' });
const status = (page, label) => buttons(page).getByRole('status').getByText(label, { exact: true });
const ready = (page, route) => until(page, (route) => window.__adf?.ready && window.__adf.route.name === route, route, 90000);

async function makePage({ width = 390, height = 844, mobile = true, auth, providers = false, clipboard = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
  if (clipboard) await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  if (auth) await ctx.addInitScript((value) => {
    if (!sessionStorage.getItem('test.seeded')) {
      localStorage.setItem('adf.session', JSON.stringify(value));
      sessionStorage.setItem('test.seeded', '1');
    }
  }, auth);
  const page = await ctx.newPage();
  // Staging has a symlinked node_modules outside Vite's dev allow-list.
  await ctx.route(/\/ibm-plex-mono-latin-(400|500)-normal\.woff2$/, (route) => (
    route.fulfill({ path: join(fontDir, new URL(route.request().url()).pathname.split('/').pop()), contentType: 'font/woff2' })
  ));
  if (providers) {
    await page.route('https://github.com/login/oauth/authorize?**', (route) => {
      const request = new URL(route.request().url());
      const back = new URL(request.searchParams.get('redirect_uri'));
      back.searchParams.set('state', request.searchParams.get('state'));
      back.searchParams.set('code', consent);
      return route.fulfill({ status: 302, headers: { location: back.href } });
    });
  } else {
    await ctx.route('**/api/auth/providers', (route) => route.fulfill({
      json: { providers: ['x', 'github', 'google'].map((id) => ({ id, on: false })) },
    }));
  }
  const errors = [];
  page.on('pageerror', (error) => { if (error.message !== 'WebSocket closed without opened.') errors.push(error.message); });
  return { page, ctx, errors };
}

async function shot(page, path, factory = false) {
  if (await buttons(page).count()) {
    await until(page, () => getComputedStyle(document.querySelector('.hud')).opacity === '0');
  }
  await page.evaluate(() => {
    document.activeElement?.blur();
    window.__adf.flight.pause();
    return document.fonts.ready;
  });
  if (factory) await step(page);
  else await page.evaluate(() => window.__adf.flight.step());
  await page.screenshot({ path: join(out, path + '.png'), caret: 'hide' });
}

async function goto(page, hash = '', route = 'space') {
  await page.goto(base + '/' + hash, { timeout: 90000 });
  await ready(page, route);
}

async function entries(token, ship) {
  return (await api(`manifest?ship=${ship}`, { token })).items.map(({ qty }) => qty);
}

try {
  browser = await launch();
  const pup = (await api('designs?published=1')).designs.find(({ name }) => name === 'Pup').id;
  const factory = '#/factory/' + pup;

  const portrait = await makePage({ clipboard: true });
  const p = portrait.page;
  await goto(p);
  await expectShown(passwordField(p));
  assert.equal(await nameField(p).inputValue(), '');
  assert.equal(await nameField(p).getAttribute('autocomplete'), 'username');
  assert.equal(await passwordField(p).getAttribute('placeholder'), 'Password 10+');
  assert.equal(await passwordField(p).getAttribute('autocomplete'), 'current-password');
  await expectShown(button(p, 'Create'));
  assert.equal(await button(p, 'GitHub').count(), 0);
  await shot(p, 'phone-01-opening');
  await tapButton(p, 'Enter');
  await expectShown(status(p, 'Callsign'));
  await shot(p, 'phone-01a-callsign');
  await nameField(p).fill('Ares');
  await tapButton(p, 'Create');
  assert.equal(await passwordField(p).getAttribute('autocomplete'), 'new-password');
  await expectShown(status(p, 'Password'));
  await shot(p, 'phone-01b-password');
  const watch = await portrait.ctx.newPage();
  await goto(watch);
  await tapButton(watch, 'Spectate');
  await expectHidden(buttons(watch));
  assert.equal(await persisted(watch), null);
  await watch.close();

  await api('auth/signup', { method: 'POST', body: { name: 'Red Pilot', password: PASSWORD }, status: 201 });
  await nameField(p).fill('Red Pilot');
  await passwordField(p).fill('incorrect pass');
  await passwordField(p).press('Enter');
  await expectShown(status(p, 'Wrong'));
  assert.equal(await passwordField(p).inputValue(), 'incorrect pass');
  await shot(p, 'phone-02-wrong');
  await tapButton(p, 'Create');
  await expectShown(status(p, 'Taken'));
  assert.equal(await nameField(p).inputValue(), 'Red Pilot');
  await shot(p, 'phone-03-taken');
  await nameField(p).fill('Ares');
  await passwordField(p).fill('short');
  await tapButton(p, 'Create');
  await expectShown(status(p, 'Short'));
  await shot(p, 'phone-03a-short');
  await nameField(p).fill('x');
  await passwordField(p).fill(PASSWORD);
  await tapButton(p, 'Create');
  await expectShown(status(p, 'Bad callsign'));
  await shot(p, 'phone-03b-bad-callsign');
  await nameField(p).fill('Ares');
  await p.route('**/api/auth/signup', (route) => route.fulfill({
    status: 429, headers: { 'Retry-After': '2' }, json: { error: 'rate_limit' },
  }));
  await tapButton(p, 'Create');
  await expectShown(status(p, 'Wait 2 s'));
  await shot(p, 'phone-03c-wait');
  await p.unroute('**/api/auth/signup');
  await p.route('**/api/auth/signup', (route) => route.abort());
  await tapButton(p, 'Create');
  await expectShown(status(p, 'Offline'));
  await shot(p, 'phone-03d-offline');
  await p.unroute('**/api/auth/signup');
  await p.route('**/api/auth/signup', (route) => route.fulfill({ status: 429, json: { error: 'signup_full' } }));
  await tapButton(p, 'Create');
  await expectShown(status(p, 'Signup full'));
  await shot(p, 'phone-03e-signup-full');
  await p.unroute('**/api/auth/signup');
  await passwordField(p).fill('different input');
  await passwordField(p).fill(PASSWORD);
  await shot(p, 'phone-04-create');
  await tapButton(p, 'Create');
  await expectHidden(buttons(p));
  await p.evaluate(() => window.__adf.flight.step(4.5));
  const created = await persisted(p);
  assert.equal(created.player.name, 'Ares');
  assert.match(created.token, /^adfs_/);
  assert.equal((await api('ships', { token: created.token })).ships.length, 1);
  await tapButton(p, 'Ares');
  await shot(p, 'phone-04a-account');
  await tapButton(p, 'Sign out');
  await expectHidden(buttons(p));
  assert.equal(await persisted(p), null);
  await api('me', { token: created.token, status: 401 });
  await tapButton(p, 'Sign in');
  await nameField(p).fill('  ARES   ');
  await passwordField(p).fill(PASSWORD);
  await tapButton(p, 'Enter');
  await expectHidden(buttons(p));
  const signed = await persisted(p);
  assert.equal(signed.player.id, created.player.id);
  assert.notEqual(signed.token, created.token);
  console.log('PASS spectate, wrong password, taken callsign, create, sign out and sign back in');

  const legacy = await makePage({ auth: { token: oldKey.token, player: old } });
  let fault = 'slow', replacementFault = null;
  const faults = ['aborted', 'truncated', 'server error', 'slow', 'unauthorized', 'empty'];
  await legacy.ctx.route('**/api/me', async (route) => {
    const old = route.request().headers().authorization?.endsWith(oldKey.token);
    const bad = old ? fault : replacementFault;
    if (bad === 'aborted') return route.abort();
    if (bad === 'truncated') return route.fulfill({ contentType: 'application/json', body: '{"player":' });
    if (bad === 'server error') return route.fulfill({ status: 500, json: { error: 'server_error' } });
    if (bad === 'unauthorized') return route.fulfill({ status: 401, json: { error: 'auth_required' } });
    if (bad === 'empty') return route.fulfill({ json: {} });
    if (bad === 'slow') {
      await new Promise((done) => setTimeout(done, 5500));
      return route.continue().catch(() => {});
    }
    return route.continue();
  });
  const verifyLegacy = async (visible) => {
    const state = await persisted(legacy.page);
    assert.equal(state.token, oldKey.token);
    assert.equal(await legacy.page.evaluate(() => window.__adf.session.legacy), true);
    await expectHidden(button(legacy.page, 'Sign out'));
    if (visible) await expectShown(button(legacy.page, 'Set password'));
  };
  const refreshLegacy = () => legacy.page.evaluate(() => window.__adf.session.refresh());
  await goto(legacy.page);
  assert.equal((await api('me', { token: oldKey.token })).auth, 'legacy');
  await verifyLegacy(true);
  await shot(legacy.page, 'phone-05-legacy');
  const username = legacy.page.locator('.login input[autocomplete=username]');
  assert.equal(await username.inputValue(), old.name);
  await expectHidden(username);
  assert.equal(await passwordField(legacy.page).getAttribute('autocomplete'), 'new-password');
  for (const bad of faults) {
    fault = bad;
    await refreshLegacy();
    await verifyLegacy(true);
  }
  await legacy.page.locator('.login').evaluate((view) => { view.blur(); document.body.focus(); });
  await legacy.page.keyboard.press('Escape');
  await expectHidden(buttons(legacy.page));
  fault = 'slow';
  await legacy.page.reload({ timeout: 90000 });
  await ready(legacy.page, 'space');
  await expectHidden(buttons(legacy.page));
  for (const bad of faults) {
    fault = bad;
    await refreshLegacy();
    await verifyLegacy(false);
    await tapButton(legacy.page, old.name);
    await verifyLegacy(true);
    await legacy.page.keyboard.press('Escape');
    await expectHidden(buttons(legacy.page));
  }
  fault = null;
  await tapButton(legacy.page, old.name);
  await expectShown(button(legacy.page, 'Set password'));
  await expectHidden(button(legacy.page, 'Sign out'));
  await passwordField(legacy.page).fill('short');
  await passwordField(legacy.page).press('Enter');
  await expectShown(status(legacy.page, 'Short'));
  await shot(legacy.page, 'phone-05a-legacy-short');
  replacementFault = 'truncated';
  await passwordField(legacy.page).fill(PASSWORD);
  await passwordField(legacy.page).press('Enter');
  await expectShown(status(legacy.page, 'Offline'));
  await shot(legacy.page, 'phone-05b-legacy-offline');
  for (const bad of faults.filter((bad) => bad !== 'unauthorized')) {
    replacementFault = bad;
    await refreshLegacy();
    await verifyLegacy(true);
    assert.match((await persisted(legacy.page)).pending.token, /^adfs_/);
  }
  replacementFault = null;
  await refreshLegacy();
  await expectHidden(buttons(legacy.page));
  const claimed = await persisted(legacy.page);
  assert.match(claimed.token, /^adfs_/);
  assert.equal((await api('me', { token: claimed.token })).account.claimed, true);
  await tapButton(legacy.page, old.name);
  await expectShown(button(legacy.page, 'Sign out'));
  await shot(legacy.page, 'phone-05c-legacy-claimed');
  const oldAsAgent = await api('me', { token: oldKey.token });
  assert.equal(oldAsAgent.auth, 'legacy');
  assert.equal(oldAsAgent.account.claimed, true);
  await api('auth/keys', { token: oldKey.token, status: 403 });
  const claimedLegacy = await makePage({ auth: { token: oldKey.token, player: old } });
  await goto(claimedLegacy.page);
  await expectShown(passwordField(claimedLegacy.page));
  assert.equal(await persisted(claimedLegacy.page), null);
  await claimedLegacy.ctx.close();
  assert.deepEqual(legacy.errors, []);
  await legacy.ctx.close();
  console.log('PASS legacy prompt, browser key retention through network faults and verified replacement session');

  const provider = await makePage({ providers: true });
  const q = provider.page;
  await goto(q);
  await expectShown(button(q, 'GitHub'));
  assert.equal(await button(q, 'Google').count(), 0);
  assert.equal(await button(q, 'X').count(), 0);
  await shot(q, 'phone-06-provider');
  consent = 'scout';
  await tapButton(q, 'GitHub');
  await expectShown(button(q, 'Create'));
  assert.equal(await nameField(q).inputValue(), 'orbital-scout');
  assert.equal(await passwordField(q).count(), 0);
  assert.doesNotMatch(q.url(), /[?&]auth=/);
  await shot(q, 'phone-07-provider-callsign');
  await nameField(q).fill('Scout');
  await tapButton(q, 'Create');
  await expectHidden(buttons(q));
  const scout = await persisted(q);
  assert.equal(scout.player.name, 'Scout');
  assert.equal((await api('ships', { token: scout.token })).ships.length, 2);
  await tapButton(q, 'Scout');
  await expectShown(button(q, 'Unlink GitHub'));
  await tapButton(q, 'Password');
  await expectShown(button(q, 'Set password'));
  await shot(q, 'phone-07a-provider-password');
  await tapButton(q, 'Back', '.login');
  await tapButton(q, 'Sign out');
  await expectHidden(buttons(q));
  await tapButton(q, 'Sign in');
  await tapButton(q, 'GitHub');
  await until(q, () => window.__adf?.ready && window.__adf.session.player?.name === 'Scout');
  assert.equal((await persisted(q)).player.id, scout.player.id);
  assert.deepEqual(provider.errors, []);
  await provider.ctx.close();
  console.log('PASS provider filtering, callback callsign, account creation and returning provider sign-in');

  const tickets = [];
  await p.route('**/api/events?ticket=*', async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.searchParams.has('token'), false);
    tickets.push(url.searchParams.get('ticket'));
    if (tickets.length === 1) {
      // Disconnected SSE response. The browser must get a fresh ticket.
      await route.fulfill({ contentType: 'text/event-stream', body: ': closed\n\n' });
    } else await route.continue();
  });
  const reconnected = p.waitForResponse((res) => res.ok() && new URL(res.url()).pathname === '/api/events' && tickets.length >= 2, { timeout: 90000 });
  await goto(p, factory, 'factory');
  await reconnected;
  assert.equal(new Set(tickets).size, tickets.length);
  assert.ok(tickets.every((ticket) => ticket.startsWith('adft_')));
  assert.deepEqual(await api('auth/keys', { token: signed.token }), { keys: [] });

  await tapButton(p, 'Agent');
  await expectShown(button(p, 'Copy'));
  const { keys: [key] } = await api('auth/keys', { token: signed.token });
  const hud = p.locator('.hud');
  await expectShown(hud.getByText(`adfk_…${key.hint}`, { exact: true }));
  await shot(p, 'phone-08-agent', true);
  await tapButton(p, 'Copy');
  const command = await p.evaluate(() => navigator.clipboard.readText());
  const secret = command.match(/Bearer (adfk_[\w-]+)"/)?.[1];
  assert.ok(secret?.endsWith(key.hint));
  assert.equal(await p.getByText(secret, { exact: false }).count(), 0);
  assert.equal((await api('me', { token: secret })).auth, 'agent');
  await p.reload({ timeout: 90000 });
  await ready(p, 'factory');
  await tapButton(p, 'Agent');
  await expectShown(button(p, 'Copy'));
  assert.equal((await api('auth/keys', { token: signed.token })).keys.length, 1);
  await tapButton(p, 'Copy');
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), command);
  await api('auth/keys/' + key.id, { token: signed.token, method: 'DELETE', status: 204 });
  await hud.getByRole('button', { name: 'Back', exact: true }).tap();
  await tapButton(p, 'Agent');
  await expectShown(button(p, 'New key'));
  await expectHidden(button(p, 'Copy'));
  await tapButton(p, 'New key');
  await expectShown(button(p, 'Copy'));
  assert.notEqual((await api('auth/keys', { token: signed.token })).keys[0].id, key.id);
  console.log('PASS distinct SSE tickets, first device key, masked copy, persistence and revoked key replacement');

  await hud.getByRole('button', { name: 'Back', exact: true }).tap();
  await tapButton(p, 'Ship');
  await expectHidden(button(p, 'Ship 2'));
  await tapButton(p, 'Load Pup');
  await until(p, () => !window.__adf.scene.test.state().busy);
  assert.deepEqual(await entries(signed.token, 1), [1]);
  const sessions = await api('auth/sessions', { token: signed.token });
  await api('auth/sessions/' + sessions.sessions.find((s) => s.current).id, { token: signed.token, method: 'DELETE', status: 204 });
  await tapButton(p, 'Load Pup');
  await until(p, () => window.__adf.session.spectator && window.__adf.scene.test.state().version === undefined);
  await expectShown(button(p, 'Enter'));
  assert.equal(await persisted(p), null);
  await shot(p, 'phone-08a-load-signin', true);
  await nameField(p).fill('Ares');
  await passwordField(p).fill(PASSWORD);
  await passwordField(p).press('Enter');
  await expectHidden(buttons(p));
  const deviceSecret = await p.evaluate(() => JSON.parse(localStorage.getItem('adf.agent.' + window.__adf.session.player.id)).secret);
  const anotherTab = await portrait.ctx.newPage();
  await goto(anotherTab, factory, 'factory');
  await tapButton(anotherTab, 'Ship');
  const signedAgain = await persisted(p);
  await tapButton(p, 'Ares');
  await tapButton(p, 'Sign out');
  await expectHidden(buttons(p));
  assert.equal(await p.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('adf.agent.'))), false);
  await api('me', { token: deviceSecret, status: 401 });
  await api('me', { token: signedAgain.token, status: 401 });
  await tapButton(anotherTab, 'Load Pup');
  await expectShown(button(anotherTab, 'Enter'));
  await anotherTab.close();
  assert.deepEqual(portrait.errors, []);
  await portrait.ctx.close();
  console.log('PASS first LOAD opens sign-in after revocation or cross-tab sign-out, with device key removed and revoked');

  const linked = await makePage({ providers: true });
  const r = linked.page;
  await goto(r, factory, 'factory');
  await expectHidden(buttons(r));
  await tapButton(r, 'Sign in');
  await nameField(r).fill('Ares');
  await passwordField(r).fill(PASSWORD);
  await tapButton(r, 'Enter');
  await expectHidden(buttons(r));
  await tapButton(r, 'Ares');
  consent = 'pilot';
  await tapButton(r, 'Link GitHub');
  await expectShown(status(r, 'Linked'));
  assert.doesNotMatch(r.url(), /[?&]linked=/);
  await expectShown(button(r, 'Unlink GitHub'));
  await shot(r, 'phone-08b-linked', true);
  await tapButton(r, 'Password');
  assert.equal(await r.getByLabel('Current password', { exact: true }).getAttribute('autocomplete'), 'current-password');
  assert.equal(await passwordField(r).getAttribute('autocomplete'), 'new-password');
  await shot(r, 'phone-08c-change-password', true);
  await r.getByLabel('Current password', { exact: true }).fill(PASSWORD);
  await passwordField(r).fill('next password for Ares');
  const beforeChange = await persisted(r);
  await passwordField(r).press('Enter');
  await expectHidden(buttons(r));
  await api('me', { token: beforeChange.token, status: 401 });
  const afterChange = await persisted(r);
  const { key: spare } = await api('auth/keys', { token: afterChange.token, method: 'POST', body: { label: 'spare' }, status: 201 });
  await tapButton(r, 'Ares');
  await expectShown(button(r, 'Unlink GitHub'));
  await tapButton(r, 'Keys');
  await expectShown(r.getByText('spare …' + spare.hint));
  await shot(r, 'phone-08d-keys', true);
  await tapButton(r, 'Revoke');
  await expectShown(status(r, 'No keys'));
  await shot(r, 'phone-08e-no-keys', true);
  await tapButton(r, 'Back', '.login');
  await tapButton(r, 'Unlink GitHub');
  await expectShown(button(r, 'Link GitHub'));
  await tapButton(r, 'Back', '.login');
  await tapButton(r, 'Ship');
  await expectShown(button(r, 'Ship 2'));
  const two = await persisted(r);
  await tapButton(r, 'Ship 2');
  await tapButton(r, 'Pallets');
  await until(r, () => window.__adf.scene.test.state().mode === 'pallets');
  const destinationTab = await linked.ctx.newPage();
  const connected = destinationTab.waitForResponse((res) => res.ok() && new URL(res.url()).pathname === '/api/events', { timeout: 90000 });
  await goto(destinationTab, factory, 'factory');
  await connected;
  await tapButton(destinationTab, 'Ship');
  await tapButton(destinationTab, 'Ship 2');
  await expectShown(destinationTab.locator('.fx-switch .btn.on').filter({ hasText: /^Jezero$/ }));
  await tapButton(r, 'Korolev');
  await until(r, () => document.querySelector('.fx-switch .btn.on') && [...document.querySelectorAll('.fx-switch .btn.on')].some((b) => b.textContent === 'Korolev'));
  await expectShown(destinationTab.locator('.fx-switch .btn.on').filter({ hasText: /^Korolev$/ }));
  await destinationTab.close();
  await tapButton(r, 'Load Pup');
  await until(r, () => !window.__adf.scene.test.state().busy);
  await tapButton(r, 'Ship 1');
  await tapButton(r, 'Load Pup');
  await until(r, () => !window.__adf.scene.test.state().busy);
  assert.deepEqual(await entries(two.token, 1), [2]);
  assert.deepEqual(await entries(two.token, 2), [1]);
  assert.deepEqual((await api('ships', { token: two.token })).ships.map(({ site }) => site), ['jezero', 'korolev']);
  const other = await api('manifest/items', { token: two.token, method: 'POST', body: { design_id: pup, add: 1, ship: 2, slot: 3 } });
  assert.equal((await state(r)).version, (await api('manifest?ship=1', { token: two.token })).version);
  await tapButton(r, 'Ship 2');
  await until(r, (v) => window.__adf.scene.test.state().version === v && window.__adf.scene.test.state().ship.copies === 2, other.version);
  await shot(r, 'phone-09-two-ships', true);
  assert.deepEqual(linked.errors, []);
  await linked.ctx.close();
  console.log('PASS provider and key management after password change, per-ship destination, named loads and live updates');

  for (const width of [844, 1280]) {
    const mobile = width === 844;
    const height = mobile ? 390 : 800;
    const label = mobile ? 'landscape' : 'desktop';
    const view = await makePage({ width, height, mobile });
    await goto(view.page);
    await expectShown(buttons(view.page));
    await shot(view.page, label + '-opening');
    await view.ctx.close();

    const cargo = await makePage({ width, height, mobile, auth: two });
    await goto(cargo.page, factory, 'factory');
    await tapButton(cargo.page, 'Ship');
    await tapButton(cargo.page, 'Ship 2');
    await until(cargo.page, () => window.__adf.scene.test.state().ship.copies === 2);
    await shot(cargo.page, label + '-two-ships', true);
    await cargo.ctx.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
