import { RESOURCES } from '../resources.js';
import { SLEEP_FRACTION } from './state.js';

export const PROGRAM_LIMITS = {
  // 128 steps: a drive across a base is given as its turning points, and a
  // round trip from a landing pad to the battery banks at a Season 0 site is
  // some sixty of them. The size limit is what bounds a program's cost.
  bytes: 16384, steps: 128, depth: 4, repeat: 10000, wait_s: 3600,
  coordinate_m: 100000, dig_span_m: 20, dig_depth_m: 2, charge_range_m: 5,
  dump_radius_m: [2, 30], dump_default_radius_m: 6, transfer_range_m: 1.5,
  // Works: a heap's footprint and height, a strip's length and width, grading tolerance, slab thickness.
  heap_points: [3, 16], heap_span_m: 200, heap_height_m: [1, 10],
  strip_m: [2, 60], strip_width_m: [1, 40], tolerance_m: [0.02, 0.5], crossfall: 0.1, thickness_m: [0.02, 0.3],
};
// Reasons an action can stop a program with. A step's `on` may name any of them.
export const STOP_REASONS = ['blocked', 'no_path', 'no_entry', 'no_rights', 'no_charge', 'public_charge_cap', 'full', 'nothing_to_dig',
  'dig_blocked', 'dump_full', 'no_exit', 'no_receiver', 'at_grade', 'no_soil', 'paved',
  'missing_feedstock', 'earth_only_component', 'missing_input', 'storage_full', 'not_refinery', 'wrong_apparatus'];
export const ENTRY_SIDES = ['west', 'east', 'north', 'south'];
export const point = (p) => Array.isArray(p) && p.length === 2 &&
  p.every((x) => Number.isFinite(x) && Math.abs(x) <= PROGRAM_LIMITS.coordinate_m);
export const thingId = (id) => typeof id === 'string' && /^[a-z0-9_-]{1,128}$/.test(id);
const fraction = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v, keys) => Object.keys(v).every((key) => keys.includes(key));
const N = PROGRAM_LIMITS;

function condition(v) {
  if (!record(v)) return false;
  if (v.kind === 'hopper_full' || v.kind === 'hopper_empty') return fields(v, ['kind']);
  return v.kind === 'battery_below' && fields(v, ['kind', 'fraction']) && fraction(v.fraction);
}

const seconds = (n, minWait) => Number.isFinite(n) && n >= minWait && n <= N.wait_s;
const within = (n, [lo, hi]) => Number.isFinite(n) && n >= lo && n <= hi;
const optional = (n, range) => n === undefined || within(n, range);
const validTransferResource = (r) => r === undefined || r === 'soil' || r === 'all' || (typeof r === 'string' && Object.hasOwn(RESOURCES, r));
const validTransferKg = (n) => n === undefined || (typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 1e7);
// A strip for grading or sintering: a centre line and a width.
const strip = (v) => point(v.from) && point(v.to) && within(Math.hypot(v.to[0] - v.from[0], v.to[1] - v.from[1]), N.strip_m) && within(v.width_m, N.strip_width_m);
function heap(v) {
  if (!Array.isArray(v.polygon) || v.polygon.length < N.heap_points[0] || v.polygon.length > N.heap_points[1] || !v.polygon.every(point)) return false;
  const xs = v.polygon.map((p) => p[0]), zs = v.polygon.map((p) => p[1]);
  return Math.max(...xs) - Math.min(...xs) <= N.heap_span_m && Math.max(...zs) - Math.min(...zs) <= N.heap_span_m &&
    optional(v.height_m, N.heap_height_m) && (v.feed === undefined || point(v.feed));
}

// `handlers` is true where a step may carry an `on` map: inside a program.
export function validAction(v, deploy = false, minWait = 1, handlers = false) {
  if (!record(v)) return false;
  const keys = (list) => fields(v, handlers ? [...list, 'on'] : list);
  switch (v.kind) {
    case 'deploy': return deploy && fields(v, ['kind']);
    case 'go_to': return keys(['kind', 'pos']) && point(v.pos);
    case 'dump': return keys(['kind', 'pos', 'radius_m']) && point(v.pos) &&
      (v.radius_m === undefined || Number.isFinite(v.radius_m) && v.radius_m >= N.dump_radius_m[0] && v.radius_m <= N.dump_radius_m[1]);
    case 'dig': return keys(['kind', 'from', 'to', 'depth_m', 'height_m', 'on_full', 'entry']) &&
      point(v.from) && point(v.to) && v.from.every((x, i) => Math.abs(x - v.to[i]) <= N.dig_span_m) &&
      ((v.height_m === undefined && Number.isFinite(v.depth_m) && v.depth_m >= 0.005 && v.depth_m <= N.dig_depth_m) ||
        (v.depth_m === undefined && Number.isFinite(v.height_m) && Math.abs(v.height_m) <= 20000)) &&
      (v.on_full === undefined || v.on_full === 'next') && (v.entry === undefined || ENTRY_SIDES.includes(v.entry));
    // A heap in a footprint polygon, fed from its first edge (or `feed`), up to `height_m`.
    case 'stockpile': return keys(['kind', 'polygon', 'height_m', 'feed']) && heap(v);
    // Cut and fill a strip to a profile: `heights` at its two ends (or the best fit to the ground), within `tolerance_m`.
    case 'grade': return keys(['kind', 'from', 'to', 'width_m', 'heights', 'crossfall', 'tolerance_m', 'on_full']) && strip(v) &&
      (v.heights === undefined || Array.isArray(v.heights) && v.heights.length === 2 && v.heights.every((h) => Number.isFinite(h) && Math.abs(h) <= 20000)) &&
      (v.crossfall === undefined || Number.isFinite(v.crossfall) && Math.abs(v.crossfall) <= N.crossfall) &&
      optional(v.tolerance_m, N.tolerance_m) && (v.on_full === undefined || v.on_full === 'next');
    // Sinter a strip into a slab `thickness_m` thick.
    case 'sinter': return keys(['kind', 'from', 'to', 'width_m', 'thickness_m']) && strip(v) && optional(v.thickness_m, N.thickness_m);
    case 'charge': return keys(['kind', 'source', 'to_fraction']) && thingId(v.source) &&
      (v.to_fraction === undefined || (fraction(v.to_fraction) && v.to_fraction > 0));
    // Give the battery to a bank, down to the sleep floor by default. A foreign bank needs an order.
    case 'discharge': return keys(['kind', 'to', 'to_fraction', 'order']) && thingId(v.to) &&
      (v.order === undefined || (Number.isSafeInteger(v.order) && v.order > 0)) &&
      (v.to_fraction === undefined || (fraction(v.to_fraction) && v.to_fraction >= SLEEP_FRACTION));
    case 'wait': return fields(v, ['kind', 'seconds']) && seconds(v.seconds, minWait);
    // Hand soil, ore, feedstocks or fluids to another thing, waiting up to `seconds` for it.
    case 'transfer': return keys(['kind', 'to', 'seconds', 'order', 'resource', 'kg']) && thingId(v.to) && seconds(v.seconds, 1) &&
      (v.order === undefined || Number.isSafeInteger(v.order) && v.order > 0) &&
      validTransferResource(v.resource) && validTransferKg(v.kg);
    // Stand still to be loaded, until the hopper/tank is full or `seconds` have passed.
    case 'load': return fields(v, ['kind', 'seconds']) && seconds(v.seconds, 1);
    default: return false;
  }
}

export function validateProgram(program, { stored = false } = {}) {
  let count = 0;
  function list(steps, depth) {
    if (!Array.isArray(steps) || !steps.length) return 'bad_program';
    if (depth > N.depth || count + steps.length > N.steps) return 'program_limit';
    for (const v of steps) {
      if (++count > N.steps) return 'program_limit';
      if (validAction(v, false, stored ? 0.05 : 1, true)) {
        if (v.on === undefined) continue;
        // Fallback step lists, by the reason the action stopped with.
        if (!record(v.on) || !Object.keys(v.on).length || !Object.keys(v.on).every((reason) => STOP_REASONS.includes(reason))) return 'bad_program';
        for (const reason of Object.keys(v.on)) {
          const error = list(v.on[reason], depth + 1);
          if (error) return error;
        }
        continue;
      }
      if (!record(v)) return 'bad_program';
      if (v.kind === 'repeat' && fields(v, ['kind', 'times', 'until', 'steps'])) {
        if (v.times !== undefined) {
          if (!Number.isInteger(v.times) || v.times < 1 || v.until !== undefined) return 'bad_program';
          if (v.times > N.repeat) return 'program_limit';
        } else if (!condition(v.until)) return 'bad_program';
        const error = list(v.steps, depth + 1);
        if (error) return error;
      } else if (v.kind === 'if' && fields(v, ['kind', 'condition', 'then', 'else']) && condition(v.condition)) {
        const error = list(v.then, depth + 1) ?? (v.else === undefined ? undefined : list(v.else, depth + 1));
        if (error) return error;
      } else return 'bad_program';
    }
  }
  return list(program, 1) ?? (JSON.stringify(program).length > N.bytes ? 'program_limit' : null);
}
