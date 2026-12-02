// A machine stream that opens and then says nothing (a proxy that buffers it):
// the client must leave it after STREAM_SILENT_MS (40 s; the server's clock
// frame comes every 15 s), poll the machine page, and ask for the stream again
// on the back-off. A playwright route sends the stream to a small server here
// that answers 200 text/event-stream and then stays silent. A control run with
// the real stream must stay live past the same time.
//   node tools/clientfix/stream-silent.mjs [base] [--view phone,desktop] [--site jezero]
import http from 'node:http';
import { BASE, browser, page, shot, check } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const views = opt('view', 'phone,desktop').split(','), site = opt('site', 'jezero');
const STALL_PORT = Number(process.env.STALL_PORT || 4492);

const held = new Set();
const stall = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.flushHeaders();
  held.add(res);
  req.on('close', () => held.delete(res));
});
await new Promise((r) => stall.listen(STALL_PORT, '127.0.0.1', r));

const stats = (p) => p.evaluate(() => { const s = window.__adf.scene?.machines?.stats; return s && { state: s.state, known: s.known, streams: s.streams, silent: s.silentStreams, refusedStreams: s.refusedStreams, pages: s.pages }; });
const waitState = (p, want, ms) => p.waitForFunction((w) => window.__adf.scene?.machines?.stats.state === w, want, { timeout: ms, polling: 250 }).then(() => true, () => false);

const b = await browser();
try {
  for (const view of views) {
    // control: the real stream, with its clock frames, stays live past the silence limit
    {
      const p = await page(b, view);
      await p.goto(`${BASE}/#/mars/${site}?at=13.5`, { waitUntil: 'load', timeout: 120000 });
      await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
      const live = await waitState(p, 'live', 120000);
      check(live, `${view}: control, the real stream is followed`);
      await p.waitForTimeout(50000);
      const s = await stats(p);
      console.log(view, 'control after 50 s', JSON.stringify(s));
      check(s.state === 'live' && s.silent === 0, `${view}: control, a stream that sends its clock stays live past 40 s (${s.state}, silent ${s.silent})`);
      await p.context().close();
    }
    // stalled: the stream opens and says nothing
    {
      const p = await page(b, view);
      const opened = [];
      await p.route(/\/api\/sites\/[^/]+\/events\?/, (route) => { opened.push(Date.now()); return route.continue({ url: `http://127.0.0.1:${STALL_PORT}/stall` }); });
      const snaps = [];
      p.on('response', (r) => { if (/\/snapshot\?.*kind=machine/.test(r.url())) snaps.push({ t: Date.now(), status: r.status() }); });
      await p.goto(`${BASE}/#/mars/${site}?at=13.5`, { waitUntil: 'load', timeout: 120000 });
      await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
      const live = await waitState(p, 'live', 120000);
      const liveAt = Date.now();
      check(live && opened.length === 1, `${view}: the stream was asked for and went live (${opened.length})`);
      await p.waitForTimeout(20000);
      let s = await stats(p);
      console.log(view, '20 s into the silence', JSON.stringify(s));
      check(s.state === 'live', `${view}: still live at 20 s (a heartbeat or so late is not yet silence)`);
      const left = await waitState(p, 'polling', 60000);
      const after = (Date.now() - liveAt) / 1000;
      s = await stats(p);
      console.log(view, `left the stream after ${after.toFixed(1)} s`, JSON.stringify(s));
      check(left && after >= 39 && after <= 50 && s.silent === 1, `${view}: the silent stream is left after ${after.toFixed(1)} s (silent ${s.silent})`);
      check(held.size === 0 || await p.waitForTimeout(1500).then(() => held.size === 0), `${view}: the silent stream was closed (${held.size} held)`);
      const polledFrom = Date.now();
      await p.waitForTimeout(20000);
      const polled = snaps.filter((x) => x.t > polledFrom && x.status === 200).length;
      s = await stats(p);
      console.log(view, 'polling 20 s', polled, 'pages', JSON.stringify(s));
      check(s.state === 'polling' && polled >= 2, `${view}: the machine page is polled (${polled} in 20 s)`);
      check(s.known > 0, `${view}: machines still known (${s.known})`);
      await shot(p, `stream-silent-${view}-polling`);
      // the stream is asked for again after the back-off (60 to 75 s), and left again when it is silent again
      const again = await p.waitForFunction((n) => window.__adf.scene.machines.stats.streams > n, s.streams, { timeout: 90000, polling: 500 }).then(() => true, () => false);
      const gap = (Date.now() - polledFrom) / 1000;
      console.log(view, `stream asked again ${gap.toFixed(0)} s after it was left`, opened.length);
      check(again && gap >= 55 && opened.length === 2, `${view}: the stream is asked again on the back-off (${gap.toFixed(0)} s, ${opened.length} asked)`);
      const leftAgain = await waitState(p, 'polling', 60000);
      s = await stats(p);
      console.log(view, 'second silence', JSON.stringify(s));
      check(leftAgain && s.silent === 2, `${view}: left again when silent again (silent ${s.silent})`);
      const errs = p.errs.filter((e) => !/WebSocket closed without opened/.test(e));
      check(!errs.length, `${view}: no page errors ${errs.slice(0, 3).join(' | ')}`);
      await p.context().close();
    }
  }
} finally {
  await b.close();
  for (const res of held) res.destroy();
  stall.close();
}
