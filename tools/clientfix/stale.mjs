// Fix 1: an answer that arrives after the session changed is dropped.
// The server answers at once (under the old session) and the browser gets the
// answer seconds later, after a sign-out or a sign-in as someone else.
//   node tools/clientfix/stale.mjs [base]
import fs from 'node:fs';
import { BASE, account, api, browser, page, goto, shot, hud, tap, check } from './lib.mjs';

const DELAY = Number(process.env.DELAY || 5000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const starter = JSON.parse(fs.readFileSync(new URL('../../content/season0/starter-buggy.json', import.meta.url)));
const truck = JSON.parse(fs.readFileSync(new URL('../../content/season0/starter-truck.json', import.meta.url)));
const only = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null;
const run = (c) => !only || only.has(c);

/** Answers matching `match` reach the page `ms` late; the server saw them at once. */
async function late(p, match, ms = DELAY) {
  const seen = [];
  await p.route(match, async (route) => {
    const response = await route.fetch();
    seen.push(route.request().url());
    await sleep(ms);
    await route.fulfill({ response }).catch(() => {});
  });
  return seen;
}

async function owner(tag, base = starter) {
  const a = await account('st');
  const secret = { ...base, name: `Secret ${tag} ${a.name.slice(2)}` };
  const open = { ...starter, name: `Open ${tag} ${a.name.slice(2)}` };
  const d = await api('/api/designs', { method: 'POST', body: { design: secret }, token: a.token });
  const o = await api('/api/designs', { method: 'POST', body: { design: open }, token: a.token });
  await api(`/api/designs/${o.data.id}/publish`, { method: 'POST', token: a.token });
  return { ...a, draft: d.data.id, draftName: secret.name, open: o.data.id };
}

const names = (p) => p.evaluate(() => [...document.querySelectorAll('.fx-names button')].map((b) => b.textContent));
const shown = async (p) => {
  const h = await hud(p);
  const st = await p.evaluate(() => window.__adf.scene?.test?.state?.() || {});
  return { crumb: h.crumb.join(' '), design: st.design, list: await names(p) };
};
const leaks = (s, a) => s.crumb.includes('Secret') || s.design === a.draft || s.list.some((n) => n.includes('Secret'));

const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    if (run('A')) // A. open a draft, sign out before its answer lands
    {
      const a = await owner('A');
      const p = await page(b, view, a);
      await goto(p, `#/factory/${a.open}`);
      await tap(p, '.fx-switch .btn', /^Mine$/);
      await p.waitForTimeout(500);
      await late(p, new RegExp(`/api/designs/${a.draft}$`));
      await tap(p, '.fx-names button', /^Secret/);
      await p.waitForTimeout(300);
      await p.evaluate(() => window.__adf.session.logout());
      await p.waitForTimeout(DELAY + 2500);
      let s = await shown(p);
      console.log(view, 'A after sign-out', JSON.stringify(s));
      check(!leaks(s, a), `${view}: A. late draft answer not drawn after sign-out`);
      await shot(p, `stale-${view}-A-signed-out`);
      // the late answer must not have gone into the cache either
      await p.unroute(new RegExp(`/api/designs/${a.draft}$`));
      await p.evaluate((id) => window.__adf.nav('#/factory/' + id), a.draft);
      await p.waitForTimeout(3500);
      s = await shown(p);
      console.log(view, 'A spectator deep link', JSON.stringify(s));
      check(!leaks(s, a), `${view}: A. draft not served from cache to the spectator`);
      await shot(p, `stale-${view}-A-deeplink`);
      await p.context().close();
    }
    if (run('B')) // B. a sign-in as another player while the first player's answers are on their way
    {
      const a = await owner('B');
      const other = await account('so');
      const p = await page(b, view, a);
      await goto(p, `#/factory/${a.open}`);
      await tap(p, '.fx-switch .btn', /^Mine$/);
      await p.waitForTimeout(500);
      await late(p, new RegExp(`/api/designs/${a.draft}$`));
      await late(p, /\/api\/designs\?owner=me/);
      await tap(p, '.fx-names button', /^Secret/);
      await p.waitForTimeout(300);
      await p.evaluate(async ([n, w]) => { await window.__adf.session.logout(); await window.__adf.session.login(n, w); }, [other.name, other.pass]);
      await p.waitForTimeout(DELAY * 2 + 3000);
      const s = await shown(p);
      console.log(view, 'B as other player', JSON.stringify(s));
      check(!leaks(s, a), `${view}: B. first player's draft not shown to the next player`);
      check(!s.list.some((n) => n.includes(a.name.slice(2))), `${view}: B. first player's list not shown to the next player`);
      await shot(p, `stale-${view}-B-other`);
      await p.context().close();
    }
    if (run('C')) // C. ship view: the cargo's design read lands after sign-out
    {
      const a = await owner('C');
      await api('/api/manifest/items', { method: 'POST', body: { design_id: a.draft, add: 1, slot: 'any', ship: 1 }, token: a.token });
      const p = await page(b, view, a);
      const seen = await late(p, new RegExp(`/api/designs/${a.draft}$`), DELAY + 6000);
      await p.goto(BASE + `/#/factory/${a.open}`, { waitUntil: 'load', timeout: 120000 });
      await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 240000 });
      await p.waitForTimeout(1500);
      await p.evaluate(() => window.__adf.scene.test.focus('ship'));
      await p.waitForTimeout(500);
      check(seen.length > 0, `${view}: C. the ship asked for its cargo design (${seen.length})`);
      await p.evaluate(() => window.__adf.session.logout());
      await p.waitForTimeout(DELAY + 8000);
      await shot(p, `stale-${view}-C-ship-signed-out`);
      await p.unroute(new RegExp(`/api/designs/${a.draft}$`));
      await p.evaluate((id) => window.__adf.nav('#/factory/' + id), a.draft);
      await p.waitForTimeout(3500);
      const s = await shown(p);
      console.log(view, 'C spectator deep link', JSON.stringify(s));
      check(!leaks(s, a), `${view}: C. ship's late cargo read not cached for the spectator`);
      await p.context().close();
    }
    if (run('D')) // D. agent view: the key list lands after sign-out
    {
      const a = await owner('D');
      const p = await page(b, view, a);
      await goto(p, `#/factory/${a.open}`);
      await late(p, /\/api\/auth\/keys$/);
      await tap(p, '.fx-name', /^Agent$/);
      await p.waitForTimeout(300);
      await p.evaluate(() => window.__adf.session.logout());
      await p.waitForTimeout(DELAY + 2500);
      const h = await hud(p);
      console.log(view, 'D', JSON.stringify(h));
      check(!h.crumb.join(' ').includes('Agent') && !h.stats.some((x) => x.includes('KEY')), `${view}: D. no agent key shown after sign-out`);
      await shot(p, `stale-${view}-D-agent`);
      await p.context().close();
    }
    if (run('E')) // E. render page: the browser signs out in another tab while the draft is on its way
    {
      const a = await owner('E');
      const p = await page(b, view, a);
      await late(p, new RegExp(`/api/designs/${a.draft}$`));
      await p.goto(BASE + `/render.html?id=${a.draft}`, { waitUntil: 'load' });
      await p.waitForTimeout(800);
      await p.evaluate(() => localStorage.removeItem('adf.session'));
      await api('/api/auth/signout', { method: 'POST', token: a.token });
      await p.waitForFunction(() => window.__ready === true, null, { timeout: DELAY + 60000 });
      const err = await p.evaluate(() => window.__error || null);
      console.log(view, 'E render error', err);
      check(err === 'design not found', `${view}: E. render page draws nothing after sign-out`);
      await shot(p, `stale-${view}-E-render`);
      await p.context().close();
    }
    // F, G. a draft already drawn on the stand, and the lists slow to come:
    // the stand, crumb, stats and MINE drop it the moment the session changes,
    // not when the lists land (F: sign-out, G: sign-in as another player)
    for (const c of ['F', 'G']) {
      if (!run(c)) continue;
      const a = await owner(c, truck);
      const other = c === 'G' ? await account('so') : null;
      const p = await page(b, view, a);
      await goto(p, `#/factory/${a.draft}`);
      await p.waitForTimeout(1500);
      const before = await shown(p), statsBefore = (await hud(p)).stats;
      console.log(view, c, 'before', JSON.stringify(before), JSON.stringify(statsBefore));
      check(before.design === a.draft && before.crumb.includes('Secret'), `${view}: ${c}. the draft is on the stand before the change`);
      const held = await late(p, /\/api\/designs\?/, DELAY + 4000);
      if (c === 'F') await p.evaluate(() => { void window.__adf.session.logout(); });
      else await p.evaluate(([n, w]) => window.__adf.session.login(n, w), [other.name, other.pass]);
      await p.waitForTimeout(1200);
      const during = await shown(p), h = await hud(p);
      console.log(view, c, 'during', JSON.stringify(during), JSON.stringify(h.stats), h.hash);
      check(!leaks(during, a), `${view}: ${c}. no draft on stand, crumb or list while the lists are held`);
      check(!h.stats.some((x) => statsBefore.includes(x) && /MASS/.test(x)) || !statsBefore.length, `${view}: ${c}. the draft's stats are gone while the lists are held`);
      check(!h.hash.includes(a.draft), `${view}: ${c}. the address no longer names the draft (${h.hash})`);
      check(!h.actions.some((x) => /^Test$|^Publish$|^Unpublish$/i.test(x)), `${view}: ${c}. no TEST or PUBLISH for the dropped draft (${h.actions.join(',')})`);
      await shot(p, `stale-${view}-${c}-during`);
      // the founder list is two reads in a row, each held: wait for the stand to fill
      await p.waitForFunction(() => !!window.__adf.scene?.test?.state?.().design, null, { timeout: 3 * (DELAY + 4000) + 20000 }).catch(() => {});
      const after = await shown(p);
      console.log(view, c, 'after', JSON.stringify(after), 'held', held.length);
      check(!leaks(after, a) && !!after.design, `${view}: ${c}. after the lists land a public design is on the stand (${after.design})`);
      await shot(p, `stale-${view}-${c}-after`);
      const errs = p.errs.filter((e) => !/WebSocket closed without opened/.test(e));   // Vite's dev socket, not the page
      check(!errs.length, `${view}: ${c}. no page errors ${errs.join(' | ')}`);
      await p.context().close();
    }
  }
} finally { await b.close(); }
