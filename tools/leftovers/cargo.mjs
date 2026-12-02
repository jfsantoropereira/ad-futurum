#!/usr/bin/env node
// Cargo whose design can no longer be read, in the factory's ship view.
//   ADMIN=<the server's ADF_ADMIN_KEY> node tools/leftovers/cargo.mjs [base]
//
// A second account publishes two designs. The first loads both, with a founder
// design beside them, on a full-bay ship; a third account loads them on four
// pallets. Then one design is hidden with the admin route and the other is
// withdrawn by its author. The server still packs both. The ship view is
// opened at 390x844 with touch and at 1280x800: each is a crate of its packed
// size with its name over it, a tap on one names it in the crumb, and REMOVE
// takes it off.
import { BASE, ADMIN, account, api, saveDesign, browser, page, ready, shot, check, done } from './lib.mjs';

const author = await account('aut'), bay = await account('bay'), pal = await account('pal');
const tag = author.name.slice(-4);
const hidden = await saveDesign(author, 'hauler.json', `Hidden Mule ${tag}`);
const withdrawn = await saveDesign(author, 'scout.json', `Gone Scout ${tag}`);
for (const id of [hidden, withdrawn]) check(`publish ${id}`, (await api(`/api/designs/${id}/publish`, { method: 'POST', token: author.token })).status === 200);
const founders = (await api('/api/designs?published=1&limit=50')).data.designs.filter((d) => d.owner.name === 'FOUNDER' && d.mass_kg);
const founder = founders.find((d) => d.name === 'Lamp post') ?? founders.sort((a, c) => a.mass_kg - c.mass_kg)[0];
const load = async (who, body) => { const r = await api('/api/manifest/items', { method: 'POST', token: who.token, body }); if (r.status !== 200) throw new Error(`load ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
await load(bay, { design_id: hidden, add: 3 });
await load(bay, { design_id: withdrawn, add: 2 });
await load(bay, { design_id: founder.id, add: 2 });
check('pallet mode', (await api('/api/manifest', { method: 'PATCH', token: pal.token, body: { mode: 'pallets' } })).status === 200);
await load(pal, { design_id: hidden, qty: 1, slot: 0 });
await load(pal, { design_id: founder.id, qty: 1, slot: 0 });
await load(pal, { design_id: withdrawn, qty: 2, slot: 2 });
await load(pal, { design_id: hidden, qty: 1, slot: 4 });
await load(pal, { design_id: hidden, qty: 1, slot: 5 });

check('admin hides one', (await api(`/api/admin/designs/${hidden}/hide`, { method: 'POST', token: ADMIN })).status === 204);
check('its author withdraws the other', (await api(`/api/designs/${withdrawn}/unpublish`, { method: 'POST', token: author.token })).status === 200);
for (const [who, name] of [[bay, 'bay'], [pal, 'pallets']]) {
  const read = await Promise.all([hidden, withdrawn].map((id) => api(`/api/designs/${id}`, { token: who.token })));
  const m = (await api('/api/manifest', { token: who.token })).data;
  const rows = m.items.filter((it) => it.design_id === hidden || it.design_id === withdrawn);
  check(`${name}: neither design can be read by the ship's owner`, read.every((r) => r.status === 404), read.map((r) => r.status).join(', '));
  check(`${name}: the server still packs them, with a name and a size`, m.fits && rows.length >= 2 && rows.every((it) => it.name && it.size?.length === 3) && m.placements.filter((p) => p.design_id === hidden || p.design_id === withdrawn).length === 5,
    rows.map((it) => `${it.name} x${it.qty} ${it.size.map((n) => n.toFixed(2)).join('x')}${it.slot != null ? ' slot ' + it.slot : ''}`).join('; '));
}

const b = await browser();
for (const view of ['phone', 'desktop']) for (const [who, name] of [[bay, 'bay'], [pal, 'pallets']]) {
  console.log(`${view}, ${name}`);
  const p = await page(b, view, who);
  await p.goto(`${BASE}/#/factory`, { waitUntil: 'load' });
  await ready(p);
  await p.evaluate(() => window.__adf.scene.test.focus('ship'));
  await p.waitForFunction(() => window.__adf.scene.test.state().ship.copies > 0, null, { timeout: 120000 });
  await p.waitForTimeout(2500);
  const cost = await p.evaluate(() => window.__adf.scene.test.state().ship);
  check('every copy is drawn, five of them as crates', cost.crates === 5 && cost.copies === (name === 'bay' ? 7 : 6), JSON.stringify(cost));
  console.log('   ', await shot(p, `cargo-${name}-${view}`));
  // A tap on a crate: found by trying the pieces in turn, as a finger would.
  let named = null;
  for (let i = 0; i < cost.copies && !named; i++) {
    await p.evaluate((k) => window.__adf.scene.test.pickEntry(k), i);
    await p.waitForTimeout(150);
    const hud = await p.evaluate(() => ({ crumb: document.querySelector('.hud .tl')?.innerText ?? '', actions: [...document.querySelectorAll('.hud .br .btn')].map((x) => x.textContent) }));
    if (/HIDDEN MULE|GONE SCOUT/i.test(hud.crumb)) named = hud;
  }
  check('a picked crate is named in the crumb and can be removed', !!named && named.actions.some((a) => /remove/i.test(a)), named ? `${named.crumb.replace(/\s+/g, ' ')} | ${named.actions.join(' / ')}` : 'no crate was named');
  await p.waitForTimeout(600);
  console.log('   ', await shot(p, `cargo-${name}-${view}-picked`));
  // The same with a real finger (or the mouse) on the canvas: the full bay, where a tap picks the piece under it.
  if (name === 'bay') {
    const size = p.viewportSize(), crumb = () => p.evaluate(() => document.querySelector('.hud .tl')?.innerText ?? '');
    await (view === 'phone' ? p.touchscreen.tap(12, size.height / 2) : p.mouse.click(12, size.height / 2));     // (off the rack: lets go)
    await p.waitForTimeout(200);
    let at = null;
    scan: for (let y = size.height * 0.25; y < size.height * 0.75; y += 36) for (let x = size.width * 0.2; x < size.width * 0.8; x += 36) {
      if (view === 'phone') await p.touchscreen.tap(x, y); else await p.mouse.click(x, y);
      await p.waitForTimeout(120);
      if (/HIDDEN MULE|GONE SCOUT/i.test(await crumb())) { at = [Math.round(x), Math.round(y)]; break scan; }
    }
    check(`a ${view === 'phone' ? 'tap' : 'click'} on a crate picks it`, !!at, at ? `at ${at.join(', ')}: ${(await crumb()).replace(/\s+/g, ' ')}` : 'no point of the canvas picked a crate');
  }
  if (view === 'desktop' && named) {
    const before = (await api('/api/manifest', { token: who.token })).data.items.reduce((a, it) => a + it.qty, 0);
    await p.locator('.hud .br .btn', { hasText: /remove/i }).click();
    await p.waitForTimeout(2500);
    const after = (await api('/api/manifest', { token: who.token })).data.items.reduce((a, it) => a + it.qty, 0);
    check('REMOVE takes the crate off the ship', after < before, `${before} -> ${after} pieces`);
    console.log('   ', await shot(p, `cargo-${name}-${view}-removed`));
  }
  check('no page errors', !p.errs.length, p.errs.join(' | '));
  await p.context().close();
}
await b.close();
done();
