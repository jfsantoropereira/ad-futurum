// Every write of the economy, driven through the screens on a phone viewport,
// on the real routes of a server started by serve.mjs --fresh (its cargo:
// Prime with a fabricator and a digger on one plot, bia with a digger). The other
// players' side of each deal (posting what Prime takes, lending to what Prime
// asks) is done by them over HTTP, as their agents would.
//
//   node tools/screens/writes.mjs [--url http://127.0.0.1:4347] [--out <dir>] [--deliver | --grid] [--at 12.5]
//
// --grid: the site grid on a fresh landing. Prime offers his spare power, bia
// asks for power into her bank, iohollow and test link to them, a link is
// stopped, and test pulls what bia owes him; each through the screens.
//
// --deliver: only the slow two, on a fresh landing: bia's digger fills up on her
// plot, Prime orders soil at his fabricator, bia delivers it (all through the
// screens), it lands and is paid; then Prime builds from it, watches the job
// move, and stops it.
//
// Prints each button's answer (the word beside it) and saves a picture of
// the moments worth seeing.
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = path.resolve(root, '../adf-market-data/screens');
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const url = option('url', 'http://127.0.0.1:4347');
const out = path.resolve(option('out', path.join(scratch, 'shots')));
mkdirSync(out, { recursive: true });
const tokens = JSON.parse(readFileSync(path.join(scratch, 'data/tokens.json'), 'utf8'));
const who = Object.fromEntries(Object.entries(tokens).map(([id, v]) => [v.name, { id, token: v.token }]));
const SOL = 88775244;
const hour = option('at', '12.5');             // the local solar hour the pages are drawn at (the world's own clock is real)

async function call(as, method, route, body) {
  const res = await fetch(url + route, { method, headers: { Authorization: 'Bearer ' + who[as].token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  if (!res.ok) console.log(`  (${as} ${method} ${route}: ${res.status} ${JSON.stringify(json)})`);
  return json;
}
const things = async (x, z) => (await (await fetch(`${url}/api/sites/jezero/things?x=${x}&z=${z}&radius_m=85`)).json()).things.map((r) => ({ ...r.thing, now: r.state }));
const land = (await (await fetch(`${url}/api/sites/jezero/land?x=1500&z=-3200&radius_m=2048`)).json()).parcels.filter((p) => p.kind === 'plot');
const plotOf = (name, ship = 1) => land.find((p) => p.owner.name === name && p.ship === ship);
const mid = (p) => [(p.rect[0] + p.rect[2]) / 2, (p.rect[1] + p.rect[3]) / 2];
const on = async (name, ship = 1) => things(...mid(plotOf(name, ship)));

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
async function page(as) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await context.addInitScript((s) => localStorage.setItem('adf.session', JSON.stringify(s)), { token: who[as].token, player: { id: who[as].id, name: as } });
  const p = await context.newPage();
  p.on('pageerror', (e) => console.log('  pageerror:', e.message));
  await p.goto(url + `/#/mars/jezero?econ=market&at=${hour}`, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.orbitSite?.(), null, { timeout: 180000 });
  await p.waitForTimeout(6000);
  return p;
}
const shot = async (p, name) => { const file = path.join(out, name + '.png'); await p.screenshot({ path: file }); console.log('  saved', file); };
const results = [];
function note(what, text) { results.push([what, text]); console.log(`${what.padEnd(34)} ${text}`); }

/** The word beside a button once it has answered (the page says it as an event, as the row may be drawn again at once). */
async function answer(p, button) {
  await p.evaluate(() => { window.__answers = []; if (!window.__listening) { window.__listening = true; document.addEventListener('econ-answer', (e) => window.__answers.push(e.detail.answer)); } });
  await button.click();
  for (let i = 0; i < 120; i++) {
    await p.waitForTimeout(250);
    const said = await p.evaluate(() => window.__answers[0]);
    if (said) return said;
  }
  return '(no answer in 30 s)';
}
/** Opens a row of a table by its text and presses one of the buttons under it. */
async function rowAct(p, rowText, buttonText, prepare) {
  await p.evaluate(() => { document.querySelector('.econ-body').scrollTop = 0; });
  const row = p.locator('.econ-t tr.tap', { hasText: rowText }).first();
  if (!(await row.count())) return '(no such row)';
  if (!(await row.evaluate((r) => r.classList.contains('mark')))) await row.click();
  await p.waitForTimeout(400);
  const more = p.locator('tr.more').first();
  if (prepare) await prepare(more);
  return answer(p, more.locator('button', { hasText: buttonText }).first());
}
/** Picks the first option of a select whose words include `text`. */
async function choose(sel, text) {
  // (The choices come from the player's holdings, read once the page has the site's plots: wait for them.)
  for (let i = 0; i < 120 && !(await sel.evaluate((s, t) => [...s.options].some((x) => x.value && x.textContent.includes(t)), text)); i++) await sel.page().waitForTimeout(500);
  await sel.evaluate((s, t) => { const o = [...s.options].find((x) => x.value && x.textContent.includes(t)); if (o) { s.value = o.value; s.dispatchEvent(new Event('change')); } }, text);
}
/** Fills a post form and presses its button. fields: [select text | input value, ...] in order. */
async function post(p, form, fields) {
  const f = p.locator(`[data-form="${form}"]`);
  await f.scrollIntoViewIfNeeded();
  const inputs = f.locator('select, input');
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] == null) continue;
    const el = inputs.nth(i);
    if ((await el.evaluate((e) => e.tagName)) === 'SELECT') await choose(el, fields[i]); else await el.fill(String(fields[i]));
  }
  return answer(p, f.locator('.econ-acts button').first());
}
/** The screens' word for the books after a write: the next reads, and a picture. */
async function settle(p, name) { await kick(p); if (name) await shot(p, name); }
const tag = hour === '12.5' ? 'noon' : 'night';
/** Jezero's local solar hour on the server's clock (serve.mjs --clock-ltst/--clock-rate), from its own reads. */
async function serverHour() {
  const t = (await (await fetch(`${url}/api/sites/jezero/balances`)).json()).time;
  const { localSolarTime } = await import(path.join(root, 'shared/marstime.js'));
  return localSolarTime(77.45, t);
}
const linkSent = async (seller) => ((await (await fetch(`${url}/api/sites/jezero/orders?commodity=power`)).json()).orders ?? [])
  .flatMap((o) => o.links ?? []).filter((l) => l.seller === who[seller].id).reduce((s, l) => s + (l.sent_mJ ?? 0), 0) / 1000;
/**
 * --grid2, on a server started with --cargo grid and a fast clock before dawn: CenatoPork (arrays, no bank) offers
 * his spare power, bia links her bank to it at night and it moves only once the sun is up; test (a fabricator, no
 * bank) buys power into his fabricator from iohollow's bank and builds with it.
 */
async function nightToDay() {
  const hourNow = await serverHour();
  note('server clock at start', `${hourNow.toFixed(2)} h at Jezero`);
  // test's digger fills its hopper and tips it into his own fabricator (his agent's orders); Prime pays him 1 GJ to buy power with.
  const tp = plotOf('test').rect, tt = await on('test');
  const mole = tt.find((x) => x.name === 'Mole 1'), fab = tt.find((x) => x.name === 'Fabricator');
  await call('test', 'PUT', `/api/machines/${mole.id}/program`, { steps: [
    { kind: 'dig', from: [tp[0] + 15, tp[1] + 15], to: [tp[0] + 19, tp[1] + 19], depth_m: 0.2 },
    { kind: 'transfer', to: fab.id, seconds: 900 },
  ] });
  await call('Prime', 'POST', '/api/pay', { to: who.test.id, site: 'jezero', J: 1e9 });
  const c = await page('CenatoPork');
  note('post: sell spare power', await post(c, 'psell', ['MY SPARE POWER', '1.1', '500 MJ', '3']));
  await c.close();
  const b = await page('bia');
  await kick(b);
  note('link into spare power (night)', await rowAct(b, 'CENATOPORK', 'LINK', async (more) => { await choose(more.locator('select'), 'BANK'); await more.locator('input').fill('300 MJ'); }));
  await kick(b);
  await b.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  await shot(b, 'grid2-night-link');
  note('sent at night', `${(await linkSent('CenatoPork')) / 1e6} MJ at ${(await serverHour()).toFixed(2)} h`);
  const t = await page('test');
  note('post: buy power into a fabricator', await post(t, 'pbuy', ['FABRICATOR', '1.0', '200 MJ', '3']));
  await t.close();
  const io = await page('iohollow');
  await kick(io);
  note('link a bank to the fabricator', await rowAct(io, 'TEST', 'LINK', async (more) => { await choose(more.locator('select'), 'BANK'); await more.locator('input').fill('200 MJ'); }));
  await io.close();
  // Dawn: wait for CenatoPork's spare power to move.
  let sent = 0;
  for (let i = 0; i < 120 && !(sent > 0); i++) { await b.waitForTimeout(15000); sent = await linkSent('CenatoPork'); }
  note('sent after dawn', `${sent / 1e6} MJ at ${(await serverHour()).toFixed(2)} h`);
  await kick(b);
  await b.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  await shot(b, 'grid2-day-link');
  await b.close();
  // test builds with the bought power, from the fabricator's card.
  const t2 = await page('test');
  await t2.goto(url + `/#/mars/jezero?at=${hour}&pick=${fab.id}`, { waitUntil: 'load' });
  await t2.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.orbitSite?.(), null, { timeout: 180000 });
  await t2.evaluate(([x, z]) => Object.assign(window.__adf.scene.orbit, { tx: x, tz: z + 12, dist: 60, pitch: 30, yaw: 200, goal: null, place: null }), fab.state.pos);
  let soil = 0;
  for (let i = 0; i < 60 && !(soil > 0.02); i++) { await t2.waitForTimeout(10000); soil = (await (await fetch(`${url}/api/machines/${fab.id}`)).json()).state?.load_m3 ?? 0; }
  note('soil in the fabricator', `${soil.toFixed(3)} m³`);
  await t2.waitForTimeout(8000);
  await t2.locator('.econ-card button', { hasText: 'BUILD' }).first().click();
  await t2.waitForTimeout(3000);
  await t2.locator('.econ-card tr.tap', { hasText: 'GNAT' }).first().click();
  await t2.waitForTimeout(500);
  note('build on bought power', await answer(t2, t2.locator('.econ-card tr.more button').first()));
  await t2.waitForTimeout(60000);
  await shot(t2, 'grid2-build');
  const f = await (await fetch(`${url}/api/machines/${fab.id}`)).json();
  note('fabricator', JSON.stringify({ build: f.thing.build, power: f.thing.current?.power && { gen: f.thing.current.power.generation_Wh, sto: f.thing.current.power.storage_Wh, grid: f.thing.current.power.grid_Wh } }));
  const r = ((await (await fetch(`${url}/api/sites/jezero/deliveries?commodity=power`)).json()).deliveries ?? []).map((d) => `${d.order_kind} ${d.into_kind ?? ''} ${Math.round(d.given_mJ / 1e6)} kJ ${d.price_mJ_per_J} mJ/J`);
  note('receipts', r.join('; '));
  await t2.close();
}
/** --zero: a power offer and a socket at a price of nothing, through the screens; a link to it, and the slot count after. */
async function zeroPrices() {
  const p = await page('Prime');
  note('post: sell power at 0', await post(p, 'psell', ['BATTERY BANK', '0', '50 MJ', '3']));
  note('post: socket at 0', await post(p, 'socket', ['BANK', '0']));
  await p.close();
  const b = await page('bia');
  await kick(b);
  note('link to the free offer', await rowAct(b, 'PRIME', 'LINK', async (more) => { await choose(more.locator('select'), 'BANK'); await more.locator('input').fill('20 MJ'); }));
  await kick(b); await kick(b);
  await b.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  note('slots shown', await b.locator('.econ-label', { hasText: 'MY POWER LINKS' }).innerText());
  await shot(b, `zero-${tag}-bia-links`);
  await b.evaluate(() => { document.querySelector('.econ-body').scrollTop = 0; });
  await shot(b, `zero-${tag}-market`);
  await b.close();
  const offers = ((await (await fetch(`${url}/api/sites/jezero/orders?commodity=power`)).json()).orders ?? []).map((o) => `${o.kind} ${o.price_mJ_per_J} mJ/J links ${(o.links ?? []).map((l) => l.taker_id === who.bia.id ? 'bia' : l.taker_id).join(',')}`);
  const sockets = ((await (await fetch(`${url}/api/sites/jezero/sockets`)).json()).sockets ?? []).map((x) => `${x.bank} at ${x.price}`);
  note('server: power orders', offers.join('; ')); note('server: sockets', sockets.join('; '));
}
/** --slots: the counters on screen against the server's holdings read, after a posting, a link, a pull and a withdraw. */
async function slotCounts() {
  const server = async (name) => { const s = (await call(name, 'GET', '/api/sites/jezero/holdings')).slots; return `${s.links.used} OF ${s.links.limit} LINK SLOTS · ${s.postings.used} OF ${s.postings.limit} POSTINGS`; };
  const onScreen = async (pg) => {
    await kick(pg);
    return pg.evaluate(() => { const t = document.querySelector('.econ-body').innerText; return `${t.match(/\d+ OF \d+ LINK SLOTS/)?.[0] ?? '—'} · ${t.match(/\d+ OF \d+ POSTINGS/)?.[0] ?? '—'}`; });
  };
  const compare = async (what, name, pg) => { const a = await onScreen(pg), b = await server(name); note(`${what} (${name})`, `${a === b ? 'SAME' : 'DIFFERENT'}: screen ${a} | read ${b}`); };
  const p = await page('Prime');
  await compare('before', 'Prime', p);
  note('post: sell power', await post(p, 'psell', ['BATTERY BANK', '1.2', '1.5 GJ', '3']));
  await compare('after a posting', 'Prime', p);
  const b = await page('bia');
  await kick(b);
  note('link', await rowAct(b, 'PRIME', 'LINK', async (more) => { await choose(more.locator('select'), 'BANK'); await more.locator('input').fill('1 GJ'); }));
  await compare('after a link', 'bia', b);
  await b.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  await shot(b, 'slots-bia-link');
  await b.close();
  // bia's bank owes Prime for what has arrived: Prime pulls some of it back over the grid, at par.
  await p.waitForTimeout(30000);
  await tab(p, 'LEDGER');
  await kick(p);
  note('pull', (await p.locator('[data-form="pull"]').count()) ? await post(p, 'pull', ['BIA', 'BANK', '100 MJ']) : '(nothing owed yet)');
  await tab(p, 'MARKET');
  await compare('after a pull', 'Prime', p);
  await p.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  await shot(p, 'slots-prime-pull');
  note('withdraw', await rowAct(p, 'PRIME', 'WITHDRAW'));
  await compare('after a withdraw', 'Prime', p);
  await p.evaluate(() => [...document.querySelectorAll('.econ-note-line')].find((l) => l.textContent.includes('POSTINGS'))?.scrollIntoView({ block: 'center' }));
  await shot(p, 'slots-prime-postings');
  await p.close();
}
async function gridFlow() {
  const p = await page('Prime');
  // (From a bank: spare power is only what an owner's own banks cannot take, and banks land at 30%, so there is none yet.)
  note('post: sell power', await post(p, 'psell', ['BATTERY BANK', '1.2', '1.5 GJ', '3']));
  const b = await page('bia');
  note('post: buy power', await post(b, 'pbuy', ['BATTERY BANK', '0.9', '100 MJ', '3']));
  await settle(b, `grid-${tag}-offers`);
  // (One address reads for every page here: the posters' pages are shut once their offers are up.)
  await p.close(); await b.close();
  const io = await page('iohollow');
  await kick(io);
  note('link into a sell', await rowAct(io, 'PRIME', 'LINK', async (more) => { await choose(more.locator('select'), 'BANK'); await more.locator('input').fill('1.2 GJ'); }));
  // A link stopped while it runs: iohollow's, twenty seconds in (a gigajoule takes the grid a minute or two).
  await io.waitForTimeout(20000);
  await kick(io);
  await io.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  await shot(io, `grid-${tag}-running-iohollow`);
  note('stop a link', await rowAct(io, 'BUYING FROM', 'STOP'));
  await settle(io, `grid-${tag}-stopped-iohollow`);
  await io.close();
  const t = await page('test');
  await kick(t);
  note('link out to a buy', await rowAct(t, 'BIA', 'LINK', async (more) => { await choose(more.locator('select'), 'BANK'); await more.locator('input').fill('60 MJ'); }));
  // Let it flow a while, then look at the links from both ends.
  await t.waitForTimeout(60000);
  await kick(t);
  await t.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  await shot(t, `grid-${tag}-links-test`);
  const flows = ((await (await fetch(`${url}/api/sites/jezero/orders?commodity=power`)).json()).orders ?? []).flatMap((o) => (o.links ?? []).map((l) => `${o.kind} ${o.id} link ${l.id}: sent ${Math.round((l.sent_mJ ?? 0) / 1e6)} kJ`));
  flows.push(...((await (await fetch(`${url}/api/sites/jezero/deliveries?commodity=power`)).json()).deliveries ?? []).map((r) => `receipt ${r.seq}: ${Math.round(r.given_mJ / 1e6)} kJ sent at ${r.price_mJ_per_J} mJ/J`));
  note('flows after a minute', flows.join('; '));
  // test is owed by bia now (her bank was paid for in title at 0.9): he pulls it from her bank into his, at par.
  await tab(t, 'LEDGER');
  await t.evaluate(() => document.querySelector('[data-form="pull"]')?.scrollIntoView({ block: 'center' }));
  await shot(t, `grid-${tag}-pull-form`);
  const pulled = await t.locator('[data-form="pull"]').count() ? await post(t, 'pull', ['BIA', 'BANK']) : '(no pull form: nothing owed)';
  note('pull what I am owed', pulled);
  await tab(t, 'MARKET');
  await t.waitForTimeout(30000);
  await kick(t);
  await t.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
  await shot(t, `grid-${tag}-pulling`);
  // The balance line of the one who was owed, before and after.
  await t.locator('.econ-tabs button', { hasText: 'CLOSE' }).click();
  await shot(t, `grid-${tag}-line-test`);
  await t.close();
}
async function deliverAndBuild() {
  const bia = await on('bia'), prime = await on('Prime');
  const fab = prime.find((t) => t.name === 'Fabricator'), biaMole = bia.find((t) => t.name === 'Mole 1');
  const bp = plotOf('bia').rect, started = Date.now();
  // bia's digger fills its hopper on her plot (her agent's order), on the side nearest Prime's plot.
  const p = await page('Prime');
  // (Run again after a delivery has landed: only the build.)
  const done = (await (await fetch(`${url}/api/sites/jezero/deliveries`)).json()).deliveries.length > 0;
  if (!done) {
  // (Open ground on her plot, clear of what landed on it: a cut next to a placement is refused and the order ends at once.)
  const load = async () => (await on('bia')).find((t) => t.id === biaMole.id)?.now?.load_m3 ?? 0;
  if (await load() < 0.05) await call('bia', 'POST', `/api/machines/${biaMole.id}/command`, { kind: 'dig', from: [bp[0] + 80, bp[1] + 65], to: [bp[0] + 84, bp[1] + 69], depth_m: 0.2 });
  const open = (await (await fetch(`${url}/api/sites/jezero/orders`)).json()).orders.some((o) => o.bin === fab.id);
  if (!open) note('post: order soil', await post(p, 'order', ['FABRICATOR', 'ANY SOIL', '1', '20 MJ', '3']));
  for (let i = 0; i < 80; i++) { const m = (await on('bia')).find((t) => t.id === biaMole.id); if ((m?.now?.load_m3 ?? 0) > 0.05 && m.status !== 'running') break; await p.waitForTimeout(5000); }
  note('digger loaded', `${(await load()).toFixed(3)} m³`);
  const b = await page('bia');
  await kick(b);
  note('deliver (take an order)', await rowAct(b, 'FABRICATOR', 'DELIVER', (more) => choose(more.locator('select'), 'MOLE')));
  // The drive and the unload: the order is paid on arrival.
  let landed = null;
  for (let i = 0; i < 120 && !landed; i++) { landed = (await (await fetch(`${url}/api/sites/jezero/deliveries`)).json()).deliveries[0]; if (!landed) await b.waitForTimeout(10000); }
  note('delivery landed', landed ? `${landed.m3.toFixed(3)} m³ for ${landed.price_J} J after ${Math.round((Date.now() - started) / 60000)} min` : '(not within 20 min)');
  await kick(b);
  await b.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('SOIL WANTED'))?.scrollIntoView());
  await shot(b, 'deliver-tape');
  await tab(b, 'LEDGER');
  await b.evaluate(() => { document.querySelector('.econ-body').scrollTop = 700; });
  await shot(b, 'deliver-ledger');
  await b.close();
  }
  // Prime builds the smallest design from the soil, from the fabricator's card.
  await p.goto(url + `/#/mars/jezero?at=12.5&pick=${fab.id}`, { waitUntil: 'load' });
  await p.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.orbitSite?.(), null, { timeout: 180000 });
  await p.evaluate(([x, z]) => Object.assign(window.__adf.scene.orbit, { tx: x, tz: z + 12, dist: 60, pitch: 30, yaw: 200, goal: null, place: null }), fab.state.pos);
  await p.waitForTimeout(9000);
  await p.locator('.econ-card button', { hasText: 'BUILD' }).first().click();
  await p.waitForTimeout(3000);
  await p.locator('.econ-card tr.tap', { hasText: 'GNAT' }).first().click();
  await p.waitForTimeout(500);
  note('build (fabricator)', await answer(p, p.locator('.econ-card tr.more button').first()));
  for (let i = 0; i < 18; i++) { await p.waitForTimeout(10000); if (await p.locator('.econ-card', { hasText: 'POWER FROM' }).count()) break; }
  await p.waitForTimeout(60000);
  note('build progress', (await p.locator('.econ-card').innerText()).split('\n').filter((l) => /BUILDING|POWER FROM|GENERATORS|BANKS|%/.test(l)).join(' | ') || '(none shown)');
  await shot(p, 'build-running');
  const stop = p.locator('.econ-card button', { hasText: 'STOP BUILD' });
  note('stop a build', (await stop.count()) ? await answer(p, stop.first()) : '(no job shown)');
  await p.waitForTimeout(12000);
  await shot(p, 'build-stopped');
  await p.close();
}
const tab = async (p, name) => { await p.locator('.econ-tabs button', { hasText: name }).click(); await p.waitForTimeout(2500); };
const kick = (p) => p.waitForTimeout(16000);       // the books are read every 15 s

try {
  if (args.includes('--slots')) await slotCounts(); else if (args.includes('--zero')) await zeroPrices(); else if (args.includes('--grid2')) await nightToDay(); else if (args.includes('--grid')) await gridFlow(); else if (args.includes('--deliver')) await deliverAndBuild(); else {
  // ---- what the others put up for Prime to take
  const bia = await on('bia'), prime = await on('Prime'), test = await on('test'), io = await on('iohollow');
  const biaPup = bia.find((t) => t.name === 'Pup'), primePup = prime.find((t) => t.name === 'Pup'), ioPup = io.find((t) => t.name === 'Pup');
  const fab = prime.find((t) => t.name === 'Fabricator'), mole = prime.find((t) => t.name === 'Mole 1'), biaMole = bia.find((t) => t.name === 'Mole 1');
  const now = Date.now();
  // bia's digger fills its hopper on her plot, for the delivery later on.
  const bp = plotOf('bia').rect;
  await call('bia', 'POST', `/api/machines/${biaMole.id}/command`, { kind: 'dig', from: [bp[0] + 10, bp[3] - 60], to: [bp[0] + 14, bp[3] - 56], depth_m: 0.2 });
  await call('bia', 'POST', '/api/offers', { side: 'sell', thing: biaPup.id, price_J: 2e9, expires: Math.floor(now + 3 * SOL) });
  await call('test', 'POST', '/api/offers', { side: 'buy', site: 'jezero', design_id: primePup.design_id, price_J: 2.5e9, expires: Math.floor(now + 6 * SOL) });
  await call('iohollow', 'POST', '/api/rentals', { thing: ioPup.id, price_J_per_sol: 100e6, max_sols: 3, deposit_J: 200e6 });
  await call('test', 'POST', '/api/loans', { pledge: { plot: plotOf('test').id }, J: 1e9, repay_J: 1.1e9, due: Math.floor(now + 6 * SOL) });
  await call('CenatoPork', 'POST', '/api/offers', { side: 'sell', thing: (await on('CenatoPork')).find((t) => t.kind === 'machine').id, price_J: 50e9, expires: Math.floor(now + 3 * SOL) });

  const p = await page('Prime');
  // ---- takes
  note('buy from an offer (too dear)', await rowAct(p, '50.0 GJ', 'BUY'));
  note('buy from an offer', await rowAct(p, '2.00 GJ', 'BUY'));
  await kick(p);
  note('sell into a buy offer', await rowAct(p, 'BUY PUP', 'SELL', (more) => choose(more.locator('select'), 'PUP')));
  note('rent', await rowAct(p, 'FREE', 'RENT', (more) => more.locator('input').fill('1')));
  await kick(p);
  await shot(p, 'writes-rented');
  note('return a rental', await rowAct(p, 'PRIME', 'RETURN'));
  note('lend', await rowAct(p, 'PLOT TEST', 'LEND'));
  await kick(p);

  // ---- posts, and taking each back
  note('post: sell', await post(p, 'sell', ['MOLE', '3 GJ', '2']));
  await kick(p);
  note('withdraw an offer', await rowAct(p, '3.00 GJ', 'WITHDRAW'));
  await kick(p);
  note('post: buy', await post(p, 'buy', ['PUP', '1 GJ', '2']));
  await kick(p);
  note('withdraw a buy offer', await rowAct(p, '1.00 GJ', 'WITHDRAW'));
  note('post: rent out', await post(p, 'rent', ['MOLE', '80 MJ', '3', '100 MJ']));
  await kick(p);
  note('withdraw a rental', await rowAct(p, '80.0 MJ', 'WITHDRAW'));
  note('post: socket', await post(p, 'socket', ['BANK', '1.25']));
  await kick(p);
  await shot(p, 'writes-socket');
  note('close a socket', await rowAct(p, '1.25 J/J', 'CLOSE SOCKET'));
  note('post: borrow', await post(p, 'borrow', ['PLOT', '500 MJ', '550 MJ', '5']));
  await kick(p);
  const loans = (await (await fetch(`${url}/api/sites/jezero/loans`)).json()).loans;
  const mineLoan = loans.find((l) => l.borrower_id === who.Prime.id && !l.lender_id);
  if (mineLoan) await call('bia', 'POST', `/api/loans/${mineLoan.id}/take`, {});
  await kick(p);
  note('repay a loan', await rowAct(p, '500 MJ', 'REPAY'));
  note('post: order soil', await post(p, 'order', ['FABRICATOR', 'REGOLITH', '1', '20 MJ', '3']));
  await kick(p);
  await shot(p, 'writes-order');

  // ---- bia delivers soil to the order from her digger, through the screens too
  const b = await page('bia');
  for (let i = 0; i < 40; i++) { const m = (await on('bia')).find((t) => t.id === biaMole.id); if ((m?.now?.load_m3 ?? 0) > 0.05 && m.status !== 'running') break; await b.waitForTimeout(3000); }
  note('deliver (take an order)', await rowAct(b, 'FABRICATOR', 'DELIVER', (more) => choose(more.locator('select'), 'MOLE')));
  await kick(b);
  await b.close();

  // ---- the ledger's own: pay, give, accept
  await tab(p, 'LEDGER');
  note('post: pay', await post(p, 'pay', ['BIA', '1.5 MJ']));
  note('post: give', await post(p, 'give', ['PUP', 'BIA']));
  const gifts = (await (await fetch(`${url}/api/sites/jezero/gifts`)).json()).gifts;
  note('(bia accepts the gift over HTTP)', gifts.length ? JSON.stringify((await call('bia', 'POST', `/api/gifts/${gifts[0].id}/accept`))?.id ?? null) : 'no gift');
  await kick(p);
  await p.evaluate(() => { document.querySelector('.econ-body').scrollTop = 300; });
  await shot(p, 'writes-ledger-after');

  // ---- the delivery order's remainder taken back, once the delivery has landed (or not)
  await tab(p, 'MARKET');
  for (let i = 0; i < 20; i++) { if ((await (await fetch(`${url}/api/sites/jezero/deliveries`)).json()).deliveries.length) break; await p.waitForTimeout(5000); }
  await kick(p);
  await p.evaluate(() => { const b = document.querySelector('.econ-body'); b.scrollTop = b.scrollHeight; });
  await shot(p, 'writes-deliveries');
  note('withdraw a delivery order', await rowAct(p, 'FABRICATOR', 'WITHDRAW'));

  // ---- the fabricator: BUILD from its card
  await p.locator('.econ-tabs button', { hasText: 'CLOSE' }).click();
  await p.goto(url + `/#/mars/jezero?at=12.5&pick=${fab.id}`, { waitUntil: 'load' });
  await p.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.orbitSite?.(), null, { timeout: 180000 });
  await p.evaluate(([x, z]) => Object.assign(window.__adf.scene.orbit, { tx: x, tz: z + 12, dist: 60, pitch: 30, yaw: 200, goal: null, place: null }), fab.state.pos);
  await p.waitForTimeout(9000);
  await p.locator('.econ-card button', { hasText: 'BUILD' }).first().click();
  await p.waitForTimeout(3000);
  await shot(p, 'writes-build-list');
  await p.locator('.econ-card tr.tap', { hasText: 'LAMP POST' }).first().click();
  await p.waitForTimeout(500);
  note('build (fabricator)', await answer(p, p.locator('.econ-card tr.more button').first()));
  await p.waitForTimeout(11000);
  await shot(p, 'writes-building');
  const stop = p.locator('.econ-card button', { hasText: 'STOP BUILD' });
  note('stop a build', (await stop.count()) ? await answer(p, stop.first()) : '(no job shown)');
  await p.close();
  }
} finally {
  await browser.close();
  console.log('\n' + results.map(([a, b]) => `${a}: ${b}`).join('\n'));
}
