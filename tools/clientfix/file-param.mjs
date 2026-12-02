// Fix 4: `render.html?file=` and `#/mars/<site>?file=` read only the game's
// own files (same-origin paths under /content/; render.html also takes
// /__site.json, which tools/content/sitemap.mjs answers itself). Anything
// else is ignored quietly: no request leaves for it, nothing is drawn.
//   node tools/clientfix/file-param.mjs [base]
import { BASE, browser, page, shot, hud, check } from './lib.mjs';

const GOOD = '/content/season0/beacon.json';
const BAD = [
  'https://example.invalid/x.json', '//example.invalid/x.json', 'http://127.0.0.1:4499/x.json',
  '/api/world', '/content/../api/world', '/content/%2e%2e/api/world', '/content/..%2fapi%2fworld',
  'javascript:alert(1)', 'data:application/json,{}', '/\\example.invalid/x.json',
];

const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    const p = await page(b, view);
    const asked = [];
    p.on('request', (r) => asked.push(r.url()));
    const render = async (file) => {
      asked.length = 0;
      await p.goto(`${BASE}/render.html?file=${encodeURIComponent(file)}&view=iso`, { waitUntil: 'load' });
      await p.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
      await p.waitForTimeout(300);
      const err = await p.evaluate(() => window.__error || null);
      const away = asked.filter((u) => !u.startsWith(BASE));
      const fetched = asked.filter((u) => u.startsWith(BASE) && !/\/(src|node_modules|@vite|@id|@fs|render\.html)/.test(u) && !/\.(js|css|woff2?)(\?|$)/.test(u));
      return { err, away, fetched };
    };
    let r = await render(GOOD);
    check(!r.err && r.fetched.some((u) => u.endsWith(GOOD)), `${view}: render ${GOOD} draws (${r.err || 'ok'})`);
    await shot(p, `file-${view}-render-good`);
    for (const f of BAD) {
      r = await render(f);
      check(r.err === 'no design given' && !r.away.length && !r.fetched.length, `${view}: render ignores ${f} (${r.err}; away ${r.away.length}, fetched ${r.fetched.join(' ') || 'none'})`);
    }
    await shot(p, `file-${view}-render-bad`);
    // the content sitemap tool's own path
    await p.route('**/__site.json', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...JSON.parse('{"format":"adf/0","name":"Site","kind":"structure","parts":[{"type":"box","size":[2,1,2],"pos":[0,0.5,0],"material":"aluminum"}]}') }) }));
    r = await render('/__site.json');
    check(!r.err, `${view}: render /__site.json (tools/content/sitemap.mjs) still draws (${r.err || 'ok'})`);
    await p.unroute('**/__site.json');

    // the Mars test range
    asked.length = 0;
    await p.goto(`${BASE}/#/mars/jezero?file=${encodeURIComponent('https://example.invalid/x.json')}`, { waitUntil: 'load', timeout: 120000 });
    await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
    await p.waitForTimeout(3000);
    let h = await hud(p);
    check(!asked.some((u) => u.includes('example.invalid')), `${view}: mars ?file= off-site asks nothing (${h.crumb.join(' ')})`);
    await shot(p, `file-${view}-mars-bad`);
    await p.evaluate(() => window.__adf.nav('#/mars/jezero?file=/content/season0/starter-buggy.json'));
    await p.waitForTimeout(8000);
    h = await hud(p);
    check(asked.some((u) => u.endsWith('/content/season0/starter-buggy.json')), `${view}: mars ?file=/content/... loads the file (${h.crumb.join(' ')})`);
    await shot(p, `file-${view}-mars-good`);
    if (p.errs.length) console.log(view, 'errors', p.errs.slice(0, 5));
    await p.context().close();
  }
} finally { await b.close(); }
