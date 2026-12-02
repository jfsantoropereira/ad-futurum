#!/usr/bin/env node
// Camera frames in the town's own frame, as a job list for tools/light/shots.mjs.
// The bases move when their generators run again; a frame given along and across
// the avenue follows them.
//   node tools/base/frames.mjs '<frames json>' > jobs.json
// A frame: { out, site, ltst?, mobile? (default true), w?, h?, query?,
//   view: 'base' | 'landing' | ...          one of the scene's own views (as that screen frames it), or
//   along, side, turn, pitch, dist, fov?     in the town's frame: target `along` (share of the avenue from the
//                                            plaza) and `side` (m to the right, looking down the avenue), the
//                                            camera behind the plaza turned by `turn` degrees, or
//   at: [x, z], yaw, pitch, dist             plain site coordinates, or
//   key: 'depot-1', yaw|from, pitch, dist    looking at a placement (from: bearing given as another key) }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sites = {};
export const site = (id) => (sites[id] ??= JSON.parse(fs.readFileSync(path.resolve(here, `../../content/season0/site-${id}.json`), 'utf8')));
const bearing = (dx, dz) => (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360;
const r1 = (v) => Math.round(v * 10) / 10;

export function job(f) {
  const L = site(f.site), c = L.core, [tx, tz] = c.view.toward, px = -tz, pz = tx;
  const q = f.query ? (f.query.startsWith('?') ? f.query : '?' + f.query) : '';
  const base = { out: f.out, hash: `#/mars/${f.site}${q}`, mobile: f.mobile !== false, ...(f.ltst != null ? { ltst: f.ltst } : {}), ...(f.w ? { w: f.w, h: f.h } : {}), ...(f.dpr ? { dpr: f.dpr } : {}), ...(f.wait ? { wait: f.wait } : {}) };
  if (f.view) return { ...base, eval: `window.__adf.scene.show(${JSON.stringify(f.view)})` };
  const pos = (k) => { const p = [...L.placements, ...L.machines].find((x) => x.key === k); if (!p) throw new Error(`${f.site}: no ${k}`); return p.pos; };
  let target, yaw;
  if (f.key) { target = pos(f.key); if (f.shift) target = [target[0] + f.shift[0], target[1] + f.shift[1]]; yaw = f.from ? bearing(pos(f.from)[0] - target[0], pos(f.from)[1] - target[1]) + (f.turn || 0) : f.yaw; }
  else if (f.at) { target = f.at; yaw = f.yaw; }
  else { target = [c.plaza[0] + tx * f.along * c.avenue_m + px * (f.side || 0), c.plaza[1] + tz * f.along * c.avenue_m + pz * (f.side || 0)]; yaw = bearing(-tx, -tz) + (f.turn || 0); }
  return { ...base, orbit: { tx: r1(target[0]), tz: r1(target[1]), yaw: r1((yaw + 720) % 360), pitch: f.pitch, dist: f.dist, fov: f.fov || null, up: f.up || 0 } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const src = process.argv[2];
  const frames = JSON.parse(src.trim().startsWith('[') ? src : fs.readFileSync(src, 'utf8'));
  console.log(JSON.stringify(frames.map(job), null, 1));
}
