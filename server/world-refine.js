import { computeRefiningBatch, REFINING_RECIPES, recipesProducing } from '../shared/refining.js';
import { isFluid, isRawOre, isSolidResource, oreFromSoil, stockMass_kg, stockVolume_m3 } from '../shared/resources.js';
import { EPS, massOf, volumeOf } from '../shared/sim/model.js';
import { chargeReading, MJ_PER_WH } from '../shared/sim/state.js';
import { sourceFor } from './world-fab.js';
import * as power from './world-power.js';

export const isRefinery = (thing, spec) => thing.kind === 'placement' && thing.deployed &&
  spec.refinery_W > 0 && spec.apparatus && Object.keys(spec.apparatus).length > 0 &&
  spec.computer && spec.linked && (spec.hopper_m3 > 0 || spec.tank_m3 > 0);

export function refineryPlot(site, thing) {
  const lessor = site.lessor?.(thing.id);
  return site.land.at(...thing.state.pos).find((plot) =>
    plot.kind === 'plot' && (plot.owner.id === thing.owner.id || plot.owner.id === lessor));
}

const apportioned = (whole, used, next, total) => {
  if (!(whole > 0) || !(total > 0)) return 0;
  const w = BigInt(whole), t = BigInt(total);
  return Number((w * BigInt(next)) / t - (w * BigInt(used)) / t);
};

// Split an integer millijoule total across positive weights so the parts sum to `total` exactly.
function apportionInt(total, weights) {
  const rows = Object.entries(weights).filter(([, w]) => Number.isFinite(w) && w > 0);
  if (!rows.length || !(total > 0)) return {};
  const totalW = rows.reduce((s, [, w]) => s + w, 0);
  const [largest] = rows.reduce((best, r) => r[1] > best[1] ? r : best);
  const out = {};
  let given = 0;
  for (const [k, w] of rows) {
    if (k === largest) continue;
    const share = Math.floor(total * (w / totalW));
    if (share > 0) {
      out[k] = share;
      given += share;
    }
  }
  const rem = total - given;
  if (rem > 0) out[largest] = rem;
  return out;
}

const installedApparatus = (spec) => Object.entries(spec.apparatus ?? {})
  .filter(([, w]) => w > 0).map(([k]) => k.replace(/_W$/, ''));

const recipeOf = (id) => typeof id === 'string' && Object.hasOwn(REFINING_RECIPES, id) ? REFINING_RECIPES[id] : null;

export function refineRefusal(site, thing, spec, step, { full = true } = {}) {
  if (!isRefinery({ ...thing, deployed: true }, spec)) {
    return {
      stop: 'not_refinery',
      reason: 'only a refinery runs refining recipes: a placement with ISRU apparatus, a hopper or tank, a computer and a link',
      detail: {
        thing: thing.id, kind: thing.kind, refinery_W: spec.refinery_W ?? 0,
        apparatus: spec.apparatus ?? null, hopper_m3: spec.hopper_m3 ?? 0, tank_m3: spec.tank_m3 ?? 0,
      },
    };
  }
  const plot = refineryPlot(site, thing);
  if (!plot && full) {
    return { stop: 'no_rights', reason: 'the refinery stands on no plot of its owner', detail: { thing: thing.id } };
  }
  const recipe = recipeOf(step?.recipe);
  if (!recipe) {
    return { stop: 'bad_program', reason: `unknown refining recipe ${String(step?.recipe)}`, detail: { recipe: step?.recipe } };
  }
  const apparatus_W = spec.apparatus?.[`${recipe.apparatus}_W`] ?? 0;
  if (!(apparatus_W > 0)) {
    return {
      stop: 'wrong_apparatus',
      reason: `recipe ${step.recipe} requires a ${recipe.apparatus} apparatus, which this refinery does not have`,
      detail: {
        thing: thing.id, recipe: step.recipe,
        required_apparatus: recipe.apparatus, installed_apparatus: installedApparatus(spec),
      },
    };
  }
  const hasFluidOut = Object.entries(recipe.outputs).some(([k, v]) => v > 0 && isFluid(k));
  const hasSolidOut = Object.entries(recipe.outputs).some(([k, v]) => v > 0 && isSolidResource(k));
  if (hasFluidOut && !(spec.tank_m3 > 0)) {
    return {
      stop: 'storage_full',
      reason: `recipe ${step.recipe} produces fluids, so the refinery needs a tank`,
      detail: { thing: thing.id, recipe: step.recipe, tank_m3: 0 },
    };
  }
  if (hasSolidOut && !(spec.hopper_m3 > 0)) {
    return {
      stop: 'storage_full',
      reason: `recipe ${step.recipe} produces solid feedstocks or tailings, so the refinery needs a hopper`,
      detail: { thing: thing.id, recipe: step.recipe, hopper_m3: 0 },
    };
  }
  return null;
}

export function startRefine(site, thing, spec, step, time) {
  if (!isRefinery(thing, spec)) return { stop: 'not_refinery', detail: { thing: thing.id } };
  const plot = refineryPlot(site, thing);
  if (!plot) return { stop: 'no_rights', detail: { thing: thing.id } };
  const recipe = recipeOf(step?.recipe);
  if (!recipe) return { stop: 'bad_program', detail: { recipe: step?.recipe } };
  const apparatus_W = spec.apparatus?.[`${recipe.apparatus}_W`] ?? 0;
  if (!(apparatus_W > 0)) {
    return {
      stop: 'wrong_apparatus',
      detail: {
        thing: thing.id, recipe: step.recipe,
        required_apparatus: recipe.apparatus, installed_apparatus: installedApparatus(spec),
      },
    };
  }
  const batches = step.batches !== undefined ? step.batches : step.target_kg / recipe.outputs[recipe.primary];
  if (!(Number.isFinite(batches) && batches > 0)) return { stop: 'bad_program', detail: { recipe: step.recipe } };

  let ore = { ...(thing.state.ore ?? {}) };
  let stock = { ...(thing.state.stock ?? {}) };
  let stock_mJ = { ...(thing.stock_mJ ?? {}) };
  let soil = thing.state.soil ?? [0, 0];
  let soil_mJ = thing.soil_mJ ?? 0;
  let soil_converted = false;

  // Convert bulk excavated soil (with or without paired NASA ore) into standalone
  // disaggregated ore whenever the recipe consumes any raw ore.
  // If `state.ore` is already populated from site-specific digging, preserve those
  // exact mineral masses instead of overwriting them with generic `oreFromSoil`.
  const usesRawOre = Object.entries(recipe.inputs).some(([k, perBatch]) => isRawOre(k) && perBatch > 0);
  if (usesRawOre && volumeOf(soil) > EPS) {
    const existingOreKg = stockMass_kg(ore, { phase: 'solid' });
    if (existingOreKg > EPS) {
      const converted_mJ = apportionInt(soil_mJ, ore);
      for (const [k, mJ] of Object.entries(converted_mJ)) stock_mJ[k] = (stock_mJ[k] ?? 0) + mJ;
    } else {
      const converted = oreFromSoil(soil);
      const converted_mJ = apportionInt(soil_mJ, converted);
      for (const [k, kg] of Object.entries(converted)) ore[k] = (ore[k] ?? 0) + kg;
      for (const [k, mJ] of Object.entries(converted_mJ)) stock_mJ[k] = (stock_mJ[k] ?? 0) + mJ;
    }
    soil = [0, 0];
    soil_mJ = 0;
    soil_converted = true;
  }

  const missing = [];
  for (const [k, perBatch] of Object.entries(recipe.inputs)) {
    if (!(perBatch > 0)) continue;
    const required_kg = perBatch * batches;
    const bucket = isRawOre(k) ? ore : stock;
    const available_kg = Number.isFinite(bucket[k]) && bucket[k] > 0 ? bucket[k] : 0;
    if (available_kg <= 0 || required_kg - available_kg > EPS) {
      missing.push({
        resource: k,
        required_kg,
        available_kg,
        deficit_kg: required_kg - available_kg,
        recipes: recipesProducing(k),
      });
    }
  }
  if (missing.length) {
    return {
      stop: 'missing_input',
      detail: {
        recipe: step.recipe,
        missing,
        why: `refinery lacks required inputs for ${step.recipe}`,
      },
    };
  }

  const hasFluidOut = Object.entries(recipe.outputs).some(([k, v]) => v > 0 && isFluid(k));
  const hasSolidOut = Object.entries(recipe.outputs).some(([k, v]) => v > 0 && isSolidResource(k));
  if (hasFluidOut && !(spec.tank_m3 > 0)) {
    return { stop: 'storage_full', detail: { recipe: step.recipe, why: 'refinery has no tank for fluid outputs', tank_m3: 0 } };
  }
  if (hasSolidOut && !(spec.hopper_m3 > 0)) {
    return { stop: 'storage_full', detail: { recipe: step.recipe, why: 'refinery has no hopper for solid outputs', hopper_m3: 0 } };
  }

  const afterOre = { ...ore }, afterStock = { ...stock };
  for (const [k, perBatch] of Object.entries(recipe.inputs)) {
    const req = perBatch * batches;
    const bucket = isRawOre(k) ? afterOre : afterStock;
    const left = (bucket[k] ?? 0) - req;
    if (left > EPS) bucket[k] = left;
    else delete bucket[k];
  }
  for (const [k, perBatch] of Object.entries(recipe.outputs)) {
    const out = perBatch * batches;
    if (out > 0) afterStock[k] = (afterStock[k] ?? 0) + out;
  }
  const soilVol = volumeOf(soil);
  const rawVol = soilVol > EPS ? soilVol : stockVolume_m3(afterOre, { phase: 'solid' });
  const rawMass = soilVol > EPS ? massOf(soil, afterOre) : stockMass_kg(afterOre, { phase: 'solid' });
  const solidVol = rawVol + stockVolume_m3(afterStock, { phase: 'solid' });
  const solidMass = rawMass + stockMass_kg(afterStock, { phase: 'solid' });
  const fluidVol = stockVolume_m3(afterStock, { phase: 'fluid' });
  if (solidVol > (spec.hopper_m3 ?? 0) + EPS) {
    return {
      stop: 'storage_full',
      detail: { recipe: step.recipe, why: 'hopper volume capacity exceeded by refining outputs', required_m3: solidVol, hopper_m3: spec.hopper_m3 ?? 0 },
    };
  }
  if (solidMass > (spec.hopper_kg ?? 0) + EPS) {
    return {
      stop: 'storage_full',
      detail: { recipe: step.recipe, why: 'hopper mass capacity exceeded by refining outputs', required_kg: solidMass, hopper_kg: spec.hopper_kg ?? 0 },
    };
  }
  if (fluidVol > (spec.tank_m3 ?? 0) + EPS) {
    return {
      stop: 'storage_full',
      detail: { recipe: step.recipe, why: 'tank volume capacity exceeded by refining outputs', required_m3: fluidVol, tank_m3: spec.tank_m3 ?? 0 },
    };
  }

  const inputEmbodied_mJ = {};
  for (const [k, perBatch] of Object.entries(recipe.inputs)) {
    if (!(perBatch > 0)) continue;
    const req_kg = perBatch * batches;
    const bucket = isRawOre(k) ? ore : stock;
    const have_kg = bucket[k] ?? 0;
    const have_mJ = stock_mJ[k] ?? 0;
    inputEmbodied_mJ[k] = req_kg >= have_kg - EPS ? have_mJ : Math.floor(have_mJ * (req_kg / have_kg));
  }

  let batch;
  try {
    batch = computeRefiningBatch(step.recipe, batches, inputEmbodied_mJ);
  } catch (err) {
    if (err instanceof RangeError) {
      return { stop: 'batch_too_large', detail: { recipe: step.recipe, reason: err.message } };
    }
    throw err;
  }
  if (!(batch.energy_mJ > 0)) {
    return { stop: 'batch_too_large', detail: { recipe: step.recipe, reason: 'batch energy rounds to zero millijoules; run a larger batch' } };
  }

  const job = {
    recipe: step.recipe,
    apparatus: recipe.apparatus,
    apparatus_W,
    batches,
    started: time,
    total_mJ: batch.energy_mJ,
    used_mJ: 0,
    inputs_kg: batch.inputs_kg,
    inputs_mJ: inputEmbodied_mJ,
    outputs_kg: batch.outputs_kg,
    output_embodied_mJ: batch.output_embodied_mJ,
    soil_converted,
  };
  if (soil_converted) {
    job._converted = {
      ore: Object.keys(ore).length ? ore : undefined,
      stock_mJ: Object.keys(stock_mJ).length ? stock_mJ : undefined,
    };
  }
  return job;
}

function sent(leg, time) {
  const { direct, discharged } = chargeReading(leg, time);
  return direct + discharged;
}

function progress(thing, draw) {
  const job = thing.refining;
  const used_mJ = job.used_mJ + draw;
  const from = job.used_mJ / job.total_mJ, to = used_mJ / job.total_mJ;
  const ore = { ...(thing.state.ore ?? {}) };
  const stock = { ...(thing.state.stock ?? {}) };
  const stock_mJ = { ...(thing.stock_mJ ?? {}) };
  for (const [k, totalKg] of Object.entries(job.inputs_kg ?? {})) {
    const deltaKg = totalKg * to - totalKg * from;
    const bucket = isRawOre(k) ? ore : stock;
    const nextKg = (bucket[k] ?? 0) - deltaKg;
    if (nextKg > EPS) bucket[k] = nextKg;
    else delete bucket[k];
    const delta_mJ = apportioned(job.inputs_mJ?.[k] ?? 0, job.used_mJ, used_mJ, job.total_mJ);
    const next_mJ = Math.max(0, (stock_mJ[k] ?? 0) - delta_mJ);
    if (next_mJ > 0) stock_mJ[k] = next_mJ;
    else delete stock_mJ[k];
  }
  for (const [k, totalKg] of Object.entries(job.outputs_kg ?? {})) {
    const deltaKg = totalKg * to - totalKg * from;
    const nextKg = (stock[k] ?? 0) + deltaKg;
    if (nextKg > EPS) stock[k] = nextKg;
    const delta_mJ = apportioned(job.output_embodied_mJ?.[k] ?? 0, job.used_mJ, used_mJ, job.total_mJ);
    const next_mJ = (stock_mJ[k] ?? 0) + delta_mJ;
    if (next_mJ > 0) stock_mJ[k] = next_mJ;
  }
  return {
    used_mJ,
    ore: Object.keys(ore).length ? ore : undefined,
    stock: Object.keys(stock).length ? stock : undefined,
    stock_mJ: Object.keys(stock_mJ).length ? stock_mJ : undefined,
  };
}

export function refineAt(thing, time) {
  if (!thing.refining) return null;
  const leg = thing.plan?.at(-1);
  return progress(thing, leg?.kind === 'refine' ? sent(leg, time) : 0);
}

export function refineMeter(site, thing, time, rows) {
  const leg = thing.plan?.at(-1);
  if (leg?.kind !== 'refine') return;
  for (const [a, b, { sol }] of power.solSpans(site, Math.max(leg.t0, thing.powerTime, site.meterStart), Math.min(leg.t1, time))) {
    rows.push({ site: site.id, owner_id: thing.owner.id, thing_id: thing.id, sol, kind: 'refine', mJ: sent(leg, b) - sent(leg, a), ms: b - a });
  }
}

export function* refineAction(site, thing, spec, step, time, segment) {
  let refining = thing.refining;
  if (!refining) {
    const started = startRefine(site, thing, spec, step, time);
    if (started.stop) return started;
    if (started._converted) {
      const nextState = { ...thing.state, soil: [0, 0] };
      if (started._converted.ore) nextState.ore = started._converted.ore;
      else delete nextState.ore;
      thing.state = nextState;
      thing.soil_mJ = 0;
      if (started._converted.stock_mJ) thing.stock_mJ = started._converted.stock_mJ;
      else delete thing.stock_mJ;
      delete started._converted;
    }
    thing.refining = refining = started;
  }
  if (refining.used_mJ === refining.total_mJ) {
    thing.refining = undefined;
    return { advance: true };
  }
  power.readPower(site);
  const rounds = power.buildRounds, supply = yield* sourceFor(site, thing, time, rounds.ROUND_MS);
  if (!supply) return { wait: 'charger_empty', detail: { why: 'no bank or generator of the owner at this site has energy to spare' } };
  const { source, storage_mJ } = supply, remaining = refining.total_mJ - refining.used_mJ;
  const apparatus_W = spec.apparatus?.[`${refining.apparatus}_W`] ?? refining.apparatus_W;
  const running = rounds.underWay(site, source, time, thing.id);
  const end = running.reduce((latest, leg) => Math.max(latest, leg.t1), 0);
  const queue = { wait: 'refine_queue', source: source.id, refine_mJ: remaining, refine_W: apparatus_W };
  const depositing = power.paidDepositUntil(site, source.id, time);
  if (depositing > time) return { ...queue, until: depositing };
  if (thing.wait?.source !== source.id || thing.wait.until > time) {
    return { ...queue, until: end || rounds.nextRound(time) };
  }
  const start = Math.floor((end ? Math.min(...running.map((leg) => leg.t0)) : time) / rounds.ROUND_MS) * rounds.ROUND_MS;
  const round = yield* rounds.shares(site, source, start, end);
  if (!round) return queue;
  if (!round.apportioned.has(thing.id)) return { ...queue, until: Math.max(round.end, rounds.nextRound(time)) };
  const grant = round.apportioned.get(thing.id) ?? 0;
  const roster = site.power.get(thing.owner.id);
  const bank = roster.banks.size > 0, storageW = bank ? grant : 0;
  const liveGrant = bank ? round.liveGrants.get(thing.id) ?? 0 : grant;
  const span = Math.min(round.end - time,
    [...roster.generators.values()].some(({ solar }) => solar) ? rounds.ROUND_MS : Infinity);
  if (span <= 0) return { ...queue, until: rounds.nextRound(time) };
  const live = yield* power.buildGeneration(site, source, time, time + span, liveGrant);
  const watts = Math.min(apparatus_W, live.watts + storageW);
  const wanted = Math.floor(Math.min(remaining, watts * span, live.watts * span + storage_mJ));
  if (!(wanted > 0)) return { ...queue, wait: 'charger_empty', detail: { source: source.id, stored_J: Math.floor(storage_mJ / 1000), live_W: Math.round(live.watts) } };
  let duration = Math.min(span, Math.ceil(Math.max(wanted / watts,
    live.watts ? (wanted - storage_mJ) / live.watts : 0)));
  const reserve = function* (ms) {
    const limit = Math.min(wanted, Math.floor(apparatus_W * ms));
    const direct = power.buildDraw(ms === span ? live : yield* power.buildGeneration(site, source, time, time + ms, liveGrant), ms, limit);
    const stored = Math.min(limit - direct.mJ, storage_mJ, Math.floor(storageW * ms));
    return { source: source.id, generation_Wh: direct.mJ / MJ_PER_WH, storage_Wh: stored / MJ_PER_WH,
      ...(direct.direct && { direct: direct.direct }) };
  };
  let draw = yield* reserve(duration);
  if (!draw.generation_Wh && !draw.storage_Wh && duration < span) draw = yield* reserve(duration = span);
  if (!draw.generation_Wh && !draw.storage_Wh) return { ...queue, wait: 'charger_empty', detail: { source: source.id, stored_J: Math.floor(storage_mJ / 1000), live_W: Math.round(live.watts) } };
  return { current: segment('refine', time, duration, thing.state, thing.state, { power: draw }), boundary: true };
}
