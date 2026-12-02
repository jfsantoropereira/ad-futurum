#!/usr/bin/env node
// Batch screenshots for the factory, one browser, several pages in a row.
// Each shot: { name, url, token?, mobile?, steps: [js | 'wait:ms' | 'tap:x,y'], wait }
//   node tools/factory/cargo-shot.mjs shots.json outdir
import { chromium } from 'playwright';
import fs from 'node:fs';

const [file, out] = process.argv.slice(2);
const shots = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
for (const s of shots) {
  const mobile = !!s.mobile;
  const ctx = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  const page = await ctx.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/vite|WebSocket|24678|403/i.test(m.text())) problems.push('console: ' + m.text()); });
  if (s.token) {
    const me = await fetch(new URL(s.url).origin + '/api/me', { headers: { Authorization: 'Bearer ' + s.token } }).then((r) => r.json()).catch(() => null);
    if (me?.player) await page.addInitScript((v) => localStorage.setItem('adf.session', JSON.stringify(v)), { token: s.token, player: me.player });
  }
  const t0 = Date.now();
  try {
    await page.goto(s.url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 120000 }).catch(() => problems.push('timeout waiting for ready'));
    for (const st of s.steps || []) {
      if (st.startsWith('wait:')) await page.waitForTimeout(Number(st.slice(5)));
      else if (st.startsWith('tap:')) { const [x, y] = st.slice(4).split(',').map(Number); if (mobile) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y); await page.waitForTimeout(300); }
      else { const r = await page.evaluate(st).catch((e) => 'eval error: ' + e.message); if (r !== undefined) console.log(s.name, 'eval:', typeof r === 'string' ? r : JSON.stringify(r)); }
    }
    await page.waitForTimeout(s.wait ?? 2500);
    await page.screenshot({ path: `${out}/${s.name}.png` });
    console.log('saved', s.name, ((Date.now() - t0) / 1000).toFixed(0) + 's');
  } catch (e) { problems.push(String(e.message)); }
  if (problems.length) console.log(s.name, problems.slice(0, 8).join('\n'));
  await ctx.close();
}
await browser.close();
