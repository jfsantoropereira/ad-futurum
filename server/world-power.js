import { ECON, PUBLIC } from '../shared/constants.js';
import { marsTime, SOL_MS, solStart } from '../shared/marstime.js';
import { EPS } from '../shared/sim/model.js';
import { PROGRAM_LIMITS } from '../shared/sim/program.js';
import { distance } from '../shared/sim/route.js';
import { activeTimes, chargeFlow, chargeReading, checkpointAt, depositReading, idleDemand, millijoules, MJ_PER_WH, SLEEP_FRACTION } from '../shared/sim/state.js';

const ROUND_MS = 10000;
// A source that gives steady power (a reactor, a bank) keeps a round going
// while its roster stays as it is: twice as long each time, up to this.
const STEADY_ROUNDS = 32;
const RAD = Math.PI / 180;
const efficiency = ECON.transfer_efficiency;
const hours = (ms) => ms / 3600000;
const elapsedMs = (from, to) => Math.round(to) - Math.round(from);
const nextRound = (t) => Math.floor(t / ROUND_MS + 1) * ROUND_MS;

export const isBank = (thing, model) => thing?.deployed && !thing.designHold && !thing.booksHold && thing.kind === 'placement' && model.battery_Wh > 0;
// Only a placement generates: a machine's own panel does nothing yet.
export const isGenerator = (thing, model) => thing?.deployed && !thing.designHold && !thing.booksHold && thing.kind === 'placement' && (model.solar_W > 0 || model.reactor_W > 0);

// The PUBLIC reactor rules a site's books run under, as stored in world_sites.public_model.
// A site stored before these rules existed (null) ran its public reactors like any other
// generator: at the rate scale, uncapped.
export const PUBLIC_MODEL = JSON.stringify({ max_output_W: PUBLIC.max_output_W, scale_with_rate: PUBLIC.scale_with_rate });
const LEGACY_PUBLIC = { max_output_W: Infinity, scale_with_rate: true };
export const publicRules = (stored) => stored == null ? LEGACY_PUBLIC : JSON.parse(stored);

// Effective runtime watts for a generator. PUBLIC reactors are capped to
// rules.max_output_W and excluded from rate scaling when rules.scale_with_rate is false.
export function generatorOutput(source, spec, rules = PUBLIC) {
  const solar = spec?.solar_W ?? 0;
  const reactor = spec?.reactor_W ?? 0;
  if (source?.owner?.name !== PUBLIC.name) return { solar, reactor };
  const rawSolar = spec?.raw_solar_W ?? solar;
  const rawReactor = spec?.raw_reactor_W ?? reactor;
  return {
    solar: rules.scale_with_rate ? solar : rawSolar,
    reactor: Math.min(rules.scale_with_rate ? reactor : rawReactor, rules.max_output_W),
  };
}

export function* solSpans(site, from, to) {
  if (from >= to) return;
  let sol = marsTime(from).sol;
  while (from < to) {
    const sun = solarCurve(site, sol++);
    const end = Math.min(sun.to, to);
    yield [from, end, sun];
    from = end;
  }
}

// Keep one solar curve per sol. An integral evaluated at two endpoints then
// gives the same generation regardless of where charging divides that sol.
function solarCurve(site, sol) {
  const cached = site.sun.get(sol);
  if (cached) return cached;
  const from = solStart(sol), to = solStart(sol + 1), middle = (from + to) / 2;
  const { lat, lon } = site.provider, sun = marsTime(middle), rate = 2 * Math.PI / SOL_MS;
  const a = Math.sin(lat * RAD) * Math.sin(sun.declination * RAD);
  const b = Math.cos(lat * RAD) * Math.cos(sun.declination * RAD);
  const angleAt = (time) => ((sun.mtc + lon / 15 + sun.eotHours) % 24 - 12) * Math.PI / 12 + (time - middle) * rate;
  const elevation = (time) => Math.max(0, a + b * Math.cos(angleAt(time)));

  // Primitive of max(0, offset + amplitude*cos(hour angle)).
  function above(offset, amplitude, angle) {
    if (!amplitude) return Math.max(0, offset) * angle;
    const daylight = Math.acos(Math.max(-1, Math.min(1, -offset / amplitude)));
    const day = 2 * (offset * daylight + amplitude * Math.sin(daylight));
    const n = Math.floor((angle + Math.PI) / (2 * Math.PI));
    const h = Math.max(-daylight, Math.min(daylight, angle - n * (2 * Math.PI)));
    return n * day + offset * h + amplitude * Math.sin(h) + day / 2;
  }
  function cumulative({ reactor, solar }, time, threshold = 0) {
    const base = reactor - threshold;
    if (!solar) return Math.max(0, base) * (time - from);
    const integral = (angle) => base >= 0 ? solar * above(a, b, angle) : above(base + solar * a, solar * b, angle);
    return Math.max(0, Math.max(0, base) * (time - from) + (integral(angleAt(time)) - integral(angleAt(from))) / rate);
  }
  function crossings({ reactor, solar }, threshold, start, end) {
    if (!solar || !b || threshold < reactor) return [];
    const cosine = ((threshold - reactor) / solar - a) / b;
    if (cosine <= -1 || cosine >= 1) return [];
    const angle = angleAt(start), root = Math.acos(cosine);
    return [-root, root].map((h) => start + (h + Math.ceil((angle - h) / (2 * Math.PI)) * 2 * Math.PI - angle) / rate)
      .filter((time) => time > start && time < end);
  }
  const watts = ({ reactor, solar }, t) => reactor + solar * elevation(t);
  function producing(production, start, end) {
    const edges = [start, ...crossings(production, 0, start, end).sort((a, b) => a - b), end];
    let ms = 0;
    for (let i = 1; i < edges.length; i++) {
      if (watts(production, (edges[i - 1] + edges[i]) / 2) > 0) ms += elapsedMs(edges[i - 1], edges[i]);
    }
    return ms;
  }
  function minimum(start, end) {
    const angle = angleAt(start);
    const midnight = (Math.ceil((angle - Math.PI) / (2 * Math.PI)) * 2 + 1) * Math.PI;
    return midnight <= angleAt(end) ? Math.max(0, a - b) : Math.min(elevation(start), elevation(end));
  }
  const curve = { sol, to, cumulative, crossings, producing, minimum, watts };
  site.sun.set(sol, curve);
  if (site.sun.size > 4) site.sun.delete(site.sun.keys().next().value);
  return curve;
}

// Bring a pre-meter bank forward once using the power that was available
// before the physics changed, including any partly completed old charge.
export function legacyBankEnergy(site, source, time) {
  const spec = site.model(source.design_id);
  const roster = site.power.get(source.owner.id);
  const pure = (id) => {
    const model = site.model(site.things.get(id).design_id);
    return !model.solar_W && !model.reactor_W;
  };
  const mixed = !pure(source.id), banks = roster.bankIds.filter(pure).length;
  const generation = { solar: spec.solar_W, reactor: spec.reactor_W };
  if (!mixed) {
    for (const [id, watts] of roster.generators) {
      if (site.model(site.things.get(id).design_id).battery_Wh) continue;
      generation.solar += watts.solar / (2 * banks);
      generation.reactor += watts.reactor / (2 * banks);
    }
  }
  let gross = 0, duration = 0, storage = 0, direct = 0;
  for (const [from, to] of activeTimes(source.powerTime, time, site.pauses)) {
    duration += to - from;
    for (const [a, b, sun] of solSpans(site, from, to)) gross += sun.cumulative(generation, b) - sun.cumulative(generation, a);
  }
  for (const { segment, cutoff } of site.chargeRates.get(source.id)?.values() ?? []) {
    const elapsed = Math.max(0, Math.min(time, cutoff) - Math.max(source.powerTime, segment.t0));
    const fraction = elapsed / (segment.t1 - segment.t0);
    storage += segment.power.storage_Wh * fraction;
    direct += segment.power.generation_Wh * fraction;
  }
  const input = Math.min(spec.charge_W * hours(duration), Math.max(0, gross / MJ_PER_WH - direct));
  return Math.max(0, Math.min(spec.battery_Wh, source.state.battery_Wh + input - storage));
}

function track(site, thing, add) {
  const segment = thing?.plan?.at(-1);
  if (!segment?.power) return;
  const cutoff = Math.min(segment.t1, thing.resume?.checkpoint ?? thing.resume?.from ?? Infinity);
  const index = (map, source, item) => {
    let periods = map.get(source);
    if (add) {
      if (!periods) map.set(source, periods = new Map());
      periods.set(thing.id, item);
    } else {
      periods?.delete(thing.id);
      if (!periods?.size) map.delete(source);
    }
  };
  const source = segment.power.source;
  index(site.chargeRates, source, { segment, cutoff });
  const direct = segment.power.direct;
  if (!direct) return;
  const entries = new Map();
  for (const kind of ['generators', 'banks']) {
    const parts = direct[kind], totals = [0];
    for (const [id, mJ] of parts) {
      const pair = entries.get(id) ?? { segment, cutoff };
      pair[kind] = { index: totals.length - 1, totals, mJ };
      entries.set(id, pair);
      totals.push(totals.at(-1) + mJ);
    }
  }
  for (const [id, item] of entries) index(site.generationRates, id, item);
}

export const trackPower = (site, thing) => track(site, thing, true);
export const untrackPower = (site, thing) => track(site, thing, false);

export function* legSources(leg) {
  if (!leg?.power) return;
  yield leg.power.source;
  if (leg.power.direct) {
    for (const list of Object.values(leg.power.direct)) for (const [id] of list) yield id;
  }
}

// Both sides split the same integer cumulative build draw. Splitting in two
// at each level keeps every part monotone and every partial settlement exact.
function partReading(value, { index, totals }) {
  let lo = 0, hi = totals.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1, left = totals[mid] - totals[lo], whole = totals[hi] - totals[lo];
    const share = Number(BigInt(value) * BigInt(left) / BigInt(whole));
    if (index < mid) { value = share; hi = mid; }
    else { value -= share; lo = mid; }
  }
  return value;
}

function directReading(period, kind, from, to) {
  const { segment, cutoff } = period, part = period[kind];
  const lo = Math.max(from, segment.t0), hi = Math.min(to, cutoff);
  if (!part || hi <= lo) return 0;
  return partReading(chargeReading(segment, hi).direct, part) - partReading(chargeReading(segment, lo).direct, part);
}

const drawWatts = ({ segment }, mJ) => mJ / (segment.t1 - segment.t0);
const runsIn = ({ segment, cutoff }, from, to) => segment.t0 < to && cutoff > Math.max(from, segment.t0);

function grossReading(site, source, spec, bank, sun, t) {
  const own = site.power.get(source.owner.id);
  if (!bank) return isGenerator(source, spec) ? Math.round(sun.cumulative(generatorOutput(source, spec, site.publicRules), t)) : 0;
  if (!own?.generators.size) return 0;
  const key = sun.sol + ':' + t;
  let total = own.gross.get(key);
  if (total === undefined) {
    total = [...own.generators.values()].reduce((sum, generator) => sum + Math.round(sun.cumulative(generator, t)), 0);
    own.gross.set(key, total);
    if (own.gross.size > 8) own.gross.delete(own.gross.keys().next().value);
  }
  // Shares by capacity (the world's roster keeps them); equal ones on a site that has none.
  if (site.bankShare) return site.bankShare(source, total);
  const count = own.banks.size, index = own.bankIds.indexOf(source.id);
  return Math.floor(total / count) + Number(index < total % count);
}

// Between crossings of net power, the battery is monotone. Integrate the
// offered power up to the input cap and spill whatever does not fit.
function absorbed(sun, production, cap, available, from, to, periods, diversions, meter) {
  const cuts = [...new Set([from, to, ...[...periods, ...diversions].flatMap(({ segment, cutoff }) =>
    [Math.max(from, segment.t0), Math.min(to, cutoff)].filter((t) => t > from && t < to))])].sort((a, b) => a - b);
  // A machine discharging into the bank fills it at a steady rate. The room
  // it has yet to fill is kept for it: generation is curtailed first.
  const deposits = periods.filter(({ segment }) => segment.power.discharge_Wh)
    .map(({ segment, cutoff }) => ({ from: segment.t0, to: cutoff,
      rate: segment.power.discharge_Wh * segment.power.kept * MJ_PER_WH / (segment.t1 - segment.t0) }));
  const held = (t) => deposits.reduce((sum, d) => sum + d.rate * Math.max(0, d.to - Math.max(t, d.from)), 0);
  let balance = available, offered = 0, stored = 0, storedMs = 0, curtailedMs = 0;
  for (let i = 1; i < cuts.length; i++) {
    const start = cuts[i - 1], end = cuts[i];
    const diverted = diversions.reduce((sum, grant) =>
      sum + (runsIn(grant, start, end) ? drawWatts(grant, grant.banks.mJ) : 0), 0);
    const generation = { ...production, reactor: production.reactor - diverted };
    const rated = (t) => efficiency * (sun.cumulative(generation, t) - sun.cumulative(generation, t, generation.limit));
    offered += sun.cumulative(generation, end) - sun.cumulative(generation, start);
    const draw = periods.reduce((sum, { segment, cutoff }) => sum + (segment.t0 <= start && cutoff >= end
      ? segment.power.storage_Wh * MJ_PER_WH / (segment.t1 - segment.t0) : 0), 0)
      - deposits.reduce((sum, d) => sum + (d.from <= start && d.to >= end ? d.rate : 0), 0);
    const roots = draw < generation.limit * efficiency ? sun.crossings(generation, draw / efficiency, start, end) : [];
    if (draw) roots.push(...sun.crossings(generation, 0, start, end));
    roots.push(...sun.crossings(generation, generation.limit, start, end));
    let a = start, reading = rated(a);
    for (const b of [...roots.sort((x, y) => x - y), end]) {
      if (b <= a) continue;
      const next = rated(b), input = next - reading, net = input - draw * (b - a);
      const overflow = Math.max(0, Math.min(input, balance + net - (cap - held(b))));
      stored += input - overflow;
      if (meter) {
        const rate = sun.watts(generation, (a + b) / 2);
        let full = b;
        if (overflow > 0 && rate > draw / efficiency) {
          let lo = a, hi = b;
          // Find the millisecond the battery filled. Its level itself is an integral.
          if (balance >= cap) full = a;
          else {
            while (hi - lo > 0.1) {
              const mid = (lo + hi) / 2;
              if (balance + rated(mid) - reading - draw * (mid - a) < cap) lo = mid;
              else hi = mid;
            }
            full = (lo + hi) / 2;
          }
        }
        if (rate > 0) storedMs += elapsedMs(a, draw > 0 ? b : full);
        curtailedMs += elapsedMs(rate > generation.limit ? a : full, b);
      }
      balance += net - overflow;
      a = b;
      reading = next;
    }
  }
  return { offered, stored, storedMs, curtailedMs };
}

// A source checkpoint is an integer battery reading and the time of the last
// settlement. The same calculation projects a read without advancing it.
export function sourceFlow(site, source, t, observe) {
  const spec = site.model(source.design_id), from = source.generationTime ?? source.powerTime ?? t;
  const bank = isBank(source, spec);
  if (t <= from || !bank && (!observe || !isGenerator(source, spec))) return source.state.battery_Wh;
  const periods = [...(site.chargeRates.get(source.id)?.values() ?? [])]
    .sort((a, b) => a.segment.t0 - b.segment.t0 || a.cutoff - b.cutoff ||
      a.segment.t1 - b.segment.t1 || a.segment.power.storage_Wh - b.segment.power.storage_Wh);
  const draws = [...(site.generationRates?.get(source.id)?.values() ?? [])];
  const diversions = draws.filter((draw) => draw.banks);
  const production = { ...site.generation(source), limit: spec.charge_W };
  const cap = Math.floor(spec.battery_Wh * MJ_PER_WH);
  let balance = millijoules(source.state.battery_Wh);
  for (const [activeFrom, activeTo] of activeTimes(from, t, site.pauses)) {
    for (const [start, end, sun] of solSpans(site, activeFrom, activeTo)) {
      const gross = grossReading(site, source, spec, bank, sun, end) - grossReading(site, source, spec, bank, sun, start);
      let direct = 0, discharged = 0, dischargedMs = 0;
      let dischargedThrough = start;
      let deposit = 0, depositLoss = 0, depositMs = 0, depositThrough = start, promised = 0;
      for (const { segment, cutoff } of periods) {
        const lo = Math.max(start, segment.t0), hi = Math.min(end, cutoff);
        if (segment.power.discharge_Wh) {
          // Room for all a discharge has yet to bring, this span's part included.
          const before = depositReading(segment, lo), after = depositReading(segment, Math.max(lo, hi));
          promised += depositReading(segment, Math.max(lo, cutoff)).deposit - before.deposit;
          if (hi <= lo) continue;
          deposit += after.deposit - before.deposit;
          depositLoss += after.loss - before.loss;
          depositMs += Math.max(0, hi - Math.max(lo, depositThrough));
          depositThrough = Math.max(depositThrough, hi);
          continue;
        }
        if (hi <= lo) continue;
        const a = chargeReading(segment, lo), b = chargeReading(segment, hi);
        if (!segment.power.direct) direct += b.direct - a.direct;
        discharged += b.discharged - a.discharged;
        if (segment.power.storage_Wh) {
          dischargedMs += Math.max(0, hi - Math.max(lo, dischargedThrough));
          dischargedThrough = Math.max(dischargedThrough, hi);
        }
      }
      if (bank) {
        const input = absorbed(sun, production, cap, balance, start, end, periods, diversions, Boolean(observe));
        const room = Math.max(0, cap - balance + discharged - promised);
        const diverted = diversions.reduce((sum, draw) => sum + directReading(draw, 'banks', start, end), 0);
        const net = gross - diverted;
        const spilled = Math.max(0, Math.round(input.offered - input.stored / efficiency));
        // When diversions split live generation across sub-intervals, ±1 mJ rounding
        // between gross and directReading must stay in curtailed rather than ratcheting
        // into phantom stored energy and leaving curtailed negative.
        const hasDiversion = diverted > 0 || diversions.some((draw) => runsIn(draw, start, end));
        const absorbedCap = hasDiversion ? Math.floor(input.stored / efficiency + 1e-9) : net - spilled;
        const accepted = Math.max(0, Math.min(net - spilled, absorbedCap, Math.ceil((room + 0.5) / efficiency) - 1));
        const stored = Math.round(accepted * efficiency);
        balance += stored - discharged + deposit;
        observe?.(sun.sol, 'stored', stored, input.storedMs);
        observe?.(sun.sol, 'store_loss', accepted - stored, input.storedMs);
        observe?.(sun.sol, 'curtailed', net - accepted, input.curtailedMs);
        observe?.(sun.sol, 'discharged', discharged, dischargedMs);
        observe?.(sun.sol, 'deposit', deposit, depositMs);
        observe?.(sun.sol, 'deposit_loss', depositLoss, depositMs);
      }
      if (observe && isGenerator(source, spec)) {
        const generation = generatorOutput(source, spec, site.publicRules);
        const generated = Math.round(sun.cumulative(generation, end)) - Math.round(sun.cumulative(generation, start));
        const generating = sun.producing(generation, start, end);
        observe(sun.sol, 'generated', generated, generating);
        for (const draw of draws) {
          if (!draw.generators || !runsIn(draw, start, end)) continue;
          direct += directReading(draw, 'generators', start, end);
        }
        // Count the union of direct-use intervals on the generator.
        const intervals = [...draws.filter((draw) => draw.generators), ...periods.filter(({ segment }) =>
          segment.power.generation_Wh && !segment.power.direct)]
          .filter((draw) => runsIn(draw, start, end)).sort((a, b) => a.segment.t0 - b.segment.t0);
        let directMs = 0, directThrough = start;
        for (const { segment, cutoff } of intervals) {
          const hi = Math.min(end, cutoff);
          directMs += Math.max(0, hi - Math.max(directThrough, segment.t0));
          directThrough = Math.max(directThrough, hi);
        }
        observe(sun.sol, 'direct', direct, directMs);
        if (!site.power.get(source.owner.id)?.banks.size) {
          const curtailed = Math.max(0, generated - direct);
          observe(sun.sol, 'curtailed', curtailed, curtailed > 0 ? generating : 0);
        }
      }
    }
  }
  return bank ? balance / MJ_PER_WH : source.state.battery_Wh;
}

export const energyAt = (site, source, t) => sourceFlow(site, source, t);

// A charge is done within two millijoules of its target and what the computer
// draws in a round: the next leg is planned a little after the last one ends,
// and must not be asked for to put back the idle draw of that moment alone.
// A machine that is not charging already does not begin for less than a long
// round's draw, so one that stands at a charger asking is not topped up every round.
const slack = (aux, rounds = 1) => (2 + (aux?.watts ?? 0) * rounds * ROUND_MS) / MJ_PER_WH;

function demandWatts(battery, target, aux, ms) {
  const need = (target - battery) / hours(ms);
  if (!aux || target <= aux.floor) return need / efficiency;
  const awake = need + aux.watts;
  const sleeping = Math.max(0, aux.floor - battery) / hours(ms);
  return (awake + Math.sqrt(Math.max(0, awake ** 2 - 4 * aux.watts * sleeping))) / (2 * efficiency);
}

// What an owner's banks hold, together, beyond what belongs to others and
// what is already granted to machines still charging, in watt-hours.
function* unowed(site, owner, t) {
  const owed = site.owed?.(owner, t) ?? 0;
  if (!(owed > 0)) return Infinity;
  let free = -owed * 1000, scanned = 0;
  for (const id of site.power.get(owner)?.bankIds ?? []) {
    if (scanned > 0 && scanned % 8 === 0) {
      yield 0;
      if (!currentPower(site)) return 0;
    }
    scanned++;
    free += millijoules(energyAt(site, site.things.get(id), t));
    for (const { segment, cutoff } of site.chargeRates.get(id)?.values() ?? []) {
      free -= storageCommitment(segment, cutoff, t);
    }
  }
  return free / MJ_PER_WH;
}

const storageCommitment = (leg, end, time) => chargeReading(leg, end).discharged - chargeReading(leg, time).discharged;

export function bankSupply(site, source, time, ordinary) {
  let physical = millijoules(energyAt(site, source, time));
  for (const { segment, cutoff } of site.chargeRates.get(source.id)?.values() ?? []) {
    const at = Math.min(time, cutoff);
    physical -= segment.power.tag?.kind === 'energy' ? depositReading(segment, at).deposit : storageCommitment(segment, cutoff, at);
  }
  return { physical, ordinary: Math.min(physical, ordinary * MJ_PER_WH) };
}

function bookedGeneration(site, id, kind, from, to) {
  let used = 0;
  for (const draw of site.generationRates?.get(id)?.values() ?? []) {
    if (draw[kind] && runsIn(draw, from, to)) used += drawWatts(draw, draw[kind].mJ);
  }
  if (kind === 'generators') {
    for (const draw of site.chargeRates.get(id)?.values() ?? []) {
      if (draw.segment.power.generation_Wh && !draw.segment.power.direct && runsIn(draw, from, to)) {
        used += drawWatts(draw, millijoules(draw.segment.power.generation_Wh));
      }
    }
  }
  return used;
}

function solarMinimum(site, from, to) {
  let solar = 1;
  for (const [a, b, sun] of solSpans(site, from, to)) solar = Math.min(solar, sun.minimum(a, b));
  return solar;
}

// A leg draws at a steady rate. Use the lowest solar output in its round,
// so a reserved draw is available even at a cut, a pause or a sol boundary.
export function* buildGeneration(site, source, from, to, grant) {
  const empty = { generators: [], banks: [], watts: 0 };
  const owner = site.power.get(source.owner.id);
  if (!owner?.generators.size) return empty;
  const solar = solarMinimum(site, from, to);
  const generators = [], banks = [], intake = [];
  let watts = 0, scanned = 0;
  for (const id of [...owner.generators.keys()].sort()) {
    if (scanned > 0 && scanned % 8 === 0) {
      yield 0;
      if (!currentPower(site)) return empty;
    }
    scanned++;
    const gen = owner.generators.get(id);
    if (!gen) continue;
    let free = gen.reactor + gen.solar * solar - bookedGeneration(site, id, 'generators', from, to);
    if (!owner.banks.size) {
      if (id === source.id) free = Math.min(free, grant);
      else {
        // Leave room for charging machines already queued on another generator.
        for (const receiver of site.requests.get(id)?.values() ?? []) {
          if (receiver.wait.target !== undefined && !site.chargeRates.get(id)?.has(receiver.id)) {
            free -= site.model(receiver.design_id).charge_W;
          }
        }
      }
    }
    if (free > 0) {
      generators.push([id, free]);
      watts += free;
    }
  }
  if (watts > 0 && owner.banks.size) {
    let offered = 0;
    for (const id of owner.bankIds) {
      if (scanned > 0 && scanned % 8 === 0) {
        yield 0;
        if (!currentPower(site)) return empty;
      }
      scanned++;
      const bank = site.things.get(id);
      if (!bank || !owner.banks.has(id)) continue;
      const model = site.model(bank.design_id);
      const gen = site.generation(bank);
      const free = gen.reactor + gen.solar * solar - bookedGeneration(site, id, 'banks', from, to);
      if (!(free > 0)) continue;
      const duration = to - from;
      let room = millijoules(model.battery_Wh) - millijoules(energyAt(site, bank, from));
      for (const draw of site.chargeRates.get(id)?.values() ?? []) {
        const { segment, cutoff } = draw;
        if (!runsIn(draw, from, to)) continue;
        if (segment.power.discharge_Wh) {
          room -= depositReading(segment, cutoff).deposit - depositReading(segment, from).deposit;
        } else {
          room += chargeReading(segment, Math.min(to, cutoff)).discharged - chargeReading(segment, from).discharged;
        }
      }
      const fits = Math.max(0, Math.min(free, model.charge_W, room / duration / efficiency));
      if (free > fits) banks.push([id, free - fits]);
      if (fits > 0) intake.push([id, fits]);
      offered += free;
    }
    watts = Math.min(watts, offered, grant);
  }
  return { generators, banks: [...banks, ...intake], bankOrder: owner.bankIds, watts };
}

export function buildDraw({ generators, banks, bankOrder, watts }, duration, limit) {
  const total = (parts) => parts.reduce((sum, [, watts]) => sum + Math.floor(watts * duration), 0);
  const mJ = Math.min(limit, Math.floor(watts * duration), total(generators), banks.length ? total(banks) : Infinity);
  const take = (parts, order) => {
    let left = mJ;
    const draws = new Map();
    for (const [id, watts] of parts) {
      if (!left) break;
      const sent = Math.min(left, Math.floor(watts * duration));
      if (sent > 0) draws.set(id, (draws.get(id) ?? 0) + sent);
      left -= sent;
    }
    if (!order?.length || draws.size < 2) return [...draws];
    // Order bank draws to match owner.bankIds (the binary-split order used by bankShare)
    // so grossReading and directReading round sub-interval splits consistently.
    const ordered = [];
    for (const id of order) {
      const sent = draws.get(id);
      if (sent !== undefined) ordered.push([id, sent]);
    }
    for (const entry of draws) {
      if (!order.includes(entry[0])) ordered.push(entry);
    }
    return ordered;
  };
  return { mJ, ...(mJ > 0 && { direct: { generators: take(generators), banks: take(banks, bankOrder) } }) };
}

// The charges other machines hold at a source past `t`: the round under way.
function underWay(site, source, t, except) {
  const found = [];
  for (const [id, { segment, cutoff }] of site.chargeRates.get(source.id) ?? []) {
    if (id !== except && (segment.kind === 'charge' || segment.kind === 'build' || segment.kind === 'refine') && Math.min(segment.t1, cutoff) > t) found.push(segment);
  }
  return found;
}

// A round at a source: what it can give is split equally between the owners
// with a machine asking, then between each owner's machines, up to what each
// can take; what one cannot take goes back to the others. A bank serves its
// owner before its visitors. The round lasts ten seconds or longer at a
// steady source (see STEADY_ROUNDS), to `end`.
function* shares(site, source, t, end) {
  const old = site.rounds.get(source.id);
  if (old?.time === t) return old;
  const open = source.owner.name === PUBLIC.name;
  const model = site.model(source.design_id), bank = isBank(source, model);
  const roster = site.requests.get(source.id);
  const owners = new Map(), quotes = new Map();
  let newest = -Infinity, scanned = 0;
  const otherPublicDraw = (ownerId) => {
    let used = 0;
    for (const [otherId, periods] of site.chargeRates) {
      if (otherId === source.id) continue;
      const other = site.things.get(otherId);
      if (other?.owner.name !== PUBLIC.name) continue;
      for (const [receiverId, draw] of periods) {
        if (site.things.get(receiverId)?.owner.id !== ownerId) continue;
        if (draw.segment.power?.generation_Wh && runsIn(draw, t, t + ROUND_MS)) {
          used += drawWatts(draw, millijoules(draw.segment.power.generation_Wh));
        }
      }
    }
    return used;
  };
  const publicCaps = open ? new Map() : null;
  for (const receiver of [...(roster?.values() ?? [])]) {
    if (scanned > 0 && scanned % 8 === 0) {
      yield 0;
      if (!currentPower(site)) return null;
    }
    scanned++;
    const build = receiver.wait.build_mJ ?? receiver.wait.refine_mJ;
    if (receiver.wait.until > t || (build === undefined ? receiver.wait.target === undefined : open || !(build > 0))) continue;
    const id = receiver.owner.id, home = id === source.owner.id;
    let quote;
    if (!home || open) {
      if (receiver.kind !== 'machine') continue;
      if (!open) {
        if (!bank) continue;
        if (!quotes.has(id)) {
          const running = site.chargeRates.get(source.id)?.get(receiver.id)?.segment;
          quotes.set(id, running?.power.tag?.kind === 'socket'
            ? { budget_J: running.power.tag.budget_J, tag: running.power.tag }
            : site.socket(id, source, t) ?? null);
        }
        quote = quotes.get(id);
        if (!quote) continue;
      }
    }
    let ownerCap = Infinity;
    if (open) {
      if (!publicCaps.has(id)) publicCaps.set(id, Math.max(0, PUBLIC.per_owner_cap_W - otherPublicDraw(id)));
      ownerCap = publicCaps.get(id);
      if (ownerCap < PUBLIC.floor_W) continue;
    }
    const spec = site.model(receiver.design_id), aux = idleDemand(receiver, spec);
    const state = checkpointAt(receiver, t);
    const receiverTarget = build === undefined && open
      ? Math.min(receiver.wait.target, spec.battery_Wh * PUBLIC.max_charge_fraction)
      : receiver.wait.target;
    if (build === undefined && receiverTarget - state.battery_Wh <= slack(aux)) continue;
    // What it can take is its charge rate. One that would be full before the
    // round is out ends its leg there (see charge()): were it given only the
    // power that fills it by the round's end, a leg planned late in the round
    // would fall short, and the next, and it would never be done.
    const demand = receiver.wait.build_mJ !== undefined ? spec.fabricator_W
      : receiver.wait.refine_mJ !== undefined ? (receiver.wait.refine_W ?? spec.refinery_W)
      : spec.charge_W;
    if (open ? Math.min(demand, demandWatts(state.battery_Wh, receiverTarget, aux, ROUND_MS)) < PUBLIC.floor_W : !(demand > EPS)) continue;
    const budget = quote ? quote.budget_J * 1000 : Infinity;
    const minViable = (aux?.watts ?? 0) / ECON.transfer_efficiency + PUBLIC.floor_W;
    const owner = owners.get(id) ?? { id, budget, demand: 0, arrived: Infinity, minViable: Infinity, receivers: [] };
    owner.arrived = Math.min(owner.arrived, receiver.wait.until);
    owner.minViable = Math.min(owner.minViable, minViable);
    owner.receivers.push({ id: receiver.id, demand, battery: state.battery_Wh, target: receiverTarget, aux, build });
    owner.demand = Math.min(owner.demand + demand, budget / ROUND_MS, ownerCap);
    owners.set(owner.id, owner);
    newest = Math.max(newest, receiver.wait.until);
  }
  const production = site.generation(source, true);
  const solar = solarMinimum(site, t, t + ROUND_MS);
  const generation = production.reactor + production.solar * solar;
  const order = (a, b) => a.demand - b.demand || (a.id < b.id ? -1 : 1);
  const home = owners.get(source.owner.id);
  const builds = bank && home?.receivers.filter((receiver) => receiver.build !== undefined).sort(order);
  const liveGrants = new Map();
  let liveSolar = 0;
  if (builds?.length) {
    let live = 0;
    for (const { reactor, solar: peak } of site.power.get(source.owner.id)?.generators.values() ?? []) {
      live += reactor + peak * solar;
      liveSolar += peak;
    }
    // The bank round only has to grant the part generation cannot supply.
    builds.forEach((receiver, i) => {
      const watts = Math.min(receiver.demand, live / (builds.length - i));
      if (watts > 0) liveGrants.set(receiver.id, watts);
      live -= watts;
      receiver.demand -= watts;
      home.demand -= watts;
    });
  }
  // Size the round from the level at its start. Each new leg also checks the
  // remaining physical storage and title at the time it actually starts.
  const available = bank ? energyAt(site, source, t) : 0;
  const ordinary = Math.max(0, Math.min(available, yield* unowed(site, source.owner.id, t)));
  const ordinaryW = Math.min(model.charge_W, ordinary / hours(ROUND_MS));
  const apportioned = new Map();
  let granted = 0, rounds = 1;
  const groups = [...owners.values()].sort(order);
  const divide = (groups, capacity) => {
    let used = 0;
    groups.forEach((owner, i) => {
      let share = Math.max(0, Math.min(owner.demand, capacity / (groups.length - i)));
      owner.receivers.sort(order).forEach((receiver, k) => {
        receiver.grant = Math.min(receiver.demand, share / (owner.receivers.length - k));
        apportioned.set(receiver.id, receiver.grant);
        share -= receiver.grant;
        capacity -= receiver.grant;
        used += receiver.grant;
      });
    });
    return used;
  };
  if (open) {
    // Admission control: admit owners FIFO only while each admitted owner gets
    // enough power to charge net-positive above idle draw + floor_W.
    const cap = generation + ordinaryW;
    const fifo = [...owners.values()].sort((a, b) => a.arrived - b.arrived || (a.id < b.id ? -1 : 1));
    const admitted = [];
    let maxViable = 0;
    for (const owner of fifo) {
      const nextViable = Math.max(maxViable, Math.min(owner.demand, owner.minViable));
      if (!admitted.length || cap / (admitted.length + 1) >= nextViable - EPS) {
        admitted.push(owner);
        maxViable = nextViable;
      }
    }
    granted = divide(admitted.sort(order), cap);
  } else {
    const visitors = groups.filter((group) => group !== home);
    const own = home ? divide([home], generation + ordinaryW) : 0;
    granted = own + divide(visitors, generation + ordinaryW - own);
  }
  if (end) rounds = (end - t) / ROUND_MS;
  else if (!production.solar && !liveSolar && (granted > 0 || liveGrants.size)) {
    // Twice as long for each time the roster has stood that long, while no
    // machine would reach its target sooner and the bank has the energy.
    rounds = Math.min(STEADY_ROUNDS, 2 ** Math.floor(Math.log2((t - newest) / ROUND_MS + 1)));
    if (!generation && granted > 0) {
      rounds = Math.max(1, Math.min(rounds, Math.floor(ordinary / (granted * hours(ROUND_MS)))));
    }
    const short = ({ id, battery, target, aux, grant, build }) => (build === undefined
      ? demandWatts(battery, target, aux, rounds * ROUND_MS)
      : build / (rounds * ROUND_MS)) < grant + (liveGrants.get(id) ?? 0);
    while (rounds > 1 && groups.some((owner) =>
      owner.receivers.some(short) || owner.receivers.reduce((watts, r) => watts + r.grant, 0) * rounds * ROUND_MS > owner.budget)) rounds >>= 1;
  }
  const round = { time: t, end: t + rounds * ROUND_MS, generation, apportioned, liveGrants };
  const latest = site.rounds.get(source.id);
  if (latest?.time === t) return latest;
  if (currentPower(site)) site.rounds.set(source.id, round);
  return round;
}

// Fabricators share the same round cache and allocation as chargers.
export const buildRounds = { ROUND_MS, nextRound, underWay, shares, unowed };
export function readPower(site) {
  if (site.meter) site.meter.powerVersion = site.powerVersion?.();
}
export const currentPower = (site) => site.meter?.powerVersion === site.powerVersion?.();

export function paidDepositUntil(site, source, time) {
  let end = time;
  for (const { segment, cutoff } of site.chargeRates.get(source)?.values() ?? []) {
    if (segment.power.tag?.kind === 'energy' && segment.t0 <= time) end = Math.max(end, cutoff);
  }
  return end;
}

// A generator whose owner has banks at the site puts all it makes into them
// (site.generation): a machine charging at the generator itself is given none.
function generatorDetail(site, source, spec) {
  if (isBank(source, spec)) return {};
  const banks = [...site.power.get(source.owner.id)?.banks.keys() ?? []].sort();
  if (!banks.length) return {};
  const { reactor, solar } = generatorOutput(source, spec, site.publicRules);
  return { why: 'this generator\'s output goes into its owner\'s banks at this site, not to a machine charging at it; charge from one of those banks',
    generator_W: Math.round(reactor + solar), banks };
}

export function* charge(site, thing, model, step, t, drive, segment, approach) {
  const { state } = thing, giving = step.kind === 'discharge';
  const source = site.things.get(giving ? step.to : step.source), sourceModel = source && site.model(source.design_id);
  const open = source?.owner.name === PUBLIC.name;
  let quote;
  if (giving) {
    const none = (why, more) => ({ stop: 'no_receiver', detail: { to: step.to, why, ...more } });
    if (!source) return none('no such thing at this site');
    if (!isBank(source, sourceModel)) return none('only a deployed battery bank takes a discharge, and this is not one or is held');
    if (open || source.owner.id === site.founder) return none(`${source.owner.name}'s banks take no discharge`);
    if (thing.kind !== 'machine' || !(model.charge_W > 0)) return none('only a machine with a charger discharges');
    if (source.owner.id !== thing.owner.id) {
      const order = step.order ?? thing.work?.energy_order_id;
      quote = site.energyDelivery?.(thing.owner.id, source, t, order);
      if (!quote || order !== undefined && order !== quote.tag.id) {
        return none(order !== undefined ? 'the energy order is gone (filled, cancelled or expired)' : 'another owner\'s bank takes a discharge only for an open energy buy order', { ...(order !== undefined && { order }) });
      }
      thing.work = { ...thing.work, energy_order_id: quote.tag.id };
      readPower(site);
      if (dischargeRoom(site, source, sourceModel, t) < 1) return { stop: 'full' };
    } else if (step.order !== undefined || thing.work?.energy_order_id !== undefined) {
      return none('an order is for another owner\'s bank; this one is yours', { order: step.order ?? thing.work.energy_order_id });
    }
  } else {
    // Why a charge cannot start, for the stop's detail.
    const none = (why, more) => ({ stop: 'no_charge', detail: { source: step.source, why, ...more } });
    if (!source || source.id === thing.id) return none('no such source at this site');
    if (!source.deployed) return none('the source is not deployed');
    if (!(isBank(source, sourceModel) || isGenerator(source, sourceModel))) return none('the source is neither a bank nor a generator, or is held');
    if (!(model.charge_W > 0)) return none('this machine has no charger', { charge_W: 0 });
    if (open) {
      if (thing.kind !== 'machine') return none('public reactors charge machines only');
    } else if (source.owner.id !== thing.owner.id) {
      if (thing.kind !== 'machine' || !isBank(source, sourceModel)) return none('another owner sells charge from a bank only, to machines, through a socket');
      quote = site.socket(thing.owner.id, source, t);
      if (!(quote?.budget_J > 0)) return none(quote ? 'your balance covers no charge at its socket price' : 'its owner offers no socket on it', { owner: source.owner.name });
    }
  }
  const aux = idleDemand(thing, model);
  const requestedFraction = giving ? Math.max(step.to_fraction ?? 0, SLEEP_FRACTION) : step.to_fraction ?? 1;
  const requestedTarget = model.battery_Wh * requestedFraction;
  const publicCap = !giving && open ? model.battery_Wh * PUBLIC.max_charge_fraction : Infinity;
  const target = Math.min(requestedTarget, publicCap);
  const capped = !giving && open && requestedTarget > publicCap + EPS;
  const capStop = () => ({
    stop: 'public_charge_cap',
    detail: {
      source: source.id,
      why: `public reactors charge up to ${Math.round(PUBLIC.max_charge_fraction * 100)}% battery; use a private power source or paid socket to charge further`,
      battery_Wh: state.battery_Wh,
      max_charge_fraction: PUBLIC.max_charge_fraction,
      max_battery_Wh: publicCap,
      requested_fraction: requestedFraction,
    },
  });
  if (!giving && open && model.charge_W < PUBLIC.floor_W) {
    // A public reactor serves only machines that draw at least its floor: the rule, with both numbers.
    return { stop: 'no_charge', detail: { source: source.id, why: 'public reactors serve machines that charge at floor_W or more',
      charge_W: model.charge_W, floor_W: PUBLIC.floor_W } };
  }
  const asked = !giving && thing.wait?.source === source.id && thing.wait.target !== undefined;
  if ((giving ? state.battery_Wh - target : target - state.battery_Wh) <= slack(aux, giving || asked ? 1 : STEADY_ROUNDS)) {
    if (giving && !thing.work?.given) noDelivery(thing, model, target);
    return capped && !asked ? capStop() : { advance: true };
  }
  // A public reactor is shared between owners whose machines can take at least floor_W of it:
  // one that cannot is as full as it gets there.
  if (!giving && open && demandWatts(state.battery_Wh, target, aux, ROUND_MS) < PUBLIC.floor_W) {
    return capped && !asked ? capStop() : { advance: true };
  }
  if (source.program) return { wait: 'charger_busy' };

  const sourceRadius = source.kind === 'placement' ? sourceModel.structure_radius_m : sourceModel.radius_m;
  const offset = model.radius_m + sourceRadius, from = distance(state.pos, source.state.pos);
  if (from > offset + PROGRAM_LIMITS.charge_range_m) {
    const port = approach(state.pos, source.state.pos, offset + PROGRAM_LIMITS.charge_range_m / 2, from);
    return yield* drive(site, thing, model, port, t);
  }
  readPower(site);
  if (giving) return discharge(site, thing, model, source, sourceModel, target, t, aux, segment, quote);
  const depositing = paidDepositUntil(site, source.id, t);
  if (depositing > t) return { wait: 'charger_queue', until: depositing, source: source.id, target };
  const running = underWay(site, source, t, thing.id);
  const closes = running.reduce((latest, s) => Math.max(latest, s.t1), 0);
  if (thing.wait?.source !== source.id || thing.wait.until > t) {
    return { wait: 'charger_queue', until: closes || nextRound(t), source: source.id, target };
  }
  const begin = Math.floor((closes ? Math.min(...running.map((s) => s.t0)) : t) / ROUND_MS) * ROUND_MS;
  const round = yield* shares(site, source, begin, closes);
  if (!round) return { wait: 'charger_queue', source: source.id, target };
  let grant = round.apportioned.get(thing.id) ?? 0;
  if (round.generation && site.generationRates?.has(source.id)) {
    const gen = site.generation(source, true);
    const free = gen.reactor + gen.solar * solarMinimum(site, t, round.end) - bookedGeneration(site, source.id, 'generators', t, round.end);
    grant = Math.max(0, Math.min(grant, free));
  }
  let duration = round.end - t;
  let limit = Infinity;
  if (!round.generation) {
    const free = yield* unowed(site, source.owner.id, t);
    if (!currentPower(site)) return { wait: 'charger_queue', source: source.id, target };
    limit = bankSupply(site, source, t, free).ordinary;
  }
  if (quote) {
    limit = Math.min(limit, quote.budget_J * 1000);
    if (grant > 0 && limit > 0) duration = Math.min(duration, Math.ceil(limit / grant));
  }
  if (grant > 0 && demandWatts(state.battery_Wh, target, aux, duration) < grant) {
    // Full before the round is out: the leg ends when it is, to the millisecond.
    let short = 1;
    while (short < duration) {
      const middle = (short + duration) >> 1;
      if (demandWatts(state.battery_Wh, target, aux, middle) <= grant) duration = middle;
      else short = middle + 1;
    }
  }
  const watts = Math.min(demandWatts(state.battery_Wh, target, aux, duration), grant);
  // Floor the grant to whole millijoules. Several receivers can never round
  // their reservations up past what the source has. Storage others own stays.
  const sent = Math.floor(Math.min(watts * duration, limit));
  if (!(sent > 0)) {
    const reason = !round.apportioned.has(thing.id) ? 'charger_queue' : site.generation(source, true).solar ? 'solar_night' : 'charger_empty';
    // An empty charger says what the source holds and what of it this machine may have.
    const detail = reason === 'charger_empty' && { source: source.id, stored_J: Math.floor(energyAt(site, source, t) * 3600),
      spare_J: Number.isFinite(limit) ? Math.floor(limit / 1000) : null, granted_W: Math.round(grant),
      ...(quote && { socket_budget_J: quote.budget_J }), ...generatorDetail(site, source, sourceModel) };
    return { wait: reason, ...(!round.apportioned.has(thing.id) && { until: Math.max(round.end, nextRound(t)) }), source: source.id, target,
      ...(detail && { detail }) };
  }
  const carry = thing.chargeCarry;
  const prefix = carry?.source === source.id && carry.time === t ? carry.sent_mJ : 0;
  const power = { source: source.id, generation_Wh: (round.generation ? sent : 0) / MJ_PER_WH,
    storage_Wh: (round.generation ? 0 : sent) / MJ_PER_WH, efficiency, ...(prefix && { prefix_mJ: prefix }),
    ...(quote && { tag: quote.tag }) };
  const current = segment('charge', t, duration, state, { ...state }, { power, ...(aux && { aux }) });
  current.end.battery_Wh = chargeFlow(current, current.t1).battery;
  if (current.end.battery_Wh > target) {
    // Whole millijoules may round the last fraction of a grant up.
    const key = round.generation ? 'generation_Wh' : 'storage_Wh';
    power[key] = (sent - 1) / MJ_PER_WH;
    current.end.battery_Wh = chargeFlow(current, current.t1).battery;
  }
  return { current, boundary: true };
}

// A delivery step that ends having given nothing says so: the battery was
// already at or below the level the step leaves in it.
function noDelivery(thing, model, target) {
  const fraction = (Wh) => Math.round(Wh / model.battery_Wh * 1000) / 1000;
  thing.outcome = { step: 'discharge', moved_J: 0, why: 'at_or_below_to_fraction',
    battery_fraction: fraction(thing.state.battery_Wh), to_fraction: fraction(target) };
}

export function dischargeRoom(site, bank, bankModel, t) {
  // The forecast starts this step at its due time, so the bank's room is current.
  let room = Math.floor(bankModel.battery_Wh * MJ_PER_WH) - millijoules(energyAt(site, bank, t));
  for (const { segment: other, cutoff } of site.chargeRates.get(bank.id)?.values() ?? []) {
    if (other.power.discharge_Wh) room -= depositReading(other, cutoff).deposit - depositReading(other, Math.min(t, cutoff)).deposit;
  }
  return room;
}

// A paid discharge reserves both physical room and volume on its order.
function discharge(site, thing, model, bank, bankModel, target, t, aux, segment, quote) {
  const { state } = thing;
  let room = dischargeRoom(site, bank, bankModel, t);
  if (quote) {
    // Keep paid deposits serial at a bank, including when an owned machine is using it.
    for (const { segment: other, cutoff } of site.chargeRates.get(bank.id)?.values() ?? []) {
      const booked = other.power.tag?.kind === 'energy' && other.power.tag.id === quote.tag.id;
      if (booked || cutoff > t && other.t0 <= t) {
        return { wait: 'bank_queue', source: bank.id, until: Math.max(t + 1, cutoff) };
      }
    }
    room = Math.min(room, quote.remaining_mJ);
  }
  const most = Math.min(Math.floor(room / efficiency), quote?.remainingGiven_mJ ?? Infinity);
  if (most < (quote ? 1 : 2)) return { stop: 'full' };
  const watts = Math.min(model.charge_W, bankModel.charge_W), idle = aux?.watts ?? 0;
  const spare = (state.battery_Wh - target) * MJ_PER_WH;
  // (a watt for a millisecond is a millijoule)
  const duration = Math.max(1, Math.ceil(Math.min(spare / (watts + idle), most / watts, quote ? quote.expires - t : Infinity)));
  const given = Math.min(most, Math.floor(watts * duration), Math.floor(spare - idle * duration));
  if (given < 1) {
    if (!thing.work?.given) noDelivery(thing, model, target);
    return { advance: true };
  }
  thing.work = { ...thing.work, given: true };
  thing.outcome = undefined;
  const power = { source: bank.id, generation_Wh: 0, storage_Wh: 0, discharge_Wh: given / MJ_PER_WH, kept: efficiency,
    ...(quote && { tag: quote.tag }) };
  const battery_Wh = Math.max(target, state.battery_Wh - (given + idle * duration) / MJ_PER_WH);
  return { current: segment('discharge', t, duration, state, { ...state, battery_Wh }, { power }), boundary: true };
}
