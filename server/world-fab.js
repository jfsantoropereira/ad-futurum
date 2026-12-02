import { createHash } from 'node:crypto';
import { massOf, EPS } from '../shared/sim/model.js';
import { chargeReading, MJ_PER_WH } from '../shared/sim/state.js';
import { LANDING } from './landing.js';
import * as power from './world-power.js';

export const isFabricator = (thing, spec) => thing.kind === 'placement' && thing.deployed &&
  spec.fabricator_W > 0 && spec.hopper_m3 > 0 && spec.computer && spec.linked;

export function fabricatorPlot(site, thing) {
  const lessor = site.lessor?.(thing.id);
  return site.land.at(...thing.state.pos).find((plot) =>
    plot.kind === 'plot' && (plot.owner.id === thing.owner.id || plot.owner.id === lessor));
}

const rentedPlacement = (thing, plot, kind) => kind === 'placement' && plot.owner.id !== thing.owner.id;
const apportioned = (whole, from, to) => Math.floor(whole * to) - Math.floor(whole * from);

export function startBuild(site, thing, spec, designId, time) {
  if (!isFabricator(thing, spec)) return { stop: 'not_fabricator' };
  const plot = fabricatorPlot(site, thing);
  if (!plot) return { stop: 'no_rights' };
  const design = site.buildDesign(designId, thing.owner.id);
  if (!design) return { stop: 'design_not_found' };
  const kind = design.kind === 'structure' ? 'placement' : 'machine';
  if (rentedPlacement(thing, plot, kind)) return { stop: 'placement_on_rented_plot' };
  const mass = massOf(thing.state.soil), fraction = design.mass_kg / mass;
  if (!(mass > 0) || design.mass_kg - mass > EPS) return { stop: 'no_soil' };
  const total_mJ = Math.round(design.cost_J * 1000), soil_mJ = Math.floor((thing.soil_mJ ?? 0) * Math.min(1, fraction));
  if (!(total_mJ > 0) || !Number.isSafeInteger(total_mJ + soil_mJ)) return { stop: 'design_too_large' };
  return { design_id: designId, name: design.name, kind,
    started: time, total_mJ, used_mJ: 0, soil_mJ, soil: thing.state.soil.map((v) => v * Math.min(1, fraction)) };
}

function sent(leg, time) {
  const { direct, discharged } = chargeReading(leg, time);
  return direct + discharged;
}

function progress(thing, draw) {
  const build = thing.fabrication;
  const used_mJ = build.used_mJ + draw;
  const from = build.used_mJ / build.total_mJ, to = used_mJ / build.total_mJ;
  return { used_mJ, soil: thing.state.soil.map((v, i) => Math.max(0, v - build.soil[i] * (to - from))),
    soil_mJ: (thing.soil_mJ ?? 0) - apportioned(build.soil_mJ, from, to) };
}

export function buildAt(thing, time) {
  if (!thing.fabrication) return null;
  const leg = thing.plan?.at(-1);
  return progress(thing, leg?.kind === 'build' ? sent(leg, time) : 0);
}

export function applyGridBuild(thing, mJ) {
  const { used_mJ, soil, soil_mJ } = progress(thing, mJ);
  return { ...thing, fabrication: { ...thing.fabrication, used_mJ }, state: { ...thing.state, soil }, soil_mJ };
}

export function buildMeter(site, thing, time, rows) {
  const leg = thing.plan?.at(-1);
  if (leg?.kind !== 'build') return;
  for (const [a, b, { sol }] of power.solSpans(site, Math.max(leg.t0, thing.powerTime, site.meterStart), Math.min(leg.t1, time))) {
    rows.push({ site: site.id, owner_id: thing.owner.id, thing_id: thing.id, sol, kind: 'build', mJ: sent(leg, b) - sent(leg, a), ms: b - a });
  }
}

function* sourceFor(site, thing, time, roundMs) {
  const owner = thing.owner.id, roster = site.power.get(owner);
  if (!roster) return null;
  const bankIds = roster.bankIds ?? [];
  if (bankIds.length) {
    const banks = bankIds.map((id) => site.things.get(id));
    const ordinary = yield* power.buildRounds.unowed(site, owner, time);
    if (!power.currentPower(site)) return null;
    const free = [];
    for (const bank of banks) {
      if (free.length > 0 && free.length % 8 === 0) {
        yield 0;
        if (!power.currentPower(site)) return null;
      }
      free.push(Math.max(0, power.bankSupply(site, bank, time, ordinary).ordinary));
    }
    const watts = banks.map((bank, i) => Math.min(site.model(bank.design_id).charge_W, free[i] / roundMs));
    const best = watts.reduce((index, n, i) => n > watts[index] ? i : index, 0);
    const waiting = bankIds.indexOf(thing.wait?.source);
    const index = waiting >= 0 && watts[waiting] >= watts[best] ? waiting : best;
    return { source: banks[index], storage_mJ: free[index] };
  }
  if (!roster.generators.size) return null;
  let best, watts = -1, scanned = 0;
  for (const id of [...roster.generators.keys()].sort()) {
    if (scanned > 0 && scanned % 8 === 0) {
      yield 0;
      if (!power.currentPower(site)) return null;
    }
    scanned++;
    const source = site.things.get(id), output = site.generation(source, true);
    let minimum = 1;
    for (const [a, b, sun] of power.solSpans(site, time, time + roundMs)) minimum = Math.min(minimum, sun.minimum(a, b));
    const W = output.reactor + output.solar * minimum;
    if (W > watts) { best = source; watts = W; }
  }
  return { source: best, storage_mJ: 0 };
}

function* placeProduct(site, thing, build, time) {
  const plot = fabricatorPlot(site, thing);
  if (!plot) return { stop: 'no_rights' };
  if (rentedPlacement(thing, plot, build.kind)) return { stop: 'placement_on_rented_plot' };
  const model = site.model(build.design_id), { step_m: step, inset_m: inset } = LANDING;
  const radius = build.kind === 'placement' ? model.structure_radius_m : model.radius_m;
  const margin = radius + inset, [x0, z0, x1, z1] = plot.rect;
  const start = Math.ceil(margin / step), cols = Math.floor((x1 - x0 - margin) / step), rows = Math.floor((z1 - z0 - margin) / step);
  if (start > cols || start > rows) return { wait: 'no_room' };
  const [x, z] = thing.state.pos, col = Math.round((x - x0) / step), row = Math.round((z - z0) / step);
  const reach = Math.max(col, cols - col, row, rows - row);
  let scanned = 0;
  for (let ring = 0; ring <= reach; ring++) {
    for (let j = Math.max(start, row - ring); j <= Math.min(rows, row + ring); j++) {
      const edge = j === row - ring || j === row + ring;
      const first = edge ? Math.max(start, col - ring) : col - ring;
      for (let i = first; i <= Math.min(cols, col + ring); i += edge ? 1 : 2 * ring) {
        if (i < start) continue;
        const pos = [x0 + i * step, z0 + j * step];
        if (++scanned % 16 === 0) yield;
        if (!site.clearBuild(pos, radius, build.kind, time, thing.owner.id, plot.id)) continue;
        const id = 'built-' + createHash('sha256').update(JSON.stringify([thing.id, build.started])).digest('hex').slice(0, 32);
        return { product: { id, owner: thing.owner, site: site.id, name: build.name, design_id: build.design_id,
          kind: build.kind, pos, time, plot: plot.id, embodied_mJ: build.total_mJ + build.soil_mJ } };
      }
    }
  }
  return { wait: 'no_room' };
}

export function* buildAction(site, thing, spec, step, time, segment) {
  const build = thing.fabrication ?? startBuild(site, thing, spec, step.design_id, time);
  if (build.stop) return build;
  if (!site.buildable(build.design_id, thing.owner.id)) return { stop: 'design_not_found' };
  thing.fabrication = build;
  if (build.used_mJ === build.total_mJ) return yield* placeProduct(site, thing, build, time);
  power.readPower(site);
  const rounds = power.buildRounds, supply = yield* sourceFor(site, thing, time, rounds.ROUND_MS);
  if (!supply) return { wait: 'charger_empty' };
  const { source, storage_mJ } = supply, remaining = build.total_mJ - build.used_mJ;
  const running = rounds.underWay(site, source, time, thing.id);
  const end = running.reduce((latest, leg) => Math.max(latest, leg.t1), 0);
  const queue = { wait: 'build_queue', source: source.id, build_mJ: remaining };
  const depositing = power.paidDepositUntil(site, source.id, time);
  if (depositing > time) return { ...queue, until: depositing };
  if (thing.wait?.source !== source.id || thing.wait.until > time) {
    return { ...queue, until: end || rounds.nextRound(time) };
  }
  const start = Math.floor((end ? Math.min(...running.map((leg) => leg.t0)) : time) / rounds.ROUND_MS) * rounds.ROUND_MS;
  const round = yield* rounds.shares(site, source, start, end);
  if (!round) return queue;
  const grant = round.apportioned.get(thing.id) ?? 0;
  const roster = site.power.get(thing.owner.id);
  const bank = roster.banks.size > 0, storageW = bank ? grant : 0;
  const liveGrant = bank ? round.liveGrants.get(thing.id) ?? 0 : grant;
  const span = Math.min(round.end - time,
    [...roster.generators.values()].some(({ solar }) => solar) ? rounds.ROUND_MS : Infinity);
  if (span <= 0) return { ...queue, until: rounds.nextRound(time) };
  const live = yield* power.buildGeneration(site, source, time, time + span, liveGrant);
  const watts = Math.min(spec.fabricator_W, live.watts + storageW);
  const wanted = Math.floor(Math.min(remaining, watts * span, live.watts * span + storage_mJ));
  if (!(wanted > 0)) return { ...queue, wait: 'charger_empty' };
  let duration = Math.min(span, Math.ceil(Math.max(wanted / watts,
    live.watts ? (wanted - storage_mJ) / live.watts : 0)));
  const reserve = function* (ms) {
    const limit = Math.min(wanted, Math.floor(spec.fabricator_W * ms));
    const direct = power.buildDraw(ms === span ? live : yield* power.buildGeneration(site, source, time, time + ms, liveGrant), ms, limit);
    const stored = Math.min(limit - direct.mJ, storage_mJ, Math.floor(storageW * ms));
    return { source: source.id, generation_Wh: direct.mJ / MJ_PER_WH, storage_Wh: stored / MJ_PER_WH,
      ...(direct.direct && { direct: direct.direct }) };
  };
  let draw = yield* reserve(duration);
  if (!draw.generation_Wh && !draw.storage_Wh && duration < span) draw = yield* reserve(duration = span);
  if (!draw.generation_Wh && !draw.storage_Wh) return { ...queue, wait: 'charger_empty' };
  return { current: segment('build', time, duration, thing.state, thing.state, { power: draw }), boundary: true };
}
