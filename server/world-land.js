// Who may do what where. This module is the whole land policy of the Mars
// world: plots, work claims, FOUNDER areas and the rights that follow from
// them. The engine asks it and never decides for itself, so loosening a rule
// means changing this file only.
//
// - A plot is the square a landed ship gives its owner.
// - A claim is an extra rectangle an owner registers on open ground.
// - An area is a FOUNDER polygon from the site layout (district, quarry,
//   stockpile, landing zone).
// Everything else is open ground.
//
// Work stays in the owner's parcels, or the exhibit's areas for FOUNDER.
// A foreign machine may cross an open plot, but may stand only outside it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ApiError } from './input.js';
import { bounds, overlaps, Space } from './world-space.js';

const SOL_MS = 88775244;
export const LAND = {
  plot_side_m: 120,
  claims_per_ship: 0,
  claim_area_m2: 10000,
  claim_min_side_m: 4,
  claim_max_side_m: 400,
  claim_lapse_ms: 7 * SOL_MS,
  // Open ground every parcel keeps clear of another owner's parcel, so a row
  // of claims can never close a passage.
  gap_m: 8,
  // A claim may not narrow or cut the open ground within this distance.
  passage_window_m: 64,
  coordinate_m: 100000,
  // Plots one owner may be granted by the development route.
  dev_plots: 2,
};
export const AREA_KINDS = ['district', 'quarry', 'stockpile', 'landing_zone'];

const refuse = (status, code) => { throw new ApiError(status, code); };
const finite = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const inside = (rect, x, z, pad = 0) => x >= rect[0] - pad && x <= rect[2] + pad && z >= rect[1] - pad && z <= rect[3] + pad;
const strictly = (a, b) => a[0] < b[2] && a[1] < b[3] && a[2] > b[0] && a[3] > b[1];
const grow = (rect, m) => [rect[0] - m, rect[1] - m, rect[2] + m, rect[3] + m];

export function inPolygon(polygon, x, z) {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, az] = polygon[i], [bx, bz] = polygon[j];
    if ((az > z) !== (bz > z) && x < ax + (z - az) * (bx - ax) / (bz - az)) hit = !hit;
  }
  return hit;
}

// Does the segment a-b pass through the rectangle? (Liang and Barsky.)
export function crossesRect(a, b, rect) {
  let t0 = 0, t1 = 1;
  const d = [b[0] - a[0], b[1] - a[1]];
  for (let axis = 0; axis < 2; axis++) {
    const lo = rect[axis] - a[axis], hi = rect[axis + 2] - a[axis];
    if (d[axis] === 0) {
      if (lo > 0 || hi < 0) return false;
      continue;
    }
    let near = lo / d[axis], far = hi / d[axis];
    if (near > far) [near, far] = [far, near];
    t0 = Math.max(t0, near);
    t1 = Math.min(t1, far);
    if (t0 > t1) return false;
  }
  return true;
}

const side = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const edges = (polygon) => polygon.map((a, i) => [a, polygon[(i + 1) % polygon.length]]);
const corners = ([x0, z0, x1, z1]) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];

function segmentsCross(a, b, c, d) {
  if (!overlaps(bounds(a, b, 0), bounds(c, d, 0))) return false;
  return side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0;
}

const nearSegment = (p, a, b, pad) => {
  const dx = b[0] - a[0], dz = b[1] - a[1], d = dx * dx + dz * dz;
  const t = d ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / d)) : 0;
  return (p[0] - a[0] - t * dx) ** 2 + (p[1] - a[1] - t * dz) ** 2 <= pad * pad;
};

export function segmentMeetsRect(a, b, rect, pad) {
  if (crossesRect(a, b, rect)) return true;
  if (!crossesRect(a, b, grow(rect, pad))) return false;
  const near = ([x, z]) => (x - Math.max(rect[0], Math.min(rect[2], x))) ** 2
    + (z - Math.max(rect[1], Math.min(rect[3], z))) ** 2 <= pad * pad;
  return near(a) || near(b) || corners(rect).some((p) => nearSegment(p, a, b, pad));
}

export function polygonMeetsRect(polygon, rect) {
  return corners(rect).some(([x, z]) => inPolygon(polygon, x, z))
    || edges(polygon).some(([a, b]) => crossesRect(a, b, rect));
}

function polygonHolds(polygon, p, pad = 0) {
  return inPolygon(polygon, ...p) || edges(polygon).some(([a, b]) => nearSegment(p, a, b, pad));
}

function polygonCovers(polygon, box) {
  // A concave edge may come in between two corners that are both inside.
  return corners(box).every((p) => polygonHolds(polygon, p)) && !edges(polygon).some(([a, b]) =>
    crossesRect(a, b, grow(box, -1e-8)));
}

// Is the box inside the union of the rectangles?
export function covered(box, rects) {
  let pieces = [box];
  for (const r of rects) {
    const next = [];
    for (const p of pieces) {
      if (!strictly(p, r)) { next.push(p); continue; }
      if (p[0] < r[0]) next.push([p[0], p[1], r[0], p[3]]);
      if (p[2] > r[2]) next.push([r[2], p[1], p[2], p[3]]);
      const x0 = Math.max(p[0], r[0]), x1 = Math.min(p[2], r[2]);
      if (p[1] < r[1]) next.push([x0, p[1], x1, r[1]]);
      if (p[3] > r[3]) next.push([x0, r[3], x1, p[3]]);
    }
    pieces = next;
    if (!pieces.length) return true;
  }
  return false;
}

/** FOUNDER polygons of a site layout: `areas: [{id, kind, polygon, closed?}]`. */
export function parseAreas(raw, site = '') {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 256) throw new Error('invalid areas list');
  const ids = new Set();
  return raw.map((area) => {
    const { id, kind, polygon, closed = false, name } = area ?? {};
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || ids.has(id)) throw new Error('invalid or duplicate area id');
    ids.add(id);
    if (!AREA_KINDS.includes(kind)) throw new Error('invalid area kind');
    if (!Array.isArray(polygon) || polygon.length < 3 || polygon.length > 64 ||
        !polygon.every((p) => finite(p) && p.every((v) => Math.abs(v) <= LAND.coordinate_m))) throw new Error('invalid area polygon');
    if (typeof closed !== 'boolean') throw new Error('invalid area flag');
    const xs = polygon.map((p) => p[0]), zs = polygon.map((p) => p[1]);
    const rect = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
    const rectangle = polygon.length === 4 && corners(rect).every((p) => polygon.some(([x, z]) => p[0] === x && p[1] === z));
    return { id: 'area-' + site + '-' + id, kind: 'area', use: kind, name: typeof name === 'string' ? name.slice(0, 120) : id,
      polygon, rect, rectangle, open: false };
  });
}

/** Areas from the Season 0 layouts that ship with the server, by site. */
export function loadSiteAreas(sites, dir = fileURLToPath(new URL('../content/season0', import.meta.url))) {
  const areas = new Map();
  for (const site of sites) {
    try {
      areas.set(site, parseAreas(JSON.parse(readFileSync(dir + '/site-' + site + '.json', 'utf8')).areas, site));
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('world land: site-%s.json: %s', site, error.message);
      areas.set(site, []);
    }
  }
  return areas;
}

/**
 * Feed bins of the Season 0 layouts, by site: a map from thing ID to kilograms
 * of soil an hour. A layout states them as
 * `"feeds": [{ "placement": "<key>", "kg_per_h": 370 }]`, where the key is a
 * placement's `key`; the bin is the placement with that key and its rate is
 * what its plant takes.
 */
export function loadSiteFeeds(sites, dir = fileURLToPath(new URL('../content/season0', import.meta.url))) {
  const feeds = new Map();
  for (const site of sites) {
    const found = new Map();
    try {
      const raw = JSON.parse(readFileSync(dir + '/site-' + site + '.json', 'utf8')).feeds ?? [];
      if (!Array.isArray(raw) || raw.length > 64) throw new Error('invalid feeds list');
      for (const { placement, kg_per_h } of raw) {
        if (typeof placement !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(placement) || !(kg_per_h > 0) || !(kg_per_h <= 1e7)) throw new Error('invalid feed');
        found.set('season0-' + site + '-key-' + placement, kg_per_h);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('world land: site-%s.json: %s', site, error.message);
    }
    feeds.set(site, found);
  }
  return feeds;
}

export const CLAIMS_OFF_NOTE = 'Work claims are off in this season; plots come from landed ships.';

export const landLimits = (config = LAND) => ({
  plot_side_m: config.plot_side_m,
  claims_per_ship: config.claims_per_ship,
  ...(!config.claims_per_ship && { claims_note: CLAIMS_OFF_NOTE }),
  claim_area_m2: config.claim_area_m2,
  claim_lapse_ms: config.claim_lapse_ms,
  gap_m: config.gap_m,
});

export const parcelView = (p) => ({
  id: p.id, kind: p.kind, ...(p.site && { site: p.site }), ...(p.use && { use: p.use }), ...(p.name && { name: p.name }),
  owner: p.owner, rect: p.rect, ...(p.polygon && { polygon: p.polygon }), open: p.open,
  ...(p.ship !== undefined && { ship: p.ship }), ...(p.kind === 'claim' && { worked: p.worked, lapses: p.worked + p.lapse }),
});

export class Land {
  constructor(site, founder, config = LAND) {
    this.site = site;
    this.founder = founder;
    this.config = config;
    this.index = new Space();
    this.parcels = new Map();
    this.byOwner = new Map();
    this.revision = 0;
  }

  limits() { return landLimits(this.config); }

  add(parcel) {
    this.remove(parcel.id);
    if (parcel.site === undefined && this.site) parcel.site = this.site;
    if (parcel.kind === 'claim') parcel.lapse = this.config.claim_lapse_ms;
    this.parcels.set(parcel.id, parcel);
    this.index.add(parcel.id, parcel.rect, parcel);
    const list = this.byOwner.get(parcel.owner.id) ?? [];
    list.push(parcel);
    this.byOwner.set(parcel.owner.id, list);
    this.revision++;
  }

  remove(id) {
    const old = this.parcels.get(id);
    if (!old) return;
    this.parcels.delete(id);
    this.index.remove(id);
    const list = this.byOwner.get(old.owner.id).filter((p) => p.id !== id);
    if (list.length) this.byOwner.set(old.owner.id, list);
    else this.byOwner.delete(old.owner.id);
    this.revision++;
  }

  holds(parcel, x, z, pad = 0) {
    return inside(parcel.rect, x, z, pad) && (!parcel.polygon || parcel.rectangle || polygonHolds(parcel.polygon, [x, z], pad));
  }

  owned(owner) { return this.byOwner.get(owner) ?? []; }
  plots(owner) { return this.owned(owner).filter((p) => p.kind === 'plot').length; }
  /** Ships an owner has landed at this site: one plot each. */
  ships(owner) { return owner === this.founder ? 1 : this.plots(owner); }
  near(box) { return this.index.find(box); }
  at(x, z) { return this.near([x, z, x, z]).filter((p) => this.holds(p, x, z)); }

  /** May this owner dig, dump or hold a work area over the whole box? */
  mayWork(owner, box) {
    const own = this.near(box).filter((p) => p.owner.id === owner && (p.kind === 'area') === (owner === this.founder));
    if (own.some((p) => p.polygon && !p.rectangle && polygonCovers(p.polygon, box))) return true;
    const rects = own.filter((p) => !p.polygon || p.rectangle).map((p) => p.rect);
    return rects.length > 0 && covered(box, rects);
  }

  admits(owner, parcel, visitPlot, lessor) {
    return parcel.owner.id === owner || parcel.kind === 'plot' && (parcel.id === visitPlot || parcel.owner.id === lessor);
  }

  closedTo(owner, parcel, visitPlot, lessor) {
    return !this.admits(owner, parcel, visitPlot, lessor) && (parcel.kind === 'area' || !parcel.open);
  }

  /** May a machine of this owner stand or stop here? */
  mayEnter(owner, x, z, pad = 0, visitPlot, lessor) {
    return !this.index.query([x - pad, z - pad, x + pad, z + pad], null,
      (p) => !this.admits(owner, p, visitPlot, lessor) && this.holds(p, x, z, pad));
  }

  /** A closed parcel a machine starts inside is ignored so it can drive out. */
  blocks(owner, a, b, pad = 0, visitPlot, lessor) {
    return this.index.query(bounds(a, b, pad), null, (p) => {
      if (!this.closedTo(owner, p, visitPlot, lessor) || this.holds(p, a[0], a[1], pad)) return false;
      if (!p.polygon || p.rectangle) return crossesRect(a, b, grow(p.rect, pad));
      if (!crossesRect(a, b, grow(p.rect, pad))) return false;
      return inPolygon(p.polygon, ...b) || edges(p.polygon).some(([c, d]) => segmentsCross(a, b, c, d)
        || nearSegment(c, a, b, pad) || nearSegment(d, a, b, pad) || nearSegment(b, c, d, pad));
    });
  }

  /** Parcels closed to this owner that overlap the box. */
  closedIn(owner, box) {
    return this.near(box).filter((p) => this.closedTo(owner, p));
  }

  /**
   * Why this owner cannot have this rectangle, or null. `world` supplies what
   * the land module cannot see: keep-outs, roads, machines and passages.
   */
  problem(owner, rect, kind, world) {
    const c = this.config, [x0, z0, x1, z1] = rect;
    const w = x1 - x0, h = z1 - z0;
    if (![x0, z0, x1, z1].every((v) => Number.isFinite(v) && Math.abs(v) <= c.coordinate_m)) return 'bad_input';
    if (kind === 'claim') {
      if (!c.claims_per_ship) return 'not_found';
      if (w < c.claim_min_side_m || h < c.claim_min_side_m || w > c.claim_max_side_m || h > c.claim_max_side_m ||
          w * h > c.claim_area_m2 + 1e-6) return 'claim_size';
      const claims = this.owned(owner.id).filter((p) => p.kind === 'claim').length;
      if (claims >= c.claims_per_ship * this.plots(owner.id)) return 'claim_limit';
    }
    const near = grow(rect, c.gap_m);
    for (const p of this.near(near)) {
      if (p.kind === 'area') {
        if (polygonMeetsRect(p.polygon, rect)) return 'founder_area';
      } else if (p.owner.id === owner.id) {
        if (strictly(p.rect, rect) && kind === 'plot') return 'taken';
      } else if (strictly(p.rect, near)) return 'taken';
    }
    return world.keepOut(rect) ? 'keep_out' : world.road(rect) ? 'road'
      : world.occupied(owner, rect) ? 'occupied' : world.cutsPassage(owner, rect) ? 'blocks_route' : null;
  }

  claim(owner, input, time, world) {
    const from = input?.from, to = input?.to;
    if (!finite(from) || !finite(to)) refuse(400, 'bad_input');
    const rect = [Math.min(from[0], to[0]), Math.min(from[1], to[1]), Math.max(from[0], to[0]), Math.max(from[1], to[1])];
    const problem = this.problem(owner, rect, 'claim', world);
    if (problem) refuse(problem === 'bad_input' ? 400 : 409, problem);
    return { kind: 'claim', site: this.site, owner: { id: owner.id, name: owner.name }, rect, open: false, created: time, worked: time };
  }

  plot(owner, pos, side, time, world, ship) {
    if (!finite(pos) || !Number.isFinite(side) || side < 8 || side > 1000) refuse(400, 'bad_input');
    const half = side / 2, rect = [pos[0] - half, pos[1] - half, pos[0] + half, pos[1] + half];
    const problem = this.problem(owner, rect, 'plot', world);
    if (problem) refuse(problem === 'bad_input' ? 400 : 409, problem);
    return { kind: 'plot', site: this.site, owner: { id: owner.id, name: owner.name }, rect, open: false, ship, created: time, worked: time };
  }

  lapsed(time) {
    const out = [];
    for (const p of this.parcels.values()) if (p.kind === 'claim' && time - p.worked > p.lapse) out.push(p);
    return out;
  }
}
