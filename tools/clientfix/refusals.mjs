// Fix 2: a refusal says why, in one or two words, for save (the paste box),
// publish, load and sign-up. Real server answers where this server gives
// them; the rest are answered by a route with the codes docs/API.md names
// (and the ones the server is adding: callsign_reserved, a `field` on
// unknown_design_field), so the old and the new answer are both covered.
//   node tools/clientfix/refusals.mjs [base]
import fs from 'node:fs';
import { BASE, account, api, browser, page, goto, shot, hud, tap, action, check } from './lib.mjs';

const starter = JSON.parse(fs.readFileSync(new URL('../../content/season0/starter-buggy.json', import.meta.url)));
const pasteLine = (p) => p.evaluate(() => document.querySelector('.fx-paste .err')?.textContent || '');
const saveOn = (p) => p.evaluate(() => { const b = [...document.querySelectorAll('.hud .br button')].find((x) => x.textContent === 'Save'); return b ? !b.disabled : null; });

/** Pastes `design` and taps SAVE; returns the line under the box. */
async function pasteSave(p, design, mock) {
  if (mock) await p.route(/\/api\/designs$/, (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: mock.status, contentType: 'application/json', body: JSON.stringify(mock.body), headers: mock.headers || {} })
    : route.continue());
  await p.fill('.fx-paste textarea', JSON.stringify(design, null, 1));
  await p.waitForTimeout(700);
  const before = await saveOn(p);
  await action(p, /^Save$/);
  await p.waitForTimeout(1500);
  const line = await pasteLine(p);
  const after = await saveOn(p);
  if (mock) await p.unroute(/\/api\/designs$/);
  return { before, line, after };
}

const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    const acct = await account('rf');
    const p = await page(b, view, acct);
    await goto(p, '#/factory');
    await tap(p, '.fx-name', /^Paste$/);
    await p.waitForTimeout(500);

    // save: the real server's answers
    let r = await pasteSave(p, { ...starter, name: 'Field ' + acct.name, parts: starter.parts.map((x, i) => (i === 1 ? { ...x, notes: 'mine' } : x)) });
    console.log(view, 'unknown field (real)', JSON.stringify(r));
    check(r.before === true && /^Part 2 notes$/i.test(r.line), `${view}: save, unknown field named: "${r.line}"`);
    check(r.after === false, `${view}: save, SAVE dark until the text changes`);
    await shot(p, `refuse-${view}-paste-field`);
    r = await pasteSave(p, { ...starter, name: 'Rover {x}' });
    console.log(view, 'bad name (real)', JSON.stringify(r));
    check(r.line === 'Bad name', `${view}: save, bad design name: "${r.line}"`);
    // save: answers this server cannot easily be brought to give
    r = await pasteSave(p, { ...starter, name: 'Old ' + acct.name, extra: 1 }, { status: 400, body: { error: 'unknown_design_field' } });
    check(r.line === 'Unknown field', `${view}: save, unknown field without a path (old answer): "${r.line}"`);
    r = await pasteSave(p, { ...starter, name: 'Size ' + acct.name }, { status: 413, body: { error: 'design_too_large' } });
    check(r.line === 'Too large', `${view}: save, too large: "${r.line}"`);
    r = await pasteSave(p, { ...starter, name: 'Quota ' + acct.name }, { status: 409, body: { error: 'design_quota' } });
    check(r.line === 'Design limit', `${view}: save, quota: "${r.line}"`);
    await shot(p, `refuse-${view}-paste-quota`);
    r = await pasteSave(p, { ...starter, name: 'Wait ' + acct.name }, { status: 429, body: { error: 'rate_limit' }, headers: { 'Retry-After': '7' } });
    check(r.line === 'Wait 7 s', `${view}: save, rate limit: "${r.line}"`);
    // a network's share of new designs for the day: the wait runs to UTC midnight
    r = await pasteSave(p, { ...starter, name: 'Day ' + acct.name }, { status: 429, body: { error: 'storage_rate' }, headers: { 'Retry-After': '43200' } });
    check(r.line === 'Limit today', `${view}: save, storage_rate past an hour reads LIMIT TODAY: "${r.line}"`);
    await shot(p, `refuse-${view}-paste-storage-rate`);
    r = await pasteSave(p, { ...starter, name: 'Day2 ' + acct.name }, { status: 429, body: { error: 'storage_rate' }, headers: { 'Retry-After': '600' } });
    check(r.line === 'Wait 10 min', `${view}: save, storage_rate within the hour: "${r.line}"`);
    r = await pasteSave(p, { ...starter, name: 'Day3 ' + acct.name }, { status: 429, body: { error: 'storage_rate' }, headers: { 'Retry-After': '30' } });
    check(r.line === 'Wait 30 s', `${view}: save, storage_rate short: "${r.line}"`);
    // and a good one still saves
    r = await pasteSave(p, { ...starter, name: 'Good ' + acct.name });
    const h0 = await hud(p);
    check(h0.crumb.join(' ').includes('Good'), `${view}: save, a good design saves and opens (${h0.crumb.join(' ')})`);

    // publish: a hidden design
    await p.route(/\/publish$/, (route) => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"design_hidden"}' }));
    await action(p, /^Publish$/);
    await p.waitForTimeout(400);
    let h = await hud(p);
    console.log(view, 'publish refused', JSON.stringify(h.actions));
    check(h.actions.includes('Hidden'), `${view}: publish refused says HIDDEN`);
    await shot(p, `refuse-${view}-publish`);
    await p.unroute(/\/publish$/);
    await p.waitForTimeout(2200);

    // load: the server is busy
    await p.route(/\/api\/manifest\/items$/, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"overloaded"}', headers: { 'Retry-After': '1' } }));
    await action(p, /^Load/);
    await p.waitForTimeout(1500);
    h = await hud(p);
    console.log(view, 'load refused', JSON.stringify(h.actions));
    check(h.actions.includes('Busy'), `${view}: load refused says BUSY`);
    await shot(p, `refuse-${view}-load`);
    await p.unroute(/\/api\/manifest\/items$/);
    await p.context().close();

    // sign-up: taken, and reserved (new code), and the old answer for a reserved name
    const s = await page(b, view);
    await goto(s, '#/starbase');
    const signup = async (name, mock) => {
      if (mock) await s.route(/\/api\/auth\/signup$/, (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: mock }) }));
      if (!await s.locator('.login').count()) { await tap(s, '.hud .tr button'); await s.waitForTimeout(500); }
      await s.fill('.login input[name=username]', name);
      await s.fill('.login input[name=password]', 'clientfix-pass-1234');
      await tap(s, '.login button', /^Create$/);
      await s.waitForTimeout(1500);
      if (mock) await s.unroute(/\/api\/auth\/signup$/);
      return s.evaluate(() => document.querySelector('.login [role=status]')?.textContent || '');
    };
    let line = await signup(acct.name);
    check(line === 'Taken', `${view}: sign-up, a callsign in use says TAKEN ("${line}")`);
    line = await signup('Elon', 'callsign_reserved');
    check(line === 'Reserved', `${view}: sign-up, a reserved callsign says RESERVED ("${line}")`);
    line = await signup('Elon', 'name_reserved');
    check(line === 'Reserved', `${view}: sign-up, reserved as name_reserved says RESERVED ("${line}")`);
    await shot(s, `refuse-${view}-signup-reserved`);
    line = await signup('Founder');
    check(['Taken', 'Reserved'].includes(line), `${view}: sign-up, reserved on this server says "${line}"`);
    if (p.errs.length) console.log(view, 'errors', p.errs);
    await s.context().close();
  }
} finally { await b.close(); }
