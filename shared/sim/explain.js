// Why program.js refused an action or a program, in words an agent can act on.
// The validators there stay the rule; this walks the same shapes in the same
// order and names the first argument at fault, what was expected and the limits.
// Callers ask only after a validator has refused, and keep the validator's code.
import { RESOURCES } from '../resources.js';
import { ENTRY_SIDES, PROGRAM_LIMITS as N, point, STOP_REASONS, thingId } from './program.js';
import { SLEEP_FRACTION } from './state.js';

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const typeOf = (v) => v === null ? 'null' : Array.isArray(v) ? `an array of ${v.length}` : typeof v;
const got = (v) => typeof v === 'number' || typeof v === 'boolean' ? String(v)
  : typeof v === 'string' ? JSON.stringify(v.length > 40 ? v.slice(0, 40) + '…' : v) : typeOf(v);
const problem = (field, reason, detail) => ({ field, reason, ...(detail && { detail }) });
// A key the caller made up, as it goes back in a field path: never longer than this.
export const clip = (key) => typeof key === 'string' && key.length > 64 ? key.slice(0, 64) + '…' : key;

// Keys each kind takes. `on` is added inside a program for the actions that may carry it.
export const ACTION_KEYS = {
  go_to: ['kind', 'pos'],
  dig: ['kind', 'from', 'to', 'depth_m', 'height_m', 'on_full', 'entry'],
  dump: ['kind', 'pos', 'radius_m'],
  stockpile: ['kind', 'polygon', 'height_m', 'feed'],
  grade: ['kind', 'from', 'to', 'width_m', 'heights', 'crossfall', 'tolerance_m', 'on_full'],
  sinter: ['kind', 'from', 'to', 'width_m', 'thickness_m'],
  charge: ['kind', 'source', 'to_fraction'],
  discharge: ['kind', 'to', 'to_fraction', 'order'],
  transfer: ['kind', 'to', 'seconds', 'order', 'resource', 'kg'],
  wait: ['kind', 'seconds'],
  load: ['kind', 'seconds'],
};
const NO_HANDLERS = new Set(['wait', 'load']);
// Own keys only: a kind named like an Object.prototype member ("toString") is just unknown.
const own = (table, key) => typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined;
const FLOW_KEYS = { repeat: ['kind', 'times', 'until', 'steps'], if: ['kind', 'condition', 'then', 'else'] };
const CONDITIONS = ['hopper_full', 'hopper_empty', 'battery_below'];

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = next;
    }
  }
  return row[b.length];
}
/** The allowed word a caller most likely meant: "goto" for go_to, "position" for pos. */
export function meant(word, allowed) {
  // Nothing allowed is long; a long word is matched against nothing (the distance costs its length).
  if (typeof word !== 'string' || !word || word.length > 64) return null;
  const w = norm(word);
  let best = null, score = Infinity;
  for (const option of allowed) {
    const o = norm(option);
    let s = w === o ? 0 : distance(w, o);
    if (s > 0 && Math.min(w.length, o.length) >= 3 && (w.startsWith(o) || o.startsWith(w) || w.includes(o) || o.includes(w))) s = Math.min(s, 1);
    if (s < score && s <= Math.max(1, Math.floor(Math.min(w.length, o.length) / 3))) [best, score] = [option, s];
  }
  return best;
}
const allowedList = (allowed, word) => {
  const guess = meant(word, allowed);
  return (guess ? `did you mean ${guess}? ` : '') + 'allowed: ' + allowed.join(', ');
};

const POINT = `expected [x, z] in metres, two numbers within ±${N.coordinate_m}`;
const ID = 'expected a thing id (lowercase letters, digits, _ and -)';
function pointProblem(v, field, what = POINT) {
  if (point(v)) return null;
  return problem(field, v === undefined ? 'missing; ' + what : `${what}, got ${got(v)}`);
}
function idProblem(v, field) {
  if (thingId(v)) return null;
  return problem(field, v === undefined ? 'missing; ' + ID : `${ID}, got ${got(v)}`);
}
function rangeProblem(v, field, [min, max], { optional = false, unit = '', integer = false } = {}) {
  if (v === undefined && optional) return null;
  const what = `${integer ? 'a whole number' : 'a number'} from ${min} to ${max}${unit}`;
  if (v === undefined) return problem(field, 'missing; expected ' + what, { min, max });
  if (typeof v !== 'number' || !Number.isFinite(v) || integer && !Number.isInteger(v)) return problem(field, `expected ${what}, got ${got(v)}`, { min, max });
  if (v < min || v > max) return problem(field, `out of range; expected ${what}`, { min, max, got: v });
  return null;
}
function orderProblem(v, field) {
  if (v === undefined || Number.isSafeInteger(v) && v > 0) return null;
  return problem(field, `expected a market order number (a whole number above 0), got ${got(v)}`);
}
function nextProblem(v, field) {
  if (v === undefined || v === 'next') return null;
  return problem(field, `expected "next" (go on to the next step when the hopper fills), got ${got(v)}`, { allowed: 'next' });
}
const first = (...checks) => { for (const check of checks) { const p = check(); if (p) return p; } return null; };

function stripProblem(v, at) {
  return first(() => pointProblem(v.from, at + '.from'), () => pointProblem(v.to, at + '.to'), () => {
    const length = Math.hypot(v.to[0] - v.from[0], v.to[1] - v.from[1]);
    if (length >= N.strip_m[0] && length <= N.strip_m[1]) return null;
    return problem(at + '.to', `the strip (from to to) must be ${N.strip_m[0]} to ${N.strip_m[1]} m long`,
      { min_m: N.strip_m[0], max_m: N.strip_m[1], length_m: Math.round(length * 100) / 100 });
  }, () => rangeProblem(v.width_m, at + '.width_m', N.strip_width_m, { unit: ' m' }));
}

function heapProblem(v, at) {
  const field = at + '.polygon', [lo, hi] = N.heap_points;
  if (!Array.isArray(v.polygon) || v.polygon.length < lo || v.polygon.length > hi) {
    return problem(field, `expected ${lo} to ${hi} corner points [x, z], got ${got(v.polygon)}`, { min_points: lo, max_points: hi });
  }
  const bad = v.polygon.findIndex((p) => !point(p));
  if (bad >= 0) return pointProblem(v.polygon[bad], `${field}[${bad}]`);
  const xs = v.polygon.map((p) => p[0]), zs = v.polygon.map((p) => p[1]);
  const span_x_m = Math.max(...xs) - Math.min(...xs), span_z_m = Math.max(...zs) - Math.min(...zs);
  if (span_x_m > N.heap_span_m || span_z_m > N.heap_span_m) {
    return problem(field, `the heap may span at most ${N.heap_span_m} m on each axis`, { max_span_m: N.heap_span_m, span_x_m, span_z_m });
  }
  return first(() => rangeProblem(v.height_m, at + '.height_m', N.heap_height_m, { optional: true, unit: ' m' }),
    () => v.feed === undefined ? null : pointProblem(v.feed, at + '.feed'));
}

function digProblem(v, at, minWait, handlers) {
  return first(() => pointProblem(v.from, at + '.from'), () => pointProblem(v.to, at + '.to'), () => {
    const dx_m = Math.abs(v.from[0] - v.to[0]), dz_m = Math.abs(v.from[1] - v.to[1]);
    if (dx_m <= N.dig_span_m && dz_m <= N.dig_span_m) return null;
    return problem(at + '.to', `a dig spans at most ${N.dig_span_m} m from from on each axis; split it into several digs`,
      { max_span_m: N.dig_span_m, dx_m, dz_m });
  }, () => {
    if (v.depth_m !== undefined && v.height_m !== undefined) return problem(at + '.height_m', 'give depth_m or height_m, not both');
    if (v.height_m !== undefined) return rangeProblem(v.height_m, at + '.height_m', [-20000, 20000], { unit: ' m (the height to dig down to)' });
    if (v.depth_m === undefined) return problem(at + '.depth_m', `missing; give depth_m (${0.005} to ${N.dig_depth_m} m below the ground) or height_m (the height to dig down to)`,
      { min: 0.005, max: N.dig_depth_m });
    return rangeProblem(v.depth_m, at + '.depth_m', [0.005, N.dig_depth_m], { unit: ' m' });
  }, () => nextProblem(v.on_full, at + '.on_full'), () => {
    if (v.entry === undefined || ENTRY_SIDES.includes(v.entry)) return null;
    return problem(at + '.entry', `expected one of ${ENTRY_SIDES.join(', ')}, got ${got(v.entry)}`, { allowed: ENTRY_SIDES.join(', ') });
  });
}

/**
 * Why `validAction(v, deploy, minWait, handlers)` refused `v`, as { field, reason, detail }.
 * `extra` names kinds the caller accepts besides these (build) and `omit` those it does not, for the list of allowed kinds.
 */
export function actionProblem(v, at, { deploy = false, minWait = 1, handlers = false, extra = [], omit = [], omitKeys = [] } = {}) {
  const kinds = [...Object.keys(ACTION_KEYS), ...(deploy ? ['deploy'] : []), ...extra, ...(handlers ? Object.keys(FLOW_KEYS) : [])]
    .filter((kind) => !omit.includes(kind));
  if (!record(v)) return problem(at, `expected an action object with a kind, got ${got(v)}`);
  if (v.kind === undefined) return problem(at + '.kind', 'missing; ' + allowedList(kinds));
  if (v.kind === 'deploy' && !deploy) return problem(at + '.kind', 'deploy is a machine_command, not a program step');
  if (v.kind === 'deploy') {
    const extraKey = Object.keys(v).find((key) => key !== 'kind');
    return extraKey ? problem(`${at}.${clip(extraKey)}`, 'unknown key; deploy takes only kind', { allowed: 'kind' }) : null;
  }
  const keys = own(ACTION_KEYS, v.kind);
  if (!keys) return problem(at + '.kind', `unknown kind ${got(v.kind)}; ` + allowedList(kinds, v.kind), { allowed: kinds.join(', ') });
  const allowed = (handlers && !NO_HANDLERS.has(v.kind) ? [...keys, 'on'] : keys).filter((key) => !omitKeys.includes(key));
  const unknown = Object.keys(v).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    if (unknown === 'on' && !handlers) return problem(`${at}.on`, 'on (fallback steps) works in programs only; use program_set');
    return problem(`${at}.${clip(unknown)}`, `unknown key for ${v.kind}; ` + allowedList(allowed, unknown), { allowed: allowed.join(', ') });
  }
  switch (v.kind) {
    case 'go_to': return pointProblem(v.pos, at + '.pos');
    case 'dump': return first(() => pointProblem(v.pos, at + '.pos'),
      () => rangeProblem(v.radius_m, at + '.radius_m', N.dump_radius_m, { optional: true, unit: ' m' }));
    case 'dig': return digProblem(v, at, minWait, handlers);
    case 'stockpile': return heapProblem(v, at);
    case 'grade': return first(() => stripProblem(v, at), () => {
      if (v.heights === undefined || Array.isArray(v.heights) && v.heights.length === 2 && v.heights.every((h) => Number.isFinite(h) && Math.abs(h) <= 20000)) return null;
      return problem(at + '.heights', `expected [height at from, height at to] in metres, got ${got(v.heights)}`);
    }, () => rangeProblem(v.crossfall, at + '.crossfall', [-N.crossfall, N.crossfall], { optional: true }),
    () => rangeProblem(v.tolerance_m, at + '.tolerance_m', N.tolerance_m, { optional: true, unit: ' m' }),
    () => nextProblem(v.on_full, at + '.on_full'));
    case 'sinter': return first(() => stripProblem(v, at),
      () => rangeProblem(v.thickness_m, at + '.thickness_m', N.thickness_m, { optional: true, unit: ' m' }));
    case 'charge': return first(() => idProblem(v.source, at + '.source'), () => {
      if (v.to_fraction === undefined || Number.isFinite(v.to_fraction) && v.to_fraction > 0 && v.to_fraction <= 1) return null;
      return problem(at + '.to_fraction', `expected a fraction of the battery above 0 and up to 1, got ${got(v.to_fraction)}`, { min_exclusive: 0, max: 1 });
    });
    case 'discharge': return first(() => idProblem(v.to, at + '.to'), () => orderProblem(v.order, at + '.order'),
      () => rangeProblem(v.to_fraction, at + '.to_fraction', [SLEEP_FRACTION, 1], { optional: true, unit: ' (the battery is never emptied below the sleep floor)' }));
    case 'wait': return rangeProblem(v.seconds, at + '.seconds', [minWait, N.wait_s], { unit: ' s' });
    case 'transfer': return first(() => idProblem(v.to, at + '.to'),
      () => rangeProblem(v.seconds, at + '.seconds', [1, N.wait_s], { unit: ' s (how long to wait for the receiver)' }),
      () => orderProblem(v.order, at + '.order'),
      () => {
        if (v.resource === undefined) return null;
        const allowed = ['soil', 'all', ...Object.keys(RESOURCES)];
        if (typeof v.resource === 'string' && (v.resource === 'soil' || v.resource === 'all' || Object.hasOwn(RESOURCES, v.resource))) return null;
        return problem(at + '.resource', `unknown resource ${got(v.resource)}; ` + allowedList(allowed, v.resource), { allowed: allowed.join(', ') });
      },
      () => {
        if (v.kg === undefined) return null;
        if (typeof v.kg !== 'number' || !Number.isFinite(v.kg)) return problem(at + '.kg', `expected a positive mass in kg up to 1e7, got ${got(v.kg)}`, { min_exclusive: 0, max: 1e7 });
        if (v.kg <= 0 || v.kg > 1e7) return problem(at + '.kg', 'out of range; expected a positive mass in kg up to 1e7', { min_exclusive: 0, max: 1e7, got: v.kg });
        return null;
      });
    case 'load': return rangeProblem(v.seconds, at + '.seconds', [1, N.wait_s], { unit: ' s' });
  }
  return null;
}

function conditionProblem(v, at) {
  if (!record(v)) return problem(at, `expected a condition object with a kind, got ${got(v)}`, { allowed: CONDITIONS.join(', ') });
  if (!CONDITIONS.includes(v.kind)) return problem(at + '.kind', `unknown condition ${got(v.kind)}; ` + allowedList(CONDITIONS, v.kind), { allowed: CONDITIONS.join(', ') });
  const keys = v.kind === 'battery_below' ? ['kind', 'fraction'] : ['kind'];
  const unknown = Object.keys(v).find((key) => !keys.includes(key));
  if (unknown !== undefined) return problem(`${at}.${clip(unknown)}`, `unknown key for ${v.kind}; ` + allowedList(keys, unknown), { allowed: keys.join(', ') });
  return v.kind === 'battery_below' ? rangeProblem(v.fraction, at + '.fraction', [0, 1]) : null;
}

/**
 * Why `validateProgram` refused `program`: { code, field, reason, detail }, code being the
 * validator's own ('bad_program' or 'program_limit'). `leaf(step, at)` may accept steps
 * the caller adds (world actions): it returns null when the step is good, a problem when
 * it is not, and undefined when the step is not one of its own.
 */
export function programProblem(program, root = 'steps', { stored = false, leaf, extra = [] } = {}) {
  let count = 0;
  const bad = (p) => p && { code: 'bad_program', ...p };
  const limit = (field, reason, detail) => ({ code: 'program_limit', field, reason, detail });
  function list(steps, depth, at) {
    if (!Array.isArray(steps) || !steps.length) return bad(problem(at, `expected a non-empty list of steps, got ${got(steps)}`));
    if (depth > N.depth) return limit(at, `steps nest at most ${N.depth} deep (repeat, if and on each add a level)`, { max_depth: N.depth });
    if (count + steps.length > N.steps) return limit(at, `a program holds at most ${N.steps} steps, counting nested ones`, { max_steps: N.steps });
    for (let i = 0; i < steps.length; i++) {
      const v = steps[i], here = `${at}[${i}]`;
      if (++count > N.steps) return limit(here, `a program holds at most ${N.steps} steps, counting nested ones`, { max_steps: N.steps });
      let action = leaf?.(v, here);
      if (action === undefined && record(v) && !own(FLOW_KEYS, v.kind)) {
        action = actionProblem(v, here, { minWait: stored ? 0.05 : 1, handlers: true, extra });
      }
      if (action !== undefined) {
        if (action) return bad(action);
        if (v.on === undefined) continue;
        if (!record(v.on) || !Object.keys(v.on).length) {
          return bad(problem(here + '.on', `expected an object of fallback step lists by stop reason, got ${got(v.on)}`, { allowed: STOP_REASONS.join(', ') }));
        }
        const unknown = Object.keys(v.on).find((reason) => !STOP_REASONS.includes(reason));
        if (unknown !== undefined) {
          return bad(problem(`${here}.on.${clip(unknown)}`, 'unknown stop reason; ' + allowedList(STOP_REASONS, unknown), { allowed: STOP_REASONS.join(', ') }));
        }
        for (const reason of Object.keys(v.on)) {
          const error = list(v.on[reason], depth + 1, `${here}.on.${reason}`);
          if (error) return error;
        }
        continue;
      }
      if (!record(v)) return bad(problem(here, `expected a step object with a kind, got ${got(v)}`));
      const keys = own(FLOW_KEYS, v.kind);
      if (!keys) return bad(problem(here + '.kind', `unknown kind ${got(v.kind)}; ` + allowedList([...Object.keys(ACTION_KEYS), ...extra, ...Object.keys(FLOW_KEYS)], v.kind)));
      const unknown = Object.keys(v).find((key) => !keys.includes(key));
      if (unknown !== undefined) {
        return bad(problem(`${here}.${clip(unknown)}`, `unknown key for ${v.kind}; ` + allowedList(keys, unknown), { allowed: keys.join(', ') }));
      }
      if (v.kind === 'repeat') {
        if (v.times !== undefined) {
          if (v.until !== undefined) return bad(problem(here + '.until', 'give times or until, not both'));
          if (!Number.isInteger(v.times) || v.times < 1) return bad(problem(here + '.times', `expected a whole number of passes from 1 to ${N.repeat}, got ${got(v.times)}`, { min: 1, max: N.repeat }));
          if (v.times > N.repeat) return limit(here + '.times', `a repeat runs at most ${N.repeat} times; use until for longer loops`, { max: N.repeat, got: v.times });
        } else if (v.until === undefined) {
          return bad(problem(here + '.times', `missing; give times (1 to ${N.repeat}) or until (a condition: ${CONDITIONS.join(', ')})`));
        } else {
          const error = conditionProblem(v.until, here + '.until');
          if (error) return bad(error);
        }
        const error = list(v.steps, depth + 1, here + '.steps');
        if (error) return error;
      } else {
        const condition = conditionProblem(v.condition, here + '.condition');
        if (condition) return bad(condition);
        const error = list(v.then, depth + 1, here + '.then') ?? (v.else === undefined ? undefined : list(v.else, depth + 1, here + '.else'));
        if (error) return error;
      }
    }
  }
  const found = list(program, 1, root);
  if (found) return found;
  const bytes = JSON.stringify(program).length;
  return bytes > N.bytes ? limit(root, `a program is at most ${N.bytes} bytes of JSON`, { max_bytes: N.bytes, bytes }) : null;
}
