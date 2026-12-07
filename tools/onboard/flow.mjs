#!/usr/bin/env node
// Walks the onboarding by eye and by assertion: sign-in form, CREATE, the play
// screen (the MCP link), COPY, the account view, the Factory's AGENT button,
// and the edge cases (a key revoked or rotated elsewhere while the screen is
// open, a burst of focus events, COPY and SHOW of a link that died unseen, a
// second device, no clipboard, a create that never arrived or whose answer was
// lost, no Web Locks, a sign-up held or timed out, paste and Back under the
// screen, the key limit, the server away). Works against the dev server and a
// built client. It waits out the client's real times (15 s between checks, a
// 20 s sign-up), so a run takes some minutes.
//   node tools/onboard/flow.mjs <port> <out folder> [public origin]
// The public origin is what the server puts in its links (PUBLIC_URL); left
// out, it is the dev server's http://localhost:<port>. The copied link is
// checked against it, and used as an agent would use it, through the port.
// Makes four throwaway accounts and revokes every key of each at the end,
// whether the run passed or not; an account it cannot confirm at zero keys
// fails the run, by callsign. Prints `ok`/`FAIL` lines and `no errors` or the
// page errors. Never prints a key or a link, and no screenshot shows one.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Every line this tool prints goes through here, the browser's own console and
// error text included: a playwright message can quote what it was looking at.
const redact = (text) => String(text).replace(/(adf[skt]_)[A-Za-z0-9_-]+/g, '$1…').replace(/[a-f0-9]{64}/gi, '…');
const print = console.log.bind(console);
console.log = console.error = console.warn = (...parts) => print(redact(parts.join(' ')));
// A crash skips the clean-up at the end: say so, and which accounts to look at.
let crashNames = () => [];
process.on('uncaughtException', (e) => {
  console.log('flow crashed: ' + (e?.message || e));
  console.log('CLEAN-UP NOT RUN, keys may be left on accounts: ' + (crashNames().join(', ') || '(none made yet)'));
  process.exit(1);
});

const port = process.argv[2] || '4422', out = process.argv[3];
if (!out) { console.error('usage: flow.mjs <port> <out folder> [public origin]'); process.exit(2); }
mkdirSync(out, { recursive: true });
const base = `http://127.0.0.1:${port}/`;
const origin = (process.argv[4] || `http://localhost:${port}`).replace(/\/+$/, '');
const fresh = () => ({ name: 'ob' + randomBytes(5).toString('hex'), password: randomBytes(12).toString('hex') });
// `late` is the account of the sign-up that is held and escaped from, `extra`
// the one whose first create never arrives, `slow` the one whose sign-up times out
const main = fresh(), late = fresh(), extra = fresh(), slow = fresh();
const accounts = [main, late, extra, slow];
crashNames = () => accounts.map((who) => who.name);
const LABEL = /^agent [0-9a-f]{8}$/;
// the client's own times (ui/account.js, session.js), with a margin
const FRESH_MS = 15000, SIGNUP_MS = 20000;
const LINK = /^https?:\/\/[^/\s]+\/mcp\/adfk_[\w-]{16,}$/;
const MASK = /^[^/\s]+\/mcp\/adfk_…[\w-]{4}$/;

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const errs = [];
let failed = 0, passed = 0, n = 0, staged = false;
// the dev server's hot-reload socket is not part of the game
const noise = /vite|WebSocket|24678/i;
const check = (ok, what) => { if (ok) passed++; else failed++; console.log(ok ? 'ok  ' : 'FAIL', what); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// The server allows an account 30 key and session calls a minute (60 an
// address), counted by the clock's minute. The tool counts what it and its
// pages send, and before a stage that would not fit, waits for the next minute.
const ACCOUNT = /\/api\/auth\/(keys|sessions|password|identities)/;
const spent = { minute: 0, calls: 0 };
const minute = () => Math.floor(Date.now() / 60000);
function count(url) {
  if (!ACCOUNT.test(url)) return;
  if (spent.minute !== minute()) { spent.minute = minute(); spent.calls = 0; }
  spent.calls++;
}
async function room(calls) {
  if (spent.minute === minute() && spent.calls + calls > 24) await sleep(61000 - (Date.now() % 60000));
}

/** A response kept back until `release()`: the request has reached the server, the page has not heard. `early`: the request itself is kept back, and reaches the server only then. */
function hold(page, glob, method, early = false) {
  let reached, release;
  const sent = new Promise((done) => { reached = done; }), gate = new Promise((done) => { release = done; });
  const done = page.route(glob, async (route) => {
    if (route.request().method() !== method) return route.continue();
    if (early) {
      reached();
      await gate;
      return route.continue();
    }
    const response = await route.fetch();
    reached();
    await gate;
    await route.fulfill({ response });
  });
  return { sent: done.then(() => sent), release, off: () => page.unroute(glob) };
}

/** The copied text used as an agent would use it, with nothing but the link: '' when a tool that needs the player answers. */
async function plays(link) {
  let at;
  try { at = new URL(link); } catch { return 'not an address'; }
  // a production server is reached by its port, not its public name: only the origin is swapped
  const client = new Client({ name: 'onboard-flow', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(at.pathname + at.search, base)));
    const answer = await client.callTool({ name: 'ships_list', arguments: {} });
    // an account always has its first Starship
    // A plain reply is JSON text only: the server sends each reply once.
    const reply = answer.structuredContent ?? JSON.parse(answer.content?.[0]?.text ?? 'null');
    return !answer.isError && reply?.ships?.length > 0 ? '' : 'ships_list gave no ships';
  } catch (e) {
    return 'refused: ' + (e.code ?? '') + ' ' + String(e.message || e).slice(0, 120);
  } finally { await client.close().catch(() => {}); }
}

/** What a POST to a link answers: 401 once its key is revoked or rotated. */
async function knock(link) {
  const r = await fetch(new URL(new URL(link).pathname, base), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'onboard-flow', version: '1' } } }),
  });
  return r.status;
}

/** The tool's own call to the server, outside any page. A 429 or 503 is waited out (Retry-After) a few times; the last answer is returned whatever it is. */
async function call(method, path, { token, body } = {}) {
  for (let tries = 1; ; tries++) {
    count(path);
    const r = await fetch(new URL(path, base), {
      method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: body ? JSON.stringify(body) : method === 'POST' ? '{}' : undefined,
    });
    if ((r.status !== 429 && r.status !== 503) || tries >= 6) return { status: r.status, data: await r.json().catch(() => null) };
    await sleep(Math.min(Number(r.headers.get('Retry-After')) || 5, 65) * 1000 + 500);
  }
}

/** Every key of a throwaway account revoked, and a key list that says none is left: throws otherwise. Returns false for an account that was never made. */
async function emptied(who) {
  const signin = await call('POST', '/api/auth/signin', { body: { name: who.name, password: who.password } });
  // no such account: the run stopped before its sign-up was sent
  if (signin.status === 401 && !who.sent) return false;
  if (signin.status !== 200 || !signin.data?.token) throw new Error('sign-in answered ' + signin.status);
  const { token } = signin.data;
  const list = async () => {
    const answer = await call('GET', '/api/auth/keys', { token });
    if (answer.status !== 200 || !Array.isArray(answer.data?.keys)) throw new Error('the key list answered ' + answer.status);
    return answer.data.keys;
  };
  for (const key of await list()) {
    const gone = await call('DELETE', '/api/auth/keys/' + encodeURIComponent(key.id), { token });
    if (gone.status !== 204 && gone.status !== 404) throw new Error('a revoke answered ' + gone.status);
  }
  const left = (await list()).length;
  if (left) throw new Error(left + ' keys left');
  await call('POST', '/api/auth/signout', { token });
  return true;
}

/** A page with the tool's helpers. */
async function tab(context, mobile) {
  const page = await context.newPage();
  // a staged refusal (key limit, server away) is expected to log a failed request
  const note = (text) => { if (!noise.test(text) && !(staged && /Failed to load resource/.test(text)) && !/status of 429/.test(text)) errs.push(redact(text).slice(0, 200)); };
  page.on('console', (m) => { if (m.type() === 'error') note('console: ' + m.text()); });
  page.on('pageerror', (e) => note('pageerror: ' + e.message));
  const press = (target) => (mobile ? target.tap({ timeout: 60000 }) : target.click({ timeout: 60000 }));
  const button = (label, scope = '.login') => page.locator(scope).getByRole('button', { name: label, exact: true });
  const d = {
    page, context, press, button,
    tab: () => tab(context, mobile),
    async shot(label) {
      const file = `${String(++n).padStart(2, '0')}-${label}.png`;
      // no picture may show a whole link: what the field holds is swapped for a
      // stand-in of the same length, and with no stand-in there is no picture
      try {
        await page.evaluate(() => {
          for (const f of document.querySelectorAll('.login textarea')) f.value = f.value.replace(/adfk_.*/, (key) => 'adfk_' + 'x'.repeat(key.length - 5));
          if ([...document.querySelectorAll('input, textarea')].some((f) => /adf[sk]_[\w-]{8}/.test(f.value.replace(/adfk_x+/g, '')))) throw new Error('a field still holds a key');
        });
      } catch (e) {
        errs.push('shot ' + file + ' not taken, the masking failed: ' + redact(e.message).slice(0, 80));
        return;
      }
      await page.screenshot({ path: `${out}/${file}`, timeout: 240000 }).catch((e) => errs.push('shot ' + file + ': ' + redact(e.message).slice(0, 80)));
      console.log('shot', file);
    },
    /** Open the site: a spectator meets the sign-in form, a signed-in player the scene. */
    async open(form = true) {
      await page.goto(base, { waitUntil: 'load', timeout: 120000 });
      if (form) await page.waitForSelector('.login form', { timeout: 300000 });
      await d.ready();
    },
    ready: () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 }),
    async fill(who = main, password = who.password) {
      await page.getByPlaceholder('Callsign').fill(who.name);
      await page.getByPlaceholder('Password 10+').fill(password);
    },
    /** CREATE with what the form holds; from here on the account may exist. */
    async create(who = main) {
      who.sent = true;
      await press(button('Create'));
    },
    /** ENTER, and the form gone. */
    async enter(who = main) {
      await d.fill(who);
      await press(button('Enter'));
      await page.waitForSelector('.login', { state: 'detached', timeout: 60000 });
    },
    /** The form's status word (WAIT, TAKEN), '' when it shows none. */
    status: () => page.evaluate(() => { const s = document.querySelector('.login form > .account-status'); return s && !s.hidden ? s.innerText : ''; }),
    disabled: () => page.evaluate(() => [...document.querySelectorAll('.login form button')].filter((b) => b.disabled).length),
    /** The label of the create this device has begun and not seen saved, or null. */
    attempt: () => page.evaluate(() => localStorage.getItem('adf.agent.' + window.__adf.session.player.id + '.try')),
    labels: () => page.evaluate(async () => (await (await window.__flow('GET', '/api/auth/keys')).json()).keys.map((k) => k.label)),
    /** Focus and visibility events as a browser sends them in a burst, `times` of each. */
    burst: (times, gap = 40) => page.evaluate(async ([times, gap]) => {
      for (let i = 0; i < times; i++) {
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((done) => setTimeout(done, gap));
      }
    }, [times, gap]),
    /** The keys list at the current width: every row inside the form, nothing cut but a label, each key's last four whole. */
    keysFit: () => page.evaluate(() => {
      const form = document.querySelector('.login form').getBoundingClientRect();
      const rows = [...document.querySelectorAll('.login .account-details .row')];
      const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
      return rows.length > 0 && document.documentElement.scrollWidth <= innerWidth && rows.every((row) => {
        const box = row.getBoundingClientRect(), hint = row.querySelector('.key-name span:last-child');
        return inside(box, form) && [...row.children].every((part) => inside(part.getBoundingClientRect(), box))
          && (!hint || (hint.scrollWidth <= hint.clientWidth + 1 && inside(hint.getBoundingClientRect(), box)));
      });
    }),
    keyRows: () => page.locator('.login .account-details .row .key-name').allInnerTexts(),
    /** The play screen, once its link (or the reason there is none) is drawn. */
    async play() {
      for (;;) {
        await page.waitForSelector('.login.play .play-link:not([aria-busy])', { timeout: 60000 });
        // the screen's own way through a 429: WAIT n S and RETRY
        const wait = /^wait\s*(\d+)?/i.exec(await page.locator('.login.play .play-mask').first().innerText({ timeout: 1000 }).catch(() => ''));
        if (!wait) break;
        await page.waitForTimeout((Number(wait[1]) || 5) * 1000 + 1000);
        await press(button('Retry'));
      }
      await page.waitForTimeout(400);
    },
    async account() {
      await press(page.locator('.hud .tr .btn'));
      await page.waitForSelector('.login .account-name', { timeout: 60000 });
    },
    async playFromAccount() {
      await d.account();
      await press(button('Agent'));
      await d.play();
    },
    gone: () => page.waitForSelector('.login', { state: 'detached', timeout: 20000 }),
    mask: () => page.locator('.login.play .play-mask').innerText(),
    /** The short status that stands where the link was (REVOKED) or beside it (COPY FAILED). */
    word: () => page.locator('.login.play .play-state').innerText({ timeout: 1000 }).catch(() => ''),
    keyCount: () => page.evaluate(async () => (await (await window.__flow('GET', '/api/auth/keys')).json()).keys.length),
    /** The id of the key this device holds, or null: never its secret. */
    savedId: () => page.evaluate(() => JSON.parse(localStorage.getItem('adf.agent.' + window.__adf.session.player.id) || 'null')?.id ?? null),
    api: (method, path) => page.evaluate(async ([method, path]) => (await window.__flow(method, path)).status, [method, path]),
    /** Where the keyboard is: the tag of the focused element, and whether it is in the play screen or the HUD's account corner. */
    focus: () => page.evaluate(() => {
      const at = document.activeElement;
      return { tag: at?.tagName ?? '', play: !!at?.closest('.login.play'), hud: !!at?.closest('.hud .tr') };
    }),
    /** A paste of `text`, sent to whatever has the focus. */
    paste: (text) => page.evaluate((text) => {
      const data = new DataTransfer();
      data.setData('text', text);
      (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, text),
    pasteOpen: () => page.evaluate(() => { const box = document.querySelector('.fx-paste'); return !!box && !box.hidden; }),
    /** Whether the saved key shows anywhere a screenshot tool or crash report reads: the address, the markup. */
    leaks: () => page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('adf.agent.' + window.__adf.session.player.id) || 'null');
      if (!saved?.secret) return 'no saved key';
      const held = (text) => text.includes(saved.secret);
      if (held(location.href)) return 'address';
      if (held(document.documentElement.outerHTML)) return 'markup';
      if ([...document.querySelectorAll('input, textarea')].some((f) => held(f.value))) return 'a field';
      if (held(JSON.stringify(Object.entries(window.__adf).filter(([, v]) => typeof v !== 'object' && typeof v !== 'function')))) return '__adf';
      return '';
    }),
    /** Layout facts for the play screen at the current size. */
    fits: () => page.evaluate(() => {
      const view = document.querySelector('.login.play');
      const small = [...view.querySelectorAll('button')].filter((b) => b.offsetHeight < 40 || b.offsetWidth < 40).length;
      const side = [...view.querySelectorAll('form > *')].some((e) => { const r = e.getBoundingClientRect(); return r.width && (r.left < 0 || r.right > innerWidth + 0.5); });
      const first = view.querySelector('h1').getBoundingClientRect();
      return { sideways: view.scrollWidth > view.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth, side, small,
        scrolls: view.scrollHeight > view.clientHeight + 1, top: first.top >= 0 };
    }),
    async size(width, height, label) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(700);
      await page.evaluate(() => { document.querySelector('.login.play').scrollTop = 0; });
      const f = await d.fits();
      check(!f.sideways && !f.side && !f.small && f.top, `${label}: no sideways scroll, nothing off the edge, 40px targets, top in reach`);
      const linkSeen = await page.evaluate(() => { const r = document.querySelector('.login.play .play-link .btn').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
      check(linkSeen, `${label}: the link's button is on screen at the top`);
      await d.shot(`play-${label}`);
      if (f.scrolls) {
        await page.evaluate(() => { const v = document.querySelector('.login.play'); v.scrollTop = v.scrollHeight; });
        await page.waitForTimeout(300);
        const seen = await page.evaluate(() => { const r = document.querySelector('.login.play form > .row:not(.play-link) .btn').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
        check(seen, `${label}: scrolled down, the bottom buttons are on screen`);
        await d.shot(`play-${label}-scrolled`);
      }
    },
    clip: () => page.evaluate(() => navigator.clipboard.readText()),
    /** SHOW, and the whole link on the screen (it may ask the account first). */
    async reveal() {
      await press(button('Show'));
      await page.waitForFunction(() => { const f = document.querySelector('.login.play textarea'); return !!f && !f.hidden && f.value !== ''; }, null, { timeout: 20000 });
      await page.waitForTimeout(300);
    },
    /** The whole-link field: whether it is out of sight and empty, and how it sits when shown. */
    field: () => page.evaluate(() => {
      const f = document.querySelector('.login.play textarea'), warning = document.querySelector('.login.play .play-text.dim');
      if (!f) return null;
      const box = f.getBoundingClientRect();
      return { hidden: f.hidden || !box.height, empty: f.value === '', value: f.value, readOnly: f.readOnly, whole: f.scrollHeight <= f.clientHeight + 1,
        selected: document.activeElement === f && f.selectionStart === 0 && f.selectionEnd === f.value.length,
        warned: !!warning?.textContent && warning.getBoundingClientRect().bottom <= box.top + 1 };
    }),
  };
  return d;
}

/** A browser of its own: nothing saved, as on another device. */
async function device({ mobile = true, width = 390, height = 844, clipboard = true, locks = true } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  if (clipboard) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.slice(0, -1) });
  // an old phone or a refused permission, staged: the write is refused
  else await context.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) } }); });
  // an older browser, staged: no lock shared between tabs
  if (!locks) await context.addInitScript(() => { Object.defineProperty(navigator, 'locks', { value: undefined }); });
  // the tool's own calls as the signed-in player; a 429 (30 account calls a minute) is waited out, not failed
  await context.addInitScript(() => {
    window.__flow = async (method, path) => {
      for (;;) {
        const r = await fetch(path, { method, headers: { Authorization: 'Bearer ' + window.__adf.session.token, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
        if (r.status !== 429) return r;
        await new Promise((done) => setTimeout(done, (Number(r.headers.get('Retry-After')) || 5) * 1000 + 500));
      }
    };
  });
  context.on('request', (request) => count(request.url()));
  return tab(context, mobile);
}

try {
  // ---------- a new player, on a phone ----------
  const a = await device();
  await a.open();
  await a.page.waitForTimeout(1500);
  const labels = await a.page.locator('.login button').allInnerTexts();
  check(labels.join(',').toUpperCase() === 'ENTER,CREATE,SPECTATE', 'sign-in form: Enter, Create, Spectate and no provider button');
  await a.shot('sign-in');
  await a.fill();
  await a.create();
  await a.play();
  const mask = await a.mask();
  check(MASK.test(mask), 'new account: the play screen shows a masked link');
  check((await a.focus()).play, 'new account: the focus is inside the play screen');
  check(await a.keyCount() === 1, 'new account: one key made');
  check(await a.leaks() === '', 'the key is not in the address, the markup or a field');
  await a.shot('play-new');
  await a.press(a.button('Copy'));
  await a.page.waitForTimeout(300);
  const link = await a.clip();
  check(LINK.test(link) && link.endsWith(mask.slice(-4)), 'COPY: the clipboard holds a link of the right shape, the one shown');
  check(LINK.test(link) && new URL(link).origin === origin, 'COPY: the link is at the public origin');
  check(await plays(link) === '', 'COPY: the copied text alone connects an MCP client, and a tool that needs the player answers');
  check(await a.button('Copied').count() === 1, 'COPY: the button says Copied');
  await a.shot('play-copied');
  await a.page.waitForTimeout(1800);
  check(await a.button('Copy').count() === 1 && await a.mask() === mask, 'COPY: the button says Copy again, the link still there');
  await a.size(320, 568, '320x568');
  await a.size(844, 390, '844x390');
  await a.size(390, 844, '390x844');
  await a.page.keyboard.press('Escape');
  await a.gone();
  check(true, 'Escape closes the play screen');
  await a.page.waitForTimeout(2500);
  await a.shot('after-done');

  // ---------- back again on the same device ----------
  await a.account();
  await a.page.waitForTimeout(600);
  await a.shot('account');
  await a.press(a.button('Agent'));
  await a.play();
  check(await a.mask() === mask, 'reopened from the account view: the same link');
  await a.press(a.button('Copy'));
  await a.page.waitForTimeout(300);
  check(await a.clip() === link, 'reopened: COPY gives the same link');
  check(await a.keyCount() === 1, 'reopened: still one key');
  await a.shot('play-again');
  await a.press(a.button('Keys'));
  await a.page.waitForSelector('.login .account-details .row', { timeout: 20000 });
  check(/^agent [0-9a-f]{8}\s*…[\w-]{4}$/i.test((await a.keyRows())[0] ?? '') && await a.keysFit(), 'Keys: the key under the label of its create and its last four, the row inside the form');
  await a.shot('keys');
  // a save from before the server sent a link holds only { id, secret, command, url }
  await a.page.evaluate(() => {
    const at = 'adf.agent.' + window.__adf.session.player.id, saved = JSON.parse(localStorage.getItem(at));
    delete saved.link;
    localStorage.setItem(at, JSON.stringify(saved));
  });
  await a.press(a.button('Back'));
  await a.play();
  check(await a.mask() === mask, 'Keys, Back: the play screen again');
  await a.press(a.button('Copy'));
  await a.page.waitForTimeout(300);
  check(await a.clip() === link, 'an older save with no link: the same link, worked out from the address and the key');
  await a.press(a.button('Done'));
  await a.gone();

  // ---------- the Factory's AGENT button; paste and Back under the screen ----------
  await a.page.evaluate(() => { window.__adf.ready = false; window.__adf.nav('#/factory'); });
  await a.ready();
  await a.page.waitForTimeout(4000);
  await a.shot('factory');
  await a.press(a.button('Agent', '.fx-col'));
  await a.play();
  check(await a.mask() === mask && await a.keyCount() === 1, 'Factory AGENT: the same screen, the same link, one key');
  check((await a.focus()).play, 'Factory AGENT: the focus is inside the play screen');
  await a.shot('factory-agent');
  await a.paste('{"format":"adf/0"}');
  await a.page.waitForTimeout(500);
  check(!await a.pasteOpen() && await a.page.locator('.login.play').count() === 1, 'a paste with the play screen open: the Factory does not open Paste behind it');
  await a.page.evaluate(() => { window.__adf.ready = false; });
  await a.page.goBack({ waitUntil: 'commit' });
  await a.gone();
  await a.ready();
  check(await a.page.evaluate(() => window.__adf.route.name) === 'space' && await a.page.locator('.login').count() === 0,
    'browser Back with the play screen open: the screen goes, none left floating over the next scene');
  await a.page.waitForTimeout(2500);
  await a.shot('back-closed');
  await a.playFromAccount();
  await a.page.evaluate(() => { window.__adf.ready = false; location.hash = '#/factory'; });
  await a.gone();
  await a.ready();
  check(await a.page.evaluate(() => window.__adf.route.name) === 'factory' && await a.page.locator('.login').count() === 0,
    'a new address with the play screen open: the screen goes with the scene');
  await a.page.waitForTimeout(3000);
  // the same paste with no screen up does open Paste: the probe above was a real one
  await a.paste('{"format":"adf/0"}');
  await a.page.waitForTimeout(500);
  check(await a.pasteOpen(), 'the same paste with the screen closed: Paste opens');
  await a.page.keyboard.press('Escape');
  await a.page.waitForTimeout(500);
  check(!await a.pasteOpen(), 'Escape closes Paste');

  // ---------- this device's key revoked ----------
  await room(8);
  await a.press(a.button('Agent', '.fx-col'));
  await a.play();
  await a.press(a.button('Keys'));
  await a.press(a.button('Revoke'));
  await a.page.waitForFunction(() => !document.querySelector('.login .account-details .row'), null, { timeout: 20000 });
  await a.shot('keys-revoked');
  check(await knock(link) === 401, 'after the revoke: the old link is refused');
  await a.press(a.button('Back'));
  await a.play();
  const second = await a.mask();
  check(MASK.test(second) && second !== mask && await a.keyCount() === 1, 'after revoking the only key: a new link, not the dead one');
  await a.shot('play-after-revoke');

  // ---------- the key revoked or rotated somewhere else, with the screen open ----------
  await room(12);
  const other = await a.tab();
  await other.open(false);
  await other.account();
  await other.press(other.button('Keys'));
  await other.press(other.button('Revoke'));
  // the first tab hears of it by itself: nothing is tapped there
  await a.page.waitForSelector('.login.play .play-state', { timeout: 20000 });
  check(/revoked/i.test(await a.word()) && await a.page.locator('.login.play .play-mask').count() === 0 && await a.button('Copy').count() === 0
    && await a.button('New link').count() === 1, 'revoked in a second tab: the open screen takes the link off, says Revoked, offers NEW LINK');
  await a.shot('play-revoked');
  await a.size(320, 568, 'revoked-320x568');
  await a.page.setViewportSize({ width: 390, height: 844 });
  await other.press(other.button('Back'));
  await other.press(other.button('Back'));
  await other.gone();
  // revoked with no word to this browser (another device, the API): COPY still copies, then says so
  await a.press(a.button('New link'));
  await a.play();
  const third = await a.mask();
  await a.press(a.button('Copy'));
  await a.page.waitForTimeout(400);
  const dead = await a.clip();
  check(MASK.test(third) && await plays(dead) === '' && await a.mask() === third, 'a new link after that: copied, working, still on screen');
  check(await other.api('DELETE', '/api/auth/keys/' + await a.savedId()) === 204 && await a.mask() === third, 'staging: that key revoked from outside, the first tab not told');
  await a.press(a.button('Copy'));
  await a.page.waitForSelector('.login.play .play-state', { timeout: 20000 });
  check(/revoked/i.test(await a.word()) && await a.page.locator('.login.play .play-mask').count() === 0 && await a.savedId() === null,
    'COPY of a link revoked elsewhere: the screen says Revoked, shows no link, and the device drops its copy');
  check(await a.clip() === dead && await knock(dead) === 401, 'that copy was made inside the tap, and the link it holds is refused');
  // a check that meets a 429 has learned nothing: the link stays and the device keeps its key
  await room(12);
  let lists = 0;
  a.page.on('request', (request) => { if (request.method() === 'GET' && /\/api\/auth\/keys$/.test(request.url())) lists++; });
  await a.press(a.button('New link'));
  await a.play();
  const fourth = await a.mask();
  lists = 0;
  await a.page.route('**/api/auth/keys', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ status: 429, headers: { 'Retry-After': '30' }, contentType: 'application/json', body: '{"error":"rate_limit"}' }) : route.continue()));
  await a.press(a.button('Copy'));
  await a.page.waitForTimeout(800);
  check(MASK.test(fourth) && lists === 1 && await a.mask() === fourth && await a.word() === '' && await a.savedId() !== null && await plays(await a.clip()) === '',
    'the check after COPY answered 429: nothing said to be revoked, the link still shown and saved, and working');
  await a.page.unroute('**/api/auth/keys');
  // focus and visibility events come in bursts: the account is asked once in 15 s
  let asked = Date.now();
  lists = 0;
  await a.burst(36);
  await a.page.waitForTimeout(500);
  check(lists === 0, '36 focus and 36 visibility events just after a check: the account is not asked again');
  await sleep(asked + FRESH_MS + 800 - Date.now());
  asked = Date.now();
  await a.burst(36);
  await a.burst(36, 60);
  await a.page.waitForTimeout(800);
  check(lists === 1 && await a.mask() === fourth, 'the same burst 15 s on, twice over: one question, the link still there');
  // rotated elsewhere, and the player comes back to the tab
  check(await other.api('POST', '/api/auth/keys/' + await a.savedId() + '/rotate') === 200 && await a.mask() === fourth, 'staging: its key rotated from outside');
  await sleep(asked + FRESH_MS + 800 - Date.now());
  await a.burst(1);
  await a.page.waitForSelector('.login.play .play-state', { timeout: 20000 });
  check(/revoked/i.test(await a.word()) && await a.page.locator('.login.play .play-mask').count() === 0 && lists === 2, 'coming back to the tab after a rotation elsewhere: the dead link is taken off');
  // the rotated key is nobody's now: it goes, and this device takes a link of its own again
  await other.page.evaluate(async () => {
    const { keys } = await (await window.__flow('GET', '/api/auth/keys')).json();
    for (const key of keys) await window.__flow('DELETE', '/api/auth/keys/' + encodeURIComponent(key.id));
  });
  await a.press(a.button('New link'));
  await a.play();
  const fifth = await a.mask();
  check(MASK.test(fifth) && await a.keyCount() === 1, 'NEW LINK from the Revoked state makes one');
  // another tab puts a newer link in this browser's place for it: the old key gone, the new one saved
  await room(8);
  await other.page.evaluate(async () => {
    const at = 'adf.agent.' + window.__adf.session.player.id, old = JSON.parse(localStorage.getItem(at));
    const issued = await (await window.__flow('POST', '/api/auth/keys')).json();
    await window.__flow('DELETE', '/api/auth/keys/' + encodeURIComponent(old.id));
    localStorage.setItem(at, JSON.stringify({ id: issued.key.id, secret: issued.secret, command: issued.mcp.command, url: issued.mcp.url, link: issued.mcp.link }));
  });
  await a.page.waitForFunction((was) => { const m = document.querySelector('.login.play .play-mask.num'); return !!m && m.innerText !== was; }, fifth, { timeout: 20000 });
  await a.page.waitForTimeout(300);
  check(MASK.test(await a.mask()) && /changed/i.test(await a.page.locator('.login.play .play-text.dim').innerText()) && await a.button('Copy').count() === 1,
    'a newer link saved by another tab: the screen shows that one, and says the link changed');
  await a.shot('play-replaced');
  await a.press(a.button('Copy'));
  await a.page.waitForTimeout(400);
  check(await plays(await a.clip()) === '' && await a.keyCount() === 1, 'the link now on screen is the working one');

  // ---------- COPY when the account's last answer is an old one ----------
  await room(10);
  const NOTHING = 'adf-flow: nothing copied';
  const live = await a.clip();
  const late1 = await a.page.evaluate(async (nothing) => {
    const write = navigator.clipboard.write?.bind(navigator.clipboard);
    window.__writes = 0;
    if (write) navigator.clipboard.write = (items) => { window.__writes++; return write(items); };
    await navigator.clipboard.writeText(nothing);
    return typeof ClipboardItem === 'function' && !!write;
  }, NOTHING);
  const writes = () => a.page.evaluate(() => window.__writes);
  check(late1, 'this browser has ClipboardItem and clipboard.write');
  await sleep(FRESH_MS + 1000);
  check(await other.api('DELETE', '/api/auth/keys/' + await a.savedId()) === 204 && await a.button('Copy').count() === 1, 'staging: the key revoked from outside 15 s after the last answer, the tab not told');
  await a.press(a.button('Copy'));
  await a.page.waitForSelector('.login.play .play-state', { timeout: 20000 });
  check(/revoked/i.test(await a.word()) && await a.page.locator('.login.play .play-mask').count() === 0 && await a.savedId() === null, 'COPY at once: the account is asked first, and the screen says Revoked');
  check(await writes() === 1 && await a.clip() === NOTHING && await knock(live) === 401, 'the dead link never reached the clipboard');
  await a.shot('play-revoked-before-copy');
  // the account slow to answer: three seconds, then the link is copied all the same
  await a.press(a.button('New link'));
  await a.play();
  await sleep(FRESH_MS + 1000);
  const slowList = hold(a.page, '**/api/auth/keys', 'GET', true);
  let tapped = Date.now();
  await a.press(a.button('Copy'));
  await a.button('Copied').waitFor({ timeout: 20000 });
  let took = Date.now() - tapped;
  let copied = await a.clip();
  check(await writes() === 2 && took > 2500 && took < 6000 && LINK.test(copied) && copied.endsWith((await a.mask()).slice(-4)) && await plays(copied) === '',
    'COPY with the account silent: the link is copied after 3 s (no answer is not a no), and works');
  slowList.release();
  await a.page.waitForTimeout(800);
  await slowList.off();
  // the account answers: asked first, then copied
  await a.page.evaluate((nothing) => navigator.clipboard.writeText(nothing), NOTHING);
  await sleep(FRESH_MS + 1000);
  lists = 0;
  tapped = Date.now();
  await a.press(a.button('Copy'));
  await a.button('Copied').waitFor({ timeout: 20000 });
  took = Date.now() - tapped;
  check(await writes() === 3 && lists === 1 && took < 2500 && await a.clip() === copied && await a.keyCount() === 1, 'COPY of a live link 15 s after the last answer: one question, then the link in the clipboard');
  await other.page.close();
  await a.press(a.button('Done'));
  await a.gone();
  await a.page.waitForTimeout(1500);
  await a.shot('factory-after');
  await a.context.close();

  // ---------- another device: signed in, nothing saved, no clipboard ----------
  await room(10);
  const b = await device({ clipboard: false });
  await b.open();
  await b.enter();
  check(true, 'ENTER signs in and closes (the play screen is for new accounts)');
  await b.playFromAccount();
  check(await b.page.locator('.login.play .play-mask').count() === 0 && await b.button('New link').count() === 1 && await b.keyCount() === 1,
    'second device: no link shown, NEW LINK offered, no key made');
  await b.shot('play-second-device');
  await b.press(b.button('New link'));
  await b.play();
  const masked = await b.mask();
  check(MASK.test(masked) && await b.keyCount() === 2, 'second device: NEW LINK makes one');
  await b.shot('play-second-device-link');
  await b.press(b.button('Copy'));
  await b.page.waitForSelector('.login.play .play-state', { timeout: 20000 });
  let field = await b.field();
  check(await b.mask() === masked && /copy failed/i.test(await b.word()) && await b.button('Show').count() === 1 && field.hidden && field.empty && await b.leaks() === '',
    'no clipboard: the link stays masked, with COPY FAILED and SHOW; the whole link is nowhere on the page');
  check((await b.focus()).play, 'no clipboard: the focus stays in the play screen');
  await b.shot('play-copy-failed');
  await b.size(320, 568, 'copy-failed-320x568');
  await b.page.setViewportSize({ width: 390, height: 844 });
  await b.page.waitForTimeout(500);
  await b.reveal();
  field = await b.field();
  check(!field.hidden && LINK.test(field.value) && field.value.endsWith(masked.slice(-4)) && field.readOnly && field.whole && field.selected,
    'SHOW: the whole link in a read-only field, all of it in view and selected');
  check(field.warned, 'SHOW: the warning stands above the link');
  check(await plays(field.value) === '', 'SHOW: the link shown is a working one');
  const f = await b.fits();
  check(!f.sideways && !f.side && !f.small, 'SHOW: nothing off the edge');
  await b.shot('play-shown');
  check((await b.field()).value.length === field.value.length && !(await b.field()).value.includes(field.value.slice(-8)), 'the screenshot of SHOW held a stand-in, not the link');
  await b.press(b.button('Hide'));
  field = await b.field();
  check(field.hidden && field.empty && await b.button('Show').count() === 1, 'HIDE: the link is masked again, the field empty');
  // at the smallest phone, shown afresh so the field is measured at that width
  await b.page.setViewportSize({ width: 320, height: 568 });
  await b.page.waitForTimeout(500);
  await b.reveal();
  check((await b.field()).whole, 'SHOW at 320x568: all of the link in view');
  await b.size(320, 568, 'shown-320x568');
  await b.page.setViewportSize({ width: 390, height: 844 });
  await b.press(b.button('Keys'));
  await b.page.waitForSelector('.login .account-details .row', { timeout: 20000 });
  check(await b.page.locator('.login textarea').count() === 0, 'leaving for Keys: the whole link leaves the page');
  await b.press(b.button('Back'));
  await b.play();
  field = await b.field();
  check(await b.mask() === masked && field.hidden && field.empty && await b.button('Copy').count() === 1, 'back on the play screen: masked again, COPY again');
  // SHOW when the account's last answer is an old one, and the key has died unseen
  await room(6);
  await b.press(b.button('Copy'));
  await b.button('Show').waitFor({ timeout: 20000 });
  await b.page.waitForTimeout(800);
  await sleep(FRESH_MS + 1000);
  check(await b.api('DELETE', '/api/auth/keys/' + await b.savedId()) === 204 && await b.button('Show').count() === 1, 'staging: that key revoked from outside 15 s after the last answer');
  await b.press(b.button('Show'));
  await b.page.waitForFunction(() => /revoked/i.test(document.querySelector('.login.play .play-state')?.innerText ?? ''), null, { timeout: 20000 });
  field = await b.field();
  check(field.hidden && field.empty && await b.button('Show').count() === 0 && await b.button('New link').count() === 1 && await b.savedId() === null,
    'SHOW of a link revoked elsewhere: the account is asked first, the link is never put on the screen, and it says Revoked');
  await b.shot('play-revoked-before-show');
  await b.press(b.button('Done'));
  await b.gone();

  // ---------- a desktop: the keyboard, and a create whose answer is lost ----------
  await room(12);
  const c = await device({ mobile: false, width: 1440, height: 900 });
  await c.open();
  await c.page.waitForTimeout(1500);
  await c.shot('sign-in-1440x900');
  await c.enter();
  await c.account();
  await c.button('Agent').focus();
  await c.page.keyboard.press('Enter');
  await c.play();
  const focus = await c.focus();
  check(focus.play && focus.tag === 'H1', 'AGENT by keyboard: the focus moves to the play screen, at its top');
  await c.shot('play-1440x900-no-link');
  // the server makes the key, the answer never arrives
  const before = await c.keyCount();
  let rotations = 0;
  c.page.on('request', (request) => { if (/\/api\/auth\/keys\/[^/]+\/rotate$/.test(request.url())) rotations++; });
  staged = true;
  await c.page.route('**/api/auth/keys', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch();
    await route.abort();
  });
  await c.press(c.button('New link'));
  await c.button('Retry').waitFor({ timeout: 20000 });
  const lost = await c.attempt();
  check(/offline/i.test(await c.mask()) && await c.keyCount() === before + 1, 'a create whose answer is lost: OFFLINE and RETRY, and the server did make a key');
  check(LABEL.test(lost ?? '') && (await c.labels()).filter((l) => l === lost).length === 1, 'that key carries the label this device kept for the attempt');
  await c.page.unroute('**/api/auth/keys');
  await c.press(c.button('Retry'));
  await c.play();
  staged = false;
  check(MASK.test(await c.mask()) && await c.keyCount() === before + 1 && rotations === 1 && await c.attempt() === null,
    'RETRY takes that key over (one rotate): a link, no second slot used, the attempt over');
  await c.size(1440, 900, '1440x900');
  await c.press(c.button('Copy'));
  await c.page.waitForTimeout(300);
  check(LINK.test(await c.clip()) && await plays(await c.clip()) === '', 'desktop: COPY works, and the taken-over key plays');
  await c.button('Done').focus();
  await c.page.keyboard.press('Enter');
  await c.gone();
  check((await c.focus()).hud, 'DONE by keyboard: the focus goes back to the account button');
  await c.context.close();

  // ---------- two tabs of a browser with no Web Locks ----------
  await room(12);
  const g = await device({ locks: false });
  await g.open();
  await g.enter();
  const g2 = await g.tab();
  await g2.open(false);
  await g.playFromAccount();
  await g2.playFromAccount();
  const shared = await g.keyCount();
  // the second tab's list is on its way while the first makes and saves a link
  const list = hold(g2.page, '**/api/auth/keys', 'GET');
  await g2.press(g2.button('New link'));
  await list.sent;
  await g.press(g.button('New link'));
  await g.page.waitForSelector('.login.play .play-mask.num', { timeout: 20000 });
  list.release();
  await g.play();
  await g2.play();
  await list.off();
  check(MASK.test(await g.mask()) && await g2.mask() === await g.mask() && await g.keyCount() === shared + 1,
    'no Web Locks, two tabs: the second uses the link the first saved, one key made');
  await g.context.close();

  // ---------- a create that never reached the server, and another device's key ----------
  await room(16);
  const ROTATE = /\/api\/auth\/keys\/[^/]+\/rotate$/;
  const p = await device();
  await p.open();
  await p.fill(extra);
  let unsent = 0, taken = 0;
  p.page.on('request', (request) => { if (ROTATE.test(request.url())) taken++; });
  staged = true;
  await p.page.route('**/api/auth/keys', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    unsent++;
    return route.abort();
  });
  await p.create(extra);
  await p.button('Retry').waitFor({ timeout: 60000 });
  const begun = await p.attempt();
  check(/offline/i.test(await p.mask()) && unsent === 1 && await p.keyCount() === 0 && LABEL.test(begun ?? ''),
    'a first create that never reaches the server: OFFLINE and RETRY, no key made, the label of the attempt kept on the device');
  // a second device signs in meanwhile, and the account's first key is its own
  const q = await device();
  await q.open();
  await q.enter(extra);
  await q.playFromAccount();
  await q.press(q.button('Copy'));
  await q.page.waitForTimeout(400);
  const theirs = await q.clip();
  check(LINK.test(theirs) && await plays(theirs) === '' && await q.keyCount() === 1, 'a second device meanwhile: a link of its own, working, the only key of the account');
  await p.page.unroute('**/api/auth/keys');
  await p.press(p.button('Retry'));
  await p.play();
  staged = false;
  await p.press(p.button('Copy'));
  await p.page.waitForTimeout(400);
  const ours = await p.clip();
  check(MASK.test(await p.mask()) && taken === 0 && await p.keyCount() === 2 && LINK.test(ours) && ours !== theirs,
    'RETRY on the first device: no key rotated, a second key made');
  check(await knock(theirs) !== 401 && await plays(theirs) === '' && await plays(ours) === '', "both devices' links work: the other device's agent was not cut off");
  const names = await p.labels();
  check(names.length === 2 && names.every((l) => LABEL.test(l)) && names[0] !== names[1] && names.includes(begun) && await p.attempt() === null,
    'each key under a label of its own, the first device\'s the one it began with; its attempt is over');
  await p.press(p.button('Keys'));
  await p.page.waitForSelector('.login .account-details .row', { timeout: 20000 });
  check((await p.keyRows()).length === 2 && await p.keysFit(), 'Keys at 390x844: two labelled keys, each row inside the form, the last four whole');
  await p.shot('keys-labelled');
  await p.page.setViewportSize({ width: 320, height: 568 });
  await p.page.waitForTimeout(700);
  check(await p.keysFit(), 'Keys at 320x568: the same');
  await p.shot('keys-labelled-320x568');
  await p.page.setViewportSize({ width: 390, height: 844 });
  await p.press(p.button('Back'));
  await p.play();
  await p.press(p.button('Done'));
  await p.gone();
  await p.context.close();
  await q.context.close();

  // the answer lost, then the page loaded again: the attempt goes on by itself
  await room(12);
  const r = await device();
  await r.open();
  await r.enter(extra);
  await r.playFromAccount();
  let retaken = 0;
  r.page.on('request', (request) => { if (ROTATE.test(request.url())) retaken++; });
  staged = true;
  await r.page.route('**/api/auth/keys', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch();
    await route.abort();
  });
  await r.press(r.button('New link'));
  await r.button('Retry').waitFor({ timeout: 20000 });
  const kept = await r.attempt();
  check(await r.keyCount() === 3 && LABEL.test(kept ?? '') && (await r.labels()).filter((l) => l === kept).length === 1, 'a third device, the answer to its create lost: the key is there, under the label the device kept');
  await r.page.unroute('**/api/auth/keys');
  staged = false;
  await r.open(false);
  await r.playFromAccount();
  check(MASK.test(await r.mask()) && retaken === 1 && await r.keyCount() === 3 && await r.attempt() === null,
    'the page loaded again: that key is taken over with no tap (one rotate), no new slot used');
  check(await plays(theirs) === '' && await plays(ours) === '', "the two other devices' links still work");
  await r.context.close();

  // ---------- no Web Locks, and both tabs' creates go out ----------
  await room(14);
  const h = await device({ locks: false });
  await h.open();
  await h.enter(extra);
  const h2 = await h.tab();
  await h2.open(false);
  await h.playFromAccount();
  await h2.playFromAccount();
  const slots = await h.keyCount();
  let revokes = 0, takeovers = 0;
  h2.page.on('request', (request) => { if (request.method() === 'DELETE' && /\/api\/auth\/keys\//.test(request.url())) revokes++; });
  h.page.on('request', (request) => { if (ROTATE.test(request.url())) takeovers++; });
  // the second tab's create is on its way, not yet at the server, while the first makes and saves a key
  let create = hold(h2.page, '**/api/auth/keys', 'POST', true);
  await h2.press(h2.button('New link'));
  await create.sent;
  await h.press(h.button('New link'));
  await h.page.waitForSelector('.login.play .play-mask.num', { timeout: 20000 });
  create.release();
  await h.play();
  await h2.play();
  await create.off();
  await h2.page.waitForTimeout(500);
  check(MASK.test(await h.mask()) && await h2.mask() === await h.mask() && revokes === 1 && takeovers === 0 && await h.keyCount() === slots + 1 && await h2.savedId() === await h.savedId(),
    'both creates made a key: the second tab revokes its own and uses the one the first saved, one slot used');
  // again, the second tab's create already made when the first looks: the first takes that key over
  await room(14);
  check(await h.api('DELETE', '/api/auth/keys/' + await h.savedId()) === 204, 'staging: that key revoked');
  await h.page.evaluate(() => localStorage.removeItem('adf.agent.' + window.__adf.session.player.id));
  await h2.button('New link').waitFor({ timeout: 20000 });
  await h.press(h.button('Done'));
  await h.gone();
  await h.playFromAccount();
  create = hold(h2.page, '**/api/auth/keys', 'POST');
  await h2.press(h2.button('New link'));
  await create.sent;
  await h.press(h.button('New link'));
  await h.page.waitForSelector('.login.play .play-mask.num', { timeout: 20000 });
  create.release();
  await h.play();
  await h2.play();
  await create.off();
  await h2.page.waitForTimeout(1500);
  check(MASK.test(await h.mask()) && await h2.mask() === await h.mask() && takeovers === 1 && revokes === 1 && await h.keyCount() === slots + 1 && await h2.page.locator('.login.play .play-state').count() === 0,
    'the second tab\'s key made before the first looked: the first takes it over, the second uses what the first saved, one slot used');
  await h.press(h.button('Copy'));
  await h.page.waitForTimeout(400);
  check(await plays(await h.clip()) === '' && await plays(theirs) === '' && await plays(ours) === '', 'the link both tabs show works, and so do the other devices\'');
  await h.context.close();

  // ---------- Escape while the sign-up is on its way ----------
  await room(6);
  const e = await device();
  await e.open();
  await e.fill(late);
  const signup = hold(e.page, '**/api/auth/signup', 'POST');
  await e.create(late);
  await signup.sent;
  await e.page.keyboard.press('Escape');
  await e.page.waitForTimeout(1300);
  check(await e.page.locator('.login form').count() === 1 && await e.page.locator('.login.play').count() === 0,
    'Escape while the sign-up is held: the form stays');
  check(/^wait$/i.test(await e.status()) && await e.disabled() === 3, 'held past a second: the form says WAIT while its buttons are off');
  await e.shot('escape-held');
  await e.page.setViewportSize({ width: 320, height: 568 });
  await e.page.waitForTimeout(700);
  check(/^wait$/i.test(await e.status()) && await e.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the same at 320x568');
  await e.shot('signup-wait-320x568');
  await e.page.setViewportSize({ width: 390, height: 844 });
  signup.release();
  await e.play();
  await signup.off();
  check(MASK.test(await e.mask()) && await e.page.locator('.login').count() === 1 && await e.keyCount() === 1,
    'the sign-up answered: the play screen, one screen, one key');
  await e.shot('escape-then-play');
  await e.page.keyboard.press('Escape');
  await e.gone();
  check(true, 'Escape closes it once the sign-up is done');
  await e.context.close();

  // ---------- a sign-up that runs out of time, then CREATE again ----------
  await room(6);
  const t = await device();
  await t.open();
  await t.fill(slow);
  staged = true;
  // the server makes the account, and its answer never comes
  let arrived;
  const there = new Promise((done) => { arrived = done; });
  await t.page.route('**/api/auth/signup', async (route) => {
    await route.fetch().catch(() => {});
    arrived();
  });
  const began = Date.now();
  await t.create(slow);
  await there;
  await t.page.keyboard.press('Escape');
  const says = (word) => t.page.waitForFunction((word) => {
    const status = document.querySelector('.login form > .account-status');
    return !!status && !status.hidden && status.innerText.toLowerCase() === word;
  }, word, { timeout: SIGNUP_MS + 20000 });
  await says('wait');
  check(await t.page.locator('.login form').count() === 1 && await t.disabled() === 3, 'a sign-up with no answer: WAIT, and Escape refused while it is out');
  await says('try again');
  const waited = Date.now() - began;
  check(waited > SIGNUP_MS - 1500 && waited < SIGNUP_MS + 6000 && await t.disabled() === 0 && await t.page.locator('.login form').count() === 1 && await t.page.evaluate(() => window.__adf.session.spectator),
    'after 20 s: the form says TRY AGAIN and has its buttons back, nobody signed in');
  await t.shot('signup-timed-out');
  await t.page.unroute('**/api/auth/signup');
  // the callsign with another password: taken, as it always was
  await t.fill(slow, slow.password + 'x');
  await t.create(slow);
  await says('taken');
  check(await t.page.evaluate(() => window.__adf.session.spectator) && await t.page.locator('.login.play').count() === 0, 'CREATE again with another password: TAKEN, nobody signed in');
  // the same callsign and password: the account that sign-up made
  await t.fill(slow);
  await t.create(slow);
  await t.play();
  staged = false;
  check(MASK.test(await t.mask()) && await t.page.evaluate(() => window.__adf.session.player?.name) === slow.name && await t.keyCount() === 1 && await t.page.locator('.login').count() === 1,
    'CREATE again with the same callsign and password: signed in to the account that sign-up made, on the play screen with its link');
  await t.shot('signup-recovered');
  await t.page.keyboard.press('Escape');
  await t.gone();
  check(true, 'Escape closes the play screen there');
  await t.context.close();

  // ---------- the key limit, then the server away ----------
  // what follows needs most of a minute's calls, so it starts on a new one
  await sleep(61000 - (Date.now() % 60000));
  staged = true;
  const made = await b.page.evaluate(async () => {
    for (let i = 0; i < 12; i++) {
      const r = await window.__flow('POST', '/api/auth/keys');
      if (r.status !== 201) return r.status;
    }
    return 0;
  });
  check(made === 409, 'staging: the account is at its key limit');
  // a device at the limit with nothing saved
  await b.page.evaluate(() => localStorage.removeItem('adf.agent.' + window.__adf.session.player.id));
  await b.playFromAccount();
  await b.press(b.button('New link'));
  await b.play();
  check(/key limit/i.test(await b.mask()) && await b.button('Keys').count() === 1, 'key limit: a status and the way to Keys, no blank link');
  await b.shot('play-key-limit');
  await b.press(b.button('Keys'));
  await b.page.waitForSelector('.login .account-details .row', { timeout: 20000 });
  await b.shot('keys-full');
  // ten keys are taller than a small phone: the list must scroll, top and bottom in reach
  await b.page.setViewportSize({ width: 320, height: 568 });
  await b.page.waitForTimeout(700);
  const ends = await b.page.evaluate(() => {
    const view = document.querySelector('.login'), rows = view.querySelectorAll('.account-details .row');
    view.scrollTop = 0;
    const top = view.querySelector('h1').getBoundingClientRect().top >= 0;
    view.scrollTop = view.scrollHeight;
    return top && rows[rows.length - 1].getBoundingClientRect().bottom <= innerHeight && view.scrollWidth <= view.clientWidth + 1;
  });
  check(ends, 'key limit at 320x568: the keys list scrolls from its title to its last key');
  await b.shot('keys-full-320x568-scrolled');
  await b.page.setViewportSize({ width: 390, height: 844 });
  await b.press(b.button('Back'));
  await b.play();
  await b.press(b.button('Done'));
  await b.page.route('**/api/auth/keys', (route) => route.abort());
  await b.playFromAccount();
  check(/offline/i.test(await b.mask()) && await b.button('Retry').count() === 1 && await b.button('Done').count() === 1, 'server away: a status, RETRY and a way on');
  await b.shot('play-offline');
  await b.page.unroute('**/api/auth/keys');
  await b.press(b.button('Retry'));
  await b.play();
  check(await b.button('New link').count() === 1, 'server back: RETRY recovers');
  await b.page.waitForTimeout(500);
  staged = false;
} catch (e) {
  errs.push('flow stopped: ' + redact(String(e.message || e)).slice(0, 400));
} finally {
  // Whatever happened above, no key of a throwaway account outlives the run.
  // The tool signs in for itself (the pages may be gone) and takes nothing on
  // trust: an account whose key list it cannot read at zero fails the run.
  const dirty = [];
  for (const who of accounts) {
    try { await emptied(who); } catch (e) { dirty.push(`${who.name}: ${redact(String(e?.message || e)).slice(0, 120)}`); }
  }
  check(!dirty.length, 'clean-up: every throwaway account confirmed at zero keys');
  for (const line of dirty) errs.push('CLEAN-UP FAILED, keys may be left on account ' + line);
}

console.log(failed ? `${failed} of ${passed + failed} checks failed` : `all ${passed} checks passed`);
console.log(errs.length ? errs.join('\n') : 'no errors');
await browser.close();
process.exit(failed || errs.length ? 1 : 0);
