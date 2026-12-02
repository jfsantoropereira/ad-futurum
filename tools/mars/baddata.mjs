#!/usr/bin/env node
// Bad elevation data must not get through: for each kind of damage the terrain
// has to load, say what was wrong (meta.problems) and give finite heights and
// a material everywhere. Also measures the seam between the fine and the
// coarse elevation grid at Jezero with good data.
//   node tools/mars/baddata.mjs
import { readFile } from 'node:fs/promises';
const root = new URL('../../', import.meta.url);
const good = async (path) => { try { return new Response(await readFile(new URL(`client/public${path}`, root))); } catch { return new Response(null, { status: 404 }); } };
const { createTerrain } = await import('../../client/src/scenes/mars/terrain.js');
const cases = {
  'jezero.bin cut to 2 bytes': (p) => (p.endsWith('/jezero.bin') ? new Response(new Uint8Array(2)) : good(p)),
  'jezero.bin one row short': async (p) => (p.endsWith('/jezero.bin') ? new Response((await (await good(p)).arrayBuffer()).slice(0, 255 * 256 * 2)) : good(p)),
  'jezero.bin HTTP 500': (p) => (p.endsWith('/jezero.bin') ? new Response('oops', { status: 500 }) : good(p)),
  'jezero-detail.bin cut short': async (p) => (p.endsWith('/jezero-detail.bin') ? new Response((await (await good(p)).arrayBuffer()).slice(0, 1000)) : good(p)),
  'jezero-detail.bin HTTP 404': (p) => (p.endsWith('/jezero-detail.bin') ? new Response(null, { status: 404 }) : good(p)),
  'jezero.json n = "256"': async (p) => (p.endsWith('/jezero.json') ? new Response(JSON.stringify({ ...(await (await good(p)).json()), n: '256' })) : good(p)),
  'jezero.json spacing 0': async (p) => (p.endsWith('/jezero.json') ? new Response(JSON.stringify({ ...(await (await good(p)).json()), spacing_m: 0 })) : good(p)),
  'jezero.json detail n too large': async (p) => { if (!p.endsWith('/jezero.json')) return good(p); const m = await (await good(p)).json(); m.detail.n = 2048; return new Response(JSON.stringify(m)); },
  'jezero.json not JSON': (p) => (p.endsWith('/jezero.json') ? new Response('<html>') : good(p)),
  'everything 404': () => new Response('', { status: 404 }),
  'network down': () => { throw new TypeError('fetch failed'); },
};
let bad = 0;
const probes = [[0, 0], [300, -200], [5000, 3000], [13247, 600], [13400, -9000], [15000, 15000], [-30000, 22000], [47000, -47000]];
for (const [name, fetcher] of Object.entries(cases)) {
  globalThis.fetch = async (p) => fetcher(String(p));
  const t = await createTerrain('jezero');
  const hs = probes.map(([x, z]) => t.heightAt(x, z)), ap = probes.map(([x, z]) => t.groundAt(x, z, 64)), mats = probes.map(([x, z]) => t.materialAt(x, z));
  const ok = [...hs, ...ap].every(Number.isFinite) && mats.every((m) => typeof m === 'string') && Array.isArray(t.meta.problems) && t.meta.problems.length > 0;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${t.meta.problems?.join('; ')} | heights ${Math.min(...hs).toFixed(0)}..${Math.max(...hs).toFixed(0)} m, detail grid ${t.meta.detail ? 'used' : 'not used'}`);
  t.dispose();
}
globalThis.fetch = async (p) => (String(p).includes('korolev') && String(p).endsWith('.json') ? new Response(JSON.stringify({ ...(await (await good(String(p))).json()), ice: { centre: [0, 'x'], radii: [1, 2] } })) : good(String(p)));
{ const t = await createTerrain('korolev'); const ok = Number.isFinite(t.heightAt(1300, -1100)) && t.materialAt(1300, -1150) !== 'ice' && t.meta.problems?.length; if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} korolev.json bad ice outline: ${t.meta.problems?.join('; ')} | no ice, height ${t.heightAt(1300, -1100).toFixed(1)}`); t.dispose(); }

// The seam with good data: the largest change of the elevation data across 2 mm at the edge of the fine grid
// and at the inner edge of the blend, all four sides.
globalThis.fetch = async (p) => good(String(p));
const t = await createTerrain('jezero'), d = t._field.dLim, w = t._field.dBlend;
let seam = 0, slope = 0;
for (let k = -d + 3; k < d; k += 7) for (const [x, z, ux, uz] of [[d, k, 1, 0], [-d, k, 1, 0], [k, d, 0, 1], [k, -d, 0, 1]]) {
  const sg = Math.sign(x || z), M = t._field.macro;
  for (const off of [0, -w]) seam = Math.max(seam, Math.abs(M(x + ux * (off * sg + 0.001), z + uz * (off * sg + 0.001)) - M(x + ux * (off * sg - 0.001), z + uz * (off * sg - 0.001))));
  // and the steepest metre anywhere in the band the two grids are blended across
  for (let b = 0; b <= w; b += w / 12) { const s = Math.sign(x || z); slope = Math.max(slope, Math.abs(t._field.macro(x - ux * s * b, z - uz * s * b) - t._field.macro(x - ux * s * (b + 1), z - uz * s * (b + 1)))); }
}
console.log(`fine/coarse seam with good data: largest change across 2 mm ${seam.toExponential(2)} m (was 0.93 m); blended over ${w.toFixed(0)} m, steepest metre of the data in that band ${slope.toFixed(2)} m`);
process.exit(bad ? 1 : 0);
