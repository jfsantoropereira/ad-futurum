#!/usr/bin/env node
// What the factory shows (review items 2, 7, 10, 12, the three sources), and
// the deliverable screenshots. Needs a running server (BASE).
//   node tools/factory/check-view.mjs [only...]
import { api, player, signup, manifest, setMode, addCargo, save, founderId, launch, open, step, state, hook, settle, until, tapButton, ui, log, shot } from './lib.mjs';
import { PALLET } from '../../shared/constants.js';

const only = process.argv.slice(2);
const run = (n) => !only.length || only.includes(n);
const results = [];
const check = (name, ok, detail) => { results.push([name, ok]); log((ok ? 'PASS ' : 'FAIL ') + name, detail); };
const browser = await launch();
const pup = await founderId('Pup');

async function loadedPlayer(name) {
  const t = await player(name);
  await setMode(t, 'pallets');
  for (const [n, k, s] of [['Pup', 4, 0], ['Barrow', 2, 1], ['Sprout', 3, 2], ['Gnat', 2, 3]]) await addCargo(t, await founderId(n), k, s);
  return t;
}
/** Overlap in px between the crumb's text and the account name. */
const crumbClash = (p) => p.evaluate(() => {
  const c = document.querySelector('.hud .crumb b').getBoundingClientRect(), s = document.querySelector('.hud .crumb span').getBoundingClientRect();
  const a = document.querySelector('.hud .tr .btn').getBoundingClientRect();
  const r = (x) => x.left + (document.createRange ? 0 : 0);
  const textRight = (el) => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect().right; };
  const account = (() => { const range = document.createRange(); range.selectNodeContents(document.querySelector('.hud .tr .btn')); return range.getBoundingClientRect(); })();
  const right = Math.max(textRight(document.querySelector('.hud .crumb b')), textRight(document.querySelector('.hud .crumb span')));
  const sameRow = account.top < Math.max(c.bottom, s.bottom) && account.bottom > c.top;
  return { overlap: sameRow ? Math.round(right - account.left) : -1, right: Math.round(right), account: Math.round(account.left) };
});

try {
  if (run('first')) {
    const t = await loadedPlayer('FirstOpen');
    const p = await open(browser, '/#/factory', { token: t });
    const u = await ui(p);
    const path = await shot(p, '01-first-open-loaded');
    check('first open shows a way to the ship', u.actions.includes('Ship'), { actions: u.actions, png: path });
    await tapButton(p, 'Ship'); await step(p, 60);
    const b = await hook(p, 'bands');
    const ys = b.map((x) => x.y).sort((a, c) => a - c);
    const pitch = Math.min(...ys.slice(1).map((y, i) => y - ys[i]));
    // every deck owns a band of the pitch; check by tapping each deck's own height
    const hits = [];
    for (const d of b) { await hook(p, 'tap', (d.x0 + d.x1) / 2, d.y - pitch * 0.45); hits.push((await state(p)).slot); await hook(p, 'slot', null); }
    check('every pallet has a touch band of at least 40 px', pitch >= 40 && hits.every((s, i) => s === b[i].slot), { pitch: Math.round(pitch), hits });
    await hook(p, 'slot', null); await step(p, 40);
    const path2 = await shot(p, '02-ship-target');
    const s = await state(p);
    check('the ship view marks where LOAD goes', s.target === 3 || typeof s.target === 'number', { target: s.target, png: path2 });
    await hook(p, 'slot', 1); await step(p, 60);
    const t2 = await shot(p, '02b-ship-pallet-chosen');
    log('pallet chosen', { png: t2, ui: await ui(p) });
    await p.context().close();
    const q = await open(browser, '/#/factory', { token: t, landscape: true });
    await tapButton(q, 'Ship'); await hook(q, 'slot', 0); await step(q, 60);
    const box = await q.evaluate(() => { const b = window.__adf.scene.test.bands(); return { min: Math.min(...b.map((x) => x.y)), max: Math.max(...b.map((x) => x.y)) }; });
    const lp = await shot(q, '09-ship-landscape');
    check('landscape: every deck, the pulled-out one too, is in frame', box.min > 30 && box.max < 390 - 20 && !(await state(q)).env, { ...box, png: lp });
    await q.context().close();
  }

  if (run('crumb')) {
    // item 10: a 20-character callsign and a long name never meet
    const t = (await signup('ABCDEFGHIJKLMNOP' + String(Date.now()).slice(-4))).token;
    const id = await save(t, 'A Very Long Design Name For Testing Crumbs', [{ type: 'box', material: 'aluminum', size: [1, 1, 1] }]);
    const p = await open(browser, '/#/factory/' + id, { token: t });
    const c = await crumbClash(p);
    await shot(p, '15b-crumb', 10);
    check('crumb and account do not overlap', c.overlap < 0, c);
    await p.context().close();
  }

  if (run('sources')) {
    const t = await player('Sources');
    const mineId = await save(t, 'My Crate', [{ type: 'box', material: 'aluminum', size: [1, 0.6, 0.8], color: '#6a8caf' }]);
    // someone else's published design can be loaded
    const other = await player('Other');
    const mast = 'Mast ' + Date.now().toString(36).slice(-4);
    const theirs = await save(other, mast, [{ type: 'cylinder', material: 'aluminum', radius: 0.2, height: 2 }]);
    await api(`designs/${theirs}/publish`, other, 'POST');
    const p = await open(browser, '/#/factory/' + mineId, { token: t });
    const shots = {};
    for (const tab of ['Founder', 'All', 'Mine']) {
      await tapButton(p, tab); await settle(800); await step(p, 30);
      shots[tab] = { png: await shot(p, '05-' + tab.toLowerCase()), names: await p.evaluate(() => [...document.querySelectorAll('.fx-names .btn')].map((b) => b.textContent)) };
    }
    check('three sources: founder, all published, mine', shots.Founder.names.includes('Pup') && shots.All.names.includes(mast) && shots.Mine.names.includes('My Crate') && !shots.Mine.names.includes('Pup'),
      Object.fromEntries(Object.entries(shots).map(([k, v]) => [k, v.names.slice(0, 6)])));
    await tapButton(p, 'All'); await settle(300);
    await p.getByRole('button', { name: mast, exact: true }).tap(); await settle(900); await step(p, 20);
    await tapButton(p, 'Load');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const m = await manifest(t);
    check('a design another player published can be loaded', m.items.some((i) => i.design_id === theirs), { items: m.items.map((i) => i.name) });
    await p.context().close();
  }

  if (run('agent')) {
    const t = await player('AgentView');
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await tapButton(p, 'Agent');
    await p.getByRole('button', { name: 'Copy', exact: true }).waitFor();
    await step(p, 30);
    const u = await ui(p);
    const extra = await p.evaluate(() => [...document.querySelectorAll('#ui button')].filter((b) => b.offsetWidth && !b.closest('.hud')).map((b) => b.textContent));
    const path = await shot(p, '10-agent');
    check('agent view: Copy is a HUD action, no extra block', u.actions.join() === 'Copy*' && extra.length === 0 && /KEY/.test(u.stats), { ...u, extra, png: path });
    await p.context().close();
  }

  if (run('paste')) {
    const t = await player('PasteView');
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await tapButton(p, 'Paste');
    await p.locator('textarea').fill(JSON.stringify({ format: 'adf/0', name: 'Bad', parts: [{ type: 'box', material: 'unobtainium', size: [1, 1, 1] }] }));
    await settle(500);
    const r = await p.evaluate(() => ({
      err: document.querySelector('.fx-paste .err').textContent,
      accents: [...document.querySelectorAll('#ui *')].filter((e) => e.offsetWidth && e.children.length === 0 && getComputedStyle(e).color === 'rgb(255, 122, 69)').map((e) => e.textContent),
    }));
    const path = await shot(p, '36b-paste-error', 5);
    check('paste error: two words, one accent', r.err.split(/\s+/).length <= 2 && r.accents.length === 1, { ...r, png: path });
    await p.context().close();
  }

  if (run('fit')) {
    // item 7: what the server packs, the stand shows as packing (no false overflow)
    const t = await player('FitView');
    const asym = await save(t, 'Three Corner Cargo', [{ type: 'sphere', radius: 3.5, material: 'fabric', shell: 0.001 }, ...[[3, 3, 0], [3, 0, 3], [0, 3, 3]].map((pos) => ({ type: 'sphere', radius: 0.05, material: 'fabric', pos }))]);
    const p = await open(browser, '/#/factory/' + asym, { token: t });
    await tapButton(p, 'Bay', '.fx-env'); await step(p, 60);
    const s = await state(p);
    const path = await shot(p, '29b-shifted-fit');
    const actions = (await ui(p)).actions;
    await tapButton(p, 'Load');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const m = await manifest(t);
    check('a shifted pack shows as fitting, posed as the server packs it', s.fit.fits && !s.overflow && m.placements[0] && JSON.stringify(m.placements[0].pos) === JSON.stringify(s.fit.pose.pos),
      { fit: s.fit, overflow: s.overflow, server: m.placements[0], actions, png: path });
    const R = PALLET.load_height_m / 2;
    const wheel = await save(t, 'Borderline Wheel', [{ type: 'wheel', radius: R, width: 0.2, pos: [0, R, 0] }]);
    const q = await open(browser, '/#/factory/' + wheel, { token: t });
    await tapButton(q, 'Pallet', '.fx-env'); await step(q, 60);
    const w = await q.evaluate(() => {
      const { scene } = window.__adf.scene; const T = scene.children.find((o) => o.isGroup && o.children.some((c) => c.isGroup)); return null;
    });
    const sw = await state(q);
    await shot(q, '30b-wheel-envelope');
    check('a wheel exactly the pallet height fits without overflow', sw.fit.fits && !sw.overflow, { fit: sw.fit, overflow: sw.overflow });
    // item 12: a design that does not fit shows one accent (the cage), LOAD stands down
    const slab = await save(t, 'Wide Slab', [{ type: 'box', material: 'aluminum', shell: 0.003, size: [9, 0.3, 9] }]);
    const r = await open(browser, '/#/factory/' + slab, { token: t });
    await tapButton(r, 'Pallet', '.fx-env'); await step(r, 60);
    const ur = await ui(r), sr = await state(r);
    const png = await shot(r, '29c-no-fit-one-accent');
    check('no fit: the cage is the one accent, LOAD is not', !sr.fit.fits && sr.overflow && !ur.actions.some((x) => x.includes('*')), { fit: sr.fit, actions: ur.actions, png });
    await p.context().close(); await q.context().close(); await r.context().close();
  }

  if (run('rackbeside')) {
    // item 13: the loaded rack beside the stand, envelope on
    const t = await loadedPlayer('Beside');
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await tapButton(p, 'Pallet', '.fx-env'); await step(p, 80);
    log('rack beside the stand', { png: await shot(p, '33b-rack-beside-stand') });
    await p.context().close();
    const d = await open(browser, '/#/factory', { token: t, mobile: false });
    await step(d, 60);
    log('desktop', { png: await shot(d, '14b-desktop'), ui: await ui(d) });
    await tapButton(d, 'Ship'); await step(d, 60);
    log('desktop ship', { png: await shot(d, '14c-desktop-ship'), ui: await ui(d) });
    await d.context().close();
  }

  if (run('dome')) {
    const t = await player('DomeView');
    const dome = await save(t, 'Fabric Dome 9', [
      { type: 'cylinder', material: 'fabric', shell: 0.004, radius: 4.5, height: 0.08, pos: [0, 0.04, 0], color: '#8a8f99', stowed: { pos: [0, 0.15, 0], size: [3.0, 0.3, 3.0] } },
      { type: 'hemisphere', material: 'fabric', shell: 0.004, radius: 4.5, pos: [0, 0.08, 0], color: '#efe6d4', stowed: { pos: [0, 0.65, 0], size: [2.6, 0.7, 2.6] } },
      { type: 'box', material: 'aluminum', shell: 0.003, size: [1.4, 2.1, 1.3], pos: [4.9, 1.05, 0], color: '#ff7a45', stowed: { pos: [2.3, 1.05, 0] } },
    ], { kind: 'structure' });
    const p = await open(browser, '/#/factory/' + dome, { token: t });
    await step(p, 80);
    log('dome', { png: await shot(p, '06-dome'), state: await state(p) });
    await p.context().close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok);
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`);
process.exit(failed.length ? 1 : 0);
