import { addMoney, joules, millis, money, priceIncrease, quotePrice } from './money.js';
import { marsTime, solStart, SOL_MS } from '../../shared/marstime.js';
import { thingId } from '../../shared/sim/program.js';
import { GRID } from '../grid-config.js';
import { bankMinAsk_mJ, ECON, GRID_GUARDRAILS, MARKET_RULES, minDischargeSocForPrice } from '../../shared/constants.js';
import { performance as designPerformance } from './assets.js';
import { bankCredit, cashRate, linkInvoice, powerInvoice, closeOrder, energyDone, energyHold, energyInvoice, energyProgress, remainingEnergy, remainingGiven, MAX_POWER_J, orderExpiry } from './delivery.js';
import { refusal } from '../input.js';
import { refuse } from './writes.js';

const whole = (n) => Number.isSafeInteger(n) && n >= 0;
const in_mJ = (J) => whole(J) && J > 0 && whole(J * 1000);
const nextSol = (time) => solStart(marsTime(time).sol + 1);
const flowKey = ({ thing_id, kind }) => thing_id + '|' + kind;
const price = (mJ, terms) => quotePrice(mJ, terms.price_mJ_per_J);
const commercialKey = (source) => 'commercial|' + source;
export const bankPriceUnfillable = (price_mJ_per_J) => {
  const minSoc = minDischargeSocForPrice(price_mJ_per_J);
  return minSoc === null || (GRID_GUARDRAILS.soc_scarcity_premium_mJ_per_J > 0 && minSoc >= 1);
};
export function minCommercialBankPrice(soc) {
  const floor = bankMinAsk_mJ(soc);
  return bankPriceUnfillable(floor) ? floor + MARKET_RULES.price_tick_mJ_per_J : floor;
}
// How much a bank may discharge commercially at this price in this round: never
// below the charge its price buys down to (at least the reserve floor), and at
// most a fixed share of capacity per round. Redemptions at par are not limited.
export function commercialDischarge(bank, price_mJ_per_J, used_mJ = 0) {
  const capacity = bank.capacity_mJ, minSoc = minDischargeSocForPrice(price_mJ_per_J);
  if (!(capacity > 0) || minSoc === null) return 0;
  const aboveFloor = bank.free_mJ - Math.ceil(minSoc * capacity);
  const roundLeft = Math.floor(GRID_GUARDRAILS.max_round_soc_frac * capacity) - used_mJ;
  return Math.max(0, Math.min(aboveFloor, roundLeft));
}
// State both sides of a link's limit and its transfer efficiency so a caller
// can read what leaves the source and what arrives without inferring from order kind.
function linkQuantities(limit_mJ, buy, targetKind) {
  const transfer_efficiency = targetKind === 'bank' ? ECON.transfer_efficiency : 1;
  const limit_sent_mJ = buy ? Math.ceil(limit_mJ / transfer_efficiency) : limit_mJ;
  const limit_received_mJ = buy ? limit_mJ : Math.floor(limit_mJ * transfer_efficiency);
  return {
    limit_side: buy ? 'received' : 'sent',
    limit_sent_J: joules(limit_sent_mJ),
    limit_received_J: joules(limit_received_mJ),
    transfer_efficiency,
  };
}

// Two banks with three counterparties each, plus a fabricator and a pull.
export const GRID_LINKS_PER_SHIP = 8;
export const linkLimit = (store, owner, site) => GRID_LINKS_PER_SHIP * store.plotCount(owner, site);
export const postingLimit = (store, owner, site) => 16 * store.plotCount(owner, site);
export const GRID_BATCH = { links: 8, ms: 1.8 };

export const gridNextRound = (time) => Math.min(time + GRID.round_ms, nextSol(time));

export const gridEnabled = () => GRID.enabled && process.env.ADF_GRID !== 'off';

export function makeGrid({ econ, stage, wallet, sameSite }) {
  const store = econ.market;
  function enabled() {
    if (!gridEnabled()) refuse(409, 'grid_off');
  }
  function endpoint(site, id, owner, time, source = false) {
    enabled();
    const item = thingId(id) && stage.gridEndpoint(site, id, time);
    if (!item) refuse(409, 'not_grid_endpoint');
    if (item.owner !== owner) refuse(403, 'not_owner');
    if (source && item.kind !== 'bank') refuse(409, 'not_a_bank');
    return item;
  }
  function sellerTerms(input, time) {
    enabled();
    const { source, J = MAX_POWER_J, price_mJ_per_J, expires } = input;
    if (source !== 'surplus' && !thingId(source) || !in_mJ(J) || J > MAX_POWER_J ||
      !whole(price_mJ_per_J) || !orderExpiry(expires, time) || !money(quotePrice(J * 1000, price_mJ_per_J))) refuse(400, 'bad_input');
    return { source, ordered_J: J, price_mJ_per_J, delivered_mJ: 0 };
  }
  const owners = (links) => [...new Set(links.flatMap(({ seller, buyer }) => [seller, buyer]))].sort();
  function counterRows(site, owner, sol, builds) {
    const map = new Map(store.gridMeter(site, owner, sol).map((row) => [flowKey(row), row]));
    for (const row of builds) {
      if (row.sol !== sol || row.owner_id !== owner) continue;
      const key = flowKey(row);
      map.set(key, { thing_id: row.thing_id, kind: row.kind, mJ: (map.get(key)?.mJ ?? 0) + row.mJ });
    }
    return [...map.values()];
  }

  function counters(site, ids, sol, time) {
    // A sale and its source checkpoint must survive or roll back together.
    if (!ids.length) return {};
    const builds = stage.settleGridPower(site, ids, time);
    return Object.fromEntries(ids.map((owner) => [owner, counterRows(site, owner, sol, builds)]));
  }
  function reset(site, time) {
    const parties = store.gridParties(site);
    if (!parties.length) return store.clearGridClock(site);
    const sol = marsTime(time).sol;
    store.setGridClock(site, gridNextRound(time), { time, sol, counters: counters(site, owners(parties), sol, time) });
  }

  function enroll(site, link, time) {
    const sample = store.gridSample(site) ?? { time, sol: marsTime(time).sol, counters: {} };
    const ends = [link.seller, link.buyer];
    const missing = ends.filter((owner) => !Object.hasOwn(sample.counters, owner));
    const lateSurplus = link.source === 'surplus' && time > sample.time;
    const fresh = counters(site, lateSurplus && !missing.includes(link.seller) ? [...missing, link.seller] : missing, sample.sol, time);
    for (const owner of missing) sample.counters[owner] = fresh[owner];
    if (lateSurplus) link.surplus_base = netSurplus(fresh[link.seller]);
    const next = store.gridDue(site);
    if (missing.length || next === undefined) store.setGridClock(site, next ?? gridNextRound(time), sample);
  }

  // A closure consumes the common interval's remaining port and surplus
  // capacity without replacing the scheduled round or walking other links.
  function settle(site, links, time) {
    if (!links.length) return;
    const sample = store.gridSample(site);
    if (!sample || sample.time >= time) return;
    const ids = owners(links.map(({ terms }) => terms.link));
    const used = new Map(sample.used), occupancy = new Map();
    const round = { time, surplus: {}, expired: [], adjustments: sample.adjustments ?? {} };
    const rows = counters(site, ids, sample.sol, time);
    for (const owner of ids) sampleOwner(sample, round, owner, rows[owner], occupancy);
    const cache = { energy: new Map() };
    for (const { id } of links) {
      const row = store.get(id);
      if (!row) continue;
      settleLink(site, sample, round, row, used, occupancy, new Map(), cache, false);
      econ.flushGrid(id);
    }
    sample.used = [...used];
    sample.adjustments = round.adjustments;
    store.setGridClock(site, store.gridDue(site), sample);
  }

  function settleAssets(site, owner, things, time) {
    const generation = things.some((thing) => {
      if (thing.kind !== 'placement' || !thing.deployed) return false;
      const stats = designPerformance(econ, thing);
      return stats?.reactor_W > 0 || stats?.solar_W > 0;
    });
    settle(site, store.gridAtAssets(site, things.map(({ id }) => id), generation ? owner : null), time);
  }

  function close(site, row, time, { links, cancel = false } = {}) {
    const closing = links ?? (row.kind === 'grid_link' || row.kind === 'grid_redeem' ? [row] : store.offerLinks(row.id));
    // A voluntary cancellation cannot start the link's first transfer.
    settle(site, cancel ? closing.filter(({ terms }) => terms.link.sent_mJ > 0) : closing, time);
    if (links) {
      for (const { id } of links) store.close(id);
    } else if (store.get(row.id)) closeOrder(store, stage, row, time);
  }

  function reconcilePlots(site, owner, time, completing) {
    // Keep the oldest commitments when the seller loses slots.
    const excess = store.excessLinks(owner, site, linkLimit(store, owner, site)).map(({ id }) => store.get(id));
    settle(site, excess, time);
    for (const { id } of excess) store.close(id);
    for (const row of store.excessPostings(owner, site, time, postingLimit(store, owner, site), completing ?? 0)) {
      close(site, row, time);
    }
  }

  function linkOffer(row, actor, input, time) {
    enabled();
    const { site, owner_id: owner, terms, kind } = row, buy = kind === 'energy';
    if (input.thing !== undefined || input.sols !== undefined || (buy ? input.into !== undefined : input.source !== undefined))
      refuse(400, 'bad_input');
    const seller = buy ? actor : owner, buyer = buy ? owner : actor;
    const source = buy ? input.source : terms.source, into = buy ? row.asset_id : input.into;
    const target = endpoint(site, into, buyer, time);
    if (buy && terms.credit_mJ_per_J !== undefined && target.kind !== 'bank') refuse(409, 'not_a_bank');
    if (source === 'surplus') {
      if (!stage.gridHasGeneration(site, seller)) refuse(409, 'no_generation');
    } else {
      endpoint(site, source, seller, time, true);
      // A bank never discharges commercially at a price that leaves 0 mJ above its SoC floor.
      if (buy && bankPriceUnfillable(terms.price_mJ_per_J)) {
        const min = minCommercialBankPrice(1);
        throw refusal(409, 'price_below_soc_floor', { field: 'source',
          reason: `stored energy sells for at least ${min} mJ/J; fill this bid from surplus`,
          detail: { min_price_mJ_per_J: min, got: terms.price_mJ_per_J } });
      }
    }
    const remaining = terms.ordered_J === null ? Infinity : terms.ordered_J * 1000 - terms.delivered_mJ;
    if (input.J !== undefined && !in_mJ(input.J) || input.J === undefined && !Number.isFinite(remaining)) refuse(400, 'bad_input');
    const limit_mJ = Math.min(remaining, input.J === undefined ? remaining : input.J * 1000);
    if (limit_mJ < Math.min(1_000_000_000, remaining)) refuse(400, 'link_too_small');
    if (store.linkCount(actor, site) >= linkLimit(store, actor, site)) refuse(409, 'offer_limit');
    const credit = !buy && target.kind === 'bank' ? bankCredit() : 0;
    const hold_J = priceIncrease(0, limit_mJ, cashRate(terms.price_mJ_per_J, credit));
    if (!money(price(limit_mJ, terms)) || !limit_mJ) refuse(400, 'bad_input');
    if (!buy && (hold_J || !credit)) wallet.canSpend(buyer, site, time, hold_J);
    const child = { order_kind: kind, price_mJ_per_J: terms.price_mJ_per_J,
      link: { source, into, seller, buyer, limit_mJ, ...linkQuantities(limit_mJ, buy, target.kind), sent_mJ: 0, received_mJ: 0,
        ...(!buy && { hold_J, ...(credit && { credit_mJ_per_J: credit }) }) } };
    enroll(site, child.link, time);
    const posted = store.post(site, 'grid_link', owner, time, row.expires, null, null, child, row.id);
    const active = store.activate(posted.id, actor, time, null, child);
    if (!buy) store.hold(active.id, site, buyer, hold_J);
    return active;
  }

  // What can already be seen to make the next round move nothing, which closes a
  // redemption. Warnings, not refusals: a build or a free port can come before the round.
  function redeemWarnings(site, source, into, bank, target, time) {
    const warnings = [], fab = target.kind === 'fabricator';
    const detail = { into, into_kind: target.kind, into_W: target.watts, into_room_J: joules(Math.max(0, target.room_mJ)) };
    if (target.room_mJ <= 0) {
      warnings.push({ code: fab ? 'into_not_building' : 'into_full', field: 'into',
        reason: (fab ? 'this fabricator has no build that needs energy' : 'this bank is full') +
          '; a redemption closes when a round moves nothing', detail });
    } else if (fab) {
      // Whether the owner's own supply will fill the port for the whole next round cannot be told
      // from here (one second of the build's draw says too little either way). So this is a note of
      // the rule whenever a build is running, not a forecast: the closing record says what happened.
      warnings.push({ code: 'into_port_shared', field: 'into',
        reason: 'a fabricator takes grid power only for what its owner\'s own banks and generators leave free;' +
          ' if they run it at full power the round moves nothing and the redemption closes (site_books grid_links_closed says why)', detail });
    }
    if (bank.free_mJ <= 0) warnings.push({ code: 'source_empty', field: 'source',
      reason: 'the debtor\'s bank has no energy free to send; a redemption closes when a round moves nothing',
      detail: { source, source_free_J: 0 } });
    return warnings;
  }

  function redeem(actor, input, time) {
    enabled();
    const { site, source, into, J } = input;
    if (!thingId(source) || !thingId(into) || !in_mJ(J) || !site) refuse(400, 'bad_input');
    const bank = stage.gridEndpoint(site, source, time);
    if (bank?.kind !== 'bank' || bank.owner === actor) refuse(409, 'not_a_bank');
    const target = endpoint(site, into, actor, time);
    sameSite(actor, site);
    const callerTitle = econ.title(site, actor);
    const debtorTitle = econ.title(site, bank.owner);
    const owed = Math.min(callerTitle, -debtorTitle);
    if (owed <= 0) {
      const debtorName = econ.player?.(bank.owner)?.name;
      const why = callerTitle <= 0 && debtorTitle >= 0
        ? 'your net site title is not positive and this bank owner has no net site debt'
        : callerTitle <= 0
          ? 'your net site title is not positive'
          : 'this bank owner has no net site debt';
      throw refusal(409, 'nothing_owed', {
        reason: `title is netted across the whole site; ${why}`,
        detail: {
          site,
          source,
          debtor_id: bank.owner,
          ...(debtorName && { debtor_name: debtorName }),
          caller_title_J: callerTitle,
          debtor_title_J: debtorTitle,
          owed_J: 0,
          requested_J: J,
        },
      });
    }
    if (J < Math.min(1_000_000, owed)) refuse(400, 'redemption_too_small');
    const existing = store.redemption(site, actor, source);
    if (existing && existing.terms.link.into !== into) refuse(409, 'redemption_active');
    stage.chargePlanning(actor, site, time);
    const warnings = redeemWarnings(site, source, into, bank, target, time);
    const answer = (row) => warnings.length ? { ...row, warnings } : row;
    if (existing) {
      const { id, terms } = existing;
      const limit_mJ = Math.min(MAX_POWER_J * 1000, terms.link.sent_mJ + millis(owed), terms.link.limit_mJ + J * 1000);
      if (limit_mJ <= terms.link.limit_mJ) return answer(existing);
      store.setTerms(id, { ...terms, ordered_J: joules(limit_mJ),
        link: { ...terms.link, limit_mJ, ...linkQuantities(limit_mJ, false, target.kind) } });
      return answer(store.get(id));
    }
    if (store.linkCount(actor, site) >= linkLimit(store, actor, site)) {
      refuse(409, 'offer_limit', [{ hint: 'Free a link slot first.' }]);
    }
    const expires = time + Math.ceil(7 * SOL_MS);
    const limit_mJ = Math.min(MAX_POWER_J * 1000, J * 1000, millis(owed));
    const terms = { ordered_J: joules(limit_mJ), price_mJ_per_J: 1000, delivered_mJ: 0,
      link: { source, into, seller: bank.owner, buyer: actor, limit_mJ,
        ...linkQuantities(limit_mJ, false, target.kind), sent_mJ: 0, received_mJ: 0 } };
    enroll(site, terms.link, time);
    const row = store.post(site, 'grid_redeem', actor, time, expires, null, null, terms);
    return answer(store.activate(row.id, bank.owner, time, null, terms));
  }

  function settleLink(site, sample, round, row, used, occupancy, stopped, cache, scheduled) {
    const { time } = round, { sol } = sample, { energy } = cache;
    const pendingFunds = () => cache.pending ??= wallet.reservations(site, time);
    function accountEnergy(owner) {
      if (!energy.has(owner)) energy.set(owner, stage.bankEnergy(site, time, owner).get(owner) ?? 0);
      return energy;
    }
    function changeEnergy(owner, delta) {
      if (energy.has(owner)) energy.set(owner, addMoney(energy.get(owner), joules(delta)));
    }
    function clearFunds() {
      energy.clear();
      cache.pending = undefined;
    }
    function use(key, mJ) { used.set(key, (used.get(key) ?? 0) + mJ); }
    const { id } = row;
    if (stopped.has(id)) {
      store.stopGridLink(site, id, time, stopped.get(id));
      store.close(id);
      return;
    }
    try {
      const { expires, started, parent_id } = row, { link } = row.terms;
      const order = parent_id ? store.get(parent_id) : row;
      if (!order) return;
      const { kind, terms } = order;
      const orderId = order.id;
      if (expires <= time) round.expired.push(orderId);
      const stop = () => parent_id ? store.close(id) : closeOrder(store, stage, order, time);
      const saved = () => parent_id ? store.setTerms(id, row.terms) : store.setTerms(id, terms);
      const { seller, buyer, source, into, sent_mJ } = link;
      const par = kind === 'grid_redeem', buy = kind === 'energy', generated = source === 'surplus';
      const settling = !gridEnabled();
      const target = stage.gridEndpoint(site, into, time, settling);
      const bank = generated ? null : stage.gridEndpoint(site, source, time, settling);
      if (target?.owner !== buyer || buy && terms.credit_mJ_per_J !== undefined && target.kind !== 'bank' || !generated && (bank?.kind !== 'bank' || bank.owner !== seller)) {
        // A redemption the grid closes by its rules says why, as it leaves book "orders".
        if (par) store.closeGridLink(site, id, time, { code: 'endpoint_gone',
          reason: 'the source is no longer a bank of the debtor, or into no longer a bank or fabricator of yours on the grid',
          detail: { order_kind: kind, source, into, sent_J: joules(sent_mJ) } });
        store.close(id);
        return;
      }
      const from = Math.max(sample.time, started, link.through ?? 0);
      const end = Math.min(time, expires);
      if (end <= from) return;
      const capacity = (endPoint, id, ready = sample.time) => Math.min(
        Math.floor(endPoint.watts * stage.gridElapsed(site, Math.max(sample.time, ready), end)) -
          (used.get(id) ?? 0) - (occupancy.get(id) ?? 0),
        Math.floor(endPoint.watts * stage.gridElapsed(site, Math.max(from, ready), end)),
      );
      const span = stage.gridElapsed(site, from, end);
      const port = capacity(target, into, target.kind === 'fabricator' ? target.ready : undefined);
      const k = target.kind === 'bank' ? ECON.transfer_efficiency : 1;
      // With a floored receipt, a final millijoule can need more than one sent.
      const room = Math.ceil(target.room_mJ / k);
      const volume = terms.ordered_J === null ? Infinity : remainingEnergy(terms);
      let max = Math.floor(Math.min(port, room, link.limit_mJ - sent_mJ, volume));
      const targetReady = port > 0 && room > 0;
      let sourceReady;
      if (buy) {
        const reserved = stage.gridEnergyReserved(site, into, orderId);
        const wanted = Math.min(remainingEnergy(terms) - reserved, link.limit_mJ - link.received_mJ);
        const rawLeft = remainingGiven(terms);
        const unbooked = rawLeft === Infinity ? rawLeft : rawLeft - stage.gridEnergyReserved(site, into, orderId, 'given');
        max = Math.floor(Math.min(port, room, Math.ceil(wanted / k), unbooked));
      }
      let chunks, sourceWhy, socPaused = false;
      if (generated) {
        chunks = round.surplus[seller];
        const available = (chunk) => !link.surplus_base || from === sample.time ? chunk.mJ
          : Math.min(chunk.mJ, Math.max(0, chunk.net - (link.surplus_base[chunk.id] ?? 0)));
        const surplus = chunks?.reduce((sum, chunk) => sum + available(chunk), 0) ?? 0;
        sourceReady = surplus > 0;
        max = Math.min(max, surplus);
        chunks = chunks?.map((chunk) => ({ chunk, available_mJ: available(chunk) }));
      } else {
        const funds = wallet.funds(site, seller, time, { energy: accountEnergy(seller), pending: pendingFunds(), checkGrants: true });
        const port = capacity(bank, source);
        let budget = funds.spendable_J;
        if (par) {
          const pending = pendingFunds(), claimant = wallet.funds(site, buyer, time, { energy: accountEnergy(buyer), pending, checkGrants: true });
          budget = Math.min(-funds.title_J, claimant.title_J, claimant.spendable_J);
          if (budget <= 0) {
            // Title on both sides and nothing to spend means spendable balance is exhausted
            // (by open posting holds, active socket/power legs, or unsettled deposits).
            const exhausted = funds.title_J < 0 && claimant.title_J > 0;
            const postingHeld_mJ = exhausted ? store.held_mJ(site, buyer) : 0;
            const byPostings = exhausted && postingHeld_mJ > 0 && millis(claimant.spendable_J) + postingHeld_mJ > 0;
            store.closeGridLink(site, id, time, {
              code: !exhausted ? 'nothing_owed' : byPostings ? 'funds_held' : 'spendable_exhausted',
              reason: !exhausted ? 'title is netted across the whole site; the debtor no longer owes you on balance'
                : byPostings ? 'you are owed, but your spendable balance is exhausted by open posting holds: close a posting to free it'
                  : 'you are owed, but your spendable balance is exhausted by active holds or in-flight power reservations',
              detail: { order_kind: kind, source, into, sent_J: joules(sent_mJ), caller_title_J: claimant.title_J,
                debtor_title_J: funds.title_J, caller_spendable_J: claimant.spendable_J,
                ...(exhausted && { caller_held_J: claimant.held_J, caller_posting_held_J: joules(postingHeld_mJ) }) } });
            store.close(id);
            return;
          }
        }
        if (!par) {
          const commercial = commercialDischarge(bank, terms.price_mJ_per_J, used.get(commercialKey(source)) ?? 0);
          socPaused = commercial <= 0 && !bankPriceUnfillable(terms.price_mJ_per_J);
          max = Math.min(max, commercial);
        }
        sourceReady = Math.min(bank.free_mJ, port, millis(budget)) > 0 && !socPaused;
        if (par && !sourceReady) sourceWhy = bank.free_mJ <= 0 ? ['source_empty', 'the debtor\'s bank had no energy free to send']
          : port <= 0 ? ['source_port_busy', 'the debtor\'s bank port was in use for the whole round']
          : ['nothing_owed', 'the title still owed rounds to less than 1 mJ'];
        max = Math.min(max, bank.free_mJ, port, millis(budget));
      }
      const received = Math.floor(max * k);
      if (max > 0 && received > 0) {
        const before = buy ? terms.delivered_mJ : sent_mJ;
        const invoice = buy && energyInvoice(terms, max, received);
        if (buy && !invoice) throw new Error('grid fill exceeds order');
        const pricing = buy ? terms : linkInvoice(terms.price_mJ_per_J, link);
        const payment = buy ? invoice : powerInvoice(pricing, max, received);
        const { paid_J: J } = payment;
        const held = !par && energyHold(pricing);
        const nextHold = !par && energyHold({ ...pricing, ...energyProgress(payment) });
        if (!par) store.replaceHold(buy ? orderId : id, site, buyer, held, nextHold);
        const meter = [];
        if (chunks) {
          let left = max;
          for (const { chunk, available_mJ } of chunks) {
            const n = Math.min(left, available_mJ);
            if (!n) continue;
            for (const kind of ['grid_surplus', 'direct']) {
              meter.push({ site, sol, owner_id: seller, thing_id: chunk.id, kind, mJ: n, ms: 0 });
            }
            chunk.mJ -= n;
            chunk.net -= n;
            left -= n;
            if (!left) break;
          }
        }
        stage.gridTransfer(site, source, into, max, received, time, meter);
        if (bank) {
          if (!scheduled) adjust(round, seller, source, 'discharged', max);
          store.rentalBankFlow(source, -max, par ? buyer : null);
          changeEnergy(seller, -max);
        }
        if (target.kind === 'bank') changeEnergy(buyer, received);
        else {
          if (!scheduled) adjust(round, buyer, into, 'build', received);
          clearFunds();
        }
        econ.bookGrid(id, parent_id, { kind: 'grid', site, time, sol, from, order_id: orderId, bank: into, bank_owner: buyer,
          ...(parent_id && { link_id: id }), giver_owner: seller, source, into_kind: target.kind, par, order_kind: kind, price_mJ_per_J: terms.price_mJ_per_J,
          priced_from_mJ: before, rounding: 'floor', given_mJ: max, delivered_mJ: received, transfer_efficiency: k,
          ...(buy && { ordered_J: terms.ordered_J, order_progress: energyProgress(payment) }),
          ...(pricing.credit_mJ_per_J !== undefined && { credit_mJ_per_J: pricing.credit_mJ_per_J }),
          ...(!buy && !par && { hold_J: pricing.J }), price_J: J });
        if (bank) use(source, max);
        if (bank && !par) use(commercialKey(source), max);
        use(into, max);
        if (buy) Object.assign(terms, energyProgress(invoice));
        else terms.delivered_mJ += max;
        link.sent_mJ += max;
        link.received_mJ = (link.received_mJ ?? 0) + received;
        if (!buy) Object.assign(link, { paid_mJ: payment.paid_mJ, reserve_mJ: payment.reserve_mJ });
        if (!scheduled) {
          link.through = end;
          if (generated) link.surplus_base = Object.fromEntries(round.surplus[seller].map(({ id, net }) => [id, net]));
        } else delete link.surplus_base;
        const filled = buy ? energyDone(terms) : terms.ordered_J !== null && terms.delivered_mJ >= millis(terms.ordered_J);
        const linkFilled = (buy ? link.received_mJ : link.sent_mJ) === link.limit_mJ;
        delete link.idle_rounds;
        if (parent_id) store.setTerms(orderId, terms);
        if (filled) {
          if (!parent_id) store.setTerms(id, terms);
          closeOrder(store, stage, order, time);
          if (buy) clearFunds();
        } else if (linkFilled) {
          stop();
        } else {
          if (received >= target.room_mJ || held > 0 && !nextHold) econ.flushGrid(id);
          saved();
        }
      } else {
        econ.flushGridDue(id, time, !targetReady || !sourceReady);
        if (par && scheduled) {
          // A redemption closes when a scheduled round moves nothing; say why.
          const fab = target.kind === 'fabricator';
          const [code, reason] = !targetReady ? (room <= 0
            ? [fab ? 'into_not_building' : 'into_full', fab ? 'the fabricator had no build that needed energy' : 'the receiving bank was full']
            : ['into_port_busy', fab
              ? 'the fabricator\'s port was in use for the whole round: its owner\'s own banks and generators feed its build first'
              : 'the receiving bank\'s port was in use for the whole round'])
            : sourceWhy ?? ['rounds_to_nothing', 'what is left to send rounds to nothing at the receiving end'];
          store.closeGridLink(site, id, time, { code, reason: reason + '; a redemption closes when a round moves nothing', detail: {
            order_kind: kind, source, into, into_kind: target.kind, into_W: target.watts, into_free_J: joules(Math.max(0, port)),
            into_room_J: joules(Math.max(0, target.room_mJ)), source_free_J: joules(Math.max(0, bank.free_mJ)),
            sent_J: joules(sent_mJ), limit_sent_J: joules(link.limit_mJ) } });
          return stop();
        }
        if (!scheduled) {
          link.through = end;
          if (generated) link.surplus_base = Object.fromEntries((round.surplus[seller] ?? []).map(({ id, net }) => [id, net]));
          saved();
        } else if (parent_id && span > 0 && (buy ? targetReady && !socPaused : sourceReady)) {
          link.idle_rounds = (link.idle_rounds ?? 0) + 1;
          if (link.idle_rounds >= 3) stop();
          else saved();
        }
      }
    } catch (error) {
      // The world rolls this attempt back, then the next dated job replays
      // the same interval with the failed link stopped. Effects of a
      // half-written transfer never survive into the replay.
      throw new Error('grid link ' + id + ' refused: ' + error.message);
    }
  }

  const portKinds = new Set(['stored', 'store_loss', 'deposit', 'deposit_loss', 'discharged', 'build']);
  const adjustmentKey = (owner, id, kind) => owner + '|' + id + '|' + kind;
  function adjust(round, owner, id, kind, mJ) {
    const key = adjustmentKey(owner, id, kind);
    round.adjustments[key] = (round.adjustments[key] ?? 0) + mJ;
  }

  function netSurplus(rows) {
    const totals = Object.fromEntries(rows.filter(({ kind }) => kind === 'curtailed').map(({ thing_id, mJ }) => [thing_id, mJ]));
    for (const { kind, thing_id, mJ } of rows) if (kind === 'grid_surplus') totals[thing_id] = (totals[thing_id] ?? 0) - mJ;
    return totals;
  }

  function sampleOwner(sample, round, owner, rows, occupancy) {
    const before = sample.counters[owner] ?? [];
    const prior = new Map(before.map((row) => [flowKey(row), row.mJ]));
    const beginning = netSurplus(before), current = netSurplus(rows);
    round.surplus[owner] = Object.entries(current).map(([id, net]) => ({ id, net, mJ: Math.max(0, net - (beginning[id] ?? 0)) }));
    for (const row of rows) if (portKinds.has(row.kind)) {
      const { thing_id: id, kind } = row;
      const delta = row.mJ - (prior.get(flowKey(row)) ?? 0) - (sample.adjustments?.[adjustmentKey(owner, id, kind)] ?? 0);
      if (delta > 0) occupancy.set(id, (occupancy.get(id) ?? 0) + delta);
    }
  }

  function readOwner(site, round, owner, sol) {
    if (!stage.gridPowerIds) return counters(site, [owner], sol, round.time)[owner];
    round.sources ??= { ids: stage.gridPowerIds(site, owner), offset: 0, builds: [] };
    const { ids, offset, builds } = round.sources;
    if (offset < ids.length) {
      builds.push(...stage.settleGridPowerSource(site, ids[offset], round.time));
      round.sources.offset++;
      return;
    }
    delete round.sources;
    return counterRows(site, owner, sol, builds);
  }

  function finishRound(site, round, checkSockets) {
    if (checkSockets && stage.socketIds) {
      Object.assign(round, { phase: 'sockets', after: 0, sockets: stage.socketIds(site), owners: [] });
    } else completeRound(site, round);
  }

  function completeRound(site, round) {
    if (round.next) {
      store.setGridClock(site, round.next, { time: round.time, sol: marsTime(round.time).sol, counters: round.counters });
    } else store.clearGridClock(site);
    store.clearGridRound(site);
  }

  // The cursor, its port use and the meter/ledger updates for the slice are
  // committed together. No machine job can change the round's inputs between
  // slices. The clock is re-armed only after its final slice.
  function advanceRound(site, time, stopped, deadline, limit, checkSockets) {
    const sample = store.gridSample(site);
    let round = store.gridRound(site);
    if (!sample) return false;
    let work = 0;
    if (!round) {
      const links = store.gridParties(site);
      if (!links.length) {
        store.clearGridClock(site);
        return false;
      }
      round = { time, phase: 'sample', owners: owners(links), after: 0, occupied: [], used: sample.used ?? [], surplus: {}, expired: [] };
      work++;
    }
    const occupancy = new Map(round.occupied), used = new Map(round.used), cache = { energy: new Map() };
    while (work < limit && (!work || performance.now() < deadline)) {
      if (round.phase === 'sample') {
        const owner = round.owners[round.after];
        if (owner) {
          const rows = readOwner(site, round, owner, sample.sol);
          if (rows) {
            sampleOwner(sample, round, owner, rows, occupancy);
            round.after++;
          }
        } else Object.assign(round, { phase: 'flow', after: 0 });
      } else if (round.phase === 'flow') {
        const row = store.gridFirst(site, round.after);
        if (row) {
          settleLink(site, sample, round, row, used, occupancy, stopped, cache, true);
          round.after = row.id;
        } else Object.assign(round, { phase: 'expire', after: 0, expired: [...new Set(round.expired)] });
      } else if (round.phase === 'expire') {
        const id = round.expired[round.after++];
        if (id) {
          const order = store.get(id);
          if (order && order.expires <= round.time) closeOrder(store, stage, order, round.time);
        } else {
          const links = store.gridParties(site);
          Object.assign(round, { occupied: [], used: [], surplus: {}, expired: [] });
          if (!links.length) {
            finishRound(site, round, checkSockets);
            if (round.phase !== 'sockets') return false;
          } else Object.assign(round, {
            phase: 'arm', after: 0, owners: owners(links), counters: {},
            next: gridNextRound(round.time),
          });
        }
      } else if (round.phase === 'arm') {
        const owner = round.owners[round.after];
        const sol = marsTime(round.time).sol;
        if (owner) {
          const rows = readOwner(site, round, owner, sol);
          if (rows) {
            round.counters[owner] = rows;
            round.after++;
          }
        } else {
          finishRound(site, round, checkSockets);
          if (round.phase !== 'sockets') return false;
        }
      } else {
        const id = round.sockets[round.after++];
        if (id) stage.recheckSocket(id, round.time);
        else {
          completeRound(site, round);
          return false;
        }
      }
      work++;
    }
    if (round.phase === 'sample' || round.phase === 'flow' || round.phase === 'expire') {
      round.occupied = [...occupancy];
      round.used = [...used];
    }
    store.setGridRound(site, round);
    return true;
  }

  function step(site, time, deadline = Infinity, stopped = new Map()) {
    const pending = advanceRound(site, time, stopped, Math.min(deadline, performance.now() + GRID_BATCH.ms), GRID_BATCH.links, true);
    return { pending, socketsChecked: Boolean(stage.socketIds) };
  }

  return { reconcilePlots, sellerTerms, endpoint, linkOffer, redeem, reset, settleAssets, close, step };
}
