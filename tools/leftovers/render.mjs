#!/usr/bin/env node
// The standalone render page and a design that is not published.
//   node tools/leftovers/render.mjs [base]
//
// One account saves a draft. /render.html?id=<id> is then opened, at 390x844
// with touch and at 1280x800:
//   by its owner, signed in          the design is drawn
//   by nobody (a spectator)          the quiet empty page: no picture, no words
//   by another account, signed in    the same
//   by its owner after signing out   the same (the session kept in the browser is refused)
// and a published design is opened by a spectator and by a browser whose kept
// session has ended: drawn for both.
import sharp from 'sharp';
import { BASE, account, api, saveDesign, browser, page, shot, check, done } from './lib.mjs';

const owner = await account('own'), other = await account('oth');
const tag = owner.name.slice(-4);
const draft = await saveDesign(owner, 'hauler.json', `Draft Mule ${tag}`);
const shown = await saveDesign(owner, 'scout.json', `Shown Scout ${tag}`);
check('publish', (await api(`/api/designs/${shown}/publish`, { method: 'POST', token: owner.token })).status === 200);
console.log(`draft ${draft}, published ${shown}, owner ${owner.name}`);
check('API: the draft is its owner\'s to read', (await api(`/api/designs/${draft}`, { token: owner.token })).status === 200);
check('API: nobody else reads it', (await api(`/api/designs/${draft}`)).status === 404 && (await api(`/api/designs/${draft}`, { token: other.token })).status === 404);

// A session that has ended, still kept by a browser.
const gone = await api('/api/auth/signin', { method: 'POST', body: { name: owner.name, password: owner.pass } });
const ended = { token: gone.data.token, player: gone.data.player };
check('sign out the second session', (await api('/api/auth/signout', { method: 'POST', token: ended.token })).status === 204);

const b = await browser();
/** How much of the frame is not the page's background: an empty page is 0. */
async function drawn(file) {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let n = 0;
  for (let i = 0; i < data.length; i += 3) if (Math.abs(data[i] - 0xe9) + Math.abs(data[i + 1] - 0xe2) + Math.abs(data[i + 2] - 0xd6) > 24) n++;
  return n / (info.width * info.height);
}
async function open(view, who, acct, id, name) {
  const p = await page(b, view, acct);
  const sent = [];
  p.on('request', (r) => { if (r.url().includes('/api/designs/')) sent.push(r.headers().authorization ? 'with session' : 'no session'); });
  const got = [];
  p.on('response', (r) => { if (r.url().includes('/api/designs/')) got.push(r.status()); });
  await p.goto(`${BASE}/render.html?id=${id}`, { waitUntil: 'load' });
  await p.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
  const state = await p.evaluate(() => ({ error: window.__error ?? null, text: document.body.innerText.trim(), nodes: document.body.querySelectorAll('*:not(canvas):not(script)').length }));
  const file = await shot(p, `render-${name}-${view}`);
  const part = await drawn(file);
  await p.context().close();
  return { ...state, part, sent, got, errs: p.errs, file, who };
}
for (const view of ['phone', 'desktop']) {
  console.log(view);
  const mine = await open(view, 'owner', owner, draft, 'draft-owner');
  check('owner, signed in: the draft is drawn', !mine.error && mine.part > 0.03 && mine.got.at(-1) === 200, `${(mine.part * 100).toFixed(1)}% of the frame, sent ${mine.sent.join(', ')}, ${mine.got.join(', ')}   ${mine.file}`);
  for (const [who, acct, name] of [['spectator', null, 'draft-spectator'], ['another account', other, 'draft-other'], ['owner, signed out', ended, 'draft-signed-out']]) {
    const r = await open(view, who, acct, draft, name);
    check(`${who}: the empty page, no words`, !!r.error && r.part === 0 && r.text === '' && r.nodes === 0 && !r.errs.length, `drawn ${(r.part * 100).toFixed(1)}%, text "${r.text}", nodes ${r.nodes}, errs ${JSON.stringify(r.errs)}, sent ${r.sent.join(', ')}, ${r.got.join(', ')}   ${r.file}`);
  }
  const pub = await open(view, 'spectator', null, shown, 'published-spectator');
  check('spectator: a published design is drawn', !pub.error && pub.part > 0.03, `${(pub.part * 100).toFixed(1)}%   ${pub.file}`);
  const late = await open(view, 'ended session', ended, shown, 'published-ended-session');
  check('ended session: a published design is still drawn', !late.error && late.part > 0.03 && late.got.join() === '401,200', `${(late.part * 100).toFixed(1)}%, ${late.got.join(', ')}   ${late.file}`);
}
await b.close();
done();
