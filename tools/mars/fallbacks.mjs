#!/usr/bin/env node
// The machines when the engine goes away: a server of its own, a proxy in front
// of it that can be told to misbehave, and a browser that watches a working
// machine through each kind of trouble.
//
//   node tools/mars/fallbacks.mjs [--site jezero] [--out /tmp/adf-r2/fix2b/shots] [--only drop,down,restart,mismatch]
//
//   drop       the stream is cut and comes back (the browser reconnects)
//   down       the server cannot be reached for long enough that the stream is given up, then comes back
//   restart    the server is stopped cleanly and started again on the same data (the same epoch)
//   crash      the server is killed and started again on the same data (a new epoch)
//   mismatch   the server comes back on other ground than the client draws (the snapshot's terrain version differs)
//
// Through all of it every machine in the frame is watched frame by frame. It fails if one
//   - is moved faster than a machine in a hurry may go (a teleport: over 34 m/s across more than 2 m),
//   - is moved across its wheels (a slide: more than 0.5 m sideways in a frame),
//   - comes to rest in a working pose (not moving for 6 s with its tool down, or shown digging, grading or sintering),
// or if anything but the HUD's own words is written on the screen.
// Ports 4412 (server) and 4413 (proxy); DATA_DIR under /tmp/adf-r2/fix2b/fallback-data, made new.
import { chromium } from 'playwright';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const site = opt('site', 'jezero'), out = opt('out', '/tmp/adf-r2/fix2b/shots'), only = opt('only', 'drop,down,restart,crash,mismatch').split(',');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = 4412, PROXY = 4413, DATA = '/tmp/adf-r2/fix2b/fallback-data';
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the server, ours to stop and start
let server = null;
async function startServer() {
  server = spawn('node', ['server/index.js', '--dev'], { cwd: root, env: { ...process.env, PORT: String(SERVER), DATA_DIR: DATA }, stdio: 'ignore' });
  for (let i = 0; i < 120; i++) {
    const ok = await fetch(`http://127.0.0.1:${SERVER}/api/world`).then((r) => r.ok).catch(() => false);
    if (ok) return;
    await sleep(500);
  }
  throw new Error('the server did not start');
}
/** A clean stop keeps the engine's epoch; a kill (as a crash or a power cut would be) makes the next start a new one. */
async function stopServer(signal = 'SIGTERM') {
  if (!server) return;
  const gone = new Promise((r) => server.once('exit', r));
  server.kill(signal);
  await gone;
  server = null;
}

// ---- the proxy
const mode = { down: false, mismatch: false };
const streams = new Set(), sockets = new Set();
const proxy = http.createServer((req, res) => {
  if (mode.down) { req.socket.destroy(); return; }
  const rewrite = mode.mismatch && /\/api\/sites\/[^/]+\/snapshot/.test(req.url);
  const up = http.request({ host: '127.0.0.1', port: SERVER, path: req.url, method: req.method, headers: { ...req.headers, 'accept-encoding': 'identity' } }, (ur) => {
    if (rewrite) {
      const parts = [];
      ur.on('data', (d) => parts.push(d));
      ur.on('end', () => {
        const body = Buffer.concat(parts).toString('utf8').replace(/"version":"tm2-[0-9a-f]+"/, '"version":"tm2-00000000000000000000000000000000"');
        const headers = { ...ur.headers }; delete headers['content-length'];
        res.writeHead(ur.statusCode, headers); res.end(body);
      });
      return;
    }
    res.writeHead(ur.statusCode, ur.headers);
    if (/\/events\?/.test(req.url)) { streams.add(res); res.on('close', () => streams.delete(res)); }
    ur.pipe(res);
  });
  up.on('error', () => res.destroy());
  res.on('close', () => up.destroy());
  req.pipe(up);
});
proxy.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
const cut = (all) => { for (const s of all ? sockets : [...streams].map((r) => r.socket)) s.destroy(); };

// ---- the watcher, in the page
const WATCH = () => {
  const s = window.__adf.scene, log = window.__watch = { frames: 0, worst: { speed: 0, slide: 0 }, bad: [], rest: new Map(), words: new Set(), states: new Set(), since: performance.now() };
  const last = new Map();
  const tick = () => {
    if (window.__watch !== log) return;
    const t = performance.now(), ms = s.machines;
    log.frames++; log.states.add(ms.stats.state);
    for (const m of ms.list) {
      if (!m.shown || !m.seen || !m.set) { last.delete(m.key); log.rest.delete(m.key); continue; }
      const p = last.get(m.key);
      if (p && !p.stale) {
        const dx = m.x - p.x, dz = m.z - p.z, d = Math.hypot(dx, dz), dt = Math.max(1e-3, (t - p.t) / 1000), speed = d / dt;
        const side = Math.abs(-dx * Math.sin(m.yaw) - dz * Math.cos(m.yaw));
        if (speed > log.worst.speed && d > 0.5) log.worst.speed = speed;
        if (side > log.worst.slide) log.worst.slide = side;
        if (speed > 34 && d > 2) log.bad.push(`${m.key} moved ${d.toFixed(1)} m in ${(dt * 1000).toFixed(0)} ms (${m.activity})`);
        if (side > 0.5) log.bad.push(`${m.key} went ${side.toFixed(2)} m across its wheels in a frame (${m.activity})`);
        // At rest: since when, and in what pose.
        if (d > 1e-3) log.rest.delete(m.key);
        else {
          const r = log.rest.get(m.key) || { t, said: false };
          log.rest.set(m.key, r);
          const working = m.activity === 'dig' || m.activity === 'grade' || m.activity === 'sinter';
          if (!r.said && t - r.t > 6000 && ms.stats.state !== 'live' && (working || m.tool < 0.5)) { r.said = true; log.bad.push(`${m.key} stands in a working pose (${m.activity}, tool ${m.tool.toFixed(2)}) with the engine ${ms.stats.state}`); }
        }
      }
      last.set(m.key, { x: m.x, z: m.z, t, stale: false });
    }
    for (const w of document.querySelector('.hud')?.innerText.split(/\n+/) || []) if (w.trim()) log.words.add(w.trim());
    for (const w of document.querySelector('#ui')?.innerText.split(/\n+/) || []) if (w.trim()) log.words.add(w.trim());
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
const report = (page) => page.evaluate(() => { const w = window.__watch; return { frames: w.frames, seconds: (performance.now() - w.since) / 1000, worst: w.worst, bad: [...new Set(w.bad)].slice(0, 12), words: [...w.words], states: [...w.states], now: window.__adf.scene.machines.stats }; });

// ---- the run
await startServer();
await new Promise((r) => proxy.listen(PROXY, '127.0.0.1', r));
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', (e) => { if (!/WebSocket/.test(e.message)) errors.push(e.message.slice(0, 200)); });
let failed = 0;
const WORDS = /^(‹|MARS \/ [A-Z]+|TEST RANGE \/ [A-Z]+|\d\d:\d\d|SIGN IN|BASE|LANDING|PAVERS|QUARRY|REACTORS|SOLAR|[A-Z]+|[A-Z]+ ?[A-Z]*)$/;
try {
  await page.goto(`http://127.0.0.1:${PROXY}/#/mars/${site}?at=13.5`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.machines?.ready, null, { timeout: 300000 });
  await page.waitForFunction(() => window.__adf.scene.machines.stats.state === 'live', null, { timeout: 60000 });
  // Watch the quarry crew: the machines that never stop for long.
  const follow = await page.evaluate(() => {
    const s = window.__adf.scene;
    const place = (s.views[s.orbitSite()] || {}).quarry ? 'quarry' : 'base';
    s.show(place);
    return place;
  });
  await sleep(6000);
  const live = () => page.waitForFunction(() => window.__adf.scene.machines.stats.state === 'live', null, { timeout: 120000 }).then(() => true).catch(() => false);
  const scenario = async (name, steps) => {
    if (!only.includes(name)) return;
    await page.evaluate(WATCH);
    const notes = [];
    await steps(notes);
    const r = await report(page);
    const strange = r.words.filter((w) => !WORDS.test(w));
    const ok = !r.bad.length && !strange.length && !errors.length && !notes.fail;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${r.frames} frames in ${r.seconds.toFixed(0)} s at the ${follow}; fastest ${r.worst.speed.toFixed(1)} m/s, most sideways ${r.worst.slide.toFixed(2)} m; link was ${r.states.join(', ')}; ends ${r.now.state} with ${r.now.known} known, ${r.now.moving} moving${notes.length ? '; ' + notes.join('; ') : ''}`);
    for (const b of r.bad) console.log('     ', b);
    if (strange.length) console.log('      on screen:', strange.join(' | '));
    if (errors.length) console.log('      page errors:', errors.splice(0).join(' | '));
    await page.screenshot({ path: path.join(out, `${site}-fallback-${name}.png`), timeout: 120000 }).catch(() => {});
  };

  await scenario('drop', async (notes) => {
    await sleep(8000);
    cut(false);
    notes.push('stream cut once');
    await sleep(20000);
    cut(false);
    await sleep(15000);
  });
  await scenario('down', async (notes) => {
    await sleep(5000);
    mode.down = true; cut(true);
    // Long enough for the stream to be given up (90 s shut) and the machines to run out their plans.
    await sleep(125000);
    notes.push(`after 125 s away the link is ${await page.evaluate(() => window.__adf.scene.machines.stats.state)}`);
    mode.down = false;
    notes.push((await live()) ? 'live again after the server came back' : 'NOT live again after 120 s');
    await sleep(25000);
  });
  await scenario('restart', async (notes) => {
    await sleep(5000);
    const before = await page.evaluate(() => fetch(`/api/sites/${window.__adf.scene.orbitSite()}/snapshot?x=0&z=0&radius_m=16&kind=machine`).then((r) => r.json()).then((b) => b.epoch));
    await stopServer();
    await sleep(8000);
    await startServer();
    const after = await fetch(`http://127.0.0.1:${SERVER}/api/sites/${site}/snapshot?x=0&z=0&radius_m=16&kind=machine`).then((r) => r.json()).then((b) => b.epoch);
    notes.push(before === after ? 'the same epoch' : 'A NEW EPOCH AFTER A CLEAN STOP');
    notes.push((await live()) ? 'live again' : 'not live again within 120 s');
    await sleep(25000);
  });
  await scenario('crash', async (notes) => {
    await sleep(5000);
    const before = await fetch(`http://127.0.0.1:${SERVER}/api/sites/${site}/snapshot?x=0&z=0&radius_m=16&kind=machine`).then((r) => r.json()).then((b) => b.epoch);
    await stopServer('SIGKILL');
    await sleep(8000);
    await startServer();
    const after = await fetch(`http://127.0.0.1:${SERVER}/api/sites/${site}/snapshot?x=0&z=0&radius_m=16&kind=machine`).then((r) => r.json()).then((b) => b.epoch);
    notes.push(before === after ? 'THE EPOCH DID NOT CHANGE' : 'new epoch');
    // (The browser's stream comes back by itself, is told its cursor is of another epoch, and the page is read again.)
    const taken = await page.waitForFunction((e) => window.__adf.scene.machines.epoch === e && window.__adf.scene.machines.stats.state === 'live', after, { timeout: 120000 }).then(() => true).catch(() => false);
    notes.push(taken ? 'the scene follows the new epoch' : 'THE SCENE STILL HOLDS THE OLD EPOCH AFTER 120 s');
    if (!taken) notes.fail = true;
    await sleep(30000);
  });
  await scenario('mismatch', async (notes) => {
    await sleep(5000);
    mode.mismatch = true;
    await stopServer('SIGKILL');
    await sleep(5000);
    await startServer();
    // The client reads the page again (new epoch), finds other ground, and lets the machines run out.
    await page.waitForFunction(() => window.__adf.scene.machines.stats.state === 'parked', null, { timeout: 150000 }).then(() => notes.push('parked on the mismatch')).catch(() => notes.push('NEVER PARKED'));
    await sleep(40000);
    mode.mismatch = false;
  });
} finally {
  await browser.close();
  proxy.close(); cut(true);
  await stopServer();
}
console.log(failed ? `${failed} failed` : 'all held');
process.exit(failed ? 1 : 0);
