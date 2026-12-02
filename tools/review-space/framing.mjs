// Fitted Earth-Mars framing across dates and screen shapes. Shifts Date.now.
import { writeFile } from 'node:fs/promises';
import { launch, open, step, shot, strip, OUT } from './lib.mjs';

const dates = (process.env.DATES ?? '2026-11-26,2026-01-09,2027-02-19,2025-01-16,2018-07-27,2027-08-15').split(',');
const shapes = {
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  small: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  land: { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  desk: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
};
const browser = await launch();
const frames = {};
try {
  for (const d of dates) {
    for (const [name, s] of Object.entries(shapes)) {
      const target = Date.parse(d + 'T12:00:00Z');
      const page = await open(browser, s, '#/space', { before: (p) => p.addInitScript((t) => { const off = t - Date.now(); const o = Date.now; Date.now = () => o() + off; }, target) });
      await step(page, 1); await step(page, 1);
      const r = await page.evaluate(() => {
        const box = (sel) => { const e = document.querySelector(sel); if (!e || e.hidden) return null; const b = e.getBoundingClientRect(); return b.width ? [b.left, b.top, b.right, b.bottom].map(Math.round) : null; };
        const ov = (a, b) => a && b && a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
        const e = box('[data-target="earth"]'), m = box('[data-target="mars"]');
        const hud = ['.hud .tl', '.hud .tr', '.hud .br', '.hud .bl'].map(box).filter(Boolean);
        const others = [...document.querySelectorAll('.space-tag')].filter((x) => !x.hidden && !['earth', 'mars'].includes(x.dataset.target)).map((x) => [x.dataset.target, box(`[data-target="${x.dataset.target}"]`)]).filter((x) => x[1]);
        return {
          w: innerWidth, h: innerHeight, earth: e, mars: m,
          inside: [e, m].every((b) => b && b[0] >= 0 && b[1] >= 0 && b[2] <= innerWidth && b[3] <= innerHeight),
          labelsOverlap: !!ov(e, m),
          hudHit: [e, m].some((b) => hud.some((h) => ov(b, h))),
          otherHit: others.filter(([, b]) => ov(b, e) || ov(b, m)).map(([n]) => n),
          sep: e && m ? Math.round(Math.hypot((e[0] + e[2]) / 2 - (m[0] + m[2]) / 2, (e[1] + e[3]) / 2 - (m[1] + m[3]) / 2)) : null,
          dist: (window.__adf.scene.camera.position.length() / 1.496e11).toFixed(2),
        };
      });
      console.log(d, name, JSON.stringify(r));
      const buf = await shot(page);
      (frames[name] ??= []).push(buf);
      await page.context().close();
    }
  }
  for (const [name, list] of Object.entries(frames)) console.log(await strip('framing-dates-' + name, list, list.length));
} finally { await browser.close(); }
