#!/usr/bin/env node
// The pictures of the worked ground, aimed from the layout: writes the job list
// tools/light/shots.mjs takes. The bases move when their site files are
// rewritten; these views follow, because every target is read from
// client/public/mars/{site}-layout.json and the shared height model.
//
//   node tools/mars/worked-shots.mjs > /tmp/jobs.json
//   node tools/light/shots.mjs /tmp/jobs.json --port 4412 --out /tmp/adf-r2/worked
//
// All phone portrait, with the base scene's own ground paint hidden
// (?overlay=0), so what is seen is the terrain's ground.
import { loadTerrainModel } from '../../shared/terrain/node.js';

const jobs = [];
const R2D = 180 / Math.PI;
/** The orbit camera's yaw for a camera standing off the target toward (dx, dz). */
const yawToward = (dx, dz) => ((Math.atan2(dx, -dz) * R2D) + 360) % 360;
const mid = (pts) => [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];
const r1 = (v) => Math.round(v * 10) / 10, q4 = (v) => Math.round(v * 4) / 4;
const HOURS = { jezero: { day: 13.5, lowsun: 17.4, night: 22 }, korolev: { day: 13.5, lowsun: 19.5, night: 0.5 } };

for (const site of ['jezero', 'korolev']) {
  const m = await loadTerrainModel(site), nat = await loadTerrainModel(site, { layout: false }), W = m.layout.works, hours = HOURS[site];
  const shot = (out, ltst, tx, tz, yaw, pitch, dist, more = {}) => jobs.push({ out, hash: `#/mars/${site}?overlay=0`, mobile: true, ltst, orbit: { tx: r1(tx), tz: r1(tz), yaw: r1(yaw), pitch, dist: Math.round(dist) }, ...more });
  const first = (f) => W.find(f);
  // ---- the base from the air and along its avenue, at three hours
  const ave = first((w) => w.t === 'road' && w.kind === 'avenue') || first((w) => w.t === 'road');
  const a = ave.pts[0], b = ave.pts[ave.pts.length - 1], len = Math.hypot(b[0] - a[0], b[1] - a[1]), ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len;
  // The core: everything graded within a kilometre of the avenue's middle.
  const core = W.filter((w) => w.poly && (w.kind === 'floor' || w.kind === 'plaza') && Math.hypot(mid(w.poly)[0] - (a[0] + b[0]) / 2, mid(w.poly)[1] - (a[1] + b[1]) / 2) < 1000);
  const cm = mid(core.flatMap((w) => w.poly)), span = Math.max(...core.flatMap((w) => w.poly).map((p) => Math.hypot(p[0] - cm[0], p[1] - cm[1])));
  for (const [name, h] of Object.entries(hours)) {
    // The long way of the base up the screen: looking along the avenue from beyond its start.
    shot(`${site}-air-${name}.png`, h, cm[0], cm[1], yawToward(-ux, -uz), 44, span * 1.25);
    shot(`${site}-avenue-${name}.png`, h, a[0] + ux * len * 0.42 - uz * ave.w * 0.24, a[1] + uz * len * 0.42 + ux * ave.w * 0.24, yawToward(-ux, -uz), 2, 42);
  }
  if (site === 'korolev') {
    // The ice cliff where the first base stood (the site's origin), now standing where the ice ends.
    let best = [0, -1], far = -Infinity;
    for (let k = 0; k < 72; k++) { const an = k * Math.PI / 36, d = m.field.iceDist(Math.sin(an) * 250, -Math.cos(an) * 250); if (d > far) { far = d; best = [Math.sin(an), -Math.cos(an)]; } }
    shot('korolev-ice-cliff-old-base.png', hours.day, best[0] * 60, best[1] * 60, yawToward(-best[0] + 0.5 * best[1], -best[1] - 0.5 * best[0]), 17, 300);
    shot('korolev-ice-cliff-old-base-ground.png', hours.day, best[0] * 70, best[1] * 70, yawToward(-best[0], -best[1]), 7, 210);
    continue;
  }
  // ---- one of each kind of work, close (at Jezero)
  const floors = W.filter((w) => w.kind === 'floor' && !/solar/.test(w.id)).sort((p, q) => Math.hypot(q.poly[2][0] - q.poly[0][0], q.poly[2][1] - q.poly[0][1]) - Math.hypot(p.poly[2][0] - p.poly[0][0], p.poly[2][1] - p.poly[0][1]));
  { // a floor: from a corner toward its middle, so its edge, its batter and the open ground beyond are in the picture
    const f = floors[0], c = mid(f.poly), p = f.poly[0];
    shot('floor-close.png', 15.5, c[0] + (p[0] - c[0]) * 0.55, c[1] + (p[1] - c[1]) * 0.55, yawToward(c[0] - p[0], c[1] - p[1]) + 25, 9, 30);
  }
  { // a road where it is cut or filled most, outside the core: its side slope, its ditch, the stones kept off it
    let pick = null, most = 0;
    for (const w of W.filter((q) => q.t === 'road' && q.kind === 'road')) for (let i = 1; i + 1 < w.pts.length; i++) {
      const p = w.pts[i], q = w.pts[i + 1], tl = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1, nx = -(q[1] - p[1]) / tl, nz = (q[0] - p[0]) / tl;
      if (Math.hypot(p[0] - cm[0], p[1] - cm[1]) < span + 150) continue;
      for (const e of [-1, 1]) {
        const x = p[0] + nx * e * (w.w / 2 + 1.5), z = p[1] + nz * e * (w.w / 2 + 1.5), dev = Math.abs(nat.heightAt(x, z) - p[2]);
        // (Not beside a landmark's cliff: the road's own bank is the subject.)
        if (dev > most && dev < 2.5 && m.field.slopeDeg(p[0] + nx * e * 30, p[1] + nz * e * 30) < 12) { most = dev; pick = { p, nx: nx * e, nz: nz * e, tx: (q[0] - p[0]) / tl, tz: (q[1] - p[1]) / tl, w: w.w }; }
      }
    }
    if (pick) shot('road-side-slope.png', 16.5, pick.p[0] + pick.nx * pick.w * 0.3, pick.p[1] + pick.nz * pick.w * 0.3, yawToward(-pick.tx * 0.8 - pick.nx * 0.6, -pick.tz * 0.8 - pick.nz * 0.6), 8, 30);
  }
  { // slabs: one being laid (a graded bed, part slab), one built
    const bed = first((w) => w.id.endsWith('-bed')), part = bed && first((w) => w.id === bed.id.slice(0, -4));
    const built = first((w) => w.kind === 'slab' && /^pad-/.test(w.id) && !W.some((q) => q.id === w.id + '-bed'));
    if (part) { const c = mid(bed.poly); shot('sintered-pad-being-laid.png', 15, c[0], c[1], yawToward(part.poly[0][0] - c[0] + 8, part.poly[0][1] - c[1] + 30), 24, 60); }
    if (built) { const c = mid(built.poly); shot('sintered-pad.png', 15, c[0], c[1], 30, 15, 58); }
    const floor = first((w) => w.kind === 'slab' && !/^pad-/.test(w.id));
    if (floor) { const c = mid(floor.poly); shot('sintered-floor.png', 15, c[0], c[1], yawToward(floor.poly[0][0] - c[0], floor.poly[0][1] - c[1]) + 20, 16, 34); }
  }
  { // a blast berm, from the side its borrow ditch is on if it has one
    const berm = W.filter((w) => w.t === 'berm').sort((p, q) => (q.ditch ? 1 : 0) - (p.ditch ? 1 : 0))[0];
    if (berm) {
      const p = berm.pts[0], q = berm.pts[berm.pts.length - 1], l = Math.hypot(q[0] - p[0], q[1] - p[1]), tx = (q[0] - p[0]) / l, tz = (q[1] - p[1]) / l, side = berm.ditch ? berm.ditch[0] : 1;
      // (Left of its direction is (tz, -tx) with z to the south.)
      const nx = tz * side * -1, nz = -tx * side * -1;
      shot('berm.png', 16.6, (p[0] + q[0]) / 2, (p[1] + q[1]) / 2, yawToward(nx * 0.75 + tx * 0.65, nz * 0.75 + tz * 0.65), 7, 40);
    }
  }
  { const ring = first((w) => w.t === 'ring'); if (ring) shot('reactor-pit-ring.png', 15, ring.c[0], ring.c[1], yawToward(-(ring.gap?.[0] ?? 1) + 0.6, -(ring.gap?.[1] ?? 0) - 0.5), 28, 44); }
  { const pit = first((w) => w.t === 'pit' && w.kind === 'quarry'); if (pit) { const c = mid(pit.poly), p = pit.poly[0], q = pit.poly[1], l = Math.hypot(q[0] - p[0], q[1] - p[1]); shot('quarry.png', 15.5, c[0], c[1], yawToward(-(q[0] - p[0]) / l + 0.35 * (q[1] - p[1]) / l, -(q[1] - p[1]) / l - 0.35 * (q[0] - p[0]) / l), 17, Math.max(40, l * 0.75)); } }
  { const heap = W.filter((w) => w.t === 'heap').sort((p, q) => q.cones.length - p.cones.length)[0]; if (heap) { const c = mid(heap.cones); shot('stockpile.png', 16, c[0], c[1], 200, 9, 44); } }

  // ---- the test range: a pit dug beside rock, and one beside a sintered slab. The engine's ground
  // (shared/ground.js) cuts neither; what the bites return is printed by shots.mjs.
  const dig = (x0, z0, x1, z1, hx, hz) => `(() => { const t = __adf.scene.terrain; let vol = 0; for (let pass = 0; pass < 2; pass++) for (let z = ${z0}; z <= ${z1}; z += 0.5) for (let x = ${x0}; x <= ${x1}; x += 0.5) vol += t.dig(x, z, 0.8, 0.3).volume_m3; let left = 0; for (let k = 0; k < 40; k++) left += t.dump(${hx} + (k % 5) * 1.1, ${hz} + Math.floor(k / 5) * 1.1, vol / 40); const depth = (x, z) => +(t.heightAt(x, z) - t.model.heightAt(x, z)).toFixed(2); const seen = {}; for (let z = ${z0}; z <= ${z1}; z += 0.5) for (let x = ${x0}; x <= ${x1}; x += 0.5) { const k = t.model.materialAt(x, z); (seen[k] ||= []).push(depth(x, z)); } return { dug_m3: +vol.toFixed(1), found_no_room_m3: +left.toFixed(2), deepest_by_material: Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, Math.min(...v)])) }; })()`;
  { // rock: the nearest patch of it in open, level, unworked soil within 400 m of the base
    let spot = null;
    for (let r = span + 40; r < span + 400 && !spot; r += 5) for (let an = 0; an < 6.28 && !spot; an += 0.02) {
      const x = Math.round((cm[0] + Math.cos(an) * r) * 4) / 4, z = Math.round((cm[1] + Math.sin(an) * r) * 4) / 4;
      if (m.materialAt(x, z) !== 'rock' || m.materialAt(x, z + 3.5) !== 'regolith' || m.materialAt(x + 2, z + 5) !== 'regolith' || m.materialAt(x - 2, z + 5) !== 'regolith') continue;
      if (m.works.occupied(x - 30, z - 30, x + 30, z + 30) || Math.abs(m.heightAt(x + 8, z + 4) - m.heightAt(x - 8, z + 4)) > 0.8 || m.obstacles(x - 12, z - 12, x + 12, z + 12, 0.4).length) continue;
      spot = [x, z];
    }
    if (spot) {
      const [x, z] = spot;
      jobs.push({ out: 'range-pit-by-rock.png', hash: `#/mars/jezero?file=/content/season0/excavator.json&spawn=${r1(x - 9)},${r1(z + 11)},55&overlay=0`, mobile: true, ltst: 15.5, eval: dig(x - 3.5, z - 1.5, x + 3.5, z + 5.5, x + 8, z - 1) });
    }
  }
  { // a slab: across the middle of one edge of a landing pad's slab (the one on the most level ground), half on it and half off
    const slab = W.filter((w) => w.kind === 'slab' && /^pad-/.test(w.id) && !W.some((q) => q.id === w.id + '-bed')).sort((p, q) => p.reach - q.reach)[0] || first((w) => w.kind === 'slab');
    if (slab) {
      const p = slab.poly[0], q = slab.poly[1], c = mid(slab.poly), e = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], l = Math.hypot(e[0] - c[0], e[1] - c[1]), ox = (e[0] - c[0]) / l, oz = (e[1] - c[1]) / l;
      const px = q4(e[0] + ox * 2.2), pz = q4(e[1] + oz * 2.2);
      // The vehicle stands out beyond the pit and to one side, facing the slab (a heading is degrees anticlockwise from east).
      jobs.push({ out: 'range-pit-by-slab.png', hash: `#/mars/jezero?file=/content/season0/excavator.json&spawn=${r1(px + ox * 9 - oz * 6)},${r1(pz + oz * 9 + ox * 6)},${r1(Math.atan2(oz, -ox) * R2D)}&overlay=0`, mobile: true, ltst: 15.5,
        // (On lattice nodes, so that a depth read at a slab node is that node's own.)
        eval: dig(px - 3.5, pz - 3.5, px + 3.5, pz + 3.5, r1(px + oz * 9), r1(pz - ox * 9)) });
    }
  }
}
console.log(JSON.stringify(jobs, null, 1));
