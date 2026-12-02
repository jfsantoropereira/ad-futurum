import { launch, open, mobile, step } from './lib.mjs';
const browser = await launch();
try {
  for (const [body, site] of [['earth', 'starbase'], ['mars', 'jezero'], ['mars', 'korolev']]) {
    const page = await open(browser, mobile, '#/space/' + body);
    await step(page, .5);
    const r = await page.evaluate((site) => {
      const s = window.__adf.scene; const d = s.prepareTransfer(site, true); const sun = d.sun.toArray(); s.endTransfer(true);
      return { sun: sun.map((v) => +v.toFixed(3)), elevDeg: +(Math.asin(sun[1]) * 180 / Math.PI).toFixed(1), utc: new Date().toISOString() };
    }, site);
    console.log(site, JSON.stringify(r));
    await page.context().close();
  }
} finally { await browser.close(); }
