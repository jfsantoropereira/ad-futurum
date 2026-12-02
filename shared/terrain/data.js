// A site's data files, read and checked: the elevation grids and the layout
// (the ground graded under its buildings). The browser fetches them from
// /mars/, the server reads the same files from its own tree (node.js); both
// hand this module a `read(name)` that resolves to the file's bytes, or to
// { error } when it cannot be had.
//
//   {site}.json          n, spacing_m, lat, lon, optional detail grid and ice outline
//   {site}.bin           n x n int16 little-endian, metres
//   {site}-detail.bin    detail.n squared int16 little-endian, tenths of a metre
//   {site}-layout.json   the worked ground of the site's base, written by tools/mars/layout.mjs from
//                        content/season0/site-{site}.json; a site without one has only natural ground.
//                        { format: 'adf-terrain-layout/2',
//                          works: [ in any order; the model sorts them (works.js)
//                            { t: 'plane', id, kind: floor | plaza | apron | platform | slab, poly: [[x, z] x 3 or more, convex],
//                              plane: [x0, z0, h0, gx, gz], reach, dir? }       height h0 + gx (x - x0) + gz (z - z0)
//                            { t: 'road', id, kind: avenue | road, w, pts: [[x, z, y] ...], reach }
//                            { t: 'berm', id, pts: [[x, z] ...], h, base, ditch?: [side, depth, width] }
//                            { t: 'ring', id, c: [x, z], r, h, base, crest, gap?: [ux, uz, cos half angle] }
//                            { t: 'pit', id, kind: reactor | quarry, poly, floor, reach, ramp?: [x, z, ux, uz, y0, grade, half width] }
//                            { t: 'heap', id, kind: spoil | feed | tailings, cones: [[x, z, r, h] ...] }
//                            { t: 'trench', id, pts: [[x, z] ...], w, crown } ],
//                          clear: [[x, z, rot, hx, hz] ...]    placements' footprints: no stones, and the ice cliff keeps off
//                          lamps: [[x, y, z, range] ...] }     for the picture only: not part of the ground or its version
//                        reach = metres outside the outline within which the ground may be battered to it
export const LAYOUT_FORMAT = 'adf-terrain-layout/2';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const gridOk = (g) => g && Number.isInteger(g.n) && g.n >= 2 && g.n <= 8192 && finite(g.spacing_m) && g.spacing_m > 0;
const text = (bytes) => new TextDecoder().decode(bytes);

/** A reader for the browser: fetches from `base` (for example '/mars/'). */
export function fetchReader(base, fetchFn = (...a) => fetch(...a)) {
  return async (name) => {
    try {
      const r = await fetchFn(base + name);
      if (!r.ok) return { error: `HTTP ${r.status}` };
      return { bytes: new Uint8Array(await r.arrayBuffer()) };
    } catch (e) { return { error: e?.message || 'failed' }; }
  };
}

/** int16 little-endian samples as float32, times `scale`, whatever the byte order of the machine. */
function samples(bytes, scale) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = bytes.byteLength >> 1, out = new Float32Array(n);
  if (scale === 1) for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true);
  else for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / scale;
  return out;
}

const num = (list, n) => Array.isArray(list) && list.length >= n && list.every(finite);
const line = (pts, n) => Array.isArray(pts) && pts.length >= 2 && pts.every((p) => num(p, n));
const WORK_OK = {
  plane: (w) => line(w.poly, 2) && w.poly.length >= 3 && num(w.plane, 5) && w.plane.length === 5 && finite(w.reach) && w.reach >= 0 && w.reach <= 40,
  road: (w) => line(w.pts, 3) && finite(w.w) && w.w > 0 && finite(w.reach) && w.reach >= 0 && w.reach <= 40 && w.pts.length <= 4096,
  berm: (w) => line(w.pts, 2) && finite(w.h) && finite(w.base) && w.base > 1.2 && w.pts.length <= 4096 && (!w.ditch || num(w.ditch, 3)),
  ring: (w) => num(w.c, 2) && finite(w.r) && w.r > 0 && finite(w.h) && finite(w.base) && w.base > 1.2 && finite(w.crest) && (!w.gap || num(w.gap, 3)),
  pit: (w) => line(w.poly, 2) && w.poly.length >= 3 && finite(w.floor) && finite(w.reach) && w.reach >= 0 && w.reach <= 40 && (!w.ramp || num(w.ramp, 7)),
  heap: (w) => Array.isArray(w.cones) && w.cones.length > 0 && w.cones.length <= 4096 && w.cones.every((c) => num(c, 4) && c[2] > 0),
  trench: (w) => line(w.pts, 2) && finite(w.w) && w.w > 0 && finite(w.crown) && w.pts.length <= 4096,
};
function checkLayout(raw, name, problems) {
  let layout;
  try { layout = JSON.parse(text(raw)); } catch { problems.push(`${name}: not JSON`); return null; }
  if (!layout || layout.format !== LAYOUT_FORMAT || !Array.isArray(layout.works)) { problems.push(`${name}: not ${LAYOUT_FORMAT}`); return null; }
  // A work that is not what it should be is left out and named; the rest of the ground is still worked.
  const works = layout.works.filter((w, i) => {
    const ok = w && WORK_OK[w.t]?.(w);
    if (!ok) problems.push(`${name}: bad work ${w?.id ?? i}`);
    return ok;
  });
  const clear = (Array.isArray(layout.clear) ? layout.clear : []).filter((r) => num(r, 5) && r[3] > 0 && r[4] > 0);
  const lamps = (Array.isArray(layout.lamps) ? layout.lamps : []).filter((l) => num(l, 4));
  return { format: layout.format, works, clear, lamps };
}

/**
 * The site's data, checked. Anything wrong with a file (missing, wrong length,
 * metadata that does not describe it) drops that file and no more: without the
 * detail grid the site runs on MOLA, without MOLA on a level plain, without a
 * layout on ungraded ground, and `meta.problems` says which.
 *
 * Returns { meta, mola, detail, layout, parts }: `parts` are the files used,
 * [name, bytes] each: the terrain's version is a hash of them. opts.layout = false leaves the layout out
 * (the tool that writes the layout needs the ground as it was before grading).
 */
export async function loadSite(siteId, read, opts = {}) {
  const problems = [], parts = [];
  async function bytes(name, length) {
    const r = await read(name);
    if (!r || r.error || !r.bytes) { problems.push(`${name}: ${r?.error || 'failed'}`); return null; }
    if (length !== undefined && r.bytes.byteLength !== length) { problems.push(`${name}: ${r.bytes.byteLength} bytes, expected ${length}`); return null; }
    return r.bytes;
  }
  let meta = null;
  const metaBytes = await bytes(siteId + '.json');
  if (metaBytes) { try { meta = JSON.parse(text(metaBytes)); } catch { problems.push(`${siteId}.json: not JSON`); } }
  if (meta && (typeof meta !== 'object' || !gridOk(meta))) { problems.push(`${siteId}.json: bad grid size or spacing`); meta = null; }
  const raw = meta ? await bytes(siteId + '.bin', meta.n * meta.n * 2) : null;
  let layout = null;
  if (opts.layout !== false) {
    const r = await read(siteId + '-layout.json');
    // A site may have no layout: that is not a problem, only ungraded ground.
    if (r && r.bytes) { layout = checkLayout(r.bytes, siteId + '-layout.json', problems); if (layout) parts.push([siteId + '-layout.json', r.bytes]); }
  }
  if (!raw) {
    // No usable data: a level plain with the site's own relief on it, so the scene still works.
    const keep = meta && finite(meta.lat) && finite(meta.lon) ? { lat: meta.lat, lon: meta.lon } : {};
    return { meta: { site: siteId, n: 2, spacing_m: 100000, origin_elevation: 0, ...keep, problems }, mola: new Float32Array(4), detail: null, layout, parts };
  }
  parts.unshift([siteId + '.json', metaBytes], [siteId + '.bin', raw]);
  const mola = samples(raw, 1);
  let detail = null;
  if (meta.detail) {
    if (!gridOk(meta.detail) || meta.detail.n < 8) problems.push(`${siteId}.json: bad detail grid`);
    else {
      const d = await bytes(siteId + '-detail.bin', meta.detail.n * meta.detail.n * 2);
      if (d) { detail = samples(d, 10); parts.push([siteId + '-detail.bin', d]); }
    }
    if (!detail) meta = { ...meta, detail: undefined };
  }
  if (meta.ice) {
    const c = meta.ice.centre, rr = meta.ice.radii;
    const ok = Array.isArray(c) && c.length === 2 && c.every(finite) && Array.isArray(rr) && rr.length >= 8 && rr.every((v) => finite(v) && v > 0);
    if (!ok) { problems.push(`${siteId}.json: bad ice outline`); meta = { ...meta, ice: undefined }; }
  }
  if (problems.length) meta = { ...meta, problems };
  return { meta, mola, detail, layout, parts };
}
