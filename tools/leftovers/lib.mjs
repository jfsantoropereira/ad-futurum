// Shared helpers for the leftovers checks. Each script plays one fix at 390x844
// with touch and at 1280x800 against a dev server of your own:
//   ADF_ADMIN_KEY=<any test string> PORT=4450 DATA_DIR=<off /tmp> node server/index.js --dev
//   node tools/leftovers/<script>.mjs [base]        (default http://localhost:4450)
// OUT=<dir> for the screenshots, ADMIN=<the server's ADF_ADMIN_KEY> for cargo.mjs.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BASE = process.argv[2] || 'http://localhost:4450';
export const OUT = process.env.OUT || '/srv/workspaces/personal/scratch/adf-r3-evidence/leftovers/shots';
export const ADMIN = process.env.ADMIN || 'leftovers-test-admin-key-1234567890';
fs.mkdirSync(OUT, { recursive: true });

export const VIEWS = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
};

export async function api(route, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = r.status === 204 ? null : await r.json().catch(() => null);
  return { status: r.status, data };
}

/** A fresh password account. */
export async function account(prefix = 'lo') {
  const name = prefix + randomBytes(3).toString('hex');
  const pass = 'leftovers-' + randomBytes(6).toString('hex');
  const r = await api('/api/auth/signup', { method: 'POST', body: { name, password: pass } });
  if (r.status !== 201) throw new Error('signup ' + r.status + ' ' + JSON.stringify(r.data));
  return { name, pass, token: r.data.token, player: r.data.player };
}

/** A Season 0 design under a name of its own, saved by `acct`. Returns its id. */
export async function saveDesign(acct, file, name) {
  const design = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/season0', file), 'utf8'));
  design.name = name;
  const r = await api('/api/designs', { method: 'POST', token: acct.token, body: { design } });
  if (r.status >= 300) throw new Error('save ' + r.status + ' ' + JSON.stringify(r.data));
  return r.data.id;
}

export const browser = () => chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });

/** A page in one of VIEWS, signed in as `acct` when given (its session where the game keeps it). */
export async function page(b, view, acct) {
  const context = await b.newContext(VIEWS[view]);
  if (acct) {
    await context.addInitScript(([s]) => {
      if (!sessionStorage.getItem('lo.seeded')) { localStorage.setItem('adf.session', s); sessionStorage.setItem('lo.seeded', '1'); }
    }, [JSON.stringify({ token: acct.token, player: acct.player })]);
  }
  const p = await context.newPage();
  p.errs = [];
  // (the dev server's hot-reload socket is not the game's: it is closed here on purpose)
  p.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) p.errs.push('pageerror ' + e.message); });
  p.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678|Failed to load resource/.test(m.text())) p.errs.push('console ' + m.text()); });
  return p;
}

export const ready = (p, timeout = 300000) => p.waitForFunction(() => window.__adf?.ready === true, null, { timeout });
export const shot = async (p, name) => { const file = path.join(OUT, name + '.png'); await p.screenshot({ path: file, timeout: 240000 }); return file; };

let failed = 0;
export function check(what, ok, detail = '') {
  if (!ok) failed++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '   ' + detail : ''}`);
  return ok;
}
export const done = () => { console.log(failed ? `${failed} FAILED` : 'all ok'); process.exit(failed ? 1 : 0); };
