#!/usr/bin/env node
// Like tools/shot.mjs, but can sign in first (sets the session before load)
// and run steps in order. Steps are JS run in the page, or "wait:<ms>",
// "click:<x>,<y>", "post:<path>:<json>" (server call from Node).
//   node tools/factory/shot.mjs <url> <out.png> [--mobile] [--token k-test] [--step ...]...
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const steps = args.flatMap((a, i) => (a === '--step' ? [args[i + 1]] : []));
const pos = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] || '').match(/^--(token|step|wait|name)$/));
const [url, out] = pos;
const mobile = flag('mobile');
const token = opt('token');
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1280, height: mobile ? 844 : 800 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
const problems = [];
page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678/i.test(m.text())) problems.push('console: ' + m.text()); });
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
if (token) {
  const base = new URL(url).origin;
  const me = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + token } }).then((r) => r.json()).catch(() => null);
  if (me?.player) await page.addInitScript((s) => localStorage.setItem('adf.session', JSON.stringify(s)), { token, player: me.player });
}
try {
  await page.goto(url, { waitUntil: 'load', timeout: 90000 });
  await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 90000 }).catch(() => problems.push('timeout waiting for ready'));
  for (const s of steps) {
    if (s.startsWith('wait:')) await page.waitForTimeout(Number(s.slice(5)));
    else if (s.startsWith('click:')) { const [x, y] = s.slice(6).split(',').map(Number); if (mobile) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y); await page.waitForTimeout(300); }
    else if (s.startsWith('post:')) { const [, p, ...rest] = s.split(':'); const body = rest.join(':'); await fetch(new URL(url).origin + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }); }
    else { const r = await page.evaluate(s).catch((e) => 'eval error: ' + e.message); if (r !== undefined) console.log('eval:', typeof r === 'string' ? r : JSON.stringify(r)); }
  }
  await page.waitForTimeout(Number(opt('wait', 1500)));
  await page.screenshot({ path: out });
  console.log('saved', out);
} finally {
  if (problems.length) console.log(problems.slice(0, 20).join('\n'));
  await browser.close();
}
