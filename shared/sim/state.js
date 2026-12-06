export const SLEEP_FRACTION = 0.05;
export const MJ_PER_WH = 3600000;
export const millijoules = (Wh) => Math.round(Wh * MJ_PER_WH);

export function chargeReading({ power, t0, t1 }, t) {
  const f = Math.max(0, Math.min(1, (t - t0) / (t1 - t0)));
  const direct = millijoules(power.generation_Wh * f), discharged = millijoules(power.storage_Wh * f);
  const sent = direct + discharged, prefix = power.prefix_mJ ?? 0, efficiency = power.efficiency ?? 1;
  const incoming = Math.round((prefix + sent) * efficiency) - Math.round(prefix * efficiency);
  return { direct, discharged, incoming, loss: sent - incoming };
}

// A discharge: what the machine has given its bank by `t`, and what of that the bank kept.
export function depositReading({ power, t0, t1 }, t) {
  const f = Math.max(0, Math.min(1, (t - t0) / (t1 - t0)));
  const given = millijoules((power.discharge_Wh ?? 0) * f), deposit = Math.round(given * (power.kept ?? 1));
  return { given, deposit, loss: given - deposit };
}

export function chargeFlow(segment, t) {
  const { start, t0, aux } = segment, ms = t - t0;
  if (ms <= 0) return { battery: start.battery_Wh, ms: 0 };
  const { incoming } = chargeReading(segment, t);
  return aux ? idleFlow(start.battery_Wh, { ...aux, incoming: incoming / ms }, ms)
    : { battery: start.battery_Wh + incoming / MJ_PER_WH, ms: 0 };
}


export function idleDemand(thing, model) {
  return thing.kind === 'machine' && thing.deployed && model.computer && model.aux_W > 0
    ? { watts: model.aux_W, floor: model.battery_Wh * SLEEP_FRACTION } : null;
}

// Below the floor, incoming power first wakes the battery. At the floor,
// a weak charger can run the computer with whatever power it brings.
export function idleFlow(battery, { watts, floor, incoming = 0 }, ms) {
  const sleep = battery < floor ? Math.min(ms, incoming ? (floor - battery) * 3600000 / incoming : ms) : 0;
  const awake = ms - sleep;
  const start = battery + sleep * incoming / 3600000;
  const end = start + awake * (incoming - watts) / 3600000;
  const used = incoming ? awake : Math.min(awake, Math.max(0, start - floor) * 3600000 / watts);
  return { battery: Math.max(Math.min(floor, start), end), ms: used };
}

export function* activeTimes(from, to, pauses = []) {
  for (const pause of pauses) {
    if (pause.to <= from) continue;
    if (pause.from >= to) break;
    if (from < pause.from) yield [from, pause.from];
    from = Math.max(from, pause.to);
  }
  if (from < to) yield [from, to];
}

export function idleAt(state, demand, from, to, pauses) {
  if (!demand || to <= from) return state;
  let elapsed = 0;
  for (const [start, end] of activeTimes(from, to, pauses)) elapsed += end - start;
  const { battery } = idleFlow(state.battery_Wh, demand, elapsed);
  return battery === state.battery_Wh ? state : { ...state, battery_Wh: battery };
}

export function idleSegment(segment, demand) {
  if (!demand) return segment;
  const { start, end, t0, t1 } = segment;
  return { ...segment, aux: demand, end: { ...end, battery_Wh: idleFlow(start.battery_Wh, demand, t1 - t0).battery } };
}

import { oreMassKg, sanitizeOre, stockMass_kg, stockVolume_m3 } from '../resources.js';
import { massOf, volumeOf } from './model.js';

function positiveMap(map) {
  if (!map || typeof map !== 'object') return null;
  let out = null;
  for (const [k, v] of Object.entries(map)) {
    if (Number.isFinite(v) && v > 0) (out ??= {})[k] = v;
  }
  return out;
}

export function publicState(state, activity = 'idle') {
  const { pos, heading, battery_Wh, soil, stock } = state;
  const posStock = positiveMap(stock);
  const cleanOre = sanitizeOre(state.ore);
  const soilVol = volumeOf(soil);
  const rawKg = cleanOre ? oreMassKg(cleanOre) : massOf(soil);
  const rawVol = soilVol > 0 ? soilVol : (cleanOre ? stockVolume_m3(cleanOre, { phase: 'solid' }) : 0);
  const load_kg = rawKg + (posStock ? stockMass_kg(posStock) : 0);
  const load_m3 = rawVol + (posStock ? stockVolume_m3(posStock, { phase: 'solid' }) : 0);
  const fluid_m3 = posStock ? stockVolume_m3(posStock, { phase: 'fluid' }) : 0;
  return {
    pos, heading, battery_Wh, load_kg, load_m3, activity,
    ...(fluid_m3 > 0 && { fluid_m3 }),
    ...(posStock && { stock: posStock }),
    ...(cleanOre && { ore: cleanOre }),
  };
}

// Endpoints are authoritative. Sampling never feeds back into a plan.
export function planIndex(plan, t) {
  let lo = 0, hi = plan.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (plan[mid].t1 <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---- Plans on the wire -------------------------------------------------
// A row's `plan` is packed: a segment leaves out `start` (it is the previous
// segment's end, or the row's `state` for the first), `end` lists only what
// changed, drive legs give the energy used since the segment began, and a
// stretch that repeats is one `cycle` entry. unpackPlan() restores the full
// segments; the server keeps and evaluates exactly what unpackPlan() returns.
const KEYS = ['pos', 'heading', 'battery_Wh', 'soil', 'stock', 'ore'];
const DETAILS = ['reason', 'bite', 'power', 'give', 'take'];
const full = new WeakSet(), unpacked = new WeakMap();
const isEmptyMap = (v) => v == null || (typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => !x));
function sameValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i]);
  if (isEmptyMap(a) && isEmptyMap(b)) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of Object.keys(a)) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
    for (const k of Object.keys(b)) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
    return true;
  }
  return false;
}
const sameState = (a, b) => a === b || KEYS.every((key) => sameValue(a[key], b[key]));
const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
// Battery charge is kept to a millionth of a watt-hour in a plan.
const micro = (v) => Math.round(v * 1e6) / 1e6;

function change(from, to, battery = true) {
  const out = {};
  for (const key of KEYS) {
    if ((battery || key !== 'battery_Wh') && !sameValue(from[key], to[key])) {
      out[key] = key === 'battery_Wh' ? micro(to[key]) : to[key] === undefined ? null : to[key];
    }
  }
  return out;
}

const used = (s) => micro(s.start.battery_Wh - s.end.battery_Wh);
const relativeLegs = (s) => s.legs.map(([ms, x, z, heading, battery]) => [ms, x, z, heading, micro(s.start.battery_Wh - battery)]);

// One period of a cycle: what a segment does, without when or at what charge.
function shape(s) {
  const out = { kind: s.kind, d: s.t1 - s.t0 };
  if (s.reason !== undefined) out.reason = s.reason;
  if (s.aux) out.aux = s.aux;
  const end = change(s.start, s.end, false);
  if (Object.keys(end).length) out.end = end;
  if (s.legs) out.legs = relativeLegs(s);
  const energy = used(s);
  if (energy && !s.aux) out.used_Wh = energy;
  return out;
}

function sameShape(a, s) {
  if (s.bite || s.power || s.give || s.take || a.kind !== s.kind || a.d !== s.t1 - s.t0 || a.reason !== s.reason) return false;
  if (a.aux?.watts !== s.aux?.watts || a.aux?.floor !== s.aux?.floor) return false;
  if ((!s.aux && !close(a.used_Wh ?? 0, used(s))) || s.end.battery_Wh <= 0) return false;
  const end = change(s.start, s.end, false), keys = Object.keys(end), aEnd = a.end ?? {};
  if (keys.length !== Object.keys(aEnd).length || keys.some((key) => !Object.prototype.hasOwnProperty.call(aEnd, key) || !sameValue(end[key], aEnd[key]))) return false;
  if (Boolean(a.legs) !== Boolean(s.legs)) return false;
  return !s.legs || s.legs.length === a.legs.length && s.legs.every((leg, i) => {
    const b = a.legs[i];
    return leg[0] === b[0] && leg[1] === b[1] && leg[2] === b[2] && leg[3] === b[3] && close(s.start.battery_Wh - leg[4], b[4]);
  });
}

const MAX_PERIOD = 16;
const MIN_REPEATS = 3;

export function packPlan(plan, state) {
  const out = [];
  let prev = state;
  const single = (s) => {
    const { start, end, legs, ...rest } = s;
    const wire = { ...rest };
    if (!sameState(start, prev)) wire.start = start;
    const diff = change(start, end, !s.aux && !s.power?.efficiency);
    if (Object.keys(diff).length) wire.end = diff;
    if (legs) wire.legs = relativeLegs(s);
    out.push(wire);
    prev = end;
  };
  for (let i = 0; i < plan.length;) {
    // Longest run of a repeating block starting here.
    let best = null;
    for (let m = 1; m <= MAX_PERIOD && i + m * MIN_REPEATS <= plan.length; m++) {
      const block = [];
      let ok = sameState(plan[i].start, prev);
      for (let j = 0; ok && j < m; j++) {
        const s = plan[i + j];
        ok = !s.bite && !s.power && !s.give && !s.take && s.end.battery_Wh > 0 && (j === 0 || s.t0 === plan[i + j - 1].t1);
        if (ok) block.push(shape(s));
      }
      if (!ok) continue;
      let count = 1;
      scan: for (; i + (count + 1) * m <= plan.length; count++) {
        for (let j = 0; j < m; j++) {
          const s = plan[i + count * m + j];
          if (s.t0 !== plan[i + count * m + j - 1].t1 || !sameShape(block[j], s)) break scan;
        }
      }
      if (count >= MIN_REPEATS && (!best || count * m > best.count * best.block.length)) best = { block, count };
    }
    if (best) {
      const m = best.block.length, period = best.block.reduce((sum, s) => sum + s.d, 0);
      const first = plan[i];
      out.push({ kind: 'cycle', t0: first.t0, t1: first.t0 + period * best.count, count: best.count, segments: best.block });
      i += m * best.count;
      prev = plan[i - 1].end;
      continue;
    }
    // Drives that follow one another become one segment with a leg for each.
    let j = i;
    while (plan[j]?.kind === 'drive' && !plan[j].legs && (j === i || plan[j].t0 === plan[j - 1].t1 && sameState(plan[j].start, plan[j - 1].end))) j++;
    if (j - i >= 2) {
      const run = plan.slice(i, j), first = run[0], end = run.at(-1).end;
      single({ ...first, t1: run.at(-1).t1, end, legs: run.map((s) => [s.t1 - first.t0, ...s.end.pos, s.end.heading, s.end.battery_Wh]) });
      i = j;
    } else single(plan[i++]);
  }
  return out;
}

function restore(start, kind, t0, t1, end, rest, legs, energy) {
  const battery = rest.power?.efficiency ? chargeFlow({ ...rest, start, t0, t1 }, t1).battery
    : rest.aux ? idleFlow(start.battery_Wh, rest.aux, t1 - t0).battery
      : energy === undefined ? end?.battery_Wh ?? start.battery_Wh : micro(start.battery_Wh - energy);
  const pickMap = (key) => {
    const v = end && Object.hasOwn(end, key) ? end[key] : start[key];
    return v && typeof v === 'object' && Object.keys(v).length ? v : undefined;
  };
  const stock = pickMap('stock'), ore = pickMap('ore');
  const finish = end || energy !== undefined || rest.aux || rest.power?.efficiency
    ? {
      pos: end?.pos ?? start.pos, heading: end?.heading ?? start.heading, battery_Wh: battery, soil: end?.soil ?? start.soil,
      ...(stock && { stock }), ...(ore && { ore }),
    }
    : start;
  const s = { kind, t0, t1, start, end: finish, ...rest };
  if (legs) s.legs = legs.map(([ms, x, z, heading, spent]) => [ms, x, z, heading, micro(start.battery_Wh - spent)]);
  return s;
}

export function unpackPlan(wire, state) {
  const out = [];
  let prev = state;
  for (const entry of wire) {
    if (entry.kind === 'cycle') {
      let t = entry.t0;
      for (let k = 0; k < entry.count; k++) for (const part of entry.segments) {
        const { kind, d, end, legs, used_Wh = 0, ...rest } = part;
        const s = restore(prev, kind, t, t + d, end, rest, legs, used_Wh);
        out.push(s);
        prev = s.end;
        t += d;
      }
      continue;
    }
    const { kind, t0, t1, start, end, legs, ...rest } = entry;
    const s = restore(start ?? prev, kind, t0, t1, end, rest, legs);
    out.push(s);
    prev = s.end;
  }
  full.add(out);
  return out;
}

/** Mark a plan the caller built from full segments. */
export function fullPlan(plan) {
  full.add(plan);
  return plan;
}

function segmentsOf(thing) {
  const plan = thing.plan;
  if (!plan) return [thing.current, thing.next].filter(Boolean);
  if (full.has(plan) || !plan.length) return plan;
  // A plan built in memory has full segments. A row from the server is packed.
  if (plan.every((s) => s.start && s.end && s.kind !== 'cycle')) return plan;
  let cached = unpacked.get(plan);
  if (!cached) unpacked.set(plan, cached = unpackPlan(plan, thing.state));
  return cached;
}

export function stateAt(thing, t) {
  const plan = segmentsOf(thing), i = planIndex(plan, t), active = plan[i];
  const state = interpolate(thing, plan, i, active, t);
  const gap = thing.gap;
  const paused = thing.status === 'paused' || gap && gap.from <= t && t < gap.to;
  const waiting = thing.status === 'running' || thing.status === 'waiting';
  return publicState(state, active && t >= active.t0 ? active.kind : paused ? 'paused' : waiting ? 'waiting' : 'idle');
}

function driveState(segment, t) {
  const { t0, legs, start } = segment;
  const elapsed = t - t0;
  let lo = 0, hi = legs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (legs[mid][0] <= elapsed) lo = mid + 1;
    else hi = mid;
  }
  const [from, x, z, , battery] = legs[lo - 1] ?? [0, ...start.pos, start.heading, start.battery_Wh];
  const [to, endX, endZ, heading, endBattery] = legs[lo];
  const f = (elapsed - from) / (to - from);
  return {
    pos: [x + f * (endX - x), z + f * (endZ - z)], heading,
    battery_Wh: battery + f * (endBattery - battery), soil: start.soil,
    ...(start.stock && { stock: start.stock }),
    ...(start.ore && { ore: start.ore }),
    ...(start.v3_payload !== undefined && { v3_payload: start.v3_payload }),
  };
}

// Plans only know the legacy keys. The v3 payload (flyer tanks, cargo, a flight)
// rides along unchanged so a legacy plan never wipes it.
function withPayload(state, ...sources) {
  if (!state || state.v3_payload !== undefined) return state;
  for (const source of sources) if (source?.v3_payload !== undefined) return { ...state, v3_payload: source.v3_payload };
  return state;
}

export function afterPause(segment, checkpoint, to, state) {
  if (segment.t0 >= checkpoint) return { ...segment, t0: segment.t0 + to - checkpoint, t1: segment.t1 + to - checkpoint };
  const elapsed = checkpoint - segment.t0;
  const legs = segment.legs?.filter(([end]) => end > elapsed)
    .map(([end, ...leg]) => [end - elapsed, ...leg]);
  return { ...segment, t0: to, t1: segment.t1 + to - checkpoint, start: state, ...(legs && { legs }) };
}

// Position and battery run linearly through a segment. A cut, a dump or a
// transfer changes the load at the segment's exact end time.
function interpolate(thing, plan, i, active, t) {
  if (!active || t < active.t0) {
    const previous = plan[i - 1], idle = thing.idle;
    const state = withPayload(previous?.end ?? thing.state, previous?.start, thing.state);
    return thing.status === 'paused' ? state
      : idleAt(state, idle, Math.max(previous?.t1 ?? -Infinity, idle?.from ?? t), t, idle?.pauses);
  }
  if (active.legs) return withPayload(driveState(active, t), thing.state);
  const { start, end, t0, t1 } = active;
  const f = (t - t0) / (t1 - t0);
  return withPayload({
    pos: start.pos === end.pos ? start.pos : start.pos.map((x, k) => x + f * (end.pos[k] - x)),
    heading: end.heading,
    battery_Wh: active.power?.efficiency ? chargeFlow(active, t).battery
      : active.aux ? idleFlow(start.battery_Wh, active.aux, t - t0).battery
        : start.battery_Wh + f * (end.battery_Wh - start.battery_Wh),
    soil: start.soil,
    ...(start.stock && { stock: start.stock }),
    ...(start.ore && { ore: start.ore }),
  }, start, thing.state);
}

export function checkpointAt(thing, t) {
  const plan = segmentsOf(thing), i = planIndex(plan, t);
  return interpolate(thing, plan, i, plan[i], t);
}

export { DETAILS as SEGMENT_DETAILS };
