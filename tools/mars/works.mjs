#!/usr/bin/env node
// The worked ground of a site, checked without a browser.
//   node tools/mars/works.mjs [jezero|korolev|both] [--cost] [--steps] [--profile id]
// --cost    nanoseconds a lookup of the works adds to a height sample: far from the base, on natural
//           ground inside the base's box, on a graded floor, on a road
// --steps   walks lines across every work a centimetre at a time and prints the largest jump
//           in height between two samples and the steepest slope over 25 cm
// --profile id   prints the ground across the named work (through its first point)
import { loadTerrainModel } from '../../shared/terrain/node.js';

const args = process.argv.slice(2), which = args[0] && !args[0].startsWith('--') ? args[0] : 'both';
const opt = (n) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : null; };
const cpu = () => process.cpuUsage().user / 1000;
for (const site of which === 'both' ? ['jezero', 'korolev'] : [which]) {
  const m = await loadTerrainModel(site), w = m.works, nat = await loadTerrainModel(site, { layout: false });
  if (!w) { console.log(site, 'no works'); continue; }
  console.log(`${site}: ${w.count} works, ${w.clears} footprints; grid ${w.cells} cells of 16 m, ${w.listed} entries (${(w.listed / w.cells).toFixed(2)} a cell); box ${w.box.map((v) => Math.round(v)).join(' ')}; version ${m.version}`);
  if (args.includes('--cost')) {
    const tag = { wk: 0, lift: 0 };
    const first = (t, k) => w.list.find((q) => q.t === t && (!k || q.kind === k));
    const fl = first('plane', 'floor'), rd = first('road', 'road');
    const mid = (p) => [p.reduce((s, q) => s + q[0], 0) / p.length, p.reduce((s, q) => s + q[1], 0) / p.length];
    const spots = { 'far from the base': [w.box[0] - 900, w.box[1] - 900], 'natural ground inside the base': null, 'on a floor': mid(fl.poly), 'on a road': [rd.pts[1][0], rd.pts[1][1]] };
    // Natural ground inside the box: the first place found where nothing lies within 40 m.
    for (let k = 0; k < 4000 && !spots['natural ground inside the base']; k++) { const x = w.box[0] + (w.box[2] - w.box[0]) * ((k * 0.618) % 1), z = w.box[1] + (w.box[3] - w.box[1]) * ((k * 0.377) % 1); if (!w.occupied(x - 40, z - 40, x + 40, z + 40)) spots['natural ground inside the base'] = [x, z]; }
    const out = {};
    for (const [name, p] of Object.entries(spots)) {
      if (!p) continue;
      let best = Infinity;
      for (let r = 0; r < 9; r++) {
        const t = cpu(); let s = 0;
        for (let i = 0; i < 2e6; i++) s += w.apply(p[0] + (i & 63) * 0.25, p[1] + ((i >> 6) & 63) * 0.25, 0.25, 10, tag);
        const ns = (cpu() - t) * 1e6 / 2e6;
        if (r && ns < best) best = ns;
      }
      out[name] = +best.toFixed(1);
    }
    // Averaged as a first view samples it: every node of a 2 km square round the base's middle, 4 m apart.
    { const cx = (w.box[0] + w.box[2]) / 2, cz = (w.box[1] + w.box[3]) / 2; let best = Infinity; for (let r = 0; r < 5; r++) { const t = cpu(); let s = 0; for (let j = 0; j < 500; j++) for (let i = 0; i < 500; i++) s += w.apply(cx - 1000 + i * 4, cz - 1000 + j * 4, 0.25, 10, tag); const ns = (cpu() - t) * 1e6 / 250000; if (r && ns < best) best = ns; } out['mean over a 2 km square on the base'] = +best.toFixed(1); }
    console.log(site, 'nanoseconds the works add to a height sample:', JSON.stringify(out));
  }
  if (args.includes('--steps')) {
    let worst = 0, at = null, steep = 0, steepAt = null, n = 0;
    const walk = (x0, z0, x1, z1, id) => {
      const len = Math.hypot(x1 - x0, z1 - z0), k = Math.ceil(len / 0.01);
      let prev = null, back = [];
      for (let i = 0; i <= k; i++) {
        const x = x0 + (x1 - x0) * i / k, z = z0 + (z1 - z0) * i / k, h = m.field.H(x, z, 0.25);
        if (prev !== null) { const d = Math.abs(h - prev); if (d > worst) { worst = d; at = [id, x.toFixed(2), z.toFixed(2)]; } }
        back.push(h); if (back.length > 26) { back.shift(); const s = Math.abs(h - back[0]) / 0.25; if (s > steep) { steep = s; steepAt = [id, x.toFixed(2), z.toFixed(2)]; } }
        prev = h; n++;
      }
    };
    for (const q of w.list) {
      const pts = q.poly || q.pts || (q.c ? [q.c] : q.cones);
      // Across the work at several bearings through a few of its points, 30 m either way.
      const pick = [pts[0], pts[pts.length >> 1], pts[pts.length - 1]];
      pick.forEach((p, pi) => { for (let a = 0; a < 4; a++) { const an = a * 0.7854 + 0.3 * pi + 0.11, dx = Math.cos(an) * 30, dz = Math.sin(an) * 30; walk(p[0] - dx + 0.37, p[1] - dz + 0.21, p[0] + dx + 0.37, p[1] + dz + 0.21, q.id); } });
    }
    console.log(`${site}: ${n} samples a centimetre apart: largest jump ${(worst * 1000).toFixed(1)} mm at ${at}; steepest 25 cm ${steep.toFixed(2)} (${(Math.atan(steep) * 57.3).toFixed(0)} deg) at ${steepAt}`);
  }
  const id = opt('profile');
  if (id) {
    const q = w.list.find((x) => x.id === id);
    if (q) {
      const pts = q.poly || q.pts || (q.c ? [q.c] : q.cones), p = q.poly ? [(pts[0][0] + pts[2][0]) / 2, (pts[0][1] + pts[2][1]) / 2] : pts[pts.length >> 1];
      const an = Number(opt('bearing') ?? 0) * Math.PI / 180, span = Number(opt('span') ?? 20), step = Number(opt('step') ?? 1);
      for (let s = -span; s <= span; s += step) { const x = p[0] + Math.cos(an) * s, z = p[1] + Math.sin(an) * s; console.log(s.toFixed(1).padStart(7), m.heightAt(x, z).toFixed(2).padStart(8), nat.heightAt(x, z).toFixed(2).padStart(8), m.surfaceAt(x, z).padEnd(9), m.materialAt(x, z)); }
    }
  }
}
