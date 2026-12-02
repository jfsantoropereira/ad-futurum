// A fixed set of questions put to a terrain model, and its answers as plain
// arrays: the same module is run on the server and in a browser, and the two
// sets of answers must be the same bit for bit (shared/terrain/terrain.test.js
// pins them in Node; tools/mars/equal.mjs runs them in headless browsers).
//
// The points are chosen to walk every part of the model: every work of the
// base's layout, the ground kept for building, each landmark's cliff and talus, crater
// fields, dunes or polygons, the edge of the fine elevation grid, the far
// country, and at Korolev the ice edge, its cliff, crevasses and the dome.
import { hasher } from './version.js';
import { sin, cos, atan, atan2, hypot, pow } from './math.js';
import { mulberry32, createNoise2D } from './noise.js';

/** The functions of math.js and the noise, away from any terrain: [values], for a digest of their bits. */
export function probeMath() {
  const out = [], rnd = mulberry32(20261126);
  for (let i = 0; i < 4000; i++) {
    const a = (rnd() - 0.5) * 2 * (i % 4 === 0 ? 60000 : i % 4 === 1 ? 40 : 3), b = (rnd() - 0.5) * 2 * (i % 3 === 0 ? 900 : 2), u = rnd(), e = 1 + 3.2 * rnd();
    out.push(sin(a), cos(a), atan(b), atan2(a, b), hypot(a, b), pow(u, e), pow(u, 1.7), pow(u, 4));
  }
  const noise = createNoise2D(mulberry32(7));
  for (let i = 0; i < 2000; i++) out.push(noise((rnd() - 0.5) * 400, (rnd() - 0.5) * 400));
  return Float64Array.from(out);
}

/** Where a site is asked: centres of 12 x 12 node blocks, and scattered single points. */
function places(model) {
  const f = model.field, rnd = mulberry32(model.site === 'korolev' ? 7331 : 2021), at = [];
  at.push([0, 0], [60, -40], [-150, 110], [330, 250], [520, -480]);
  // Every work of the layout: at a corner or an end of it (where its batter and its joins are), and a little off its middle.
  for (const w of model.layout?.works || []) {
    const pts = w.poly || w.pts || (w.c ? [w.c] : w.cones), p = pts[0], q = pts[pts.length >> 1];
    at.push([p[0], p[1]], [(p[0] + q[0]) / 2 + 1.3, (p[1] + q[1]) / 2 - 0.7]);
  }
  for (const fl of f.cfg.flats) at.push([fl.x, fl.z], [fl.x + fl.hx + 40, fl.z - fl.hz]);
  for (const b of f.cfg.buttes) at.push([b.x + 0.75 * b.r, b.z], [b.x - 1.2 * b.r, b.z + 0.6 * b.r], [b.x, b.z]);
  if (f.dLim > 0) at.push([f.dLim - 30, 400], [-(f.dLim - f.dBlend * 0.5), -900], [f.dLim + 200, f.dLim - 50]);
  for (let i = 0; i < 40; i++) { const r = 500 + 9000 * rnd() * rnd(), a = rnd() * 6.2831; at.push([cos(a) * r, sin(a) * r]); }
  for (let i = 0; i < 12; i++) at.push([(rnd() - 0.5) * 70000, (rnd() - 0.5) * 70000]);
  if (f.polar) {
    // Along the ice edge, a little outside it, on the cliff, on the crevassed lip, on the dome.
    for (let i = 0; i < 60 && at.length < 200; i++) {
      const a = rnd() * 6.2831, r = 300 + 6000 * rnd(), x = cos(a) * r, z = sin(a) * r, d = f.iceDist(x, z);
      if (d > -400 && d < 900) at.push([x, z]);
    }
    at.push([-13496, -24073], [-6000, -9000]);
  }
  return at;
}

/**
 * Asks the model. Returns { heights, materials, raw, stones, digest }:
 *   heights    Float32Array   lattice nodes, 12 x 12 at every place
 *   materials  Uint8Array     their materials (indices into MATERIALS)
 *   raw        Float64Array   the field itself at four cell sizes at every place, with eleven of its tags
 *   stones     Float64Array   x, y, z, radius of the obstacles round every fourth place
 *   between    Float64Array   heightAt() off the nodes
 */
export function probe(model) {
  const f = model.field, at = places(model), n = at.length;
  const heights = new Float32Array(n * 144), materials = new Uint8Array(n * 144), raw = [], stones = [], between = [];
  const TAGS = ['rock', 'talus', 'rim', 'fill', 'crev', 'apron', 'fall', 'bare', 'idist', 'rockN', 'maskN', 'dune', 'wk', 'lift'];
  at.forEach(([cx, cz], k) => {
    const gx0 = Math.round(cx * 4) - 6, gz0 = Math.round(cz * 4) - 6;
    const h = new Float32Array(144);
    materials.set(model.materials(gx0, gz0, 12, 12, undefined, h), k * 144);
    heights.set(h, k * 144);
    for (const c of [0.25, 1, 8, 128]) {
      raw.push(f.H(cx + 0.1, cz - 0.07, c));
      // (A tag that is not a number where the model left it unset is recorded as -9.)
      for (const t of TAGS) raw.push(f.tag[t] === f.tag[t] ? f.tag[t] : -9);
    }
    raw.push(f.slopeDeg(cx, cz), f.soilAt(cx, cz, 12, null), f.iceDist(cx, cz), f.flatAt(cx, cz), f.broad(cx, cz), f.steepAt(cx, cz), f.cementAt(cx, cz, f.iceDist(cx, cz)));
    between.push(model.heightAt(cx + 0.13, cz + 0.06), model.heightAt(cx - 0.21, cz + 0.2));
    if (k % 4 === 0) for (const r of model.obstacles(cx - 90, cz - 90, cx + 90, cz + 90, 0.5)) stones.push(r.x, r.y, r.z, r.radius);
  });
  const out = { heights, materials, raw: Float64Array.from(raw), stones: Float64Array.from(stones), between: Float64Array.from(between) };
  out.digest = digest(out);
  return out;
}

/** One line for a set of answers. */
export function digest(set) {
  const hs = hasher();
  for (const key of Object.keys(set).sort()) {
    const a = set[key];
    if (!a || !a.buffer) continue;
    hs.text(key).bytes(a instanceof Uint8Array ? a : littleEndian(a));
  }
  return hs.hex();
}
/** The bytes of a typed array as a little-endian machine holds them. */
function littleEndian(a) {
  const u8 = new Uint8Array(a.buffer, a.byteOffset, a.byteLength), probe = new Uint8Array(new Uint16Array([1]).buffer);
  if (probe[0] === 1) return u8;
  const out = new Uint8Array(u8.length), w = a.BYTES_PER_ELEMENT;
  for (let i = 0; i < u8.length; i += w) for (let k = 0; k < w; k++) out[i + k] = u8[i + w - 1 - k];
  return out;
}
