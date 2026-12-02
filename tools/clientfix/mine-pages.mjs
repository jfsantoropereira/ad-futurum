// MINE lists every design an account holds (up to 200: two pages of 100),
// not only the newest 50. The owner=me pages are answered by a route with
// 100 and 30 designs (a fresh account cannot hold that many in its first day).
//   node tools/clientfix/mine-pages.mjs [base]
import { account, browser, page, goto, shot, tap, check } from './lib.mjs';

const row = (i) => ({ id: 'pg' + String(i).padStart(4, '0'), name: `Paged ${i}`, kind: 'vehicle', owner: { id: 'x', name: 'X' },
  mass_kg: 100, cost_J: 1e9, size: [1, 1, 1], published: false, updated_at: new Date(Date.UTC(2026, 10, 1) + (200 - i) * 60000).toISOString() });

const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    const acct = await account('pg');
    const p = await page(b, view, acct);
    const asked = [];
    await p.route(/\/api\/designs\?owner=me/, (route) => {
      const u = new URL(route.request().url());
      const offset = Number(u.searchParams.get('offset') || 0), limit = Number(u.searchParams.get('limit') || 50);
      asked.push(`${limit}@${offset}`);
      const all = Array.from({ length: 130 }, (_, i) => row(i + 1));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ designs: all.slice(offset, offset + limit), quota: { designs: 130, designs_max: 200 } }) });
    });
    await goto(p, '#/factory');
    await tap(p, '.fx-switch .btn', /^Mine$/);
    await p.waitForTimeout(800);
    const names = await p.evaluate(() => [...document.querySelectorAll('.fx-names button')].map((x) => x.textContent).filter((t) => /^Paged /.test(t)));
    console.log(view, 'asked', asked.join(' '), 'listed', names.length, names[0], names.at(-1));
    check(names.length === 130, `${view}: MINE lists all 130 designs (${names.length})`);
    check(names[0] === 'Paged 1' && names.at(-1) === 'Paged 130', `${view}: newest first, the oldest last`);
    await p.evaluate(() => document.querySelector('.fx-names button:last-of-type')?.scrollIntoView());
    await shot(p, `mine-pages-${view}`);
    await p.context().close();
  }
} finally { await b.close(); }
