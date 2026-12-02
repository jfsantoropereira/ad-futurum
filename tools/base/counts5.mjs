#!/usr/bin/env node
// The views whose cost is reported for the two bases, as jobs for tools/base/info.mjs.
//   node tools/base/counts5.mjs > jobs.json && node tools/base/info.mjs jobs.json --port 4410
import { job, site } from './frames.mjs';

const out = [];
for (const id of ['jezero', 'korolev']) {
  const L = site(id), zone = L.areas.find((a) => a.id === 'landing-zone').polygon, solar = L.areas.find((a) => a.id === 'solar').polygon;
  const mid = (p) => [p.reduce((a, q) => a + q[0], 0) / p.length, p.reduce((a, q) => a + q[1], 0) / p.length];
  const all = mid([L.core.plaza, mid(zone)]);
  const add = (name, f) => { const j = job({ out: '', site: id, ...f }); out.push({ name: `${id} ${name}`, hash: j.hash + '?at=14', mobile: true, ...(j.orbit ? { orbit: j.orbit } : {}), ...(j.eval ? { eval: j.eval } : {}) }); };
  add('default', { view: 'base' });
  add('avenue, eye height', { along: 0.62, pitch: 3, dist: 190, fov: 34 });
  add('avenue, eye height, wide lens', { along: 0.3, pitch: 3, dist: 60 });
  add('landing zone', { view: 'landing' });
  add('landing zone from the air', { at: mid(zone), yaw: 200, pitch: 38, dist: 1100 });
  add('whole base', { at: all, yaw: 180, pitch: 62, dist: 5200 });
  add('town from the air', { along: 0.5, pitch: 58, dist: 460 });
  add('reactors', { view: 'reactors' });
  add('solar field', { view: 'solar' });
  add('inside the solar field', { at: mid(solar), yaw: 200, pitch: 6, dist: 60 });
  add('quarry', { view: 'quarry' });
  add('depot and fleet', { key: 'depot-1', yaw: 200, pitch: 9, dist: 85 });
}
console.log(JSON.stringify(out, null, 1));
