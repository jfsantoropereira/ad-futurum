// The HUD change touches every scene: check the other scenes' corners at
// 360 and 390 px and 1280 px for overlap, with screenshots.
import { browser, page, goto, shot, hud, check, overlaps, VIEWS } from './lib.mjs';

VIEWS.p360 = { ...VIEWS.phone, viewport: { width: 360, height: 780 } };
const routes = ['#/mars/jezero?file=/content/season0/starter-digger.json', '#/starbase', '#/space/mars'];
const b = await browser();
try {
  for (const view of ['p360', 'phone', 'desktop']) {
    const p = await page(b, view);
    for (const r of routes) {
      await goto(p, r);
      await p.waitForTimeout(3000);
      const h = await hud(p);
      console.log(view, r, JSON.stringify({ stats: h.stats, actions: h.actions, bl: h.bl, br: h.br, up: h.up }));
      check(!overlaps(h), `${view} ${r}: no overlap`);
      await shot(p, `3-scene-${view}-${r.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 30)}`);
    }
    if (p.errs.filter((e) => !/WebSocket/.test(e)).length) console.log(view, 'errors', p.errs);
    await p.context().close();
  }
} finally { await b.close(); }
