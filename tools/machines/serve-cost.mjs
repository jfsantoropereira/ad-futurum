#!/usr/bin/env node
// What the founder fleet costs a running server, with and without viewers.
//
//   node tools/machines/serve-cost.mjs --pid <server pid> [--port 4410] [--viewers 100] [--minutes 3] [--key <ADF_ADMIN_KEY>] [--data <DATA_DIR>]
//
// The server must trust X-Forwarded-For from loopback (ADF_TRUST_PROXY=loopback) so that each
// viewer here has an address of its own, as viewers on the internet do: one address group may
// hold eight streams a site. Each viewer does what the Mars scene does: reads the page of
// machines round the base it looks at (gzip), follows its stream, and reads the ground of a
// 128 m region once. Half look at each site; at a site, half at the town and half at the landing zone.
// Prints the process's CPU before and with the viewers, the scheduler's longest turn and step,
// the bytes a viewer received a minute, and how fast the database grew.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';

const opt = (name, d) => { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : d; };
const pid = Number(opt('pid')), port = Number(opt('port', 4410)), viewers = Number(opt('viewers', 100)), minutes = Number(opt('minutes', 3)), key = opt('key'), data = opt('data');
const ticks = 100;
const cpuMs = () => { const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(f[11]) + Number(f[12])) * 1000 / ticks; };
const dbBytes = () => (data ? ['adf.db', 'adf.db-wal'].reduce((n, f) => n + (fs.existsSync(path.join(data, f)) ? fs.statSync(path.join(data, f)).size : 0), 0) : 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const request = (pathname, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => { const raw = Buffer.concat(chunks); resolve({ status: res.statusCode, wire: raw.length, body: res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw }); });
  }).on('error', reject);
});
const status = async () => (key ? JSON.parse((await request('/api/admin/world/status', { Authorization: 'Bearer ' + key })).body) : null);
const layouts = Object.fromEntries(['jezero', 'korolev'].map((s) => [s, JSON.parse(fs.readFileSync(new URL(`../../content/season0/site-${s}.json`, import.meta.url)))]));

console.log(`server ${pid} on ${port}: a minute with no viewers`);
let c0 = cpuMs(), t0 = Date.now();
await sleep(60000);
const idle = (cpuMs() - c0) / (Date.now() - t0);
const before = await status(), db0 = dbBytes(), tStart = Date.now();

const stats = { snapshot: 0, ground: 0, stream: 0, events: 0, refused: 0 }, open = [];
for (let i = 0; i < viewers; i++) {
  const site = i % 2 ? 'korolev' : 'jezero', L = layouts[site], at = i % 4 < 2 ? L.views.base.target : L.landing.ships[0].pos;
  const headers = { 'X-Forwarded-For': `10.${(i >> 8) & 255}.${i & 255}.7`, 'Accept-Encoding': 'gzip' };
  // (The server opens fifty streams a second for everyone together: viewers arrive ten a second here.)
  await sleep(100);
  const page = await request(`/api/sites/${site}/snapshot?x=${at[0]}&z=${at[1]}&radius_m=1024&kind=machine`, headers);
  if (page.status !== 200) { stats.refused++; continue; }
  stats.snapshot += page.wire;
  const head = JSON.parse(page.body);
  if (i % 3 === 0) {
    // One viewer in three is close enough to read the ground where the quarry crews are.
    const q = L.quarry.work?.at ?? L.quarry.pit.polygon[0];
    let after = '';
    for (let p = 0; p < 12; p++) { const r = await request(`/api/sites/${site}/tiles?x=${q[0]}&z=${q[1]}&radius_m=128${after ? '&after=' + after : ''}`, headers); stats.ground += r.wire; const b = JSON.parse(r.body); if (!b.more) break; after = b.after; }
  }
  open.push(http.get({ host: '127.0.0.1', port, path: `/api/sites/${site}/events?since=${head.seq}&epoch=${head.epoch}&x=${head.center[0]}&z=${head.center[1]}&radius_m=1024`, headers: { 'X-Forwarded-For': headers['X-Forwarded-For'] } }, (res) => {
    if (res.statusCode !== 200) { stats.refused++; res.resume(); return; }
    res.on('data', (c) => { stats.stream += c.length; stats.events += (c.toString().match(/event: change/g) ?? []).length; });
  }).on('error', () => {}));
}
console.log(`${open.length} viewers following for ${minutes} min`);
c0 = cpuMs(); t0 = Date.now();
await sleep(minutes * 60000);
const busy = (cpuMs() - c0) / (Date.now() - t0), span = (Date.now() - t0) / 60000;
const after = await status(), db1 = dbBytes(), days = (Date.now() - tStart) / 86400000;
for (const req of open) req.destroy();
const n = Math.max(1, open.length);
console.log(JSON.stringify({
  machines: after && Object.fromEntries(Object.entries(after.sites).map(([s, v]) => [s, v.machines])),
  cpu_share_of_a_core: { no_viewers: +(100 * idle).toFixed(2) + '%', with_viewers: +(100 * busy).toFixed(2) + '%' },
  scheduler: after && { turns: after.turn.turns - (before?.turn.turns ?? 0), longest_turn_ms: +after.turn.longest_ms.toFixed(1), longest_step_ms: +after.turn.longest_step_ms.toFixed(1) },
  per_viewer: { snapshot_bytes_gzip: Math.round(stats.snapshot / n), stream_bytes_per_min: Math.round(stats.stream / n / span), events_per_min: +(stats.events / n / span).toFixed(1), ground_bytes_once_for_those_who_look_close: Math.round(stats.ground / Math.max(1, Math.ceil(n / 3))) },
  refused: stats.refused,
  database: data ? { grew_bytes: db1 - db0, per_day_MB: +((db1 - db0) / days / 1e6).toFixed(1), size_MB: +(db1 / 1e6).toFixed(1) } : null,
}, null, 1));
