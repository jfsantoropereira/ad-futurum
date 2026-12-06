import { addMoney, joules, millis, money, quotePrice } from './money.js';
import { ECON, MARKET_RULES } from '../../shared/constants.js';
import { SOL_MS } from '../../shared/marstime.js';
import { thingId } from '../../shared/sim/program.js';
import { refuse } from './writes.js';
import { refusal } from '../input.js';

export const MAX_POWER_J = 100_000_000_000;
export const orderExpiry = (expires, now) => Number.isSafeInteger(expires) && expires > now && expires <= now + Math.ceil(7 * SOL_MS);
export const SOIL_TYPES = ['dust', 'regolith', 'any'];

// Use decimal volumes for invoicing. Adding 0.1 and 0.2 as floating-point
// numbers before rounding the price can otherwise charge an extra joule.
function decimal(value) {
  const [digits, e = '0'] = String(value).split('e');
  const [integer, fraction = ''] = digits.split('.');
  return { n: BigInt(integer + fraction), e: Number(e) - fraction.length };
}
const ten = (n) => 10n ** BigInt(n);
const encode = ({ n, e }) => n + 'e' + e;
function add(a, b, sign = 1n) {
  const e = Math.min(a.e, b.e);
  return { n: a.n * ten(a.e - e) + sign * b.n * ten(b.e - e), e };
}
function price({ n, e }, rate) {
  const quantity = n * BigInt(rate);
  return Number(e >= 0 ? quantity * ten(e) : (quantity + ten(-e) - 1n) / ten(-e));
}

export const remainingVolume = ({ m3, delivered = '0' }) => Number(encode(add(decimal(m3), decimal(delivered), -1n)));
const soilPrice = (volume, terms) => joules(price(volume, millis(terms.price_J_per_m3)));
export const deliveryHold = (terms) => addMoney(terms.J, -soilPrice(decimal(terms.delivered), terms));
export function invoice(terms, soil) {
  const valid = Array.isArray(soil) && soil.length === 2 && soil.every((v) => Number.isFinite(v) && v >= 0) &&
    soil.some((v) => v > 0) && SOIL_TYPES.includes(terms.soil) &&
    (terms.soil === 'any' || soil[terms.soil === 'dust' ? 1 : 0] === 0);
  if (!valid) return null;
  const previous = decimal(terms.delivered ?? '0'), total = decimal(terms.m3);
  const volume = add(decimal(soil[0]), decimal(soil[1]));
  let next = add(previous, volume);
  const left = Number(encode(add(total, next, -1n)));
  const tolerance = 4 * Number.EPSILON * terms.m3;
  if (left < -tolerance) return null;
  const filled = left <= tolerance;
  if (filled) next = total;
  return { J: addMoney(soilPrice(next, terms), -soilPrice(previous, terms)), delivered: encode(next), filled, m3: Number(encode(volume)) };
}

export function deliveryTerms(input, now) {
  const { bin, soil, m3, price_J_per_m3, expires } = input;
  if (!thingId(bin) || !SOIL_TYPES.includes(soil) || !(m3 > 0) || !Number.isFinite(m3) ||
    !Number.isSafeInteger(price_J_per_m3) || price_J_per_m3 < 0 || !orderExpiry(expires, now)) {
    refuse(400, 'bad_input');
  }
  const terms = { soil, m3, price_J_per_m3, delivered: '0' };
  const J = soilPrice(decimal(m3), terms);
  if (!money(J)) refuse(400, 'bad_input');
  return { ...terms, J };
}

const whole = (v) => Number.isSafeInteger(v) && v >= 0;
export const remainingEnergy = ({ ordered_J, delivered_mJ }) => millis(ordered_J) - delivered_mJ;
export const bankCredit = () => Math.floor(1000 * ECON.transfer_efficiency);
export const cashRate = (price, credit = 0) => Math.max(0, price - credit);
const maxGiven = (J, credit) => Number(BigInt(J) * 1000000n / BigInt(credit));
export function remainingGiven({ credit_mJ_per_J, ordered_J, given_mJ }) {
  return credit_mJ_per_J === undefined ? millis(ordered_J) - given_mJ : Infinity;
}
export const energyDone = (terms) => remainingEnergy(terms) === 0;

const cashPaid = (terms, given) => Math.min(millis(terms.J), millis(quotePrice(given,
  cashRate(terms.price_mJ_per_J, terms.credit_mJ_per_J))));
// Earnest collateral on what is still to be delivered. Only orders posted with
// earnest_bps carry it, so holds of orders that predate it keep their value.
export function earnestHold_mJ(terms) {
  if (!terms.earnest_bps) return 0;
  const left = BigInt(Math.max(0, remainingEnergy(terms))) * BigInt(terms.price_mJ_per_J) * BigInt(terms.earnest_bps);
  return Number((left + 9_999_999n) / 10_000_000n);
}
export const energyHold = (terms) => joules(Math.max(millis(terms.J) - cashPaid(terms, terms.given_mJ) + (terms.reserve_mJ ?? 0),
  earnestHold_mJ(terms)));

// Coarse ticks, a floor and a minimum size keep zero-volume penny orders out
// of the energy book. J is optional for an open-ended energy_sell.
export function checkEnergyOrder({ J, price_mJ_per_J }) {
  const { price_tick_mJ_per_J: tick, min_price_mJ_per_J: floor, min_energy_J } = MARKET_RULES;
  if (price_mJ_per_J < floor) throw refusal(400, 'price_too_low', { field: 'price_mJ_per_J',
    reason: `must be at least ${floor} mJ/J`, detail: { min_price_mJ_per_J: floor, got: price_mJ_per_J } });
  if (price_mJ_per_J % tick !== 0) throw refusal(400, 'price_tick', { field: 'price_mJ_per_J',
    reason: `must be a multiple of ${tick} mJ/J`, detail: { tick_mJ_per_J: tick, got: price_mJ_per_J } });
  if (J !== undefined && J < min_energy_J) throw refusal(400, 'order_too_small', { field: 'J',
    reason: `must be at least ${min_energy_J} J`, detail: { min_J: min_energy_J, got: J } });
}

export function checkSoilOrder({ price_J_per_m3 }) {
  if (price_J_per_m3 < 1) throw refusal(400, 'price_too_low', { field: 'price_J_per_m3',
    reason: 'must be at least 1 J/m3', detail: { min_price_J_per_m3: 1, got: price_J_per_m3 } });
}

// Whether a cancelled order ever moved anything.
export function orderFilled(row) {
  if (row.kind === 'delivery') return Number(row.terms.delivered ?? 0) > 0;
  return (row.terms.delivered_mJ ?? 0) > 0 || (row.terms.given_mJ ?? 0) > 0;
}
export const linkInvoice = (price_mJ_per_J, { hold_J, credit_mJ_per_J, sent_mJ, received_mJ, paid_mJ, reserve_mJ }) =>
  ({ price_mJ_per_J, J: hold_J, credit_mJ_per_J, given_mJ: sent_mJ, delivered_mJ: received_mJ ?? 0, paid_mJ, reserve_mJ });

export function powerInvoice(terms, given, received) {
  const { given_mJ: before, delivered_mJ: previous, paid_mJ: paid = 0,
    reserve_mJ: reserve = 0, credit_mJ_per_J: credit, price_mJ_per_J: rate } = terms;
  const given_mJ = before + given, delivered_mJ = previous + received;
  const gross = millis(quotePrice(given_mJ, rate));
  if (credit === undefined) return { given_mJ, delivered_mJ, paid_mJ: gross, reserve_mJ: 0, paid_J: joules(gross - paid) };

  // The prefunded excess stops at the original hold. Rounded receipts can
  // need a few extra sent mJ to finish even after that excess is spent.
  const cash = cashPaid(terms, given_mJ) - cashPaid(terms, before);
  const backing = cash + received + reserve;
  const paid_mJ = Math.min(gross, paid + backing);
  const unused = backing - (paid_mJ - paid);
  // Carry physical rounding surplus into the next invoice without letting it
  // be spent twice. Ordinary earnings below the credit rate stay available.
  const reserve_mJ = Math.min(unused, Math.max(0, delivered_mJ - millis(quotePrice(given_mJ, credit))));
  return { given_mJ, delivered_mJ, paid_mJ, reserve_mJ, paid_J: joules(paid_mJ - paid) };
}

export function energyTerms(input, now, bank) {
  const { bank: target, J: ordered_J, price_mJ_per_J, expires } = input;
  if (!thingId(target) || !whole(ordered_J * 1000) || !whole(ordered_J) || !ordered_J ||
    !whole(price_mJ_per_J) || !orderExpiry(expires, now) || ordered_J > MAX_POWER_J) refuse(400, 'bad_input');
  const terms = { ordered_J, price_mJ_per_J, delivered_mJ: 0, given_mJ: 0 };
  let source_mJ = ordered_J * 1000;
  if (bank) {
    const credit_mJ_per_J = bankCredit();
    if (!whole(credit_mJ_per_J) || !credit_mJ_per_J) refuse(400, 'bad_input');
    source_mJ = maxGiven(ordered_J, credit_mJ_per_J);
    Object.assign(terms, { credit_mJ_per_J, transfer_efficiency: ECON.transfer_efficiency, given_mJ: 0 });
  }
  if (!whole(source_mJ) || !money(quotePrice(source_mJ, price_mJ_per_J))) refuse(400, 'bad_input');
  return { ...terms, J: quotePrice(source_mJ, cashRate(price_mJ_per_J, terms.credit_mJ_per_J)) };
}

export function energyInvoice(terms, given, received) {
  if (!whole(terms.ordered_J * 1000) || !whole(terms.delivered_mJ) || !whole(terms.price_mJ_per_J) ||
    !whole(received) || received <= 0 || received > remainingEnergy(terms)) return null;
  const credit = terms.credit_mJ_per_J ?? 0;
  if (!whole(credit) || !whole(terms.given_mJ) || !whole(given) || given <= 0 || given > remainingGiven(terms)) return null;
  const given_mJ = terms.given_mJ + given;
  if (!whole(given_mJ)) return null;
  return powerInvoice(terms, given, received);
}
export const energyProgress = ({ delivered_mJ, given_mJ, reserve_mJ, paid_mJ }) =>
  ({ delivered_mJ, given_mJ, reserve_mJ, paid_mJ });

// Close while the order can still be invoiced. A payer at the end of its own
// leg is excluded from the cut because its world write is already under way.
export function closeOrder(store, stage, row, time, settling) {
  if (row.kind === 'energy') stage?.closeEnergyOrder(row.site, row.asset_id, row.id, time, settling);
  if (row.kind === 'delivery') stage?.closeSoilOrder(row.site, row.asset_id, row.id, time, settling);
  store.close(row.id);
}

export function settleEnergy(econ, record, stage) {
  const { tag, site, time, giver_id, giver_owner, bank, bank_owner, given_mJ, delivered_mJ } = record;
  const market = econ.market, order = market.get(tag?.id);
  if (tag?.kind !== 'energy' || order?.kind !== 'energy' || tag.seller !== giver_owner || tag.buyer !== bank_owner || tag.price !== order.terms.price_mJ_per_J ||
    order.site !== site || order.asset_id !== bank || order.owner_id !== bank_owner || bank_owner === giver_owner ||
    econ.thing(bank)?.owner_id !== bank_owner || !thingId(giver_id) || !whole(time) || time < order.time || time > order.expires ||
    !whole(given_mJ) || !whole(delivered_mJ) || delivered_mJ !== Math.round(given_mJ * 0.9)) throw new Error('invalid energy delivery');
  const result = energyInvoice(order.terms, given_mJ, delivered_mJ);
  if (!result) throw new Error('energy delivery exceeds hold');
  const terms = { ...order.terms, ...energyProgress(result) };
  market.replaceHold(order.id, site, bank_owner, energyHold(order.terms), energyHold(terms));
  const entry = econ.transfer(time, site, 'delivery', bank_owner, giver_owner, result.paid_J, String(order.id));
  const { ordered_J, price_mJ_per_J } = order.terms;
  market.logDelivery(entry.seq, {
    kind: 'energy', site, time, order_id: order.id, bank, bank_owner, giver_id, giver_owner,
    ordered_J, price_mJ_per_J, given_mJ, delivered_mJ, price_J: result.paid_J, order_progress: energyProgress(result),
    ...(order.terms.credit_mJ_per_J !== undefined && {
      credit_mJ_per_J: order.terms.credit_mJ_per_J,
      transfer_efficiency: ECON.transfer_efficiency,
    }),
  });
  market.setTerms(order.id, terms);
  if (energyDone(terms)) closeOrder(market, stage, order, time, giver_id);
}

export function settleDelivery(econ, record, stage) {
  const { tag, site, time, giver_id, giver_owner, bin_id, bin_owner, soil, cost_mJ } = record;
  const market = econ.market;
  const order = market.get(tag?.id);
  if (order?.kind !== 'delivery' || tag?.kind !== 'delivery' || order.asset_id !== bin_id || tag.soil !== order.terms.soil ||
    tag.seller !== giver_owner || order.owner_id !== bin_owner || order.site !== site || bin_owner === giver_owner ||
    econ.thing(bin_id)?.owner_id !== bin_owner ||
    !Number.isSafeInteger(time) || time < order.time || time > order.expires || !Number.isSafeInteger(cost_mJ) || cost_mJ < 0 ||
    !thingId(giver_id) || !thingId(bin_id) || !Number.isFinite(tag.m3) || tag.m3 <= 0) {
    throw new Error('invalid delivery');
  }
  const result = invoice(order.terms, soil);
  if (!result || result.m3 - tag.m3 > 4 * Number.EPSILON * tag.m3) throw new Error('delivery exceeds order or soil mismatch');
  const cost_J_per_m3 = cost_mJ / 1000 / result.m3;
  if (!Number.isFinite(cost_J_per_m3)) throw new Error('delivery cost out of range');
  const { price_J_per_m3, m3: ordered_m3, soil: wanted } = order.terms;
  if (market.spendHold(order.id, result.J) !== deliveryHold(order.terms)) throw new Error('delivery hold mismatch');
  const entry = econ.transfer(time, site, 'delivery', bin_owner, giver_owner, result.J, String(order.id));
  market.logDelivery(entry.seq, {
    site, time, order_id: order.id, giver_id, giver_owner, bin_id, bin_owner,
    soil, m3: result.m3, cost_mJ, price_J: result.J, price_J_per_m3,
    cost_J_per_m3, ordered_m3, wanted,
  });
  if (result.filled) closeOrder(market, stage, order, time, giver_id);
  else market.setTerms(order.id, { ...order.terms, delivered: result.delivered });
}
