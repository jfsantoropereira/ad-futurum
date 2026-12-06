// The ground of a site as machines have changed it: sparse differences from
// the terrain provider's surface on a quarter-metre lattice.
//
// A node holds [delta, dust, loose, level, kind, thick]:
//   delta   surface height minus the provider's (virgin) height, metres
//   dust    metres of dust in the column
//   loose   metres of loose regolith in the column (dumped, slumped or spread)
//   level   surface delta at which a graded or paved mark was made
//   kind    1 graded (cut or filled to a profile and compacted), 2 paved (sintered)
//   thick   slab thickness of a paved mark, metres
// Whatever lies under the dust and the loose regolith is the site's own
// material at that point (soil.js). A missing node is untouched ground.
//
// Every change is a bite: a dig strip, a tipped load, a grading pass, a paving
// pass. prepare(bite) works out the nodes a bite changes and the soil it moves
// without changing anything; merge() applies that. Two bites whose `reads`
// boxes are disjoint give the same ground in either order, which is what lets
// machines of a crew work side by side.
import {
  addOre, bulkDensityOf, defaultFractionsForMaterial, defaultOreForSoil, emptyOre,
  MINERAL_KEYS, normalizeFractions, oreFractions, oreFromVolume, sanitizeOre, takeOreShare,
} from './resources.js';
import { cutAs, GROUND, SINTER, soilDensity, volumeOf } from './sim/soil.js';

const NK = MINERAL_KEYS.length;
function sameFractions(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (let i = 0; i < NK; i++) {
    const k = MINERAL_KEYS[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
}
function blendTwoFractions(fA, volA, fB, volB) {
  if (!fA || !(volA > 1e-12)) return fB;
  if (!fB || !(volB > 1e-12)) return fA;
  if (sameFractions(fA, fB)) return fA;
  const mA = volA * bulkDensityOf(fA), mB = volB * bulkDensityOf(fB);
  const raw = {};
  for (let i = 0; i < NK; i++) {
    const k = MINERAL_KEYS[i];
    raw[k] = mA * fA[k] + mB * fB[k];
  }
  return normalizeFractions(raw);
}

export const CELL_M = 0.25;
export const TILE_CELLS = 32;
export const REPOSE_DEG = 34;
export const MAX_BITE_RADIUS_M = 2.5;
export const MAX_BITE_VOLUME_M3 = 0.5;
export const MAX_BITE_DEPTH_M = 0.35;
export const GRADED = 1, PAVED = 2;
const CELL_AREA = CELL_M ** 2;
const TAN = Math.tan(REPOSE_DEG * Math.PI / 180);
const MAX_SPREAD_M = 12;
const DUST_M = 0.15;
// Slump is worked out by relaxation. A bite may visit this many nodes doing
// it; soil it has not brought to rest by then stays a little steep until the
// next bite there carries on. It bounds what one bite can cost (about 3 ms).
export const MAX_RELAX_NODES = 300000;
const MAX_RELAX_PASSES = 120;
// A mark stands while the surface stays within this of where it was made.
const MARK_M = 0.02;
const EMPTY = 1e-9;
const neighbors = [[1, 0, TAN * CELL_M], [0, 1, TAN * CELL_M],
  [1, 1, TAN * CELL_M * Math.SQRT2], [-1, 1, TAN * CELL_M * Math.SQRT2]];
const tileKey = (tx, tz) => (tx + 32768) * 65536 + tz + 32768;
const groundRadius = (volume) => Math.max(CELL_M * 1.5, Math.cbrt(3 * volume / (Math.PI * TAN)));

export function biteBounds(bite) {
  const m = bite.spread_m ?? (bite.kind === 'dig'
    ? Math.max(bite.radius, CELL_M * 0.75) + bite.depth / TAN + 0.75
    : groundRadius(volumeOf(bite.soil)) * 1.8 + 0.75);
  // A strip runs from [x, z] to [x2, z2].
  const x2 = bite.x2 ?? bite.x, z2 = bite.z2 ?? bite.z;
  return [
    Math.floor((Math.min(bite.x, x2) - m) / CELL_M) * CELL_M, Math.floor((Math.min(bite.z, z2) - m) / CELL_M) * CELL_M,
    Math.ceil((Math.max(bite.x, x2) + m) / CELL_M) * CELL_M, Math.ceil((Math.max(bite.z, z2) + m) / CELL_M) * CELL_M,
  ];
}

// Depth below virgin ground a cut may reach at a point of its rectangle under
// the old ramp rule: a ramp falling from the entry side at the given grade,
// measured from the virgin surface. `ramp` is [side, grade]; sides 0 to 3
// enter at x0 (driving +x), x1, z0, z1. Kept for bites stored before the ramp
// was measured from the height at the lane's mouth (ramp[2] === 1).
export function rampDepth(bite, x, z) {
  if (!bite.ramp || !bite.rect) return Infinity;
  const [side, grade] = bite.ramp, rect = bite.rect;
  const run = side === 0 ? x - rect[0] : side === 1 ? rect[2] - x : side === 2 ? z - rect[1] : rect[3] - z;
  return grade * Math.max(0, run);
}

const baseRegolith = () => 'regolith';
// Counts every change to any ground, so a lookup can keep the tile it last
// found for as long as nothing anywhere has changed.
let mutations = 0;
const nodeOf = (v) => Math.round(v / CELL_M);

/** What lies at the surface of a node with layers `cell` (see layersAt) over the site's own `base` material. */
export function surfaceMaterial(base, cell) {
  if (cell[4] && Math.abs(cell[0] - cell[3]) <= MARK_M) return cell[4] === PAVED ? 'paved' : 'graded';
  if (cell[1] > 1e-8) return 'dust';
  // Soil on a slab or on rock is loose, and so is anything else a machine has put down.
  if ((cell[2] ?? 0) > 1e-8 || cell[4] === PAVED || !GROUND[base].soil && cell[0] > 1e-8) return 'loose';
  // Under a dust cover that has been taken away lies the crust.
  return base === 'dust' ? 'regolith' : base;
}

/**
 * `terrain` is a lattice from sim/terrain.js ({node(gx, gz), material(gx, gz)}),
 * or for a test a height function of (x, z) with an optional material function.
 */
export function createGround(terrain, baseMaterial = baseRegolith, seed = [], parent = null) {
  const source = typeof terrain === 'function'
    ? { node: (gx, gz) => terrain(gx * CELL_M, gz * CELL_M), material: (gx, gz) => baseMaterial(gx * CELL_M, gz * CELL_M) }
    : terrain;
  const virgin = source.node, materialOf = source.material;
  const minerals = source.minerals && typeof source.minerals.sampleAt === 'function' ? source.minerals : null;
  const tiles = new Map();
  const listeners = new Set();
  const tileAt = (tx, tz) => {
    const found = tiles.get(tileKey(tx, tz));
    return found !== undefined ? found : parent?.tileAt(tx, tz);
  };
  // Lookups come in runs over the same tile: a machine's wheels, a lane, a window.
  let lastTx = NaN, lastTz = NaN, lastTile, lastStamp = -1;
  const layers = (gx, gz) => {
    const tx = Math.floor(gx / TILE_CELLS), tz = Math.floor(gz / TILE_CELLS);
    if (tx !== lastTx || tz !== lastTz || lastStamp !== mutations) {
      lastTile = tileAt(tx, tz);
      lastTx = tx;
      lastTz = tz;
      lastStamp = mutations;
    }
    return lastTile?.cells.get((gz - tz * TILE_CELLS) * TILE_CELLS + gx - tx * TILE_CELLS);
  };
  const spoilAtNode = (gx, gz) => {
    const tx = Math.floor(gx / TILE_CELLS), tz = Math.floor(gz / TILE_CELLS);
    const tile = tx === lastTx && tz === lastTz && lastStamp === mutations ? lastTile : tileAt(tx, tz);
    return tile?.spoil?.get((gz - tz * TILE_CELLS) * TILE_CELLS + gx - tx * TILE_CELLS) ?? null;
  };
  const node = (gx, gz) => virgin(gx, gz) + (layers(gx, gz)?.[0] ?? 0);
  function interpolate(x, z, nodeAt) {
    const gx = x / CELL_M, gz = z / CELL_M;
    const ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
    const h10 = nodeAt(ix + 1, iz), h01 = nodeAt(ix, iz + 1);
    if (fx + fz <= 1) {
      const h00 = nodeAt(ix, iz);
      return h00 + fx * (h10 - h00) + fz * (h01 - h00);
    }
    const h11 = nodeAt(ix + 1, iz + 1);
    return h11 + (1 - fx) * (h01 - h11) + (1 - fz) * (h10 - h11);
  }

  const heightAt = (x, z) => interpolate(x, z, node);
  const virginHeightAt = (x, z) => interpolate(x, z, virgin);

  /** What lies at the surface: a mark if its surface still stands, else dust, loose soil, or the site's own material. */
  function materialAt(x, z) {
    const gx = nodeOf(x), gz = nodeOf(z);
    const base = materialOf(gx, gz), cell = layers(gx, gz);
    return cell ? surfaceMaterial(base, cell) : base;
  }

  /** Recorded spoil mineral fractions at (x, z), or null if no dumped/placed spoil lies there. */
  function spoilAt(x, z) {
    const gx = nodeOf(x), gz = nodeOf(z);
    const cell = layers(gx, gz);
    if (!cell || cell[1] + (cell[2] ?? 0) <= 1e-8) return null;
    const f = spoilAtNode(gx, gz);
    return f ? { ...f } : null;
  }

  function replace({ tx, tz, cells, loose, surface, spoil }) {
    const data = new Map();
    for (let i = 0; i < cells.length; i += 3) data.set(cells[i], [cells[i + 1], cells[i + 2]]);
    for (let i = 0; i < (loose?.length ?? 0); i += 2) data.get(loose[i])[2] = loose[i + 1];
    for (let i = 0; i < (surface?.length ?? 0); i += 4) {
      const cell = data.get(surface[i]);
      cell[2] ??= 0;
      cell[3] = surface[i + 1];
      cell[4] = surface[i + 2];
      cell[5] = surface[i + 3];
    }
    let spoilMap;
    if (spoil?.length) {
      spoilMap = new Map();
      const stride = 1 + NK;
      for (let i = 0; i < spoil.length; i += stride) {
        const idx = spoil[i], frac = {};
        for (let k = 0; k < NK; k++) frac[MINERAL_KEYS[k]] = spoil[i + 1 + k];
        spoilMap.set(idx, normalizeFractions(frac));
      }
    }
    tiles.set(tileKey(tx, tz), spoilMap?.size ? { tx, tz, cells: data, spoil: spoilMap } : { tx, tz, cells: data });
    mutations++;
  }
  for (const tile of seed) replace(tile);

  function editedIn([x0, z0, x1, z1]) {
    const width = TILE_CELLS * CELL_M;
    for (let tx = Math.floor(x0 / width); tx <= Math.floor(x1 / width); tx++) {
      for (let tz = Math.floor(z0 / width); tz <= Math.floor(z1 / width); tz++) {
        if (tileAt(tx, tz)?.cells.size) return true;
      }
    }
    return false;
  }

  const editedAt = (x, z, radius) => editedIn([x - radius, z - radius, x + radius, z + radius]);

  /** Fill in `spread_m`, the half-width of everything the bite may disturb. */
  function spread(bite) {
    if (bite.spread_m || bite.legacyPhysics || bite.legacy) return bite;
    if (bite.kind === 'pave') {
      bite.spread_m = Math.ceil((bite.radius + 2 * CELL_M) * 100) / 100;
      return bite;
    }
    let relief = 0;
    const strip = bite.x2 !== undefined;
    for (const f of strip ? [0, 0.25, 0.5, 0.75, 1] : [0]) {
      const x = bite.x + f * ((bite.x2 ?? bite.x) - bite.x), z = bite.z + f * ((bite.z2 ?? bite.z) - bite.z);
      const level = heightAt(x, z), virginLevel = virginHeightAt(x, z);
      relief = Math.max(relief, bite.kind === 'dump' ? level - virginLevel : virginLevel - level);
    }
    const m = bite.kind === 'dump' ? relief / TAN + 2 * groundRadius(volumeOf(bite.soil)) + 0.75
      : Math.max(bite.radius, CELL_M * 0.75) + (bite.depth + Math.max(0, relief)) / TAN + 0.75;
    bite.spread_m = Math.min(MAX_SPREAD_M, Math.ceil(m * 100) / 100);
    return bite;
  }

  // ---- A window of nodes a bite works on ------------------------------------
  function open(bite) {
    const [minX, minZ, maxX, maxZ] = biteBounds(bite);
    const gx0 = nodeOf(minX), gz0 = nodeOf(minZ);
    const w = nodeOf(maxX) - gx0 + 1, h = nodeOf(maxZ) - gz0 + 1, count = w * h;
    const win = {
      gx0, gz0, w, h, count, bounds: [minX, minZ, maxX, maxZ],
      base: new Float64Array(count), delta: new Float64Array(count), dust: new Float64Array(count),
      loose: new Float64Array(count), dustBase: new Float64Array(count),
      // The lowest delta a node may be taken to, and the steepest face its own material stands at.
      floor: new Float64Array(count), hold: new Float64Array(count),
      level: new Float64Array(count), kind: new Uint8Array(count), thick: new Float64Array(count),
      baseMat: new Array(count), spoil: new Array(count), originalSpoil: new Array(count),
      original: new Array(count), work: count,
      // Box of nodes whose values the result depends on, in window indices.
      r0: w, r1: -1, s0: h, s1: -1,
    };
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const o = j * w + i, gx = gx0 + i, gz = gz0 + j;
      const material = materialOf(gx, gz), props = GROUND[material];
      win.base[o] = virgin(gx, gz);
      win.baseMat[o] = material;
      const cell = win.original[o] = layers(gx, gz);
      win.originalSpoil[o] = win.spoil[o] = cell ? spoilAtNode(gx, gz) : null;
      win.dustBase[o] = material === 'dust' ? DUST_M : 0;
      win.floor[o] = props.soil ? -Infinity : 0;
      win.hold[o] = material === 'dust' ? GROUND.regolith.hold : props.hold;
      if (cell) {
        win.delta[o] = cell[0];
        win.dust[o] = cell[1];
        win.loose[o] = cell[2] ?? 0;
        if (cell[4]) {
          win.level[o] = cell[3];
          win.kind[o] = cell[4];
          win.thick[o] = cell[5] ?? 0;
          if (cell[4] === PAVED) win.floor[o] = Math.max(win.floor[o], cell[3]);
        }
      } else win.dust[o] = win.dustBase[o];
    }
    return win;
  }

  const touch = (win, i, j) => {
    if (i < win.r0) win.r0 = i;
    if (i > win.r1) win.r1 = i;
    if (j < win.s0) win.s0 = j;
    if (j > win.s1) win.s1 = j;
  };

  function sampleNativeFractions(win, o, depth_m, material) {
    if (!minerals) return defaultFractionsForMaterial(material);
    const i = o % win.w, j = (o - i) / win.w;
    return minerals.sampleAt((win.gx0 + i) * CELL_M, (win.gz0 + j) * CELL_M, depth_m, material).fractions;
  }

  function blendSpoil(win, o, prevSurf, addedFrac, addedVol) {
    if (!(prevSurf > 1e-8)) return addedFrac;
    const existing = win.spoil[o] ?? sampleNativeFractions(win, o, 0, win.dust[o] > 1e-8 ? 'dust' : 'loose');
    return blendTwoFractions(existing, prevSurf, addedFrac, addedVol);
  }

  /** Take `amount` off the top of a node: dust first, then loose soil, then the ground itself. Returns the dust taken. */
  function take(win, o, amount) {
    const fine = Math.min(win.dust[o], amount);
    win.delta[o] -= amount;
    win.dust[o] -= fine;
    win.loose[o] = Math.max(0, win.loose[o] - (amount - fine));
    if (win.dust[o] + win.loose[o] <= 1e-8) win.spoil[o] = null;
    return fine;
  }

  /** Like take(), and also computes exact mineral ore removed layer by layer (spoil/dust, loose, native). */
  function takeWithOre(win, o, amount) {
    const deltaBefore = win.delta[o];
    const spoilFrac = win.spoil[o];
    const fine = Math.min(win.dust[o], amount);
    const rem = amount - fine;
    const looseTaken = Math.min(win.loose[o], rem);
    const nativeTaken = rem - looseTaken;
    let ore = emptyOre();
    if (spoilFrac) {
      if (fine + looseTaken > 1e-12) {
        ore = addOre(ore, oreFromVolume((fine + looseTaken) * CELL_AREA, spoilFrac));
      }
    } else {
      if (fine > 1e-12) {
        ore = addOre(ore, oreFromVolume(fine * CELL_AREA, sampleNativeFractions(win, o, 0, 'dust')));
      }
      if (looseTaken > 1e-12) {
        ore = addOre(ore, oreFromVolume(looseTaken * CELL_AREA, sampleNativeFractions(win, o, Math.max(0, -(deltaBefore - fine)), 'loose')));
      }
    }
    if (nativeTaken > 1e-12) {
      const deltaNativeTop = deltaBefore - fine - looseTaken;
      const midDepth = Math.max(0, -deltaNativeTop) + nativeTaken / 2;
      const nativeMat = win.baseMat[o] === 'dust' ? 'regolith' : win.baseMat[o];
      ore = addOre(ore, oreFromVolume(nativeTaken * CELL_AREA, sampleNativeFractions(win, o, midDepth, nativeMat)));
    }
    win.delta[o] -= amount;
    win.dust[o] -= fine;
    win.loose[o] = Math.max(0, win.loose[o] - rem);
    if (win.dust[o] + win.loose[o] <= 1e-8) win.spoil[o] = null;
    return { fine, ore };
  }

  // Soil comes to rest. Each pass looks only at the nodes around those the last
  // pass moved: a pair of nodes that was at rest and has not changed is still at
  // rest. A node with dust or loose soil on it sheds down to the angle of
  // repose; bare ground sheds only down to the face its material stands at.
  function relax(win, i0, i1, j0, j1) {
    const { w, h, base, delta, dust, loose, floor, hold } = win;
    let visited = 0;
    for (let pass = 0; pass < MAX_RELAX_PASSES && i1 >= i0 && visited < MAX_RELAX_NODES; pass++) {
      let moved = 0;
      const rev = pass & 1;
      const a0 = Math.max(0, i0 - 1), a1 = Math.min(w - 1, i1 + 1), b0 = Math.max(0, j0 - 1), b1 = Math.min(h - 1, j1 + 1);
      visited += (a1 - a0 + 1) * (b1 - b0 + 1);
      touch(win, Math.max(0, a0 - 1), b0);
      touch(win, Math.min(w - 1, a1 + 1), Math.min(h - 1, b1 + 1));
      i0 = w; i1 = -1; j0 = h; j1 = -1;
      for (let jj = b0; jj <= b1; jj++) {
        const j = rev ? b1 - (jj - b0) : jj;
        for (let ii = a0; ii <= a1; ii++) {
          const i = rev ? a1 - (ii - a0) : ii, o = j * w + i;
          for (let n = 0; n < 4; n++) {
            const dx = n === 3 ? -1 : n === 1 ? 0 : 1, dz = n === 0 ? 0 : 1;
            const i2 = i + dx, j2 = j + dz;
            if (i2 < 0 || i2 >= w || j2 >= h) continue;
            const o2 = j2 * w + i2;
            if (delta[o] === 0 && delta[o2] === 0) continue;
            const native = base[o] - base[o2], diff = native + (delta[o] - delta[o2]);
            const a = diff > 0 ? o : o2, b = diff > 0 ? o2 : o;
            const run = n < 2 ? CELL_M : CELL_M * Math.SQRT2;
            const stands = (dust[a] + loose[a] > EMPTY ? TAN : hold[a]) * run;
            const limit = Math.max(stands, diff > 0 ? native : -native);
            const amount = Math.min((Math.abs(diff) - limit) * 0.5, delta[a] - floor[a]);
            if (!(amount > 0)) continue;
            const spoilA = win.spoil[a], spoilB = win.spoil[b];
            const surfB = dust[b] + loose[b];
            let movedFrac = null;
            if (spoilA || spoilB) {
              const surfA = dust[a] + loose[a];
              const fromSpoil = spoilA ? Math.min(surfA, amount) : 0;
              const fromNative = amount - fromSpoil;
              if (spoilA && !(fromNative > 1e-12)) {
                movedFrac = spoilA;
              } else {
                const nativeMat = win.baseMat[a] === 'dust' ? (dust[a] > 1e-8 ? 'dust' : 'regolith') : win.baseMat[a];
                const nativeFrac = sampleNativeFractions(win, a, Math.max(0, -(delta[a] - fromSpoil) + fromNative / 2), nativeMat);
                movedFrac = fromSpoil > 1e-12 ? blendTwoFractions(spoilA, fromSpoil, nativeFrac, fromNative) : nativeFrac;
              }
            }
            const fine = take(win, a, amount);
            if (movedFrac) win.spoil[b] = blendSpoil(win, b, surfB, movedFrac, amount);
            delta[b] += amount;
            dust[b] += fine;
            loose[b] += amount - fine;
            if (amount > moved) moved = amount;
            const lo = i < i2 ? i : i2, hi = i < i2 ? i2 : i;
            if (lo < i0) i0 = lo;
            if (hi > i1) i1 = hi;
            if (j < j0) j0 = j;
            if (j2 > j1) j1 = j2;
          }
        }
      }
      if (moved < 2e-5) break;
    }
    win.work += 4 * visited;
  }

  // Nodes that changed, as whole replacement tiles for commit() and as a list
  // [tx, tz, index, cell or null] for merge(). A graded mark is dropped where
  // the surface has left it.
  function close(win, result) {
    const { gx0, gz0, w, h, delta, dust, loose, dustBase, level, kind, thick, original, spoil: winSpoil, originalSpoil } = win;
    const cells = [], spoil = [];
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const o = j * w + i, cell = original[o];
      if (kind[o] === GRADED && Math.abs(delta[o] - level[o]) > MARK_M) kind[o] = 0;
      if (dust[o] + loose[o] <= 1e-8) winSpoil[o] = null;
      const cellChanged = !(delta[o] === (cell?.[0] ?? 0) && dust[o] === (cell?.[1] ?? dustBase[o]) && loose[o] === (cell?.[2] ?? 0) &&
        kind[o] === (cell?.[4] ?? 0) && (!kind[o] || level[o] === cell[3] && thick[o] === (cell[5] ?? 0)));
      const spoilChanged = !sameFractions(winSpoil[o], originalSpoil[o]);
      if (!cellChanged && !spoilChanged) continue;
      const gx = gx0 + i, gz = gz0 + j;
      const tx = Math.floor(gx / TILE_CELLS), tz = Math.floor(gz / TILE_CELLS);
      const idx = (gz - tz * TILE_CELLS) * TILE_CELLS + gx - tx * TILE_CELLS;
      if (cellChanged) {
        const blank = delta[o] === 0 && dust[o] === dustBase[o] && loose[o] === 0 && !kind[o];
        const data = blank ? null : kind[o] ? [delta[o], dust[o], loose[o], level[o], kind[o], thick[o]]
          : loose[o] ? [delta[o], dust[o], loose[o]] : [delta[o], dust[o]];
        cells.push(tx, tz, idx, data);
      }
      if (spoilChanged) spoil.push(tx, tz, idx, winSpoil[o]);
      touch(win, i, j);
    }
    const reads = win.r1 < win.r0 ? null : [
      (gx0 + Math.max(0, win.r0 - 1)) * CELL_M, (gz0 + Math.max(0, win.s0 - 1)) * CELL_M,
      (gx0 + Math.min(w - 1, win.r1 + 1)) * CELL_M, (gz0 + Math.min(h - 1, win.s1 + 1)) * CELL_M,
    ];
    return { cells, ...(spoil.length && { spoil }), bounds: win.bounds, reads: reads ?? win.bounds, work: win.work, ...result };
  }
  const nothing = (win, extra) => ({ cells: [], soil: [0, 0], volume_m3: 0, bounds: win.bounds, reads: win.bounds, work: win.work, ...extra });

  // ---- Dig: a trough along a strip, or a disc -------------------------------
  function digBite(bite) {
    const win = open(bite), { gx0, gz0, w, h, base, delta, floor } = win;
    const radius = Math.max(bite.radius, CELL_M * 0.75), rect = bite.rect;
    const ax = (bite.x2 ?? bite.x) - bite.x, az = (bite.z2 ?? bite.z) - bite.z, along = ax * ax + az * az;
    // The ramp: no node is cut below a plane falling at `grade` from the virgin
    // height at the point of the entry edge straight out from it.
    const ramp = rect && bite.ramp, side = ramp?.[0], grade = ramp?.[1];
    const mouth = ramp && new Float64Array(side < 2 ? h : w).fill(NaN);
    const mouthAt = (i, j) => {
      const k = side < 2 ? j : i;
      if (mouth[k] !== mouth[k]) {
        mouth[k] = side < 2 ? virginHeightAt(side === 0 ? rect[0] : rect[2], (gz0 + j) * CELL_M)
          : virginHeightAt((gx0 + i) * CELL_M, side === 2 ? rect[1] : rect[3]);
      }
      return mouth[k];
    };
    const cuts = [];
    let total = 0, i0 = w, i1 = -1, j0 = h, j1 = -1;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const o = j * w + i, x = (gx0 + i) * CELL_M, z = (gz0 + j) * CELL_M;
      const f = along ? Math.max(0, Math.min(1, ((x - bite.x) * ax + (z - bite.z) * az) / along)) : 0;
      const d = Math.hypot(x - bite.x - f * ax, z - bite.z - f * az);
      if (d >= radius) continue;
      if (rect && (x < rect[0] || z < rect[1] || x > rect[2] || z > rect[3])) continue;
      // The result depends on every node looked at, cut or not.
      touch(win, i, j);
      let target = bite.height_m === undefined ? base[o] - (bite.target_depth_m ?? Infinity) : Math.max(base[o] - 2, bite.height_m);
      if (ramp) {
        const run = side === 0 ? x - rect[0] : side === 1 ? rect[2] - x : side === 2 ? z - rect[1] : rect[3] - z;
        target = Math.max(target, mouthAt(i, j) - grade * Math.max(0, run));
      }
      const amount = Math.min(bite.depth * (1 - (d / radius) ** 2), base[o] + delta[o] - target, delta[o] - floor[o]);
      if (!(amount > 1e-8)) continue;
      cuts.push(o, amount);
      total += amount;
      if (i < i0) i0 = i;
      if (i > i1) i1 = i;
      if (j < j0) j0 = j;
      if (j > j1) j1 = j;
    }
    if (!(total > 0)) return nothing(win);
    const scale = Math.min(1, (bite.cap_m3 ?? Infinity) / (total * CELL_AREA));
    const soil = [0, 0];
    let ore = emptyOre();
    for (let n = 0; n < cuts.length; n += 2) {
      const taken = cuts[n + 1] * scale;
      const { fine, ore: nodeOre } = takeWithOre(win, cuts[n], taken);
      soil[0] += fine * CELL_AREA;
      soil[1] += (taken - fine) * CELL_AREA;
      ore = addOre(ore, nodeOre);
    }
    touch(win, i0, j0);
    touch(win, i1, j1);
    relax(win, i0, i1, j0, j1);
    const vol = volumeOf(soil), cleanOre = vol > 0 ? sanitizeOre(ore) : null;
    return close(win, { soil, volume_m3: vol, ...(cleanOre && { ore: cleanOre }) });
  }

  // ---- Dump: raise the surface to a cone at repose ---------------------------
  // The crown's height is solved from the volume offered and may not pass
  // `top_m`. The cone never reaches the window's rim: what does not fit stays
  // with whoever offered it.
  function dumpBite(bite) {
    const win = open(bite), { gx0, gz0, w, h, count, base, delta, dust, loose } = win;
    const distances = new Float64Array(count);
    let lo = Infinity, hi = Infinity;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const o = j * w + i;
      distances[o] = TAN * Math.hypot((gx0 + i) * CELL_M - bite.x, (gz0 + j) * CELL_M - bite.z);
      const crown = base[o] + delta[o] + distances[o];
      if (crown < lo) lo = crown;
      if ((!i || !j || i === w - 1 || j === h - 1) && crown < hi) hi = crown;
    }
    if (bite.top_m !== undefined && bite.top_m < hi) hi = bite.top_m;
    const offered = volumeOf(bite.soil);
    const volumeAt = (crown) => {
      let sum = 0;
      for (let o = 0; o < count; o++) {
        const rise = crown - distances[o] - (base[o] + delta[o]);
        if (rise > 0) sum += rise;
      }
      return sum * CELL_AREA;
    };
    win.work += 36 * count;
    if (!(hi > lo)) return nothing(win);
    const capacity = volumeAt(hi);
    // One cell's worth of height per unit volume bounds the root from above.
    hi = Math.min(hi, lo + offered / CELL_AREA);
    const placed = Math.min(offered, capacity);
    if (!(placed > 1e-9)) return nothing(win);
    for (let n = 0; n < 33; n++) {
      const mid = (lo + hi) / 2;
      if (volumeAt(mid) < placed) lo = mid;
      else hi = mid;
    }
    const crown = (lo + hi) / 2, scale = placed / volumeAt(crown), fine = bite.soil[0] / offered;
    const offeredOre = sanitizeOre(bite.ore) ?? (minerals ? sanitizeOre(defaultOreForSoil(bite.soil)) : null);
    const placedRatio = placed >= offered - 1e-12 ? 1 : placed / offered;
    const placedOre = offeredOre ? sanitizeOre(takeOreShare(offeredOre, placedRatio).taken) : null;
    const dumpedFractions = placedOre ? oreFractions(placedOre) : null;
    for (let o = 0; o < count; o++) {
      const amount = Math.max(0, crown - distances[o] - (base[o] + delta[o])) * scale;
      if (!(amount > 0)) continue;
      if (dumpedFractions) win.spoil[o] = blendSpoil(win, o, dust[o] + loose[o], dumpedFractions, amount);
      delta[o] += amount;
      dust[o] += amount * fine;
      loose[o] += amount * (1 - fine);
    }
    // The whole window decides where the crown comes to.
    touch(win, 0, 0);
    touch(win, w - 1, h - 1);
    const soil = [placed * fine, placed - placed * fine];
    return close(win, { soil, volume_m3: placed, ...(placedOre && { ore: placedOre }) });
  }

  // Nodes of a lane: a strip `radius` either side of the line from [x, z] to
  // [x2, z2], in rows across the direction of travel, nearest the start first.
  function lane(win, bite) {
    const { gx0, gz0, w, h } = win;
    const ax = bite.x2 - bite.x, az = bite.z2 - bite.z, length = Math.hypot(ax, az), ux = ax / length, uz = az / length;
    const rows = Array.from({ length: Math.floor(length / CELL_M + 1e-6) + 1 }, () => []);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const dx = (gx0 + i) * CELL_M - bite.x, dz = (gz0 + j) * CELL_M - bite.z;
      const s = dx * ux + dz * uz, c = dz * ux - dx * uz;
      if (s < -1e-6 || s > length + 1e-6 || c < -bite.radius - 1e-6 || c >= bite.radius - 1e-6) continue;
      rows[Math.max(0, Math.min(rows.length - 1, Math.floor(s / CELL_M + 1e-6)))].push(j * w + i);
      // The result depends on every node of the lane, changed or not.
      touch(win, i, j);
    }
    return rows;
  }

  // ---- Grade: one pass of a blade along a lane, to a plane ------------------
  // `plane` is [x0, z0, h0, sx, sz]: the target height at [x, z] is
  // h0 + sx (x - x0) + sz (z - z0). Going along the lane, ground more than
  // `tol` above the target is cut down towards it, by `depth` at most, into
  // what the machine carries; ground more than `tol` below it is filled from
  // what the machine carries, while that lasts. `carry` is the hopper's soil
  // when the pass begins and `room` what it can still take.
  function gradeBite(bite) {
    const win = open(bite), { gx0, gz0, w, base, delta, dust, loose, floor, level, kind } = win;
    const [px, pz, h0, sx, sz] = bite.plane, tol = bite.tol;
    const rows = lane(win, bite);
    const carry = [bite.carry[0], bite.carry[1]];
    const trackSpoil = Boolean(bite.carry_ore || minerals);
    let carryOre = sanitizeOre(bite.carry_ore)
      ?? (volumeOf(bite.carry) > 0 ? sanitizeOre(defaultOreForSoil(bite.carry)) : null)
      ?? emptyOre();
    let room = bite.room, cut = 0, fill = 0, i0 = w, i1 = -1, j0 = win.h, j1 = -1;
    const targetAt = (o) => {
      const i = o % w, j = (o - i) / w;
      return h0 + sx * ((gx0 + i) * CELL_M - px) + sz * ((gz0 + j) * CELL_M - pz);
    };
    const mark = (o) => {
      const i = o % w, j = (o - i) / w;
      if (i < i0) i0 = i;
      if (i > i1) i1 = i;
      if (j < j0) j0 = j;
      if (j > j1) j1 = j;
    };
    // The share of the soil carried that is still aboard after every fill of the pass:
    // what a fill takes, it takes from the whole load, so the cost in the load goes with it.
    let carryRetained = 1;
    for (const row of rows) {
      let high = 0, low = 0;
      for (const o of row) {
        const over = base[o] + delta[o] - targetAt(o);
        if (over > tol) high += Math.min(over, bite.depth, delta[o] - floor[o]);
        else if (over < -tol) low -= over;
      }
      if (high > 1e-9) {
        const share = Math.min(1, room / (high * CELL_AREA));
        for (const o of row) {
          const over = base[o] + delta[o] - targetAt(o);
          if (!(over > tol)) continue;
          const amount = Math.min(over, bite.depth, delta[o] - floor[o]) * share;
          if (!(amount > 1e-9)) continue;
          const { fine, ore: nodeOre } = takeWithOre(win, o, amount);
          carry[0] += fine * CELL_AREA;
          carry[1] += (amount - fine) * CELL_AREA;
          carryOre = addOre(carryOre, nodeOre);
          room -= amount * CELL_AREA;
          cut += amount * CELL_AREA;
          mark(o);
        }
      }
      const held = carry[0] + carry[1];
      if (low > 1e-9 && held > 1e-9) {
        const share = Math.min(1, held / (low * CELL_AREA)), fine = carry[0] / held;
        const used = Math.min(held, low * CELL_AREA * share);
        const fillShare = used >= held - 1e-12 ? 1 : used / held;
        const { taken: fillOre, remaining: remOre } = takeOreShare(carryOre, fillShare);
        const fillFractions = trackSpoil ? oreFractions(fillOre) : null;
        carryOre = remOre;
        for (const o of row) {
          const under = targetAt(o) - (base[o] + delta[o]);
          if (!(under > tol)) continue;
          const amount = under * share;
          if (fillFractions) win.spoil[o] = blendSpoil(win, o, dust[o] + loose[o], fillFractions, amount);
          delta[o] += amount;
          dust[o] += amount * fine;
          loose[o] += amount * (1 - fine);
          fill += amount * CELL_AREA;
          mark(o);
        }
        carry[0] -= used * fine;
        carry[1] -= used * (1 - fine);
        room += used;
        carryRetained *= 1 - used / held;
      }
    }
    win.work += 8 * rows.length * (rows[0]?.length ?? 1);
    if (i1 >= i0) {
      touch(win, i0, j0);
      touch(win, i1, j1);
      relax(win, i0, i1, j0, j1);
    }
    // Ground left on the profile is compacted by the pass: it becomes road.
    let graded = 0;
    for (const row of rows) for (const o of row) {
      if (kind[o] === PAVED || Math.abs(base[o] + delta[o] - targetAt(o)) > tol) continue;
      graded++;
      if (kind[o] === GRADED && Math.abs(level[o] - delta[o]) <= MARK_M) continue;
      kind[o] = GRADED;
      level[o] = delta[o];
    }
    const soil = [carry[0] - bite.carry[0], carry[1] - bite.carry[1]];
    const ore_end = volumeOf(carry) > 1e-12 ? sanitizeOre(carryOre) : null;
    return close(win, { soil, volume_m3: volumeOf(soil), cut_m3: cut, fill_m3: fill, graded, carry_retained: carryRetained, ore_end });
  }

  // ---- Pave: sinter the top of a lane into a slab ---------------------------
  // A slab `thickness` thick takes thickness x (slab density / soil density) of
  // soil, so the surface settles by the difference. Only soil is sintered, and
  // only where there is that much of it.
  function paveBite(bite) {
    const win = open(bite), { delta, floor, level, kind, thick, w } = win;
    const rows = lane(win, bite), column = bite.thickness * SINTER.density / soilDensity('regolith');
    let nodes = 0;
    for (const row of rows) for (const o of row) {
      if (kind[o] === PAVED || !(delta[o] - floor[o] >= column)) continue;
      take(win, o, column);
      delta[o] += bite.thickness;
      kind[o] = PAVED;
      level[o] = delta[o];
      thick[o] = bite.thickness;
      nodes++;
      touch(win, o % w, (o - o % w) / w);
    }
    if (!nodes) return nothing(win, { nodes: 0, mass_kg: 0 });
    return close(win, { soil: [0, 0], volume_m3: 0, nodes, mass_kg: nodes * CELL_AREA * bite.thickness * SINTER.density });
  }

  function prepare(bite) {
    if (!(bite.rule >= 2)) return prepareLegacy(bite);
    bite = spread({ ...bite });
    switch (bite.kind) {
      case 'dig': return digBite(bite);
      case 'dump': return dumpBite(bite);
      case 'grade': return gradeBite(bite);
      case 'pave': return paveBite(bite);
      default: throw new Error('unknown bite');
    }
  }

  // Bites stored before soil had materials: undisturbed ground slumps at the
  // angle of repose like everything else, and the ramp is measured from the
  // virgin surface. Kept exactly as it was so stored ground replays the same.
  function prepareLegacy(bite) {
    bite = spread({ ...bite });
    const [minX, minZ, maxX, maxZ] = biteBounds(bite);
    const gx0 = minX / CELL_M, gz0 = minZ / CELL_M;
    const w = (maxX - minX) / CELL_M + 1, h = (maxZ - minZ) / CELL_M + 1;
    const count = w * h;
    const base = new Float64Array(count), delta = new Float64Array(count);
    const dust = new Float64Array(count), loose = new Uint8Array(count);
    const dustBase = new Float64Array(count);
    const original = new Array(count);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const o = j * w + i, gx = gx0 + i, gz = gz0 + j;
      const material = materialOf(gx, gz);
      base[o] = virgin(gx, gz);
      const cell = original[o] = layers(gx, gz);
      loose[o] = Number(GROUND[material].soil);
      dustBase[o] = material === 'dust' ? DUST_M : 0;
      delta[o] = cell?.[0] ?? 0;
      dust[o] = cell?.[1] ?? dustBase[o];
    }

    const cuts = [];
    const soil = [0, 0];
    let total = 0;
    const dig = bite.kind === 'dig';
    const old = !bite.spread_m;
    const radius = dig ? Math.max(bite.radius, CELL_M * 0.75) : groundRadius(volumeOf(bite.soil));
    if (!dig && !old) {
      const distances = new Float64Array(count);
      let lo = Infinity, hi = Infinity;
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const o = j * w + i;
        distances[o] = TAN * Math.hypot((gx0 + i) * CELL_M - bite.x, (gz0 + j) * CELL_M - bite.z);
        const crown = base[o] + delta[o] + distances[o];
        lo = Math.min(lo, crown);
        if (!i || !j || i === w - 1 || j === h - 1) hi = Math.min(hi, crown);
      }
      const offered = volumeOf(bite.soil);
      const volumeAt = (crown) => {
        let sum = 0;
        for (let o = 0; o < count; o++) sum += Math.max(0, crown - distances[o] - (base[o] + delta[o]));
        return sum * CELL_AREA;
      };
      const capacity = volumeAt(hi);
      hi = Math.min(hi, lo + offered / CELL_AREA);
      const placed = Math.min(offered, capacity);
      if (placed <= 0) return { cells: [], soil, volume_m3: 0, bounds: [minX, minZ, maxX, maxZ], reads: [minX, minZ, maxX, maxZ], work: count };
      for (let i = 0; i < 33; i++) {
        const mid = (lo + hi) / 2;
        if (volumeAt(mid) < placed) lo = mid;
        else hi = mid;
      }
      const crown = (lo + hi) / 2, scale = placed / volumeAt(crown);
      const fine = bite.soil[0] / offered;
      for (let o = 0; o < count; o++) {
        const amount = Math.max(0, crown - distances[o] - (base[o] + delta[o])) * scale;
        delta[o] += amount;
        dust[o] += amount * fine;
      }
      soil[0] = placed * fine;
      soil[1] = placed - soil[0];
    } else {
      const ax = (bite.x2 ?? bite.x) - bite.x, az = (bite.z2 ?? bite.z) - bite.z, along = ax * ax + az * az;
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const o = j * w + i, x = (gx0 + i) * CELL_M, z = (gz0 + j) * CELL_M;
        const f = along ? Math.max(0, Math.min(1, ((x - bite.x) * ax + (z - bite.z) * az) / along)) : 0;
        const d = Math.hypot(x - bite.x - f * ax, z - bite.z - f * az);
        if (d >= radius || bite.legacy && !loose[o]) continue;
        let amount = radius - d;
        if (dig) {
          const rect = bite.rect;
          if (rect && (x < rect[0] || z < rect[1] || x > rect[2] || z > rect[3])) continue;
          amount = bite.depth * (1 - (d / radius) ** 2);
          const ramp = rampDepth(bite, x, z);
          const target = bite.height_m === undefined
            ? base[o] - Math.min(bite.target_depth_m ?? Infinity, ramp)
            : Math.max(base[o] - 2, bite.height_m, base[o] - ramp);
          amount = Math.min(amount, base[o] + delta[o] - target, loose[o] ? Infinity : delta[o]);
          if (!(amount > 1e-8)) continue;
        }
        cuts.push(o, amount);
        total += amount;
      }

      if (!(total > 0)) return { cells: [], soil, volume_m3: 0, bounds: [minX, minZ, maxX, maxZ], reads: [minX, minZ, maxX, maxZ], work: count };
      const scale = dig ? Math.min(1, (bite.cap_m3 ?? Infinity) / (total * CELL_AREA)) : 1;
      let i0 = w, i1 = -1, j0 = h, j1 = -1;
      let digOre = dig ? emptyOre() : null;
      for (let i = 0; i < cuts.length; i += 2) {
        const o = cuts[i], amount = cuts[i + 1];
        const ci = o % w, cj = (o - ci) / w;
        if (ci < i0) i0 = ci;
        if (ci > i1) i1 = ci;
        if (cj < j0) j0 = cj;
        if (cj > j1) j1 = cj;
        if (dig) {
          const taken = amount * scale, fine = Math.min(dust[o], taken);
          const gx = gx0 + ci, gz = gz0 + cj;
          const spoilFrac = original[o] ? spoilAtNode(gx, gz) : null;
          if (spoilFrac) {
            digOre = addOre(digOre, oreFromVolume(taken * CELL_AREA, spoilFrac));
          } else {
            const x = gx * CELL_M, z = gz * CELL_M;
            const mat = materialOf(gx, gz);
            if (fine > 1e-12) {
              const f = minerals ? minerals.sampleAt(x, z, 0, 'dust').fractions : defaultFractionsForMaterial('dust');
              digOre = addOre(digOre, oreFromVolume(fine * CELL_AREA, f));
            }
            const rest = taken - fine;
            if (rest > 1e-12) {
              const midDepth = Math.max(0, -(delta[o] - fine)) + rest / 2;
              const nativeMat = mat === 'dust' ? 'regolith' : mat;
              const f = minerals ? minerals.sampleAt(x, z, midDepth, nativeMat).fractions : defaultFractionsForMaterial(nativeMat);
              digOre = addOre(digOre, oreFromVolume(rest * CELL_AREA, f));
            }
          }
          delta[o] -= taken;
          dust[o] -= fine;
          soil[0] += fine * CELL_AREA;
          soil[1] += (taken - fine) * CELL_AREA;
        } else {
          const f = amount / (total * CELL_AREA);
          delta[o] += volumeOf(bite.soil) * f;
          dust[o] += bite.soil[0] * f;
        }
      }
      if (!dig) [soil[0], soil[1]] = bite.soil;

      const whole = old || bite.legacy || bite.legacyPhysics || bite.sweep === 'window';
      for (let it = 0; it < 90; it++) {
        let moved = 0;
        const rev = it & 1;
        const a0 = whole ? 0 : Math.max(0, i0 - 1), a1 = whole ? w - 1 : Math.min(w - 1, i1 + 1);
        const b0 = whole ? 0 : Math.max(0, j0 - 1), b1 = whole ? h - 1 : Math.min(h - 1, j1 + 1);
        i0 = w; i1 = -1; j0 = h; j1 = -1;
        for (let jj = b0; jj <= b1; jj++) {
          const j = rev ? b1 - (jj - b0) : jj;
          for (let ii = a0; ii <= a1; ii++) {
            const i = rev ? a1 - (ii - a0) : ii, o = j * w + i;
            for (const [dx, dz, lim] of neighbors) {
              const i2 = i + dx, j2 = j + dz, o2 = j2 * w + i2;
              if (i2 < 0 || i2 >= w || j2 >= h || bite.legacy && (!loose[o] || !loose[o2])) continue;
              if (!old && (delta[o] === 0 && delta[o2] === 0)) continue;
              const native = base[o] - base[o2], diff = native + (delta[o] - delta[o2]);
              const a = diff > 0 ? o : o2, b = diff > 0 ? o2 : o;
              const limit = old ? lim : Math.max(lim, diff > 0 ? native : -native);
              const transfer = Math.min((Math.abs(diff) - limit) * 0.5, loose[a] ? Infinity : delta[a]);
              if (transfer <= 0) continue;
              const fine = Math.min(transfer, dust[a]);
              delta[a] -= transfer;
              delta[b] += transfer;
              dust[a] -= fine;
              dust[b] += fine;
              moved = Math.max(moved, transfer);
              if (Math.min(i, i2) < i0) i0 = Math.min(i, i2);
              if (Math.max(i, i2) > i1) i1 = Math.max(i, i2);
              if (j < j0) j0 = j;
              if (j2 > j1) j1 = j2;
            }
          }
        }
        if (moved < 2e-5) break;
      }
      if (dig) {
        const cleanOre = volumeOf(soil) > 0 ? sanitizeOre(digOre) : null;
        if (cleanOre) bite._legacyOre = cleanOre;
      }
    }

    const cells = [];
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const o = j * w + i, cell = original[o];
      if (delta[o] === (cell?.[0] ?? 0) && dust[o] === (cell?.[1] ?? dustBase[o])) continue;
      const gx = gx0 + i, gz = gz0 + j;
      const tx = Math.floor(gx / TILE_CELLS), tz = Math.floor(gz / TILE_CELLS);
      const idx = (gz - tz * TILE_CELLS) * TILE_CELLS + gx - tx * TILE_CELLS;
      // A node the old rules touched carries no record of what is loose in it.
      let data = delta[o] === 0 && dust[o] === dustBase[o] ? null : [delta[o], dust[o]];
      if (data && cell?.[4]) data = [delta[o], dust[o], cell[2] ?? 0, cell[3], cell[4], cell[5]];
      cells.push(tx, tz, idx, data);
    }
    const vol = volumeOf(soil), cleanOre = bite._legacyOre ?? null;
    return { cells, soil, volume_m3: vol, ...(cleanOre && { ore: cleanOre }), bounds: [minX, minZ, maxX, maxZ],
      reads: [minX, minZ, maxX, maxZ], work: 4 * count };
  }

  // Write an edit's changed nodes into the tiles as they are now. Unlike
  // commit(), this keeps whatever other edits have done to the same tiles
  // since the edit was prepared. Returns the tiles it replaced and wrote.
  function merge(edit) {
    mutations++;
    const before = [], after = new Map();
    const ensure = (tx, tz) => {
      const k = tileKey(tx, tz);
      let tile = after.get(k);
      if (!tile) {
        const old = tileAt(tx, tz);
        before.push(tiles.has(k) ? tiles.get(k) : { tx, tz, cells: null });
        tile = { tx, tz, cells: new Map(old?.cells), ...(old?.spoil?.size && { spoil: new Map(old.spoil) }) };
        after.set(k, tile);
        tiles.set(k, tile);
      }
      return tile;
    };
    for (let i = 0; i < edit.cells.length; i += 4) {
      const tile = ensure(edit.cells[i], edit.cells[i + 1]);
      if (edit.cells[i + 3]) tile.cells.set(edit.cells[i + 2], edit.cells[i + 3]);
      else {
        tile.cells.delete(edit.cells[i + 2]);
        tile.spoil?.delete(edit.cells[i + 2]);
      }
    }
    if (edit.spoil?.length) {
      for (let i = 0; i < edit.spoil.length; i += 4) {
        const tile = ensure(edit.spoil[i], edit.spoil[i + 1]);
        const frac = edit.spoil[i + 3];
        if (frac) {
          tile.spoil ??= new Map();
          tile.spoil.set(edit.spoil[i + 2], frac);
        } else {
          tile.spoil?.delete(edit.spoil[i + 2]);
        }
      }
    }
    for (const [k, tile] of after) {
      if (tile.spoil && !tile.spoil.size) delete tile.spoil;
      if (!parent && !tile.cells.size) tiles.delete(k);
    }
    if (after.size && edit.bounds) for (const fn of listeners) fn(...edit.bounds);
    return { before, after: [...after.values()] };
  }

  // Put back tiles that merge() replaced.
  function restore(before) {
    mutations++;
    for (const tile of before) {
      if (tile.cells) tiles.set(tileKey(tile.tx, tile.tz), tile);
      else tiles.delete(tileKey(tile.tx, tile.tz));
    }
  }

  /** Work a bite out and apply it. The edit comes back with `tiles`: the tiles it wrote. */
  function apply(bite) {
    const edit = prepare(bite);
    return { ...edit, tiles: merge(edit).after };
  }

  return {
    heightAt, materialAt, spoilAt, spread, prepare, commit: merge, apply, merge, restore, cell: CELL_M,
    sampleGrid(cx, cz, count, spacing = CELL_M, out = new Float32Array(count * count)) {
      const half = (count - 1) * spacing / 2;
      for (let j = 0; j < count; j++) for (let i = 0; i < count; i++) {
        out[j * count + i] = heightAt(cx - half + i * spacing, cz - half + j * spacing);
      }
      return out;
    },
    tileAt, replace, editedAt, editedIn, virginHeightAt,
    /** The site's own material at a point, whatever lies on it now. */
    baseMaterialAt: (x, z) => materialOf(nodeOf(x), nodeOf(z)),
    /** The node's layers [delta, dust, loose, level, kind, thick], or undefined for untouched ground. */
    layersAt: (x, z) => layers(nodeOf(x), nodeOf(z)),
    tileRefs: () => [...tiles.values()],
    fork: () => createGround(source, undefined, [], { tileAt }),
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dig(x, z, radius, depth) {
      const material = materialAt(x, z);
      const { volume_m3, soil, ore } = depth > 0 ? apply({ kind: 'dig', x, z, radius, depth }) : { volume_m3: 0, soil: [0, 0] };
      return { volume_m3, material, soil, ...(volume_m3 > 0 && ore && { ore }) };
    },
    dump(x, z, volume) {
      const soil = Array.isArray(volume) ? volume : [0, volume];
      const { volume_m3 } = volumeOf(soil) > 0 ? apply({ kind: 'dump', x, z, soil }) : { volume_m3: 0 };
      return Math.max(0, volumeOf(soil) - volume_m3);
    },
  };
}

// A tile on the wire and in storage: `cells` holds sorted triples
// [index, delta_m, dust_m]; `loose` pairs [index, loose_m] and `surface`
// quads [index, level_m, kind, thick_m] are present only where a node has them.
// `spoil` holds sorted (1 + NK)-tuples [index, f0..f6] only where dumped/placed spoil lies.
export function encodeTile({ tx, tz, cells, spoil }) {
  const data = [], loose = [], surface = [], spoilData = [];
  for (const idx of [...cells.keys()].sort((a, b) => a - b)) {
    const cell = cells.get(idx);
    data.push(idx, cell[0], cell[1]);
    if (cell[2]) loose.push(idx, cell[2]);
    if (cell[4]) surface.push(idx, cell[3], cell[4], cell[5] ?? 0);
  }
  if (spoil?.size) {
    for (const idx of [...spoil.keys()].sort((a, b) => a - b)) {
      const f = spoil.get(idx);
      if (!f) continue;
      spoilData.push(idx);
      for (let k = 0; k < NK; k++) spoilData.push(f[MINERAL_KEYS[k]]);
    }
  }
  return {
    tx, tz, cells: data,
    ...(loose.length && { loose }),
    ...(surface.length && { surface }),
    ...(spoilData.length && { spoil: spoilData }),
  };
}

export function applyBite(ground, bite) {
  return ground.apply(bite);
}

/** The material a blade meets at a point: what cutAs() makes of the surface material. */
export const cutMaterial = (ground, x, z) => cutAs(ground.materialAt(x, z));
