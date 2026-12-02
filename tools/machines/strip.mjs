#!/usr/bin/env node
// Frame strips of the founder machines at work, phone portrait, from a running server.
//
//   node tools/machines/strip.mjs <jobs.json | '[{...}]'> [--port 4410] [--out /tmp/adf-r2/machines]
//
// A job: { name, site, at? (local solar hour), view? | orbit? {tx,tz,yaw,pitch,dist}, follow? (machine key),
//          frames, every_s, when? [activities], dist?, pitch?, yaw?, wide? }
// `follow` keeps the named machine in the middle of the frame. With `when`, a frame is taken each
// time the followed machine's activity becomes the next one in the list (waiting up to every_s for
// each); otherwise a frame every every_s seconds. Time is the server's: headless drawing is slow,
// and a machine is drawn where its plan puts it at the moment the frame is made.
// Writes <name>.png: the frames side by side, each marked with the server time and the activity.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const jobs = JSON.parse(args[0].trim().startsWith('[') ? args[0] : fs.readFileSync(args[0], 'utf8'));
const port = opt('port', '4410'), out = opt('out', '/tmp/adf-r2/machines');
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
for (const job of jobs) {
  const W = job.wide ? 844 : 390, H = job.wide ? 390 : 844;
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
  await page.goto(`http://localhost:${port}/#/mars/${job.site}${job.at === undefined ? '' : '?at=' + job.at}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__adf?.ready === true && window.__adf.scene?.machines?.ready, null, { timeout: 300000 });
  const aim = (j) => page.evaluate((j) => {
    const s = window.__adf.scene, o = s.orbit;
    if (j.view && !o._set) { s.show(j.view); o._set = true; }
    if (j.orbit) Object.assign(o, j.orbit, { goal: null, place: null });
    const m = j.follow && s.machines.list.find((x) => x.key === j.follow);
    if (m) Object.assign(o, { tx: m.x, tz: m.z, goal: null, place: null, ...(j.dist && { dist: j.dist }), ...(j.pitch && { pitch: j.pitch }), ...(j.yaw !== undefined && { yaw: j.yaw }), fov: null });
    return { state: s.machines.stats.state, known: s.machines.stats.known, near: s.machines.stats.near, activity: m?.activity ?? '', time: s.machines.time(), pos: m ? [m.x, m.z] : null };
  }, j);
  await aim(job);
  await page.waitForFunction(() => window.__adf.scene.machines.stats.state !== 'reading' && window.__adf.scene.machines.stats.state !== 'off', null, { timeout: 60000 }).catch(() => {});
  const shots = [];
  const take = async (label) => {
    // Aim, let the ground and the level of detail settle on the new aim, aim again and take the frame.
    await aim(job); await page.waitForTimeout(job.settle_ms ?? 2500);
    const info = await aim(job); await page.waitForTimeout(400);
    const png = await page.screenshot();
    const clock = info.time ? new Date(info.time).toISOString().slice(11, 19) : 'parked';
    shots.push({ png, text: `${clock}  ${label ?? info.activity}`.trim() });
    console.log(' ', job.name, shots.length, clock, label ?? info.activity, JSON.stringify(info.pos?.map((v) => Math.round(v))), info.state, 'known', info.known, 'near', info.near);
  };
  if (job.when) {
    for (const want of job.when) {
      const until = Date.now() + (job.every_s ?? 240) * 1000;
      let found = false;
      while (Date.now() < until) { const info = await aim(job); if (info.activity === want) { found = true; break; } await page.waitForTimeout(700); }
      await take(found ? want : undefined);
    }
  } else for (let i = 0; i < (job.frames ?? 4); i++) { if (i) await page.waitForTimeout((job.every_s ?? 5) * 1000); await take(); }
  const w = Math.round(W * 1.5), h = Math.round(H * 1.5), gap = 6;
  const label = (text) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="34"><rect width="${w}" height="34" fill="#14110f"/><text x="10" y="23" font-family="monospace" font-size="17" fill="#f4efe6">${text.toUpperCase()}</text></svg>`);
  const sheet = sharp({ create: { width: shots.length * (w + gap) - gap, height: h + 34, channels: 3, background: '#14110f' } })
    .composite(shots.flatMap((s, i) => [{ input: s.png, left: i * (w + gap), top: 34 }, { input: label(s.text), left: i * (w + gap), top: 0 }]));
  const file = path.join(out, job.name + '.png');
  await sheet.png().toFile(file);
  console.log(file, errors.length ? 'page errors: ' + errors.join(' | ') : '');
  await page.close();
}
await browser.close();
