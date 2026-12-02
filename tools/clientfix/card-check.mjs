// Fix 5, check: the page carries Open Graph and Twitter card tags, and the
// picture they name is served at 1200x630. Opens the site at 390x844 (touch)
// and 1280x800, reads the tags from the DOM and shows the picture.
//   node tools/clientfix/card-check.mjs [base] [built dist dir to check too]
import fs from 'node:fs';
import sharp from 'sharp';
import { BASE, browser, page, shot, check } from './lib.mjs';

const dist = process.argv[3];
const b = await browser();
try {
  for (const view of ['phone', 'desktop']) {
    const p = await page(b, view);
    await p.goto(BASE + '/', { waitUntil: 'load', timeout: 120000 });
    const meta = await p.evaluate(() => Object.fromEntries([...document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]')]
      .map((m) => [m.getAttribute('property') || m.getAttribute('name'), m.content])));
    console.log(view, JSON.stringify(meta));
    check(meta['twitter:card'] === 'summary_large_image', `${view}: twitter:card is summary_large_image`);
    check(/^https:\/\//.test(meta['og:image']) && meta['og:image'] === meta['twitter:image'], `${view}: og:image and twitter:image are the same absolute URL`);
    check(meta['og:image:width'] === '1200' && meta['og:image:height'] === '630', `${view}: size declared 1200x630`);
    // the picture as this server serves it (the tags name the public host)
    const local = BASE + new URL(meta['og:image']).pathname;
    const r = await fetch(local);
    const buf = Buffer.from(await r.arrayBuffer());
    const m = await sharp(buf).metadata();
    check(r.ok && /image\/jpeg/.test(r.headers.get('content-type')) && m.width === 1200 && m.height === 630, `${view}: ${local} is a 1200x630 JPEG (${buf.length} bytes)`);
    await p.goto(local);
    await shot(p, `5-card-served-${view}`);
    await p.context().close();
  }
  if (dist) {
    const html = fs.readFileSync(dist + '/index.html', 'utf8');
    check(html.includes('twitter:card') && fs.existsSync(dist + '/og.jpg'), `build output ${dist} has the tags and og.jpg`);
  }
} finally { await b.close(); }
