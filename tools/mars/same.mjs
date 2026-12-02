#!/usr/bin/env node
// The ground must not move when the code that makes it is rearranged. Compares
// this tree's terrain with a saved copy of an older client (its terrain.js,
// with base.js beside it), both with the base's ground graded:
//
//   node tools/mars/same.mjs <path to the old terrain.js> [--quick] [--raw-limit 1e-9]
//
//   whole site   a grid across the playable square, at three levels of detail:
//                the height as drawn (groundAt) and what the surface is tagged as
//   dense        every lattice node (0.25 m) of patches laid on cliffs, crater
//                rims, the ice edge, dunes, the ground kept for building, the
//                old base and its pads: heightAt at the node and between nodes,
//                materialAt, normalAt
//   stones       rocksNear() in boxes across the site
//
// Two figures matter. heightAt() is what is drawn and driven on: lattice nodes
// held as floats. It must agree to the last bit. groundAt() is the double
// underneath; it may differ in its last places when the old copy used the
// engine's own Math.pow or Math.sin (shared/terrain/math.js gives every engine
// one answer instead): that difference is printed and must stay under the raw
// limit, a billionth of a metre unless given.
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isAbsolute, resolve } from 'node:path';

const root = new URL('../../', import.meta.url);
const args = process.argv.slice(2);
const oldPath = args.find((a) => !a.startsWith('--'));
if (!oldPath) { console.log('usage: node tools/mars/same.mjs <old terrain.js> [--quick] [--raw-limit 1e-9]'); process.exit(2); }
const quick = args.includes('--quick');
const rawLimit = Number(args[args.indexOf('--raw-limit') + 1]) || 1e-9;
const oldUrl = pathToFileURL(isAbsolute(oldPath) ? oldPath : resolve(oldPath)).href;

registerHooks({ resolve(name, context, next) { return next(name.startsWith('@shared/') ? new URL(name.slice(1), root).href : name, context); } });
globalThis.fetch = async (path) => { const rel = String(path).startsWith('/mars/') ? `client/public${path}` : String(path).slice(1); try { return new Response(await readFile(new URL(rel, root))); } catch { return new Response(null, { status: 404 }); } };

async function load(terrainUrl, site) {
  const { createTerrain } = await import(terrainUrl);
  const { loadBase } = await import(new URL('base.js', terrainUrl).href);
  const terrain = await createTerrain(site);
  const base = await loadBase(site, { terrain, session: { get: async () => null } });
  terrain.setPads(base.pads);
  return { terrain, base };
}
const TAGS = ['rock', 'talus', 'rim', 'fill', 'crev', 'apron', 'fall', 'bare', 'idist', 'rockN', 'maskN'];
let bad = 0;
for (const site of ['jezero', 'korolev']) {
  const was = await load(oldUrl, site), now = await load(new URL('client/src/scenes/mars/terrain.js', root).href, site);
  const a = was.terrain, b = now.terrain, fa = a._field, fb = b._field;
  if (was.base.pads.length !== now.base.pads.length) { console.log(`${site}: the old base has ${was.base.pads.length} pads, this one ${now.base.pads.length}`); bad++; }

  // ---- the whole site, coarse
  const half = b.size / 2, step = quick ? 1000 : 250;
  let n = 0, rawN = 0, rawMax = 0, tagN = 0, tagMax = 0, apxN = 0;
  // Two numbers that are the same, or both no number at all.
  const off = (p, q) => (Object.is(p, q) || (p !== p && q !== q) ? 0 : Math.abs(p - q));
  for (let z = -half; z <= half; z += step) for (let x = -half; x <= half; x += step) {
    // Off the grid lines of every level, so no sample is special.
    const px = x + 0.37 * step * Math.sin(z * 0.013 + 1), pz = z + 0.41 * step * Math.sin(x * 0.011 + 2);
    for (const c of [0.25, 4, 64]) {
      const ga = a.groundAt(px, pz, c), ta = TAGS.map((k) => fa.tag[k]), gb = b.groundAt(px, pz, c);
      n++;
      if (!Object.is(ga, gb)) { rawN++; rawMax = Math.max(rawMax, Math.abs(ga - gb)); }
      const td = Math.max(...TAGS.map((k, i) => off(ta[i], fb.tag[k])));
      if (td > 0) { tagN++; tagMax = Math.max(tagMax, td); }
    }
    if (!Object.is(a.heightApprox(px, pz), b.heightApprox(px, pz))) apxN++;
  }
  console.log(`${site} whole site, ${step} m grid, cells 0.25 / 4 / 64 m: ${n} heights, ${rawN} differ in the double${rawN ? ` (largest ${rawMax.toExponential(2)} m)` : ''}; tags differ at ${tagN}${tagN ? ` (largest ${tagMax.toExponential(2)})` : ''}; heightApprox differs at ${apxN}`);

  // ---- dense patches. Where: found by looking, on the new field.
  const spots = [];
  const add = (kind, x, z) => spots.push({ kind, x: Math.round(x / 8) * 8, z: Math.round(z / 8) * 8 });
  for (const f of b.features) { add('cliff', f.x + f.r * 0.8, f.z); add('cliff', f.x, f.z - f.r * 0.8); add('talus', f.x - f.r * 1.3, f.z + f.r * 0.5); }
  for (const f of b.flats) { add('flat', f.x, f.z); add('flat edge', f.x + f.hx, f.z + f.hz); }
  add('old base', 0, 0); add('old base', 60, -40); add('old base', -120, 90);
  for (const p of now.base.pads.filter((_, i) => i % (quick ? 16 : 5) === 0)) add('pad', p.x, p.z);
  {
    // Rims, rock steps, dunes and (Korolev) the ice edge, its cliff and crevasses: scan rings for the first of each tag.
    const want = { rim: 6, rockStep: 4, dune: 4, iceEdge: 6, apron: 4, crev: 4, fall: 3, ledge: 5 }, got = {};
    for (let r = 450; r < 9000 && Object.values(want).some((v) => v > 0); r += 37) for (let k = 0; k < 40; k++) {
      const ang = k * 0.157 + r * 0.01, x = Math.cos(ang) * r, z = Math.sin(ang) * r;
      fb.H(x, z, 0.25);
      const t = fb.tag, kinds = [];
      if (t.rim > 0.6) kinds.push('rim'); if (t.rockN > 0.6) kinds.push('rockStep'); if (t.dune > 0.5) kinds.push('dune');
      if (Math.abs(t.idist) < 6) kinds.push('iceEdge'); if (t.apron > 0.4) kinds.push('apron'); if (t.crev > 0.5) kinds.push('crev'); if (t.fall > 0.5) kinds.push('fall');
      if (t.rock > 0.7 && t.talus === 0 && t.rim === 0) kinds.push('ledge');
      for (const kind of kinds) if (want[kind] > 0 && !(got[kind] || []).some((p) => Math.hypot(p[0] - x, p[1] - z) < 200)) { want[kind]--; (got[kind] ||= []).push([x, z]); add(kind, x, z); }
    }
  }
  const list = quick ? spots.filter((_, i) => i % 3 === 0) : spots;
  let nodes = 0, nodeBad = 0, nodeMax = 0, between = 0, betweenBad = 0, mat = 0, matBad = 0, nrm = 0, nrmBad = 0, rawPatch = 0, rawPatchMax = 0;
  const kinds = new Map();
  const na = { x: 0, y: 0, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }, normalize() { const l = Math.hypot(this.x, this.y, this.z); this.x /= l; this.y /= l; this.z /= l; return this; } };
  for (const s of list) {
    kinds.set(s.kind, (kinds.get(s.kind) || 0) + 1);
    // 16 x 16 m: four of the 8 m tiles heightAt() is laid in, their shared edges included.
    for (let j = 0; j <= 64; j++) for (let i = 0; i <= 64; i++) {
      const x = s.x - 8 + i * 0.25, z = s.z - 8 + j * 0.25;
      const ha = a.heightAt(x, z), hb = b.heightAt(x, z);
      nodes++;
      if (!Object.is(ha, hb)) { nodeBad++; nodeMax = Math.max(nodeMax, Math.abs(ha - hb)); }
      if ((i + j) % 4 === 0) {
        const ra = a.groundAt(x, z, 0.25), rb = b.groundAt(x, z, 0.25);
        if (!Object.is(ra, rb)) { rawPatch++; rawPatchMax = Math.max(rawPatchMax, Math.abs(ra - rb)); }
      }
      if ((i * 7 + j * 3) % 5 === 0) {
        const u = x + 0.11 + 0.01 * (i % 9), v = z + 0.07 + 0.013 * (j % 7);
        between++;
        if (!Object.is(a.heightAt(u, v), b.heightAt(u, v))) betweenBad++;
      }
      if (i % 4 === 2 && j % 4 === 2) {
        mat++; if (a.materialAt(x, z) !== b.materialAt(x, z)) matBad++;
        const p = a.normalAt(x, z, { ...na }), q = b.normalAt(x, z, { ...na });
        nrm++; if (!Object.is(p.x, q.x) || !Object.is(p.y, q.y) || !Object.is(p.z, q.z)) nrmBad++;
      }
    }
  }
  console.log(`${site} dense, ${list.length} patches of 16 x 16 m (${[...kinds].map(([k, v]) => `${v} ${k}`).join(', ')}):`);
  console.log(`  heightAt at ${nodes} lattice nodes: ${nodeBad} differ${nodeBad ? ` (largest ${nodeMax.toExponential(2)} m)` : ''}; between nodes ${betweenBad} of ${between}; materialAt ${matBad} of ${mat}; normalAt ${nrmBad} of ${nrm}; the double under the node differs at ${rawPatch} of ${Math.ceil(nodes / 4)}${rawPatch ? ` (largest ${rawPatchMax.toExponential(2)} m)` : ''}`);

  // ---- stones
  let boxes = 0, stoneBad = 0, stones = 0, stoneBits = 0, stoneMax = 0;
  const places = [...b.features.map((f) => [f.x + f.r, f.z]), ...list.filter((s) => s.kind === 'rim' || s.kind === 'apron' || s.kind === 'fall').map((s) => [s.x, s.z]), [300, 300], [-900, 400], [2500, -1800], [0, 0]];
  for (const [x, z] of quick ? places.slice(0, 6) : places) {
    const ra = a.rocksNear(x, z, 70), rb = b.rocksNear(x, z, 70);
    boxes++; stones += ra.length;
    // The same stones in the same places: their height and size may differ in the last places of a double, as the ground does.
    if (ra.length !== rb.length) { stoneBad++; continue; }
    for (let i = 0; i < ra.length; i++) {
      const d = Math.max(off(ra[i].x, rb[i].x), off(ra[i].z, rb[i].z), off(ra[i].y, rb[i].y), off(ra[i].radius, rb[i].radius));
      if (d > 0) { stoneBits++; stoneMax = Math.max(stoneMax, d); }
    }
  }
  if (stoneMax > rawLimit) stoneBad++;
  console.log(`  stones: rocksNear() in ${boxes} circles of 70 m, ${stones} stones: ${stoneBad} circles hold different stones; ${stoneBits} stones differ in the double${stoneBits ? ` (largest ${stoneMax.toExponential(2)} m)` : ''}`);
  // The model the server uses must be the surface the client draws.
  let modelBad = 0, modelN = 0;
  for (const s of list.slice(0, 12)) for (let j = 0; j <= 64; j += 3) for (let i = 0; i <= 64; i += 3) {
    const x = s.x - 8 + i * 0.25 + (j % 2) * 0.1, z = s.z - 8 + j * 0.25 + (i % 2) * 0.06;
    modelN++; if (!Object.is(b.model.heightAt(x, z), b.heightAt(x, z))) modelBad++;
  }
  console.log(`  shared model against the drawn lattice: ${modelBad} of ${modelN} differ`);
  if (nodeBad || betweenBad || matBad || nrmBad || stoneBad || tagMax > rawLimit || modelBad || rawMax > rawLimit || rawPatchMax > rawLimit) bad++;
}
console.log(bad ? 'DIFFERENT' : 'same');
process.exit(bad ? 1 : 0);
