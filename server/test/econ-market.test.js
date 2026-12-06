import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { marsTime, SOL_MS } from '../../shared/marstime.js';
import { chargeReading, MJ_PER_WH } from '../../shared/sim/state.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { makeEconWrites } from '../econ/writes.js';
import { makeDesign } from '../input.js';
import { EPOCH, harness, make, stockThing } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const site = 'jezero', MJ = 1_000_000;
const code = (status, message) => ({ status, message });
const sol = Math.ceil(SOL_MS);

async function colony(t, { sockets = false, onMeter, ...options } = {}) {
  let h, runtime, stage;
  h = await harness(t, {
    timers: { next: (skip) => runtime ? runtime.timers.next(skip) : h?.store?.econ.market.next(skip) ?? null,
      fire: (...args) => runtime.timers.fire(...args) },
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    socket: (...args) => runtime?.socket(...args) ?? null,
    lessor: (id) => runtime?.lessor(id) ?? null,
    delivery: (...args) => runtime?.delivery(...args) ?? null,
    meter(...args) {
      const recorded = runtime ? runtime.meter(...args) : h?.store.econ.meter(...args);
      onMeter?.(...args);
      return recorded;
    },
    ...options,
  });
  const people = ['Ada', 'Bo', 'Cora'].map((name) => h.player(name)), [a, b, c] = people;
  const plots = people.map((owner, i) => h.plot(owner, [180 * i, 300]));
  const rover = h.design('starter-buggy.json'), bank = h.design('battery-bank.json');
  const hopper = h.design('feed-bin.json');
  const addRover = (id, owner = a, pos = [0, 0]) => h.add(make(id, owner, rover, { pos, battery_Wh: rover.stats.perf.battery_Wh / 2 }));
  const addBank = (id, owner, J = 500 * MJ, pos = [0, 0]) => h.add(make(id, owner, bank, { pos, kind: 'placement', battery_Wh: J / 3600 }));
  const addBin = (id, owner, pos = [0, 300]) => h.add(make(id, owner, hopper, { pos, kind: 'placement' }));
  people.forEach((owner, i) => addBank('bank-' + i, owner, 500 * MJ, [100 * i, -70]));
  const econ = h.store.econ;
  runtime = makeMarketRuntime(econ);
  stage = h.world;
  const visiting = [];
  function chargeRows(leg, time) {
    const { incoming, loss, discharged } = chargeReading(leg, Math.min(time, leg.t1));
    const ms = Math.min(time, leg.t1) - leg.t0, { from, to, bank } = leg.power.tag;
    if (ms <= 0) return [];
    const base = { site, sol: marsTime(leg.t0).sol, ms };
    return [
      { ...base, kind: 'discharged', owner_id: to, thing_id: bank, mJ: discharged },
      { ...base, kind: 'charge_in', owner_id: from, thing_id: leg.thing_id, mJ: incoming },
      { ...base, kind: 'charge_loss', owner_id: from, thing_id: leg.thing_id, mJ: loss },
    ];
  }
  if (sockets) {
    // Only the integration with planned foreign legs is faked. Holds, titles,
    // SQLite, market writes and ownership otherwise use the real world.
    stage = {
      ...stage,
      powerLegs: (siteId, _time, owner) => siteId === site ? visiting.filter(({ power }) => !owner || power.tag.from === owner) : [],
      bankEnergy(siteId, time = h.time) {
        const energy = h.world.bankEnergy(siteId, time);
        const debit = new Map();
        for (const { site, kind, thing_id, owner_id, mJ } of econ.meterRows()) {
          if (site !== siteId || kind !== 'discharged' || !thing_id.startsWith('bank-')) continue;
          debit.set(owner_id, (debit.get(owner_id) ?? 0) + mJ);
        }
        for (const leg of visiting) if (leg.power.tag.site === siteId) {
          const owner = leg.power.tag.to, { discharged } = chargeReading(leg, Math.min(time, leg.t1));
          debit.set(owner, (debit.get(owner) ?? 0) + discharged);
        }
        for (const [owner, mJ] of debit) energy.set(owner, ((energy.get(owner) ?? 0) * 1000 - mJ) / 1000);
        return energy;
      },
      energyNow: (siteId, time) => [...h.world.energyNow(siteId, time), ...visiting.flatMap((leg) => siteId === site ? chargeRows(leg, time) : [])],
    };
  }
  runtime.attach(stage);
  async function reopen(time) {
    runtime = null;
    await h.open(time);
    runtime = makeMarketRuntime(h.store.econ);
    runtime.attach(h.world);
  }
  function grant(from, source, mJ) {
    const quote = runtime.socket(from.id, stage.get(source).thing, h.time);
    assert.ok(quote && quote.budget_J * 1000 >= mJ, JSON.stringify(quote));
    const leg = { kind: 'charge', thing_id: 'visitor-' + from.id, t0: h.time, t1: h.time + 1000,
      power: { source, generation_Wh: 0, storage_Wh: mJ / MJ_PER_WH, efficiency: 0.9, tag: quote.tag } };
    visiting.push(leg);
    return leg;
  }
  function finish(leg) {
    const { incoming, loss, direct, discharged } = chargeReading(leg, leg.t1);
    const { tag, source } = leg.power;
    h.time = leg.t1;
    stage.atomic(() => runtime.meter(chargeRows(leg, leg.t1), [{ site, thing_id: leg.thing_id, owner_id: tag.from,
      source_id: source, t0: leg.t0, t1: leg.t1, in_mJ: incoming, loss_mJ: loss, direct_mJ: direct, discharged_mJ: discharged, tag }]));
    visiting.splice(visiting.indexOf(leg), 1);
  }
  const storedThing = (id) => [...h.store.stage.things(site)].find((thing) => thing.id === id);
  const quote = (seller, bin) => runtime.delivery(seller.id, stage.get(bin).thing, h.time);
  function deliver(bin, seller, giver, soil, cost_mJ, tag = quote(seller, bin)?.tag) {
    // Fake the cross-owner soil seam. The physical bin, meter and titles
    // share the world's SQLite transaction.
    stage.atomic(() => {
      const item = storedThing(bin);
      h.store.stage.writeThing({ ...item, state: { ...item.state, soil: item.state.soil.map((m3, i) => m3 + soil[i]) } }, false);
      runtime.meter([], [], [{ site, time: h.time, giver_id: giver, giver_owner: seller.id, bin_id: bin,
        bin_owner: item.owner.id, soil, cost_mJ, tag }]);
    });
  }
  const market = makeMarket({ econ, stage }), write = market.write;
  const reads = makeEconReads({ econ, stage, market });
  const gifts = makeEconWrites({ econ, stage });
  const opts = { econ, world: stage };
  const audit = (extra = {}) => [...auditEconomy({ ...opts, ...extra })];
  const balance = (owner) => reads.balance(owner.id).balances[0];
  const post = (owner, kind, input) => write.post(owner, { kind, ...input });
  const take = (owner, record, input) => write.take(owner, { id: record.id, ...input });
  const close = (owner, record, action) => write.close(owner, { id: record.id, action });
  const sell = (owner, input) => post(owner, 'sell', { expires: h.time + sol, ...input });
  const buy = (owner, price_J, time = h.time + sol) => post(owner, 'buy', { site, design_id: rover.id, price_J, expires: time });
  return { h, stage, econ, runtime, people, a, b, c, plots, rover, bank, addRover, addBank, addBin, write, reads, gifts,
    post, take, close, sell, buy, audit, opts, balance, grant, finish, reopen, storedThing, quote, deliver };
}

function fabricationFixture(h, owner, pos) {
  const blueprint = makeDesign({ name: 'Test brick', kind: 'structure',
    parts: [{ type: 'box', material: 'concrete', size: [0.1, 0.1, 0.1] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, blueprint, true));
  const fab = h.design('fabricator.json');
  const maker = stockThing(make('fabricator', owner, fab, { kind: 'placement', pos, time: h.time, battery_Wh: 0 }),
    blueprint, { multiplier: 1, mJ: 500000 });
  h.add(maker);
  return { blueprint, fab, async build() {
    const product = () => h.world.near(site, pos, 64).things.find(({ thing }) => thing.design_id === blueprint.id)?.thing;
    h.world.command(owner, maker.id, { kind: 'build', design_id: blueprint.id });
    await h.until(product, 180000, 1000);
    const built = product();
    assert.ok(built, JSON.stringify(h.world.get(maker.id)));
    const draw = [...h.store.econ.meterRows()].filter(({ kind, thing_id }) => kind === 'build' && thing_id === maker.id)
      .reduce((sum, { mJ }) => sum + mJ, 0);
    assert.equal(draw, Math.round(blueprint.stats.cost_J * 1000));
    assert.equal(built.embodied_mJ, draw + 500000);
    return built;
  } };
}

async function holdDesigns(h, reopen, ids) {
  h.close();
  const db = new DatabaseSync(h.dir + '/adf.db');
  try {
    const invalidate = db.prepare('UPDATE design_stats SET stats_json = ? WHERE design_id = ?');
    for (const id of ids) invalidate.run('{"ok":false,"errors":["fixture"]}', id);
  } finally {
    db.close();
  }
  await reopen();
}

test('holds block pay and other takes, and a buy hold is paid, cancelled or released at expiry', async (t) => {
  const { h, econ, runtime, a, b, c, rover, addRover, gifts, buy, sell, take, close, reads, balance, audit } = await colony(t);
  addRover('sale', b);
  addRover('other', c, [50, 0]);
  const wanted = buy(a, 480 * MJ);
  assert.equal(wanted.recommended_J, rover.stats.cost_J);
  assert.deepEqual([balance(a).held_J, balance(a).available_J], [480 * MJ, 20 * MJ]);
  assert.throws(() => gifts.pay(a, { site, to: b.id, J: 21 * MJ }), code(409, 'insufficient_balance'));
  assert.throws(() => buy(a, 21 * MJ), code(409, 'insufficient_balance'));
  const outright = sell(c, { thing: 'other', price_J: 21 * MJ });
  assert.throws(() => take(a, outright), code(409, 'insufficient_balance'));
  assert.throws(() => take(b, wanted, { thing: 'other' }), code(403, 'not_owner'));
  const trade = take(b, wanted, { thing: 'sale' });
  assert.deepEqual([trade.price_J, h.world.get('sale').thing.owner.id], [480 * MJ, a.id]);
  assert.equal(balance(a).held_J, 0);
  assert.deepEqual(reads.market(site, 'trades').trades, [{ ...trade, buyer_name: a.name, seller_name: b.name }]);
  assert.equal(econ.market.holds().length, 0);
  const cancelled = buy(a, 15 * MJ);
  close(a, cancelled, 'cancel');
  assert.equal(balance(a).available_J, 20 * MJ);
  const expired = buy(a, 15 * MJ, h.time + 10);
  assert.deepEqual({ ...runtime.timers.next() }, { id: expired.id, time: expired.expires });
  await h.at(expired.expires);
  assert.match(runtime.timers.next().id, /^(books|recharges):/);
  assert.equal(balance(a).held_J, 0);
  assert.throws(() => take(b, expired, { thing: 'sale' }), code(404, 'not_found'));
  assert.deepEqual(audit(), []);
});

test('market reads show design sale prices and exclude sales that round-trip by trade or gift', async (t) => {
  const { h, a, b, c, econ, rover, addRover, sell, buy, take, post, reads, gifts, audit } = await colony(t);
  addRover('sold', a);
  addRover('bought', b, [30, 0]);
  addRover('washed', a, [60, 0]);
  addRover('clean', c, [90, 0]);
  const first = take(b, sell(a, { thing: 'sold', price_J: 2 }));
  const bid = buy(a, 3);
  const second = take(b, bid, { thing: 'bought' });
  const wash = take(b, sell(a, { thing: 'washed', price_J: 499 * MJ }));
  assert.deepEqual([first, second, wash].map(({ pair_trades_10_sols, round_trip }) =>
    [pair_trades_10_sols, round_trip]), [[1, false], [2, false], [3, false]]);
  assert.equal(wash.design_id, rover.id);
  assert.equal(gifts.pay(a, { to: b.id, site, J: wash.price_J }).J, wash.price_J);
  const gift = gifts.give(b, { to: a.id, thing: 'washed' });
  const record = econ.market.recordMoves;
  econ.market.recordMoves = (...args) => {
    record(...args);
    assert.equal(econ.market.trades(site, Number.MAX_SAFE_INTEGER, 1)[0].round_trip, true);
    throw new Error('after marking the sale');
  };
  assert.throws(() => gifts.accept(a, { id: gift.id }), /after marking the sale/);
  assert.equal(reads.market(site, 'trades').trades[0].round_trip, false);
  assert.equal(h.world.marketThing('washed').thing.owner.id, b.id);
  econ.market.recordMoves = record;
  gifts.accept(a, { id: gift.id });

  const fields = ({ last_trade_J, median_trade_J_10_sols, trades_10_sols }) =>
    [last_trade_J, median_trade_J_10_sols, trades_10_sols];
  const observed = [3, 2.5, 2];
  assert.deepEqual(fields(bid), [2, 2, 1]);
  assert.deepEqual(fields(reads.market(site, 'holdings', undefined, a).holdings.find(({ id }) => id === 'washed')), observed);
  assert.deepEqual(fields(sell(a, { thing: 'bought', price_J: 0 })), observed);
  assert.deepEqual(fields(buy(c, 0)), observed);
  assert.deepEqual(fields(post(b, 'rent', { thing: 'sold', price_J_per_sol: 0, max_sols: 1, deposit_J: 0 })), observed);
  assert.deepEqual(fields(post(c, 'loan', { pledge: { thing: 'clean' }, J: 1, repay_J: 2, due: h.time + 10000 })), observed);
  assert.deepEqual(fields(econ.market.tradePrices('korolev', h.time, { design_id: rover.id })), [null, null, 0]);
  const returned = take(b, sell(a, { thing: 'washed', price_J: 20 * MJ }));
  assert.deepEqual([returned.round_trip, returned.pair_trades_10_sols], [true, 4]);
  const last = econ.market.tradePrices(site, h.time, { design_id: rover.id });
  assert.deepEqual([last.last_trade_J, last.latest_trade_J], [3, 20 * MJ]);
  const tape = reads.market(site, 'trades').trades;
  assert.deepEqual(tape.map(({ round_trip, pair_trades_10_sols }) => [round_trip, pair_trades_10_sols]),
    [[true, 4], [true, 3], [false, 2], [false, 1]]);
  assert.deepEqual(reads.market(site, 'trades', returned.seq).trades, tape.slice(1));

  const end = h.time + Math.floor(10 * SOL_MS);
  await h.at(end);
  const prices = () => fields(econ.market.tradePrices(site, h.time, { design_id: rover.id }));
  assert.deepEqual(prices(), observed);
  await h.at(end + 1);
  assert.deepEqual(prices(), [3, null, 0]);
  const lateReturn = take(b, sell(a, { thing: 'bought', price_J: 0 }));
  assert.deepEqual([lateReturn.round_trip, lateReturn.pair_trades_10_sols], [false, 1]);
  assert.deepEqual(prices(), [0, 0, 1]);
  assert.deepEqual(audit(), []);
});

test('plot price history uses its own sales and excludes a sale returned by foreclosure', async (t) => {
  const { h, a, b, c, plots, rover, addRover, sell, take, post, reads, econ, audit } = await colony(t);
  addRover('bundled', a, [0, 300]);
  addRover('comparable', c, [360, 300]);
  const firstPlot = sell(a, { plot: plots[0].id, price_J: 12 });
  assert.equal(firstPlot.last_trade_J, null);
  take(b, firstPlot);
  const anotherPlot = sell(c, { plot: plots[2].id, price_J: 90 });
  assert.equal(anotherPlot.last_trade_J, null);
  take(a, anotherPlot);
  assert.equal(econ.market.tradePrices(site, h.time, { design_id: rover.id }).last_trade_J, null);
  const pledge = post(b, 'loan', { pledge: { plot: plots[0].id }, J: 1, repay_J: 2, due: h.time + 10000 });
  assert.equal(pledge.last_trade_J, 12);
  assert.equal(pledge.trades_10_sols, undefined);
  take(a, pledge);
  await h.at(pledge.due);
  assert.deepEqual(reads.market(site, 'trades').trades.map(({ plot, round_trip }) => [plot, round_trip]),
    [[plots[2].id, false], [plots[0].id, true]]);
  assert.equal(sell(a, { plot: plots[0].id, price_J: 50 }).last_trade_J, null);
  assert.equal(sell(a, { plot: plots[2].id, price_J: 50 }).last_trade_J, 90);
  assert.deepEqual(audit(), []);
});

test('a plot purchase grants slots and the previous owner loses theirs immediately', async (t) => {
  legacyMarketRules(t);
  const { h, a, plots, buy, close, sell, take, post, addBank, reads } = await colony(t);
  const unlanded = h.player('Newplot');
  const slots = (owner) => reads.market(site, 'holdings', undefined, owner).slots;
  const plotless = { links: { used: 0, limit: 0 }, postings: { used: 0, limit: 0 } };
  assert.deepEqual(slots(unlanded), plotless);
  addBank('plot-slot-bank', a, 28 * MJ, [10, 300]);
  const offers = Array.from({ length: 16 }, () => buy(a, 0));
  assert.throws(() => buy(a, 0), code(409, 'offer_limit'));
  close(a, offers[0], 'cancel');
  take(unlanded, sell(a, { plot: plots[0].id, price_J: 0 }));
  assert.ok(post(unlanded, 'energy_sell', { source: 'plot-slot-bank', J: MJ,
    price_mJ_per_J: 0, expires: h.time + 60000 }));
  assert.deepEqual(slots(a), plotless);
  assert.deepEqual(slots(unlanded), { links: { used: 0, limit: 8 }, postings: { used: 1, limit: 16 } });
});

test('a plot sells with its current contents and bank energy, including to a buyer with no plot there', async (t) => {
  const { h, a, b, c, plots, rover, bank, addRover, addBank, sell, take, gifts, reads, balance, audit, opts } = await colony(t);
  addRover('parked', a, [0, 300]);
  addBank('plot-bank', a, 10 * MJ, [10, 300]);
  addRover('outside', a, [100, 100]);
  const pending = gifts.give(a, { thing: 'parked', to: c.id });
  const gavePlot = gifts.give(b, { plot: plots[1].id, to: c.id });
  gifts.accept(c, { id: gavePlot.id });
  assert.equal(h.world.land.mine(b).parcels.length, 0);
  assert.throws(() => sell(a, { thing: 'plot-bank', price_J: 1 }), code(409, 'sell_with_plot'));
  const listing = sell(a, { plot: plots[0].id, price_J: 20 * MJ });
  assert.equal(listing.recommended_J, bank.stats.cost_J);
  addRover('arrived', a, [24, 300]);
  assert.equal(reads.market(site, 'offers').offers[0].recommended_J, rover.stats.cost_J + bank.stats.cost_J);
  const mark = markEconomy(opts), sold = take(b, listing);
  assert.deepEqual(sold.thing_ids, ['arrived', 'plot-bank']);
  assert.equal(h.world.get('outside').thing.owner.id, a.id);
  assert.equal(h.world.get('parked').thing.owner.id, a.id);
  assert.equal(h.world.land.mine(b).parcels[0].id, plots[0].id);
  assert.equal(balance(a).balance_J, 520 * MJ);
  assert.equal(balance(b).balance_J, 490 * MJ);
  assert.deepEqual(audit({ since: mark }), []);
  gifts.decline(c, { id: pending.id });
});

test('a plot sale carries a frozen bank and its energy without offering live services', async (t) => {
  legacyMarketRules(t);
  const { h, a, b, c, plots, post, write, reopen, addBin } = await colony(t);
  const storage = h.design('battery-bank.json', (input) => { input.name = 'Frozen bank'; });
  const fabricator = h.design('fabricator.json');
  h.add(make('frozen-bank', a, storage, { kind: 'placement', pos: [25, 300], battery_Wh: 10 * MJ / 3600 }),
    make('frozen-fab', a, fabricator, { kind: 'placement', pos: [-20, 300] }));
  addBin('frozen-bin', a, [0, 320]);
  const rental = post(a, 'rent', { thing: 'frozen-bank', price_J_per_sol: 10, max_sols: 1, deposit_J: 0 });
  const order = post(a, 'delivery', { bin: 'frozen-bin', soil: 'any', m3: 1, price_J_per_m3: 5, expires: h.time + 60000 });
  write.socket(a, { bank: 'frozen-bank', price: 800 });
  const hopperId = h.world.get('frozen-bin').thing.design_id;
  await holdDesigns(h, reopen, [storage.id, fabricator.id, hopperId]);

  const stage = h.world, { econ } = h.store, market = makeMarket({ econ, stage });
  const reads = makeEconReads({ econ, stage, market });
  const gifts = makeEconWrites({ econ, stage });
  const opts = { econ, world: stage }, mark = markEconomy(opts);
  const balance = (owner) => reads.balance(owner.id).balances[0].balance_J;
  const held = reads.market(site, 'holdings', undefined, a).holdings.find(({ id }) => id === 'frozen-bank');
  assert.deepEqual([held.status, held.reason, held.bank, held.frozen_bank, held.recommended_J],
    ['stopped', 'invalid_design', true, true, null]);
  for (const book of ['sockets', 'orders', 'rentals']) assert.deepEqual(reads.market(site, book)[book], []);
  assert.throws(() => market.write.socket(a, { bank: 'frozen-bank', price: 0 }), code(409, 'invalid_design'));
  assert.throws(() => market.write.take(b, { id: rental.id, sols: 1 }), code(409, 'invalid_design'));
  assert.throws(() => market.write.post(a, { kind: 'rent', thing: 'frozen-fab', price_J_per_sol: 10, max_sols: 1, deposit_J: 0 }),
    code(409, 'invalid_design'));
  const { expires } = order;
  assert.throws(() => market.write.post(a, { kind: 'delivery', bin: 'frozen-bin', soil: 'any', m3: 1, price_J_per_m3: 5, expires }),
    code(409, 'invalid_design'));
  assert.throws(() => stage.command(a, 'frozen-fab', { kind: 'build', design_id: storage.id }), code(409, 'invalid_design'));
  for (const { id } of [rental, order]) market.write.close(a, { id, action: 'cancel' });
  gifts.pay(a, { site, to: c.id, J: 7 * MJ });
  assert.deepEqual([balance(a), balance(b), balance(c)], [503 * MJ, 500 * MJ, 507 * MJ]);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark })], []);
  const sale = market.write.post(a, { kind: 'sell', plot: plots[0].id, price_J: 20 * MJ, expires });
  assert.equal(sale.recommended_J, null);
  const trade = market.write.take(b, { id: sale.id });
  assert.deepEqual(trade.thing_ids, ['frozen-bank', 'frozen-bin', 'frozen-fab']);
  const { thing, state } = stage.marketThing('frozen-bank');
  assert.deepEqual([thing.owner.id, thing.reason, thing.frozen_bank, state.battery_Wh],
    [b.id, 'invalid_design', true, held.battery_Wh]);
  assert.deepEqual([balance(a), balance(b), balance(c)], [513 * MJ, 490 * MJ, 507 * MJ]);
  assert.deepEqual([a, b, c].map(({ id }) => econ.title(site, id)), [13 * MJ, -20 * MJ, 7 * MJ]);
  const entry = [...econ.ledger()].at(-1);
  assert.deepEqual([entry.bank_mJ, entry.bank_from, entry.bank_to], [10 * MJ * 1000, a.id, b.id]);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark })], []);

  const pledge = market.write.post(b, { kind: 'loan', pledge: { thing: 'frozen-bank' }, J: MJ, repay_J: 2 * MJ, due: h.time + 10000 });
  market.write.take(c, { id: pledge.id });
  await h.at(pledge.due);
  const foreclosure = [...econ.ledger()].at(-1);
  assert.deepEqual([foreclosure.kind, foreclosure.bank_mJ, foreclosure.bank_from, foreclosure.bank_to],
    ['default', entry.bank_mJ, b.id, c.id]);
  const gift = gifts.give(c, { thing: 'frozen-bank', to: b.id });
  gifts.accept(b, { id: gift.id });
  const given = [...econ.ledger()].at(-1);
  assert.deepEqual([given.kind, given.bank_mJ, stage.marketThing('frozen-bank').thing.owner.id], ['give', entry.bank_mJ, b.id]);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark })], []);
});

test('a bank held during a rental keeps its energy and returns at the deadline', async (t) => {
  const { h, a, b, post, take, reopen } = await colony(t);
  const storage = h.design('battery-bank.json', (input) => { input.name = 'Rented bank'; });
  h.add(make('rented-bank', a, storage, { kind: 'placement', pos: [25, 300], battery_Wh: 10 * MJ / 3600 }));
  const rental = post(a, 'rent', { thing: 'rented-bank', price_J_per_sol: 0, max_sols: 1, deposit_J: 0 });
  const { returns_at } = take(b, rental, { sols: 1 });
  await holdDesigns(h, reopen, [storage.id]);
  const { econ } = h.store, world = h.world, opts = { econ, world }, mark = markEconomy(opts);
  assert.equal(world.marketThing('rented-bank').thing.frozen_bank, true);
  await h.at(returns_at);
  assert.equal(econ.market.rental('rented-bank'), undefined);
  const { thing, state } = world.marketThing('rented-bank');
  assert.deepEqual([thing.owner.id, thing.reason, state.battery_Wh], [a.id, 'invalid_design', 10 * MJ / 3600]);
  assert.deepEqual([econ.title(site, a.id), econ.title(site, b.id)], [0, 0]);
  const entry = [...econ.ledger()].findLast(({ kind }) => kind === 'rent_bank');
  assert.deepEqual([entry.kind, entry.bank_mJ, entry.bank_from, entry.bank_to], ['rent_bank', 10 * MJ * 1000, b.id, a.id]);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark })], []);
});

for (const reason of ['invalid_design', 'books_error']) {
  for (const [kind, asset] of [['rental', 'machine'], ['rental', 'bank'], ['loan', 'machine'], ['loan', 'bank'], ['loan', 'plot']]) {
    test(`a ${kind} deadline retitles a held ${asset} (${reason})`, async (t) => {
      t.mock.method(console, 'error', () => {});
      let poison = reason === 'books_error';
      const { h, a, b, c, plots, post, take, reopen } = await colony(t, {
        onMeter(_rows, charges) {
          if (poison && charges?.some(({ thing_id }) => thing_id === 'held-machine')) {
            throw new Error('refused charge');
          }
        },
      });
      const rent = kind === 'rental', living = rent ? b : a, recipient = rent ? a : c, centre = rent ? 180 : 0;
      const machine = h.design('starter-digger.json'), bank = h.design('battery-bank.json', (d) => { d.name = 'Collateral bank'; });
      const rover = make('held-machine', rent && asset === 'bank' ? b : a, machine, { pos: [centre + 32, 300], battery_Wh: 20 });
      const source = make('held-bank', rent && asset === 'machine' ? b : a, bank,
        { kind: 'placement', pos: [centre + 25, 300], battery_Wh: 10 * MJ / 3600 });
      rover.state.soil = [0, 0.125];
      rover.soil_mJ = 1234;
      h.add(rover, source);
      const id = asset === 'bank' ? source.id : rover.id;
      const contract = rent
        ? take(b, post(a, 'rent', { thing: id, price_J_per_sol: 10, max_sols: 1, deposit_J: 20 }), { sols: 1 })
        : take(c, post(a, 'loan', { pledge: asset === 'plot' ? { plot: plots[0].id } : { thing: id },
          J: MJ, repay_J: 2 * MJ, due: h.time + 600000 }));
      const due = rent ? contract.returns_at : h.store.econ.market.get(contract.id).due;
      const booked = asset !== 'machine' && post(living, 'energy', {
        into: source.id, J: MJ, price_mJ_per_J: 1000, expires: due + 300000,
      });
      const hold = () => booked && h.store.econ.market.holds().find(({ ref }) => ref === booked.id);
      const escrow = hold();
      if (reason === 'invalid_design') {
        await holdDesigns(h, reopen, [machine.id, bank.id]);
      } else {
        h.world.command(living, rover.id, { kind: 'charge', source: source.id, to_fraction: 0.5 });
        await h.until(() => h.world.get(rover.id).state.activity === 'charge', 30000, 100);
        const leg = h.world.get(rover.id).thing.current;
        assert.equal(leg.kind, 'charge');
        for (let retry = 0; retry < 3; retry++) await assert.rejects(h.at(leg.t1), { code: 'WORLD_METER_WRITE' });
        await h.at(leg.t1);
      }
      const moved = asset === 'plot' ? [rover.id, source.id] : [id];
      const before = moved.map((id) => h.world.get(id));
      assert.ok(before.every(({ thing }) => thing.reason === reason));
      const mark = markEconomy({ econ: h.store.econ, world: h.world });
      await h.at(due);
      assert.equal(h.store.econ.market.get(contract.id), undefined);
      assert.deepEqual(hold(), asset === 'plot' ? undefined : escrow);
      const inspect = (reopened = false) => {
        for (const previous of before) {
          const current = h.world.get(previous.thing.id);
          assert.equal(current.thing.owner.id, recipient.id);
          assert.equal(current.thing.soil_mJ, previous.thing.soil_mJ);
          if (reopened && reason === 'books_error') {
            assert.equal(current.thing.reason, null);
            if (current.thing.kind === 'machine') assert.ok(current.state.battery_Wh > previous.state.battery_Wh, 'recovery settled the held charge');
            else assert.ok(current.state.battery_Wh < previous.state.battery_Wh, 'recovery settled the held bank draw');
            assert.deepEqual({ ...current.state, battery_Wh: previous.state.battery_Wh }, previous.state);
          } else {
            assert.equal(current.thing.reason, reason);
            assert.deepEqual(current.state, previous.state);
          }
          assert.deepEqual(current.thing.plan, []);
        }
        assert.deepEqual(h.world.deadlineFailures(), []);
      };
      inspect();
      if (asset === 'plot') assert.ok(h.world.land.mine(recipient).parcels.some(({ id }) => id === plots[0].id));
      const entries = [...h.store.econ.ledger()].filter(({ kind }) => kind === 'default' || kind === 'rent' || kind === 'rent_bank');
      assert.ok(entries.some(({ time }) => time === due));
      const violations = [...auditEconomy({ econ: h.store.econ, world: h.world, since: mark })];
      assert.deepEqual(violations.filter(({ check }) => check !== 'books_error'), []);
      h.close();
      poison = false;
      await reopen(due);
      await h.at();
      assert.deepEqual(hold(), asset === 'plot' ? undefined : escrow);
      inspect(true);
    });
  }
}

test('rent holds the full terms, returns early with a proportional price, and forfeits an off-plot deposit at term', async (t) => {
  const { h, a, b, addRover, post, take, close, gifts, reads, balance, audit, runtime } = await colony(t);
  addRover('home', a, [0, 300]);
  addRover('away', a, [40, 0]);
  const rent = (thing) => post(a, 'rent', { thing, price_J_per_sol: 3 * MJ, max_sols: 2, deposit_J: MJ });
  const first = rent('home');
  assert.throws(() => take(b, first, { sols: 1.25 }), code(400, 'bad_input'));
  const active = take(b, first, { sols: 2 });
  assert.equal(runtime.lessor('home'), a.id);
  assert.equal(runtime.lessor('away'), null);
  const row = reads.market(site, 'rentals').rentals[0];
  assert.equal(row.lessor_id, a.id);
  assert.equal(row.returns_at, active.returns_at);
  assert.equal(balance(b).held_J, 7 * MJ);
  assert.throws(() => gifts.give(b, { thing: 'home', to: a.id }), code(409, 'asset_promised'));
  await h.at(h.time + 20000);
  const early = close(b, first, 'return');
  assert.equal(early.price_mJ, Math.floor(3 * MJ * 20000 * 1000 / SOL_MS));
  assert.equal(early.deposit_J, 0);
  assert.equal(h.world.get('home').thing.owner.id, a.id);
  assert.equal(runtime.lessor('home'), null);
  const second = take(b, rent('away'), { sols: 1 });
  await h.at(second.returns_at);
  assert.match(runtime.timers.next().id, /^(books|recharges):/);
  assert.equal(balance(b).held_J, 0);
  assert.equal(balance(a).balance_J, 504 * MJ + early.price_J);
  assert.equal(h.world.get('away').thing.owner.id, a.id);
  assert.deepEqual(audit(), []);
});

test('renting a bank moves physical energy and compensating title in both directions', async (t) => {
  const { a, b, addBank, post, take, close, balance, audit, opts, econ, h } = await colony(t);
  addBank('leased-bank', a, 28 * MJ, [0, 300]);
  const before = [balance(a).balance_J, balance(b).balance_J], mark = markEconomy(opts);
  const listing = post(a, 'rent', { thing: 'leased-bank', price_J_per_sol: 0, max_sols: 1, deposit_J: MJ });
  const active = take(b, listing, { sols: 1 });
  assert.deepEqual([balance(a).balance_J, balance(b).balance_J], before);
  assert.equal(h.world.get('leased-bank').thing.owner.id, b.id);
  assert.equal(econ.title(site, a.id), 28 * MJ);
  assert.equal(econ.title(site, b.id), -28 * MJ);
  close(b, active, 'return');
  assert.deepEqual([balance(a).balance_J, balance(b).balance_J], before);
  assert.deepEqual([...econ.ledger()].map(({ kind, J }) => [kind, J]), [['rent_bank', 28 * MJ], ['rent_bank', 28 * MJ], ['rent', 0]]);
  assert.deepEqual(audit({ since: mark }), []);
});

test('loan repayment frees collateral and a due plot loan changes owner with its things', async (t) => {
  const { h, a, b, c, plots, addRover, addBank, post, take, close, sell, balance, runtime, audit, gifts } = await colony(t);
  addRover('pledged', a, [0, 300]);
  addBank('pledged-bank', a, 100 * MJ, [10, 300]);
  const request = (pledge) => post(a, 'loan', { pledge, J: 10 * MJ, repay_J: 12 * MJ, due: h.time + 10000 });
  const loan = take(b, request({ thing: 'pledged' }));
  assert.equal(balance(a).balance_J, 610 * MJ);
  assert.throws(() => sell(a, { thing: 'pledged', price_J: 0 }), code(409, 'asset_promised'));
  assert.throws(() => close(c, loan, 'repay'), code(409, 'bad_contract_action'));
  assert.equal(close(a, loan, 'repay').entry.J, 12 * MJ);
  const secured = take(b, request({ plot: plots[0].id }));
  gifts.give(a, { thing: 'pledged', to: c.id });
  await h.at(secured.due);
  assert.equal(h.world.get('pledged').thing.owner.id, a.id);
  assert.equal(h.world.get('pledged-bank').thing.owner.id, b.id);
  assert.equal(h.world.land.mine(b).parcels.length, 2);
  assert.match(runtime.timers.next().id, /^(books|recharges):/);
  assert.equal(balance(a).balance_J, 508 * MJ);
  assert.deepEqual(audit(), []);
});

test('zero-deposit bank rentals and bank foreclosures preserve exact millijoules and existing holds', async (t) => {
  const { h, a, b, c, econ, addBank, post, take, close, buy, gifts, balance, audit } = await colony(t);
  addBank('collateral', a, 60 * MJ + 0.701, [0, 300]);
  addBank('dust', b, 0.801, [180, 300]);
  const rent = post(a, 'rent', { thing: 'collateral', price_J_per_sol: 0, max_sols: 1, deposit_J: 0 });
  const active = take(b, rent, { sols: 1 });
  assert.equal(balance(b).held_mJ, 0);
  close(b, active, 'return');
  assert.equal(balance(b).held_J, 0);
  assert.deepEqual(audit(), []);

  const loan = post(a, 'loan', { pledge: { thing: 'collateral' }, J: 9 * MJ, repay_J: 10 * MJ, due: h.time + 5000 });
  take(b, loan);
  assert.equal(balance(a).held_mJ, 0);
  gifts.pay(a, { site, to: c.id, J: 540 * MJ });
  const bid = buy(a, 20 * MJ);
  await h.at(loan.due);
  assert.equal(h.world.get('collateral').thing.owner.id, b.id);
  assert.equal(balance(a).held_J, bid.price_J);
  assert.equal(balance(a).available_J, 0);
  assert.ok([...econ.ledger()].at(-1).J > 0, 'only the title needed for existing commitments stays with the borrower');
  assert.deepEqual(audit(), []);
});

test('a recorded outage shifts the rental deadline even if it passed during the outage', async (t) => {
  const { h, a, b, addRover, post, take, reopen } = await colony(t);
  addRover('timed', a);
  const active = take(b, post(a, 'rent', { thing: 'timed', price_J_per_sol: MJ, max_sols: 1, deposit_J: MJ }), { sols: 1 });
  const outage = 120000;
  await h.at(active.returns_at - 30000);
  h.close();
  await reopen(active.returns_at - 30000 + outage);
  await h.at();
  assert.equal(h.world.get('timed').thing.owner.id, b.id);
  assert.equal(h.store.econ.market.get(active.id).due, active.returns_at + outage);
  await h.at(active.returns_at + outage);
  const { econ } = h.store;
  assert.equal(h.world.get('timed').thing.owner.id, a.id);
  assert.equal(econ.market.holds().length, 0);
  const [rental] = [...econ.ledger()];
  assert.equal(rental.time, active.returns_at + outage);
  assert.equal(rental.J, 2 * MJ);
  assert.deepEqual([...auditEconomy({ econ, world: h.world })], []);
});

test('a failed deadline leaves the rental and its hold intact for retry', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { h, a, b, econ, addRover, post, take, audit, balance } = await colony(t);
  addRover('timed', a);
  const active = take(b, post(a, 'rent', { thing: 'timed', price_J_per_sol: MJ, max_sols: 1, deposit_J: MJ }), { sols: 1 });
  const finish = econ.market.close;
  econ.market.close = () => {
    assert.equal(h.world.get('timed').thing.owner.id, a.id);
    assert.equal(balance(b).held_J, 0);
    throw new Error('before rental closes');
  };
  await h.at(active.returns_at);
  econ.market.close = finish;
  assert.equal(h.world.get('timed').thing.owner.id, b.id);
  assert.equal(balance(b).held_J, 2 * MJ);
  assert.equal(econ.ledgerHead(site), 0);
  const [failure] = h.world.deadlineFailures();
  assert.deepEqual(audit(), [{ check: 'deadline_deferred', ...failure }]);
  await h.at(failure.retry_at);
  assert.equal(h.world.get('timed').thing.owner.id, a.id);
  assert.equal(balance(b).held_J, 0);
  assert.equal(econ.ledgerHead(site), 1);
  assert.equal([...econ.ledger()].at(-1).time, failure.retry_at);
  assert.deepEqual(audit(), []);
});

test('the audit catches both an overfunded hold and an asset promised twice', async (t) => {
  const { h, econ, a, addRover, buy, sell, audit } = await colony(t);
  addRover('once', a);
  const want = buy(a, 10 * MJ);
  sell(a, { thing: 'once', price_J: MJ });
  const db = new DatabaseSync(h.dir + '/adf.db');
  t.after(() => db.close());
  db.prepare('UPDATE econ_holds SET mJ = ? WHERE ref = ?').run(800 * MJ * 1000, want.id);
  db.exec(`INSERT INTO econ_market(site, kind, owner_id, time, expires, asset_kind, asset_id, terms)
    SELECT site, kind, owner_id, time, expires, asset_kind, asset_id, terms FROM econ_market WHERE kind = 'sell'`);
  assert.deepEqual(audit().map(({ check }) => check).sort(), ['double_promise', 'hold_balance', 'invalid_hold']);
  assert.equal(econ.market.holds().length, 1);
});

test('sockets reserve granted legs, settle the millijoule payment and only quote a listed price', async (t) => {
  legacyMarketRules(t);
  const { h, stage, a, b, c, econ, runtime, write, reads, gifts, buy, balance, grant, finish, audit } =
    await colony(t, { sockets: true });
  const socket = (owner, bank, price) => write.socket(owner, { bank, price });
  const quote = (owner, bank) => runtime.socket(owner.id, stage.get(bank).thing, h.time);
  assert.equal(quote(b, 'bank-0'), null);
  assert.throws(() => socket(b, 'bank-0', 375), code(403, 'not_owner'));
  assert.throws(() => socket(a, 'bank-0', 0.5), code(400, 'bad_input'));
  socket(a, 'bank-0', 375);
  assert.equal(reads.market(site, 'sockets').sockets[0].price, 375);
  assert.equal(quote(b, 'bank-0').budget_J, 500 * MJ);
  const wanted = buy(b, 499 * MJ);
  assert.equal(quote(b, 'bank-0').budget_J, 2666666);
  const leg = grant(b, 'bank-0', 2666666000);
  assert.equal(balance(b).available_J, 0);
  assert.equal(balance(b).available_mJ, 250);
  assert.equal(quote(b, 'bank-0'), null);
  assert.throws(() => gifts.pay(b, { site, to: c.id, J: MJ }), code(409, 'insufficient_balance'));
  // A quote is bound to the agreed price even if the seller changes it.
  socket(a, 'bank-0', 900);
  h.time += 500;
  assert.equal(balance(b).available_J, 0);
  assert.equal(balance(b).balance_J, 499_500_000);
  assert.deepEqual(audit(), []);
  finish(leg);
  assert.equal(econ.title(site, b.id), -999999.75);
  assert.equal(econ.title(site, a.id), 999999.75);
  assert.equal(balance(b).held_J, wanted.price_J);
  assert.equal([...econ.ledger()].at(-1).mJ, 999999750);
  assert.deepEqual(audit(), []);

  socket(a, 'bank-0', null);
  gifts.pay(a, { site, to: c.id, J: 10 * MJ });
  assert.equal(quote(c, 'bank-0'), null);
  assert.equal(quote(b, 'bank-0'), null);
  assert.equal(econ.title(site, c.id), 10 * MJ);
  assert.deepEqual(audit(), []);
});

test('a failure during tagged charge settlement rolls back the meter and title', async (t) => {
  legacyMarketRules(t);
  const { h, a, b, stage, econ, runtime, write } = await colony(t, { sockets: true });
  write.socket(a, { bank: 'bank-0', price: 800 });
  const quote = runtime.socket(b.id, stage.get('bank-0').thing, h.time);
  const row = { site, sol: marsTime(h.time).sol, thing_id: 'bank-0', owner_id: a.id, kind: 'discharged', mJ: 1000, ms: 1 };
  const tag = { ...quote.tag, bank: 'wrong-bank' };
  const charge = { site, thing_id: 'visitor', owner_id: b.id, source_id: 'bank-0', t0: h.time, t1: h.time + 1,
    in_mJ: 900, loss_mJ: 100, direct_mJ: 0, discharged_mJ: 1000, tag };
  assert.throws(() => stage.atomic(() => runtime.meter([row], [charge])), /invalid socket charge/);
  assert.equal(econ.ledgerHead(site), 0);
  assert.equal(econ.title(site, b.id), 0);
  assert.deepEqual([...econ.meterRows()], []);
  assert.deepEqual([...econ.allCharges()], []);
});

test('an owner charging its own machine cannot draw funding held for a buy', async (t) => {
  const { h, a, addRover, buy, balance, audit } = await colony(t);
  addRover('charger', a, [8, -70]);
  buy(a, 499 * MJ);
  h.world.command(a, 'charger', { kind: 'charge', source: 'bank-0', to_fraction: 0.8 });
  for (let i = 0; i < 10; i++) {
    await h.at(h.time + 10000);
    assert.ok(balance(a).available_J >= 0);
    assert.deepEqual(audit(), []);
  }
  assert.ok(balance(a).bank_J < 500 * MJ);
  assert.ok(balance(a).bank_J >= 499 * MJ);
});

test('an exception between the transfer and tape rolls back the purchase and the original buy hold', async (t) => {
  const { h, econ, a, b, addRover, buy, take, balance, audit } = await colony(t);
  addRover('for-sale', b);
  const wanted = buy(a, 30 * MJ), writeTrade = econ.market.trade;
  econ.market.trade = () => {
    assert.equal(h.world.get('for-sale').thing.owner.id, a.id);
    assert.equal(econ.title(site, a.id), -30 * MJ);
    throw new Error('before trade recorded');
  };
  assert.throws(() => take(b, wanted, { thing: 'for-sale' }), /before trade recorded/);
  econ.market.trade = writeTrade;
  assert.equal(h.world.get('for-sale').thing.owner.id, b.id);
  assert.equal(econ.title(site, a.id), 0);
  assert.equal(balance(a).held_J, 30 * MJ);
  assert.deepEqual(audit(), []);
  assert.equal(take(b, wanted, { thing: 'for-sale' }).price_J, 30 * MJ);
});

test('SIGKILL before commit rolls back the owner, ledger, tape, hold and planning together', { timeout: 10000 }, async (t) => {
  const { h, a, b, addRover, buy, reopen } = await colony(t);
  addRover('for-sale', b);
  const wanted = buy(a, 30 * MJ);
  h.close();
  const script = `
    import { writeSync } from 'node:fs';
    import { openStore } from './server/storage.js';
    import { makeWorld } from './server/world.js';
    import { flat } from './server/test/world-fixture.js';
    import { makeMarket } from './server/econ/market.js';
    const [dir, bidder, seller, id] = process.argv.slice(1);
    const store = openStore(dir, 7), { econ } = store;
    const stage = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
      now: () => ${EPOCH}, mode: 'open', auto: false, areas: new Map(), meter: econ.meter, owed: econ.owed,
    });
    const original = econ.market.close;
    econ.market.close = (id) => {
      original(id);
      if (stage.get('for-sale').thing.owner.id !== bidder || !econ.ledgerHead('jezero')) throw new Error('trade not staged');
      writeSync(1, 'trade staged\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    makeMarket({ stage, econ }).write.take({ id: seller }, { id: Number(id), thing: 'for-sale' });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, h.dir, a.id, b.id, String(wanted.id)],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  const marker = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), exited.then(() => errors)]);
  assert.equal(marker, 'trade staged\n');
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await reopen();
  const { econ } = h.store;
  assert.equal(h.world.get('for-sale').thing.owner.id, b.id);
  assert.equal(econ.market.holds()[0].J, 30 * MJ);
  assert.equal(econ.market.get(wanted.id).id, wanted.id);
  assert.equal(econ.ledgerHead(site), 0);
  assert.deepEqual(econ.market.trades(site, 10, 10), []);
  const db = new DatabaseSync(h.dir + '/adf.db', { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM econ_asset_moves').get().n, 0);
  } finally {
    db.close();
  }
  assert.deepEqual([...auditEconomy({ world: h.world, econ })], []);
});

test('350 randomized market actions with real grid, sockets, delivery and fabrication keep the economy sound', { timeout: 30000 }, async (t) => {
  legacyMarketRules(t);
  const { h, stage, econ, people, write, addRover, addBin, post, take, close, sell, buy, reads, gifts,
    opts, audit, balance } = await colony(t);
  people.forEach((owner, i) => {
    write.socket(owner, { bank: 'bank-' + i, price: 800 + i });
    addRover('rover-' + i, owner, [i * 40, 0]);
    addBin('soil-bin-' + i, owner, [180 * i + 55, 300]);
    people.filter((buyer) => buyer !== owner).forEach((buyer, index) => {
      addRover('visitor-' + i + '-' + buyer.id, buyer, [100 * i + (index ? -8 : 8), -70]);
    });
  });
  const haul = h.design('hauler.json');
  const workshop = fabricationFixture(h, people[0], [-20, 300]);
  const parked = Array(people.length).fill(0);
  const db = new DatabaseSync(h.dir + '/adf.db', { readOnly: true });
  t.after(() => db.close());
  const version = () => db.prepare('PRAGMA data_version').get().data_version;
  const mark = markEconomy(opts), done = Array(11).fill(0);
  let seed = 7881397;
  const roll = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  function invariant(label) {
    const before = version();
    for (const owner of people) assert.ok(balance(owner).available_J >= 0, label);
    for (const book of ['offers', 'loans', 'rentals', 'sockets', 'trades', 'orders', 'deliveries']) reads.market(site, book);
    assert.deepEqual(audit({ since: mark }), [], label);
    assert.equal(version(), before, 'market reads and audit only read from storage');
  }
  async function deliver(actor, order, index) {
    const id = 'hauler-' + index + '-' + parked[index], x = 180 * index;
    const load = make(id, actor, haul, { pos: [x + 67, 300], time: h.time });
    load.state.soil = [0, 0.01];
    load.soil_mJ = 1000;
    h.add(load);
    take(actor, order, { thing: id });
    await h.until(() => stage.get(id).state.load_m3 === 0, 90000, 1000);
    assert.equal(stage.get(id).state.load_m3, 0, JSON.stringify(stage.get(id)));
    const receipt = reads.market(site, 'deliveries').deliveries[0];
    assert.deepEqual([receipt.order_id, receipt.giver_id, receipt.m3, receipt.price_J],
      [order.id, id, 0.01, order.price_J_per_m3 / 100]);
    assert.ok(receipt.cost_mJ > load.soil_mJ, 'the delivered soil includes the hauler’s energy');
    const slot = parked[index]++;
    const parking = [x + 90, 300 + (slot % 2 ? -1 : 1) * (75 + 12 * Math.floor(slot / 2))];
    stage.command(actor, id, { kind: 'go_to', pos: parking });
    await h.until(() => stage.get(id).state.pos.every((coord, axis) => coord === parking[axis]), 480000, 10000);
    assert.deepEqual(stage.get(id).state.pos, parking, JSON.stringify(stage.get(id)));
  }
  for (let i = 0; i < 350; i++) {
    await h.at(h.time + 10000);
    if (i === 175) {
      const built = await workshop.build();
      const holdings = reads.market(site, 'holdings', undefined, people[0]).holdings;
      assert.equal(holdings.find(({ id }) => id === built.id).recommended_J, built.embodied_mJ / 1000);
      invariant('fabrication');
    }
    const op = roll(done.length), thing = 'rover-' + roll(people.length);
    const owner = stage.get(thing).thing.owner, others = people.filter(({ id }) => id !== owner.id), actor = others[roll(2)];
    const price_J = (1 + roll(5)) * MJ;
    if (op === 0) gifts.pay(owner, { site, to: actor.id, J: price_J });
    if (op === 1) {
      const gift = gifts.give(owner, { to: actor.id, thing });
      gifts.accept(actor, { id: gift.id });
    }
    if (op === 2) take(actor, sell(owner, { thing, price_J }));
    if (op === 3) take(owner, buy(actor, price_J), { thing });
    if (op === 4 || op === 5) {
      const active = take(actor, post(owner, 'rent', { thing, price_J_per_sol: price_J, max_sols: 2, deposit_J: MJ }), { sols: 1 });
      invariant('rental hold ' + i);
      if (op === 4) {
        await h.at(h.time + 5000);
        close(actor, active, 'return');
      } else await h.at(active.returns_at);
    }
    if (op === 6 || op === 7) {
      const active = take(actor, post(owner, 'loan', { pledge: { thing }, J: price_J, repay_J: price_J + 1, due: h.time + 30000 }));
      if (op === 6) close(owner, active, 'repay');
      else await h.at(active.due);
    }
    if (op === 8) {
      const index = people.findIndex(({ id }) => id === owner.id);
      const source = 'bank-' + index, visitor = 'visitor-' + index + '-' + actor.id;
      const active = () => stage.powerLegs(site).find(({ power }) => power.source === source && power.tag?.from === actor.id);
      const before = econ.ledgerHead(site);
      stage.command(actor, visitor, { kind: 'charge', source, to_fraction: 0.8 });
      await h.until(active, 45000, 500);
      const leg = active();
      assert.ok(leg, JSON.stringify(stage.get(visitor)));
      await h.at(Math.max(h.time, leg.t0 + 500));
      invariant('socket charging ' + i);
      stage.stop(actor, visitor);
      const entry = econ.ledgerPage(site, Number.MAX_SAFE_INTEGER, 1)[0];
      assert.ok(entry.seq > before);
      assert.deepEqual([entry.kind, entry.from_id, entry.to_id], ['socket', actor.id, owner.id]);
    }
    if (op === 9) {
      const index = people.findIndex(({ id }) => id === owner.id);
      const bin = 'soil-bin-' + index;
      const order = post(owner, 'delivery', { bin, soil: 'any', m3: 0.02, price_J_per_m3: price_J, expires: h.time + 600000 });
      await deliver(actor, order, index);
      invariant('delivery hold ' + i);
      if (i % 3 === 0) close(owner, order, 'cancel');
      else if (i % 3 === 1) await h.at(order.expires);
      else await deliver(actor, order, index);
      assert.equal(econ.market.get(order.id), undefined);
    }
    if (op === 10) {
      const index = people.findIndex(({ id }) => id === owner.id);
      const receiver = people.indexOf(actor);
      const offer = post(owner, 'energy_sell', { source: 'bank-' + index, J: price_J, price_mJ_per_J: 1000, expires: h.time + 60000 });
      take(actor, offer, { into: 'bank-' + receiver });
      invariant('grid hold ' + i);
      await h.at(offer.expires);
      const receipt = reads.market(site, 'deliveries').deliveries[0];
      assert.deepEqual([receipt.kind, receipt.order_id, receipt.price_J], ['grid', offer.id, price_J]);
    }
    done[op]++;
    invariant('operation ' + i + ', kind ' + op);
  }
  assert.ok(done.every((n) => n >= 20), JSON.stringify(done));
  const ledger = new Set([...econ.ledger()].map(({ kind }) => kind));
  for (const kind of ['pay', 'give', 'trade', 'rent', 'loan', 'repay', 'default', 'socket', 'delivery']) assert.ok(ledger.has(kind), kind);
  t.diagnostic(done.join(', '));
});

test('delivery orders pay through their hold, close on fills and expiry, and publish embodied cost', async (t) => {
  legacyMarketRules(t);
  const { h, a, b, c, addBin, post, close, quote, deliver, balance, reads, storedThing, audit } = await colony(t);
  addBin('receiving-bin', a);
  const order = (more = {}) => post(a, 'delivery', {
    bin: 'receiving-bin', soil: 'regolith', m3: 1.25, price_J_per_m3: 5, expires: h.time + 5000, ...more,
  });
  assert.throws(() => order({ bin: 'bank-0' }), code(409, 'not_a_bin'));
  assert.throws(() => order({ price_J_per_m3: 500 * MJ }), code(409, 'insufficient_balance'));
  const first = order();
  assert.equal(first.held_mJ, 6250);
  assert.equal(first.recommended_J_per_m3, null);
  assert.equal(balance(a).held_mJ, 6250);
  const second = order();
  assert.equal(balance(a).held_mJ, 12500);
  close(a, second, 'cancel');
  assert.equal(quote(a, 'receiving-bin'), null);
  assert.throws(() => close(c, first, 'cancel'), code(409, 'bad_contract_action'));
  assert.equal(quote(b, 'receiving-bin').tag.soil, 'regolith');
  assert.throws(() => deliver('receiving-bin', b, 'hauler', [0.01, 0], 2), /soil mismatch/);
  assert.throws(() => deliver('receiving-bin', b, 'hauler', [0, 1.5], 2), /exceeds/);
  assert.deepEqual(storedThing('receiving-bin').state.soil, [0, 0]);
  assert.equal(reads.market(site, 'deliveries').deliveries.length, 0);
  deliver('receiving-bin', b, 'hauler', [0, 0.25], 1000);
  assert.equal(balance(a).held_J, 5);
  assert.equal(quote(c, 'receiving-bin').m3, 1);
  deliver('receiving-bin', c, 'hauler-two', [0, 0.5], 4000);
  assert.equal(balance(a).held_mJ, 2500);
  assert.equal(quote(b, 'receiving-bin').m3, 0.5);
  deliver('receiving-bin', b, 'hauler', [0, 0.5], 5000);
  assert.equal(quote(b, 'receiving-bin'), null);
  assert.equal(balance(a).held_J, 0);
  assert.equal(balance(a).balance_J, 500 * MJ - 7);
  assert.equal(balance(b).balance_mJ, 500 * MJ * 1000 + 3750);
  assert.equal(balance(c).balance_J, 500 * MJ + 2);
  assert.deepEqual(storedThing('receiving-bin').state.soil, [0, 1.25]);
  const tape = reads.market(site, 'deliveries').deliveries;
  assert.deepEqual(tape.map(({ m3, price_mJ, cost_J_per_m3 }) => [m3, price_mJ, cost_J_per_m3]),
    [[0.5, 2500, 10], [0.5, 2500, 8], [0.25, 1250, 4]]);

  const replace = order({ m3: 0.3, price_J_per_m3: 10, soil: 'any' });
  assert.equal(replace.recommended_J_per_m3, 8);
  const stale = quote(b, 'receiving-bin').tag;
  close(a, replace, 'cancel');
  const decimal = order({ m3: 0.3, price_J_per_m3: 10, soil: 'any' });
  assert.throws(() => deliver('receiving-bin', b, 'hauler', [0.1, 0.2], 60, stale), /invalid delivery/);
  assert.notEqual(quote(b, 'receiving-bin').tag.id, stale.id);
  deliver('receiving-bin', b, 'hauler', [0.1, 0.2], 60);
  assert.equal(reads.market(site, 'deliveries').deliveries[0].price_J, 3);
  assert.equal(decimal.held_J, 3);

  const expires = order();
  const expiredTag = quote(b, 'receiving-bin').tag;
  await h.at(expires.expires);
  assert.equal(quote(b, 'receiving-bin'), null);
  assert.equal(balance(a).held_J, 0);
  assert.throws(() => deliver('receiving-bin', b, 'hauler', [0, 0.25], 10, expiredTag), /invalid delivery/);
  assert.deepEqual(reads.market(site, 'orders').orders, []);
  assert.deepEqual(audit(), []);

  const db = new DatabaseSync(h.dir + '/adf.db');
  t.after(() => db.close());
  db.prepare('UPDATE econ_deliveries SET cost_mJ = ? WHERE seq = ?').run(5001, tape[0].seq);
  assert.deepEqual(audit().map(({ check }) => check), ['delivery_payment']);
});

test('the world uses the runtime’s lessor to admit a returning rental', async (t) => {
  const { h, a, b, addRover, post, take, close } = await colony(t);
  addRover('returning', a, [0, 300]);
  const rental = post(a, 'rent', { thing: 'returning', price_J_per_sol: 0, max_sols: 1, deposit_J: 100 });
  take(b, rental, { sols: 1 });
  for (const x of [75, 0]) {
    h.world.command(b, 'returning', { kind: 'go_to', pos: [x, 300] });
    await h.until(() => Math.abs(h.world.get('returning').state.pos[0] - x) < 0.1, 180000, 5000);
    assert.ok(Math.abs(h.world.get('returning').state.pos[0] - x) < 0.1);
  }
  assert.equal(close(b, rental, 'return').deposit_J, 0);
});

test('a real build meters its draw, and recommendations use its embodied cost and the plot’s groundwork', async (t) => {
  const { h, a, b, econ, plots, rover, addRover, post, sell, take, close, reads, audit, opts } = await colony(t);
  addRover('earth-machine', a, [30, 300]);
  const workshop = fabricationFixture(h, a, [-20, 300]);
  const levels = (siteId, time) => new Map(siteId === site ? ['bank-0', 'fabricator'].map((id) =>
    [id, h.world.marketThing(id, time).state.battery_Wh * 3600]) : []);
  const mark = markEconomy({ ...opts, levels });
  const built = await workshop.build(), embodied_J = built.embodied_mJ / 1000;
  assert.ok(embodied_J > workshop.blueprint.stats.cost_J);
  const plain = sell(a, { thing: 'earth-machine', price_J: 100 });
  assert.equal(plain.recommended_J, rover.stats.cost_J);
  close(a, plain, 'cancel');
  const rent = post(a, 'rent', { thing: built.id, price_J_per_sol: 100, max_sols: 1, deposit_J: 0 });
  assert.equal(rent.recommended_J, embodied_J);
  assert.equal(reads.market(site, 'rentals').rentals[0].recommended_J, embodied_J);
  close(a, rent, 'cancel');
  const loan = post(a, 'loan', { pledge: { thing: built.id }, J: 10, repay_J: 15, due: h.time + 10000 });
  assert.equal(loan.recommended_J, embodied_J);
  close(a, loan, 'cancel');

  const row = (kind, thing_id, owner_id, mJ) => ({ site, sol: marsTime(h.time).sol, kind, thing_id, owner_id, mJ, ms: 1 });
  h.world.atomic(() => econ.meter([
    row('groundwork', plots[0].id, a.id, 123456), row('groundwork', plots[0].id, b.id, 544),
    row('groundwork', plots[1].id, a.id, 10000),
  ]));
  const listing = sell(a, { plot: plots[0].id, price_J: 500 });
  const total = rover.stats.cost_J + embodied_J + workshop.fab.stats.cost_J + 124;
  assert.equal(listing.recommended_J, total);
  assert.equal(reads.market(site, 'offers').offers[0].recommended_J, total);
  assert.equal(take(b, listing).recommended_J, total);
  assert.deepEqual(audit({ since: mark, levels }), []);
});

test('a throw and SIGKILL leave delivery soil, payment, tape and remaining hold together', { timeout: 15000 }, async (t) => {
  legacyMarketRules(t);
  const { h, stage, econ, a, b, addBin, post, deliver, storedThing, reopen } = await colony(t);
  addBin('receiving-bin', a);
  const order = post(a, 'delivery', { bin: 'receiving-bin', soil: 'any', m3: 1, price_J_per_m3: 100, expires: h.time + 10000 });
  const log = econ.market.logDelivery;
  econ.market.logDelivery = () => {
    assert.equal(econ.title(site, b.id), 25);
    assert.deepEqual(storedThing('receiving-bin').state.soil, [0, 0.25]);
    throw new Error('before recording delivery');
  };
  assert.throws(() => deliver('receiving-bin', b, 'hauler', [0, 0.25], 1000), /before recording delivery/);
  econ.market.logDelivery = log;
  assert.deepEqual(storedThing('receiving-bin').state.soil, [0, 0]);
  assert.equal(econ.market.holds()[0].J, 100);
  assert.equal(econ.ledgerHead(site), 0);
  const when = stage.time();
  h.close();
  const script = `
    import { writeSync } from 'node:fs';
    import { openStore } from './server/storage.js';
    import { makeMarketRuntime } from './server/econ/market.js';
    const [dir, giver, timestamp] = process.argv.slice(1), time = Number(timestamp), site = 'jezero';
    const store = openStore(dir, 7), runtime = makeMarketRuntime(store.econ);
    store.stageTransaction(() => {
      const bin = [...store.stage.things(site)].find(({ id }) => id === 'receiving-bin');
      const { tag } = runtime.delivery(giver, bin, time), soil = [0, 0.25];
      store.stage.writeThing({ ...bin, state: { ...bin.state, soil } }, false);
      runtime.meter([], [], [{ tag, site, time, giver_id: 'hauler', giver_owner: giver, bin_id: bin.id,
        bin_owner: bin.owner.id, soil, cost_mJ: 1000 }]);
      writeSync(1, 'soil and payment staged\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, h.dir, b.id, String(when)], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  const marker = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), exited.then(() => errors)]);
  assert.equal(marker, 'soil and payment staged\n');
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await reopen();
  const saved = h.store.econ;
  assert.deepEqual(storedThing('receiving-bin').state.soil, [0, 0]);
  assert.equal(saved.market.get(order.id).terms.delivered, '0');
  assert.equal(saved.market.holds()[0].J, 100);
  assert.equal(saved.ledgerHead(site), 0);
  assert.equal([...saved.market.allDeliveries()].length, 0);
  assert.deepEqual([...auditEconomy({ econ: saved, world: h.world })], []);
});

test('a rented or pledged placement blocks transfer of its plot until the placement promise ends', async (t) => {
  const { h, a, b, c, plots, addBank, post, take, close, sell, gifts, audit } = await colony(t);
  addBank('fixed', a, 10 * MJ, [10, 300]);
  const plot = plots[0].id;
  const sale = () => sell(a, { plot, price_J: 0 });
  const gift = () => gifts.give(a, { plot, to: c.id });
  const loan = (pledge) => post(a, 'loan', { pledge, J: MJ, repay_J: MJ, due: h.time + 60000 });
  const blocked = (write) => assert.throws(write, { message: 'placement_promised', failures: [{ thing: 'fixed' }] });
  const active = take(b, post(a, 'rent', { thing: 'fixed', price_J_per_sol: 0, max_sols: 1, deposit_J: 0 }), { sols: 1 });
  for (const write of [sale, gift, () => loan({ plot })]) blocked(write);
  close(b, active, 'return');
  const pledge = take(c, loan({ thing: 'fixed' }));
  for (const write of [sale, gift, () => loan({ plot })]) blocked(write);
  await h.at(pledge.due);
  assert.equal(h.world.get('fixed').thing.owner.id, c.id);
  assert.equal(h.store.econ.plot(plot).owner_id, a.id);
  gifts.accept(c, { id: gift().id });
  assert.equal(h.store.econ.plot(plot).owner_id, c.id);
  assert.deepEqual(audit(), []);
});

test('a returned bank forfeits the deposit if the renter leaves its energy in the bank', async (t) => {
  legacyMarketRules(t);
  const { h, a, b, c, addBank, post, take, close, balance, audit } = await colony(t);
  addBank('rented', a, 10 * MJ, [10, 300]);
  addBank('source', c, 10 * MJ, [360, 300]);
  const rented = take(b, post(a, 'rent', { thing: 'rented', price_J_per_sol: 0, max_sols: 1, deposit_J: MJ }), { sols: 1 });
  const sell = post(c, 'energy_sell', { source: 'source', J: 2 * MJ, price_mJ_per_J: 0, expires: h.time + 60000 });
  take(b, sell, { into: 'rented' });
  await h.at(h.time + 60000);
  const returned = close(b, rented, 'return');
  assert.equal(returned.deposit_J, MJ);
  assert.equal(h.world.get('rented').thing.owner.id, a.id);
  assert.equal(balance(a).title_J, -800000);
  assert.equal(balance(b).title_J, 800000);
  assert.deepEqual(audit(), []);
});

test('a plot promise blocks placement rentals and pledges before a take can spoil its bundle', async (t) => {
  const { h, a, b, c, plots, addBank, post, take, sell, close, gifts } = await colony(t);
  const plot = plots[0].id;
  addBank('part-of-plot', a, 10 * MJ, [10, 300]);
  const rental = () => post(a, 'rent', { thing: 'part-of-plot', price_J_per_sol: 0, max_sols: 1, deposit_J: 0 });
  const loan = () => post(a, 'loan', { pledge: { thing: 'part-of-plot' }, J: MJ, repay_J: MJ, due: h.time + 60000 });
  const listed = rental();
  const sale = sell(a, { plot, price_J: 0 });
  const blocked = (kind, id, write) => assert.throws(write, { message: 'plot_promised', failures: [{ plot, kind, id }] });
  blocked('sell', sale.id, () => take(b, listed, { sols: 1 }));
  close(a, listed, 'cancel');
  blocked('sell', sale.id, rental);
  blocked('sell', sale.id, loan);
  close(a, sale, 'cancel');
  const gift = gifts.give(a, { plot, to: c.id });
  blocked('give', gift.id, rental);
  blocked('give', gift.id, loan);
  gifts.decline(c, { id: gift.id });
  const pledge = post(a, 'loan', { pledge: { plot }, J: MJ, repay_J: MJ, due: h.time + 60000 });
  blocked('loan', pledge.id, rental);
  blocked('loan', pledge.id, loan);
  close(a, pledge, 'cancel');
  assert.ok(take(b, sell(a, { plot, price_J: 0 })).thing_ids.includes('part-of-plot'));
});

test('a listed plot and a plot gift prevent accepting an earlier gift of the bank', async (t) => {
  const { h, a, b, c, plots, addBank, take, sell, gifts, audit } = await colony(t);
  const plot = plots[0].id, thing = 'listed-bank';
  addBank(thing, a, 500 * MJ, [10, 300]);
  const earlier = gifts.give(a, { thing, to: c.id });
  const acceptEarlier = () => gifts.accept(c, { id: earlier.id });
  const parcelGift = gifts.give(a, { plot, to: c.id });
  assert.throws(acceptEarlier, { message: 'plot_promised', failures: [{ plot, kind: 'give', id: parcelGift.id }] });
  gifts.decline(c, { id: parcelGift.id });
  const sale = sell(a, { plot, price_J: 400 * MJ });
  assert.throws(acceptEarlier, { message: 'plot_promised', failures: [{ plot, kind: 'sell', id: sale.id }] });
  assert.deepEqual(take(b, sale).thing_ids, [thing]);
  assert.equal(h.world.get(thing).thing.owner.id, b.id);
  assert.deepEqual(audit(), []);
});

test('a pledged plot keeps its bank through default when the borrower tries to give it away', async (t) => {
  const { h, a, b, c, plots, addBank, post, take, gifts, audit } = await colony(t);
  const plot = plots[0].id, thing = 'secured-bank';
  addBank(thing, a, 500 * MJ, [10, 300]);
  const loan = take(b, post(a, 'loan', { pledge: { plot }, J: 300 * MJ, repay_J: 330 * MJ, due: h.time + 60000 }));
  assert.throws(() => gifts.give(a, { thing, to: c.id }),
    { message: 'plot_promised', failures: [{ plot, kind: 'loan', id: loan.id }] });
  await h.at(loan.due);
  assert.equal(h.store.econ.plot(plot).owner_id, b.id);
  assert.equal(h.world.get(thing).thing.owner.id, b.id);
  assert.deepEqual(audit(), []);
});

test('a recorded pause extends live loans, offers, gifts and order deadlines before repay', async (t) => {
  legacyMarketRules(t);
  const { h, a, b, addRover, addBin, post, take, sell, buy, gifts, reopen } = await colony(t);
  for (const id of ['loan-rover', 'sale-rover', 'gift-rover']) addRover(id, a);
  addBin('pause-bin', a);
  const start = h.time, expires = start + 40000;
  const loan = take(b, post(a, 'loan', { pledge: { thing: 'loan-rover' }, J: MJ, repay_J: MJ, due: expires }));
  const sale = sell(a, { thing: 'sale-rover', price_J: 0, expires });
  const gift = gifts.give(a, { thing: 'gift-rover', to: b.id });
  const bid = buy(b, MJ, expires);
  const soil = post(a, 'delivery', { bin: 'pause-bin', soil: 'any', m3: 1, price_J_per_m3: 10, expires });
  const energy = post(b, 'energy', { into: 'bank-1', J: MJ, price_mJ_per_J: 1000, expires });
  const checkpoint = start + 10000, outage = 120000;
  await h.at(checkpoint);
  h.close();
  await reopen(checkpoint + outage);
  const { econ } = h.store;
  const write = makeMarket({ econ, stage: h.world }).write;
  assert.deepEqual(h.store.stage.pauses().map(({ from, to }) => [from, to]), [[checkpoint, checkpoint + outage]]);
  for (const { id } of [loan, sale, bid, soil, energy]) assert.equal(econ.market.get(id).expires, expires + outage);
  assert.equal(econ.market.get(loan.id).terms.due, expires + outage);
  assert.equal(econ.gift(gift.id).expires_at, gift.expires_at + outage);
  assert.equal(h.world.get('loan-rover').thing.owner.id, a.id);
  assert.equal(write.close(a, { id: loan.id, action: 'repay' }).entry.kind, 'repay');
  assert.deepEqual([...auditEconomy({ econ, world: h.world })], []);
});

test('selling the last plot leaves title the seller can pay to another player', async (t) => {
  const { h, a, b, c, plots, sell, take, gifts, balance, audit } = await colony(t);
  take(b, sell(a, { plot: plots[0].id, price_J: 5 * MJ }));
  assert.deepEqual(h.store.econ.plotSites(a.id), []);
  assert.equal(balance(a).title_J, 5 * MJ);
  assert.equal(gifts.pay(a, { to: c.id, site, J: 5 * MJ }).J, 5 * MJ);
  assert.equal(balance(a).title_J, 0);
  assert.deepEqual(audit(), []);
});
