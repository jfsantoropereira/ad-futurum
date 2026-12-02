// Fix 1: an owner publishes their own design from the factory.
import fs from 'node:fs';
import { BASE, account, api, browser, page, goto, shot, hud, action, check, overlaps } from './lib.mjs';

const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    const acct = await account('pub');
    const design = JSON.parse(fs.readFileSync(new URL('../../content/season0/starter-buggy.json', import.meta.url)));
    design.name = 'Pub ' + acct.name.slice(3);
    const saved = await api('/api/designs', { method: 'POST', body: { design }, token: acct.token });
    check(saved.status === 201 || saved.status === 200, `${view}: saved design ${saved.status}`);
    const id = saved.data.id;
    const p = await page(b, view, acct);
    await goto(p, `#/factory/${id}`);
    let h = await hud(p);
    console.log(view, 'before', JSON.stringify(h));
    check(h.actions.includes('Publish'), `${view}: PUBLISH offered on own unpublished design`);
    check(!overlaps(h), `${view}: stats and actions do not overlap`);
    await shot(p, `1-publish-${view}-before`);
    await action(p, /^Publish$/);
    await p.waitForTimeout(2500);
    h = await hud(p);
    console.log(view, 'after', JSON.stringify(h));
    check(!h.actions.includes('Publish'), `${view}: PUBLISH gone after publishing`);
    check(h.crumb.join(' ').includes('Published'), `${view}: crumb line says PUBLISHED`);
    const rec = await api(`/api/designs/${id}`);
    check(rec.data?.published === true, `${view}: server says published (spectator read ${rec.status})`);
    await shot(p, `1-publish-${view}-after`);
    // a design someone else owns offers no PUBLISH
    const other = await account('oth');
    const os = await api('/api/designs', { method: 'POST', body: { design: { ...design, name: 'Oth ' + other.name.slice(3) } }, token: other.token });
    await api(`/api/designs/${os.data.id}/publish`, { method: 'POST', token: other.token });
    await goto(p, `#/factory/${os.data.id}`);
    h = await hud(p);
    check(!h.actions.includes('Publish') && !h.crumb.join(' ').includes('Published'), `${view}: no PUBLISH on another player's design`);
    if (p.errs.length) console.log(view, 'errors', p.errs);
    await p.context().close();
  }
} finally { await b.close(); }
