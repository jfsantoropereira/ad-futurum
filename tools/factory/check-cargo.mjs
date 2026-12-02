#!/usr/bin/env node
// Cargo writes from the factory against a live server (review items 1, 3, 4, 5, 6).
//   BASE=http://127.0.0.1:4423 node tools/factory/check-cargo.mjs [only...]
// Prints PASS/FAIL per check; exit 1 on any failure.
import { api, player, manifest, setMode, addCargo, setQty, save, shelf, shellFor, founderId, launch, open, step, state, hook, settle, until, tapButton, ui, log, shot } from './lib.mjs';

const only = process.argv.slice(2);
const results = [];
const check = (name, ok, detail) => { results.push([name, ok]); log((ok ? 'PASS ' : 'FAIL ') + name, detail); };
const browser = await launch();
const pup = await founderId('Pup'), barrow = await founderId('Barrow');
const run = (name) => !only.length || only.includes(name);

try {
  if (run('stale')) {
    // item 1: one Pup on pallet 0, the event stream down, the API sets four, LOAD adds one: five
    const t = await player('Stale');
    await setMode(t, 'pallets'); await addCargo(t, pup, 1, 0);
    const p = await open(browser, '/#/factory/' + pup, { token: t, before: (pg) => pg.route('**/api/events**', (r) => r.abort()) });
    await hook(p, 'focus', 'ship', 0); await step(p);
    await setQty(t, pup, 4, 0);
    await tapButton(p, 'Load Pup');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const m = await manifest(t);
    check('stale client adds relative to the server', JSON.stringify(shelf(m, pup)) === '[[0,5]]' && p.writes.every((w) => w.body?.add === 1 && w.body.qty === undefined),
      { server: shelf(m, pup), writes: p.writes, shown: (await state(p)).version, version: m.version });
    await p.context().close();
  }

  if (run('order')) {
    // item 1: a slow LOAD answer must not roll back a newer manifest on screen
    const t = await player('Order');
    await setMode(t, 'pallets'); await addCargo(t, pup, 1, 0);
    let hold;
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await p.route('**/api/manifest/items', async (r) => {
      const res = await r.fetch();
      await new Promise((ok) => { hold = ok; });
      await r.fulfill({ response: res });
    });
    await hook(p, 'focus', 'ship', 0); await step(p);
    await tapButton(p, 'Load Pup');
    await settle(600);
    await addCargo(t, pup, 3, 0);            // a newer change, heard over the event stream
    await until(p, (v) => window.__adf.scene.test.state().version >= v, (await manifest(t)).version);
    hold();
    await until(p, () => !window.__adf.scene.test.state().busy);
    await step(p);
    const m = await manifest(t), s = await state(p);
    check('a late answer does not replace a newer manifest', s.version === m.version && (await ui(p)).stats.includes('5 / 50'), { shown: s.version, server: m.version, stats: (await ui(p)).stats });
    await p.context().close();
  }

  if (run('rapid')) {
    // item 5: two quick taps are two copies
    const t = await player('Rapid');
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await tapButton(p, 'Load'); await tapButton(p, 'Load');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const m = await manifest(t);
    check('two LOAD taps add two copies', JSON.stringify(shelf(m, pup)) === '[[-1,2]]', { server: shelf(m, pup), writes: p.writes });
    await p.context().close();
  }

  if (run('bound')) {
    // item 5: LOAD loads the design shown, not the one still loading
    const t = await player('Bound');
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await p.route('**/api/designs/' + barrow, async (r) => { await settle(2500); await r.continue(); });
    await p.getByRole('button', { name: 'Barrow', exact: true }).tap();
    await settle(200);
    const crumb = (await ui(p)).crumb;
    await tapButton(p, 'Load');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const m = await manifest(t);
    check('LOAD during a slow pick loads the design shown', p.writes[0]?.body?.design_id === pup && /PUP/.test(crumb), { crumb, body: p.writes[0]?.body, server: shelf(m) });
    await p.context().close();
  }

  if (run('lost')) {
    // item 6: the server took the LOAD but the answer was lost: the copy shows, no refusal
    const t = await player('Lost');
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await p.route('**/api/manifest/items', async (r) => { await r.fetch(); await r.abort('connectionreset'); });
    await tapButton(p, 'Load');
    await until(p, () => !window.__adf.scene.test.state().busy);
    await p.unroute('**/api/manifest/items');
    await hook(p, 'focus', 'ship'); await step(p);
    const s = await state(p), u = await ui(p), m = await manifest(t);
    check('a lost answer is reconciled, not refused', !s.refuse && !u.actions.some((a) => /Refused|Offline/i.test(a)) && u.stats.includes('1 / 240') && s.version === m.version,
      { refuse: s.refuse, actions: u.actions, stats: u.stats, server: shelf(m) });
    await p.context().close();
  }

  if (run('failread')) {
    // item 6: a failed read after an event keeps the last confirmed ship
    const t = await player('FailRead');
    await setMode(t, 'pallets'); await addCargo(t, pup, 2, 0);
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await hook(p, 'focus', 'ship', 0); await step(p);
    await p.route('**/api/manifest?ship=1', (r) => (r.request().method() === 'GET' ? r.fulfill({ status: 500, body: '{}' }) : r.continue()));
    await addCargo(t, pup, 1, 1);
    await settle(1200); await step(p);
    const u = await ui(p), s = await state(p);
    check('a failed read keeps the last confirmed ship', u.stats.includes('2 / 50') && s.stale, { stats: u.stats, stale: s.stale, tags: u.tags });
    // and the next write reads first, then adds relative to what is there
    await p.unroute('**/api/manifest?ship=1');
    await tapButton(p, 'Load Pup');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const m = await manifest(t);
    check('the next write re-reads first', JSON.stringify(shelf(m, pup)) === '[[0,3],[1,1]]' && (await state(p)).version === m.version, { server: shelf(m, pup) });
    await p.context().close();
  }

  if (run('closed')) {
    // item 6: REMOVE refused (window closed) says so on the button
    const t = await player('Closed');
    await setMode(t, 'pallets'); await addCargo(t, pup, 1, 0);
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await hook(p, 'focus', 'ship', 0); await step(p);
    await hook(p, 'pickEntry', 0); await step(p, 5);
    await p.route('**/api/manifest/items', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'window_closed' }) }));
    await tapButton(p, 'Remove');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const u = await ui(p);
    check('REMOVE refused shows Closed', u.actions.some((a) => /^Closed/.test(a)) && u.stats.includes('1 / 50'), u);
    await p.context().close();
  }

  if (run('any')) {
    // item 4: nothing chosen: the request says "any" and the server finds the next pallet
    const t = await player('AnySlot');
    const big = await save(t, 'Deck Crate', [{ type: 'box', material: 'aluminum', size: [5.4, 1.6, 5.4], shell: 0.004 }]);
    await setMode(t, 'pallets'); await addCargo(t, big, 1, 0);
    const p = await open(browser, '/#/factory/' + big, { token: t });
    await hook(p, 'focus', 'ship'); await step(p);
    const before = await state(p);
    await tapButton(p, /^Load/);
    await until(p, () => !window.__adf.scene.test.state().busy);
    await step(p, 4);
    const m = await manifest(t);
    const path = await shot(p, '03-any-landed', 3);
    check('LOAD with nothing chosen asks for any and lands on the next pallet', p.writes[0]?.body?.slot === 'any' && JSON.stringify(shelf(m, big)) === '[[0,1],[1,1]]',
      { body: p.writes[0]?.body, server: shelf(m, big), markedBefore: before.target, png: path });
    await p.context().close();
  }

  if (run('preview')) {
    // item 3: the preview never changes the ship, and LOAD goes where the ship says
    const t = await player('Preview');
    await setMode(t, 'pallets'); await addCargo(t, pup, 1, 0);
    const p = await open(browser, '/#/factory/' + pup, { token: t });
    await tapButton(p, 'Bay', '.fx-env'); await step(p);
    await tapButton(p, 'Load');
    await until(p, () => !window.__adf.scene.test.state().busy);
    const m = await manifest(t);
    const s = await state(p);
    check('BAY preview on a pallet ship: LOAD goes to the marked pallet', m.mode === 'pallets' && s.target === 0 && JSON.stringify(shelf(m, pup)) === '[[0,2]]', { mode: m.mode, target: s.target, server: shelf(m, pup) });
    await p.context().close();
    const t2 = await player('PreviewEmpty');
    const q = await open(browser, '/#/factory/' + pup, { token: t2 });
    await tapButton(q, 'Pallet', '.fx-env'); await tapButton(q, 'Bay', '.fx-env'); await settle(600);
    const m2 = await manifest(t2);
    check('the preview sends no mode change', q.writes.length === 0 && m2.mode === 'bay' && (await state(q)).target === 'bay', { writes: q.writes, mode: m2.mode });
    await q.context().close();
  }

  if (run('unplaced')) {
    // item 6: a removal that leaves a pallet unable to repack marks the pallet and the piece
    const t = await player('Repack');
    const dims = [[2.79, 2.37, 3.36], [1.64, 1.51, 4.13], [1.09, 2.1, 1.7], [3.9, 0.5, 3.65]], masses = [71, 94, 104, 69];
    const ids = [];
    for (const [i, size] of dims.entries()) ids.push(await save(t, 'Cargo ' + i, [{ type: 'box', material: 'aluminum', size, shell: shellFor(size, 3 * masses[i]) }]));
    await setMode(t, 'pallets');
    for (const id of ids) await addCargo(t, id, 1, 0);
    await addCargo(t, ids[2], -1, 0);
    const m = await manifest(t);
    const p = await open(browser, '/#/factory/' + ids[0], { token: t });
    await hook(p, 'focus', 'ship'); await step(p);
    const u = await ui(p);
    await hook(p, 'slot', 0); await step(p);
    const chosen = await ui(p);
    await hook(p, 'slot', null); await step(p);
    const path = await shot(p, '04-unplaced', 10);
    check('a pallet with an unplaced piece is marked', !m.fits && u.tags.some((x) => /unplaced\(accent\)/.test(x)) && /UNPLACED 1/.test(chosen.stats), { failures: m.failures, tags: u.tags, chosen: chosen.stats, png: path });
    await p.context().close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok);
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`);
process.exit(failed.length ? 1 : 0);
