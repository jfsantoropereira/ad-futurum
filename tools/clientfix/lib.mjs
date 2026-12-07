// Shared helpers for the client fix checks. Each script plays one fix at
// 390x844 with touch and at 1280x800 against a dev server:
//   node tools/clientfix/<script>.mjs [base]   (default http://127.0.0.1:4490)
import { chromium } from 'playwright';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

export const BASE = process.argv[2] || 'http://127.0.0.1:4490';
export const OUT = process.env.OUT || '/srv/workspaces/personal/scratch/adf-r3-evidence/clientfix2/shots';
fs.mkdirSync(OUT, { recursive: true });

export const VIEWS = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
};

export async function api(path, { method = 'GET', body, token, from } = {}) {
  const headers = {};
  // (a server started with ADF_TRUST_PROXY=loopback counts each test account at its own address)
  if (from) headers['X-Forwarded-For'] = from;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = r.status === 204 ? null : await r.json().catch(() => null);
  return { status: r.status, data };
}

/** A fresh password account. */
export async function account(prefix = 'cf') {
  const name = prefix + randomBytes(3).toString('hex');
  const pass = 'clientfix-' + randomBytes(6).toString('hex');
  const from = `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${1 + (randomBytes(1)[0] % 250)}`;
  const r = await api('/api/auth/signup', { method: 'POST', body: { name, password: pass }, from });
  if (r.status !== 201) throw new Error('signup ' + r.status + ' ' + JSON.stringify(r.data));
  return { name, pass, token: r.data.token, player: r.data.player };
}

export async function browser() {
  return chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
}

/** A page in one of VIEWS, signed in as `acct` when given. */
export async function page(b, view, acct) {
  const context = await b.newContext(VIEWS[view]);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE }).catch(() => {});
  if (acct) {
    await context.addInitScript(([s]) => {
      if (!sessionStorage.getItem('cf.seeded')) {
        localStorage.setItem('adf.session', s);
        sessionStorage.setItem('cf.seeded', '1');
      }
    }, [JSON.stringify({ token: acct.token, player: acct.player })]);
  }
  const p = await context.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678|Failed to load resource/.test(m.text())) errs.push('console ' + m.text()); });
  p.errs = errs;
  return p;
}

export const ready = (p, timeout = 240000) => p.waitForFunction(() => window.__adf?.ready === true, null, { timeout });

export async function goto(p, hash) {
  await p.goto(BASE + '/' + hash, { waitUntil: 'load', timeout: 120000 });
  await ready(p);
  await p.waitForTimeout(2500);
}

export async function shot(p, name) {
  const file = `${OUT}/${name}.png`;
  await p.screenshot({ path: file, timeout: 240000 });
  console.log('shot', file);
  return file;
}

/** What the HUD shows, and where its corners are. */
export const hud = (p) => p.evaluate(() => {
  const vis = (s) => [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()).filter(Boolean);
  const box = (s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && r.width ? { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) } : null; };
  return { hash: location.hash, crumb: vis('.hud .tl'), stats: vis('.hud .bl .stat'), actions: vis('.hud .br button'), bl: box('.hud .bl'), br: box('.hud .br:not(.up)'), up: box('.hud .br.up') };
});

/** True when the stats box and any action row overlap. */
export function overlaps(h) {
  const hit = (a, b) => a && b && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
  return hit(h.bl, h.br) || hit(h.bl, h.up);
}

export async function tap(p, sel, re) {
  const loc = re ? p.locator(sel, { hasText: re }).first() : p.locator(sel).first();
  if (await p.evaluate(() => matchMedia('(pointer: coarse)').matches)) await loc.tap({ timeout: 10000 });
  else await loc.click({ timeout: 10000 });
}
export const action = (p, re) => tap(p, '.hud .br button', re);

export function check(ok, what) {
  console.log((ok ? 'PASS ' : 'FAIL ') + what);
  if (!ok) process.exitCode = 1;
}
