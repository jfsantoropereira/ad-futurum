// Shared helpers for the factory checks: API calls, a page with the frame
// loop stopped (we step and render by hand), taps, HUD readouts.
import { chromium } from 'playwright';
import { computeDesign } from '../../shared/design.js';

export const BASE = process.env.BASE || 'http://127.0.0.1:4423';
export const OUT = process.env.OUT || '/tmp/adf-r2/factory2-shots';
export const log = (k, v) => console.log(k, JSON.stringify(v));

export async function api(path, token, method = 'GET', body) {
  const r = await fetch(BASE + '/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: body == null ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
export const PASSWORD = 'factory test only';
export async function signup(name) {
  const r = await api('auth/signup', null, 'POST', { name, password: PASSWORD });
  if (r.status !== 201) throw new Error(`signup ${name} ${r.status}: ${r.data.error}`);
  return r.data;
}
export const player = async (name) => (await signup((name + Date.now().toString(36)).slice(0, 20))).token;
export const manifest = async (token, ship = 1) => (await api(`manifest?ship=${ship}`, token)).data;
export const setMode = (token, mode, ship = 1) => api('manifest', token, 'PATCH', { mode, ship });
export const addCargo = (token, design_id, add, slot, ship = 1) => api('manifest/items', token, 'POST', { design_id, add, slot, ship });
export const setQty = (token, design_id, qty, slot, ship = 1) => api('manifest/items', token, 'POST', { design_id, qty, slot, ship });
export async function save(token, name, parts, extra = {}) {
  const r = await api('designs', token, 'POST', { design: { format: 'adf/0', name, parts, ...extra } });
  if (!r.data.id) throw new Error('save ' + name + ' ' + JSON.stringify(r));
  return r.data.id;
}
export const shelf = (m, id) => m.items.filter((i) => !id || i.design_id === id).map((i) => [i.slot ?? -1, i.qty]);
/** A box of a given size whose shell gives roughly this mass. */
export function shellFor(size, mass) {
  let lo = 0.0005, hi = Math.min(...size) / 2;
  const at = (shell) => computeDesign({ name: 'p', parts: [{ type: 'box', material: 'aluminum', size, shell }] }).mass_kg;
  for (let i = 0; i < 32; i++) { const mid = (lo + hi) / 2; if (at(mid) < mass) lo = mid; else hi = mid; }
  return hi;
}
export async function founderId(name) {
  const r = await api('designs?published=1&limit=100');
  return r.data.designs.find((d) => d.name === name && d.owner?.name === 'FOUNDER')?.id;
}

export async function launch() {
  return chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
}

/**
 * A page on the factory. opts: { mobile = true, landscape, token, before(page) }.
 * The frame loop is stopped; step() advances and draws.
 */
export async function open(browser, path, opts = {}) {
  const mobile = opts.mobile ?? true;
  const viewport = opts.landscape ? { width: 844, height: 390 } : mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
  const p = await ctx.newPage();
  p.errors = [];
  p.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) p.errors.push(e.message); });
  p.writes = [];
  p.on('request', (r) => { if (/\/api\/manifest/.test(r.url()) && r.method() !== 'GET') p.writes.push({ method: r.method(), body: r.postDataJSON?.() ?? null }); });
  if (opts.token) {
    const me = (await api('me', opts.token)).data;
    await p.addInitScript((auth) => localStorage.setItem('adf.session', JSON.stringify(auth)), { token: opts.token, player: me.player });
  }
  if (opts.before) await opts.before(p);
  await p.goto(BASE + path);
  await p.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.test, null, { timeout: 90000, polling: 100 });
  await p.evaluate(() => window.__adf.renderer.setAnimationLoop(null));
  await step(p, 30);
  return p;
}

export async function step(p, n = 40, render = true) {
  return p.evaluate(({ n, render }) => {
    const { scene, renderer } = window.__adf;
    for (let i = 0; i < n; i++) scene.update?.(0.1);
    if (render) { if (scene.render) scene.render(renderer); else renderer.render(scene.scene, scene.camera); }
    return { ...renderer.info.render };
  }, { n, render });
}
export const state = (p) => p.evaluate(() => window.__adf.scene.test.state());
export const hook = (p, key, ...args) => p.evaluate(({ key, args }) => window.__adf.scene.test[key](...args), { key, args });
export const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
export async function until(p, fn, arg, timeout = 8000) {
  await p.waitForFunction(fn, arg, { timeout, polling: 50 });
}
export async function tapButton(p, label, scope = '') {
  const b = (scope ? p.locator(scope) : p).getByRole('button', typeof label === 'string' ? { name: label, exact: true } : { name: label });
  if (await p.evaluate(() => navigator.maxTouchPoints > 0)) await b.tap({ timeout: 5000 }); else await b.click({ timeout: 5000 });
}
export const ui = (p) => p.evaluate(() => ({
  crumb: document.querySelector('.hud .crumb')?.innerText.replace(/\n/g, ' | '),
  stats: document.querySelector('.hud .bl')?.innerText.replace(/\n/g, ' '),
  actions: [...document.querySelectorAll('.hud .br button')].map((x) => x.textContent + (x.classList.contains('primary') ? '*' : '') + (x.disabled ? '(off)' : '')),
  tags: [...document.querySelectorAll('.fx-tag:not([hidden])')].map((x) => x.textContent + (x.classList.contains('bad') ? '(accent)' : '')),
  tabs: [...document.querySelectorAll('.fx-switch .btn')].filter((b) => b.offsetWidth).map((b) => b.textContent + (b.classList.contains('on') ? '*' : '')),
}));
export async function shot(p, name, n = 40) {
  await step(p, n);
  await p.screenshot({ path: `${OUT}/${name}.png` });
  return `${OUT}/${name}.png`;
}
