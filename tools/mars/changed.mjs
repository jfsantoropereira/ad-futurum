#!/usr/bin/env node
// Where the ground changed between an older tree and this one, and whether it
// changed only where it should have. Loads the shared height model of both
// (each with its own layout file) and compares lattice heights and materials
// on a grid over the played area, and the stones in boxes across it.
//
//   node tools/mars/changed.mjs <path to the older tree> [--step 12] [--half 9000]
//
// Every node that differs is put down to one cause, looked for in this order:
//   works     within 30 m of this tree's worked ground or footprints, or of the older tree's pads
//   origin    within 750 m of the site origin: the circle and ring once kept for the first bases
//             (700 m), and the 16 m grid the steepness of the broad shape is read from, which
//             carries a change inside the ring a few tens of metres outside it
//   cliff     (Korolev) within 250 m of the ice edge and within 1.2 km of ground either tree kept:
//             the cliff stands back from what the layout lists, which is not what the old pads were
//   elsewhere anything else: there should be none
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { loadTerrainModel } from '../../shared/terrain/node.js';

const args = process.argv.slice(2), oldRoot = args.find((a) => !a.startsWith('--'));
if (!oldRoot) { console.log('usage: node tools/mars/changed.mjs <older tree> [--step 12] [--half 9000]'); process.exit(2); }
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? Number(args[i + 1]) : d; };
const step = opt('step', 12), half = opt('half', 9000);
const old = await import(pathToFileURL(resolve(oldRoot, 'shared/terrain/node.js')).href);
let bad = 0;
for (const site of ['jezero', 'korolev']) {
  const a = await old.loadTerrainModel(site, { dir: resolve(oldRoot, 'client/public/mars') }), b = await loadTerrainModel(site);
  const pads = a.field.pads || [], w = b.works;
  const nearPad = (x, z, m) => pads.some((p) => Math.hypot(x - p.cx, z - p.cz) < Math.hypot(p.hx, p.hz) + p.m + m);
  const nearWork = (x, z, m) => !!w && (w.occupied(x - m, z - m, x + m, z + m) || w.keep(x, z) < m);
  const cause = (x, z) => (nearWork(x, z, 30) || nearPad(x, z, 30) ? 'works' : Math.hypot(x, z) < 750 ? 'origin'
    : b.field.polar && Math.abs(b.field.iceDist(x, z)) < 250 + 80 && (nearWork(x, z, 1200) || nearPad(x, z, 1200)) ? 'cliff' : 'elsewhere');
  const count = { works: 0, origin: 0, cliff: 0, elsewhere: 0 }, most = { works: 0, origin: 0, cliff: 0, elsewhere: 0 }, mat = { works: 0, origin: 0, cliff: 0, elsewhere: 0 }, where = [];
  let n = 0;
  for (let z = -half; z <= half; z += step) for (let x = -half; x <= half; x += step) {
    // On lattice nodes, off the lines of every coarser grid.
    const px = x + 0.25 * ((x / step) & 3), pz = z + 0.25 * ((z / step) & 3);
    const ha = a.heightAt(px, pz), hb = b.heightAt(px, pz);
    n++;
    if (ha !== hb) { const c = cause(px, pz); count[c]++; most[c] = Math.max(most[c], Math.abs(ha - hb)); if (c === 'elsewhere' && where.length < 8) where.push([px, pz, ha, hb]); }
    if ((n & 15) === 0 && a.materialAt(px, pz) !== b.materialAt(px, pz)) { const c = cause(px, pz); mat[c]++; if (c === 'elsewhere' && where.length < 8) where.push([px, pz, a.materialAt(px, pz), b.materialAt(px, pz)]); }
  }
  // Stones: the same ones wherever neither tree worked the ground, the origin and the cliff aside.
  let sa = 0, sb = 0, sdiff = 0, sElse = 0;
  const key = (r) => `${r.x},${r.z},${r.y},${r.radius}`;
  for (let z = -6000; z < 6000; z += 400) for (let x = -6000; x < 6000; x += 400) {
    const la = a.obstacles(x, z, x + 400, z + 400, 0.5).filter((r) => r.x >= x && r.x < x + 400 && r.z >= z && r.z < z + 400), lb = b.obstacles(x, z, x + 400, z + 400, 0.5).filter((r) => r.x >= x && r.x < x + 400 && r.z >= z && r.z < z + 400);
    sa += la.length; sb += lb.length;
    const ka = new Set(la.map(key)), kb = new Set(lb.map(key));
    for (const r of [...la.filter((q) => !kb.has(key(q))), ...lb.filter((q) => !ka.has(key(q)))]) { sdiff++; if (cause(r.x, r.z) === 'elsewhere') { sElse++; if (where.length < 8) where.push(['stone', r.x, r.z, r.radius]); } }
  }
  console.log(`${site}: ${n} lattice nodes ${step} m apart over ${2 * half / 1000} km; versions ${a.version} -> ${b.version}`);
  for (const c of Object.keys(count)) console.log(`  ${c.padEnd(10)} ${String(count[c]).padStart(8)} heights differ (most ${most[c].toFixed(2)} m), ${mat[c]} of every 16th node's materials`);
  console.log(`  stones of 0.5 m and up in the middle 12 km: ${sa} before, ${sb} now, ${sdiff} not in both, of which ${sElse} elsewhere`);
  if (count.elsewhere || mat.elsewhere || sElse) { bad++; console.log('  ELSEWHERE:', JSON.stringify(where)); }
}
console.log(bad ? 'the ground changed where nothing accounts for it' : 'the ground changed only at the works, in the freed circle round the origin and along the cliff beside them');
process.exit(bad ? 1 : 0);
