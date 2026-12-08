// Landing: at the close of the window every ship with something landable in its
// hold comes down on a plot of its own (docs/ECONOMY.md, Slice 2, Landing).
//
// planLanding() is pure: from the ships, their holds, the designs and the spot
// lists it works out who lands where with what. makeLanding() runs it once per
// window, only with ADF_LANDING=on: it hands the plan to world.landShips(),
// which applies it in one transaction and skips any ship whose plot exists, and
// then records the landings in the store. A crash between the two leaves the
// world landed and the store not; the next run makes the same plan, the world
// skips every ship in it, and the records are written then.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { computeDesign, DESIGN_STATS_VERSION } from '../shared/design.js';
import { createGround } from '../shared/ground.js';
import { machineModel } from '../shared/sim/model.js';
import { PROGRAM_LIMITS } from '../shared/sim/program.js';
import { intersectsCircle } from '../shared/sim/route.js';
import { lattice, terrainProvider } from '../shared/sim/terrain.js';
import { legs } from './world-actions.js';
import { searchLocalRoute } from './world-reach.js';
import { loadSiteAreas, polygonMeetsRect } from './world-land.js';
import { STARSHIP } from '../shared/constants.js';
import { refusal, SITES } from './input.js';

export const LANDING = {
  charge_fraction: 0.3,
  plot_side_m: 120,
  // Open ground kept between two plots (world-land.js, LAND.gap_m).
  plot_gap_m: 8,
  // Every keep-out and footprint stays this far inside the plot's edge.
  inset_m: 1,
  // Between two footprints that nobody drives between, and between two machines.
  gap_m: 0.5,
  // The engine keeps a machine's centre a placement's keep-out plus the
  // machine's radius away; a deployed machine's radius is at most 3 m.
  clear_m: 3.25,
  // The lane's own band, where no keep-out comes within clear_m: a line, which
  // leaves 2 x clear_m between keep-outs, room for any machine to pass.
  band_m: 0,
  // Footprints are tried on this grid; machines stand on the 2 m route grid.
  step_m: 0.5,
  machine_step_m: 2,
  // How far past the plot's edge a machine's way out is searched.
  search_m: 6,
};

const SPOTS_DIR = fileURLToPath(new URL('../content/landing', import.meta.url));
const MAX_TIMER_MS = 2 ** 31 - 1;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** The spot lists, by site: `{ jezero: [[x, z], …] }`. A missing list lands nobody there. */
export function loadSpots(dir = SPOTS_DIR, sites = SITES) {
  const out = {};
  for (const site of sites) {
    try {
      const file = JSON.parse(readFileSync(`${dir}/${site}.json`, 'utf8'));
      if (file.site !== site || !Array.isArray(file.spots)) throw new Error('invalid spot list');
      out[site] = file.spots.map(({ pos }) => {
        if (!Array.isArray(pos) || pos.length !== 2 || !pos.every(Number.isFinite)) throw new Error('invalid spot');
        return pos;
      });
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`content/landing/${site}.json: ${error.message}`);
      out[site] = [];
    }
  }
  return out;
}

/** Each site's public reactors as fixed keep-outs, from the same files: `{ jezero: [{ pos, r }] }`. */
export function loadKeepOuts(dir = SPOTS_DIR, sites = SITES) {
  const out = {};
  for (const site of sites) {
    try {
      const reactors = JSON.parse(readFileSync(`${dir}/${site}.json`, 'utf8')).public_reactors ?? {};
      out[site] = (reactors.positions ?? []).filter(({ pos }) => Array.isArray(pos) && pos.length === 2 && pos.every(Number.isFinite))
        .map(({ pos }) => ({ pos, r: Number(reactors.keep_out_m) || 0 }));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`content/landing/${site}.json: ${error.message}`);
      out[site] = [];
    }
  }
  return out;
}

/** Each site's areas (FOUNDER's), as polygons, from the Season 0 layouts the world reads. */
export function loadAreaPolygons(sites = SITES) {
  return Object.fromEntries([...loadSiteAreas(sites)].map(([site, list]) => [site, list.map(({ polygon }) => polygon)]));
}

/**
 * Where each site's plots should face: the middle of its public reactors, from
 * the same files. `{ jezero: [x, z] }`; a site with none is left out.
 */
export function loadTowards(dir = SPOTS_DIR, sites = SITES) {
  const out = {};
  for (const site of sites) {
    try {
      const positions = JSON.parse(readFileSync(`${dir}/${site}.json`, 'utf8')).public_reactors?.positions ?? [];
      const points = positions.map(({ pos }) => pos).filter((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));
      if (points.length) out[site] = [0, 1].map((i) => points.reduce((sum, p) => sum + p[i], 0) / points.length);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`content/landing/${site}.json: ${error.message}`);
    }
  }
  return out;
}

/**
 * What landing needs to know of a design: whether it has valid stats, its kind,
 * its keep-out as the engine draws it (a placement's structure radius, a
 * machine's radius), its footprint when deployed (the box in the design's own
 * frame, [x0, z0, x1, z1]), what it is for on a plot, and for a machine that
 * drives the model the engine's leg test needs.
 *   role: 'drive'  a machine with wheels and power: it must have a way out;
 *         'reach'  something machines come to: a bank (a charger), a hopper
 *                  (a fabricator, a bin), a machine that cannot drive;
 *         'dense'  everything else, laid in tight rows nobody drives between.
 */
export function describeDesign(design, stats = design && computeDesign(design)) {
  if (!design || !stats?.ok) return { ok: false };
  try {
    const model = machineModel(stats, design);
    const kind = design.kind === 'structure' ? 'placement' : 'machine';
    const radius_m = kind === 'placement' ? model.structure_radius_m : model.radius_m;
    const { min, max } = stats.bbox;
    const footprint = [min[0], min[2], max[0], max[2]];
    if (!(Number.isFinite(radius_m) && radius_m >= 0 && footprint.every(Number.isFinite))) return { ok: false };
    const drives = kind === 'machine' && model.wheels.length > 0 && model.drive_W > 0 && model.wheelbase_m > 0;
    const bank = kind === 'placement' && model.battery_Wh > 0;
    const hopper = kind === 'placement' && (stats.perf?.hopper_m3 ?? 0) > 0;
    const role = drives ? 'drive' : kind === 'machine' || bank || hopper ? 'reach' : 'dense';
    return { ok: true, kind, radius_m, footprint, role, bank, ...(hopper && { hopper }), ...(drives && { model }) };
  } catch {
    return { ok: false };
  }
}

const rectAt = ([x, z], side) => [x - side / 2, z - side / 2, x + side / 2, z + side / 2];
const meets = (a, b, gap) => a[0] < b[2] + gap && a[2] + gap > b[0] && a[1] < b[3] + gap && a[3] + gap > b[1];

// ---- The layout of one plot -------------------------------------------------
//
// Worked in the plot's own frame: s along one edge, the lane's, and t into the
// plot from it, both from 0 to plot_side_m. The lane's edge is the one facing
// the public reactors when they are known.
// - Along that edge, from the middle out: the Starship, then everything
//   machines come to (role 'reach'), long side along the edge, keep-outs at the
//   edge. A machine reaches them from the band behind, or from open ground.
// - Behind that row, the band: the plot's whole width, open at both ends, with
//   every keep-out at least clear_m away. Drive machines stand in it and beside
//   it; what to reach that does not fit along the edge faces it from the far side.
// - The rest is the dense block: footprints in columns from the lane inwards,
//   long side along t, gap_m apart. Keep-outs may overlap there (nobody drives
//   between) but each stays inside the plot and clear of the band and of every
//   machine. Banks that find no room along the lane join the block.
// Then every drive machine's way to open ground and back is searched on the
// spot's own ground with the engine's leg test for that machine
// (server/world-actions.js, legs): its radius, its wheels, its clearance, every
// keep-out as the engine draws it. If one has none, the next edge is tried; a
// machine with no way out on any edge stays in the hold (`no_way_out`).
const EDGES = [
  ['north', { S: [1, 0], T: [0, 1], delta: 0, out: [0, -1] }],
  ['east', { S: [0, 1], T: [-1, 0], delta: -90, out: [1, 0] }],
  ['south', { S: [-1, 0], T: [0, -1], delta: 180, out: [0, 1] }],
  ['west', { S: [0, -1], T: [1, 0], delta: 90, out: [-1, 0] }],
];
const RANGE = { charge: PROGRAM_LIMITS.charge_range_m, transfer: PROGRAM_LIMITS.transfer_range_m };
// What a machine drives to on its plot: a bank to charge at or discharge into, a hopper to fill.
const station = (item) => item.n !== 0 && (item.bank || item.hopper);
// Where the engine sends a machine of radius r to use a station from `from`
// (server/world-power.js charge, world-actions.js transfer): on the straight line
// towards it, the keep-outs' sum plus half the range from its centre.
const portGap = (item, r) => item.R + r + (item.bank ? RANGE.charge : RANGE.transfer) / 2;
const portFrom = (from, centre, gap) => {
  const d = Math.hypot(from[0] - centre[0], from[1] - centre[1]);
  return d > 1e-9 ? [centre[0] + (from[0] - centre[0]) * gap / d, centre[1] + (from[1] - centre[1]) * gap / d] : [centre[0] + gap, centre[1]];
};
// The engine's own alternatives when that port is no good (world-actions.js approachPoints).
const approachPoints = (preferred, centre, gap) => {
  const a = Math.atan2(preferred[1] - centre[1], preferred[0] - centre[0]);
  return [preferred, ...[1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8].map((k) =>
    [centre[0] + gap * Math.cos(a + k * Math.PI / 8), centre[1] + gap * Math.sin(a + k * Math.PI / 8)])];
};
const round2 = (v) => Math.round(v * 100) / 100 || 0;
const normal = (a) => round2(((a % 360) + 540) % 360 - 180) === -180 ? 180 : round2(((a % 360) + 540) % 360 - 180);
const hits = (a, b, g) => a[0] < b[2] + g && b[0] < a[2] + g && a[1] < b[3] + g && b[1] < a[3] + g;
// The footprint in the plot's frame: 's' puts the design's +X along +s, 't' along +t.
const footprintAt = (fp, s, t, o) => o === 's' ? [s + fp[0], t + fp[1], s + fp[2], t + fp[3]] : [s - fp[3], t + fp[0], s - fp[1], t + fp[2]];
// The orientation that puts the footprint's long side along `axis`.
const longAlong = (fp, axis) => ((fp[2] - fp[0] >= fp[3] - fp[1]) === (axis === 's') ? 's' : 't');

/** Lay one hold out in the plot's frame. Pure; no ground. */
function arrange(pieces, starship, rules) {
  // A ship given by its keep-out alone is taken as the square round it.
  const ship = starship.footprint ? starship : { ...starship, footprint: [-1, -1, 1, 1].map((v) => v * starship.radius_m) };
  const side = rules.plot_side_m, h = side / 2;
  const { inset_m: inset, gap_m: gap, clear_m: clear, band_m: bandWidth, step_m: step, machine_step_m: mstep } = rules;
  const fixed = [], machines = [], unplaced = [];
  const index = new Map(), cell = 8;
  const add = (item) => {
    fixed.push(item);
    for (let i = Math.floor(item.rect[0] / cell); i <= Math.floor(item.rect[2] / cell); i++) {
      for (let k = Math.floor(item.rect[1] / cell); k <= Math.floor(item.rect[3] / cell); k++) {
        const key = i * 4096 + k;
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(item);
      }
    }
  };
  const blocker = (rect) => {
    let found = null;
    for (let i = Math.floor((rect[0] - gap) / cell); i <= Math.floor((rect[2] + gap) / cell); i++) {
      for (let k = Math.floor((rect[1] - gap) / cell); k <= Math.floor((rect[3] + gap) / cell); k++) {
        for (const item of index.get(i * 4096 + k) ?? []) if (hits(rect, item.rect, gap) && (!found || item.rect[3] > found.rect[3])) found = item;
      }
    }
    return found;
  };
  const keepsInside = (s, t, R) => s - R >= inset - 1e-9 && t - R >= inset - 1e-9 && s + R <= side - inset + 1e-9 && t + R <= side - inset + 1e-9;
  const inPlot = (r) => r[0] >= inset - 1e-9 && r[1] >= inset - 1e-9 && r[2] <= side - inset + 1e-9 && r[3] <= side - inset + 1e-9;

  // The row along the edge, from the Starship outwards, alternately to either side.
  // Everything fixed stands on the step grid, so that its place is exact in the world's frame too.
  const up = (v) => Math.ceil(v / step - 1e-9) * step, down = (v) => Math.floor(v / step + 1e-9) * step;
  const shipOrient = longAlong(ship.footprint, 's'), shipT = up(ship.radius_m + inset);
  add({ n: 0, s: h, t: shipT, orient: shipOrient, R: ship.radius_m, rect: footprintAt(ship.footprint, h, shipT, shipOrient), role: 'reach' });
  function row(items, t0, cursors, overflow) {
    for (const piece of items) {
      const orient = longAlong(piece.fp, 's'), t = up(t0(piece.R)), at = footprintAt(piece.fp, 0, t, orient);
      const right = () => { const s = up(cursors.right - at[0]); return s + piece.R <= side - inset && at[2] + s <= side - inset ? s : null; };
      const left = () => { const s = down(cursors.left - at[2]); return s - piece.R >= inset && at[0] + s >= inset ? s : null; };
      const order = cursors.right - h <= h - cursors.left ? [right, left] : [left, right];
      let s = null;
      for (const choice of order) if ((s = choice()) !== null) break;
      if (s === null || blocker(footprintAt(piece.fp, s, t, orient))) {
        overflow.push(piece);
        continue;
      }
      const rect = footprintAt(piece.fp, s, t, orient);
      add({ ...piece, s, t, orient, rect });
      if (rect[0] >= cursors.right - 1e-9) cursors.right = rect[2] + gap;
      else cursors.left = rect[0] - gap;
    }
  }
  const reach = pieces.filter((p) => p.role === 'reach');
  const drive = pieces.filter((p) => p.role === 'drive');
  const shipRect = fixed[0].rect, second = [];
  row(reach, (R) => R + inset, { right: shipRect[2] + gap, left: shipRect[0] - gap }, second);

  // The band, and what faces it from the far side.
  const edgeRow = fixed.slice(1);
  const needBand = drive.length > 0 || second.length > 0;
  const T1 = inset + Math.max(0, ...edgeRow.map((item) => 2 * item.R)) + clear;
  const band = needBand ? [0, T1, side, T1 + bandWidth] : null;
  const dense = pieces.filter((p) => p.role === 'dense');
  if (second.length) {
    const rest = [];
    row(second, (R) => T1 + bandWidth + clear + R, { right: h, left: h }, rest);
    for (const piece of rest) (piece.bank ? dense : unplaced).push(piece.bank ? piece : { ...piece, reason: 'no_room' });
  }

  // Machines, on the route grid, nearest the edge and the middle first, and only
  // where the lane zone leads out to open ground past every keep-out (the ground
  // itself is tested later, in layoutPlot).
  if (drive.length) {
    // The lane zone first; when it is full, row after row beyond it (the dense block then starts behind them).
    const depth = T1 + bandWidth + clear, spots = [], ways = new Map();
    for (let t = mstep; t < side; t += mstep) for (let s = mstep; s < side; s += mstep) spots.push([s, t]);
    spots.sort((a, b) => a[1] - b[1] || Math.abs(a[0] - h) - Math.abs(b[0] - h) || a[0] - b[0]);
    // Where a machine of radius r can stand and still drive out past every keep-out
    // without going deeper than `deep`: so nothing laid behind it can cut it off.
    const wayOut = (r, deep) => {
      const name = r + ':' + deep;
      if (ways.has(name)) return ways.get(name);
      const pad = rules.search_m, open = new Set(), queue = [];
      const free = (s, t) => fixed.every((f) => Math.hypot(f.s - s, f.t - t) >= f.R + r);
      const out = (s, t) => s < -r - 0.5 || s > side + r + 0.5 || t < -r - 0.5;
      for (let s = -pad; s <= side + pad + 1e-9; s += mstep) for (let t = -pad; t <= deep + 1e-9; t += mstep) {
        if (out(s, t) && free(s, t)) { open.add(s + ',' + t); queue.push([s, t]); }
      }
      for (let q = 0; q < queue.length; q++) {
        const a = queue[q];
        for (const [ds, dt] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const b = [a[0] + ds * mstep, a[1] + dt * mstep], key = b.join();
          if (open.has(key) || b[0] < -pad || b[0] > side + pad || b[1] < -pad || b[1] > deep + 1e-9 || !free(...b) ||
            fixed.some((f) => intersectsCircle(a, b, f.s, f.t, f.R + r))) continue;
          open.add(key);
          queue.push(b);
        }
      }
      ways.set(name, open);
      return open;
    };
    // How deep a machine's way out may go: the lane zone, or 8 m steps past it.
    const deepFor = (t) => t <= depth + 1e-9 ? depth : depth + Math.ceil((t - depth) / 8 - 1e-9) * 8;
    // The stations a machine drives to (banks, hoppers): from where it stands, the
    // straight line to the engine's port at each must pass no keep-out, so the
    // engine's first, straight approach is open (a ship between them sends it on a
    // route search it can fail). Of the spots a machine could take, the first that
    // sees every station; else the first in the lane zone that sees the most.
    const stations = fixed.filter(station);
    const blind = (s, t, r) => stations.filter((item) => {
      const port = portFrom([s, t], [item.s, item.t], portGap(item, r));
      const lo = [Math.min(s, port[0]), Math.min(t, port[1])], hi = [Math.max(s, port[0]), Math.max(t, port[1])];
      return fixed.some((f) => f.s + f.R + r > lo[0] && f.s - f.R - r < hi[0] && f.t + f.R + r > lo[1] && f.t - f.R - r < hi[1] &&
        intersectsCircle([s, t], port, f.s, f.t, f.R + r));
    }).length;
    // A machine of the same size cannot stand anywhere the last one could not: start at its first spot.
    const cursor = new Map();
    for (const piece of drive) {
      const r = piece.R;
      let first = -1, best = -1, bestBlind = Infinity, looked = 0;
      for (let i = cursor.get(r) ?? 0; i < spots.length; i++) {
        const [s, t] = spots[i];
        if (!(s - r >= inset && t - r >= inset && s + r <= side - inset && t + r <= side - inset && wayOut(r, deepFor(t)).has(s + ',' + t) &&
          !blocker([s - r, t - r, s + r, t + r]) &&
          fixed.every((f) => Math.hypot(f.s - s, f.t - t) >= f.R + r + 0.25) &&
          machines.every((m) => Math.hypot(m.s - s, m.t - t) >= m.R + r + gap))) continue;
        if (first < 0) first = i;
        // Another spot only wholly within the lane zone: a machine deeper in would
        // push the dense block back, or stand against it.
        if (i !== first) {
          if (t > depth + 1e-9) break;
          if (t + r + gap > depth + 1e-9) continue;
          if (++looked > 160) break;
        }
        const count = blind(s, t, r);
        if (count < bestBlind) { best = i; bestBlind = count; }
        if (!count) break;
      }
      if (first < 0) {
        cursor.set(r, spots.length);
        unplaced.push({ ...piece, reason: 'no_room' });
        continue;
      }
      cursor.set(r, best === first ? first + 1 : first);
      machines.push({ ...piece, s: spots[best][0], t: spots[best][1], orient: 's', deep: deepFor(spots[best][1]) });
    }
  }

  // Behind the band, or behind the deepest way out a machine past the lane zone needs.
  const deepest = Math.max(0, ...machines.map((m) => m.deep));
  const denseStart = !band ? 0 : Math.max(
    deepest > T1 + bandWidth + clear + 1e-9 ? deepest + clear : band[3] + clear,
    ...machines.map((m) => m.t + m.R + gap),
  );
  // The dense block: columns from the lane inwards, like next to like.
  dense.sort((a, b) => (b.fp[2] - b.fp[0]) * (b.fp[3] - b.fp[1]) - (a.fp[2] - a.fp[0]) * (a.fp[3] - a.fp[1]) ||
    compare(a.design_id, b.design_id) || a.n - b.n);
  let last = null;
  for (const piece of dense) {
    const { R, fp } = piece, orient = longAlong(fp, 't');
    const lo = Math.ceil((R + inset) / step) * step, hi = side - R - inset;
    let s = lo, t0 = lo;
    if (last && last.design_id === piece.design_id) ({ s, t: t0 } = last);
    let found = null;
    for (; s <= hi + 1e-9 && !found; s += step, t0 = lo) {
      for (let t = t0; t <= hi + 1e-9;) {
        const rect = footprintAt(fp, s, t, orient);
        if (!inPlot(rect)) {
          if (rect[1] < inset) { t += step; continue; }
          break;
        }
        // Nothing dense stands between the lane's edge and the band or the deepest machine: it would box them in.
        if (band && t - R < denseStart) { t = Math.ceil((denseStart + R) / step) * step; continue; }
        const near = machines.find((m) => Math.hypot(m.s - s, m.t - t) < R + m.R + 0.25);
        if (near) {
          const ds = Math.abs(near.s - s), need = R + near.R + 0.25;
          t = Math.max(t + step, Math.ceil((near.t + Math.sqrt(Math.max(0, need * need - ds * ds))) / step) * step);
          continue;
        }
        const other = blocker(rect);
        if (other) { t = Math.max(t + step, Math.ceil((t + other.rect[3] + gap - rect[1]) / step) * step); continue; }
        if (!keepsInside(s, t, R)) break;
        found = { s, t };
        break;
      }
      if (found) break;
    }
    if (!found) {
      unplaced.push({ ...piece, reason: 'no_room' });
      last = { design_id: piece.design_id, s: hi + step, t: lo };
      continue;
    }
    add({ ...piece, ...found, orient, rect: footprintAt(fp, found.s, found.t, orient) });
    last = { design_id: piece.design_id, ...found };
  }
  return { fixed, machines, unplaced, band, denseStart };
}

// The ground of a site as the engine's leg test reads it, made once per provider.
const legGrounds = new WeakMap();
function legGround(provider) {
  if (!provider) return null;
  let found = legGrounds.get(provider);
  if (!found) {
    const checked = terrainProvider(provider);
    legGrounds.set(provider, found = { ground: createGround(lattice(checked)), provider: checked, onRoad: null, edges: new Map() });
  }
  return found;
}

/**
 * The 2 m route-grid nodes from which a machine of this design can drive to
 * open ground and back, every leg tested both ways with the engine's leg test,
 * kept off every keep-out as the engine keeps it. A Set of 'x,z'.
 */
function waysOut(site, piece, circles, rect, rules) {
  const { model } = piece, r = model.radius_m, g = rules.search_m, step = rules.machine_step_m;
  const test = legs(site, { kind: 'machine', deployed: true, owner: { id: '' }, state: { pos: [0, 0], heading: 0 } }, model, 0);
  let edges = site.edges.get(piece.design_id);
  if (!edges) site.edges.set(piece.design_id, edges = new Map());
  const x0 = rect[0] - g, z0 = rect[1] - g, nx = Math.round((rect[2] - rect[0] + 2 * g) / step) + 1, nz = Math.round((rect[3] - rect[1] + 2 * g) / step) + 1;
  const at = (i, k) => [x0 + i * step, z0 + k * step];
  const near = (x, z, pad) => circles.filter((c) => Math.abs(c.x - x) < c.R + r + pad && Math.abs(c.z - z) < c.R + r + pad);
  const free = (x, z) => test.allowed(x, z) && near(x, z, 0).every((c) => Math.hypot(c.x - x, c.z - z) >= c.R + r);
  const out = (x, z) => x < rect[0] - r - 0.5 || x > rect[2] + r + 0.5 || z < rect[1] - r - 0.5 || z > rect[3] + r + 0.5;
  const drivable = (a, b) => {
    if (near((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, step).some((c) => intersectsCircle(a, b, c.x, c.z, c.R + r))) return false;
    const key = a[0] < b[0] || a[0] === b[0] && a[1] < b[1] ? `${a}|${b}` : `${b}|${a}`;
    let ok = edges.get(key);
    if (ok === undefined) edges.set(key, ok = test.edge(a, b) > 0 && test.edge(b, a) > 0);
    return ok;
  };
  const seen = new Uint8Array(nx * nz), queue = [];
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const [x, z] = at(i, k);
    if (out(x, z) && free(x, z)) { seen[k * nx + i] = 1; queue.push(k * nx + i); }
  }
  const moves = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (let q = 0; q < queue.length; q++) {
    const j = queue[q], i = j % nx, k = (j - i) / nx, a = at(i, k);
    for (const [di, dk] of moves) {
      const a2 = i + di, b2 = k + dk, n = b2 * nx + a2;
      if (a2 < 0 || b2 < 0 || a2 >= nx || b2 >= nz || seen[n]) continue;
      const b = at(a2, b2);
      if (out(...b) || !free(...b) || !drivable(a, b)) continue;
      seen[n] = 1;
      queue.push(n);
    }
  }
  const reached = new Set();
  for (const j of queue) reached.add(at(j % nx, (j - (j % nx)) / nx).join());
  return reached;
}

/**
 * Whether the engine's approach from machine `m` to station `item` finds its way
 * (see layoutPlot), as server/world-actions.js drive does it for a destination: one
 * straight leg to the port on the line or to a point round the station; failing
 * that, the local route search to the port on the line.
 */
function approachable(site, m, item, circles) {
  const { model } = m, r = model.radius_m, gap = portGap(item, r);
  const test = legs(site, { kind: 'machine', deployed: true, owner: { id: '' }, state: { pos: m.pos, heading: m.heading } }, model, 0);
  const free = (p) => test.allowed(...p) && circles.every((c) => Math.hypot(c.x - p[0], c.z - p[1]) >= c.R + r);
  const blocked = (a, b) => circles.some((c) => intersectsCircle(a, b, c.x, c.z, c.R + r));
  const points = approachPoints(portFrom(m.pos, item.pos, gap), item.pos, gap);
  if (points.some((p) => free(p) && !blocked(m.pos, p) && test.edge(m.pos, p) > 0)) return true;
  const port = points.find(free);
  if (!port) return false;
  const search = searchLocalRoute(m.pos, port, { blocked, edge: function* (a, b) { return test.edge(a, b); } });
  let step;
  while (!(step = search.next()).done) { /* synchronous: the leg test does not yield here */ }
  return Boolean(step.value.path);
}

/**
 * Lay one ship's hold out on its plot. `ground` is the site's ground for the
 * leg test (null: no ground check, for tests on flat ground with no machines).
 * Returns the ship's and each piece's world position and heading, the pieces
 * that stay in the hold, and things machines come to that none can reach.
 */
function layoutPlot({ spot, pieces, ship, rules, ground, towards }) {
  const side = rules.plot_side_m, h = side / 2, [cx, cz] = spot.pos;
  const edges = towards
    ? EDGES.toSorted((a, b) => Math.hypot(cx + a[1].out[0] * h - towards[0], cz + a[1].out[1] * h - towards[1]) -
      Math.hypot(cx + b[1].out[0] * h - towards[0], cz + b[1].out[1] * h - towards[1]))
    : EDGES;
  const { fixed, machines, unplaced } = arrange(pieces, ship, rules);
  let best = null;
  for (const [name, { S, T, delta }] of edges) {
    const world = (s, t) => [round2(cx + S[0] * (s - h) + T[0] * (t - h)), round2(cz + S[1] * (s - h) + T[1] * (t - h))];
    const heading = (orient) => normal((orient === 's' ? 0 : -90) + delta);
    const placed = [...fixed, ...machines].map((item) => ({ ...item, pos: world(item.s, item.t), heading: heading(item.orient) }));
    const stuck = [], unreached = [];
    const drive = placed.filter((item) => item.role === 'drive');
    if (ground && drive.length) {
      const circles = placed.filter((item) => item.role !== 'drive').map((item) => ({ x: item.pos[0], z: item.pos[1], R: item.R }));
      const reach = new Map();
      for (const item of drive) {
        if (!reach.has(item.design_id)) reach.set(item.design_id, waysOut(ground, item, circles, spot.rect, rules));
        if (!reach.get(item.design_id).has(item.pos.join())) stuck.push(item);
      }
      for (const item of placed.filter((p) => p.role === 'reach')) {
        const range = item.bank || item.n === 0 ? RANGE.charge : RANGE.transfer;
        const ok = drive.some((m) => [...reach.get(m.design_id)].some((key) => {
          const [x, z] = key.split(',').map(Number);
          return Math.hypot(x - item.pos[0], z - item.pos[1]) <= item.R + m.R + range - 0.25;
        }));
        if (!ok) unreached.push(item.n);
      }
      // From where each machine lands, the engine's own approach to every station of
      // the hold (its charge, discharge and transfer drives try the port on the line
      // first, then the other points round the station, each as one straight leg):
      // at least one leg must pass the leg test and miss every keep-out.
      for (const item of placed.filter(station)) {
        if (unreached.includes(item.n)) continue;
        const ok = drive.every((m) => approachable(ground, m, item, circles));
        if (!ok) unreached.push(item.n);
      }
    }
    const result = { edge: name, placed, unplaced, stuck, unreached };
    if (!best || stuck.length + unreached.length < best.stuck.length + best.unreached.length) best = result;
    if (!stuck.length && !unreached.length) break;
  }
  const stuck = new Set(best.stuck.map((item) => item.n));
  return {
    edge: best.edge,
    ship: best.placed.find((item) => item.n === 0),
    things: best.placed.filter((item) => item.n !== 0 && !stuck.has(item.n)).sort((a, b) => a.n - b.n),
    unplaced: [...best.unplaced, ...best.stuck.map((item) => ({ ...item, reason: 'no_way_out' }))].sort((a, b) => a.n - b.n),
    unreached: best.unreached.filter((n) => n !== 0).sort((a, b) => a - b),
  };
}

/**
 * A hold as pieces: one per copy, n counting from 1 in the order slot, design
 * ID, piece. Pieces whose design has no valid stats come back apart.
 */
function holdPieces(cargo, describe) {
  const rows = cargo.filter(({ qty }) => qty > 0).toSorted((a, b) => a.slot - b.slot || compare(a.design_id, b.design_id));
  const pieces = [], invalid = [];
  let n = 0;
  for (const { design_id, slot, qty } of rows) {
    const design = describe(design_id);
    for (let piece = 0; piece < qty; piece++) {
      n++;
      if (design.ok) pieces.push({ n, design_id, slot, role: design.role, R: design.radius_m, fp: design.footprint, bank: design.bank,
        ...(design.hopper && { hopper: true }), model: design.model });
      else invalid.push({ design_id, slot, n });
    }
  }
  return { pieces, invalid };
}

/**
 * What of a hold its plot can lay out, as the landing lays it out but without
 * the ground (which is not known before the landing): the same pieces in the
 * same order through the same arrangement. `cargo` is a ship's rows
 * [{ design_id, slot, qty }]; `describe(id)` gives describeDesign().
 * Returns { pieces, placed, unplaced: [{ design_id, slot, n }] }.
 */
export function plotFit(cargo, describe, starship, rules = LANDING) {
  const { pieces } = holdPieces(cargo, describe);
  const { unplaced } = arrange(pieces, starship, rules);
  return { pieces: pieces.length, placed: pieces.length - unplaced.length,
    unplaced: unplaced.map(({ design_id, slot, n }) => ({ design_id, slot, n })).sort((a, b) => a.n - b.n) };
}

/**
 * The landing of one window. Pure: the same answer from the same data in any
 * order.
 *   ships:    [{ id, site, number, signup, owner: { id, name } }], ships not yet landed
 *   cargo:    [{ ship_id, design_id, slot, qty }]
 *   designs:  Map or object, design ID -> describeDesign()
 *   spots:    { site: [[x, z], …] } in the order they are given out
 *   landed:   [{ ship_id, site, rect }], plots given in earlier windows
 *   starship: describeDesign() of the ship's own placement, with its design_id
 *   terrain:  { site: terrain provider }, the ground every machine's way out is
 *             tested on; a site with none is laid out without that test
 *   towards:  { site: [x, z] }, where the plots' lanes should face (the public reactors)
 * Returns { time, landings (docs/ECONOMY.md's seam, plus each landing's spot),
 * waiting: ships with cargo and no free spot, empty: ships with nothing landable,
 * kept: pieces left in the hold [{ ship_id, design_id, slot, n, reason }] }.
 */
export function planLanding({ time, ships, cargo, designs, spots, landed = [], starship, terrain = {}, towards = {}, areas = {}, keepOuts = {}, rules = LANDING }) {
  const describe = (id) => (designs instanceof Map ? designs.get(id) : designs[id]) ?? { ok: false };
  const landings = [], waiting = [], empty = [], kept = [], unreached = [];
  for (const { ship, pieces, invalid, spot } of assignSpots({ ships, cargo, describe, spots, landed, areas, keepOuts, rules })) {
    kept.push(...invalid.map((piece) => ({ ship_id: ship.id, ...piece, reason: 'invalid_design' })));
    if (!pieces.length) {
      empty.push(ship.id);
      continue;
    }
    if (!spot) {
      waiting.push(ship.id);
      continue;
    }
    const plot = layoutPlot({ spot, pieces, ship: starship, rules, ground: legGround(terrain[ship.site]), towards: towards[ship.site] });
    for (const { n: number, design_id, slot, reason } of plot.unplaced) kept.push({ ship_id: ship.id, design_id, slot, n: number, reason });
    for (const number of plot.unreached) unreached.push({ ship_id: ship.id, n: number });
    const things = [{ id: `land-${ship.id}-ship`, design_id: starship.design_id, pos: plot.ship.pos, heading: plot.ship.heading },
      ...plot.things.map(({ n: number, design_id, pos, heading }) => ({ id: `land-${ship.id}-${number}`, design_id, pos, heading }))];
    landings.push({ ship_id: ship.id, site: ship.site, spot: spot.spot,
      owner: { id: ship.owner.id, name: ship.owner.name }, rect: spot.rect, things });
  }
  kept.sort((a, b) => compare(a.ship_id, b.ship_id) || a.n - b.n);
  return { time, landings, waiting, empty, kept, unreached };
}

/**
 * Who gets which spot, the first part of planLanding: every ship in landing
 * order with its hold split into pieces that can land and pieces that cannot,
 * and the spot it gets ({ spot, pos, rect }), or null when none is free. A ship
 * with nothing landable takes no spot. It does not depend on how a plot is laid
 * out, so the spots can be worked out before the landing (expectedSpots).
 */
export function assignSpots({ ships, cargo, describe, spots, landed = [], areas = {}, keepOuts = {}, rules = LANDING }) {
  const holds = new Map();
  for (const row of cargo) {
    if (!holds.has(row.ship_id)) holds.set(row.ship_id, []);
    holds.get(row.ship_id).push(row);
  }
  const taken = new Map();
  for (const { site, rect } of landed) {
    if (!taken.has(site)) taken.set(site, []);
    taken.get(site).push(rect);
  }
  const next = new Map();
  // A spot the world would refuse is never handed to it: one meeting another
  // plot (with the gap), any area of the site, or a fixed keep-out such as a
  // public reactor's.
  const blocked = (site, rect) => (areas[site] ?? []).some((polygon) => polygonMeetsRect(polygon, rect)) ||
    (keepOuts[site] ?? []).some(({ pos, r }) => Math.hypot(pos[0] - Math.max(rect[0], Math.min(rect[2], pos[0])), pos[1] - Math.max(rect[1], Math.min(rect[3], pos[1]))) < r);
  const freeSpot = (site) => {
    const list = spots[site] ?? [], used = taken.get(site) ?? [];
    for (let i = next.get(site) ?? 0; i < list.length; i++) {
      const rect = rectAt(list[i], rules.plot_side_m);
      if (used.some((other) => meets(rect, other, rules.plot_gap_m)) || blocked(site, rect)) continue;
      next.set(site, i + 1);
      used.push(rect);
      taken.set(site, used);
      return { spot: i, pos: list[i], rect };
    }
    next.set(site, list.length);
    return null;
  };
  // In-transit ships claim spots first in launch order so an announced landing
  // spot stays stable even if transit duration is later shortened for newer
  // launches; unlaunched ships follow in sign-up rounds.
  const holdsOf = new Map(ships.map((ship) => [ship.id, holdPieces(holds.get(ship.id) ?? [], describe)]));
  const orderedTransit = ships
    .filter((ship) => ship.launched_at != null)
    .toSorted((a, b) => a.launched_at - b.launched_at ||
      (a.lands_at ?? Infinity) - (b.lands_at ?? Infinity) || a.signup - b.signup || a.number - b.number || compare(a.id, b.id));
  const bySignup = ships
    .filter((ship) => ship.launched_at == null)
    .toSorted((a, b) => a.signup - b.signup || a.number - b.number || compare(a.id, b.id));
  const rank = new Map(), counted = new Map();
  for (const ship of bySignup) {
    if (!holdsOf.get(ship.id).pieces.length) continue;
    const owner = ship.owner.id;
    rank.set(ship.id, counted.get(owner) ?? 0);
    counted.set(owner, (counted.get(owner) ?? 0) + 1);
  }
  const orderedUnlaunched = bySignup.toSorted((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) ||
    a.signup - b.signup || a.number - b.number || compare(a.id, b.id));
  const ordered = [...orderedTransit, ...orderedUnlaunched];
  return ordered.map((ship) => {
    const { pieces, invalid } = holdsOf.get(ship.id);
    return { ship, pieces, invalid, spot: pieces.length ? freeSpot(ship.site) : null };
  });
}

let siteData = null;
/** The spot lists, public reactors and areas, read once: they change only with a deploy. */
export function landingSites() {
  siteData ??= { spots: loadSpots(), towards: loadTowards(), keepOuts: loadKeepOuts(), areas: loadAreaPolygons() };
  return siteData;
}

/**
 * Expected world [x, z] of the Starship placement on `spotPos` facing `towards`,
 * matching arrange() + layoutPlot() (ship sits at s = h, t = up(R + inset) on the
 * preferred edge facing `towards`).
 */
export function expectedShipPos(spotPos, starshipRadius, towards, rules = LANDING) {
  const side = rules.plot_side_m, h = side / 2, [cx, cz] = spotPos;
  const { inset_m: inset, step_m: step } = rules;
  const shipT = Math.ceil((starshipRadius + inset) / step - 1e-9) * step;
  const edges = towards
    ? EDGES.toSorted((a, b) => Math.hypot(cx + a[1].out[0] * h - towards[0], cz + a[1].out[1] * h - towards[1]) -
      Math.hypot(cx + b[1].out[0] * h - towards[0], cz + b[1].out[1] * h - towards[1]))
    : EDGES;
  const { T } = edges[0][1];
  return [round2(cx + T[0] * (shipT - h)), round2(cz + T[1] * (shipT - h))];
}

/**
 * Where each ship not yet landed would come down if the window closed now: the
 * landing's own spot order over every hold as it is at this moment. It moves as
 * anyone loads, unloads or picks a site before the close. Map from ship ID to
 * { spot, pos, rect, ship_pos }, or null when no spot would be free; a ship with
 * nothing landable is left out. null when this store cannot read designs as the world does.
 */
// The last expected spots of each store, with the revision they were worked out at.
const expectations = new WeakMap();
// Per-store memoized terrain-exact ship_pos for already-launched in-transit ships
// (their hold is frozen after launch, so other players' manifest edits reuse this).
const transitShipPositions = new WeakMap();
export function expectedSpots(store, data = landingSites()) {
  if (!store.stage?.design) return null;
  // Every hold of every ship is read and laid out only when one of them may have changed.
  const ground = activeLandings.get(store)?.getGround?.() ?? null;
  const revision = store.landingRevision?.() ?? null, cached = expectations.get(store);
  if (revision !== null && cached?.revision === revision && cached.data === data && cached.ground === ground) return cached.out;
  const input = store.landingInput();
  const plots = SITES.flatMap((site) => (store.stage.parcels?.(site) ?? []).map(({ rect }) => ({ site, rect })));
  const starshipId = store.seededDesign?.('starship.json')?.id ?? null;
  const starshipDesc = starshipId ? describeStored(store, starshipId) : null;
  const starship = starshipDesc?.ok && starshipDesc.kind === 'placement' ? { design_id: starshipId, ...starshipDesc } : null;
  const starshipRadius = starshipDesc?.radius_m ?? null;
  let posCache = transitShipPositions.get(store);
  if (!posCache || posCache.ground !== ground) {
    posCache = { ground, map: new Map() };
    transitShipPositions.set(store, posCache);
  }
  const seenTransitKeys = new Set();
  const out = new Map();
  for (const { ship, pieces, spot } of assignSpots({ ships: input.ships, cargo: input.cargo, describe: (id) => describeStored(store, id),
    spots: data.spots, landed: [...input.landed, ...plots], areas: data.areas, keepOuts: data.keepOuts })) {
    if (!pieces.length) continue;
    let ship_pos = spot?.pos ?? null;
    if (spot && starship && ship.launched_at != null && ground?.[ship.site]) {
      const towards = data.towards?.[ship.site];
      const holdKey = pieces.map((p) => p.design_id).join(',');
      const key = `${ship.id}|${ship.site}|${ship.launched_at}|${spot.spot}|${spot.pos[0]},${spot.pos[1]}|${towards?.[0] ?? ''},${towards?.[1] ?? ''}|${starshipId}|${holdKey}`;
      seenTransitKeys.add(key);
      if (posCache.map.has(key)) {
        ship_pos = posCache.map.get(key);
      } else {
        const laid = layoutPlot({ spot, pieces, ship: starship, rules: LANDING, ground: legGround(ground[ship.site]), towards });
        ship_pos = laid.ship?.pos ?? ship_pos;
        posCache.map.set(key, ship_pos);
      }
    } else if (spot && Number.isFinite(starshipRadius)) {
      ship_pos = expectedShipPos(spot.pos, starshipRadius, data.towards?.[ship.site]);
    }
    out.set(ship.id, spot ? { ...spot, ship_pos } : null);
  }
  for (const key of posCache.map.keys()) {
    if (!seenTransitKeys.has(key)) posCache.map.delete(key);
  }
  if (revision !== null) expectations.set(store, { revision, data, ground, out });
  return out;
}

/** The public reactor nearest a point at a site, in a straight line, or null if the site has none. */
export function nearestReactor(site, [x, z], data = landingSites()) {
  let best = null;
  for (const { pos } of data.keepOuts[site] ?? []) {
    const distance_m = Math.round(Math.hypot(pos[0] - x, pos[1] - z));
    if (!best || distance_m < best.distance_m) best = { pos, distance_m };
  }
  return best;
}

/** The designs a landing needs described, read through the world's store as the world reads them. */
export function describeCargo(store, ids) {
  const out = new Map();
  for (const id of [...new Set(ids)].sort()) {
    const design = store.stage.design(id);
    out.set(id, describeDesign(design, design && (store.stage.designStats(id, DESIGN_STATS_VERSION) ?? computeDesign(design))));
  }
  return out;
}

// Descriptions of stored designs, by store, by ID (a design ID is its content's hash),
// dropped whenever that store's design stats change (storage.js, designRevision).
const described = new WeakMap();
function storeCache(caches, store) {
  const revision = store.designRevision?.() ?? null;
  let cache = caches.get(store);
  if (!cache || cache.revision !== revision || revision === null) caches.set(store, cache = { revision, map: new Map() });
  return cache.map;
}
function describeStored(store, id) {
  const cache = storeCache(described, store);
  let found = cache.get(id);
  if (!found) {
    const design = store.stage.design(id);
    found = describeDesign(design, design && (store.stage.designStats(id, DESIGN_STATS_VERSION) ?? computeDesign(design)));
    if (cache.size >= 4096) cache.delete(cache.keys().next().value);
    cache.set(id, found);
  }
  return found;
}

// The room of the last holds asked about, by store and their content, dropped as descriptions are.
const roomCaches = new WeakMap();

/**
 * A ship's plot as the manifest shows it (docs/API.md, Manifest): whether the
 * whole hold would be laid out on landing (plotFit, without the ground), the
 * pieces that would stay aboard, and for each design in the hold how many more
 * copies would still fit with everything else, up to the ship's piece limit.
 * null when there is no Starship design to lay out around.
 */
export function plotRoom(store, cargo, maxPieces = STARSHIP.max_pieces) {
  const rows = cargo.filter(({ qty }) => qty > 0).map(({ design_id, slot, qty }) => ({ design_id, slot, qty }))
    .sort((a, b) => a.slot - b.slot || compare(a.design_id, b.design_id));
  // A store without the seeded Starship (or without the world's design reads) has no plot to lay out.
  const context = plotContext(store);
  if (!context) return null;
  const { describe, starship } = context, starshipId = starship.design_id, rooms = storeCache(roomCaches, store);
  const key = JSON.stringify([starshipId, maxPieces, rows.map(({ design_id, slot, qty }) => [design_id, slot, qty])]);
  if (rooms.has(key)) {
    const room = rooms.get(key);
    rooms.delete(key);
    rooms.set(key, room);
    return room;
  }
  const fit = plotFit(rows, describe, starship);
  const fits = fit.unplaced.length === 0, total = rows.reduce((sum, { qty }) => sum + qty, 0);
  const more = [];
  // The hold one copy smaller, if it was asked about (an agent adding a piece at a time):
  // one copy of X more leaves exactly one fewer of X to add, and no more of anything else.
  const keyOf = (list) => JSON.stringify([starshipId, maxPieces, list.map(({ design_id, slot, qty }) => [design_id, slot, qty])]);
  let parent = null, grown = null;
  for (const row of rows) {
    const smaller = rows.map((other) => other === row ? { ...other, qty: other.qty - 1 } : other).filter(({ qty }) => qty > 0);
    const found = rooms.get(keyOf(smaller));
    if (found?.fits && rows.find(({ design_id }) => design_id === row.design_id) === row) { parent = found; grown = row.design_id; break; }
  }
  if (fits) {
    for (const design_id of [...new Set(rows.map(({ design_id }) => design_id))]) {
      if (!describe(design_id).ok) continue;
      const before = parent?.more.find((entry) => entry.design_id === design_id)?.qty;
      if (design_id === grown && before !== undefined) {
        more.push({ design_id, qty: Math.max(0, before - 1) });
        continue;
      }
      // Added copies join the design's first row, as an add does.
      const first = rows.find((row) => row.design_id === design_id);
      const holds = (k) => plotFit(rows.map((row) => row === first ? { ...row, qty: row.qty + k } : row), describe, starship).unplaced.length === 0;
      let lo = 0, hi = Math.max(0, Math.min(maxPieces - total, before ?? Infinity));
      if (hi && !holds(hi)) {
        while (lo < hi - 1) {
          const mid = (lo + hi) >> 1;
          if (holds(mid)) lo = mid;
          else hi = mid;
        }
        hi = lo;
      }
      more.push({ design_id, qty: hi });
    }
  }
  const unplaced = new Map();
  for (const { design_id } of fit.unplaced) unplaced.set(design_id, (unplaced.get(design_id) ?? 0) + 1);
  const room = { side_m: LANDING.plot_side_m, fits, placed: fit.placed,
    unplaced: [...unplaced].map(([design_id, qty]) => ({ design_id, qty })), more };
  if (rooms.size >= 256) rooms.delete(rooms.keys().next().value);
  rooms.set(key, room);
  return room;
}

// The largest keep-out radius any plot takes: every keep-out lies inside it, inset_m from each edge.
export const MAX_KEEP_OUT_M = (LANDING.plot_side_m - 2 * LANDING.inset_m) / 2;
/**
 * The largest keep-out radius, in whole hundredths of a metre, that a piece of the
 * dense block can take when the block starts `denseStart` metres in: as arrange()
 * places it, its centre on the step grid, behind the start, inside the plot.
 */
function denseRoom(denseStart, rules = LANDING) {
  const { plot_side_m: side, inset_m: inset, step_m: step } = rules;
  for (let k = Math.floor((side - inset - denseStart) / 2 * 100 + 1e-6); k >= 0; k--) {
    const R = k / 100;
    const t = Math.max(Math.ceil((R + inset) / step) * step, Math.ceil((denseStart + R) / step) * step);
    const s = Math.ceil((R + inset) / step) * step;
    if (t + R <= side - inset + 1e-9 && s + R <= side - inset + 1e-9) return R;
  }
  return 0;
}

/** The Starship and the describer a stored hold is laid out with, or null when there is none. */
function plotContext(store) {
  const starshipId = store.stage && store.seededDesign?.('starship.json')?.id;
  if (!starshipId) return null;
  const describe = (id) => describeStored(store, id), ship = describe(starshipId);
  return ship.ok ? { describe, starship: { design_id: starshipId, ...ship } } : null;
}

/**
 * Whether one copy of a stored design can be laid out on an empty plot, and its
 * keep-out radius; null when there is no plot to lay out (no Starship design).
 */
export function plotAlone(store, designId, description = null) {
  const context = plotContext(store);
  if (!context) return null;
  // A description already at hand (a stored summary's, or a draft's) spares reading and modelling the design.
  const design = description ?? context.describe(designId);
  if (!design.ok) return { fits: false, keep_out_m: null, how: null };
  const describe = description ? (id) => id === designId ? description : context.describe(id) : context.describe;
  return { fits: plotFit([{ design_id: designId, slot: -1, qty: 1 }], describe, context.starship).unplaced.length === 0,
    keep_out_m: round2(design.radius_m), how: keepOutHow(design) };
}

/**
 * How a described design's keep-out radius is worked out, in plain words: for a
 * structure (machineModel's structure radius) the distance from the design's
 * origin to the farthest corner of its deployed footprint, or its reactor's
 * keep-out where that is larger; for a machine, the reach of its wheels.
 */
export function keepOutHow(design) {
  if (!design?.ok) return null;
  if (design.kind !== 'placement') return 'a machine keeps others at the reach of its wheels from its centre';
  const [x0, z0, x1, z1] = design.footprint;
  const corner = Math.hypot(Math.max(Math.abs(x0), Math.abs(x1)), Math.max(Math.abs(z0), Math.abs(z1)));
  return Math.abs(corner - design.radius_m) < 0.01
    ? 'a keep-out is the distance from the design\'s origin to the farthest corner of its deployed footprint (as on Mars, not stowed)'
    : 'its keep-out is its reactor\'s, 100 m at 10 kWe growing with the square root of the power, larger than its footprint';
}

/** Why one copy of a design that fits no empty plot can never ship, in plain words. */
export function neverFitsPlot(keepOut, how = null) {
  const side = LANDING.plot_side_m;
  return keepOut > MAX_KEEP_OUT_M
    ? `it can never ship: its keep-out radius of ${keepOut} m does not fit a ${side} m landing plot, which takes keep-outs up to ${MAX_KEEP_OUT_M} m (each ${LANDING.inset_m} m in from the edge)` +
      (how ? `; ${how}` : '')
    : `it can never ship: one copy cannot be laid out on an empty ${side} m landing plot`;
}

/**
 * Refuse a hold its plot cannot lay out whole: 409 plot_full, naming the design
 * being added, and saying what did not fit, against what limit, and why.
 */
export function requirePlotRoom(store, cargo, designId, added, name = () => null) {
  const room = plotRoom(store, cargo);
  if (!room || room.fits) return;
  const context = plotContext(store);
  const rows = cargo.filter(({ qty }) => qty > 0).map(({ design_id, slot, qty }) => ({ design_id, slot, qty }));
  const { pieces } = holdPieces(rows, context.describe);
  const laid = arrange(pieces, context.starship, LANDING);
  const unplaced = laid.unplaced.toSorted((a, b) => a.n - b.n);
  // A copy of the design being added if one is left out, else the first piece left out.
  const first = unplaced.find((piece) => piece.design_id === designId) ?? unplaced[0];
  const alone = plotAlone(store, designId);
  const side = LANDING.plot_side_m, keepOut = alone?.keep_out_m ?? null;
  // With a lane, keep-outs in the block behind it stand between the lane and the far edge.
  const room_keep_out_m = laid.band ? denseRoom(laid.denseStart) : MAX_KEEP_OUT_M;
  // The lane takes room only from the dense block (and banks that overflow into it).
  const lanes = (piece) => laid.band && (piece.role === 'dense' || piece.bank) && piece.R > room_keep_out_m;
  const detail = { design_id: designId, adding: added, plot_side_m: side, keep_out_m: keepOut, max_keep_out_m: MAX_KEEP_OUT_M,
    can_ship: Boolean(alone?.fits), pieces: pieces.length, placed: pieces.length - laid.unplaced.length,
    unplaced_design_id: first.design_id, unplaced_keep_out_m: round2(first.R), lane: Boolean(laid.band), room_keep_out_m };
  const lane = `a lane kept open for machines to drive leaves room for keep-outs up to ${room_keep_out_m} m`;
  let reason;
  if (!alone?.fits) reason = neverFitsPlot(keepOut, alone?.how);
  else if (first.design_id !== designId) {
    const other = name(first.design_id) ?? first.design_id;
    reason = `adding it leaves ${other} (keep-out ${round2(first.R)} m) without room on the ${side} m plot` +
      (lanes(first) ? `: ${lane}` : '');
  } else if (lanes(first)) reason = `${lane}, and its keep-out is ${round2(first.R)} m`;
  else reason = `no room left on the ${side} m plot: ${detail.placed} of the ${pieces.length} pieces would be laid out`;
  const error = refusal(409, 'plot_full', { field: 'design_id', reason, detail });
  error.failures = [{ design_id: designId, qty: added, reason: 'plot_full' }];
  throw error;
}

/**
 * The landing time to reserve in the world at start-up (makeWorld's
 * `landingAt`), or null: the switch is off, or this window has landed. Asking
 * fixes the time for good (account-store.js, landingTime).
 */
export function reserveLanding(store, env = process.env, now = Date.now()) {
  if (env.ADF_LANDING !== 'on') return null;
  const closesAt = store.world().window.closes_at;
  if (store.landingWindow(closesAt)) return null;
  const time = store.landingTime(closesAt, now);
  // A time at or behind the world's last write can never be applied: the world
  // has moved past it (the switch was off across the close). Reserve again, a
  // minute after this start, so the world is never held at it.
  const latest = store.stage?.latestTime?.() ?? 0;
  if (time > latest) return time;
  const again = Math.max(now, latest) + LANDING_DELAY_MS;
  store.moveLandingTime(closesAt, again, now);
  return again;
}

const RETRY_MS = { overloaded: 1000, other: 60000 };
const LANDING_DELAY_MS = 60000;
// The world's refusals of one ship's plot or pieces (server/world.js, landShips).
const shipRefusal = (error) => (error?.status === 409 && /^landing_/.test(error.message) && error.message !== 'landing_late') ||
  (error?.status === 400 && error.message === 'bad_input');

const activeLandings = new WeakMap();
/** Wake the active landing job for `store` so newly launched ships arm their arrival timer at once. */
export function wakeLanding(store) {
  activeLandings.get(store)?.wake?.();
}

/**
 * The landing job. Nothing happens unless `env.ADF_LANDING === 'on'`. `run()`
 * lands the window if its landing time has come on the world's clock and it is
 * not yet recorded; `runTransits()` lands due on-demand in-transit ships as
 * their `lands_at` arrives; `start()` schedules both. The world is always called
 * for the window, even with no ship to land, because it holds back everything at
 * or past the landing time until the landing is applied.
 */
export function makeLanding({ store, world, env = process.env, spots, towards,
  keepOuts, areas, terrain, clock = () => Date.now(), log = console }) {
  const enabled = env.ADF_LANDING === 'on';
  const defaults = landingSites();
  const customSiteData = spots !== undefined || towards !== undefined || keepOuts !== undefined || areas !== undefined;
  spots ??= defaults.spots;
  towards ??= defaults.towards;
  keepOuts ??= defaults.keepOuts;
  areas ??= defaults.areas;
  const siteDataObj = customSiteData ? { spots, towards, keepOuts, areas } : defaults;
  let timer = null, stopped = false, started = false;
  // The ground machines' ways out are tested on: given ({ site: provider } or a
  // Map), or the sites' own terrain files, read when the job is made.
  let ground = terrain instanceof Map ? Object.fromEntries(terrain) : terrain;
  const ready = ground !== undefined || !enabled ? Promise.resolve() : (async () => {
    const { loadTerrainModel } = await import('../shared/terrain/node.js');
    const out = {};
    for (const site of SITES) out[site] = (await loadTerrainModel(site, { dir: env.MARS_ELEVATION_DIR || undefined })).provider();
    ground = out;
  })();
  const closesAt = () => store.world().window.closes_at;
  const landingTime = () => store.landingTime(closesAt(), clock());

  function plan(time = landingTime(), { input = store.landingInput(), only = null } = {}) {
    const starshipId = store.seededDesign('starship.json')?.id;
    if (!starshipId) throw new Error('landing: no starship design seeded');
    const designs = describeCargo(store, [starshipId, ...input.cargo.map(({ design_id }) => design_id)]);
    const ship = designs.get(starshipId);
    if (!ship.ok || ship.kind !== 'placement') throw new Error('landing: the starship design is not a valid structure');
    if (ground === undefined) throw Object.assign(new Error('landing: the ground is still loading'), { status: 503 });
    // Every plot the world holds, landed through this job or not, takes its room.
    // (`only`: one ship laid out again on the one spot it landed on, nothing else around.)
    const plots = only ? [] : SITES.flatMap((site) => (store.stage?.parcels?.(site) ?? []).map(({ rect }) => ({ site, rect })));
    return planLanding({ time, ...input, landed: only ? [] : [...input.landed, ...plots], designs, spots: only ?? spots, towards, areas, keepOuts,
      terrain: ground, starship: { design_id: starshipId, ...ship } });
  }

  /**
   * What stayed aboard a ship the world landed without a record, and what no machine
   * of it can reach: its hold laid out again on the spot it landed on (the layout of
   * one plot depends on nothing else). If that layout is not what the world holds,
   * the pieces aboard are the hold less what landed, with no reason known.
   */
  function restoredDetails(found, time) {
    const hold = store.shipHold(found.ship_id);
    if (!hold) return {};
    const centre = [(found.rect[0] + found.rect[2]) / 2, (found.rect[1] + found.rect[3]) / 2];
    const only = Object.fromEntries(SITES.map((site) => [site, site === found.site ? [centre] : []]));
    const solo = plan(time, { input: { ships: [{ ...hold.ship, site: found.site }], cargo: hold.cargo, landed: [] }, only });
    const laid = solo.landings[0]?.things ?? [];
    if (laid.length === found.things.length && laid.every((t, i) => t.id === found.things[i].id && t.design_id === found.things[i].design_id)) {
      return { kept: solo.kept, unreached: solo.unreached };
    }
    const landed = new Map();
    for (const { design_id } of found.things.slice(1)) landed.set(design_id, (landed.get(design_id) ?? 0) + 1);
    const kept = [];
    for (const { design_id, slot, qty } of hold.cargo) {
      const aboard = qty - (landed.get(design_id) ?? 0);
      landed.set(design_id, Math.max(0, (landed.get(design_id) ?? 0) - qty));
      for (let k = 0; k < aboard; k++) kept.push({ ship_id: found.ship_id, design_id, slot, n: null, reason: 'unknown' });
    }
    return { kept, unreached: [] };
  }

  /**
   * Hand the plan to the world. If it refuses the batch for one ship's plot or
   * pieces, land the ships one at a time in the same turn (the world allows it
   * until it writes past the landing time), so a refused ship stays in transit
   * with its reason and the rest land. If every ship is refused for a window
   * close, release the world's hold with an empty landing.
   *
   * A world that offers it calls `record` with the ships it landed, inside the
   * transaction that lands them, so the records are written with the plots. With a
   * world that does not, they are written straight after, and a run interrupted in
   * between is put right by the next run from what the world holds (run, below).
   */
  function apply(time, landings, record, { onDemand = false } = {}) {
    const call = (batch) => world.landShips({ time, landings: batch, record, ...(onDemand && { onDemand: true }) });
    try {
      const result = call(landings);
      return { landed: result.landed, skipped: result.skipped, refused: result.refused ?? [] };
    } catch (error) {
      if (!shipRefusal(error) || landings.length === 0) throw error;
      log.error?.(`landing: the world refused the batch (${error.message}); landing ship by ship`);
    }
    const out = { landed: [], skipped: [], refused: [] };
    for (const landing of landings) {
      try {
        const result = call([landing]);
        out.landed.push(...result.landed);
        out.skipped.push(...result.skipped);
        for (const refused of result.refused ?? []) out.refused.push(refused);
      } catch (error) {
        if (!shipRefusal(error)) throw error;
        out.refused.push({ ship_id: landing.ship_id, reason: error.message });
      }
    }
    if (!onDemand && !out.landed.length && !out.skipped.length) call([]);
    return out;
  }

  /** The spot a plot stands on: the one whose square it is, or -1 if none is. */
  function spotOf({ site, rect }) {
    const cx = (rect[0] + rect[2]) / 2, cz = (rect[1] + rect[3]) / 2;
    return (spots[site] ?? []).findIndex(([x, z]) => Math.abs(x - cx) < 0.01 && Math.abs(z - cz) < 0.01);
  }

  /**
   * Land any on-demand in-transit ships whose `lands_at` has arrived, and recover
   * any interrupted transit landings already persisted in the world.
   */
  function runTransits() {
    if (!enabled) return { status: 'off', nextAt: null };
    if (typeof store.nextTransitAt !== 'function') return { status: 'idle', nextAt: null };
    const interrupted = (store.worldLandings?.() ?? []).filter((found) => found.launched_at != null);
    if (interrupted.length) {
      const restored = interrupted.map((found) => ({ ...found, spot: spotOf(found), ...restoredDetails(found, found.time) }));
      store.transaction(() => store.recordShips(clock(), restored));
      log.error?.(`landing: ${restored.length} in-transit ship(s) already in world without record, recorded from world: ${restored.map(({ ship_id }) => ship_id).join(', ')}`);
    }
    const nextAt = store.nextTransitAt();
    if (nextAt === null) return { status: 'idle', nextAt: null };
    if (clock() < nextAt) return { status: 'waiting', time: nextAt };
    const landTime = clock();
    const rawDue = store.dueTransitInput(landTime);
    if (!rawDue.ships.length) return { status: 'idle', nextAt: store.nextTransitAt() };
    // Preserve spots already announced for other still-in-transit ships (e.g. if
    // transit_seconds was shortened between launches so a newer ship arrives first).
    const dueIds = new Set(rawDue.ships.map((s) => s.id));
    const otherTransits = (store.activeTransits?.() ?? []).filter((tr) => !dueIds.has(tr.ship_id));
    const reservedByOthers = [];
    if (otherTransits.length) {
      const expected = expectedSpots(store, siteDataObj);
      for (const tr of otherTransits) {
        const spot = expected?.get(tr.ship_id);
        if (spot?.rect) reservedByOthers.push({ ship_id: tr.ship_id, site: tr.site, rect: spot.rect });
      }
    }
    const input = reservedByOthers.length
      ? { ...rawDue, landed: [...rawDue.landed, ...reservedByOthers] }
      : rawDue;
    const landing = plan(landTime, { input });
    const mine = (list, id) => list.filter(({ ship_id }) => ship_id === id);
    const byShip = new Map(landing.landings.map((planned) => [planned.ship_id,
      { ...planned, kept: mine(landing.kept, planned.ship_id), unreached: mine(landing.unreached, planned.ship_id) }]));
    const recorded = new Set();
    const record = ({ landed }) => {
      store.recordShips(landTime, landed.map((id) => byShip.get(id)).filter(Boolean));
      for (const id of landed) recorded.add(id);
    };
    const result = apply(landTime, landing.landings, record, { onDemand: true });
    const applied = new Set([...result.landed, ...result.skipped]), refused = new Set(result.refused.map(({ ship_id }) => ship_id));
    const missing = landing.landings.filter(({ ship_id }) => !applied.has(ship_id) && !refused.has(ship_id)).map(({ ship_id }) => ship_id);
    if (missing.length) throw new Error(`landing: the world did not land ${missing.join(', ')}`);
    const fromWorld = new Map((store.worldLandings?.() ?? []).filter((found) => applied.has(found.ship_id)).map((found) => [found.ship_id, {
      ...found, spot: spotOf(found),
      ...(byShip.has(found.ship_id) ? { kept: byShip.get(found.ship_id).kept, unreached: byShip.get(found.ship_id).unreached }
        : restoredDetails(found, landTime)),
    }]));
    const planned = landing.landings.filter(({ ship_id }) => applied.has(ship_id) && !recorded.has(ship_id) && !fromWorld.has(ship_id))
      .map(({ ship_id }) => byShip.get(ship_id));
    const writing = [...fromWorld.values(), ...planned];
    if (writing.length) store.transaction(() => store.recordShips(landTime, writing));
    const landedNow = landing.landings.filter(({ ship_id }) => applied.has(ship_id)).map(({ ship_id }) => ship_id);
    if (result.refused.length) log.error?.(`landing: ${result.refused.length} in-transit ship(s) refused by the world: ${JSON.stringify(result.refused)}`);
    return { status: 'landed', time: landTime, landed: landedNow, waiting: landing.waiting, empty: landing.empty,
      kept: landing.kept, refused: result.refused, skipped: result.skipped, nextAt: store.nextTransitAt() };
  }

  /**
   * The world is the truth. A ship whose plot the world holds has landed: it is
   * recorded from what the world holds (the plot, its things, the time the world
   * landed it), never from a new plan, and never counted waiting, empty or refused.
   * The other unlaunched ships are planned around every plot the world holds and
   * around spots already reserved for in-transit ships (which land at their own ETA).
   */
  function run() {
    if (!enabled) return { status: 'off' };
    const at = closesAt();
    if (store.landingWindow(at)) return { status: 'done', at };
    const time = landingTime();
    if (clock() < time) return { status: 'waiting', at, time };
    const restored = store.worldLandings().filter((found) => found.launched_at == null)
      .map((landing) => ({ ...landing, spot: spotOf(landing), ...restoredDetails(landing, time) }));
    const rawInput = store.landingInput();
    const inTransit = rawInput.ships.filter((s) => s.launched_at != null);
    const windowShips = rawInput.ships.filter((s) => s.launched_at == null);
    const windowIds = new Set(windowShips.map((s) => s.id));
    const reservedByTransit = [];
    if (inTransit.length) {
      const expected = expectedSpots(store, siteDataObj);
      for (const s of inTransit) {
        const spot = expected?.get(s.id);
        if (spot?.rect) reservedByTransit.push({ ship_id: s.id, site: s.site, rect: spot.rect });
      }
    }
    const windowInput = {
      ships: windowShips,
      cargo: rawInput.cargo.filter((c) => windowIds.has(c.ship_id)),
      landed: [...rawInput.landed, ...reservedByTransit],
    };
    const landing = plan(time, { input: windowInput });
    // Each ship's record carries what stayed aboard it and what no machine of it can reach.
    const mine = (list, id) => list.filter(({ ship_id }) => ship_id === id);
    const byShip = new Map(landing.landings.map((planned) => [planned.ship_id,
      { ...planned, kept: mine(landing.kept, planned.ship_id), unreached: mine(landing.unreached, planned.ship_id) }]));
    const recorded = new Set();
    const record = ({ landed }) => {
      store.recordShips(time, landed.map((id) => byShip.get(id)).filter(Boolean));
      for (const id of landed) recorded.add(id);
    };
    const result = apply(time, landing.landings, record);
    const applied = new Set([...result.landed, ...result.skipped]), refused = new Set(result.refused.map(({ ship_id }) => ship_id));
    const missing = landing.landings.filter(({ ship_id }) => !applied.has(ship_id) && !refused.has(ship_id)).map(({ ship_id }) => ship_id);
    if (missing.length) throw new Error(`landing: the world did not land ${missing.join(', ')}`);
    // A ship the world skipped had a plot already: it is recorded from the world if the
    // world's store has it, from this plan otherwise (a world without one, in tests).
    const before = new Map(restored.map((found) => [found.ship_id, found]));
    const fromWorld = new Map(store.worldLandings().filter((found) => found.launched_at == null).map((found) => [found.ship_id, { ...found, spot: spotOf(found),
      ...(byShip.has(found.ship_id) ? { kept: byShip.get(found.ship_id).kept, unreached: byShip.get(found.ship_id).unreached }
        : before.has(found.ship_id) ? { kept: before.get(found.ship_id).kept, unreached: before.get(found.ship_id).unreached } : restoredDetails(found, time)) }]));
    for (const found of restored) if (!fromWorld.has(found.ship_id)) fromWorld.set(found.ship_id, found);
    const planned = landing.landings.filter(({ ship_id }) => applied.has(ship_id) && !recorded.has(ship_id) && !fromWorld.has(ship_id))
      .map(({ ship_id }) => byShip.get(ship_id));
    // A refused ship stays in transit: no record, its hold kept, reported with the world's reason.
    const landedNow = landing.landings.filter(({ ship_id }) => applied.has(ship_id)).map(({ ship_id }) => ship_id);
    // The summary is rebuilt from the records of this window (written by a world that
    // records in its own transaction, before a failure that stopped the window's
    // record, or now) and, for ships still in transit, from this plan: whatever
    // restarts came between, it lists every landed ship and every piece left aboard.
    const writing = [...fromWorld.values(), ...planned];
    const inTransitIds = new Set(inTransit.map((s) => s.id));
    const windowLandings = store.landings({ windowOnly: true });
    const thisWindow = new Map(windowLandings.filter((row) => row.time >= Date.parse(at) && !inTransitIds.has(row.ship_id)).map((row) => [row.ship_id, row]));
    for (const row of writing) if (!thisWindow.has(row.ship_id)) thisWindow.set(row.ship_id, row);
    const byPiece = (a, b) => compare(a.ship_id, b.ship_id) || (a.n ?? Infinity) - (b.n ?? Infinity);
    const kept = [...[...thisWindow.values()].flatMap((row) => row.kept ?? []),
      ...landing.kept.filter(({ ship_id }) => !thisWindow.has(ship_id))].sort(byPiece);
    const unreached = [...[...thisWindow.values()].flatMap((row) => row.unreached ?? []),
      ...landing.unreached.filter(({ ship_id }) => !thisWindow.has(ship_id))].sort(byPiece);
    const report = { landed: [...new Set([...thisWindow.keys(), ...landedNow])],
      waiting: landing.waiting, empty: landing.empty, kept, ...(unreached.length && { unreached }),
      ...(result.refused.length && { refused: result.refused }),
      ...(restored.length && { restored: restored.map(({ ship_id }) => ship_id) }) };
    store.transaction(() => store.recordLanding(at, { time, landings: writing }, report));
    if (restored.length) log.error?.(`landing: ${restored.length} ship(s) the world had landed without a record, recorded from the world: ${restored.map(({ ship_id }) => ship_id).join(', ')}`);
    if (result.refused.length) log.error?.(`landing: ${result.refused.length} ship(s) refused by the world and left in transit: ${JSON.stringify(result.refused)}`);
    return { status: 'landed', at, time, ...report, skipped: result.skipped };
  }

  function arm(delay) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(tick, Math.max(0, Math.min(delay, MAX_TIMER_MS)));
    timer.unref?.();
  }

  function tick() {
    if (stopped) return;
    const delays = [];

    // Run the window close first so a due reservation is applied and cleared
    // before any on-demand transit at or after `landingAt` executes.
    try {
      const outcome = run();
      if (outcome.status === 'waiting') delays.push(outcome.time - clock());
      else if (outcome.status === 'landed') {
        log.log?.(`landing: ${outcome.landed.length} landed, ${outcome.waiting.length} waiting, ${outcome.empty.length} empty, ${outcome.kept.length} pieces kept`);
      }
    } catch (error) {
      // The world refuses while it is busy (503 overloaded): try again shortly.
      // Anything else is logged and tried again a minute later; the world holds
      // its landing time meanwhile, so nothing is lost by waiting.
      const busy = error?.status === 503;
      if (!busy) log.error?.('landing:', error);
      if (error?.message === 'landing_late') {
        // The world wrote past the reserved time: reserve again a minute on.
        // A world that can move its hold is told; otherwise the next start
        // applies the new time (reserveLanding). Neither step may stop the
        // retry below: a failure is logged and the job tries again.
        let again = null;
        try {
          again = Math.max(clock(), store.stage?.latestTime?.() ?? 0) + LANDING_DELAY_MS;
          store.moveLandingTime(closesAt(), again, clock());
        } catch (failure) {
          log.error?.('landing: could not record a new landing time:', failure);
        }
        if (again !== null) {
          try {
            if (world.moveLanding) world.moveLanding(again);
            else log.error?.('landing: the world holds a landing time it cannot apply; restart the server to land at the new time');
          } catch (failure) {
            log.error?.('landing: the world could not move its landing hold:', failure);
          }
        }
      }
      delays.push(busy ? RETRY_MS.overloaded : RETRY_MS.other);
    }

    try {
      const transit = runTransits();
      if (transit.status === 'waiting') delays.push(transit.time - clock());
      else if (transit.status === 'landed') {
        log.log?.(`landing (salvo): ${transit.landed.length} landed, ${transit.waiting.length} waiting, ${transit.empty.length} empty, ${transit.kept.length} pieces kept`);
        if (transit.nextAt !== null) {
          delays.push(transit.landed.length === 0 ? RETRY_MS.other : transit.nextAt - clock());
        }
      }
    } catch (error) {
      const busy = error?.status === 503 || error?.message === 'landing_late';
      if (!busy) log.error?.('landing (salvo):', error);
      delays.push(busy ? RETRY_MS.overloaded : RETRY_MS.other);
    }

    if (delays.length) arm(Math.min(...delays));
  }

  const job = {
    enabled, plan, run, runTransits, ready,
    getGround: () => ground,
    wake() {
      if (!enabled || stopped || !started) return;
      ready.then(() => { if (!stopped) arm(0); }, () => {});
    },
    start() {
      if (enabled) {
        started = true;
        ready.then(tick, (error) => log.error?.('landing: cannot read the ground:', error));
      }
      return enabled;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (activeLandings.get(store) === job) activeLandings.delete(store);
    },
  };
  if (enabled) activeLandings.set(store, job);
  return job;
}
