#!/usr/bin/env node
// Two things the place tour does not meet (feed.mjs is the tour).
//   node tools/leftovers/feed-edges.mjs refused [--port 4450]
//       The first machine page is answered 429 (Retry-After 4) for 20 s. Nothing may be drawn where it is not, what
//       is asked must slow down, and the feed must come up by itself when the server takes the request again.
//   node tools/leftovers/feed-edges.mjs restart --pid <server pid> --start "<command that starts it again>"
//       The server is stopped under an open stream and started again 10 s later. The machines
//       in hand are played on meanwhile and followed again afterwards. Only for a server of your own.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2), mode = args[0];
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const origin = `http://localhost:${opt('port', '4450')}`;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true })).newPage();
const t0 = Date.now(), log = [];
const kindOf = (url) => (/\/api\/sites\/[^/]+\/events\?/.test(url) ? 'stream' : /\/snapshot\?.*kind=machine/.test(url) ? 'snapshot' : /\/api\/sites\/[^/]+\/tiles\?/.test(url) ? 'tiles' : null);
page.on('response', (res) => { const kind = kindOf(res.url()); if (kind) log.push({ t: Date.now() - t0, kind, status: res.status() }); });
page.on('requestfailed', (req) => { const kind = kindOf(req.url()); if (kind) log.push({ t: Date.now() - t0, kind, status: 'failed' }); });
const errors = [];
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) errors.push(e.message); });
const state = () => page.evaluate(() => { const m = window.__adf.scene?.machines; if (!m) return null; return { state: m.stats.state, known: m.stats.known, shown: m.list.filter((x) => x.shown).length, moving: m.stats.moving }; });
const say = (what, s) => console.log(`  ${String(Date.now() - t0).padStart(6)} ms  ${what}  ${JSON.stringify(s)}`);
const line = () => log.map((e) => `${(e.t / 1000).toFixed(0)}${e.kind === 'stream' ? 'S' : e.kind === 'tiles' ? 't' : 'n'}${e.status === 200 ? '' : ':' + e.status}`).join(' ');
let failed = 0;
const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}   ${detail}`); };

if (mode === 'refused') {
  let until = Date.now() + 1e9, denied = 0;
  await page.route(/\/snapshot\?.*kind=machine/, (route) => {
    if (Date.now() < until) { denied++; return route.fulfill({ status: 429, headers: { 'Retry-After': '4', 'Content-Type': 'application/json' }, body: '{"error":"read_budget"}' }); }
    return route.continue();
  });
  await page.goto(`${origin}/#/mars/jezero?at=13.5`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
  until = Date.now() + 20000;
  const seen = [];
  for (let i = 0; i < 10; i++) { await page.waitForTimeout(2000); seen.push(await state()); }
  say('after 20 s of refusals', seen.at(-1));
  check('what is asked slows down under refusal', denied >= 2 && denied <= 6, `${denied} machine pages asked in the time it was refused (ready to +20 s)`);
  check('no stream and no ground asked for meanwhile', !log.some((e) => e.kind !== 'snapshot'), line());
  check('nothing is drawn as known while nothing is known', seen.every((s) => s.known === 0));
  await page.waitForFunction(() => ['live', 'polling'].includes(window.__adf.scene?.machines?.stats.state) && window.__adf.scene.machines.stats.known > 0, null, { timeout: 60000 }).catch(() => {});
  const after = await state();
  say('once the server takes it again', after);
  check('the feed comes up by itself', ['live', 'polling'].includes(after.state) && after.known > 0, `${Math.round((Date.now() - until) / 1000)} s after the refusals ended`);
  await page.waitForTimeout(4000);
  check('and the stream is opened', (await state()).state === 'live', line());
} else if (mode === 'restart') {
  const pid = Number(opt('pid')), start = opt('start');
  if (!pid || !start) { console.log('restart needs --pid and --start'); process.exit(2); }
  await page.goto(`${origin}/#/mars/jezero?at=13.5`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
  await page.waitForFunction(() => window.__adf.scene?.machines?.stats.state === 'live', null, { timeout: 120000 });
  await page.waitForTimeout(3000);
  const before = await state(), epoch0 = await page.evaluate(() => window.__adf.scene.machines.epoch);
  say('following', before);
  process.kill(pid);
  const downAt = Date.now() - t0;
  const seen = [];
  for (let i = 0; i < 5; i++) { await page.waitForTimeout(2000); seen.push(await state()); }
  say('server stopped for 10 s', seen.at(-1));
  check('the machines in hand are still shown and still moving', seen.every((s) => s.shown >= before.shown - 1) && seen.some((s) => s.moving > 0), seen.map((s) => `${s.state} shown ${s.shown} moving ${s.moving}`).join('; '));
  const asked = log.filter((e) => e.t > downAt).length;
  check('it is not hammered while it is away', asked <= 6, `${asked} requests in 10 s: ${log.filter((e) => e.t > downAt).map((e) => e.kind + ' ' + e.status).join(', ')}`);
  const child = spawn('bash', ['-c', start], { detached: true, stdio: 'ignore' });
  child.unref();
  const upAt = Date.now();
  // (An engine stopped in good order keeps its epoch; one that was killed starts another. Either is followed.)
  const polled = log.length;
  await page.waitForFunction(() => window.__adf.scene.machines.stats.state === 'polling', null, { timeout: 30000 }).catch(() => {});
  for (let i = 0; i < 90 && !log.slice(polled).some((e) => e.kind === 'snapshot' && e.status === 200); i++) await page.waitForTimeout(1000);
  const after = await state(), epoch1 = await page.evaluate(() => window.__adf.scene.machines.epoch);
  say(`server back (${epoch1 === epoch0 ? 'the same epoch' : 'another epoch'})`, after);
  check('its machine page is read again, and they are followed', log.slice(polled).some((e) => e.kind === 'snapshot' && e.status === 200) && after.known > 0 && ['live', 'polling'].includes(after.state), `${Math.round((Date.now() - upAt) / 1000)} s after it was started`);
  console.log('  waiting for the stream to be opened again (a minute or so, spread) ...');
  await page.waitForFunction(() => window.__adf.scene.machines.stats.state === 'live', null, { timeout: 120000 }).catch(() => {});
  check('and the stream is opened again', (await state()).state === 'live', line());
} else { console.log('refused | restart'); process.exit(2); }
check('no page errors', !errors.length, errors.join(' | '));
await browser.close();
process.exit(failed ? 1 : 0);
