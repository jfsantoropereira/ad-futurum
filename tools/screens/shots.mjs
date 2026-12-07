// Phone-size pictures of the economy screens, from a server started by
// tools/screens/serve.mjs, and the Mars scene's frame time with and without
// them.
//
//   node tools/screens/shots.mjs [--url http://127.0.0.1:4347] [--out <dir>] [--only name,name] [--frames]
//
// Signed-in pictures sign in as a player of <data>/tokens.json (made by
// serve.mjs --fresh) by putting the session where the client keeps it.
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
const only = option('only', '')?.split(',').filter(Boolean);
const tag = option('tag', '');                  // a prefix for the pictures (before, after)
const hour = option('at', '');                 // a local solar hour for every picture (12.5: noon), or the real time
const width = Number(option('w', 390));         // the phone's width in CSS pixels
const tokens = JSON.parse(readFileSync(path.join(scratch, 'data/tokens.json'), 'utf8'));
const player = (name) => { const [id, v] = Object.entries(tokens).find(([, v]) => v.name === name); return { token: v.token, player: { id, name } }; };
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
async function page(as) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  if (as) await context.addInitScript((s) => localStorage.setItem('adf.session', JSON.stringify(s)), player(as));
  const p = await context.newPage();
  p.on('pageerror', (e) => console.log('  pageerror:', e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) console.log('  console:', m.text()); });
  return p;
}
async function open(p, hash, base = url) {
  if (hour && !hash.includes('at=')) hash += (hash.includes('?') ? '&' : '?') + 'at=' + hour;
  await p.goto(base + '/' + hash, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.orbitSite?.(), null, { timeout: 180000 });
}
const look = (p, at) => p.evaluate((at) => { const o = window.__adf.scene.orbit; Object.assign(o, { goal: null, place: null, ...at }); }, at);
const shot = async (p, name, wait = 2500) => { await p.waitForTimeout(wait); const file = path.join(out, (tag ? tag + '-' : '') + name + '.png'); await p.screenshot({ path: file }); console.log('saved', file); };
const tapWorld = (p, x, z, y = 0) => p.evaluate(([x, y, z]) => {
  const s = window.__adf.scene, v = new s.camera.position.constructor(x, s.terrain.heightApprox(x, z) + y, z).project(s.camera);
  return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight];
}, [x, y, z]);

const PRIME_PLOT = [950, -3550];
// The landing field: what players landed, by day (local noon) and by night.
const field = (at) => async () => {
  const p = await page('Prime');
  const when = at === 12.5 ? 'noon' : 'night';
  await open(p, `#/mars/jezero?at=${at}`);
  await look(p, { tx: PRIME_PLOT[0] + 10, tz: PRIME_PLOT[1] - 30, dist: 150, pitch: 24, yaw: 205 });
  await shot(p, `landed-plot-${when}`, 14000);
  await look(p, { tx: 900, tz: -3560, dist: 620, pitch: 26, yaw: 160 });
  await shot(p, `landed-field-${when}`, 12000);
  console.log('  landed:', JSON.stringify(await p.evaluate(() => window.__adf.scene.landed?.stats?.() ?? null)));
  return p;
};
/** A player's order, as an agent would give it (for a machine seen moving). */
async function order(as, id, action) {
  const res = await fetch(url + `/api/machines/${encodeURIComponent(id)}/command`, { method: 'POST', headers: { Authorization: 'Bearer ' + player(as).token, 'Content-Type': 'application/json' }, body: JSON.stringify(action) });
  console.log('  command:', res.status, (await res.text()).slice(0, 120));
}
// Fifty plots of twenty things each, put into the landed things on the page (as rows, the way the world's come) to see
// what a full landing field costs the frame: the time of landed.update() and the frame, before and after, and the draw calls.
async function stress() {
  const p = await page('Prime');
  await open(p, '#/mars/jezero?at=12.5');
  await look(p, { tx: 700, tz: -3700, dist: 900, pitch: 30, yaw: 200 });
  await p.waitForTimeout(10000);
  const measure = (label) => p.evaluate(async (label) => {
    const s = window.__adf.scene, L = s.landed, r = window.__adf.renderer;
    const frames = await new Promise((done) => { const t = []; let last = performance.now(); const step = (now) => { t.push(now - last); last = now; if (t.length < 120) requestAnimationFrame(step); else done(t); }; requestAnimationFrame(step); });
    frames.sort((a, b) => a - b);
    // landed.update() alone, the camera nudged each call so that near and far are worked out again every time (its worst case).
    const cam = s.camera.position, t0 = performance.now();
    for (let i = 0; i < 60; i++) { cam.x += i % 2 ? 6 : -6; L.update(1 / 60, s.camera); }
    const each = (performance.now() - t0) / 60;
    return { label, ...L.stats(), calls: r.info.render.calls, frame_median_ms: Math.round(frames[60]), update_worst_ms: Math.round(each * 100) / 100 };
  }, label);
  console.log('  ' + JSON.stringify(await measure('as landed')));
  await p.evaluate(() => {
    const D = ['c0c2c001aa9d', 'e827da3a7728', 'e827da3a7728', 'a8a37fefcb16', 'a8a37fefcb16', 'f4d46fc38c9c'];
    const rows = [];
    for (let k = 0; k < 50; k++) {
      const cx = -500 + (k % 10) * 200, cz = -3000 - Math.floor(k / 10) * 200;
      for (let i = 0; i < 20; i++) {
        const d = i === 0 ? D[0] : D[1 + (i % 5)], machine = d === 'f4d46fc38c9c';
        rows.push({ id: `stress-${k}-${i}`, site: 'jezero', name: 'Stress', kind: machine ? 'machine' : 'placement', design_id: d, deployed: true,
          owner: { id: 'stress', name: 'stress' }, state: { pos: i === 0 ? [cx, cz] : [cx - 45 + (i % 5) * 22, cz - 40 + Math.floor(i / 5) * 22], heading: 0, battery_Wh: 0 }, plan: [] });
      }
    }
    window.__adf.scene.landed.feed(rows);
  });
  await p.waitForTimeout(15000);
  console.log('  ' + JSON.stringify(await measure('with 1,000 more')));
  await shot(p, 'landed-stress', 500);
  await look(p, { tx: 400, tz: -3400, dist: 120, pitch: 25, yaw: 200 });
  await p.waitForTimeout(6000);
  console.log('  ' + JSON.stringify(await measure('1,000 more, camera among them')));
  await shot(p, 'landed-stress-near', 500);
  return p;
}
/** Moves the camera's target until a point of the world is drawn at (px, py) CSS pixels: the card's corner of the screen. */
async function bring(p, at, px, py) {
  for (let i = 0; i < 8; i++) {
    const [ex, ey] = await p.evaluate(([x, y, z, px, py]) => {
      const s = window.__adf.scene, v = new s.camera.position.constructor(x, y, z).project(s.camera);
      return [(v.x + 1) / 2 * innerWidth - px, (1 - v.y) / 2 * innerHeight - py];
    }, [...at, px, py]);
    if (Math.hypot(ex, ey) < 12) return true;
    // Screen right is the camera's right on the ground; screen up is away from the camera.
    await p.evaluate(([ex, ey]) => {
      // (index.js: the camera's forward on the ground is (-sin, cos) of its yaw, its right (-cos, -sin).)
      const o = window.__adf.scene.orbit, yaw = o.yaw * Math.PI / 180, k = o.dist / 1200;
      o.tx += (-Math.cos(yaw) * ex + Math.sin(yaw) * ey) * k;
      o.tz += (-Math.sin(yaw) * ex - Math.cos(yaw) * ey) * k;
    }, [ex, ey]);
    await p.waitForTimeout(700);
  }
  return false;
}
const SHOTS = {
  // The site grid as two players see it after writes.mjs --grid: the power offers and their links, and the ledger's pull.
  async grid_views() {
    for (const who of option('who', 'Prime,iohollow').split(',')) {
      const p = await page(who);
      await open(p, '#/mars/jezero?econ=market');
      await p.waitForTimeout(8000);
      await shot(p, `grid-${who}-market`, 500);
      await p.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('MY POWER LINKS'))?.scrollIntoView());
      await shot(p, `grid-${who}-mine`, 500);
      await p.locator('.econ-tabs button', { hasText: 'LEDGER' }).click();
      await p.waitForTimeout(6000);
      await shot(p, `grid-${who}-ledger-top`, 500);
      await p.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('BALANCES'))?.scrollIntoView());
      await shot(p, `grid-${who}-ledger`, 500);
      await p.locator('.econ-tabs button', { hasText: 'CLOSE' }).click();
      await shot(p, `grid-${who}-line`, 1500);
      await p.context().close();
    }
    return null;
  },
  // The card and the line over what can stand behind them: the Starship, a bank, bright ground, a shadow; by day and by night.
  async legibility() {
    const p = await page('Prime');
    for (const at of [12.5, 0.5]) {
      const when = at === 12.5 ? 'noon' : 'night';
      await open(p, `#/mars/jezero?at=${at}`);
      await look(p, { tx: PRIME_PLOT[0] + 40, tz: PRIME_PLOT[1], dist: 70, pitch: 28, yaw: 200 });
      await p.waitForTimeout(10000);
      const things = await p.evaluate(() => window.__adf.scene.landed.rows().filter((r) => r.thing.owner.name === 'Prime').map((r) => ({ id: r.thing.id, name: r.thing.name, pos: r.pos })));
      const ship = things.find((t) => t.name === 'Starship'), bank = things.find((t) => t.name === 'Battery bank'), fab = things.find((t) => t.name === 'Fabricator') ?? bank;
      const g = (x, z) => p.evaluate(([x, z]) => window.__adf.scene.terrain.heightApprox(x, z), [x, z]);
      // The ground on the side of the ship away from the sun, where its shadow falls (by night: everything is dark).
      const sun = await p.evaluate(() => { let best = null; window.__adf.scene.scene.traverse((o) => { if (o.isDirectionalLight && (!best || o.intensity > best.intensity)) best = o; }); const d = best.position.clone().sub(best.target.position); return [d.x, d.z].map((v) => v / Math.hypot(d.x, d.z)); });
      const shade = [ship.pos[0] - sun[0] * 9, ship.pos[1] - sun[1] * 9];
      const behind = [
        ['ship', [ship.pos[0], (await g(...ship.pos)) + 18, ship.pos[1]]],
        ['bank', [bank.pos[0], (await g(...bank.pos)) + 1.5, bank.pos[1]]],
        ['ground', [ship.pos[0] + 60, await g(ship.pos[0] + 60, ship.pos[1] + 40), ship.pos[1] + 40]],
        ['shadow', [shade[0], await g(...shade), shade[1]]],
      ];
      await p.evaluate((id) => { location.hash = `#/mars/jezero?at=${new URLSearchParams(location.hash.split('?')[1]).get('at')}&pick=${id}`; }, fab.id);
      await p.waitForTimeout(6000);
      for (const [name, point] of behind) {
        // (The pick above entered the site again and put the camera back at its opening view: start from the point.)
        await look(p, { tx: point[0], tz: point[2], dist: 60, pitch: 28, yaw: 200 });
        await p.waitForTimeout(1500);
        if (!(await bring(p, point, 120, 260))) console.log(`  ${when} ${name}: not brought behind the card`);
        await shot(p, `legible-${when}-${name}`, 3000);
      }
    }
    return p;
  },
  // Two honest sales of the Pup made (tools/screens/sales.mjs), a third on offer: under the offer and on its card, what it has sold for.
  async observed() {
    const p = await page(null);
    await open(p, '#/mars/jezero?econ=market&at=12.5');
    await p.waitForTimeout(5000);
    await p.locator('.econ-t tr.tap').first().click();
    await shot(p, 'observed-offer', 1000);
    return p;
  },
  async observed_card() {
    const p = await page(null);
    const offer = (await (await fetch(url + '/api/sites/jezero/offers')).json()).offers[0];
    await open(p, `#/mars/jezero?at=12.5&pick=${offer.asset_id}`);
    await look(p, { tx: offer.pos[0], tz: offer.pos[1] - 30, dist: 70, pitch: 30, yaw: 200 });
    await shot(p, 'observed-card', 10000);
    return p;
  },
  // An offer and a sale opened: what the design has sold for here, and a sale marked as sold back.
  async market_rows() {
    const p = await page(null);
    await open(p, '#/mars/jezero?econ=market');
    await p.waitForTimeout(6000);
    await p.locator('.econ-t tr.tap', { hasText: 'BACK' }).first().click();
    await p.waitForTimeout(800);
    await shot(p, 'market-sold-back', 500);
    await p.locator('.econ-t tr.tap').first().click();
    await shot(p, 'market-offer-open', 800);
    return p;
  },
  // A machine with no orders: its card says it is asleep.
  async asleep() {
    const p = await page('Prime');
    await open(p, '#/mars/jezero');
    await look(p, { tx: PRIME_PLOT[0] + 40, tz: PRIME_PLOT[1] - 10, dist: 70, pitch: 30, yaw: 200 });
    await p.waitForTimeout(10000);
    const pup = await p.evaluate(() => window.__adf.scene.landed.rows().find((r) => r.thing.name === 'Pup' && r.thing.owner.name === 'Prime')?.thing.id);
    await open(p, `#/mars/jezero?pick=${pup}`);
    await look(p, { tx: PRIME_PLOT[0] + 40, tz: PRIME_PLOT[1] - 10, dist: 70, pitch: 30, yaw: 200 });
    await shot(p, 'card-asleep', 9000);
    return p;
  },
  // The market's soil: what is wanted and what has been delivered and paid.
  async market_soil() {
    const p = await page('bia');
    await open(p, '#/mars/jezero?econ=market');
    await p.waitForTimeout(6000);
    await p.evaluate(() => [...document.querySelectorAll('.econ-label')].find((l) => l.textContent.includes('SOIL WANTED'))?.scrollIntoView());
    await shot(p, 'market-soil', 500);
    return p;
  },
  // The base from each of its places, by day: for a before and after of a change to the site files.
  async base_views() {
    const p = await page(null);
    for (const site of ['jezero', 'korolev']) {
      await open(p, `#/mars/${site}?at=12.5&econ=0`);
      await p.waitForFunction((s) => window.__adf.scene.orbitSite?.() === s, site, { timeout: 180000 });
      for (const place of ['base', 'landing', 'quarry', 'reactors', 'solar']) {
        const has = await p.evaluate(([s, k]) => !!window.__adf.scene.views?.[s]?.[k], [site, place]);
        if (!has) { console.log(`  ${site} has no ${place} view`); continue; }
        await p.evaluate((k) => window.__adf.scene.show(k), place);
        await shot(p, `base-${site}-${place}`, 9000);
      }
    }
    return p;
  },
  landed_stress: stress,
  // The balance line at its widest: every figure in it made a large one (TJ), in place, to see that it keeps to one line.
  async line_wide() {
    const p = await page('Prime');
    await open(p, '#/mars/jezero');
    await p.waitForTimeout(4000);
    // (As index.js does after drawing the line: closed up when it would not fit as it is.)
    await p.evaluate(() => { const l = document.querySelector('.econ-line'); for (const e of l.querySelectorAll('.num')) e.textContent = '999 TJ'; l.classList.remove('tight'); if (l.scrollWidth > l.clientWidth) l.classList.add('tight'); });
    const r = await p.evaluate(() => { const l = document.querySelector('.econ-line'); return { scroll: l.scrollWidth, client: l.clientWidth, right: l.getBoundingClientRect().right, vw: innerWidth }; });
    console.log('  line:', JSON.stringify(r), r.scroll <= r.client ? 'fits' : 'CLIPPED');
    await shot(p, 'line-wide', 500);
    return p;
  },
  // Prime's Pup driven across its plot: two pictures four seconds apart.
  async landed_moving() {
    const p = await page('Prime');
    await open(p, '#/mars/jezero?at=12.5');
    await look(p, { tx: PRIME_PLOT[0], tz: PRIME_PLOT[1], dist: 150, pitch: 30, yaw: 200 });
    await p.waitForTimeout(10000);
    const [pup, at] = await p.evaluate(() => { const r = window.__adf.scene.landed.rows().find((r) => r.thing.name === 'Pup' && r.thing.owner.name === 'Prime'); return [r?.thing.id, r?.pos]; });
    const to = [at[0] < 940 ? at[0] + 45 : at[0] - 45, at[1] + 20];
    await look(p, { tx: (at[0] + to[0]) / 2, tz: (at[1] + to[1]) / 2, dist: 70, pitch: 32, yaw: 200 });
    await p.waitForTimeout(5000);
    await order('Prime', pup, { kind: 'go_to', pos: to });
    await shot(p, 'landed-moving-1', 5000);
    await shot(p, 'landed-moving-2', 4000);
    return p;
  },
  landed_noon: field(12.5),
  landed_night: field(0.5),
  // A spectator on the base: the site line.
  async spectator_base() {
    const p = await page(null);
    await open(p, '#/mars/jezero');
    await shot(p, 'spectator-base', 4000);
    return p;
  },
  // A spectator over the landing field: the plots drawn on the ground; tap one.
  async spectator_plot() {
    const p = await page(null);
    await open(p, '#/mars/jezero');
    await look(p, { tx: 1250, tz: -3400, dist: 1100, pitch: 42, yaw: 160 });
    await shot(p, 'spectator-plots', 5000);
    // The plot whose middle is nearest the middle of the screen.
    const [x, y] = await p.evaluate(async () => {
      const s = window.__adf.scene, land = await (await fetch('/api/sites/jezero/land?x=1300&z=-3300&radius_m=2048')).json();
      const at = land.parcels.filter((q) => q.kind === 'plot').map((q) => {
        const cx = (q.rect[0] + q.rect[2]) / 2, cz = (q.rect[1] + q.rect[3]) / 2;
        const v = new s.camera.position.constructor(cx, s.terrain.heightApprox(cx, cz), cz).project(s.camera);
        return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight, Math.hypot(v.x, v.y) + (v.z > 1 ? 9 : 0)];
      }).sort((a, b) => a[2] - b[2]);
      return at[0];
    });
    await p.touchscreen.tap(x, y);
    await shot(p, 'spectator-plot-card', 5000);
    return p;
  },
  // A founder machine, tapped (the camera follows it): its card.
  async spectator_machine() {
    const p = await page(null);
    await open(p, '#/mars/jezero?pick=season0-jezero-machine-hauler-1');
    await shot(p, 'spectator-machine-card', 6000);
    return p;
  },
  async spectator_ledger() {
    const p = await page(null);
    await open(p, '#/mars/jezero?econ=ledger');
    await shot(p, 'spectator-ledger', 4000);
    await p.evaluate(() => { const b = document.querySelector('.econ-body'); b.scrollTop = b.scrollHeight; });
    await shot(p, 'spectator-ledger-end', 800);
    return p;
  },
  async spectator_market() {
    const p = await page(null);
    await open(p, '#/mars/jezero?econ=market');
    await shot(p, 'spectator-market', 5000);
    return p;
  },
  // Signed in as Prime, over their own plot: the balance line, a bank's card.
  async player_plot() {
    const p = await page('Prime');
    await open(p, '#/mars/jezero');
    await look(p, { tx: PRIME_PLOT[0], tz: PRIME_PLOT[1] - 20, dist: 190, pitch: 40, yaw: 160 });
    await shot(p, 'player-plot', 9000);
    const [x, y] = await tapWorld(p, 952, -3604, 4.2);
    await p.touchscreen.tap(x, y);
    await shot(p, 'player-bank-card', 5000);
    return p;
  },
  async player_ledger() {
    const p = await page('Prime');
    await open(p, '#/mars/jezero?econ=ledger');
    await shot(p, 'player-ledger', 4000);
    await p.evaluate(() => { const b = document.querySelector('.econ-body'); b.scrollTop = b.scrollHeight; });
    await shot(p, 'player-ledger-forms', 800);
    return p;
  },
  // Signed in as Prime: pay bia 2 MJ from the ledger's form, then accept bia's gift; the tables after.
  async player_writes() {
    const p = await page('Prime');
    await open(p, '#/mars/jezero?econ=ledger');
    await p.waitForTimeout(5000);
    const pay = p.locator('[data-form="pay"]');
    await pay.locator('select').selectOption({ label: 'BIA' });
    await pay.locator('input').fill('2 MJ');
    await pay.locator('button', { hasText: 'PAY' }).click();
    await p.waitForTimeout(1500);
    console.log('  pay:', await pay.locator('.econ-note').textContent());
    const gift = p.locator('.econ-t tr.tap', { hasText: 'IN 6' }).first();
    if (await gift.count()) {
      await gift.click();
      await p.locator('button', { hasText: 'ACCEPT' }).click();
      await p.waitForTimeout(1500);
      console.log('  accept:', await p.locator('.econ-act', { hasText: 'ACCEPT' }).locator('.econ-note').textContent().catch(() => 'row gone'));
    }
    await p.evaluate(() => { document.querySelector('.econ-body').scrollTop = 420; });
    await shot(p, 'player-after-writes', 16000);
    return p;
  },
  async player_market() {
    const p = await page('Prime');
    await open(p, '#/mars/jezero?econ=market');
    await p.waitForTimeout(5000);
    await p.locator('.econ-t tr.tap').first().click();
    await shot(p, 'player-market-offer-open', 1500);
    await p.locator('.econ-t tr.tap', { hasText: 'FREE' }).first().click();
    await shot(p, 'player-market-rental-open', 1500);
    // Rent it for a sol from here, as an agent would with market_take.
    await p.locator('tr.more input').fill('1');
    await p.locator('tr.more button', { hasText: 'RENT' }).click();
    await p.waitForTimeout(2000);
    console.log('  rent:', await p.locator('tr.more .econ-note').first().textContent().catch(() => 'row redrawn'));
    await shot(p, 'player-market-rented', 15000);
    await p.evaluate(() => { const b = document.querySelector('.econ-body'); b.scrollTop = b.scrollHeight; });
    await shot(p, 'player-market-forms', 800);
    // WHERE on the offer: the sheet shuts and the camera flies to the thing.
    await p.evaluate(() => { document.querySelector('.econ-body').scrollTop = 0; });
    await p.locator('.econ-t tr.tap').first().click();
    await p.locator('button', { hasText: 'WHERE' }).first().click();
    await shot(p, 'player-market-flown', 7000);
    return p;
  },
};

// Frame time of the Mars scene on the phone viewport: the same page with the economy (default) and without (?econ=0).
async function frames(hash, label) {
  const p = await page('Prime');
  await open(p, hash);
  await look(p, { tx: 1300, tz: -3300, dist: 900, pitch: 38, yaw: 200 });
  await p.waitForTimeout(8000);
  const r = await p.evaluate(() => new Promise((done) => {
    const t = []; let last = performance.now();
    const step = (now) => { t.push(now - last); last = now; if (t.length < 240) requestAnimationFrame(step); else done(t); };
    requestAnimationFrame(step);
  }));
  r.sort((a, b) => a - b);
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  console.log(`${label}: ${r.length} frames, mean ${mean.toFixed(1)} ms, median ${r[r.length >> 1].toFixed(1)} ms, p90 ${r[Math.floor(r.length * 0.9)].toFixed(1)} ms`);
  await p.context().close();
}

try {
  if (args.includes('--frames')) {
    for (let i = 0; i < 2; i++) { await frames('#/mars/jezero?econ=0', 'without'); await frames('#/mars/jezero', 'with'); }
  } else {
    for (const [name, run] of Object.entries(SHOTS)) {
      if (only.length && !only.includes(name)) continue;
      console.log(name);
      try { const p = await run(); await p?.context().close(); } catch (e) { console.log('  failed:', e.message.split('\n')[0]); }
    }
  }
} finally { await browser.close(); }
