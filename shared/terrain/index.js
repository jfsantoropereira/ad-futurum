// One height and material model for a Mars site, for the browser and the
// server alike. No three.js, no DOM, nothing that differs between engines.
//
//   const data = await loadSite(siteId, read)          data.js; read = fetchReader('/mars/') or node.js's fileReader(dir)
//   const model = createTerrainModel(siteId, data)
//
//   model.heightAt(x, z)        the ground, metres above the site datum: the lattice surface
//                               (nodes a quarter of a metre apart, each square split along the
//                               diagonal from its (gx+1, gz) corner to its (gx, gz+1) corner)
//   model.node(gx, gz)          the height at lattice node (gx, gz), i.e. at (gx / 4, gz / 4) m
//   model.heights(gx0, gz0, nx, nz, out?)     Float32Array, row-major [j * nx + i]
//   model.materialAt(x, z)      what the ground is made of at the nearest node: one of MATERIALS
//   model.materials(gx0, gz0, nx, nz, out?)   Uint8Array of indices into MATERIALS, row-major
//   model.iceAt(x, z)           true where materialAt() says 'ice', at a hundredth of its cost
//   model.obstacles(x0, z0, x1, z1, minRadius = 0.8)   the stones a vehicle cannot drive over
//                               that reach into the box: [{ x, y, z, radius }]
//   model.version               a hash of the data files, the layout, the model's constants and
//                               its answers at a set of points
//   model.bounds                [x0, z0, x1, z1]: the playable square
//   model.provider()            the same as a terrain provider for the engine (shared/sim/terrain.js)
//   model.field                 the height field itself (field.js): H(x, z, cell) at any level
//                               of detail, and what the surface is painted from. The browser's
//                               patches and atlas are built from it.
//   model.stones                the scatter of every size (stones.js)
//   model.surfaceAt(x, z)       what worked ground lies on top at the nearest node: one of SURFACES
//                               ('floor', 'road', 'slab', 'heap', 'backfill' ...), or '' on natural ground
//   model.works                 the worked ground itself (works.js), or null
//   model.minerals              what the ground is made of by mineral, at any depth (minerals.js).
//                               Not part of the ground's version: it never changes a height or a material.
//   model.layout, model.meta, model.site, model.cell, model.size, model.lat, model.lon
//
// Same bits everywhere. A node's height is H(gx / 4, gz / 4, 0.25) rounded to
// a float (Math.fround): it is what the browser stores in its lattice and its
// atlas, and it is what the engine is told. H itself is whole arithmetic and
// the functions of math.js. Nothing depends on the order of calls: the caches
// here and in the field hold values that depend on their key alone.
//
// Materials. The ground is classed from the fields the surface shader paints
// with, read at the lattice node as the finest level of the drawing reads them
// (the painted soil value from the node's own slope, patchiness and tags):
//   ice            on the dome (inside its mapped edge)
//   rock           painted bedrock: soil value over 1.5 (cliff faces, ledges,
//                  outcrop, the rock band of a young crater's rim)
//   loose          talus and the rubble apron under cliffs; dune sand
//   ice_cemented   Korolev only: ground with pore ice at the surface, hard up to
//                  the ice edge and in patches on the plain beyond; never on the
//                  ground kept for building
//   dust           painted drift: soil value under 0.6 (dusty sheets, crater fill,
//                  the lee of crater walls)
//   regolith       everything else: crusted regolith
// and on the worked ground of the layout (works.js), whatever lay there before:
//   graded         graded planes, roads, platforms, aprons, the floor of a reactor pit
//   paved          sintered slabs
//   loose          banks, shield rings, heaps, backfilled trenches, fill slopes
// A cut face and a quarry floor are the natural material that lies there, read
// as level ground (a bank cut in regolith is not rock for being steep).
import { makeField, hash } from './field.js';
import { atan, hypot } from './math.js';
import { createStones } from './stones.js';
import { hasher } from './version.js';
import { STYLES, WILD_STYLES, SITE_CFG, PLAIN_CFG } from './sites.js';
import { TIERS } from './stones.js';
import { createWorks, SURFACES, SURFACE_MATERIAL, WORKS_REV, FILL_SLOPE, CUT_SLOPE, JOIN_SLOPE } from './works.js';
import { createMineralMap } from './minerals.js';

export { loadSite, fetchReader, LAYOUT_FORMAT } from './data.js';
export { makeField } from './field.js';
export { createStones, stoneRadius, stoneCentreY } from './stones.js';
export { createWorks, SURFACES } from './works.js';
export { createMineralMap, createSiteMineralMap } from './minerals.js';

/** Bump when the model's code changes the ground in a way its constants do not show. */
export const MODEL_REV = 2;
export const LATTICE_M = 0.25;
export const MATERIALS = ['dust', 'loose', 'regolith', 'ice_cemented', 'rock', 'ice', 'graded', 'paved'];
const DUST = 0, LOOSE = 1, REGOLITH = 2, ICE_CEMENTED = 3, ROCK = 4, ICE = 5;
const WORKED = SURFACE_MATERIAL.map((m) => (m ? MATERIALS.indexOf(m) : -1));
/** Stones under this radius are not obstacles to a vehicle; the engine's route planner uses the same figure. */
export const OBSTACLE_RADIUS_M = 0.8;

const LAT = LATTICE_M;
// Heights the model has worked out lately, by node: a point asked for its
// material needs its four neighbours, and the next point needs some of the same.
const MEMO_BITS = 16, MEMO = 1 << MEMO_BITS;

export function createTerrainModel(siteId, data) {
  const layout = data.layout || null;
  const works = layout ? createWorks(layout) : null;
  const field = makeField(siteId, data, works);
  const { H, tag, soilAt } = field;
  const stones = createStones(field);
  const minerals = createMineralMap(siteId, field, data.meta);
  const reach = Math.round(Math.min(field.dataLim, 40000));

  const memoX = new Int32Array(MEMO).fill(0x7fffffff), memoZ = new Int32Array(MEMO), memoH = new Float32Array(MEMO);
  function node(gx, gz) {
    const s = hash(gx, gz, 0x51ab) & (MEMO - 1);
    if (memoX[s] === gx && memoZ[s] === gz) return memoH[s];
    memoX[s] = gx; memoZ[s] = gz;
    const h = Math.fround(H(gx * LAT, gz * LAT, LAT));
    memoH[s] = h;
    return h;
  }
  function heightAt(x, z) {
    const gx = x / LAT, gz = z / LAT, ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
    const h00 = node(ix, iz);
    if (fx === 0 && fz === 0) return h00;
    const h10 = node(ix + 1, iz), h01 = node(ix, iz + 1);
    // Same diagonal as the drawn triangles: (i+1, j) to (i, j+1).
    if (fx + fz <= 1) return h00 + fx * (h10 - h00) + fz * (h01 - h00);
    const h11 = node(ix + 1, iz + 1);
    return h11 + (1 - fx) * (h01 - h11) + (1 - fz) * (h10 - h11);
  }

  // What a height sample leaves behind that the material is read from. Kept as floats, as the
  // browser's patches keep theirs: the classes are then the ones the finest level of the drawing paints.
  const TAGS = ['rock', 'talus', 'rim', 'fill', 'apron', 'bare', 'idist', 'rockN', 'maskN', 'dune', 'wk', 'lift'];
  const held = { rock: 0, talus: 0, rim: 0, fill: 0, crev: 0, apron: 0, fall: 0, bare: 0, idist: 0, rockN: NaN, maskN: NaN, dune: 0, wk: 0, lift: 0 };
  /**
   * The material at a node, from the slope of the lattice there (sx, sz) and
   * the tags its own height sample left in `t`.
   */
  function classify(x, z, sx, sz, t) {
    if (t.wk) {
      const m = WORKED[t.wk];
      if (m >= 0) return m;
      // A cut face or a quarry floor: what lay there, as level ground.
      sx = sz = 0;
    }
    if (t.idist > 0) return ICE;
    const soil = soilAt(x, z, atan(hypot(sx, sz)) * 57.2958, t);
    if (soil > 1.5) return ROCK;
    if (Math.max(t.talus, t.apron) > 0.5) return LOOSE;
    if (field.cementAt(x, z, t.idist) > 0.5) return ICE_CEMENTED;
    if (t.dune > 0.35) return LOOSE;
    return soil < 0.6 ? DUST : REGOLITH;
  }
  function materialCode(gx, gz) {
    const x = gx * LAT, z = gz * LAT;
    // The ice needs no height at all: a planner that only asks "is it ice" pays next to nothing on the dome.
    // (Unless something has been built on it: then the works decide.)
    if (field.iceDist(x, z) > 0 && !(works && works.occupied(x, z, x, z))) return ICE;
    const e = node(gx + 1, gz), w = node(gx - 1, gz), s = node(gx, gz + 1), n = node(gx, gz - 1);
    // The node itself last, and not from the memo: its tags are wanted, as floats (see materials()).
    H(x, z, LAT);
    for (let k = 0; k < TAGS.length; k++) held[TAGS[k]] = Math.fround(tag[TAGS[k]]);
    return classify(x, z, (e - w) / (2 * LAT), (s - n) / (2 * LAT), held);
  }
  const materialAt = (x, z) => MATERIALS[materialCode(Math.round(x / LAT), Math.round(z / LAT))];
  /** Whether materialAt(x, z) is 'ice', for a caller that asks nothing else: no height is worked out off the works. */
  const iceAt = (x, z) => {
    const px = Math.round(x / LAT) * LAT, pz = Math.round(z / LAT) * LAT;
    if (!(field.iceDist(px, pz) > 0)) return false;
    return works && works.occupied(px, pz, px, pz) ? materialCode(Math.round(x / LAT), Math.round(z / LAT)) === ICE : true;
  };
  /** What worked ground lies on top at the nearest node ('' on natural ground): finer than the material. */
  const surfaceAt = (x, z) => {
    if (!works) return '';
    H(Math.round(x / LAT) * LAT, Math.round(z / LAT) * LAT, LAT);
    return SURFACES[tag.wk];
  };

  function heights(gx0, gz0, nx, nz, out = new Float32Array(nx * nz)) {
    for (let j = 0; j < nz; j++) { const z = (gz0 + j) * LAT, row = j * nx; for (let i = 0; i < nx; i++) out[row + i] = H((gx0 + i) * LAT, z, LAT); }
    return out;
  }
  // One height sample a node, and a ring round the block, instead of five a node.
  let scratch = null, scratchN = 0;
  function materials(gx0, gz0, nx, nz, out = new Uint8Array(nx * nz), heightsOut = null) {
    const w = nx + 2, n = w * (nz + 2);
    if (scratchN < n) { scratchN = n; scratch = { h: new Float32Array(n), t: TAGS.map(() => new Float32Array(n)) }; }
    const hh = scratch.h, tt = scratch.t;
    for (let j = -1; j <= nz; j++) for (let i = -1; i <= nx; i++) {
      const o = (j + 1) * w + i + 1;
      hh[o] = H((gx0 + i) * LAT, (gz0 + j) * LAT, LAT);
      for (let k = 0; k < TAGS.length; k++) tt[k][o] = tag[TAGS[k]];
    }
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const o = (j + 1) * w + i + 1;
      for (let k = 0; k < TAGS.length; k++) held[TAGS[k]] = tt[k][o];
      out[j * nx + i] = classify((gx0 + i) * LAT, (gz0 + j) * LAT, (hh[o + 1] - hh[o - 1]) / (2 * LAT), (hh[o + w] - hh[o - w]) / (2 * LAT), held);
      if (heightsOut) heightsOut[j * nx + i] = hh[o];
    }
    return out;
  }

  let version = null;
  function makeVersion() {
    const hs = hasher().text('adf-terrain-model').int(MODEL_REV).text(siteId);
    // The elevation files as they are.
    for (const [name, bytes] of data.parts || []) if (!name.endsWith('-layout.json')) hs.text(name).bytes(bytes);
    // The worked ground: every number of it, in the order the file gives. (Not the file's bytes: its
    // lamps and notes are no part of the ground.)
    hs.text(JSON.stringify([layout ? layout.works : null, layout ? layout.clear : null, WORKS_REV, FILL_SLOPE, CUT_SLOPE, JOIN_SLOPE, SURFACES, SURFACE_MATERIAL]));
    hs.text(JSON.stringify([STYLES, WILD_STYLES, SITE_CFG[siteId] || PLAIN_CFG, TIERS, MATERIALS, OBSTACLE_RADIUS_M, LAT]));
    // The model's own answers at a few hundred nodes in six places: a change of
    // code that moves the ground shows here even if nobody remembered MODEL_REV.
    const flat = field.cfg.flats[0], butte = field.cfg.buttes[0];
    const at = [[0, 0], [640, -310], [-1900, 2300], flat ? [flat.x, flat.z] : [3000, 0], butte ? [butte.x + butte.r, butte.z] : [0, 3000], [field.polar ? 4500 : -5200, field.polar ? -9000 : 4100]];
    // ... and on the first works of the layout, of each kind.
    const seen = new Set();
    for (const w of layout ? layout.works : []) {
      if (seen.has(w.t + w.kind)) continue;
      seen.add(w.t + w.kind);
      const p = w.poly ? w.poly[0] : w.pts ? w.pts[0] : w.c || w.cones[0];
      at.push([p[0], p[1]]);
    }
    for (const [cx, cz] of at) {
      const gx0 = Math.round(cx / LAT) - 6, gz0 = Math.round(cz / LAT) - 6, hgt = new Float32Array(144), mat = materials(gx0, gz0, 12, 12, undefined, hgt);
      for (let i = 0; i < 144; i++) hs.number(hgt[i]).int(mat[i]);
    }
    const bx = butte ? butte.x : 0, bz = butte ? butte.z : 1200;
    for (const r of stones.obstacles(bx - 160, bz - 160, bx + 160, bz + 160, 0.5)) hs.number(r.x).number(r.y).number(r.z).number(r.radius);
    return `tm${MODEL_REV}-${hs.hex()}`;
  }

  const model = {
    site: siteId, meta: data.meta, layout, works, field, stones, minerals, cell: LAT, size: 2 * reach,
    bounds: [-reach, -reach, reach, reach], lat: data.meta.lat ?? 0, lon: data.meta.lon ?? 0,
    heightAt, node, heights, materialAt, materialCode, materials, iceAt, surfaceAt,
    obstacles: (x0, z0, x1, z1, minRadius = OBSTACLE_RADIUS_M, out = []) => stones.obstacles(x0, z0, x1, z1, minRadius, out),
    get version() { return version ?? (version = makeVersion()); },
    /** The model as the engine's terrain provider. The engine asks at lattice nodes and keeps what it is told. */
    provider() {
      return { name: 'terrain-model', version: model.version, bounds: model.bounds, lat: model.lat, lon: model.lon,
        heightAt, materialAt, iceAt, heights, materials, obstacles: model.obstacles, stones, materialNames: MATERIALS, minerals };
    },
  };
  return model;
}
