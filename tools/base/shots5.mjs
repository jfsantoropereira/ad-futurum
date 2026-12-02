#!/usr/bin/env node
// The pictures of the two bases (round 2, base 5), as frames for tools/base/frames.mjs:
// every one aimed from the layout or from the scene's own views, so the set can be taken
// again after the generators have been run.
//   node tools/base/shots5.mjs [--only jezero] [--set open,air,...] > frames.json
//   node tools/base/frames.mjs frames.json > jobs.json
//   node tools/light/shots.mjs jobs.json --port 4410 --out /tmp/adf-r2/base5
import { site } from './frames.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : null; };
const only = opt('only'), sets = opt('set')?.split(',');
// Local solar hours: day, low sun in the morning and the evening, night. (Korolev, 73 N in northern
// summer: the sun is up some 18 hours and low for long.)
const HOURS = { jezero: { day: 13.5, am: 7.4, pm: 17.3, night: 22 }, korolev: { day: 13.5, am: 4.6, pm: 19.6, night: 0.5 } };
const frames = [];
for (const id of ['jezero', 'korolev']) {
  if (only && only !== id) continue;
  const L = site(id), H = HOURS[id];
  const add = (set, name, f) => { if (!sets || sets.includes(set)) frames.push({ out: `${id}-${name}.png`, site: id, ...f }); };
  // the opening view: phone portrait at four hours, phone landscape and desktop by day
  for (const [n, h] of [['day', H.day], ['lowsun-am', H.am], ['lowsun-pm', H.pm], ['night', H.night]]) add('open', `open-${n}-phone`, { ltst: h, view: 'base' });
  add('open', 'open-day-landscape', { ltst: H.day, view: 'base', w: 844, h: 390 });
  add('open', 'open-day-desktop', { ltst: H.day, view: 'base', mobile: false });
  // from the air: the long way of the town up the screen
  add('air', 'air', { ltst: H.day, along: 0.5, pitch: 58, dist: 460 });
  // the avenue at eye height, both ways, day and night (a long lens from the plaza end and from the far end)
  for (const [n, h] of [['day', H.day], ['night', H.night]]) {
    add('avenue', `avenue-out-${n}`, { ltst: h, along: 0.62, pitch: 3, dist: 190, fov: 34 });
    add('avenue', `avenue-back-${n}`, { ltst: h, along: 0.4, turn: 180, pitch: 3, dist: 190, fov: 34 });
  }
  // the landing zone, a ship unloading
  // (Korolev by morning light: the ship's door side faces north-east there, and by noon the sun is behind it)
  for (const [n, h] of [['day', id === 'korolev' ? 8.5 : H.day], ['night', H.night]]) add('landing', `landing-${n}`, { ltst: h, view: 'landing' });
  add('places', 'reactors', { ltst: id === 'korolev' ? 10.5 : H.pm, view: 'reactors' });
  add('places', 'solar', { ltst: H.day, view: 'solar' });
  add('places', 'quarry', { ltst: id === 'korolev' ? 15 : H.pm, view: 'quarry' });
  // the cargo yard and the depot with the fleet: from the avenue side of each, looking across it
  const c = L.core, [tx, tz] = c.view.toward, px = -tz, pz = tx, yawOf = (dx, dz) => (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360;
  const pos = (key) => L.placements.find((x) => x.key === key).pos;
  const side = (key) => Math.sign((pos(key)[0] - c.plaza[0]) * px + (pos(key)[1] - c.plaza[1]) * pz) || 1;
  // (a camera standing toward the avenue from the thing, and a little up or down the avenue from it)
  const across = (key, along) => yawOf(-side(key) * px + along * tx, -side(key) * pz + along * tz);
  add('places', 'yard', { ltst: H.day, key: 'decks-9', yaw: across('decks-9', -0.7), pitch: 11, dist: 90, fov: 46 });
  add('places', 'depot', { ltst: H.day, key: 'depot-1', yaw: across('depot-1', -0.55), pitch: 8, dist: 80, fov: 46 });
}
console.log(JSON.stringify(frames, null, 1));
