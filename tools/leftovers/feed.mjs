#!/usr/bin/env node
// Counts what the machine feed asks of the server over the HUD place tour of a
// base: stream opens (/events), machine snapshot reads, ground tile reads, and
// what was refused. Run it against the old and the new client to compare.
//
//   node tools/leftovers/feed.mjs --site jezero --label new [--view phone|desktop] [--port 4450]
//        [--dwell 4000]      wall-clock stay at each place, ms
//        [--hog 2]           hold this many streams from the same address first (a shared address: every
//                            stream of the page is refused with 429 too_many_streams)
//        [--deny 25]         answer the machine snapshot with 429 for this many seconds from the second place on
//        [--deny-tiles 20]   answer the ground tiles with 429 for this many seconds from the first place on
//        [--dpr 1.5]         device pixel ratio (software GL is slow: a flight of two seconds takes fifteen at 1.5;
//                            at 0.5 the frame rate, and so what is asked in a flight, is nearer a phone's)
//        [--out <dir>]
//
// Writes feed-<label>-<site>-<view>.json and a frame of the last place.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const site = opt('site', 'jezero'), port = opt('port', '4450'), label = opt('label', 'new'), view = opt('view', 'phone');
const out = opt('out', '/srv/workspaces/personal/scratch/adf-r3-evidence/leftovers/feed');
const dwell = Number(opt('dwell', '4000')), hog = Number(opt('hog', '0')), deny = Number(opt('deny', '0')), denyTiles = Number(opt('deny-tiles', '0')), dpr = Number(opt('dpr', '1.5'));
const suffix = `${hog ? '-hog' : ''}${deny ? '-deny' : ''}${denyTiles ? '-denytiles' : ''}${dpr !== 1.5 ? '-dpr' + dpr : ''}`;
const origin = `http://localhost:${port}`;
fs.mkdirSync(out, { recursive: true });

// A shared address: other viewers hold the two streams an address may have.
const hogs = [];
if (hog) {
  const head = await (await fetch(`${origin}/api/sites/${site}/snapshot?x=0&z=0&radius_m=1024&kind=machine`)).json();
  for (let i = 0; i < hog; i++) {
    const abort = new AbortController();
    const res = await fetch(`${origin}/api/sites/${site}/events?since=${head.seq}&epoch=${encodeURIComponent(head.epoch)}&x=0&z=0&radius_m=1024`, { signal: abort.signal });
    console.log(`  hog ${i + 1}: ${res.status}`);
    hogs.push(abort);
  }
}

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const context = await browser.newContext(view === 'phone'
  ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr, isMobile: true, hasTouch: true }
  : { viewport: { width: 1280, height: 800 }, deviceScaleFactor: dpr === 1.5 ? 1 : dpr });
const page = await context.newPage();
const t0 = Date.now();
const log = [];                          // { t, kind, status }
const kindOf = (url) => (/\/api\/sites\/[^/]+\/events\?/.test(url) ? 'stream' : /\/snapshot\?.*kind=machine/.test(url) ? 'snapshot' : /\/api\/sites\/[^/]+\/tiles\?/.test(url) ? 'tiles' : null);
page.on('response', (res) => { const kind = kindOf(res.url()); if (kind) log.push({ t: Date.now() - t0, kind, status: res.status() }); });
page.on('pageerror', (e) => console.log('  pageerror:', e.message.slice(0, 200)));
let denyUntil = 0, denied = 0;
if (deny) await page.route(/\/snapshot\?.*kind=machine/, (route) => {
  if (Date.now() < denyUntil) { denied++; return route.fulfill({ status: 429, headers: { 'Retry-After': '4', 'Content-Type': 'application/json' }, body: '{"error":"read_budget"}' }); }
  return route.continue();
});

let tilesUntil = 0, tilesDenied = 0;
if (denyTiles) await page.route(/\/api\/sites\/[^/]+\/tiles\?/, (route) => {
  if (Date.now() < tilesUntil) { tilesDenied++; return route.fulfill({ status: 429, headers: { 'Retry-After': '5', 'Content-Type': 'application/json' }, body: '{"error":"rate_limit"}' }); }
  return route.continue();
});

await page.goto(`${origin}/#/mars/${site}?at=13.5`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
// The feed's own account of itself, twice a second: its state, the machines it knows, and how many are where they were.
await page.evaluate(() => {
  const feed = window.__feed = { samples: [], last: new Map() };
  setInterval(() => {
    const m = window.__adf.scene?.machines;
    if (!m) return;
    let moved = 0;
    for (const x of m.list) { const key = x.x.toFixed(2) + ',' + x.z.toFixed(2); if (feed.last.get(x.id) !== key) moved++; feed.last.set(x.id, key); }
    feed.samples.push({ t: Math.round(performance.now()), state: m.stats.state, known: m.stats.known, moving: m.stats.moving, moved });
  }, 500);
});
await page.waitForFunction(() => ['live', 'polling'].includes(window.__adf.scene?.machines?.stats.state), null, { timeout: 120000 }).catch(() => console.log('  the feed never came up'));
const mark = (name) => { const at = Date.now() - t0; marks.push({ t: at, name }); console.log(`  ${String(at).padStart(6)} ms  ${name}`); };
const marks = [];
mark('ready');
const actions = () => page.evaluate(() => [...document.querySelectorAll('.hud .br .btn')].map((b) => b.textContent));
const tourFrom = log.length, tourT = Date.now() - t0;
await page.waitForTimeout(dwell);
const seen = new Set();
for (let i = 0; i < 8; i++) {
  const word = (await actions())[0];
  if (!word || seen.has(word)) break;
  seen.add(word);
  if (deny && i === 1) denyUntil = Date.now() + deny * 1000;
  if (denyTiles && i === 0) { tilesUntil = Date.now() + denyTiles * 1000; mark('tiles refused from here'); }
  const button = page.locator('.hud .br .btn').first();
  if (view === 'phone') await button.tap(); else await button.click();
  const place = await page.evaluate(async () => {
    const sc = window.__adf.scene, frame = () => new Promise((r) => requestAnimationFrame(r));
    for (let k = 0; k < 20 && !sc.orbit.goal; k++) await frame();
    let frames = 0;
    while (sc.orbit.goal && frames < 3000) { await frame(); frames++; }
    return sc.orbit.place;
  });
  mark(`at ${word} (${place})`);
  await page.waitForTimeout(dwell);
  if (place === 'base') break;
}
if (deny) { const left = denyUntil - Date.now(); if (left > 0) await page.waitForTimeout(left); mark('snapshot allowed again'); await page.waitForTimeout(12000); }
mark('tour over');
const samples = await page.evaluate(() => window.__feed.samples);
// (the new client keeps its own count of what it asked: the two must agree)
const own = await page.evaluate(() => { const s = window.__adf.scene.machines.stats; return s.pages === undefined ? null : { pages: s.pages, streams: s.streams, moves: s.moves, refusedPages: s.refusedPages, refusedStreams: s.refusedStreams, tiles: s.tiles, refusedTiles: s.refusedTiles }; });
await page.screenshot({ path: path.join(out, `feed-${label}-${site}-${view}${suffix}.png`), timeout: 240000 });

const tour = log.slice(tourFrom);
const count = (kind, ok) => tour.filter((e) => e.kind === kind && (ok === undefined || (ok ? e.status < 400 : e.status >= 400))).length;
const states = {};
for (const s of samples) states[s.state] = (states[s.state] ?? 0) + 1;
// The longest stretch with no word from the server at all: no stream held and no snapshot answered.
let gap = 0, since = null;
const good = tour.filter((e) => e.kind === 'snapshot' && e.status < 400).map((e) => e.t);
for (const s of samples) {
  const t = s.t;                                         // page clock: only spans are compared
  if (s.state === 'live') { since = null; continue; }
  since ??= t;
  gap = Math.max(gap, t - since);
}
// The longest stretch in which no machine at all moved (half-second samples), with machines known.
let still = 0, run = 0;
for (const s of samples) { if (s.known > 0 && s.moved === 0) { run += 0.5; still = Math.max(still, run); } else run = 0; }
const result = {
  site, label, view, hog, deny, dwell_ms: dwell, tour_s: Math.round((Date.now() - t0 - tourT) / 1000), places: marks.length - 2,
  stream_opens: count('stream'), stream_refused: count('stream', false),
  snapshots: count('snapshot'), snapshots_refused: count('snapshot', false) , snapshots_denied_by_test: denied,
  tiles: count('tiles'), tiles_refused: count('tiles', false), tiles_denied_by_test: tilesDenied,
  tiles_denied_per_second: denyTiles ? Math.round(tilesDenied / denyTiles * 10) / 10 : undefined, dpr, client_counts_since_load: own,
  statuses: tour.reduce((acc, e) => { const k = e.kind + ' ' + e.status; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
  feed_states_half_seconds: states, longest_not_live_s: Math.round(gap / 100) / 10, longest_nothing_moved_s: still,
  least_known: Math.min(...samples.map((s) => s.known)), most_known: Math.max(...samples.map((s) => s.known)),
  good_snapshots: good.length, marks,
};
fs.writeFileSync(path.join(out, `feed-${label}-${site}-${view}${suffix}.json`), JSON.stringify({ ...result, log: tour, samples }, null, 1));
const { marks: _m, ...brief } = result;
console.log(JSON.stringify(brief, null, 1));
for (const abort of hogs) abort.abort();
await browser.close();
