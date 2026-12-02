// Fix 3: a player can unpublish and delete their own designs in the factory.
// UNPUBLISH takes PUBLISH's place in the HUD (still four actions at most);
// DELETE sits under the list and wants a second tap on the same button.
//   node tools/clientfix/delete.mjs [base]
import fs from 'node:fs';
import { account, api, browser, page, goto, shot, hud, tap, action, check, overlaps } from './lib.mjs';

const starter = JSON.parse(fs.readFileSync(new URL('../../content/season0/starter-buggy.json', import.meta.url)));
const delLabel = (p) => p.evaluate(() => { const b = document.querySelector('.fx-name.del'); return b && b.getClientRects().length ? b.textContent : null; });

const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    const acct = await account('dl');
    const ids = [];
    for (const n of ['One', 'Two']) {
      const r = await api('/api/designs', { method: 'POST', body: { design: { ...starter, name: `${n} ${acct.name}` } }, token: acct.token });
      ids.push(r.data.id);
    }
    await api(`/api/designs/${ids[1]}/publish`, { method: 'POST', token: acct.token });
    const p = await page(b, view, acct);

    // a published design of your own: UNPUBLISH, and DELETE under the list
    await goto(p, `#/factory/${ids[1]}`);
    let h = await hud(p);
    console.log(view, 'published', JSON.stringify({ actions: h.actions, crumb: h.crumb }));
    check(h.actions.includes('Unpublish') && h.actions.length <= 4, `${view}: UNPUBLISH offered, ${h.actions.length} actions`);
    check(!overlaps(h), `${view}: stats and actions do not overlap`);
    check(await delLabel(p) === 'Delete', `${view}: DELETE under the list`);
    await shot(p, `delete-${view}-published`);
    await action(p, /^Unpublish$/);
    await p.waitForTimeout(2000);
    h = await hud(p);
    const after = await api(`/api/designs/${ids[1]}`);
    check(h.actions.includes('Publish') && !h.crumb.join(' ').includes('Published'), `${view}: PUBLISH back after unpublishing`);
    check(after.status === 404, `${view}: a stranger can no longer read it (${after.status})`);

    // DELETE: first tap asks, nothing is deleted
    await tap(p, '.fx-name.del');
    await p.waitForTimeout(300);
    check(await delLabel(p) === 'Confirm', `${view}: first tap turns DELETE into CONFIRM`);
    await shot(p, `delete-${view}-confirm`);
    check((await api(`/api/designs/${ids[1]}`, { token: acct.token })).status === 200, `${view}: nothing deleted on the first tap`);
    // left alone, it goes back to DELETE
    await p.waitForTimeout(4000);
    check(await delLabel(p) === 'Delete', `${view}: CONFIRM lapses back to DELETE`);
    // two taps delete it; the next of yours takes the stand
    await tap(p, '.fx-name.del');
    await p.waitForTimeout(200);
    await tap(p, '.fx-name.del');
    await p.waitForTimeout(3000);
    h = await hud(p);
    const gone = await api(`/api/designs/${ids[1]}`, { token: acct.token });
    const list = await p.evaluate(() => [...document.querySelectorAll('.fx-names button')].map((x) => x.textContent));
    console.log(view, 'after delete', JSON.stringify({ crumb: h.crumb, status: gone.status, list: list.slice(0, 4) }));
    check(gone.status === 404, `${view}: deleted on the server (${gone.status})`);
    check(!list.some((n) => n.startsWith('Two ')), `${view}: gone from the list`);
    check(h.crumb.join(' ').includes('One'), `${view}: your next design takes the stand`);
    await shot(p, `delete-${view}-after`);

    // a refused delete says why on the button
    await p.route(/\/api\/designs\/[^/?]+$/, (route) => route.request().method() === 'DELETE'
      ? route.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': '3' }, body: '{"error":"rate_limit"}' }) : route.continue());
    await tap(p, '.fx-name.del');
    await p.waitForTimeout(200);
    await tap(p, '.fx-name.del');
    await p.waitForTimeout(800);
    const said = await delLabel(p);
    check(said === 'Wait 3 s', `${view}: a refused delete says "${said}"`);
    await p.unroute(/\/api\/designs\/[^/?]+$/);

    // never on someone else's design, nor on a founder file
    const other = await account('do');
    const o = await api('/api/designs', { method: 'POST', body: { design: { ...starter, name: 'Theirs ' + other.name } }, token: other.token });
    await api(`/api/designs/${o.data.id}/publish`, { method: 'POST', token: other.token });
    await p.evaluate((id) => window.__adf.nav('#/factory/' + id), o.data.id);
    await p.waitForTimeout(3000);
    h = await hud(p);
    check(await delLabel(p) === null && !h.actions.includes('Unpublish'), `${view}: no DELETE or UNPUBLISH on another player's design`);
    await tap(p, '.fx-switch .btn', /^Founder$/);
    await p.waitForTimeout(3000);
    check(await delLabel(p) === null, `${view}: no DELETE on a founder design`);
    if (p.errs.length) console.log(view, 'errors', p.errs);
    await p.context().close();
  }
} finally { await b.close(); }
