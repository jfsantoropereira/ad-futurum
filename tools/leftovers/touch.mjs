#!/usr/bin/env node
// The page itself does not zoom, pull or bounce under the fingers, and what
// should still move does.   node tools/leftovers/touch.mjs [base]
//
// Headless Chromium with touch at 390x844 (real touch gestures through the
// DevTools protocol), then the rules that matter to a mouse at 1280x800. The
// page is served with user-scalable=no taken out of its viewport tag, as iOS
// Safari reads it: without the guards a pinch then zooms the page (shown first
// on /render.html, which has none).
//
// What this cannot show is in the report: Safari's own gesture events are only
// imitated, and pull to refresh, the rubber band and the edge swipe back do
// not exist in headless Chromium.
import { BASE, account, browser, page, ready, shot, check, done } from './lib.mjs';

const b = await browser();
const who = await account('tch');

async function open(view, url, acct) {
  const p = await page(b, view, acct);
  // As iOS Safari reads the viewport tag: user-scalable=no is ignored.
  await p.route((u) => u.pathname === '/' || u.pathname === '/index.html', async (route) => {
    const res = await route.fetch();
    route.fulfill({ response: res, body: (await res.text()).replace(', user-scalable=no', '') });
  });
  await p.addInitScript(() => {
    window.__touch = [];
    for (const type of ['touchstart', 'touchmove', 'touchend', 'gesturestart', 'gesturechange'])
      window.addEventListener(type, (e) => window.__touch.push({ type, prevented: e.defaultPrevented, fingers: e.touches?.length ?? 0, on: e.target?.id || e.target?.className || e.target?.tagName }), { passive: true });
  });
  await p.goto(url, { waitUntil: 'load' });
  p.cdp = await p.context().newCDPSession(p);
  return p;
}
const scale = (p) => p.evaluate(() => ({ scale: Math.round(visualViewport.scale * 1000) / 1000, y: scrollY, top: document.scrollingElement.scrollTop, vy: Math.round(visualViewport.offsetTop) }));
const events = (p) => p.evaluate(() => window.__touch.splice(0));
// Fingers, put down and moved by hand: these go the whole way a real touch does (the protocol's ready-made
// pinch does not zoom a page in headless Chromium; this one does: see the control).
const touch = (p, type, touchPoints) => p.cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
/** Two fingers round (x, y), spread by a factor (2 = apart to twice the gap). */
async function pinch(p, x, y, by) {
  const at = (d) => [{ x: x - d, y, id: 0 }, { x: x + d, y, id: 1 }], from = by > 1 ? 30 : 30 * by, to = from * by;
  await touch(p, 'touchStart', at(from));
  for (let i = 1; i <= 12; i++) { await touch(p, 'touchMove', at(from + (to - from) * i / 12)); await p.waitForTimeout(40); }
  await touch(p, 'touchEnd', []);
}
/** One finger from (x, y), drawn dy down (negative: up) and dx right. */
async function swipe(p, x, y, dy, dx = 0) {
  await touch(p, 'touchStart', [{ x, y, id: 0 }]);
  for (let i = 1; i <= 12; i++) { await touch(p, 'touchMove', [{ x: x + dx * i / 12, y: y + dy * i / 12, id: 0 }]); await p.waitForTimeout(40); }
  await touch(p, 'touchEnd', []);
}
async function doubleTap(p, x, y) {
  for (let i = 0; i < 2; i++) { await touch(p, 'touchStart', [{ x, y, id: 0 }]); await p.waitForTimeout(40); await touch(p, 'touchEnd', []); await p.waitForTimeout(90); }
}
const styles = (p, sel) => p.evaluate((s) => { const el = document.querySelector(s); if (!el) return null; const c = getComputedStyle(el); return { touch: c.touchAction, over: c.overscrollBehaviorY, select: c.userSelect || c.webkitUserSelect }; }, sel);
const gesture = (p, sel) => p.evaluate((s) => ['gesturestart', 'gesturechange', 'gestureend'].map((type) => { const e = new Event(type, { bubbles: true, cancelable: true }); document.querySelector(s).dispatchEvent(e); return e.defaultPrevented; }), sel);

// ---- 390x844, touch
{
  console.log('control: a page with no guards (render.html), pinched');
  const p = await open('phone', `${BASE}/render.html?file=/content/season0/hauler.json`);
  await p.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
  await pinch(p, 195, 420, 4);
  const s = await scale(p);
  check('the harness can zoom a page that lets it', s.scale > 1.2, `visual viewport scale ${s.scale}`);
  await p.context().close();
}
{
  console.log('phone: a Mars site');
  const p = await open('phone', `${BASE}/#/mars/jezero?at=13.5`);
  await ready(p);
  await p.waitForTimeout(1500);
  const st = { html: await styles(p, 'html'), body: await styles(p, 'body'), gl: await styles(p, '#gl'), ui: await styles(p, '#ui') };
  check('touch-action none on the page, the canvas and the interface layer', Object.values(st).every((x) => x.touch === 'none'), JSON.stringify(Object.fromEntries(Object.entries(st).map(([k, v]) => [k, v.touch]))));
  check('overscroll-behavior none on the page', st.html.over === 'none' && st.body.over === 'none');
  check('Safari gesture events are refused on the canvas and on the interface', (await gesture(p, '#gl')).every(Boolean) && (await gesture(p, '#ui')).every(Boolean));
  await events(p);
  const orbit = () => p.evaluate(() => { const o = window.__adf.scene.orbit; return { x: Math.round(o.tx), z: Math.round(o.tz), dist: Math.round(o.dist * 10) / 10 }; });
  const o0 = await orbit();
  await pinch(p, 195, 420, 2);
  await p.waitForTimeout(600);
  const o1 = await orbit(), s1 = await scale(p), e1 = await events(p);
  check('a pinch on the canvas does not zoom the page', s1.scale === 1, `scale ${s1.scale}`);
  check('the same pinch still zooms the scene', Math.abs(o1.dist - o0.dist) > o0.dist * 0.15, `camera distance ${o0.dist} -> ${o1.dist} m`);
  check('two-finger moves were refused, no touchstart was', e1.filter((e) => e.type === 'touchmove' && e.fingers > 1).every((e) => e.prevented) && e1.filter((e) => e.type === 'touchstart').every((e) => !e.prevented),
    `${e1.filter((e) => e.type === 'touchmove').length} touchmove, ${e1.filter((e) => e.type === 'touchmove' && e.prevented).length} refused; ${e1.filter((e) => e.type === 'touchstart').length} touchstart, 0 refused`);
  await swipe(p, 195, 300, 260);                       // a finger drawn down from the upper part: where a pull to refresh starts
  await p.waitForTimeout(600);
  const o2 = await orbit(), s2 = await scale(p), e2 = await events(p);
  check('a pull down on the canvas does not move the page', s2.y === 0 && s2.top === 0 && s2.vy === 0 && s2.scale === 1, JSON.stringify(s2));
  check('the same pull still moves the camera', o2.x !== o1.x || o2.z !== o1.z, `target ${o1.x},${o1.z} -> ${o2.x},${o2.z}`);
  check('its moves were refused, its touchstart was not', e2.some((e) => e.type === 'touchmove') && e2.filter((e) => e.type === 'touchmove').every((e) => e.prevented) && e2.filter((e) => e.type === 'touchstart').every((e) => !e.prevented),
    `${e2.filter((e) => e.type === 'touchmove').length} touchmove, ${e2.filter((e) => e.type === 'touchmove' && e.prevented).length} refused`);
  await doubleTap(p, 195, 520);
  await p.waitForTimeout(700);
  check('a double tap on the canvas does not zoom the page', (await scale(p)).scale === 1);
  // A browser that does not keep to touch-action (old iOS, some in-app browsers): the script alone holds the page.
  await p.addStyleTag({ content: '* { touch-action: auto !important; }' });
  check('(touch-action switched off for the next two)', (await styles(p, '#gl')).touch === 'auto');
  await pinch(p, 195, 420, 4);
  await p.waitForTimeout(500);
  check('without touch-action, a pinch on the canvas still does not zoom the page', (await scale(p)).scale === 1, `scale ${(await scale(p)).scale}`);
  await swipe(p, 195, 300, 260);
  await p.waitForTimeout(500);
  const s3 = await scale(p);
  check('without touch-action, a pull down still does not move the page', s3.y === 0 && s3.top === 0 && s3.vy === 0, JSON.stringify(s3));
  await p.evaluate(() => document.querySelector('style:last-of-type').remove());
  await events(p);
  // The HUD still answers a finger.
  const word = await p.evaluate(() => document.querySelector('.hud .br .btn')?.textContent);
  await p.locator('.hud .br .btn').first().tap();
  await p.waitForTimeout(400);
  check('a HUD button still answers a tap', await p.evaluate(() => !!window.__adf.scene.orbit.goal || !!window.__adf.scene.orbit.place), `tapped ${word}`);
  console.log('   ', await shot(p, 'touch-mars-phone'));
  check('no page errors', !p.errs.length, p.errs.join(' | '));
  await p.context().close();
}
{
  console.log('phone: the factory (a list that scrolls, a text box)');
  const p = await open('phone', `${BASE}/#/factory`, who);
  await ready(p);
  await p.waitForSelector('.fx-names .fx-name', { timeout: 60000 });
  await p.waitForTimeout(800);
  const list = () => p.evaluate(() => { const el = document.querySelector('.fx-names'), r = el.getBoundingClientRect(); return { top: el.scrollTop, most: el.scrollHeight - el.clientHeight, x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height }; });
  const l0 = await list();
  check('the design list is longer than its box', l0.most > 40, `${l0.most} px to scroll`);
  check('the list keeps pan-y', (await styles(p, '.fx-names')).touch === 'pan-y');
  await events(p);
  await swipe(p, l0.x, l0.y + l0.h * 0.3, -Math.min(110, l0.h * 0.6));
  await p.waitForTimeout(500);
  const l1 = await list(), e1 = await events(p);
  check('a finger scrolls the design list', l1.top > l0.top + 30, `scrollTop ${l0.top} -> ${l1.top}`);
  check('its moves were not refused', e1.filter((e) => e.type === 'touchmove').every((e) => !e.prevented), `${e1.filter((e) => e.type === 'touchmove').length} touchmove`);
  await p.evaluate(() => { document.querySelector('.fx-names').scrollTop = 0; });
  await swipe(p, l0.x, l0.y - l0.h * 0.3, 160);       // at its top, pulled down: nothing behind it may move
  await p.waitForTimeout(500);
  const s1 = await scale(p), e2 = await events(p);
  check('pulled down at its top, the list does not pull the page', s1.y === 0 && s1.top === 0 && s1.vy === 0, JSON.stringify(s1));
  check('those moves were refused', e2.filter((e) => e.type === 'touchmove').length > 0 && e2.filter((e) => e.type === 'touchmove').every((e) => e.prevented), `${e2.filter((e) => e.type === 'touchmove').length} touchmove`);
  await pinch(p, l0.x, l0.y, 2);
  await p.waitForTimeout(400);
  check('a pinch on the list does not zoom the page', (await scale(p)).scale === 1);
  await p.locator('.fx-names .fx-name').nth(1).tap();
  await p.waitForTimeout(600);
  check('a tap on a name in the list still picks it', await p.evaluate(() => document.querySelectorAll('.fx-names .fx-name')[1].classList.contains('on')));
  console.log('   ', await shot(p, 'touch-factory-list-phone'));
  // The paste box: a text field that scrolls and in which text is selected.
  await p.locator('.btn', { hasText: /^paste$/i }).first().tap();
  await p.waitForSelector('.fx-paste textarea', { timeout: 20000 });
  const lines = Array.from({ length: 80 }, (_, i) => `line ${i} of a long paste`).join('\n');
  await p.locator('.fx-paste textarea').fill(lines);
  const area = () => p.evaluate(() => { const el = document.querySelector('.fx-paste textarea'), r = el.getBoundingClientRect(), c = getComputedStyle(el); return { top: el.scrollTop, x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height, touch: c.touchAction, select: c.userSelect || c.webkitUserSelect, sel: el.selectionEnd - el.selectionStart }; });
  const a0 = await area();
  await events(p);
  await p.evaluate(() => { document.querySelector('.fx-paste textarea').scrollTop = 0; });
  await swipe(p, a0.x, a0.y + a0.h * 0.3, -100);
  await p.waitForTimeout(500);
  const a1 = await area(), e3 = await events(p);
  check('a finger scrolls the paste box', a1.top > 30 && e3.filter((e) => e.type === 'touchmove').every((e) => !e.prevented), `scrollTop 0 -> ${a1.top}, touch-action ${a1.touch}`);
  await p.locator('.fx-paste textarea').focus();
  await p.keyboard.press('Control+A');
  const a2 = await area();
  check('text in it can be selected', a2.select === 'text' && a2.sel === lines.length, `user-select ${a2.select}, ${a2.sel} characters selected`);
  console.log('   ', await shot(p, 'touch-factory-paste-phone'));
  check('no page errors', !p.errs.length, p.errs.join(' | '));
  await p.context().close();
}
{
  console.log('phone: the sign-in form');
  const p = await open('phone', `${BASE}/`);
  await ready(p);
  await p.waitForSelector('.login .field', { timeout: 60000 });
  const f = await styles(p, '.login .field');
  check('a field pans by itself and its text can be selected', f.touch === 'pan-x pan-y' && f.select === 'text', JSON.stringify(f));
  const field = p.locator('.login .field').first();
  await field.tap();
  await p.keyboard.type('a callsign rather too long for this field, typed by hand');
  const box = await field.boundingBox();
  await events(p);
  await swipe(p, box.x + box.width * 0.7, box.y + box.height / 2, 0, -90);
  await p.waitForTimeout(400);
  const e = await events(p);
  check('a finger drawn along a field is left to the field', e.filter((x) => x.type === 'touchmove').every((x) => !x.prevented), `${e.filter((x) => x.type === 'touchmove').length} touchmove`);
  await p.keyboard.press('Control+A');
  check('typed text is there and selected', await field.evaluate((el) => el.value.length > 20 && el.selectionEnd - el.selectionStart === el.value.length));
  await pinch(p, 195, 150, 2);
  await p.waitForTimeout(400);
  check('a pinch over the form does not zoom the page', (await scale(p)).scale === 1);
  console.log('   ', await shot(p, 'touch-login-phone'));
  await p.context().close();
}

// ---- 1280x800, mouse
{
  console.log('desktop: a Mars site');
  const p = await open('desktop', `${BASE}/#/mars/jezero?at=13.5`);
  await ready(p);
  await p.waitForTimeout(1500);
  const st = { html: await styles(p, 'html'), gl: await styles(p, '#gl'), ui: await styles(p, '#ui') };
  check('the same rules', Object.values(st).every((x) => x.touch === 'none') && st.html.over === 'none');
  check('Safari gesture events (a trackpad pinch) are refused', (await gesture(p, '#gl')).every(Boolean));
  const orbit = () => p.evaluate(() => { const o = window.__adf.scene.orbit; return { x: Math.round(o.tx), z: Math.round(o.tz), dist: Math.round(o.dist * 10) / 10 }; });
  const o0 = await orbit();
  await p.mouse.move(640, 500); await p.mouse.down(); await p.mouse.move(700, 560, { steps: 8 }); await p.mouse.up();
  await p.mouse.wheel(0, -400);
  await p.waitForTimeout(800);
  const o1 = await orbit();
  check('mouse drag and wheel still move the camera', (o1.x !== o0.x || o1.z !== o0.z) && o1.dist !== o0.dist, `${JSON.stringify(o0)} -> ${JSON.stringify(o1)}`);
  console.log('   ', await shot(p, 'touch-mars-desktop'));
  check('no page errors', !p.errs.length, p.errs.join(' | '));
  await p.context().close();
}
{
  console.log('desktop: the factory');
  const p = await open('desktop', `${BASE}/#/factory`, who);
  await ready(p);
  await p.waitForSelector('.fx-names .fx-name', { timeout: 60000 });
  const box = await p.locator('.fx-names').boundingBox();
  const top0 = await p.evaluate(() => document.querySelector('.fx-names').scrollTop);
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.mouse.wheel(0, 120);
  await p.waitForTimeout(400);
  const top1 = await p.evaluate(() => document.querySelector('.fx-names').scrollTop);
  check('the wheel scrolls the design list', top1 > top0, `scrollTop ${top0} -> ${top1}`);
  await p.locator('.btn', { hasText: /^paste$/i }).first().click();
  await p.waitForSelector('.fx-paste textarea', { timeout: 20000 });
  await p.locator('.fx-paste textarea').fill('some text to select with the mouse');
  await p.locator('.fx-paste textarea').dblclick({ position: { x: 60, y: 18 } });
  check('a double click selects a word in the paste box', await p.evaluate(() => { const el = document.querySelector('.fx-paste textarea'); return el.selectionEnd - el.selectionStart; }) > 0);
  console.log('   ', await shot(p, 'touch-factory-desktop'));
  check('no page errors', !p.errs.length, p.errs.join(' | '));
  await p.context().close();
}
await b.close();
done();
