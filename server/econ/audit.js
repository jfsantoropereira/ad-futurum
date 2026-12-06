import { millis, money, quotePrice } from './money.js';
// The economy's audit: every identity of docs/ECONOMY.md, checked against what
// is stored and what the world says. It reads and never writes. Tests run it,
// the soak tool runs it, and it is run before every deploy.
//
//   const mark = markEconomy({ econ, world, time, levels });     // optional: the start of a span
//   ... the world runs ...
//   const violations = auditEconomy({ econ, world, time, levels, since: mark });
//
// `econ` is the store (store.js). `world` gives `bankEnergy(site, t)`,
// `energyNow(site, t)` and `batteryLevels(site, t)`; without it only what is
// stored is checked. `levels` is `(site, t) => Map(thing ID -> joules in its
// battery)`; without it the world's `batteryLevels` (every thing, in mJ) is
// used. The span identities need `since` too. What could not be checked for
// want of one of these is named in `violations.skipped`.
//
// The spans are measured against the meter's running totals over every sol
// (SQL sums), never the rows of one sol, so a books check that replays only
// the sol it closes (`journal`, `fromSol`, `untilSol`) still checks every
// battery and bank from its mark. A thing made since the mark starts from
// what it came with (`born_mJ`). `violations.report` gives the span's energy
// by subsystem, its residual and the tolerances it was held to; the books
// keep it with their verdict.
//
// Stored energy is whole millijoules. The charge ratio rounds once per leg,
// before the legs are added to the meter and grouped into recharges.
import * as constants from '../../shared/constants.js';
import { depositReading } from '../../shared/sim/state.js';
import { marsTime } from '../../shared/marstime.js';
import { SITES } from '../input.js';
import { METER_KINDS, USE_KINDS } from './store.js';
import { makeMarket } from './market.js';
import { makeWallet } from './wallet.js';
import { linkInvoice, deliveryHold, energyHold, energyTerms, invoice, remainingEnergy, remainingGiven } from './delivery.js';

export const AUDIT_TOLERANCE = { row_mJ: 1 };
const MAX_VIOLATIONS = 200;
const KEPT_TENTHS = Math.round((constants.ECON?.transfer_efficiency ?? 0.9) * 10);
const GENERATION = new Set(['stored', 'store_loss', 'curtailed', 'direct']);
// A discharge can reach an owned bank or a bank buying the delivered energy.
const GIVEN = ['discharge', 'deposit', 'deposit_loss'];
const USES = new Set(USE_KINDS.filter((kind) => kind !== 'build' && kind !== 'refine')), KNOWN = new Set(METER_KINDS);
const key = (...parts) => parts.join('|');
const MARKET_ENTRIES = new Set(['trade', 'loan', 'repay', 'default', 'rent', 'rent_bank', 'socket', 'delivery']);
const ratioOff = ({ in: incoming, loss }) => incoming * (10 - KEPT_TENTHS) - loss * KEPT_TENTHS;

/** The meter's totals, with the world's unsettled rows added, grouped as each identity needs them. */
function gather({ econ, world, time, sites, fromSol, untilSol, row_mJ = AUDIT_TOLERANCE.row_mJ, scan = (rows) => rows }) {
  const groups = { generation: new Map(), charge: new Map(), ratio: new Map(),
    given: new Map(), kept: new Map(), openDischarges: new Map(), energyDeliveries: new Map(), gridSent: new Map(), gridLoss: new Map(), surplus: new Map() };
  const bad = [];
  const at = (map, id, fields) => {
    let group = map.get(id);
    if (!group) map.set(id, group = { ...fields, mJ: 0, rows: 0 });
    return group;
  };
  const add = (group, mJ) => {
    group.mJ += mJ;
    group.rows++;
  };
  function take({ site, owner_id, thing_id, sol, kind, mJ }, open = false) {
    if (kind === 'generated' || kind === 'grid_surplus') add(at(groups.generation, key(site, owner_id, sol), { site, owner_id, sol }), mJ);
    else if (GENERATION.has(kind)) add(at(groups.generation, key(site, owner_id, sol), { site, owner_id, sol }), -mJ);
    if (kind === 'charge_in' || kind === 'charge_loss') {
      add(at(groups.charge, key(site, sol), { site, sol }), mJ);
      const ratio = at(groups.ratio, key(site, thing_id, sol), { site, thing_id, sol, in: 0, loss: 0, open: 0 });
      ratio[kind === 'charge_in' ? 'in' : 'loss'] += mJ;
      if (open && kind === 'charge_in') ratio.open++;
    } else if (kind === 'build' || kind === 'refine' || kind === 'grid_in' || kind === 'grid_loss') add(at(groups.charge, key(site, sol), { site, sol }), mJ);
    else if (kind === 'direct' || kind === 'discharged') add(at(groups.charge, key(site, sol), { site, sol }), -mJ);
    // Discharges and deposits may now name different owners.
    if (GIVEN.includes(kind)) {
      const id = key(site, sol);
      add(at(groups.given, id, { site, sol }), kind === 'discharge' ? mJ : -mJ);
      if (open && kind === 'discharge') groups.openDischarges.set(id, (groups.openDischarges.get(id) ?? 0) + 1);
    }
    if (kind === 'energy_delivery') add(at(groups.energyDeliveries, key(site, owner_id, thing_id, sol), { site, owner_id, thing_id, sol }), mJ);
    if (kind === 'curtailed' || kind === 'grid_surplus') {
      const total = at(groups.surplus, key(site, owner_id, thing_id, sol), { site, owner_id, thing_id, sol, curtailed: 0, sold: 0 });
      total[kind === 'curtailed' ? 'curtailed' : 'sold'] += mJ;
    }
    if (kind === 'grid_sent' || kind === 'grid_loss') add(at(kind === 'grid_sent' ? groups.gridSent : groups.gridLoss,
      key(site, owner_id, thing_id, sol), { site, owner_id, thing_id, sol }), mJ);
    if (kind === 'deposit' || kind === 'deposit_loss') {
      const kept = at(groups.kept, key(site, owner_id, thing_id, sol), { site, owner_id, thing_id, sol, in: 0, loss: 0 });
      kept[kind === 'deposit' ? 'in' : 'loss'] += mJ;
    }
  }
  for (const row of scan(econ.meterRows(sites.length === 1 ? sites[0] : undefined, fromSol, untilSol))) {
    if (!KNOWN.has(row.kind)) bad.push({ check: 'meter_kind', ...row });
    else if (row.ms < 0 || row.mJ < -row_mJ) bad.push({ check: 'meter_negative', ...row });
    take(row);
  }
  if (typeof world?.energyNow === 'function') for (const site of sites) for (const row of scan(world.energyNow(site, time) ?? [])) if (fromSol === undefined || row.sol >= fromSol && row.sol < untilSol) take(row, true);
  return { groups, bad };
}

function readings({ world, time, sites, levels }) {
  const battery = new Map(), banks = new Map();
  // Every thing the world has, when it is the world that says: a thing missing from a mark is new.
  const allThings = !levels && typeof world?.batteryLevels === 'function';
  for (const site of sites) {
    if (levels) for (const [id, J] of levels(site, time)) battery.set(key(site, id), Math.round(J * 1000));
    else if (allThings) for (const [id, mJ] of world.batteryLevels(site, time)) battery.set(key(site, id), mJ);
    if (typeof world?.bankEnergy === 'function') for (const [owner, J] of world.bankEnergy(site, time)) banks.set(key(site, owner), J);
  }
  return { battery, banks, allThings, hasLevels: Boolean(levels) || allThings };
}

// What a battery holds: in by charging, storing, a deposit or the grid; out by work, idling or discharging.
// A battery carried to another site leaves this site's books and enters that one's.
const thingFlow = (kind, mJ) => kind === 'charge_in' || kind === 'stored' || kind === 'deposit' || kind === 'grid_in' || kind === 'relocate_in' ? mJ
  : USES.has(kind) || kind === 'discharged' || kind === 'discharge' || kind === 'relocate_out' ? -mJ : null;
const bankFlow = (kind, mJ) => kind === 'stored' || kind === 'deposit' || kind === 'grid_in' ? mJ : kind === 'discharged' ? -mJ : null;

/**
 * The meter's running totals across every sol at `time`: the settled rows by SQL sum, the
 * world's unsettled rows added. By thing and by owner's banks for the spans, by site and kind
 * for the report, and the settled charging by thing for the recharge log.
 */
function runningTotals({ econ, world, time, sites }) {
  // Relocations are counted by move, not by energy: a flat battery still leaves and arrives. Each
  // move's row carries 1 ms and a sol's moves merge into one row, so the count is its ms (rows for
  // older rows written before that).
  const thing = new Map(), bank = new Map(), kinds = new Map(), charged = new Map(), relocatedIn = new Map(), relocatedOut = new Map();
  const at = (map, id, fields) => {
    let group = map.get(id);
    if (!group) map.set(id, group = { ...fields, mJ: 0, rows: 0 });
    return group;
  };
  const take = (site, { thing_id, owner_id, kind, mJ, ms, rows }, settled) => {
    const total = at(kinds, key(site, kind), {});
    total.mJ += mJ;
    total.rows += rows;
    const flow = thingFlow(kind, mJ);
    if (flow !== null) {
      const group = at(thing, key(site, thing_id), {});
      group.mJ += flow;
      group.rows += rows;
    }
    const banked = bankFlow(kind, mJ);
    if (banked !== null) {
      const group = at(bank, key(site, owner_id), {});
      group.mJ += banked;
      group.rows += rows;
    }
    if (settled && (kind === 'charge_in' || kind === 'charge_loss')) {
      const group = at(charged, key(site, thing_id), { in: 0, loss: 0 });
      group[kind === 'charge_in' ? 'in' : 'loss'] += mJ;
      group.rows += rows;
    }
    const moves = Math.max(ms ?? 0, rows ?? 0);
    if (kind === 'relocate_in') add(relocatedIn, key(site, thing_id), moves);
    if (kind === 'relocate_out') add(relocatedOut, key(site, thing_id), moves);
  };
  for (const site of sites) {
    for (const row of econ.journal(site).meterTotals()) take(site, row, true);
    if (typeof world?.energyNow === 'function') for (const row of world.energyNow(site, time) ?? []) take(site, { ...row, rows: 1 }, false);
  }
  return { thing, bank, kinds, charged, relocatedIn, relocatedOut };
}

/** Where a span begins: battery levels, bank energy, the meter's running totals and embodied energy at `time`. */
export function markEconomy({ econ, world, time = world?.time?.(), sites = SITES, levels }) {
  const { thing, bank, kinds, relocatedIn, relocatedOut } = runningTotals({ econ, world, time, sites });
  const { battery, banks, allThings } = readings({ world, time, sites, levels });
  const embodied = new Map(sites.map((site) => [site,
    econ.journal(site).things().reduce((sum, row) => sum + (row.embodied_mJ ?? 0), 0)]));
  return { time, ledger: new Map(sites.map((site) => [site, econ.ledgerHead(site)])),
    thing, bank, kinds, battery, banks, embodied, allThings, relocatedIn, relocatedOut };
}

/** A mark as text for the books' table, and back. */
export const markToJson = (mark) => JSON.stringify(mark, (_, value) => value instanceof Map ? { __map: [...value] } : value);
export const markFromJson = (text) => JSON.parse(text, (_, value) => value?.__map ? new Map(value.__map) : value);

const add = (map, id, value) => map.set(id, (map.get(id) ?? 0) + value);
const addTitle = (map, id, mJ) => map.set(id, (map.get(id) ?? 0n) + BigInt(mJ));

export function replayEntries({ econ, rows, replay, gifts, deliveryLedger, since, time, report, archiveHead, archiveTotals }) {
  const founder = econ.founder(), commons = econ.publicOwner();
  for (const { seq, time: when, site, kind, from_id, to_id, J, mJ, ref, bank_mJ, bank_from, bank_to } of rows) {
    const participants = [from_id, to_id];
    const valid = kind === 'pay' ? Number.isSafeInteger(mJ) && mJ > 0 && mJ % 1000 === 0
      : kind === 'give' ? J === 0 && ref && Number.isSafeInteger(bank_mJ) && bank_mJ >= 0
        : kind === 'bank_recovery' ? mJ === 0 && ref && Number.isSafeInteger(bank_mJ) && bank_mJ > 0
          : MARKET_ENTRIES.has(kind) && Number.isSafeInteger(mJ) && mJ >= 0 && ref;
    if (!valid || from_id === to_id || participants.includes(founder) || participants.includes(commons)) {
      report({ check: 'ledger_entry', seq, site, from_id, to_id, J });
    }
    const from = key(site, from_id), to = key(site, to_id);
    addTitle(replay, from, -mJ);
    addTitle(replay, to, mJ);
    if (kind === 'delivery') {
      if (seq <= (archiveHead?.get(site) ?? 0)) {
        const total = archiveTotals.get(site) ?? { count: 0, paid: 0 };
        total.count++;
        total.paid += mJ;
        archiveTotals.set(site, total);
      } else deliveryLedger.set(seq, { site, time: when, from_id, to_id, J, ref });
    }
    if (bank_mJ && since && seq > (since.ledger?.get(site) ?? 0) && when <= time) {
      add(gifts, key(site, bank_from ?? from_id), -bank_mJ);
      add(gifts, key(site, bank_to ?? to_id), bank_mJ);
    }
  }
}

export function replayReceipts({ rows, deliveryLedger, delivered, wires = new Map(), report }) {
  const energyBilled = new Map(), gridBilled = new Map(), gridLoss = new Map();
  function replayEnergy(receipt, previous) {
    const { bank, bank_owner: buyer, ordered_J, price_mJ_per_J, credit_mJ_per_J, given_mJ, delivered_mJ, price_J } = receipt;
    const order = { bank, buyer, ordered_J, price_mJ_per_J, credit_mJ_per_J };
    if (previous && Object.entries(order).some(([field, value]) => previous[field] !== value)) return false;
    let initial;
    try { initial = energyTerms({ bank, J: ordered_J, price_mJ_per_J, expires: 1 }, 0, credit_mJ_per_J !== undefined); }
    catch { return false; }
    const next = {
      given_mJ: (previous?.given_mJ ?? 0) + given_mJ,
      delivered_mJ: (previous?.delivered_mJ ?? 0) + delivered_mJ,
      paid_mJ: (previous?.paid_mJ ?? 0) + millis(price_J),
    };
    const fields = ['given_mJ', 'delivered_mJ', 'paid_mJ'];
    const withinInvoice = (totals, slop) => {
      if (!fields.every((field) => Number.isSafeInteger(totals[field]) && totals[field] >= 0)) return false;
      const gross = millis(quotePrice(totals.given_mJ, price_mJ_per_J));
      return totals.delivered_mJ <= millis(ordered_J) && totals.paid_mJ <= gross + slop &&
        (credit_mJ_per_J === undefined || totals.paid_mJ <= millis(initial.J) + totals.delivered_mJ + slop);
    };
    const step = receipt.order_progress;
    if (step && (!withinInvoice(step, 0) ||
      step.given_mJ < given_mJ || step.delivered_mJ < delivered_mJ || step.paid_mJ < millis(price_J))) return false;
    // A grouped receipt can contain installments from either side of another
    // seller's payment. Use the latest physical invoice as the upper bound
    // until every installment through it has been replayed.
    const saved = previous?.checkpoint;
    const checkpoint = step && (!saved || step.given_mJ > saved.given_mJ) ? step : saved;
    if (checkpoint) {
      if (fields.some((field) => next[field] > checkpoint[field] ||
        next.given_mJ === checkpoint.given_mJ && next[field] !== checkpoint[field])) return false;
    } else if (!withinInvoice(next, 1)) return false;
    delivered.set(receipt.order_id, { ...order, ...next, ...(checkpoint && { checkpoint }) });
    return true;
  }
  for (const { seq, site, dust_m3, regolith_m3, cost_mJ, delivery } of rows) {
    const paid = deliveryLedger.get(seq);
    deliveryLedger.delete(seq);
    let receipt;
    try { receipt = JSON.parse(delivery); }
    catch { /* Report unreadable data with its sequence below. */ }
    if (!receipt || typeof receipt !== 'object') {
      report({ check: 'delivery_payment', site, seq });
      continue;
    }
    const id = receipt.order_id, previous = delivered.get(id, site);
    if (receipt.kind === 'grid') {
      const { bank, bank_owner, giver_owner, price_J, price_mJ_per_J, given_mJ, delivered_mJ, time, sol,
        priced_from_mJ, into_kind, order_kind, par } = receipt;
      const buy = order_kind === 'energy';
      const valid = [given_mJ, delivered_mJ, price_mJ_per_J, priced_from_mJ].every((v) => Number.isSafeInteger(v) && v >= 0);
      const credit = receipt.credit_mJ_per_J;
      const wireId = receipt.link_id ?? id;
      const previousWire = !buy && wires.get(wireId, site);
      let validWire = true;
      if (!buy && valid) {
        const sent = (previousWire?.given_mJ ?? priced_from_mJ) + given_mJ;
        const received = (previousWire?.delivered_mJ ?? 0) + delivered_mJ;
        const payment = (previousWire?.paid_mJ ?? 0) + millis(price_J);
        const gross = millis(quotePrice(sent, price_mJ_per_J));
        validWire = (previousWire?.given_mJ ?? priced_from_mJ) === priced_from_mJ &&
          (credit === undefined ? payment === gross - (previousWire?.base_mJ ?? millis(quotePrice(priced_from_mJ, price_mJ_per_J)))
            : payment <= gross && payment <= received + millis(receipt.hold_J));
        wires.set(wireId, { given_mJ: sent, delivered_mJ: received, paid_mJ: payment,
          base_mJ: previousWire?.base_mJ ?? millis(quotePrice(priced_from_mJ, price_mJ_per_J)) });
      }
      const legs = receipt.legs ?? 1, efficiency = into_kind === 'bank' ? constants.ECON.transfer_efficiency : 1;
      const converted = given_mJ * efficiency;
      const received = receipt.rounding === 'floor'
        ? delivered_mJ <= Math.floor(converted) && Math.floor(converted) - delivered_mJ < legs
        : legs === 1 ? delivered_mJ === Math.round(converted) : Math.abs(delivered_mJ - converted) <= 0.5 * legs + 1e-4;
      if (!valid || !given_mJ || !delivered_mJ || dust_m3 !== 0 || regolith_m3 !== 0 || cost_mJ !== given_mJ ||
        !money(price_J) || price_J < 0 || !Number.isSafeInteger(legs) || legs < 1 || !received ||
        !['bank', 'fabricator'].includes(into_kind) || !validWire ||
        credit !== undefined && (into_kind !== 'bank' || credit > 1000 * constants.ECON.transfer_efficiency) ||
        par && price_mJ_per_J !== 1000 || sol !== marsTime(time - 1).sol ||
        !paid || paid.site !== site || receipt.site !== site || paid.time !== time ||
        paid.from_id !== bank_owner || paid.to_id !== giver_owner || paid.ref !== String(id) || paid.J !== price_J) {
        report({ check: 'grid_payment', site, seq, order_id: id });
      }
      if (buy) {
        if (!valid || !money(price_J) || price_J < 0 || !replayEnergy(receipt, previous)) {
          report({ check: 'grid_quantity', site, seq, order_id: id });
        }
      }
      add(gridBilled, key(site, bank_owner, bank, sol), given_mJ);
      add(gridLoss, key(site, bank_owner, bank, sol), given_mJ - delivered_mJ);
      continue;
    }
    if (receipt.kind === 'energy') {
      const { bank, bank_owner, giver_owner, price_J, given_mJ, delivered_mJ, time, credit_mJ_per_J } = receipt;
      if (!money(price_J) || price_J < 0 || dust_m3 !== 0 || regolith_m3 !== 0 ||
        !Number.isSafeInteger(given_mJ) || given_mJ <= 0 || cost_mJ !== given_mJ || delivered_mJ !== Math.round(given_mJ * 0.9) ||
        !replayEnergy(receipt, previous) ||
        credit_mJ_per_J > 900 || !paid || paid.site !== site || receipt.site !== site || paid.time !== time ||
        paid.from_id !== bank_owner || paid.to_id !== giver_owner || paid.ref !== String(id) || paid.J !== price_J) {
        report({ check: 'energy_delivery_payment', site, seq, order_id: id });
      }
      add(energyBilled, key(site, bank_owner, bank, marsTime(time).sol), delivered_mJ);
      continue;
    }
    const terms = { m3: receipt.ordered_m3, soil: receipt.wanted, price_J_per_m3: receipt.price_J_per_m3,
      delivered: previous?.delivered ?? '0' };
    const J = receipt.price_J;
    const validTerms = Number.isSafeInteger(terms.price_J_per_m3) && terms.price_J_per_m3 >= 0 &&
      Number.isFinite(terms.m3) && terms.m3 > 0;
    const next = validTerms && invoice(terms, [dust_m3, regolith_m3]);
    if (!next || previous?.filled || next.J !== J || next.m3 !== receipt.m3 ||
      receipt.soil?.[0] !== dust_m3 || receipt.soil?.[1] !== regolith_m3 ||
      !Number.isSafeInteger(cost_mJ) || cost_mJ < 0 || receipt.cost_mJ !== cost_mJ ||
      receipt.cost_J_per_m3 !== cost_mJ / 1000 / receipt.m3 ||
      (previous && (previous.bin !== receipt.bin_id || previous.buyer !== receipt.bin_owner ||
        previous.m3 !== terms.m3 || previous.rate !== terms.price_J_per_m3 || previous.soil !== terms.soil)) ||
      !paid || paid.site !== site || receipt.site !== site || paid.time !== receipt.time ||
      paid.from_id !== receipt.bin_owner || paid.to_id !== receipt.giver_owner || paid.ref !== String(id) || paid.J !== J) {
      report({ check: 'delivery_payment', site, seq, order_id: id });
    }
    if (next) delivered.set(id, { ...next, bin: receipt.bin_id, buyer: receipt.bin_owner, m3: terms.m3,
      rate: terms.price_J_per_m3, soil: terms.soil });
  }
  for (const [seq, { site }] of deliveryLedger) report({ check: 'delivery_payment', site, seq });
  return { energyBilled, gridBilled, gridLoss };
}

export function auditEconomy({ econ, world, time = world?.time?.(), sites = SITES, levels, since, tolerance, journal, fromSol, untilSol, sweep = () => {} }) {
  function* scan(rows) {
    for (const row of rows) {
      sweep();
      yield row;
    }
  }
  const { row_mJ } = { ...AUDIT_TOLERANCE, ...tolerance };
  const allowed = ({ rows }) => row_mJ * rows;
  const violations = [], skipped = [];
  let dropped = 0;
  const report = (violation) => { if (violation.site && !sites.includes(violation.site)) return; if (violations.length < MAX_VIOLATIONS) violations.push(violation); else dropped++; };
  const { groups, bad } = gather({ econ, world, time, sites, row_mJ, scan, fromSol, untilSol });
  bad.forEach(report);
  const lost = econ.meterStats();
  if (lost.failed) report({ check: 'meter_write_failed', ...lost });
  for (const site of sites) for (const held of world?.booksErrors?.(site) ?? []) report({ check: 'books_error', ...held });
  for (const site of sites) for (const row of econ.market.stoppedGridLinks(site)) report({ check: 'grid_link_stopped', site, ...row });
  const deferred = world?.deadlineFailures?.() ?? [];
  for (const failure of deferred) report({ check: 'deadline_deferred', ...failure });

  const legs = new Map(), charged = new Map();
  const siteFilter = sites.length === 1 ? sites[0] : undefined;
  for (const { site, thing_id, sol, count } of scan(econ.chargeLegs(siteFilter, fromSol, untilSol))) legs.set(key(site, thing_id, sol), count);
  // The recharge log, archived and open, is checked in every audit, the books' sol checks included.
  for (const { site, thing_id, in_mJ, loss_mJ } of scan(econ.archivedRecharges(siteFilter))) {
    if (!sites.includes(site)) continue;
    charged.set(key(site, thing_id), { in: in_mJ, loss: loss_mJ });
  }
  for (const { seq, site, thing_id, in_mJ, loss_mJ, direct_mJ, discharged_mJ } of scan(econ.allCharges(siteFilter))) {
    if (!sites.includes(site)) continue;
    const off = in_mJ + loss_mJ - direct_mJ - discharged_mJ;
    if (Math.abs(off) > allowed({ rows: 4 })) report({ check: 'recharge', seq, site, thing_id, off_mJ: off });
    const id = key(site, thing_id), total = charged.get(id) ?? { in: 0, loss: 0 };
    charged.set(id, { in: total.in + in_mJ, loss: total.loss + loss_mJ });
  }

  // Per owner, site and sol: generated = stored + store_loss + curtailed + direct.
  for (const group of groups.generation.values()) {
    if (Math.abs(group.mJ) > allowed(group)) report({ check: 'generation', site: group.site, owner_id: group.owner_id, sol: group.sol, off_mJ: group.mJ, allowed_mJ: allowed(group) });
  }
  // The inputs to batteries and fabricators meet their sources by site and sol.
  for (const group of groups.charge.values()) {
    if (Math.abs(group.mJ) > allowed(group)) report({ check: 'charge', site: group.site, sol: group.sol, off_mJ: group.mJ, allowed_mJ: allowed(group) });
  }
  // ... and charge_in = 0.9 x (charge_in + charge_loss), for every thing and sol.
  for (const [id, group] of groups.ratio) {
    const off = ratioOff(group) / 10, most = row_mJ * Math.max(1, (legs.get(id) ?? 0) + group.open);
    if (Math.abs(off) > most) report({ check: 'charge_efficiency', site: group.site, thing_id: group.thing_id, sol: group.sol, charge_in_mJ: group.in, charge_loss_mJ: group.loss, off_mJ: off, allowed_mJ: most });
  }
  // Per site and sol: discharge = deposit + deposit_loss, and deposit = 0.9 x that, for every bank.
  for (const group of groups.given.values()) {
    if (Math.abs(group.mJ) > allowed(group)) report({ check: 'deposit', site: group.site, sol: group.sol, off_mJ: group.mJ, allowed_mJ: allowed(group) });
  }
  const discharges = new Map(groups.openDischarges);
  for (const { site, sol, count } of scan(econ.dischargeLegs(siteFilter, fromSol, untilSol))) {
    const id = key(site, sol);
    discharges.set(id, (discharges.get(id) ?? 0) + count);
  }
  for (const group of groups.kept.values()) {
    // A bank can receive several legs in one source settlement.
    const off = ratioOff(group) / 10, most = row_mJ * Math.max(1, discharges.get(key(group.site, group.sol)) ?? 0);
    if (Math.abs(off) > most) report({ check: 'deposit_efficiency', site: group.site, thing_id: group.thing_id, sol: group.sol, deposit_mJ: group.in, deposit_loss_mJ: group.loss, off_mJ: off, allowed_mJ: most });
  }

  // Replay the ledger without folding bank gifts into title.
  const founder = econ.founder(), commons = econ.publicOwner();
  const titles = new Map(), sums = new Map();
  for (const { site = siteFilter, owner_id, J, mJ } of scan(siteFilter ? econ.titles(siteFilter) : econ.allTitles())) {
    titles.set(key(site, owner_id), mJ);
    add(sums, site, mJ);
    if (owner_id === founder) report({ check: 'founder_title', site, J });
    if (owner_id === commons) report({ check: 'public_title', site, J });
  }
  for (const [site, J] of sums) if (J !== 0) report({ check: 'titles_sum', site, off_mJ: J });
  const localReplay = new Map(), deliveryLedger = new Map();
  const archive = econ.archivedDeliveries, archiveTotals = new Map();
  // (Bank energy moved by ledger entries is read for the spans below, from the mark's ledger head.)
  if (!journal) replayEntries({ econ, rows: scan(econ.ledger(siteFilter)), replay: localReplay, deliveryLedger, report,
    archiveHead: new Map(sites.map((site) => [site, archive.head(site)])), archiveTotals });
  const replay = journal ? new Map(journal.titles().map(({ owner_id, mJ }) => [key(siteFilter, owner_id), BigInt(mJ)])) : localReplay;
  const pendingGrid = sites.flatMap((site) => econ.pendingGrid(site));
  for (const receipt of pendingGrid) {
    addTitle(replay, key(receipt.site, receipt.bank_owner), -millis(receipt.price_J));
    addTitle(replay, key(receipt.site, receipt.giver_owner), millis(receipt.price_J));
  }
  for (const id of new Set([...titles.keys(), ...replay.keys()])) {
    const [site, owner_id] = id.split('|'), J = titles.get(id) ?? 0, entered = replay.get(id) ?? 0n;
    if (BigInt(J) !== entered) report({ check: 'title_ledger', site, owner_id, title_mJ: J,
      ledger_mJ: Number.isSafeInteger(Number(entered)) ? Number(entered) : String(entered) });
  }

  // Pending grid groups have already moved energy and title. Verify them
  // like receipts, without publishing their sequence or advancing the journal.
  const orderState = new Map(), wireState = new Map();
  const archivedState = (kind, id, site) => archive.state(site ?? siteFilter, kind).get(id);
  const overlay = (base, kind, updates) => ({
    get: (id, site) => updates.get(id) ?? (base ? base.get(id) : archivedState(kind, id, site)),
    set: (id, state) => updates.set(id, state),
  });
  const delivered = overlay(journal?.orders, 'order', orderState);
  const wires = overlay(journal?.wires, 'wire', wireState);
  const { energyBilled, gridBilled, gridLoss } = journal
    ? journal.metered(fromSol, untilSol)
    : replayReceipts({ rows: scan(econ.market.allDeliveries(siteFilter)), deliveryLedger, delivered, wires, report });
  if (!journal) for (const site of sites) {
    let count = 0, paid = 0;
    for (const row of scan(archive.summaries(site))) {
      count += row.count;
      paid += row.paid;
      if (row.kind === 'grid') {
        add(gridBilled, key(site, row.owner, row.asset, row.sol), row.given);
        add(gridLoss, key(site, row.owner, row.asset, row.sol), row.given - row.kept);
      }
      if (row.kind === 'energy') add(energyBilled, key(site, row.owner, row.asset, row.sol), row.kept);
    }
    const ledger = archiveTotals.get(site);
    if (count !== (ledger?.count ?? 0) || paid !== (ledger?.paid ?? 0)) report({ check: 'delivery_archive', site, count, paid });
  }
  const pendingRows = pendingGrid.map(({ id, ...receipt }) => {
    const seq = -id, { site, time, bank_owner, giver_owner, order_id, price_J, given_mJ } = receipt;
    deliveryLedger.set(seq, { site, time, from_id: bank_owner, to_id: giver_owner, J: price_J, ref: String(order_id) });
    return { seq, site, dust_m3: 0, regolith_m3: 0, cost_mJ: given_mJ, delivery: JSON.stringify(receipt) };
  });
  const current = replayReceipts({ rows: pendingRows, deliveryLedger, delivered, wires, report });
  for (const [target, pending] of [[gridBilled, current.gridBilled], [gridLoss, current.gridLoss]]) for (const [id, mJ] of pending) {
    const sol = Number(id.slice(id.lastIndexOf('|') + 1));
    if (fromSol === undefined || sol >= fromSol && sol < untilSol) add(target, id, mJ);
  }
  const receiptChecks = [['energy_delivery_meter', groups.energyDeliveries, energyBilled],
    ['grid_meter', groups.gridSent, gridBilled], ['grid_loss_meter', groups.gridLoss, gridLoss]];
  for (const [check, measured, billed] of receiptChecks) {
    for (const id of new Set([...measured.keys(), ...billed.keys()])) {
      const off = (measured.get(id)?.mJ ?? 0) - (billed.get(id) ?? 0);
      if (off !== 0) {
        const [site, owner_id, thing_id, sol] = id.split('|');
        report({ check, site, owner_id, thing_id, sol: Number(sol), off_mJ: off });
      }
    }
  }

  for (const { site, owner_id, thing_id, sol, curtailed, sold } of groups.surplus.values()) {
    if (sold > 0 && sold > curtailed) report({ check: 'grid_surplus', site, owner_id, thing_id, sol, sold_mJ: sold, curtailed_mJ: curtailed });
  }

  const wallet = makeWallet(econ, () => world);
  const auditTime = time ?? Date.now(), promises = econ.market.promises(auditTime);
  const promiseById = new Map(promises.map((promise) => [promise.id, promise]));
  // An expired order can still back its hold while closing it is deferred.
  for (const { id, due } of deferred) {
    if (!Number.isInteger(id) || promiseById.has(id)) continue;
    const order = econ.market.get(id);
    if (order?.expires === due) promiseById.set(id, order);
  }
  const holds = new Map(), assets = new Map();
  const reservedEnergy = new Map(), reservedGiven = new Map();
  for (const site of sites) for (const leg of world?.powerLegs?.(site, auditTime) ?? []) {
    const { power, thing_id, t0, t1, cutoff = t1 } = leg, tag = power.tag;
    if (tag?.kind !== 'energy') continue;
    const order = econ.market.get(tag.id);
    const { given, deposit } = depositReading(leg, cutoff);
    if (order?.kind !== 'energy' || order.site !== site || order.asset_id !== power.source ||
      order.owner_id !== tag.buyer || order.terms.price_mJ_per_J !== tag.price || t0 < order.time || cutoff > order.expires) {
      report({ check: 'energy_delivery_leg', site, thing_id, bank: power.source, order_id: tag.id });
    } else {
      add(reservedEnergy, order.id, deposit);
      add(reservedGiven, order.id, given);
    }
  }
  for (const [id, mJ] of reservedEnergy) {
    const order = econ.market.get(id);
    if (mJ > remainingEnergy(order.terms) || reservedGiven.get(id) > remainingGiven(order.terms)) report({ check: 'energy_delivery_reserved', site: order.site, order_id: id, mJ });
  }

  const quote = (promise) => {
    if (promise.kind === 'buy') return promise.terms.price_J;
    if (promise.kind === 'delivery') return deliveryHold(promise.terms);
    if (promise.kind === 'energy') return energyHold(promise.terms);
    if (promise.kind === 'grid_link' && promise.terms.order_kind === 'energy_sell') {
      const { terms } = promise;
      return energyHold(linkInvoice(terms.price_mJ_per_J, terms.link));
    }
    if (promise.kind === 'rent' && promise.taker_id) return promise.terms.price_J_per_sol * promise.terms.sols +
      promise.terms.deposit_J;
    return 0;
  };
  for (const hold of scan(econ.market.holds())) {
    const promise = promiseById.get(hold.ref);
    const holdOwner = ['rent', 'grid_link'].includes(promise?.kind) ? promise.taker_id : promise?.owner_id;
    if (!promise || promise.site !== hold.site || holdOwner !== hold.owner_id ||
      millis(quote(promise)) !== hold.mJ) report({ check: 'invalid_hold', ...hold });
    add(holds, key(hold.site, hold.owner_id), hold.mJ);
    promiseById.delete(hold.ref);
  }
  for (const promise of promiseById.values()) {
    if (quote(promise)) report({ check: 'missing_hold', ref: promise.id, site: promise.site });
  }
  function claim(site, kind, id, ref) {
    if (!kind) return;
    const name = key(site, kind, id);
    if (assets.has(name)) report({ check: 'double_promise', site, kind, id, promises: [assets.get(name), ref] });
    else assets.set(name, ref);
  }
  for (const { id, site, kind, asset_id } of econ.market.giftPromises(auditTime)) claim(site, kind, asset_id, 'gift ' + id);
  for (const row of scan(promises)) {
    if (['sell', 'rent', 'loan'].includes(row.kind)) claim(row.site, row.asset_kind, row.asset_id, row.id);
    if (row.kind === 'delivery' && row.terms.delivered !== (delivered.get(row.id, row.site)?.delivered ?? '0')) {
      report({ check: 'delivery_volume', site: row.site, order_id: row.id });
    }
    if (row.kind === 'energy' && (row.terms.delivered_mJ !== (delivered.get(row.id, row.site)?.delivered_mJ ?? 0) ||
      (row.terms.given_mJ ?? 0) !== (delivered.get(row.id, row.site)?.given_mJ ?? 0) ||
      (row.terms.paid_mJ ?? 0) !== (delivered.get(row.id, row.site)?.paid_mJ ?? 0))) {
      report({ check: 'energy_delivery_volume', site: row.site, order_id: row.id });
    }
    if (row.asset_kind === 'plot' && world?.marketThing) {
      const market = makeMarket({ econ, stage: world });
      for (const id of market.plotMembers(row, auditTime)) claim(row.site, 'thing', id, row.id);
    }
  }

  // Over the span since the mark: the meter's flows plus any bank received or given, against
  // the meter's running totals over every sol (so a sol check sees the whole span), and for a
  // thing made since the mark, from the energy it came with.
  const now = readings({ world, time, sites, levels });
  const cur = runningTotals({ econ, world, time, sites });
  const siteRows = new Map(sites.map((site) => [site, econ.journal(site).things()]));
  const born = new Map(), bornOwner = new Map(), embodied = new Map();
  for (const [site, rows] of siteRows) for (const row of rows) {
    born.set(key(site, row.id), row.born_mJ ?? 0);
    bornOwner.set(key(site, row.id), row.born_owner_id ?? row.owner_id);
    add(embodied, site, row.embodied_mJ ?? 0);
  }
  const spans = new Map(sites.map((site) => [site, { stock: 0, bank: 0, drift: 0, rows: 0, checked: 0 }]));
  const exact = Boolean(since) && now.allThings && since.allThings === true;
  if (!since) skipped.push('battery and bank spans (no mark to measure from)');
  else {
    const span = (check, name, level, was, group, before, moved = 0) => {
      const off = (level - was) - ((group?.mJ ?? 0) - (before?.mJ ?? 0)) - moved;
      const spanRows = Math.max(0, (group?.rows ?? 0) - (before?.rows ?? 0));
      const most = row_mJ * (spanRows + 1);
      const tally = spans.get(name.site);
      if (tally) {
        tally.drift += Math.abs(off);
        tally.rows += spanRows + 1;
        tally.checked++;
      }
      if (!(Math.abs(off) <= most)) report({ check, ...name, off_mJ: off, allowed_mJ: most, from: since.time, to: time });
    };
    if (!now.hasLevels) skipped.push('battery spans per thing (no battery levels given)');
    else {
      // A thing that left for another site since the mark is gone from here even when it was
      // made here after the mark, so it is in neither reading: its relocate_out rows name it.
      const left = (id) => (cur.relocatedOut?.get(id) ?? 0) > (since.relocatedOut?.get(id) ?? 0);
      const ids = new Set([...now.battery.keys(), ...(exact ? since.battery.keys() : []),
        ...(exact ? [...(cur.relocatedOut?.keys() ?? [])].filter(left) : [])]);
      for (const id of ids) {
        const known = since.battery.has(id);
        if (!known && !exact) continue;
        const [site, thing_id] = id.split('|');
        // A thing gone since the mark holds nothing now. One new here since the mark started from what it
        // came with if it was made here (its row may now be at another site, so the world says where it
        // was made); one carried in started from nothing, its relocate_in rows are what it brought. One
        // that had already left here before the mark had its born energy counted in an earlier span.
        const birth = world?.thingBirth?.(thing_id);
        const bornHere = birth ? (birth.site === site ? birth.mJ : 0) : born.get(id) ?? 0;
        const level = now.battery.get(id) ?? 0;
        const was = known ? since.battery.get(id) : (since.relocatedOut?.get(id) ?? 0) > 0 ? 0 : bornHere;
        if (spans.has(site)) spans.get(site).stock += level - was;
        span('battery', { site, thing_id, ...(!known && { new: true }), ...(!now.battery.has(id) && { gone: true }) },
          level, was, cur.thing.get(id), since.thing.get(id));
      }
    }
    // The same for all of an owner's banks together, from the world's own account of them.
    const moves = new Map();
    for (const site of sites) for (const row of econ.journal(site).bankMoves(since.ledger?.get(site) ?? 0, time)) {
      add(moves, key(site, row.bank_from ?? row.from_id), -row.bank_mJ);
      add(moves, key(site, row.bank_to ?? row.to_id), row.bank_mJ);
    }
    // Banks made since the mark brought their own stock to their creator (even if transferred mid-span).
    const bornBanks = new Map();
    if (exact && typeof world?.banks === 'function') for (const site of sites) {
      const owners = new Set([...now.banks.keys()].filter((id) => id.startsWith(site + '|')).map((id) => id.slice(site.length + 1)));
      for (const owner of owners) for (const bank of world.banks(site, owner, time)) {
        const id = key(site, bank.id);
        if (!since.battery.has(id)) add(bornBanks, key(site, bornOwner.get(id) ?? owner), born.get(id) ?? 0);
      }
    }
    for (const id of new Set([...now.banks.keys(), ...since.banks.keys(), ...moves.keys(), ...bornBanks.keys()])) {
      if (!exact && !since.banks.has(id) && !moves.has(id)) continue;
      const [site, owner_id] = id.split('|');
      const level = millis(now.banks.get(id) ?? 0), was = millis(since.banks.get(id) ?? 0);
      if (spans.has(site)) spans.get(site).bank += level - was - (bornBanks.get(id) ?? 0) - (moves.get(id) ?? 0);
      span('bank', { site, owner_id }, level, was, cur.bank.get(id), since.bank.get(id), (moves.get(id) ?? 0) + (bornBanks.get(id) ?? 0));
    }
  }

  // Accounts: none below zero, and at each site they sum to the energy in the players' banks.
  if (typeof world?.bankEnergy !== 'function') skipped.push('accounts against bank energy (no world given)');
  else for (const site of sites) {
    const energy = new Map([...now.banks].filter(([id]) => id.startsWith(site + '|')).map(([id, J]) => [id.slice(site.length + 1), J]));
    const pending = wallet.reservations(site, time);
    let accounts = 0, stored = 0;
    const owners = [...new Set([...titles.keys(), ...holds.keys()])].filter((id) => id.startsWith(site + '|')).map((id) => id.slice(site.length + 1));
    for (const owner_id of new Set([...energy.keys(), ...owners, ...pending.keys()])) {
      const J = energy.get(owner_id) ?? 0;
      if (!(J >= 0) || !Number.isFinite(J)) report({ check: 'bank_energy', site, owner_id, J });
      if (owner_id === founder || owner_id === commons) continue;
      const reserved = pending.get(owner_id);
      const title = (titles.get(key(site, owner_id)) ?? 0) + (reserved?.title ?? 0);
      const bank_mJ = millis(J), balance_mJ = bank_mJ + title, owed_mJ = Math.max(0, -title);
      if (bank_mJ < owed_mJ) report({ check: 'bank_floor', site, owner_id, bank_mJ, owed_mJ });
      if (balance_mJ < 0) report({ check: 'negative_balance', site, owner_id, balance_mJ, bank_mJ });
      const held_mJ = (holds.get(key(site, owner_id)) ?? 0) + (reserved?.pending ?? 0);
      if (held_mJ && held_mJ > balance_mJ) report({ check: 'hold_balance', site, owner_id, held_mJ, balance_mJ });
      accounts += balance_mJ;
      stored += bank_mJ;
    }
    if (accounts !== stored) report({ check: 'accounts_sum', site, accounts_mJ: accounts, bank_mJ: stored });
  }
  const legacyBalances = econ.legacyBalances();
  if (legacyBalances) report({ check: 'legacy_balance', players: legacyBalances });

  // The proposed recharge log, where there is one: each recharge adds up, and they are all of the meter's charging.
  // A world that keeps a recharge log (the real one does, for every charge) is held to it even when
  // the log is empty; a history made of bare meter rows has none to compare.
  if (charged.size || typeof world?.batteryLevels === 'function') {
    // (A recharge is logged with the meter rows of the plan that closed, so the log is compared with
    // what is settled: every sol's, whatever window the rest of the audit reads.)
    const metered = cur.charged;
    for (const id of new Set([...charged.keys(), ...metered.keys()])) {
      const log = charged.get(id) ?? { in: 0, loss: 0 }, meter = metered.get(id) ?? { in: 0, loss: 0, rows: 0 };
      const [site, thing_id] = id.split('|');
      if (Math.abs(log.in - meter.in) > allowed(meter) || Math.abs(log.loss - meter.loss) > allowed(meter)) {
        report({ check: 'recharge_total', site, thing_id, log_in_mJ: log.in, meter_in_mJ: meter.in, log_loss_mJ: log.loss, meter_loss_mJ: meter.loss });
      }
    }
  }

  // The span's energy by subsystem, and what is left over: per site, generation less use, losses,
  // curtailment and the change in every battery and bank. Exact only with every thing on both ends.
  const kindSpan = (site, kind) => (cur.kinds.get(key(site, kind))?.mJ ?? 0) - (since?.kinds?.get(key(site, kind))?.mJ ?? 0);
  const rowSpan = (site) => [...cur.kinds].filter(([id]) => id.startsWith(site + '|'))
    .reduce((sum, [id, { rows }]) => sum + Math.abs(rows - (since?.kinds?.get(id)?.rows ?? 0)), 0);
  const bySite = {};
  for (const site of sites) {
    const consumption_by_kind = Object.fromEntries(USE_KINDS.map((kind) => [kind, kindSpan(site, kind)]));
    const consumption = Object.values(consumption_by_kind).reduce((a, b) => a + b, 0);
    const generated = kindSpan(site, 'generated'), surplus = kindSpan(site, 'grid_surplus');
    const chargeLoss = kindSpan(site, 'charge_loss');
    const otherLoss = kindSpan(site, 'store_loss') + kindSpan(site, 'deposit_loss') + kindSpan(site, 'grid_loss');
    const curtailed = kindSpan(site, 'curtailed'), tally = spans.get(site);
    const relocatedIn = kindSpan(site, 'relocate_in'), relocatedOut = kindSpan(site, 'relocate_out');
    let wallet = 0, titlesNet = 0;
    for (const [id, J] of now.banks) if (id.startsWith(site + '|') && id !== key(site, founder) && id !== key(site, commons)) wallet += millis(J);
    for (const [id, mJ] of titles) if (id.startsWith(site + '|')) titlesNet += mJ;
    const stock = exact ? tally.stock : null;
    const residual = exact ? generated + surplus + relocatedIn - relocatedOut - consumption - chargeLoss - otherLoss - curtailed - stock : null;
    const residualAllowed = row_mJ * (rowSpan(site) + tally.checked + 1);
    if (exact && Math.abs(residual) > residualAllowed) {
      report({ check: 'conservation', site, residual_mJ: residual, allowed_mJ: residualAllowed, from: since.time, to: time });
    }
    bySite[site] = {
      from: since?.time ?? null, to: time ?? null,
      solar_reactor_generated_mJ: generated, grid_surplus_mJ: surplus,
      battery_delta_mJ: exact ? stock - tally.bank : null, bank_delta_mJ: since ? tally.bank : null, stock_delta_mJ: stock,
      consumption_mJ: consumption, consumption_by_kind,
      charge_loss_mJ: chargeLoss, other_loss_mJ: otherLoss, curtailed_mJ: curtailed,
      market_escrow_mJ: econ.journal(site).held_mJ(), wallet_bank_mJ: wallet, titles_net_mJ: titlesNet,
      embodied_assets_mJ: embodied.get(site) ?? 0,
      embodied_delta_mJ: since?.embodied?.has(site) ? (embodied.get(site) ?? 0) - since.embodied.get(site) : null,
      residual_mJ: residual, residual_allowed_mJ: residualAllowed,
      drift_mJ: since ? tally.drift : null, spans_checked: tally.checked,
    };
  }
  const SUMMED = ['solar_reactor_generated_mJ', 'grid_surplus_mJ', 'battery_delta_mJ', 'bank_delta_mJ', 'stock_delta_mJ',
    'consumption_mJ', 'charge_loss_mJ', 'other_loss_mJ', 'curtailed_mJ', 'market_escrow_mJ', 'wallet_bank_mJ', 'titles_net_mJ',
    'embodied_assets_mJ', 'residual_mJ', 'residual_allowed_mJ', 'drift_mJ', 'spans_checked'];
  const total = Object.fromEntries(SUMMED.map((field) => {
    const values = Object.values(bySite).map((row) => row[field]);
    return [field, values.some((value) => value === null) ? null : values.reduce((a, b) => a + b, 0)];
  }));

  if (dropped) violations.push({ check: 'more', count: dropped });
  const summary = {
    clean: violations.length === 0, errors: violations.length, skipped: [...skipped], time: time ?? null,
    since: since ? { time: since.time, ledger: Object.fromEntries(since.ledger ?? []) } : null,
    exact,
    tolerance: { row_mJ, battery: 'row_mJ x (meter rows on both ends + 1), per thing',
      bank: 'row_mJ x (meter rows on both ends + 1), per owner', recharge: 'row_mJ x 4 per recharge, row_mJ x meter rows per thing total',
      conservation: 'row_mJ x (meter rows in the span + spans checked + 1), per site' },
    checks: [...new Set(violations.map(({ check }) => check))],
    sites: bySite, total,
  };
  // Where the next span can start, when this one comes out clean: the same instant, as a mark.
  const next = { time, ledger: new Map(sites.map((site) => [site, econ.ledgerHead(site)])), thing: cur.thing, bank: cur.bank,
    kinds: cur.kinds, battery: now.battery, banks: now.banks, embodied, allThings: now.allThings,
    relocatedIn: cur.relocatedIn, relocatedOut: cur.relocatedOut };
  Object.defineProperty(violations, 'skipped', { value: skipped });
  Object.defineProperty(violations, 'report', { value: summary });
  return Object.defineProperty(violations, 'mark', { value: next });
}
