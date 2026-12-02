// Fix 3: the HUD's stats never run under its actions on 360-430 px portrait
// screens, and the desktop layout is the one it was. Ship view (the case in
// the report: SHIP x / 100 t beside PALLETS and LOAD, then REMOVE), and the
// design view with four actions.
import fs from 'node:fs';
import { account, api, browser, page, goto, shot, hud, action, check, overlaps, VIEWS } from './lib.mjs';

const acct = await account('lay');
const design = JSON.parse(fs.readFileSync(new URL('../../content/season0/starter-buggy.json', import.meta.url)));
design.name = 'Layout Buggy Long';
const own = (await api('/api/designs', { method: 'POST', body: { design }, token: acct.token })).data;
const pub = (await api('/api/designs?published=1&limit=100')).data.designs;
const heavy = pub.filter((d) => d.mass_kg < 40000).sort((a, b) => b.mass_kg - a.mass_kg)[0];
console.log('heavy', heavy?.name, heavy?.mass_kg);

const sizes = [['p360', { width: 360, height: 780 }], ['p390', { width: 390, height: 844 }], ['p430', { width: 430, height: 932 }], ['desktop', null]];
const b = await browser();
try {
  for (const [label, vp] of sizes) {
    // empty ship first: PALLETS and LOAD beside SHIP 0 kg / 100 t
    await api('/api/manifest', { method: 'PATCH', body: { mode: 'bay', ship: 1 }, token: acct.token });
    const m = (await api('/api/manifest?ship=1', { token: acct.token })).data;
    for (const it of m.items || []) await api('/api/manifest/items', { method: 'POST', body: { design_id: it.design_id, add: -it.qty, ship: 1 }, token: acct.token });
    VIEWS[label] = vp ? { ...VIEWS.phone, viewport: vp } : VIEWS.desktop;
    const p = await page(b, label, acct);
    await goto(p, `#/factory/${own.id}`);
    let h = await hud(p);
    check(!overlaps(h), `${label} design view: no overlap ${JSON.stringify(h.actions)}`);
    await shot(p, `3-layout-${label}-design`);
    await action(p, /^Ship$/);
    await p.waitForTimeout(2500);
    h = await hud(p);
    console.log(label, 'ship empty', JSON.stringify(h));
    check(!overlaps(h), `${label} ship empty: no overlap ${JSON.stringify(h.actions)}`);
    await shot(p, `3-layout-${label}-ship-empty`);
    // a heavy load makes the SHIP line long; then pick a piece for REMOVE
    if (heavy) await api('/api/manifest/items', { method: 'POST', body: { design_id: heavy.id, add: 1, ship: 1 }, token: acct.token });
    await api('/api/manifest/items', { method: 'POST', body: { design_id: own.id, add: 2, ship: 1 }, token: acct.token });
    await p.reload({ waitUntil: 'load' }); await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 240000 }); await p.waitForTimeout(2500);
    await action(p, /^Ship$/); await p.waitForTimeout(3000);
    const { width: w, height: hh } = p.viewportSize();
    let picked = false;
    for (let y = 0.45; y <= 0.8 && !picked; y += 0.035) {
      for (let x = 0.15; x <= 0.85 && !picked; x += 0.07) {
        if (label === 'desktop') await p.mouse.click(w * x, hh * y); else await p.touchscreen.tap(w * x, hh * y);
        await p.waitForTimeout(250);
        picked = (await hud(p)).actions.includes('Remove');
      }
    }
    h = await hud(p);
    console.log(label, 'ship picked', JSON.stringify(h));
    check(picked, `${label}: a packed piece picked (REMOVE shown)`);
    check(!overlaps(h), `${label} ship with REMOVE: no overlap ${JSON.stringify(h.actions)}`);
    await shot(p, `3-layout-${label}-ship-remove`);
    if (p.errs.filter((e) => !/WebSocket/.test(e)).length) console.log(label, 'errors', p.errs);
    await p.context().close();
  }
} finally { await b.close(); }
