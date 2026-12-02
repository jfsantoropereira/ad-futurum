#!/usr/bin/env node
// Looks for steps in the height field: places where the ground jumps instead
// of sloping. The field is meant to be continuous; a jump shows as a wall that
// should not be there (the inland ice cliff of round 2 was one, 44 m high).
//
//   node tools/mars/steps.mjs [jezero|korolev|both] [--cells 0.25,4,32] [--quick] [--limit 0.02]
//
// Method. The field is sampled along many lines: rays from the site origin to
// the edge of the data, a grid of lines over the played area, lines through
// every landmark, across the edge of the fine elevation grid, and (Korolev)
// rays from the centre of the ice through its edge and through every distance
// at which the ice code changes its mind. On each line a sample that departs
// from the straight line through its neighbours by more than the relief of
// that scale can explain is a suspect. Each suspect is closed in on by
// bisection, always keeping the half with the larger change, down to a tenth
// of a millimetre. What is left across that gap is the step. Real slopes,
// however steep (crevasse walls, ledge risers: up to about 30 in 1), leave
// millimetres at most; a discontinuity keeps its full height.
// Exit code 1 if any step is larger than the limit (default 2 cm).
import { readFile } from 'node:fs/promises';

const root = new URL('../../', import.meta.url);
globalThis.fetch = async (path) => { try { return new Response(await readFile(new URL(`client/public${path}`, root))); } catch { return new Response(null, { status: 404 }); } };
const { createTerrain } = await import('../../client/src/scenes/mars/terrain.js');

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const which = args[0] && !args[0].startsWith('--') ? args[0] : 'both';
const sites = which === 'both' ? ['jezero', 'korolev'] : [which];
const cells = opt('cells', '0.25,4,32').split(',').map(Number);
const quick = args.includes('--quick');
const limit = Number(opt('limit', 0.02));

function lines(t, site) {
  const out = [];
  const reach = t.size / 2 + 4000;
  const nRay = quick ? 12 : 48;
  for (let k = 0; k < nRay; k++) { const a = (k + 0.37) / nRay * 2 * Math.PI; out.push({ name: `ray ${(a * 57.3).toFixed(0)}`, x0: 0, z0: 0, x1: Math.cos(a) * reach, z1: Math.sin(a) * reach, k: 1 }); }
  const span = 6000, every = quick ? 1500 : 500;
  for (let v = -span; v <= span; v += every) {
    out.push({ name: `row z=${v}`, x0: -span, z0: v + 0.11, x1: span, z1: v + 0.11, k: 1 });
    out.push({ name: `col x=${v}`, x0: v + 0.13, z0: -span, x1: v + 0.13, z1: span, k: 1 });
  }
  for (const f of t.features) for (let k = 0; k < 6; k++) {
    const a = k / 6 * Math.PI + 0.2, r = f.r * 4.2;
    out.push({ name: `${f.name} ${k}`, x0: f.x - Math.cos(a) * r, z0: f.z - Math.sin(a) * r, x1: f.x + Math.cos(a) * r, z1: f.z + Math.sin(a) * r, k: 0.5 });
  }
  for (const f of t.flats) {
    out.push({ name: 'flat row', x0: f.x - f.hx - 700, z0: f.z + 7, x1: f.x + f.hx + 700, z1: f.z + 7, k: 0.5 });
    out.push({ name: 'flat col', x0: f.x - 9, z0: f.z - f.hz - 700, x1: f.x - 9, z1: f.z + f.hz + 700, k: 0.5 });
  }
  const d = t._field.dLim;
  if (d > 0) for (let v = -d + 200; v < d; v += quick ? 4000 : 800) {
    for (const s of [-1, 1]) {
      out.push({ name: `fine grid edge x=${s * d}`, x0: s * (d - 600), z0: v, x1: s * (d + 300), z1: v, k: 0.5 });
      out.push({ name: `fine grid edge z=${s * d}`, x0: v, z0: s * (d - 600), x1: v, z1: s * (d + 300), k: 0.5 });
    }
  }
  const ice = t.meta.ice;
  if (ice) {
    const [cx, cz] = ice.centre, n = quick ? 30 : 180;
    for (let k = 0; k < n; k++) {
      const a = (k + 0.21) / n * 2 * Math.PI;
      out.push({ name: `ice ray ${(a * 57.3).toFixed(0)}`, x0: cx + Math.cos(a) * 14000, z0: cz + Math.sin(a) * 14000, x1: cx + Math.cos(a) * 41500, z1: cz + Math.sin(a) * 41500, k: 1 });
    }
    // Along the edge itself, a little inside and a little outside: the blocks of the front change there.
    for (const off of [-30, 6, 25, 60]) {
      let px = null, pz = null;
      for (let k = 0; k <= 360; k++) {
        const a = k / 360 * 2 * Math.PI;
        let lo = 20000, hi = 40000;
        for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (t.iceDistance(cx + Math.sin(a) * m, cz - Math.cos(a) * m) > off) lo = m; else hi = m; }
        const x = cx + Math.sin(a) * lo, z = cz - Math.cos(a) * lo;
        if (px !== null && (quick ? k % 6 === 0 : true)) out.push({ name: `ice edge ${off} @${k}`, x0: px, z0: pz, x1: x, z1: z, k: 0.5 });
        px = x; pz = z;
      }
    }
  }
  return out;
}

let bad = 0;
for (const site of sites) {
  const t = await createTerrain(site);
  const L = lines(t, site);
  for (const cell of cells) {
    const g = (x, z) => t.groundAt(x, z, cell);
    // Spacing and what a bend of that length may be without being suspect.
    const base = cell <= 0.5 ? 0.25 : cell <= 8 ? 1 : cell / 8, tol = cell <= 0.5 ? 0.07 : cell <= 8 ? 0.12 : 0.25;
    const t0 = Date.now();
    let samples = 0, suspects = 0;
    const found = [];
    for (const ln of L) {
      const len = Math.hypot(ln.x1 - ln.x0, ln.z1 - ln.z0), s = base * ln.k, n = Math.max(2, Math.ceil(len / s));
      const ux = (ln.x1 - ln.x0) / n, uz = (ln.z1 - ln.z0) / n;
      let a = g(ln.x0, ln.z0), b = g(ln.x0 + ux, ln.z0 + uz);
      samples += n;
      for (let i = 2; i <= n; i++) {
        const c = g(ln.x0 + ux * i, ln.z0 + uz * i);
        if (Math.abs(a - 2 * b + c) > tol) {
          suspects++;
          // Close in on the larger change between samples i-2 and i.
          let p0 = i - 2, p1 = i, h0 = a, h1 = c;
          while ((p1 - p0) * Math.hypot(ux, uz) > 1e-4) {
            const pm = (p0 + p1) / 2, hm = g(ln.x0 + ux * pm, ln.z0 + uz * pm);
            if (Math.abs(hm - h0) > Math.abs(h1 - hm)) { p1 = pm; h1 = hm; } else { p0 = pm; h0 = hm; }
          }
          const step = Math.abs(h1 - h0);
          if (step > 0.001) found.push({ step, x: ln.x0 + ux * p0, z: ln.z0 + uz * p0, line: ln.name });
        }
        a = b; b = c;
      }
    }
    found.sort((p, q) => q.step - p.step);
    // One step is met by many lines: report each place once.
    const places = [];
    for (const f of found) if (!places.some((p) => Math.hypot(p.x - f.x, p.z - f.z) < 30)) places.push(f);
    const worst = places[0]?.step || 0;
    console.log(`${site} cell ${cell}: ${L.length} lines, ${(samples / 1e6).toFixed(2)} M samples, ${suspects} suspects closed in on, largest step ${worst.toFixed(4)} m, ${places.filter((p) => p.step > limit).length} places over ${limit} m (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    for (const p of places.slice(0, 12)) if (p.step > limit) { console.log(`   ${p.step.toFixed(3)} m at (${p.x.toFixed(1)}, ${p.z.toFixed(1)}) on ${p.line}, ice ${t.iceDistance(p.x, p.z).toFixed(0)}, r ${Math.hypot(p.x, p.z).toFixed(0)}`); bad++; }
  }
  t.dispose();
}
process.exit(bad ? 1 : 0);
