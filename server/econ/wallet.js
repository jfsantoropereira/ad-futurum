import { chargeReading, depositReading } from '../../shared/sim/state.js';
import { joules, millis, quotePrice } from './money.js';
import { ApiError } from '../input.js';

const sent = (leg, at) => {
  const { direct, discharged } = chargeReading(leg, at);
  return direct + discharged;
};

export function makeWallet(econ, world) {
  const legs = (site, time, owner) => world()?.powerLegs?.(site, time, owner) ?? [];

  function reservations(site, time) {
    const owners = new Map();
    function forOwner(id) {
      if (!owners.has(id)) owners.set(id, {
        title: 0, pending: 0, commercial_mJ: 0, income: 0, storageUsed_mJ: 0, unpaidDeposit_mJ: 0,
      });
      return owners.get(id);
    }
    for (const [owner, mJ] of world()?.heldBankDebits?.(site) ?? []) forOwner(owner).pending += mJ;
    for (const leg of legs(site, time)) {
      const tag = leg.power.tag;
      if (tag?.kind === 'energy') {
        forOwner(tag.buyer).unpaidDeposit_mJ += depositReading(leg, Math.min(time, leg.cutoff)).deposit;
        continue;
      }
      if (tag?.kind !== 'socket') continue;
      // A paused or clipped leg may provide a cutoff through the world seam.
      const end = Math.min(leg.t1, leg.cutoff ?? Infinity);
      const output = sent(leg, end), used = sent(leg, Math.min(time, end));
      const spending = millis(quotePrice(used, tag.price)), maximum = millis(quotePrice(output, tag.price));
      const buyer = forOwner(tag.from), seller = forOwner(tag.to);
      buyer.title -= spending;
      buyer.pending += maximum - spending;
      seller.title += spending;
      seller.income += spending;
      seller.storageUsed_mJ += chargeReading(leg, Math.min(time, end)).discharged;
      seller.commercial_mJ += chargeReading(leg, end).discharged - chargeReading(leg, Math.min(time, end)).discharged;
    }
    return owners;
  }

  function funds(site, owner, time, { energy, pending = reservations(site, time), checkGrants = false } = {}) {
    const stage = world();
    const bank_mJ = millis((energy ?? stage.bankEnergy(site, time)).get(owner) ?? 0);
    const reserved = pending.get(owner);
    const title_mJ = econ.title_mJ(site, owner) + (reserved?.title ?? 0);
    const held_mJ = econ.market.held_mJ(site, owner) + (reserved?.pending ?? 0);
    const balance_mJ = bank_mJ + title_mJ;
    let grants_mJ = checkGrants ? reserved?.commercial_mJ ?? 0 : 0;
    if (checkGrants) for (const leg of legs(site, time, owner)) {
      if (leg.power.tag?.kind === 'socket') continue;
      const end = Math.min(leg.t1, leg.cutoff ?? Infinity);
      grants_mJ += chargeReading(leg, end).discharged - chargeReading(leg, Math.min(time, end)).discharged;
    }
    const available_mJ = balance_mJ - held_mJ;
    const remaining_mJ = bank_mJ - grants_mJ - (reserved?.unpaidDeposit_mJ ?? 0);
    // An open socket leg can be shortened on restart. Until it is metered,
    // limit spending to what survives reversal of its outgoing storage and income.
    const spendable_mJ = Math.min(remaining_mJ, remaining_mJ + (reserved?.storageUsed_mJ ?? 0) - (reserved?.income ?? 0)) +
      title_mJ - held_mJ;
    return { bank_J: joules(bank_mJ), title_J: joules(title_mJ), balance_J: joules(balance_mJ), held_J: joules(held_mJ),
      available_J: joules(available_mJ), spendable_J: joules(spendable_mJ) };
  }

  function canSpend(owner, site, time, J) {
    const { spendable_J } = funds(site, owner, time, { checkGrants: true });
    if (!(spendable_J >= J)) throw new ApiError(409, 'insufficient_balance');
  }

  return { reservations, funds, canSpend };
}
