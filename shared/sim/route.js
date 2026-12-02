import { Heap } from './heap.js';

export const ROUTE_LIMITS = { grid_m: 2, sample_m: 0.5, max_m: 256, expansions: 8192, samples: 200000 };
export const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const key = (x, z) => x + ':' + z;
const moves = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];

export function intersectsCircle(a, b, x, z, radius) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const d = dx * dx + dz * dz;
  const f = d ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / d)) : 0;
  return Math.hypot(a[0] + f * dx - x, a[1] + f * dz - z) < radius;
}

export function* searchRoute(from, to, {
  heightAt, maxGrade, gradeAt, keepOuts = [], allowed = () => true, blocked = () => false,
  maxExpansions = ROUTE_LIMITS.expansions, maxSamples = ROUTE_LIMITS.samples, grid_m, edge,
} = {}) {
  let samples = 0, expansions = 0, order = 0;
  const result = (path) => ({ path, samples, expansions });
  const limit = ROUTE_LIMITS;
  if (distance(from, to) > limit.max_m) return result(null);
  function clear(a, b) {
    if (samples >= maxSamples || blocked(a, b)) return false;
    // A caller's own test of one straight leg: the samples it took, negative when the leg fails.
    if (edge) {
      const taken = edge(a, b);
      samples += Math.abs(taken);
      return taken > 0;
    }
    for (const { x, z, r } of keepOuts) {
      if (intersectsCircle(a, b, x, z, r)) return false;
    }
    const length = distance(a, b);
    const steps = Math.max(1, Math.ceil(length / limit.sample_m));
    let prev = heightAt(...a);
    samples++;
    for (let i = 1; i <= steps && samples < maxSamples; i++) {
      const x = a[0] + (b[0] - a[0]) * i / steps;
      const z = a[1] + (b[1] - a[1]) * i / steps;
      samples++;
      if (!allowed(x, z)) return false;
      const y = heightAt(x, z);
      const grade = gradeAt?.(x - (b[0] - a[0]) / (2 * steps), z - (b[1] - a[1]) / (2 * steps)) ?? maxGrade;
      if (!Number.isFinite(y) || !(Math.abs(y - prev) <= grade * length / steps + 1e-9)) return false;
      if (i === steps) return true;
      prev = y;
    }
    return false;
  }
  if (clear(from, to)) return result([from, to]);

  // Start at a scale that can get around a base within the search budget.
  const span = distance(from, to);
  const grid = grid_m ?? (span >= 48 ? 8 : span >= 24 ? 4 : limit.grid_m);
  const coarse = grid > limit.grid_m;
  const coarseExpansions = coarse ? Math.max(1, Math.floor(maxExpansions / 2)) : maxExpansions;
  const coarseSamples = coarse ? Math.max(samples, Math.floor(maxSamples / 2)) : maxSamples;
  const nodes = new Map();
  const open = new Heap((a, b) => a.score < b.score || (a.score === b.score && (a.remaining < b.remaining || a.remaining === b.remaining && a.order < b.order)));
  const start = { x: 0, z: 0, p: from, cost: 0, score: span, remaining: span, order: order++ };
  nodes.set(key(0, 0), start);
  open.push(start);
  while (open.first && expansions < coarseExpansions && samples < coarseSamples) {
    const node = open.pop();
    if (node !== nodes.get(key(node.x, node.z))) continue;
    expansions++;
    if (expansions % 12 === 0) yield;
    if (distance(node.p, to) <= grid * 2 && clear(node.p, to)) {
      const path = [to];
      for (let n = node; n; n = n.parent) path.push(n.p);
      path.reverse();
      // Remove unnecessary turns while retaining each obstacle and grade check.
      const reduced = [path[0]];
      for (let i = 0; i < path.length - 1;) {
        let j = path.length - 1;
        while (j > i + 1 && (distance(path[i], path[j]) > 120 || !clear(path[i], path[j]))) {
          if (++order % 12 === 0) yield;
          j--;
        }
        reduced.push(path[j]);
        i = j;
      }
      return result(reduced);
    }
    for (const [dx, dz] of moves) {
      const x = node.x + dx, z = node.z + dz;
      const p = [from[0] + x * grid, from[1] + z * grid];
      if (distance(p, from) > limit.max_m) continue;
      const cost = node.cost + grid * (dx && dz ? Math.SQRT2 : 1);
      const k = key(x, z);
      if ((nodes.get(k)?.cost ?? Infinity) <= cost || !clear(node.p, p)) continue;
      const remaining = distance(p, to);
      const next = { x, z, p, cost, score: cost + remaining, remaining, parent: node, order: order++ };
      nodes.set(k, next);
      open.push(next);
    }
  }
  if (coarse && maxSamples > samples && maxExpansions > expansions) {
    const fine = yield* searchRoute(from, to, { heightAt, maxGrade, gradeAt, keepOuts, allowed, blocked, edge,
      maxExpansions: maxExpansions - expansions, maxSamples: maxSamples - samples, grid_m: limit.grid_m });
    samples += fine.samples;
    expansions += fine.expansions;
    return result(fine.path);
  }
  return result(null);
}

export function planRoute(from, to, options) {
  const search = searchRoute(from, to, options);
  let slice;
  do { slice = search.next(); } while (!slice.done);
  return slice.value;
}
