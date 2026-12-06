import { createHash } from 'node:crypto';
import { billOfMaterials } from '../shared/design.js';
import { recipesProducing } from '../shared/refining.js';
import { sanitizeOre, scaleOre, subtractOre, takeOreShare } from '../shared/resources.js';
import { EPS, volumeOf } from '../shared/sim/model.js';
import { chargeReading, MJ_PER_WH } from '../shared/sim/state.js';
import { LANDING } from './landing.js';
import * as power from './world-power.js';

function withOre(state, ore) {
  const clean = sanitizeOre(ore);
  if (clean) return { ...state, ore: clean };
  if ('ore' in state) {
    const { ore: _drop, ...rest } = state;
    return rest;
  }
  return state;
}

export const isFabricator = (thing, spec) => thing.kind === 'placement' && thing.deployed &&
  spec.fabricator_W > 0 && spec.hopper_m3 > 0 && spec.computer && spec.linked;

export function fabricatorPlot(site, thing) {
  const lessor = site.lessor?.(thing.id);
  return site.land.at(...thing.state.pos).find((plot) =>
    plot.kind === 'plot' && (plot.owner.id === thing.owner.id || plot.owner.id === lessor));
}

const rentedPlacement = (thing, plot, kind) => kind === 'placement' && plot.owner.id !== thing.owner.id;
const apportioned = (whole, used, next, total) => {
  if (!(whole > 0) || !(total > 0)) return 0;
  const w = BigInt(whole), t = BigInt(total);
  return Number((w * BigInt(next)) / t - (w * BigInt(used)) / t);
};
const bomOf = (design) => design.manufacturability ?? (design.parts ? billOfMaterials(design) : null);

export function startBuild(site, thing, spec, designId, time) {
  if (!isFabricator(thing, spec)) return { stop: 'not_fabricator' };
  const plot = fabricatorPlot(site, thing);
  if (!plot) return { stop: 'no_rights' };
  const design = site.buildDesign(designId, thing.owner.id);
  if (!design) return { stop: 'design_not_found' };
  const kind = design.kind === 'structure' ? 'placement' : 'machine';
  if (rentedPlacement(thing, plot, kind)) return { stop: 'placement_on_rented_plot' };
  const bom = bomOf(design);
  if (!bom?.isru_fabricable) {
    return {
      stop: 'earth_only_component',
      detail: {
        design_id: designId,
        earth_only_kg: bom?.earth_only_kg ?? design.mass_kg,
        earth_only_parts: bom?.earth_only_parts ?? [],
        why: 'Earth-only components must be imported from Earth and cannot be fabricated locally',
      },
    };
  }
  const stock = thing.state.stock ?? {};
  const missing = [];
  for (const [resource, required_kg] of Object.entries(bom.feedstocks_kg ?? {})) {
    if (!(required_kg > 0)) continue;
    const available_kg = Number.isFinite(stock[resource]) && stock[resource] > 0 ? stock[resource] : 0;
    if (required_kg - available_kg > EPS) {
      missing.push({
        resource,
        required_kg,
        available_kg,
        deficit_kg: required_kg - available_kg,
        recipes: recipesProducing(resource),
      });
    }
  }
  if (missing.length) {
    return {
      stop: 'missing_feedstock',
      detail: {
        design_id: designId,
        missing,
        why: 'fabricator lacks required refined feedstocks; raw regolith/dirt cannot be fabricated directly — refine ores first',
      },
    };
  }
  const feedstocks = {}, feedstocks_mJ = {};
  let feedstock_mJ = 0;
  for (const [resource, required_kg] of Object.entries(bom.feedstocks_kg ?? {})) {
    if (!(required_kg > 0)) continue;
    const have = stock[resource];
    const take_kg = Math.min(have, required_kg);
    const have_mJ = thing.stock_mJ?.[resource] ?? 0;
    const take_mJ = required_kg >= have - EPS ? have_mJ : Math.floor(have_mJ * (required_kg / have));
    feedstocks[resource] = take_kg;
    feedstocks_mJ[resource] = take_mJ;
    feedstock_mJ += take_mJ;
  }
  const total_mJ = Math.round(design.cost_J * 1000);
  if (!(total_mJ > 0) || !Number.isSafeInteger(total_mJ + feedstock_mJ)) return { stop: 'design_too_large' };
  return {
    design_id: designId, name: design.name, kind,
    started: time, total_mJ, used_mJ: 0, feedstock_mJ, feedstocks, feedstocks_mJ,
  };
}

/**
 * What would stop a build of `designId` on this fabricator, for refusing the order when it
 * arrives: { stop, reason, detail }, or null. `full` (a command, which runs at once) also
 * judges what may change before a program's step runs: the fabricator's plot and its
 * owner, and whether the design exists. Without it, only what never changes: the machine
 * is no fabricator, the product is wider than any plot, or it needs Earth-only parts.
 */
export function buildRefusal(site, thing, spec, designId, { full = true } = {}) {
  if (!isFabricator({ ...thing, deployed: true }, spec)) {
    return { stop: 'not_fabricator', reason: 'only a fabricator builds: a placement with a fabricator, a hopper, a computer and a link',
      detail: { thing: thing.id, kind: thing.kind, fabricator_W: spec.fabricator_W ?? 0, hopper_m3: spec.hopper_m3 ?? 0 } };
  }
  const plot = fabricatorPlot(site, thing);
  if (!plot && full) return { stop: 'no_rights', reason: 'the fabricator stands on no plot of its owner, so it has nowhere to put what it builds', detail: { thing: thing.id } };
  const design = site.buildDesign(designId, thing.owner.id);
  if (!design) return full ? { stop: 'design_not_found', reason: 'no saved design of yours with this id that can be built', detail: { design_id: designId } } : null;
  const kind = design.kind === 'structure' ? 'placement' : 'machine';
  if (full && rentedPlacement(thing, plot, kind)) {
    return { stop: 'placement_on_rented_plot', reason: 'a rented fabricator builds machines only: a structure would stay on the lessor\'s plot',
      detail: { plot: plot.id, design_id: designId } };
  }
  // The same grid placeProduct searches: a product wider than the plot never finds room.
  const model = site.model(designId), { step_m: step, inset_m: inset } = LANDING;
  const radius = kind === 'placement' ? model.structure_radius_m : model.radius_m;
  // Any plot is as wide as the fabricator's own.
  const side = site.land.config.plot_side_m;
  const margin = radius + inset, [x0, z0, x1, z1] = plot?.rect ?? [0, 0, side, side];
  const start = Math.ceil(margin / step), cols = Math.floor((x1 - x0 - margin) / step), rows = Math.floor((z1 - z0 - margin) / step);
  if (start > cols || start > rows) {
    return { stop: 'no_room', reason: 'the product is too wide for the fabricator\'s plot ever to hold it',
      detail: { design_id: designId, product_radius_m: radius, ...(plot && { plot: plot.id }), plot_side_m: Math.min(x1 - x0, z1 - z0), inset_m: inset } };
  }
  const bom = bomOf(design);
  if (!bom?.isru_fabricable) {
    return {
      stop: 'earth_only_component',
      reason: 'this design contains Earth-only components that cannot be fabricated from Martian ISRU feedstocks',
      detail: {
        design_id: designId,
        earth_only_kg: bom?.earth_only_kg ?? design.mass_kg,
        earth_only_parts: bom?.earth_only_parts ?? [],
      },
    };
  }
  return null;
}

function sent(leg, time) {
  const { direct, discharged } = chargeReading(leg, time);
  return direct + discharged;
}

function progress(thing, draw) {
  const build = thing.fabrication;
  const used_mJ = build.used_mJ + draw;
  const from = build.used_mJ / build.total_mJ, to = used_mJ / build.total_mJ;
  if (build.feedstocks) {
    const stock = { ...(thing.state.stock ?? {}) };
    const stock_mJ = { ...(thing.stock_mJ ?? {}) };
    for (const [k, totalKg] of Object.entries(build.feedstocks)) {
      const deltaKg = totalKg * to - totalKg * from;
      const nextKg = (stock[k] ?? 0) - deltaKg;
      if (nextKg > EPS) stock[k] = nextKg;
      else delete stock[k];
      const delta_mJ = apportioned(build.feedstocks_mJ?.[k] ?? 0, build.used_mJ, used_mJ, build.total_mJ);
      const next_mJ = Math.max(0, (stock_mJ[k] ?? 0) - delta_mJ);
      if (next_mJ > 0) stock_mJ[k] = next_mJ;
      else delete stock_mJ[k];
    }
    return {
      used_mJ,
      soil: thing.state.soil,
      soil_mJ: thing.soil_mJ ?? 0,
      stock: Object.keys(stock).length ? stock : undefined,
      stock_mJ: Object.keys(stock_mJ).length ? stock_mJ : undefined,
    };
  }
  const soil = thing.state.soil.map((v, i) => Math.max(0, v - build.soil[i] * (to - from)));
  const curOre = sanitizeOre(thing.state.ore);
  let ore = null;
  if (curOre && volumeOf(soil) > 1e-12) {
    if (build.ore) {
      ore = sanitizeOre(subtractOre(curOre, scaleOre(build.ore, Math.max(0, to - from))));
    } else {
      const beforeVol = volumeOf(thing.state.soil), afterVol = volumeOf(soil);
      const usedShare = beforeVol > 0 ? Math.max(0, Math.min(1, (beforeVol - afterVol) / beforeVol)) : 1;
      ore = sanitizeOre(takeOreShare(curOre, usedShare).remaining);
    }
  }
  return {
    used_mJ,
    soil,
    ...(curOre && { ore }),
    soil_mJ: Math.max(0, (thing.soil_mJ ?? 0) - apportioned(build.soil_mJ, build.used_mJ, used_mJ, build.total_mJ)),
    stock: thing.state.stock,
    stock_mJ: thing.stock_mJ,
  };
}

export function buildAt(thing, time) {
  if (!thing.fabrication) return null;
  const leg = thing.plan?.at(-1);
  return progress(thing, leg?.kind === 'build' ? sent(leg, time) : 0);
}

export function applyGridBuild(thing, mJ) {
  const p = progress(thing, mJ);
  const base = { ...thing.state, soil: p.soil };
  if (p.stock) base.stock = p.stock;
  else delete base.stock;
  const state = 'ore' in p ? withOre(base, p.ore) : base;
  const next = { ...thing, fabrication: { ...thing.fabrication, used_mJ: p.used_mJ }, state, soil_mJ: p.soil_mJ };
  if (p.stock_mJ) next.stock_mJ = p.stock_mJ;
  else delete next.stock_mJ;
  return next;
}

export function buildMeter(site, thing, time, rows) {
  const leg = thing.plan?.at(-1);
  if (leg?.kind !== 'build') return;
  for (const [a, b, { sol }] of power.solSpans(site, Math.max(leg.t0, thing.powerTime, site.meterStart), Math.min(leg.t1, time))) {
    rows.push({ site: site.id, owner_id: thing.owner.id, thing_id: thing.id, sol, kind: 'build', mJ: sent(leg, b) - sent(leg, a), ms: b - a });
  }
}

export function* sourceFor(site, thing, time, roundMs) {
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
          kind: build.kind, pos, time, plot: plot.id, embodied_mJ: build.total_mJ + (build.feedstock_mJ ?? build.soil_mJ ?? 0) } };
      }
    }
  }
  return { wait: 'no_room' };
}

/**
 * About where a machine built now would be put: placeProduct() takes the free spot
 * nearest the fabricator, which is just outside the fabricator's keep-out. Looked for
 * on a few rings of sixteen points there, no more spots than `budget.spots` has left
 * (shared by the caller across its designs). Null when none of those is free: it is a
 * read for a warning, not the placing.
 */
export function productSpot(site, thing, designId, time, budget) {
  const plot = fabricatorPlot(site, thing);
  if (!plot) return null;
  const model = site.model(designId), spec = site.model(thing.design_id);
  const radius = model.radius_m, [x, z] = thing.state.pos, [x0, z0, x1, z1] = plot.rect;
  const first = spec.structure_radius_m + radius + LANDING.gap_m + LANDING.step_m;
  const margin = radius + LANDING.inset_m;
  for (let ring = 0; ring < 3; ring++) {
    const d = first + ring * 2;
    for (let k = 0; k < 16; k++) {
      const a = k * Math.PI / 8, pos = [x + d * Math.cos(a), z + d * Math.sin(a)];
      if (pos[0] < x0 + margin || pos[0] > x1 - margin || pos[1] < z0 + margin || pos[1] > z1 - margin) continue;
      if (budget.spots-- <= 0) return null;
      if (site.clearBuild(pos, radius, 'machine', time, thing.owner.id, plot.id)) return pos;
    }
  }
  return null;
}

export function* buildAction(site, thing, spec, step, time, segment) {
  const fresh = !thing.fabrication;
  const build = thing.fabrication ?? startBuild(site, thing, spec, step.design_id, time);
  if (build.stop) return build;
  if (!site.buildable(build.design_id, thing.owner.id)) return { stop: 'design_not_found' };
  if (fresh || build.used_mJ === 0) {
    // Find room for the product before any soil or energy goes into it, and again
    // while nothing has (after a wait for power, the plot may have filled). It is
    // placed for real when done; until there is room now, nothing starts.
    const room = yield* placeProduct(site, thing, build, time);
    if (!room.product) return room;
  }
  thing.fabrication = build;
  if (build.used_mJ === build.total_mJ) return yield* placeProduct(site, thing, build, time);
  power.readPower(site);
  const rounds = power.buildRounds, supply = yield* sourceFor(site, thing, time, rounds.ROUND_MS);
  if (!supply) return { wait: 'charger_empty', detail: { why: 'no bank or generator of the owner at this site has energy to spare' } };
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
  // A round worked out before this fabricator's wait ended left it out (a leg of it is
  // still under way): it is counted from the next one, as a charger is.
  if (!round.apportioned.has(thing.id)) return { ...queue, until: Math.max(round.end, rounds.nextRound(time)) };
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
  if (!(wanted > 0)) return { ...queue, wait: 'charger_empty', detail: { source: source.id, stored_J: Math.floor(storage_mJ / 1000), live_W: Math.round(live.watts) } };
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
  if (!draw.generation_Wh && !draw.storage_Wh) return { ...queue, wait: 'charger_empty', detail: { source: source.id, stored_J: Math.floor(storage_mJ / 1000), live_W: Math.round(live.watts) } };
  return { current: segment('build', time, duration, thing.state, thing.state, { power: draw }), boundary: true };
}
