// Fix 5, step 2: the link card (Open Graph / Twitter) from a real frame of the
// game, with the name and nothing else, written to client/public/og.jpg.
//   node tools/clientfix/card.mjs [base] [hash] [--out file] [--ink light|dark]
import sharp from 'sharp';
import { BASE, browser, OUT } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const hash = args[1] && !args[1].startsWith('--') ? args[1] : '#/mars/jezero?at=17.4';
const out = opt('out', new URL('../../client/public/og.jpg', import.meta.url).pathname);
const ink = opt('ink', 'dark') === 'dark' ? '#1c1a17' : '#f4efe6';

const b = await browser();
try {
  const ctx = await b.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  await p.goto(BASE + '/' + hash, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 240000 });
  await p.waitForTimeout(6000);
  await p.addStyleTag({ content: '#ui { display: none !important; }' });
  // the name only, set like the sign-in title: Plex Mono, wide tracking; kept
  // inside the middle 1200x600 that X shows
  await p.evaluate((color) => {
    const n = document.createElement('div');
    n.textContent = 'AD FUTURUM';
    Object.assign(n.style, {
      position: 'fixed', left: '0', right: '0', top: '24px', textAlign: 'center', zIndex: 10,
      font: "500 28px/1 'IBM Plex Mono', ui-monospace, monospace", letterSpacing: '0.42em', paddingLeft: '0.42em', color,
    });
    document.body.append(n);
  }, ink);
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(500);
  const png = await p.screenshot();
  await sharp(png).jpeg({ quality: 84, mozjpeg: true }).toFile(out);
  const meta = await sharp(out).metadata();
  console.log('card', out, `${meta.width}x${meta.height}`);
  await ctx.close();
} finally { await b.close(); }
