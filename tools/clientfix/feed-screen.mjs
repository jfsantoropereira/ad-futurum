// Fix 5: with the machine stream refused, do the positions read by polling
// reach the screen? The stream route answers 429 (as for an address that
// already holds its streams), so the client can only poll. At Jezero, at
// 390x844 with touch, it finds a place where machines are at work, reads
// where two drawn machines are on the screen (from the matrices the meshes
// are drawn with, projected by the scene's camera), waits 20 s with the
// camera still, reads again and asserts they moved on the screen.
//   node tools/clientfix/feed-screen.mjs [base] [--view phone|desktop] [--site jezero]
import { BASE, browser, page, shot, check } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const views = opt('view', 'phone,desktop').split(','), site = opt('site', 'jezero');
const WAIT = 20000;

/** Drawn machines on screen now: id, screen px, world x/z, and the camera's matrix. */
const sample = (p) => p.evaluate(() => {
  const sc = window.__adf.scene, ms = sc.machines, cam = sc.camera;
  const w = innerWidth, h = innerHeight, out = [];
  cam.updateMatrixWorld();
  for (const m of ms.list) {
    if (!m.set || !m.shown || !m.known || !(m.near || m.drawn)) continue;
    const e = m.matrix.elements;
    const v = cam.position.clone().set(e[12], e[13] + 0.5, e[14]).project(cam);
    if (v.z > 1 || Math.abs(v.x) > 0.95 || Math.abs(v.y) > 0.9) continue;
    out.push({ id: m.id, name: m.name, sx: Math.round((v.x + 1) / 2 * w * 10) / 10, sy: Math.round((1 - v.y) / 2 * h * 10) / 10, x: +e[12].toFixed(2), z: +e[14].toFixed(2), moving: !!m.moving, activity: m.activity, near: !!m.near });
  }
  return { state: ms.stats.state, known: ms.stats.known, cam: cam.matrixWorld.elements.map((x) => +x.toFixed(4)), machines: out };
});

const b = await browser();
try {
  for (const view of views) {
    const p = await page(b, view);
    const asked = { stream: 0, refused: 0, snapshot: 0 };
    await p.route(/\/api\/sites\/[^/]+\/events\?/, (route) => {
      asked.stream++; asked.refused++;
      return route.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': '60' }, body: '{"error":"too_many_streams"}' });
    });
    p.on('response', (r) => { if (/\/snapshot\?.*kind=machine/.test(r.url()) && r.status() < 400) asked.snapshot++; });
    await p.goto(`${BASE}/#/mars/${site}?at=13.5`, { waitUntil: 'load', timeout: 120000 });
    await p.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });
    await p.waitForFunction(() => window.__adf.scene?.machines?.stats.state === 'polling', null, { timeout: 120000 }).catch(() => {});
    // step through the places until two drawn machines on screen are at work
    let first = null, where = 'arrival';
    for (let i = 0; i < 9; i++) {
      await p.waitForTimeout(4000);
      const s = await sample(p);
      const working = s.machines.filter((m) => m.moving || m.activity !== 'idle');
      console.log(view, where, s.state, 'known', s.known, 'on screen', s.machines.length, 'at work', working.length);
      if (working.length >= 2) { first = s; break; }
      const word = await p.evaluate(() => document.querySelector('.hud .br .btn')?.textContent);
      if (!word) break;
      await p.locator('.hud .br .btn').first()[view === 'phone' ? 'tap' : 'click']();
      where = await p.evaluate(async () => {
        const sc = window.__adf.scene, frame = () => new Promise((r) => requestAnimationFrame(r));
        for (let k = 0; k < 20 && !sc.orbit.goal; k++) await frame();
        let n = 0;
        while (sc.orbit.goal && n < 3000) { await frame(); n++; }
        return sc.orbit.place;
      });
    }
    check(!!first, `${view}: found two drawn machines at work on screen (${where})`);
    if (!first) { await p.context().close(); continue; }
    first = await sample(p);
    await shot(p, `feed-${view}-${site}-t0`);
    const t0 = Date.now();
    await p.waitForTimeout(WAIT);
    const second = await sample(p);
    await shot(p, `feed-${view}-${site}-t20`);
    const camStill = first.cam.every((x, i) => Math.abs(x - second.cam[i]) < 1e-3);
    const pairs = first.machines.map((a) => [a, second.machines.find((m) => m.id === a.id)]).filter(([, b2]) => b2);
    const moved = pairs.map(([a, b2]) => ({ id: a.id, name: a.name, px: Math.round(Math.hypot(b2.sx - a.sx, b2.sy - a.sy) * 10) / 10, m: Math.round(Math.hypot(b2.x - a.x, b2.z - a.z) * 100) / 100, from: [a.sx, a.sy], to: [b2.sx, b2.sy] }))
      .sort((x, y) => y.px - x.px);
    console.log(view, 'after', Math.round((Date.now() - t0) / 1000), 's; state', second.state, '; stream asked', asked.stream, 'refused', asked.refused, '; snapshots', asked.snapshot);
    for (const m of moved.slice(0, 6)) console.log('  ', JSON.stringify(m));
    check(asked.stream > 0 && asked.refused === asked.stream, `${view}: the stream was asked for and refused (${asked.refused})`);
    check(second.state === 'polling', `${view}: the feed is polling (${second.state})`);
    check(asked.snapshot >= 3, `${view}: snapshots were read (${asked.snapshot})`);
    check(camStill, `${view}: the camera did not move between the two readings`);
    check(moved.filter((m) => m.px >= 3).length >= 2, `${view}: two machines moved on screen in ${WAIT / 1000} s (${moved.slice(0, 2).map((m) => m.px + ' px').join(', ')})`);
    if (p.errs.length) console.log(view, 'errors', p.errs.slice(0, 5));
    await p.context().close();
  }
} finally { await b.close(); }
