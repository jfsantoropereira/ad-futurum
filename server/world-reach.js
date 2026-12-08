// A coarse map of where wheels can go at all, kept per site and filled in on
// demand. It answers one question cheaply: can this owner's machine get from
// here to there within the route planner's working area? It only ever errs
// towards "maybe": a cell counts as closed only when the provider forbids
// every sample in it, a placement's keep-out covers it, or a closed parcel
// covers it. Slopes are left to the route search, which can zigzag.
import { CELL_M as GROUND_CELL_M, TILE_CELLS } from '../shared/ground.js';
import { Heap } from '../shared/sim/heap.js';
import { ROUTE_LIMITS } from '../shared/sim/route.js';

const CELL_M = 2;
const CHUNK = 64;
const CHUNK_M = CELL_M * CHUNK;
const MAX_CHUNKS = 4096;
const EDGE_CACHE_SIZE = 64000;
const key = (cx, cz) => cx + ':' + cz;
const STENCIL = [[0, 0], [-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]];
const complete = (steps) => {
  let result;
  do { result = steps.next(); } while (!result.done);
  return result.value;
};

export class Reach {
  constructor(site) {
    this.site = site;
    this.chunks = new Map();
    this.landRevision = -1;
    this.spaceRevision = -1;
    // Soil dumped over ice can be driven on, so an edited cell is left open.
    // (A provider that can say "ice or not" outright is asked that: the full material of a point
    // costs it several height samples, and this map asks at four thousand points a chunk.)
    const ice = site.provider.iceAt ?? ((x, z) => site.ground.baseMaterialAt(x, z) === 'ice');
    this.allowed = (x, z) => !ice(x, z) || site.ground.editedAt(x, z, CELL_M);
    this.builds = 0;
    this.terrainEdges = new Map();
    this.localEdges = new Map();
    this.olderEdges = new Map();
    this.tileIds = new WeakMap();
    this.tileSerial = 0;
    this.revision = 0;
  }

  // Only reuse the wheel test on unedited terrain. Callers still account
  // for the same work and check access and placements for every search.
  *terrainEdge(key, test) {
    let value = this.terrainEdges.get(key);
    if (value === undefined) {
      value = yield* test();
      if (this.terrainEdges.size >= 250000) this.terrainEdges.delete(this.terrainEdges.keys().next().value);
      this.terrainEdges.set(key, value);
    }
    return value;
  }

  // Every wheel reads the tiles under a corridor around the leg. An edit
  // replaces those tile objects. Unrelated work need not discard these tests.
  *localEdge(prefix, a, b, pad, ground, test) {
    const tile = GROUND_CELL_M * TILE_CELLS;
    const tx0 = Math.floor((Math.min(a[0], b[0]) - pad) / tile);
    const tz0 = Math.floor((Math.min(a[1], b[1]) - pad) / tile);
    const tx1 = Math.floor((Math.max(a[0], b[0]) + pad) / tile);
    const tz1 = Math.floor((Math.max(a[1], b[1]) + pad) / tile);
    const stamp = () => {
      let s = '';
      for (let tz = tz0; tz <= tz1; tz++) for (let tx = tx0; tx <= tx1; tx++) {
        const ref = ground.tileAt(tx, tz);
        let id = ref ? this.tileIds.get(ref) : 0;
        if (id === undefined) {
          id = ++this.tileSerial;
          this.tileIds.set(ref, id);
        }
        s += ':' + id;
      }
      return s;
    };
    const before = stamp(), cacheKey = prefix + ':' + a.join() + ':' + b.join() + before;
    const known = this.localEdges.get(cacheKey) ?? this.olderEdges.get(cacheKey);
    if (known !== undefined) return known;
    const value = yield* test();
    // A sliced test can see an edit while another machine's job runs.
    if (stamp() === before) {
      if (this.localEdges.size >= EDGE_CACHE_SIZE) {
        this.olderEdges = this.localEdges;
        this.localEdges = new Map();
      }
      this.localEdges.set(cacheKey, value);
    }
    return value;
  }

  /** Forget cells under a box whose obstacles changed. */
  invalidate(box) {
    this.revision++;
    const [x0, z0, x1, z1] = box.map((v) => Math.floor(v / CHUNK_M));
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > this.chunks.size) {
      for (const [k, chunk] of this.chunks) {
        if (chunk.cx >= x0 && chunk.cx <= x1 && chunk.cz >= z0 && chunk.cz <= z1) this.chunks.delete(k);
      }
      return;
    }
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) this.chunks.delete(key(cx, cz));
  }

  // Label the open cells of one chunk by 8-connected component. 0 is closed.
  // `extra` is a rectangle to treat as closed as well, and `pad` widens every
  // closed parcel by that much.
  *label(cx, cz, extra, pad = 0) {
    const { site } = this, x0 = cx * CHUNK_M, z0 = cz * CHUNK_M;
    const box = [x0, z0, x0 + CHUNK_M, z0 + CHUNK_M];
    const parcels = site.land.near(pad ? [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad] : box).filter((p) => !p.open);
    const keepOuts = site.space.entries.size ? site.space.find(box, null) : [];
    const labels = new Uint16Array(CHUNK * CHUNK), stack = [];
    const open = new Uint8Array(CHUNK * CHUNK);
    for (let j = 0; j < CHUNK; j++) for (let i = 0; i < CHUNK; i++) {
      if (i === 0 && j > 0 && j % 4 === 0) yield 0;
      const x = x0 + (i + 0.5) * CELL_M, z = z0 + (j + 0.5) * CELL_M;
      if (extra && x >= extra[0] && x <= extra[2] && z >= extra[1] && z <= extra[3]) continue;
      if (parcels.length && parcels.some((p) => site.land.holds(p, x, z, pad))) continue;
      if (keepOuts.length && keepOuts.some((entry) => Math.hypot(entry.center[0] - x, entry.center[1] - z) < (entry.vehicle_r ?? entry.r))) continue;
      for (const [dx, dz] of STENCIL) {
        if (this.allowed(x + dx, z + dz)) { open[j * CHUNK + i] = 1; break; }
      }
    }
    let count = 0, scanned = 0;
    for (let start = 0; start < open.length; start++) {
      if (!open[start] || labels[start]) continue;
      labels[start] = ++count;
      stack.push(start);
      while (stack.length) {
        if (++scanned % 256 === 0) yield 0;
        const o = stack.pop(), i = o % CHUNK, j = (o - i) / CHUNK;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const ni = i + di, nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= CHUNK || nj >= CHUNK) continue;
          const n = nj * CHUNK + ni;
          if (open[n] && !labels[n]) { labels[n] = count; stack.push(n); }
        }
      }
    }
    return { cx, cz, labels, count, links: [] };
  }

  // Pairs of labels that touch across the border between two neighbouring
  // chunks. Kept on the first chunk for as long as its neighbour is the same.
  links(a, b, side) {
    const cached = a.links[side];
    if (cached?.with === b) return cached.pairs;
    const seen = new Set(), pairs = [];
    const touch = (la, lb) => {
      if (!la || !lb || seen.has(la * 65536 + lb)) return;
      seen.add(la * 65536 + lb);
      pairs.push(la, lb);
    };
    const last = CHUNK - 1;
    if (side === 0) for (let j = 0; j < CHUNK; j++) {
      for (let d = -1; d <= 1; d++) if (j + d >= 0 && j + d < CHUNK) touch(a.labels[j * CHUNK + last], b.labels[(j + d) * CHUNK]);
    } else if (side === 1) for (let i = 0; i < CHUNK; i++) {
      for (let d = -1; d <= 1; d++) if (i + d >= 0 && i + d < CHUNK) touch(a.labels[last * CHUNK + i], b.labels[i + d]);
    } else if (side === 2) touch(a.labels[CHUNK * CHUNK - 1], b.labels[0]);
    else touch(a.labels[last * CHUNK], b.labels[last]);
    a.links[side] = { with: b, pairs };
    return pairs;
  }

  *buildChunk(cx, cz) {
    const k = key(cx, cz);
    let chunk = this.chunks.get(k);
    while (!chunk) {
      const revision = this.revision;
      const result = yield* this.label(cx, cz);
      if (revision !== this.revision) {
        chunk = this.chunks.get(k);
        continue;
      }
      if (this.chunks.size >= MAX_CHUNKS) this.chunks.delete(this.chunks.keys().next().value);
      chunk = result;
      this.chunks.set(k, chunk);
      this.builds++;
    }
    return chunk;
  }

  chunk(cx, cz) {
    return complete(this.buildChunk(cx, cz));
  }

  /**
   * Components of the open ground inside a box of chunks, joined across chunk
   * borders. `get(cx, cz)` supplies each chunk. Returns find(node) over node
   * ids `chunkIndex * 65536 + label`.
   */
  join(x0, z0, x1, z1, get) {
    const parent = new Map();
    const find = (a) => {
      let root = a;
      while (parent.has(root)) root = parent.get(root);
      while (parent.has(a)) { const next = parent.get(a); parent.set(a, root); a = next; }
      return root;
    };
    const union = (a, b) => {
      a = find(a); b = find(b);
      if (a !== b) parent.set(a, b);
    };
    const width = x1 - x0 + 1;
    const id = (cx, cz, label) => ((cz - z0) * width + cx - x0) * 65536 + label;
    const link = (cx, cz, nx, nz, side) => {
      const pairs = this.links(get(cx, cz), get(nx, nz), side);
      for (let i = 0; i < pairs.length; i += 2) union(id(cx, cz, pairs[i]), id(nx, nz, pairs[i + 1]));
    };
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) {
      if (cx < x1) link(cx, cz, cx + 1, cz, 0);
      if (cz < z1) {
        link(cx, cz, cx, cz + 1, 1);
        if (cx < x1) link(cx, cz, cx + 1, cz + 1, 2);
        if (cx > x0) link(cx, cz, cx - 1, cz + 1, 3);
      }
    }
    return { find, union, id };
  }

  /** Build the cells around a point a slice at a time, so no one turn pays for a whole district. */
  *warm(from, reach_m = 256) {
    const [x0, z0, x1, z1] = [from[0] - reach_m, from[1] - reach_m, from[0] + reach_m, from[1] + reach_m].map((v) => Math.floor(v / CHUNK_M));
    // One slice a chunk whether it had to be built or not: what a search costs
    // its owner must not depend on what happens to be in memory.
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) {
      yield* this.buildChunk(cx, cz);
      yield;
    }
  }

  /**
   * False only when no route can exist from `from` to `to` for this owner
   * within `reach_m` of `from`. Parcels the machine may enter or escape count
   * as open ground joined to all they touch.
   */
  connected(owner, from, to, reach_m = 256, visitPlot, lessor) {
    const { site } = this, land = site.land;
    const box = [from[0] - reach_m, from[1] - reach_m, from[0] + reach_m, from[1] + reach_m];
    if (to[0] < box[0] || to[0] > box[2] || to[1] < box[1] || to[1] > box[3]) return false;
    const [x0, z0, x1, z1] = box.map((v) => Math.floor(v / CHUNK_M));
    const { find, union, id } = this.join(x0, z0, x1, z1, (cx, cz) => this.chunk(cx, cz));
    const labelAt = (x, z) => {
      const gx = Math.floor(x / CELL_M), gz = Math.floor(z / CELL_M);
      const cx = Math.floor(gx / CHUNK), cz = Math.floor(gz / CHUNK);
      if (cx < x0 || cx > x1 || cz < z0 || cz > z1) return 0;
      const label = this.chunk(cx, cz).labels[(gz - cz * CHUNK) * CHUNK + gx - cx * CHUNK];
      return label && id(cx, cz, label);
    };
    // A parcel this machine may cross is one node joined to its whole rim.
    let parcels = 0;
    const bridge = (p) => {
      const node = -(++parcels), [px0, pz0, px1, pz1] = p.rect;
      const step = CELL_M / 2;
      for (let x = px0 - CELL_M; x <= px1 + CELL_M; x += step) {
        for (const z of [pz0 - CELL_M, pz1 + CELL_M]) { const l = labelAt(x, z); if (l) union(node, l); }
      }
      for (let z = pz0 - CELL_M; z <= pz1 + CELL_M; z += step) {
        for (const x of [px0 - CELL_M, px1 + CELL_M]) { const l = labelAt(x, z); if (l) union(node, l); }
      }
      return node;
    };
    const nodes = new Map();
    for (const p of land.near(box)) {
      if (p.open) continue;
      if (!land.closedTo(owner, p, visitPlot, lessor) || land.holds(p, from[0], from[1])) nodes.set(p.id, bridge(p));
    }
    // An endpoint in a closed cell takes the open cells around it.
    const around = (point, start) => {
      const out = [];
      for (const p of land.at(point[0], point[1])) {
        if (nodes.has(p.id)) out.push(nodes.get(p.id));
        else if (land.closedTo(owner, p, visitPlot, lessor)) return start ? null : [];
      }
      if (out.length) return out;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const l = labelAt(point[0] + dx * CELL_M, point[1] + dz * CELL_M);
        if (l) out.push(l);
      }
      return out.length || !start ? out : null;
    };
    const a = around(from, true), b = around(to, false);
    if (a === null) return true;
    const roots = new Set(a.map(find));
    return b.some((node) => roots.has(find(node)));
  }

  /**
   * Would closing this rectangle split open ground that is joined today,
   * within `window_m` of it? Every closed parcel is taken `clearance_m` wider
   * than it is, so a passage has to stay twice that wide to count.
   */
  cuts(rect, window_m, clearance_m = 0) {
    const box = [rect[0] - window_m, rect[1] - window_m, rect[2] + window_m, rect[3] + window_m];
    const [x0, z0, x1, z1] = box.map((v) => Math.floor(v / CHUNK_M));
    const wide = [rect[0] - clearance_m, rect[1] - clearance_m, rect[2] + clearance_m, rect[3] + clearance_m];
    const open = new Map(), closed = new Map();
    const chunks = (cache, extra) => (cx, cz) => {
      const k = key(cx, cz);
      if (!cache.has(k)) cache.set(k, complete(this.label(cx, cz, extra, clearance_m)));
      return cache.get(k);
    };
    const before = this.join(x0, z0, x1, z1, chunks(open, null));
    const after = this.join(x0, z0, x1, z1, chunks(closed, wide));
    // Each component that was whole must still be one piece.
    const pieces = new Map();
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) {
      const old = open.get(key(cx, cz)).labels, now = closed.get(key(cx, cz)).labels;
      for (let o = 0; o < now.length; o++) {
        if (!now[o]) continue;
        const was = before.find(before.id(cx, cz, old[o])), is = after.find(after.id(cx, cz, now[o]));
        const seen = pieces.get(was);
        if (seen === undefined) pieces.set(was, is);
        else if (seen !== is) return true;
      }
    }
    return false;
  }
}

// A site route uses the same directed wheel and clearance tests as a local
// leg. The grid is fixed in site coordinates, so neither the cache nor the
// number of scheduler turns changes the route.
const DIRECTIONS = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
const span = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const SITE_ROUTE_M = 6144;
export const DRIVE_LEG_M = 120;

// The shared local search takes a synchronous edge test. The server's wheel
// test cooperates within long edges too, so the local search must delegate it.
export function* searchLocalRoute(from, to, { blocked, edge, grid_m, minGrid_m = ROUTE_LIMITS.grid_m,
  maxExpansions = ROUTE_LIMITS.expansions, maxSamples = ROUTE_LIMITS.samples }) {
  const reach = ROUTE_LIMITS.max_m, distance = span(from, to);
  let samples = 0, expansions = 0, order = 0;
  const result = (path) => ({ path, samples, expansions });
  if (distance > reach) return result(null);
  const clear = function* (a, b) {
    // Dividing a wheel-tested line after the search changes where it is sampled.
    if (samples >= maxSamples || span(a, b) > DRIVE_LEG_M || blocked(a, b)) return false;
    const taken = yield* edge(a, b);
    samples += Math.abs(taken);
    return taken > 0;
  };
  if (yield* clear(from, to)) return result([from, to]);

  const grid = grid_m ?? (distance >= 48 ? 8 : distance >= 24 ? 4 : ROUTE_LIMITS.grid_m);
  const finerGrid = grid > ROUTE_LIMITS.grid_m ? ROUTE_LIMITS.grid_m : minGrid_m;
  const coarse = grid > finerGrid;
  const limit = coarse ? Math.max(1, Math.floor(maxExpansions / 2)) : maxExpansions;
  const sampleLimit = coarse ? Math.max(samples, Math.floor(maxSamples / 2)) : maxSamples;
  const open = new Heap((a, b) => a.score < b.score || a.score === b.score &&
    (a.remaining < b.remaining || a.remaining === b.remaining && a.order < b.order));
  const start = { x: 0, z: 0, point: from, cost: 0, score: distance, remaining: distance, order: order++ };
  const nodes = new Map([[key(0, 0), start]]);
  open.push(start);
  while (open.first && expansions < limit && samples < sampleLimit) {
    const node = open.pop();
    if (node !== nodes.get(key(node.x, node.z))) continue;
    // Eight paths out of a node can still be many wheel samples.
    yield ++expansions % 12 === 0 ? undefined : 0;
    if (span(node.point, to) <= grid * 2 && (yield* clear(node.point, to))) {
      const path = [to];
      for (let n = node; n; n = n.parent) path.push(n.point);
      path.reverse();
      const reduced = [path[0]];
      for (let i = 0; i < path.length - 1;) {
        let j = path.length - 1;
        while (j > i + 1 && !(yield* clear(path[i], path[j]))) {
          if (++order % 12 === 0) yield;
          j--;
        }
        reduced.push(path[j]);
        i = j;
      }
      return result(reduced);
    }
    for (const [dx, dz] of DIRECTIONS) {
      const x = node.x + dx, z = node.z + dz, point = [from[0] + x * grid, from[1] + z * grid];
      if (span(point, from) > reach) continue;
      const cost = node.cost + grid * (dx && dz ? Math.SQRT2 : 1), id = key(x, z);
      if ((nodes.get(id)?.cost ?? Infinity) <= cost || !(yield* clear(node.point, point))) continue;
      const remaining = span(point, to);
      const next = { x, z, point, cost, score: cost + remaining, remaining, parent: node, order: order++ };
      nodes.set(id, next);
      open.push(next);
    }
  }
  if (coarse && maxSamples > samples && maxExpansions > expansions) {
    const fine = yield* searchLocalRoute(from, to, { blocked, edge, grid_m: finerGrid, minGrid_m,
      maxExpansions: maxExpansions - expansions, maxSamples: maxSamples - samples });
    return { path: fine.path, samples: samples + fine.samples, expansions: expansions + fine.expansions };
  }
  return result(null);
}

export function* searchSiteRoute(from, goals, { edge, blocked, bounds, grid = 8, maxNodes = 12000, margin = 1024, entrances = [[from]] }) {
  if (!goals.length) return null;
  const [tx, tz] = goals[0];
  const box = [Math.max(bounds[0], Math.min(from[0], tx) - margin),
    Math.max(bounds[1], Math.min(from[1], tz) - margin),
    Math.min(bounds[2], Math.max(from[0], tx) + margin),
    Math.min(bounds[3], Math.max(from[1], tz) + margin)];
  const heap = new Heap((a, b) => a.score < b.score || a.score === b.score && a.order < b.order);
  // Every outgoing leg depends only on its endpoints and direction. Once a
  // node can be reached, opening it again for a shorter approach spends the
  // search budget without making any more ground reachable.
  const visited = new Set();
  const clear = function* (a, b) { return !blocked(a, b) && (yield* edge(a, b)) > 0; };
  let serial = 0;
  function add(i, j, previous) {
    const x = i * grid, z = j * grid;
    if (x < box[0] || z < box[1] || x > box[2] || z > box[3]) return;
    const point = [x, z], length = span(previous.point, point);
    const cost = previous.cost + length;
    const id = key(i, j);
    if (visited.has(id) || blocked(previous.point, point)) return;
    const score = cost + 2.25 * Math.hypot(x - tx, z - tz);
    const node = { i, j, point, cost, score, order: serial++, id, previous };
    heap.push(node);
  }
  for (const entrance of entrances) {
    let start;
    for (const point of entrance) {
      start = { point, cost: start ? start.cost + span(start.point, point) : 0, previous: start };
    }
    const i0 = Math.round(start.point[0] / grid), j0 = Math.round(start.point[1] / grid);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) add(i0 + dx, j0 + dz, start);
      yield;
    }
  }
  let expanded = 0;
  for (let n = 0; expanded < maxNodes && n < 3 * maxNodes && heap.first; n++) {
    const node = heap.pop();
    if (n % 4 === 0) yield;
    if (visited.has(node.id) || (yield* edge(node.previous.point, node.point)) <= 0) continue;
    visited.add(node.id);
    expanded++;
    for (const goal of goals) {
      if (span(node.point, goal) > 3 * grid || !(yield* clear(node.point, goal))) continue;
      const path = [goal];
      for (let p = node; p; p = p.previous) {
        if (span(path.at(-1), p.point) > 1e-8) path.push(p.point);
        if (path.length % 128 === 0) yield 0;
      }
      return path.reverse();
    }
    for (const [dx, dz] of DIRECTIONS) add(node.i + dx, node.j + dz, node);
  }
  return null;
}
