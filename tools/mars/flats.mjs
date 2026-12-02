#!/usr/bin/env node
// Rank candidate buildable rectangles by slope of the ground as built.
//   node tools/mars/flats.mjs <site> [--w 800] [--d 500] [--range 2600] [--step 100] [--cell 8] [--top 12]
import { readFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? Number(args[i + 1]) : d; };
const site = args[0], W = opt('w', 800), D = opt('d', 500), range = opt('range', 2600), step = opt('step', 100), cell = opt('cell', 8), top = opt('top', 12);
const root = new URL('../../', import.meta.url);
const rf = globalThis.fetch;
globalThis.fetch = async (path) => { const rel = String(path).startsWith('/mars/') ? `client/public${path}` : String(path).slice(1); try { return new Response(await readFile(new URL(rel, root))); } catch { return new Response(null, { status: 404 }); } };
const { createTerrain } = await import('../../client/src/scenes/mars/terrain.js');
const t = await createTerrain(site); globalThis.fetch = rf;
const g = t.groundAt, ice = t._field.iceAt;
const n = Math.round(2 * (range + 600) / cell), o0 = -(range + 600);
const S = new Float32Array(n * n), I = new Uint8Array(n * n);
const h = new Float32Array((n + 1) * (n + 1));
for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) h[j * (n + 1) + i] = g(o0 + i * cell, o0 + j * cell, cell);
for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
  const a = h[j * (n + 1) + i], dx = (h[j * (n + 1) + i + 1] - a) / cell, dz = (h[(j + 1) * (n + 1) + i] - a) / cell;
  S[j * n + i] = Math.atan(Math.hypot(dx, dz)) * 57.2958; I[j * n + i] = ice(o0 + i * cell, o0 + j * cell) > 0.3 ? 1 : 0;
}
const out = [];
for (const [w, d, tag] of [[W, D, 'EW'], [D, W, 'NS']]) for (let cz = -range; cz <= range; cz += step) for (let cx = -range; cx <= range; cx += step) {
  if (Math.hypot(cx, cz) < 700 || Math.hypot(cx, cz) > range) continue;
  let sum = 0, cnt = 0, steep = 0, icy = 0, lo = 1e9, hi = -1e9;
  for (let z = cz - d / 2; z < cz + d / 2; z += cell * 2) for (let x = cx - w / 2; x < cx + w / 2; x += cell * 2) {
    const i = Math.floor((x - o0) / cell), j = Math.floor((z - o0) / cell), s = S[j * n + i];
    sum += s; cnt++; if (s > 8) steep++; icy += I[j * n + i];
    const hh = h[j * (n + 1) + i]; if (hh < lo) lo = hh; if (hh > hi) hi = hh;
  }
  if (icy) continue;
  out.push({ cx, cz, tag, mean: sum / cnt, steep: steep / cnt, relief: hi - lo });
}
out.sort((a, b) => a.mean + 20 * a.steep - (b.mean + 20 * b.steep));
for (const r of out.slice(0, top)) console.log(`${site} ${r.tag} centre (${r.cx}, ${r.cz})  mean slope ${r.mean.toFixed(1)} deg, over 8 deg ${(100 * r.steep).toFixed(0)}%, relief ${r.relief.toFixed(0)} m`);
const q = args.indexOf('--at');
if (q >= 0) { const [cx, cz, w, d] = args[q + 1].split(',').map(Number); let sum = 0, cnt = 0, steep = 0, lo = 1e9, hi = -1e9; for (let z = cz - d / 2; z < cz + d / 2; z += cell) for (let x = cx - w / 2; x < cx + w / 2; x += cell) { const i = Math.floor((x - o0) / cell), j = Math.floor((z - o0) / cell), s = S[j * n + i]; sum += s; cnt++; if (s > 8) steep++; const hh = h[j * (n + 1) + i]; if (hh < lo) lo = hh; if (hh > hi) hi = hh; } console.log(`at ${args[q + 1]}: mean ${(sum / cnt).toFixed(1)} deg, over 8 deg ${(100 * steep / cnt).toFixed(0)}%, relief ${(hi - lo).toFixed(0)} m`); }
