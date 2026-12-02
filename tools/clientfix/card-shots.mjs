// Fix 5, step 1: candidate pictures for the link card, straight from the game
// at 1200x630 with the interface hidden. Pick one by eye, then card.mjs.
//   node tools/clientfix/card-shots.mjs [base] [hash ...]
import { BASE, browser, OUT } from './lib.mjs';

const hashes = process.argv.slice(3).length ? process.argv.slice(3) : [
  '#/mars/jezero?at=16.7', '#/mars/korolev?at=10.5', '#/space', '#/starbase', '#/factory',
];
const b = await browser();
try {
  for (const hash of hashes) {
    const ctx = await b.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
    const p = await ctx.newPage();
    await p.goto(BASE + '/' + hash, { waitUntil: 'load', timeout: 120000 });
    await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 240000 });
    await p.waitForTimeout(/space/.test(hash) ? 14000 : 6000);
    await p.addStyleTag({ content: '#ui { display: none !important; }' });
    await p.waitForTimeout(500);
    const file = `${OUT}/5-card-${hash.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}.png`;
    await p.screenshot({ path: file });
    console.log('shot', file);
    await ctx.close();
  }
} finally { await b.close(); }
