#!/usr/bin/env node
// Counts the lighting rig's extra scene passes (sun shadow map, contact map)
// per drawn frame, in a phone-sized page, for a few standard situations.
//
//   node tools/light/passes.mjs [--port 4410] [--frames 240] [--site jezero] [--look ac] [--only still,orbit,...]
//
// Situations: still (camera at rest), orbit (0.2 deg of yaw a frame: 6 deg/s at
// 30 fps), pan (0.15 m a frame), sun (the clock run 60 times fast: two seconds
// of Mars time a frame, so the hill shadows re-bake every 30 frames or so),
// parked (a rover standing), drive (the same rover with the throttle held),
// dig (the starter digger cutting a trench). Counts are per frame, so software
// GL being slow does not change them; "per second" is the count scaled to
// 30 fps. Also reports the hill-shadow bake: frames it ran in, time, full
// sweeps and local patches.
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const port = opt('port', '4410'), frames = Number(opt('frames', 240)), site = opt('site', 'jezero');
const look = opt('look', ''), only = opt('only', '').split(',').filter(Boolean);
const q = (extra = '') => { const s = [look && `look=${look}`, 'at=16.667', extra].filter(Boolean).join('&'); return s ? '?' + s : ''; };
const design = opt('design', 'starter-buggy');

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => console.log('  pageerror:', e.message.slice(0, 400)));
const ready = () => page.waitForFunction(() => window.__adf?.ready === true, null, { timeout: 300000 });

async function open(hash) {
  const url = `http://localhost:${port}/${hash}`;
  if (page.url() === 'about:blank') await page.goto(url, { waitUntil: 'load', timeout: 300000 });
  else await page.evaluate((h) => { window.__adf.ready = false; location.hash = h; }, hash);
  await ready();
  // Settle: terrain built, hill shadows baked.
  await page.evaluate(async () => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const sc = window.__adf.scene;
    for (let i = 0; i < 300; i++) {
      await frame();
      if (sc?.light?.look) sc.light.heightShadow.flush();
      if (!((sc?.terrain?.stats?.pending || 0) > 0 || sc?.light?.busy === true) && i >= 20) break;
    }
  });
}

function count(n, mode) {
  return page.evaluate(async ([n, mode]) => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const sc = window.__adf.scene, rig = sc.light, r = window.__adf.renderer;
    const c = { frames: 0, shadow: 0, contact: 0, both: 0, bakeMs: 0, bakeMax: 0, bakeFrames: 0, sweeps: 0, patches: 0 };
    const before = { ...(rig.heightShadow.stats || {}) };
    if (mode === 'sun') sc.state.timeOverride = sc.state.timeOverride ?? Date.now();
    const orig = r.setRenderTarget.bind(r);
    let inFrame = 0;
    r.setRenderTarget = (t, ...a) => {
      if (t === rig.targets.shadow) { c.shadow++; inFrame |= 1; } else if (t === rig.targets.contact) { c.contact++; inFrame |= 2; }
      return orig(t, ...a);
    };
    const hf = rig.heightShadow, upd = hf.update;
    let ms = 0;
    hf.update = function (...a) { const t0 = performance.now(); const out = upd.apply(this, a); ms += performance.now() - t0; return out; };
    for (let i = 0; i < n; i++) {
      if (mode === 'orbit') sc.orbit.yaw = (sc.orbit.yaw + 0.2) % 360;
      if (mode === 'pan') sc.orbit.tx += 0.15;
      if (mode === 'sun') sc.state.timeOverride += 2000;
      inFrame = 0; ms = 0;
      await frame();
      c.frames++;
      if (inFrame === 3) c.both++;
      if (ms > 0.2) { c.bakeFrames++; c.bakeMs += ms; c.bakeMax = Math.max(c.bakeMax, ms); }
    }
    r.setRenderTarget = orig; hf.update = upd;
    const after = rig.heightShadow.stats || {};
    c.sweeps = (after.sweeps || 0) - (before.sweeps || 0); c.patches = (after.patches || 0) - (before.patches || 0);
    return c;
  }, [n, mode]);
}

const rows = [];
function report(name, c) {
  const per = (v) => (v / c.frames * 30).toFixed(2);
  rows.push({ name, ...c });
  console.log(`${name.padEnd(8)} frames ${c.frames}  shadow ${c.shadow} (${per(c.shadow)}/s)  contact ${c.contact} (${per(c.contact)}/s)  extra passes/s at 30 fps ${per(c.shadow + c.contact)}  frames with both ${c.both}  bake: ${c.bakeFrames} frames, ${c.bakeMs.toFixed(0)} ms, worst ${c.bakeMax.toFixed(1)} ms, ${c.sweeps} sweeps, ${c.patches} patches`);
}
const want = (name) => !only.length || only.includes(name);

try {
  if (want('still') || want('orbit') || want('pan') || want('sun')) {
    await open(`#/mars/${site}${q()}`);
    if (want('still')) report('still', await count(frames, 'still'));
    if (want('orbit')) report('orbit', await count(frames, 'orbit'));
    if (want('pan')) report('pan', await count(frames, 'pan'));
    if (want('sun')) report('sun', await count(frames, 'sun'));
  }
  if (want('dig')) {
    await open(`#/mars/${site}${q('file=/content/season0/starter-digger.json')}`);
    await page.waitForTimeout(1500);
    await page.keyboard.press('Space');
    await page.keyboard.down('KeyW');
    report('dig', await count(frames, 'still'));
    await page.keyboard.up('KeyW');
    console.log('  digger', JSON.stringify(await page.evaluate(() => { const s = window.__adf.scene.rover?.state; return s && { x: +s.x.toFixed(1), z: +s.z.toFixed(1), load_kg: Math.round(s.hopper_kg) }; })));
  }
  if (want('parked') || want('drive')) {
    await open(`#/mars/${site}${q(`file=/content/season0/${design}.json`)}`);
    await page.waitForTimeout(1500);
    if (want('parked')) report('parked', await count(frames, 'still'));
    if (want('drive')) {
      await page.keyboard.down('KeyW');
      report('drive', await count(frames, 'still'));
      await page.keyboard.up('KeyW');
      console.log('  rover', JSON.stringify(await page.evaluate(() => { const s = window.__adf.scene.rover?.state; return s && { x: +s.x.toFixed(1), z: +s.z.toFixed(1), kmh: +(s.speed_mps * 3.6).toFixed(1) }; })));
    }
  }
} finally {
  await browser.close();
}
