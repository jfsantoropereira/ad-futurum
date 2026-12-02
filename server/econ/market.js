import { makeBooks } from './books.js';
import { addMoney, joules, millis, money, quotePrice, showMoney } from './money.js';
import { marsTime, SOL_MS } from '../../shared/marstime.js';
import { thingId } from '../../shared/sim/program.js';
import { millijoules } from '../../shared/sim/state.js';
import { SITES } from '../input.js';
import { checkPlotPromise, heldDesign, ownedPlot, performance, placementBank, plotBundle, transferAssets } from './assets.js';
import { econActions, parcelId, recordId, refuse } from './writes.js';
import { makeWallet } from './wallet.js';
import { closeOrder, deliveryHold, deliveryTerms, energyDone, energyHold, energyTerms, invoice, remainingEnergy, remainingGiven, remainingVolume, settleDelivery, settleEnergy } from './delivery.js';
import { recommendedPrice } from './recommendation.js';
import { GRID_BATCH, gridEnabled, gridNextRound, makeGrid, postingLimit } from './grid.js';

const WEEK = Math.ceil(7 * SOL_MS);
const attachedWorlds = new WeakSet();
const whole = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const fields = (input, allowed) => {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    refuse(400, 'bad_input');
  }
};
function asset(thing, plot) {
  if (thingId(thing) && plot === undefined) return ['thing', thing];
  if (parcelId(plot) && thing === undefined) return ['plot', plot];
  return refuse(400, 'bad_input');
}
const rentalPrice = (rate, elapsed, maximum) => {
  // The Mars clock uses 1.0274912517 Earth days per sol.
  const numerator = BigInt(millis(rate)) * BigInt(elapsed) * 10000000000n;
  const denominator = 86400000n * 10274912517n;
  return Math.min(maximum, joules(Number(numerator / denominator)));
};

export function makeMarket({ econ, stage }) {
  const store = econ.market, { player, sameSite, owns, write, canSpend, wallet } = econActions({ econ, stage });
  const grid = makeGrid({ econ, stage, wallet, sameSite });
  const requireDeadlines = () => {
    if (!stage.wake || !attachedWorlds.has(stage)) refuse(503, 'market_unavailable');
  };
  function hasRoom(owner, site, time) {
    if (store.postingCount(owner, site, time) >= postingLimit(store, owner, site)) refuse(409, 'offer_limit');
  }
  const design = (id) => {
    const row = store.design(id) ?? refuse(404, 'design_not_found');
    return JSON.parse(row.stats_json);
  };
  const liveThing = (id, time) => stage.marketThing(id, time);
  const bank = ({ thing }) => placementBank(econ, thing);
  const working = (thing) => {
    if (thing.reason === 'books_error') refuse(409, 'books_error');
    if (heldDesign(thing)) refuse(409, 'invalid_design');
  };
  const members = (site, owner, plotId, time) => plotBundle(econ, stage, site, owner, plotId, time);
  function transferable(row, from, time) {
    const { id, site, asset_kind: kind, asset_id: key } = row;
    if (owns(from, kind, key) !== site) refuse(409, 'wrong_site');
    if (store.promised(kind, key, time, id)) refuse(409, 'asset_promised');
    if (kind === 'thing') return [liveThing(key, time)];
    return plotBundle(econ, stage, site, from, key, time, true);
  }
  const recommended = (row, time, things) => recommendedPrice(econ, {
    site: row.site, plot: row.asset_kind === 'plot' ? row.asset_id : undefined,
    design_id: row.kind === 'buy' ? row.terms.design_id : undefined,
    soil: row.kind === 'delivery' ? row.terms.soil : undefined,
    things: things ?? (row.asset_kind === 'plot' ? members(row.site, row.owner_id, row.asset_id, time)
      : row.asset_kind === 'thing' && row.kind !== 'delivery' ? [liveThing(row.asset_id, time)] : []),
  });
  function view(row, time) {
    const { terms, taker_id, due, ...offer } = row;
    let details = {};
    if (row.asset_kind === 'thing') {
      const { thing, state } = liveThing(row.asset_id, time);
      details = { name: thing.name, pos: state.pos, design_id: thing.design_id,
        ...(heldDesign(thing) && { reason: thing.reason }) };
    } else if (row.asset_kind === 'plot') {
      const plot = store.plots(row.owner_id, row.site).find(({ id }) => id === row.asset_id);
      if (plot) details.rect = plot.rect;
    }
    const links = row.kind === 'grid_redeem' ? [row] : row.kind === 'energy' || row.kind === 'energy_sell' ? store.offerLinks(row.id) : [];
    const wires = links.map(({ id, started, taker_id, terms }) => ({ id, started,
      taker_id: row.kind === 'grid_redeem' ? row.owner_id : taker_id, ...terms.link }));
    if (row.kind === 'energy') return showMoney({ ...offer, ...details, into: row.asset_id, J: terms.ordered_J,
      remaining_J: remainingEnergy(terms) / 1000, price_mJ_per_J: terms.price_mJ_per_J, held_J: energyHold(terms),
      links: wires }, ['J', 'remaining_J', 'held_J']);
    if (row.kind === 'grid_link') return { ...offer, ...details, taker_id, ...terms.link,
      price_mJ_per_J: terms.price_mJ_per_J };
    if (row.kind === 'energy_sell' || row.kind === 'grid_redeem') {
      return showMoney({ ...offer, ...details, source: terms.source ?? terms.link?.source, J: terms.ordered_J,
        remaining_J: terms.ordered_J === null ? null : remainingEnergy(terms) / 1000,
        price_mJ_per_J: terms.price_mJ_per_J, links: wires }, ['J', 'remaining_J']);
    }
    const recommendation = recommended(row, time);
    if (row.kind === 'delivery') return showMoney({ ...offer, ...details, bin: row.asset_id, soil: terms.soil, m3: terms.m3,
      remaining_m3: remainingVolume(terms), price_J_per_m3: terms.price_J_per_m3, held_J: deliveryHold(terms),
      recommended_J_per_m3: recommendation }, ['held_J']);
    const tradePrices = row.asset_kind === 'plot' ? { plot: row.asset_id } : { design_id: details.design_id ?? terms.design_id };
    return { ...offer, ...terms, ...details, recommended_J: recommendation, ...store.tradePrices(row.site, time, tradePrices),
      ...(row.kind === 'sell' || row.kind === 'buy' ? { side: row.kind }
        : row.kind === 'rent' ? { lessor_id: row.owner_id, renter_id: taker_id, returns_at: due }
          : { borrower_id: row.owner_id, lender_id: taker_id }) };
  }

  function change(row, from, to, items, time) {
    return transferAssets(econ, stage, grid, { site: row.site, from, owner: player(to), items, time,
      ...(row.asset_kind === 'plot' && { plot: row.asset_id, completing: row.id }) });
  }
  function moveTitle(row, time, kind, from, to, J, move) {
    return econ.transfer(time, row.site, kind, from, to, J, String(row.id), move);
  }
  function neutralBank(row, move, time, kind) {
    const { from, to, mJ } = move;
    const short = -wallet.funds(row.site, from, time, { checkGrants: true }).spendable_J;
    const J = kind === 'rent_bank' ? joules(mJ) : Math.max(0, short);
    wallet.canSpend(to, row.site, time, J);
    return moveTitle(row, time, kind, to, from, J, move);
  }
  function post(caller, input) {
    return write(caller, (owner, time) => {
      const { kind, site: requested, thing, plot, design_id, price_J, expires, price_J_per_sol, max_sols, deposit_J, pledge, J, repay_J, due } = input ?? {};
      const allowed = {
        sell: ['kind', 'site', 'thing', 'plot', 'price_J', 'expires'], buy: ['kind', 'site', 'design_id', 'price_J', 'expires'],
        rent: ['kind', 'site', 'thing', 'price_J_per_sol', 'max_sols', 'deposit_J'], loan: ['kind', 'site', 'pledge', 'J', 'repay_J', 'due'],
        delivery: ['kind', 'site', 'bin', 'soil', 'm3', 'price_J_per_m3', 'expires'],
        energy: ['kind', 'site', 'into', 'J', 'price_mJ_per_J', 'expires'],
        energy_sell: ['kind', 'site', 'source', 'J', 'price_mJ_per_J', 'expires'],
      };
      if (!Object.hasOwn(allowed, kind)) refuse(400, 'bad_input');
      fields(input, allowed[kind]);
      let site, key = null, type = null, terms, expiration = null;
      if (kind === 'sell' || kind === 'buy') {
        if (!whole(price_J) || !money(price_J) || !whole(expires, time + 1) || expires > time + WEEK) refuse(400, 'bad_input');
        expiration = expires;
      }
      if (kind === 'buy') {
        if (!SITES.includes(requested)) refuse(404, 'bad_site');
        if (typeof design_id !== 'string' || !/^[a-f0-9]{12}$/.test(design_id)) refuse(400, 'bad_input');
        site = requested;
        const stats = design(design_id);
        if (stats.kind === 'structure') refuse(409, 'wrong_design');
        terms = { design_id, price_J };
      } else if (kind === 'energy_sell') {
        terms = grid.sellerTerms(input, time);
        expiration = expires;
        if (terms.source === 'surplus') {
          if (!SITES.includes(requested)) refuse(404, 'bad_site');
          site = requested;
          if (!stage.gridHasGeneration(site, owner)) refuse(409, 'no_generation');
        } else {
          [type, key] = ['thing', terms.source];
          site = owns(owner, type, key);
          if (requested !== undefined && requested !== site) refuse(409, 'wrong_site');
          grid.endpoint(site, key, owner, time, true);
        }
      } else if (kind === 'delivery' || kind === 'energy') {
        if (kind === 'energy' && !gridEnabled()) refuse(409, 'grid_off');
        key = kind === 'energy' ? input.into : input.bin;
        if (!thingId(key)) refuse(400, 'bad_input');
        type = 'thing';
        site = owns(owner, type, key);
        if (requested !== undefined && requested !== site) refuse(409, 'wrong_site');
        const item = liveThing(key, time), { thing: bin } = item;
        working(bin);
        if (kind === 'energy') {
          const hasBank = bank(item);
          const endpoint = hasBank ? stage.gridEndpoint(site, key, time) : grid.endpoint(site, key, owner, time);
          const backed = hasBank && endpoint?.kind !== 'fabricator';
          terms = energyTerms({ ...input, bank: key }, time, backed);
        } else {
          if (bin.kind !== 'placement' || !bin.deployed || !(performance(econ, bin)?.hopper_m3 > 0)) refuse(409, 'not_a_bin');
          terms = deliveryTerms(input, time);
        }
        expiration = expires;
      } else {
        if (kind === 'loan') {
          fields(pledge, ['thing', 'plot']);
          if (!whole(J, 1) || !money(J) || !whole(repay_J, 1) || !money(repay_J) || !whole(due, time + 1)) refuse(400, 'bad_input');
          [type, key] = asset(pledge.thing, pledge.plot);
          terms = { J, repay_J, due };
          expiration = due;
        } else {
          [type, key] = asset(thing, plot);
          terms = { price_J };
        }
        site = owns(owner, type, key);
        if (requested !== undefined && requested !== site) refuse(409, 'wrong_site');
        const assets = transferable({ id: 0, site, asset_kind: type, asset_id: key }, owner, time);
        if ((kind === 'loan' || kind === 'rent') && type === 'thing') checkPlotPromise(store, owner, site, assets[0], time);
        if (kind === 'sell') {
          if (type === 'thing' && assets[0].thing.kind !== 'machine') refuse(409, 'sell_with_plot');
        }
        if (kind === 'rent') {
          if (type !== 'thing' || !whole(price_J_per_sol) || !whole(max_sols, 1) || !whole(deposit_J) ||
            !money(price_J_per_sol * max_sols + deposit_J) || !whole(time + Math.ceil(max_sols * SOL_MS))) refuse(400, 'bad_input');
          working(assets[0].thing);
          terms = { price_J_per_sol, max_sols, deposit_J };
        }
      }
      sameSite(owner, site);
      stage.chargePlanning(owner, site, time);
      store.prune(owner, time);
      hasRoom(owner, site, time);
      if (kind === 'buy' || kind === 'delivery' || kind === 'energy') {
        requireDeadlines();
        if (kind !== 'energy' || terms.credit_mJ_per_J === undefined || terms.J) {
          canSpend(owner, site, time, kind === 'buy' ? price_J : terms.J);
        }
      }
      const row = store.post(site, kind, owner, time, expiration, type, key, terms);
      if (kind === 'buy') store.hold(row.id, site, owner, price_J);
      if (kind === 'delivery' || kind === 'energy') store.hold(row.id, site, owner, terms.J);
      return view(row, time);
    });
  }

  function open(id, time) {
    const row = store.get(recordId(id)) ?? refuse(404, 'not_found');
    if (row.taker_id) refuse(409, 'contract_active');
    if (row.expires !== null && row.expires <= time) refuse(409, 'offer_expired');
    return row;
  }
  function take(caller, input, kinds) {
    return write(caller, (actor, time) => {
      fields(input, ['id', 'thing', 'sols', 'source', 'into', 'J', 'to_fraction']);

      const row = open(input.id, time), { owner_id: owner, kind, site, terms } = row;
      if (kinds && !kinds.includes(kind)) refuse(404, 'not_found');
      if (input.to_fraction !== undefined && (kind !== 'energy' || input.thing === undefined || input.source !== undefined))
        refuse(400, 'bad_input');
      if (actor === owner) refuse(409, 'self_transfer');
      sameSite(owner, site);
      if (kind === 'energy_sell' || kind === 'energy' && input.source !== undefined) {
        requireDeadlines();
        hasRoom(actor, site, time);
        sameSite(actor, site);
        stage.chargePlanning(actor, site, time);
        const link = grid.linkOffer(store.get(row.id) ?? refuse(409, 'offer_expired'), actor, input, time);
        return { ...view(store.get(row.id), time), link_id: link.id };

      }
      if (input.source !== undefined || input.into !== undefined || input.J !== undefined) refuse(400, 'bad_input');
      if (kind === 'delivery' || kind === 'energy') {
        if (!thingId(input.thing) || input.sols !== undefined) refuse(400, 'bad_input');
        working(liveThing(row.asset_id, time).thing);
        if (owns(actor, 'thing', input.thing) !== site) refuse(409, 'wrong_site');
        const seconds = Math.min(3600, Math.ceil((row.expires - time) / 1000));
        const action = kind === 'energy' ? { kind: 'discharge', to: row.asset_id, order: row.id,
          ...(input.to_fraction !== undefined && { to_fraction: input.to_fraction }) }
          : { kind: 'transfer', to: row.asset_id, seconds, order: row.id };
        const command = stage.command(player(actor), input.thing, action);
        return { id: row.id, ...command };
      }
      const buyPlot = kind === 'sell' && row.asset_kind === 'plot';
      if (!buyPlot) {
        sameSite(actor, site);
        stage.chargePlanning(actor, site, time);
      }
      if ((kind !== 'buy' && input.thing !== undefined) || (kind !== 'rent' && input.sols !== undefined)) refuse(400, 'bad_input');
      if (buyPlot) stage.checkMarketWrite(site, time);
      if (kind === 'rent' || kind === 'loan') {
        requireDeadlines();
        const list = transferable(row, owner, time);
        if (row.asset_kind === 'thing') checkPlotPromise(store, owner, site, list[0], time);
        if (kind === 'loan') {
          canSpend(actor, site, time, terms.J);
          const active = store.activate(row.id, actor, time, terms.due, terms);
          moveTitle(row, time, 'loan', actor, owner, terms.J);
          return view(active, time);
        }
        const { sols } = input;
        working(list[0].thing);
        if (!whole(sols, 1) || sols > terms.max_sols) refuse(400, 'bad_input');
        const due = time + Math.ceil(sols * SOL_MS);
        const J = terms.price_J_per_sol * sols + terms.deposit_J;
        if (!whole(J)) refuse(400, 'bad_input');
        canSpend(actor, site, time, J);
        store.hold(row.id, site, actor, J);
        const move = change(row, owner, actor, list, time);
        if (move.mJ) neutralBank(row, move, time, 'rent_bank');
        const active = store.activate(row.id, actor, time, due, { ...terms, sols, ...(bank(list[0]) && { opening_mJ: move.mJ, renter_mJ: 0 }) });
        return view(active, time);
      }
      const buyer = kind === 'buy' ? owner : actor, seller = kind === 'buy' ? actor : owner;
      let sale = row;
      if (kind === 'buy') {
        if (!thingId(input.thing)) refuse(400, 'bad_input');
        sale = { ...row, asset_kind: 'thing', asset_id: input.thing };
      }
      const list = transferable(sale, seller, time);
      if (kind === 'buy' && (list[0].thing.kind !== 'machine' || list[0].thing.design_id !== terms.design_id)) refuse(409, 'wrong_design');
      if (kind === 'buy' && store.release(row.id) !== terms.price_J) throw new Error('buy hold mismatch');
      canSpend(buyer, site, time, terms.price_J);
      const move = change(sale, seller, buyer, list, time);
      if (buyPlot) stage.chargePlanning(actor, site, time);
      const entry = moveTitle(row, time, 'trade', buyer, seller, terms.price_J, move);
      canSpend(seller, site, time, 0);
      const trade = { id: row.id, site, time, buyer_id: buyer, seller_id: seller, thing_ids: list.map(({ thing }) => thing.id),
        plot: buyPlot ? sale.asset_id : null, asset_id: sale.asset_id, price_J: terms.price_J,
        ...(!buyPlot && { design_id: list[0].thing.design_id }),
        recommended_J: recommended({ ...sale, kind: 'sell' }, time, list) };
      const taped = store.trade(entry, trade);
      store.close(row.id);
      return taped;
    });
  }

  function endRental(row, time) {
    const { owner_id: lessor, taker_id: renter, site, started, due, terms, asset_id: id } = row;
    const item = liveThing(id, time);
    if (owns(renter, 'thing', id) !== site) refuse(409, 'wrong_site');
    const move = change(row, renter, lessor, [item], time);
    const opening_mJ = store.get(row.id).terms.opening_mJ;
    const depositReturned = item.thing.kind === 'placement'
      ? !bank(item) || move.mJ - opening_mJ < 1_000_000_000
      : Boolean(ownedPlot(store, lessor, site, item.state.pos));
    if (move.mJ) neutralBank(row, move, time, 'rent_bank');
    // The original hold contains both the full term and the deposit.
    const held = store.release(row.id), maximum = terms.price_J_per_sol * terms.sols;
    if (held !== maximum + terms.deposit_J) throw new Error('rental hold mismatch');
    const price_J = rentalPrice(terms.price_J_per_sol, Math.max(0, Math.min(time, due) - started - (terms.paused_ms ?? 0)), maximum);
    const deposit_J = depositReturned ? 0 : terms.deposit_J;
    canSpend(renter, site, time, addMoney(price_J, deposit_J));
    const entry = moveTitle(row, time, 'rent', renter, lessor, addMoney(price_J, deposit_J));
    store.close(row.id);
    return showMoney({ id: row.id, price_J, deposit_J, entry: showMoney(entry, ['J']) }, ['price_J', 'deposit_J']);
  }
  function fire(id, time, due = time, deadline) {
    if (typeof id === 'string' && id.startsWith('grid:')) {
      const site = id.slice(5);
      if (due !== time) {
        if (store.gridDue(site) !== due) return;
        if (marsTime(due - 1).sol !== marsTime(time - 1).sol) {
          // The old interval's counters belong to a closed sol. Start a
          // fresh interval so a late sale cannot book energy in two sols.
          for (const row of store.gridLinks(site)) {
            if (row.expires <= time) closeOrder(store, stage, row, time);
          }
          return grid.reset(site, time);
        }
      }
      return grid.step(site, time, deadline);
    }
    const row = store.get(id);
    if (!row) return;
    if (['buy', 'delivery', 'energy', 'energy_sell', 'grid_redeem'].includes(row.kind) && row.expires === due) {
      return grid.close(row.site, row, time);
    }
    if (row.due !== due) {
      if (due !== time) return;
      throw new Error('market timer mismatch');
    }
    if (row.kind === 'rent') return endRental(row, time);
    if (row.kind !== 'loan' || !row.taker_id) throw new Error('unknown market timer');
    const { owner_id: borrower, taker_id: lender, site } = row;
    let list;
    if (row.asset_kind === 'plot') {
      if (owns(borrower, 'plot', row.asset_id) !== site) refuse(409, 'wrong_site');
      list = plotBundle(econ, stage, site, borrower, row.asset_id, time, true);
    } else {
      if (owns(borrower, 'thing', row.asset_id) !== site) refuse(409, 'wrong_site');
      list = [liveThing(row.asset_id, time)];
    }
    const move = change(row, borrower, lender, list, time);
    const entry = move.mJ && wallet.funds(site, borrower, time, { checkGrants: true }).spendable_J < 0
      ? neutralBank(row, move, time, 'default') : moveTitle(row, time, 'default', lender, borrower, 0, move);
    store.recordMoves(entry, list.map(({ thing }) => thing.id), row.asset_kind === 'plot' ? row.asset_id : null);
    store.close(id);
    return { id, defaulted: true };
  }
  function close(caller, input, kinds) {
    return write(caller, (actor, time) => {
      fields(input, ['id', 'action']);
      const row = store.get(recordId(input.id)) ?? refuse(404, 'not_found');
      if (kinds && !kinds.includes(row.kind) && !(row.kind === 'grid_link' && kinds.includes(row.terms.order_kind))) refuse(404, 'not_found');
      const { owner_id: owner, taker_id: taker, site, terms, due } = row;
      if (econ.plotSites(actor).includes(site)) stage.chargePlanning(actor, site, time);
      else stage.checkMarketWrite(site, time);
      if (input.action === 'cancel' && ['energy', 'energy_sell', 'grid_link', 'grid_redeem'].includes(row.kind)) {
        if (actor === owner || row.kind === 'grid_link' && actor === taker) {
          grid.close(site, row, time, { cancel: true });
          return { id: row.id, cancelled: true };
        }
        const links = store.offerLinks(row.id).filter(({ taker_id }) => taker_id === actor);
        if (links.length) {
          grid.close(site, row, time, { links, cancel: true });
          return { id: row.id, cancelled: true };
        }
      }
      if (input.action === 'cancel' && !taker && actor === owner) {
        closeOrder(store, stage, row, time);
        return { id: row.id, cancelled: true };
      }
      if (input.action === 'return' && row.kind === 'rent' && actor === taker && time <= due) return endRental(row, time);
      if (input.action === 'repay' && row.kind === 'loan' && taker && actor === owner && time <= due) {
            canSpend(actor, site, time, terms.repay_J);
        const entry = moveTitle(row, time, 'repay', actor, taker, terms.repay_J);
        store.close(row.id);
        return { id: row.id, entry };
      }
      return refuse(409, 'bad_contract_action');
    });
  }

  return {
    write: {
      post: (caller, input) => { const out = post(caller, input); stage.wake?.(); return out; },
      take: (...args) => { const out = take(...args); stage.wake?.(); return out; },
      close: (...args) => { const out = close(...args); stage.wake?.(); return out; },
      redeem: (caller, input) => {
        const out = write(caller, (actor, time) => {
          fields(input, ['site', 'source', 'into', 'J']);
          requireDeadlines();
          if (!SITES.includes(input.site)) refuse(404, 'bad_site');
          return view(grid.redeem(actor, input, time), time);
        });
        stage.wake?.();
        return out;
      },
      socket: (caller, input) => write(caller, (owner, time) => {
        fields(input, ['bank', 'price']);
        if (!thingId(input.bank) || (input.price !== null && !whole(input.price))) refuse(400, 'bad_input');
        const site = owns(owner, 'thing', input.bank);
        const item = liveThing(input.bank, time);
        if (input.price !== null) working(item.thing);
        if (!bank(item)) refuse(409, 'not_a_bank');
        sameSite(owner, site);
        stage.chargePlanning(owner, site, time);
        return store.setSocket(input.bank, site, owner, input.price);
      }),
    },
    viewSocket(row, time) {
      const { thing, state } = liveThing(row.bank, time);
      return { ...row, name: thing.name, pos: state.pos };
    },
    viewHolding(id, time) {
      const { thing, state } = liveThing(id, time);
      const { hopper_m3, reactor_W, solar_W } = performance(econ, thing) ?? {};
      return { id, kind: thing.kind, name: thing.name, design_id: thing.design_id, pos: state.pos,
        deployed: thing.deployed, bank: bank({ thing }), generator: (reactor_W ?? 0) > 0 || (solar_W ?? 0) > 0,
        ...((heldDesign(thing) || thing.reason === 'books_error') && { status: thing.status, reason: thing.reason }),
        ...(thing.frozen_bank && { frozen_bank: true }),
        ...(hopper_m3 > 0 && { hopper_m3 }),
        ...(bank({ thing }) && { bank_mJ: millijoules(state.battery_Wh), bank_J: Math.floor(3600 * state.battery_Wh) }),
        battery_Wh: state.battery_Wh, ...(Number.isFinite(state.load_m3) && { load_m3: state.load_m3 }),
        recommended_J: recommendedPrice(econ, { things: [{ thing }] }),
        ...store.tradePrices(thing.site, time, { design_id: thing.design_id }) };
    },
    view, fire, recoverGrid: grid.step,
    stopGrid(site, time, deadline) {
      if ((store.gridSample(site)?.time ?? Infinity) < time) {
        const result = grid.step(site, time, deadline);
        if (result.pending) return result;
      }
      const rows = store.powerAt(site, GRID_BATCH.links + 1);
      let done = 0;
      while (done < Math.min(rows.length, GRID_BATCH.links) && (!done || performance.now() < deadline)) {
        closeOrder(store, stage, rows[done++], time);
      }
      if (done < rows.length) return { pending: true };
      store.clearGridClock(site);
    },
    plotMembers(row, time) {
      return members(row.site, row.owner_id, row.asset_id, time)
        .filter(({ thing }) => !store.promised('thing', thing.id, time, row.id))
        .map(({ thing }) => thing.id);
    },
  };
}

export function makeMarketRuntime(econ) {
  let world, market, stopAt, books;
  const wallet = makeWallet(econ, () => world);
  function gridFailures(site, due) {
    const stopped = new Map();
    for (const failure of world?.deadlineFailures?.() ?? []) {
      if (failure.due !== due || (failure.id !== 'grid:' + site && !String(failure.id).startsWith('grid-retry:' + site + ':'))) continue;
      const match = /^grid link (\d+) refused: (.*)/s.exec(failure.error);
      if (match) stopped.set(Number(match[1]), match[2]);
    }
    return stopped;
  }
  return {
    rental: econ.market.rental,
    lessor: (id) => econ.market.rental(id)?.lessor_id ?? null,
    ownerChanged: (...args) => econ.market.closePowerAndDelivery(...args),
    attach(stage) {
      world = stage;
      market = makeMarket({ econ, stage });
      books = makeBooks(econ, stage);
      stopAt = gridEnabled() ? null : stage.time();
      attachedWorlds.add(stage);
      world.wake?.();
    },
    timers: {
      checkpoint: econ.market.gridCheckpoint,
      afterGrid: (_site, time) => gridNextRound(time),
      next(skip) {
        const marketTimer = econ.market.next(skip), maintenance = books?.next(skip);
        const ordinary = maintenance && (!marketTimer || maintenance.time < marketTimer.time) ? maintenance : marketTimer;
        let grid = econ.market.gridTick(skip);
        if (skip) {
          for (const { id, due } of world?.deadlineFailures?.() ?? []) {
            if (typeof id !== 'string' || !id.startsWith('grid:')) continue;
            const site = id.slice(5);
            if (econ.market.gridDue(site) !== due || grid && grid.time < due) continue;
            const failures = gridFailures(site, due);
            if (!failures.size) continue;
            const retry = 'grid-retry:' + site + ':' + failures.size;
            if (!skip(retry, due)) grid = { id: retry, time: due, continuation: Boolean(econ.market.gridRound(site)) };
          }
        }
        const next = grid && (!ordinary || grid.time <= ordinary.time) ? grid : ordinary;
        if (stopAt === null || stopAt === undefined || next?.time < stopAt || next?.continuation && next.time === stopAt) return next;
        const site = econ.market.powerSites().find((site) => !skip?.('grid-off:' + site, stopAt));
        return site ? { id: 'grid-off:' + site, time: stopAt } : next;
      },
      fire(id, time, due, deadline) {
        if (typeof id === 'string' && /^(books|recharges):/.test(id)) return books.fire(id, time, deadline, due);
        if (typeof id === 'string' && id.startsWith('grid-retry:')) {
          const [, site] = id.split(':');
          if (econ.market.gridDue(site) !== due) return;
          return market.recoverGrid(site, time, deadline, gridFailures(site, due));
        }
        if (typeof id === 'string' && id.startsWith('grid-off:')) return market.stopGrid(id.slice(9), time, deadline);
        return market.fire(id, time, due, deadline);
      },
    },
    bankFloor(owner, site, time) {
      if (!world?.enabled) return econ.owed(owner, site);
      if (owner === econ.founder() || owner === econ.publicOwner()) return 0;
      time ??= world.time();
      const pending = wallet.reservations(site, time).get(owner);
      const title = econ.title_mJ(site, owner) + (pending?.title ?? 0);
      const unpaidIncome = Math.max(0, (pending?.income ?? 0) - (pending?.storageUsed_mJ ?? 0));
      return joules(Math.max(0, econ.market.held_mJ(site, owner) + (pending?.pending ?? 0) - title + unpaidIncome +
        (pending?.unpaidDeposit_mJ ?? 0)));
    },
    socket(owner, source, time) {
      if (!world?.enabled || !source || heldDesign(source) || !placementBank(econ, source)) return null;
      const { id, site } = source, seller = source.owner?.id;
      if (!seller || [owner, econ.founder(), econ.publicOwner()].includes(seller) ||
        [econ.founder(), econ.publicOwner()].includes(owner)) return null;
      const listed = econ.market.socket(id, seller);
      if (!listed) return null;
      const { price } = listed, pending = wallet.reservations(site, time);
      const buyer = wallet.funds(site, owner, time, { pending, checkGrants: true });
      const sellerFunds = wallet.funds(site, seller, time, { pending, checkGrants: true });
      const uncommitted = sellerFunds.spendable_J;
      const payable = price ? Number(BigInt(Math.max(0, millis(buyer.spendable_J))) / BigInt(price)) : uncommitted;
      const budget_J = Math.floor(Math.min(uncommitted, payable));
      return whole(budget_J, 1) ? { budget_J, tag: { kind: 'socket', site, bank: id, from: owner, to: seller, price, budget_J } } : null;
    },
    delivery(giver, bin, time, orderId, soil) {
      const owner = bin?.owner?.id;
      if (!owner || owner === giver || heldDesign(bin) || bin.kind !== 'placement' || !bin.deployed ||
        [econ.founder(), econ.publicOwner()].some((id) => id === giver || id === owner)) return null;
      const orders = orderId === undefined ? econ.market.deliveryOrders(bin.id, time) : [econ.market.get(orderId)];
      const order = orders.find((row) => row?.kind === 'delivery' && row.site === bin.site && row.asset_id === bin.id &&
        row.owner_id === owner && time >= row.time && time <= row.expires && (!soil || invoice(row.terms, soil)));
      if (!order) return null;
      const m3 = remainingVolume(order.terms);
      return m3 > 0 ? { m3, expires: order.expires, tag: { kind: 'delivery', id: order.id, soil: order.terms.soil, seller: giver, m3 } } : null;
    },
    energyDelivery(giver, bank, time, orderId) {
      const buyer = bank?.owner?.id;
      if (!buyer || !giver || buyer === giver || heldDesign(bank) || !placementBank(econ, bank) ||
        [econ.founder(), econ.publicOwner()].some((id) => id === buyer || id === giver)) return null;
      const orders = orderId === undefined ? econ.market.deliveryOrders(bank.id, time, 'energy') : [econ.market.get(orderId)];
      const order = orders.find((row) => row?.kind === 'energy' && row.asset_id === bank.id && row.owner_id === buyer &&
        row.site === bank.site && time >= row.time && time < row.expires && !energyDone(row.terms) && remainingGiven(row.terms) > 0);
      if (!order) return null;
      return { remaining_mJ: remainingEnergy(order.terms), remainingGiven_mJ: remainingGiven(order.terms), expires: order.expires,
        tag: { kind: 'energy', id: order.id, buyer, seller: giver, price: order.terms.price_mJ_per_J } };
    },
    meter(rows, charges, deliveries, bankMoves) {
      econ.meter(rows, charges);
      const grid = rows.some(({ kind }) => kind === 'grid_sent');
      for (const { kind, thing_id, mJ } of rows) {
        if (mJ <= 0) continue;
        if (kind === 'stored' || kind === 'deposit' || kind === 'grid_in') econ.market.rentalBankFlow(thing_id, mJ);
        if (kind === 'discharged' && !grid) econ.market.rentalBankFlow(thing_id, -mJ);
      }
      for (const charge of charges ?? []) {
        const { tag, site, owner_id, source_id, t1, direct_mJ, discharged_mJ } = charge;
        if (tag == null) continue;
        const sent = direct_mJ + discharged_mJ;
        if (tag?.kind !== 'socket' || tag.site !== site || tag.from !== owner_id || tag.bank !== source_id ||
          !whole(tag.price) || !whole(tag.budget_J, 1) || !whole(sent) ||
          econ.thing(source_id)?.owner_id !== tag.to || Math.ceil(sent / 1000) > tag.budget_J) {
          throw new Error('invalid socket charge');
        }
        if (sent) econ.transfer(t1, site, 'socket', tag.from, tag.to, quotePrice(sent, tag.price), tag.bank);
      }
      for (const delivery of deliveries ?? []) {
        if (delivery.kind === 'energy') settleEnergy(econ, delivery, world);
        else settleDelivery(econ, delivery, world);
      }
      const touched = new Map();
      for (const move of bankMoves ?? []) {
        const { site, time, from, to, mJ, thing_id, rental } = move;
        if (!whole(mJ, 1) || !whole(time) || !thingId(thing_id) || econ.thing(thing_id)?.site !== site ||
          !econ.player(from) || !econ.player(to) || from === to) throw new Error('invalid bank recovery');
        // The recovered draw was metered for the old owner. Reconcile the
        // bank's physical move, plus the offsetting title on a rental return.
        econ.transfer(time, site, rental ? 'rent_bank' : 'bank_recovery', to, from, rental ? joules(mJ) : 0, thing_id, { from, to, mJ });
        if (!touched.has(site)) touched.set(site, new Map());
        touched.get(site).set(from, time).set(to, time);
      }
      for (const [site, owners] of touched) for (const [owner, time] of owners) wallet.canSpend(owner, site, time, 0);
      return true;
    },
  };
}
