#!/usr/bin/env node
// The pictures the pre-deploy review asked to see again, as jobs for
// tools/light/shots.mjs. Every one is aimed from the site file, so the set can
// be taken again after the bases are laid out again.
//   node tools/mars/fix-shots.mjs [--tag before] [--set avenue,open,solar,tanks,places] [--only jezero] > jobs.json
//   node tools/light/shots.mjs jobs.json --port 4410 --out /tmp/adf-r2/fix2b/shots
import { site, job } from '../base/frames.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : null; };
const only = opt('only'), sets = opt('set')?.split(','), tag = opt('tag') ? '-' + opt('tag') : '';
const HOURS = { jezero: { day: 13.5, pm: 17.3, night: 22 }, korolev: { day: 13.5, pm: 19.6, night: 0.5 } };
const bearing = (dx, dz) => (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360;
const middle = (pts) => [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];
const frames = [];
for (const id of ['jezero', 'korolev']) {
  if (only && only !== id) continue;
  const L = site(id), H = HOURS[id], c = L.core, town = [c.plaza[0] + c.view.toward[0] * 0.5 * c.avenue_m, c.plaza[1] + c.view.toward[1] * 0.5 * c.avenue_m];
  const add = (set, name, f) => { if (!sets || sets.includes(set)) frames.push({ out: `${id}-${name}${tag}.png`, site: id, ...f }); };
  // The avenue at eye height, both ways, day and night: a person's height, the lens of the screen.
  for (const [n, h] of [['day', H.day], ['night', H.night]]) {
    add('avenue', `avenue-out-${n}`, { ltst: h, along: 0.62, pitch: 3, dist: 190, fov: 34 });
    add('avenue', `avenue-back-${n}`, { ltst: h, along: 0.4, turn: 180, pitch: 3, dist: 190, fov: 34 });
    add('avenue', `avenue-walk-${n}`, { ltst: h, along: 0.3, pitch: 2, dist: 26 });
  }
  add('avenue', 'avenue-air', { ltst: H.day, along: 0.5, pitch: 58, dist: 460 });
  // The opening view on three screens, and at night on the phone.
  add('open', 'open-phone', { ltst: H.day, view: 'base' });
  add('open', 'open-landscape', { ltst: H.day, view: 'base', w: 844, h: 390 });
  add('open', 'open-desktop', { ltst: H.day, view: 'base', mobile: false });
  add('open', 'open-night-phone', { ltst: H.night, view: 'base' });
  // The solar field from near, middle and far: toward its middle from the town's side.
  const solar = L.areas.find((a) => a.id === 'solar');
  if (solar) {
    const mid = middle(solar.polygon), yaw = bearing(town[0] - mid[0], town[1] - mid[1]) + 25;
    for (const [n, dist, pitch] of [['near', 70, 9], ['mid', 420, 12], ['far', 1500, 16]]) add('solar', `solar-${n}`, { ltst: H.day, at: mid, yaw, pitch, dist });
  }
  // A tank row the same way: looked at across the avenue.
  const tanks = L.placements.filter((p) => /^tank-/.test(p.file));
  if (tanks.length) {
    const mid = middle(tanks.map((p) => p.pos)), yaw = bearing(c.plaza[0] - mid[0], c.plaza[1] - mid[1]) + 40;
    for (const [n, dist, pitch] of [['near', 45, 8], ['mid', 260, 11], ['far', 900, 14]]) add('tanks', `tanks-${n}`, { ltst: H.day, at: mid, yaw, pitch, dist });
  }
  // The industry line (kiln and columns) and the depot, from the middle distance.
  const kiln = L.placements.find((p) => p.file === 'regolith-kiln.json'), depot = L.placements.find((p) => p.file === 'depot.json');
  if (kiln) add('tanks', 'kiln-mid', { ltst: H.day, at: kiln.pos, yaw: bearing(c.plaza[0] - kiln.pos[0], c.plaza[1] - kiln.pos[1]) + 30, pitch: 10, dist: 300 });
  if (depot) add('tanks', 'depot-mid', { ltst: H.day, at: depot.pos, yaw: bearing(c.plaza[0] - depot.pos[0], c.plaza[1] - depot.pos[1]) - 30, pitch: 10, dist: 320 });
  // The places with views of their own.
  for (const v of ['landing', 'pavers', 'quarry', 'reactors', 'solar']) add('places', `place-${v}`, { ltst: H.day, view: v });
  for (const v of ['landing', 'pavers', 'quarry', 'reactors']) add('places', `place-${v}-night`, { ltst: H.night, view: v });
}
console.log(JSON.stringify(frames.map(job), null, 1));
