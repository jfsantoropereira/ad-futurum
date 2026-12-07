import { activeTimes, chargeFlow, chargeReading, checkpointAt, depositReading, idleFlow, millijoules } from '../shared/sim/state.js';
import { solSpans, sourceFlow } from './world-power.js';
import { marsTime } from '../shared/marstime.js';

const WORK = new Set(['drive', 'dig', 'dump', 'grade', 'sinter', 'transfer', 'actuate', 'heat']);

function collect(thing, rows) {
  return (sol, kind, mJ, ms) => {
    if (!mJ && !ms) return;
    rows.push({ site: thing.site, owner_id: thing.owner.id, thing_id: thing.id, sol, kind, mJ, ms });
  };
}

export function sourceMeter(site, source, time, rows) {
  return sourceFlow(site, source, time, rows && collect(source, rows));
}

export function machineMeter(site, thing, time, rows) {
  if (thing.kind !== 'machine' || thing.designHold) return;
  const since = site.meterStart;
  const add = collect(thing, rows), demand = thing.idle;
  let cursor = thing.powerTime;
  const sample = (t) => checkpointAt(thing, t);
  const battery = (t) => millijoules(sample(t).battery_Wh);

  function idle(end) {
    if (!demand) return;
    for (const [from, to] of activeTimes(cursor, end, site.pauses)) {
      const start = Math.max(since, from);
      if (start >= to) continue;
      const awake = idleFlow(sample(from).battery_Wh, demand, to - from).ms + from;
      for (const [a, b, { sol }] of solSpans(site, start, to)) {
        add(sol, 'idle', battery(a) - battery(b), Math.max(0, Math.round(awake) - a) - Math.max(0, Math.round(awake) - b));
      }
    }
  }

  for (const leg of thing.plan ?? []) {
    if (leg.t0 >= time) break;
    // A plan published after its due time can leave an idle gap.
    idle(leg.t0);
    const from = Math.max(leg.t0, since), to = Math.min(leg.t1, time);
    if (leg.power || leg.aux || WORK.has(leg.kind)) {
      for (const [a, b, { sol }] of solSpans(site, from, to)) {
        const delta = battery(b) - battery(a);
        if (leg.power?.discharge_Wh) {
          // What went to the bank, and the computer's draw meanwhile.
          const given = depositReading(leg, b).given - depositReading(leg, a).given;
          add(sol, 'discharge', given, b - a);
          add(sol, 'idle', -delta - given, b - a);
          continue;
        }
        let received = 0;
        if (leg.power) {
          const before = chargeReading(leg, a), after = chargeReading(leg, b);
          received = after.incoming - before.incoming;
          add(sol, 'charge_in', received, b - a);
          add(sol, 'charge_loss', after.loss - before.loss, b - a);
        }
        if (leg.aux) {
          const msAt = (t) => Math.round((leg.power?.efficiency ? chargeFlow(leg, t)
            : idleFlow(leg.start.battery_Wh, leg.aux, t - leg.t0)).ms);
          add(sol, 'idle', received - delta, msAt(b) - msAt(a));
        } else if (WORK.has(leg.kind)) add(sol, leg.kind, -delta, b - a);
      }
    }
    cursor = leg.t1;
  }
  idle(time);
}

export function chargeRecord(thing, time) {
  const leg = thing.plan?.at(-1);
  if (!leg?.power || leg.power.discharge_Wh || time <= leg.t0) return null;
  const t1 = Math.min(time, leg.t1);
  const { incoming, loss, direct, discharged } = chargeReading(leg, t1);
  return { site: thing.site, thing_id: thing.id, owner_id: thing.owner.id, source_id: leg.power.source,
    t0: leg.t0, t1, in_mJ: incoming, loss_mJ: loss, direct_mJ: direct, discharged_mJ: discharged,
    ...(leg.power.tag !== undefined && { tag: leg.power.tag }) };
}

export function energyDeliveryRecord(thing, time, rows) {
  const leg = thing.plan?.at(-1), tag = leg?.power?.tag;
  if (tag?.kind !== 'energy' || time <= leg.t0) return null;
  const t1 = Math.min(time, leg.t1);
  const { given, deposit } = depositReading(leg, t1);
  if (!deposit) return null;
  rows.push({ site: thing.site, sol: marsTime(t1).sol, owner_id: tag.buyer,
    thing_id: leg.power.source, kind: 'energy_delivery', mJ: deposit, ms: 0 });
  return { tag, site: thing.site, kind: 'energy', time: t1, giver_id: thing.id, giver_owner: thing.owner.id,
    bank: leg.power.source, bank_owner: tag.buyer, given_mJ: given, delivered_mJ: deposit };
}
