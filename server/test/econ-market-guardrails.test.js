import assert from 'node:assert/strict';
import test from 'node:test';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { makeEconWrites } from '../econ/writes.js';
import { checkEnergyOrder, energyHold } from '../econ/delivery.js';
import { commercialDischarge } from '../econ/grid.js';
import { GRID } from '../grid-config.js';
import { GRID_INVOICES } from '../econ/grid-payments.js';
import { makeDesign } from '../input.js';
import { marsTime, solStart } from '../../shared/marstime.js';
import { bankMinAsk_mJ, GRID_GUARDRAILS, MARKET_RULES, minDischargeSocForPrice } from '../../shared/constants.js';
import { EPOCH, harness, make } from './world-fixture.js';

const site = 'jezero', MJ = 1e6;

async function colony(t, { start } = {}) {
  const previousInterval = GRID_INVOICES.interval_ms;
  GRID_INVOICES.interval_ms = 0;
  t.after(() => { GRID_INVOICES.interval_ms = previousInterval; });
  let runtime;
  const h = await harness(t, {
    start,
    timers: {
      checkpoint: () => runtime?.timers.checkpoint() ?? 0,
      afterGrid: (...args) => runtime.timers.afterGrid(...args),
      next: (skip) => runtime?.timers.next(skip),
      fire: (...args) => runtime.timers.fire(...args),
    },
    meter: (...args) => runtime?.meter(...args),
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    socket: (...args) => runtime?.socket(...args),
    energyDelivery: (...args) => runtime?.energyDelivery(...args),
    delivery: (...args) => runtime?.delivery(...args),
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const seller = h.player('Producer'), buyer = h.player('Builder');
  h.plot(seller, [0, 0]);
  h.plot(buyer, [200, 0]);
  const bank = h.design('battery-bank.json');
  const capacity_J = bank.stats.perf.battery_Wh * 3600;
  const addBank = (id, owner, J, pos) => h.add(make(id, owner, bank,
    { kind: 'placement', pos, time: h.time, battery_Wh: J / 3600 }));
  const addGenerator = (owner, id, pos, W = 40000) => {
    const design = makeDesign({ name: 'Generator ' + id, kind: 'structure', parts: [{ type: 'reactor', power_w: W }] });
    h.store.transaction(() => h.store.putDesign(owner.id, design, true));
    h.add(make(id, owner, design, { kind: 'placement', pos, time: h.time }));
  };
  const opts = () => ({ econ: h.store.econ, world: h.world });
  const market = () => makeMarket({ ...opts(), stage: h.world });
  const reads = () => makeEconReads({ ...opts(), stage: h.world, market: market() });
  const post = (owner, input) => market().write.post(owner, { site, expires: h.time + 600000, ...input });
  const take = (owner, offer, input) => market().write.take(owner, { id: offer.id, ...input });
  const close = (owner, offer) => market().write.close(owner, { id: offer.id, action: 'cancel' });
  const socket = (owner, bankId, price) => market().write.socket(owner, { bank: bankId, price });
  const balance = (owner) => reads().balance(owner.id).balances[0];
  const tape = () => reads().market(site, 'deliveries', undefined, undefined, 'power').deliveries;
  const check = (since) => assert.deepEqual([...auditEconomy({ ...opts(), since })], []);
  const holdOf = (id) => h.store.econ.market.holds().find(({ ref }) => ref === id)?.mJ ?? 0;
  const endpoint = (id) => h.world.gridEndpoint(site, id, h.time);
  return { h, seller, buyer, bank, capacity_J, addBank, addGenerator, post, take, close, socket, market, balance, tape,
    check, holdOf, endpoint, mark: () => markEconomy(opts()) };
}

const refused = (fn, code) => {
  let error;
  try { fn(); } catch (err) { error = err; }
  assert.ok(error, 'expected a refusal ' + code);
  assert.equal(error.message, code, JSON.stringify({ code: error.message, field: error.field, detail: error.detail }));
  return error;
};

test('penny bids, off-tick prices and dust orders are refused for energy; free soil is refused', async (t) => {
  const { h, seller, buyer, addBank, addGenerator, post } = await colony(t);
  addBank('funds', buyer, 500 * MJ, [200, 0]);
  addGenerator(seller, 'reactor', [0, 25]);
  const night = refused(() => post(buyer, { kind: 'energy', into: 'funds', J: 10 * MJ, price_mJ_per_J: 1 }), 'price_too_low');
  assert.deepEqual([night.field, night.detail.min_price_mJ_per_J], ['price_mJ_per_J', MARKET_RULES.min_price_mJ_per_J]);
  refused(() => post(buyer, { kind: 'energy', into: 'funds', J: 10 * MJ, price_mJ_per_J: 25 }), 'price_too_low');
  const tick = refused(() => post(buyer, { kind: 'energy', into: 'funds', J: 10 * MJ, price_mJ_per_J: 101 }), 'price_tick');
  assert.equal(tick.detail.tick_mJ_per_J, 25);
  const dust = refused(() => post(buyer, { kind: 'energy', into: 'funds', J: MJ - 1, price_mJ_per_J: 100 }), 'order_too_small');
  assert.equal(dust.detail.min_J, MARKET_RULES.min_energy_J);
  refused(() => post(seller, { kind: 'energy_sell', source: 'surplus', J: 10 * MJ, price_mJ_per_J: 1 }), 'price_too_low');
  refused(() => post(seller, { kind: 'energy_sell', source: 'surplus', J: 10 * MJ, price_mJ_per_J: 1010 }), 'price_tick');
  refused(() => post(seller, { kind: 'energy_sell', source: 'surplus', J: 1000, price_mJ_per_J: 1000 }), 'order_too_small');
  // On the tick, above the floor and at least 1 MJ is accepted, including an open-ended surplus ask.
  assert.equal(post(buyer, { kind: 'energy', into: 'funds', J: MJ, price_mJ_per_J: 100 }).price_mJ_per_J, 100);
  assert.equal(post(seller, { kind: 'energy_sell', source: 'surplus', price_mJ_per_J: 50 }).price_mJ_per_J, 50);
  h.add(make('bin', buyer, h.design('feed-bin.json'), { kind: 'placement', pos: [215, 20], time: h.time }));
  refused(() => post(buyer, { kind: 'delivery', bin: 'bin', soil: 'any', m3: 1, price_J_per_m3: 0 }), 'price_too_low');
  assert.equal(post(buyer, { kind: 'delivery', bin: 'bin', soil: 'any', m3: 1, price_J_per_m3: 5 }).price_J_per_m3, 5);
  // The checks come from one helper that the server and these tests share.
  assert.throws(() => checkEnergyOrder({ J: 2 * MJ, price_mJ_per_J: 49 }), /price_too_low/);
});

test('a resting energy bid holds earnest collateral, released exactly on fill, cancel and expiry', async (t) => {
  const { h, seller, buyer, addBank, addGenerator, post, take, close, balance, check, holdOf, mark } = await colony(t);
  const broke = h.player('Broke');
  h.plot(broke, [400, 0]);
  addBank('empty', broke, 0, [400, 0]);
  addBank('funds', buyer, 500 * MJ, [200, 0]);
  addGenerator(seller, 'reactor', [0, 25]);
  const since = mark();
  // A bank-backed bid at or below the 900 mJ/J credit used to hold nothing.
  refused(() => post(broke, { kind: 'energy', into: 'empty', J: 10 * MJ, price_mJ_per_J: 875 }), 'insufficient_balance');
  const earnest = (J, price) => Math.ceil(J * price * MARKET_RULES.earnest_hold_bps / 10000);
  const order = post(buyer, { kind: 'energy', into: 'funds', J: 10 * MJ, price_mJ_per_J: 875, expires: h.time + 1200000 });
  assert.equal(holdOf(order.id), earnest(10 * MJ, 875));
  assert.equal(balance(buyer).held_mJ, earnest(10 * MJ, 875));
  check(since);

  // A partial fill releases the earnest of what arrived, no more and no less.
  take(seller, order, { source: 'surplus' });
  await h.at(h.time + GRID.round_ms);
  const partial = h.store.econ.market.get(order.id);
  assert.ok(partial.terms.delivered_mJ > 0 && partial.terms.delivered_mJ < 10 * MJ * 1000);
  const left_mJ = 10 * MJ * 1000 - partial.terms.delivered_mJ;
  assert.equal(holdOf(order.id), Math.ceil(left_mJ * 875 * MARKET_RULES.earnest_hold_bps / 1e7));
  assert.equal(holdOf(order.id) / 1000, energyHold(partial.terms));
  check(since);

  // Run to the full fill: the order closes and nothing stays held.
  await h.until(() => !h.store.econ.market.get(order.id), 1200000, GRID.round_ms);
  assert.equal(h.store.econ.market.get(order.id), undefined);
  assert.equal(balance(buyer).held_J, 0);
  check(since);

  // Cancel and expiry release the whole earnest.
  const cancelled = post(buyer, { kind: 'energy', into: 'funds', J: 4 * MJ, price_mJ_per_J: 500 });
  assert.equal(holdOf(cancelled.id), earnest(4 * MJ, 500));
  close(buyer, cancelled);
  assert.equal(balance(buyer).held_J, 0);
  check(since);
  // Short-lifetime orders cannot bypass the cancel cooldown via fast expiry.
  await h.at(h.time + MARKET_RULES.cancel_cooldown_ms);
  const tooShort = refused(() => post(buyer, { kind: 'energy', into: 'funds', J: 2 * MJ, price_mJ_per_J: 750, expires: h.time + 1000 }), 'order_too_short');
  assert.equal(tooShort.detail.min_lifetime_ms, MARKET_RULES.min_order_lifetime_ms);
  const lapsing = post(buyer, { kind: 'energy', into: 'funds', J: 2 * MJ, price_mJ_per_J: 750, expires: h.time + MARKET_RULES.min_order_lifetime_ms });
  assert.equal(balance(buyer).held_mJ, earnest(2 * MJ, 750));
  await h.at(h.time + MARKET_RULES.min_order_lifetime_ms);
  assert.equal(h.store.econ.market.get(lapsing.id), undefined);
  assert.equal(balance(buyer).held_J, 0);
  check(since);
});

test('zero-fill cancel and repost is cooled down and throttled; open orders are capped; filled cancels are free', async (t) => {
  const { h, seller, buyer, addBank, addGenerator, post, take, close, check, mark } = await colony(t);
  addBank('funds', buyer, 500 * MJ, [200, 0]);
  addGenerator(seller, 'reactor', [0, 25]);
  const since = mark();
  const bid = (price, J = 2 * MJ) => post(buyer, { kind: 'energy', into: 'funds', J, price_mJ_per_J: price, expires: h.time + 7200000 });

  const open = [100, 125, 150, 175].map((price) => bid(price));
  const cap = refused(() => bid(200), 'too_many_open_orders');
  assert.deepEqual([cap.detail.open, cap.detail.max], [4, MARKET_RULES.max_open_orders_per_kind]);
  // Another kind at the same site has its own cap.
  const ask = () => post(buyer, { kind: 'energy_sell', source: 'funds', J: 2 * MJ, price_mJ_per_J: 1500, expires: h.time + 7200000 });
  assert.ok(ask());

  close(buyer, open[0]);
  const cooling = refused(() => bid(100), 'cancel_cooldown');
  assert.equal(cooling.detail.retry_after_ms, MARKET_RULES.cancel_cooldown_ms);
  await h.at(h.time + MARKET_RULES.cancel_cooldown_ms);
  let reposted = bid(100);
  // Five unfilled cancels in the hour stop new orders of that kind at the site, spaced past the cooldown.
  for (let i = 1; i < MARKET_RULES.max_zero_fill_cancels_window; i++) {
    close(buyer, reposted);
    await h.at(h.time + MARKET_RULES.cancel_cooldown_ms);
    if (i < MARKET_RULES.max_zero_fill_cancels_window - 1) reposted = bid(100);
  }
  const throttled = refused(() => bid(100), 'order_spam_throttled');
  assert.equal(throttled.detail.cancels, MARKET_RULES.max_zero_fill_cancels_window);
  assert.ok(throttled.detail.retry_after_ms > 0);
  // The rolling window is scoped per kind so cancelling bids does not lock out asks.
  assert.ok(ask());
  check(since);

  // The oldest cancel leaves the hour window and posting resumes.
  await h.at(h.time + MARKET_RULES.zero_fill_window_ms - 4 * MARKET_RULES.cancel_cooldown_ms);
  const legit = bid(100, 50 * MJ);
  // A cancel after a fill is a real trade, not spam: no cooldown follows it.
  take(seller, legit, { source: 'surplus' });
  await h.at(h.time + GRID.round_ms);
  assert.ok(h.store.econ.market.get(legit.id).terms.delivered_mJ > 0);
  close(buyer, legit);
  assert.ok(bid(100));
  check(since);
});

test('a bank ask follows the state-of-charge curve and discharge stops at the price floor and the reserve', async (t) => {
  const { h, seller, buyer, capacity_J, addBank, post, take, tape, check, endpoint, mark } = await colony(t);
  addBank('full', seller, capacity_J, [0, 0]);
  addBank('half', seller, capacity_J * 0.5, [0, 20]);
  addBank('target', buyer, capacity_J * 0.5, [200, 0]);
  const since = mark();
  const full = endpoint('full'), half = endpoint('half');
  assert.equal(full.capacity_mJ, Math.floor(capacity_J * 1000));
  assert.ok(Math.abs(full.soc - 1) < 1e-9 && Math.abs(half.soc - 0.5) < 1e-9, JSON.stringify([full, half]));
  assert.deepEqual([0, 0.2, 0.5, 0.999, 1].map(bankMinAsk_mJ), [1500, 1325, 1125, 1000, 1000]);

  const sell = (source, price, J = 4000 * MJ) => post(seller, { kind: 'energy_sell', source, J, price_mJ_per_J: price,
    expires: h.time + 30 * GRID.round_ms });
  // 1000 mJ/J leaves 0 mJ above its 100% SoC floor, so a commercial bank ask requires at least 1025 mJ/J.
  const low = refused(() => sell('full', 1000), 'price_below_soc_floor');
  assert.deepEqual([low.detail.min_price_mJ_per_J, low.detail.soc], [1025, full.soc]);
  const halfFloor = bankMinAsk_mJ(half.soc);
  assert.ok(halfFloor >= 1125);
  const halfLow = refused(() => sell('half', halfFloor - 25), 'price_below_soc_floor');
  assert.deepEqual([halfLow.detail.min_price_mJ_per_J, halfLow.detail.soc], [halfFloor, half.soc]);
  assert.ok(sell('half', halfFloor));
  assert.equal(minDischargeSocForPrice(1000), 1);
  assert.equal(minDischargeSocForPrice(975), null);

  // At 1125 mJ/J the bank may sell down to half charge, not below.
  const offer = sell('full', 1125);
  take(buyer, offer, { into: 'target', J: 4000 * MJ });
  const floor_mJ = Math.ceil(minDischargeSocForPrice(1125) * capacity_J * 1000);
  const roundCap_mJ = Math.floor(GRID_GUARDRAILS.max_round_soc_frac * capacity_J * 1000);
  for (let i = 0; i < 12; i++) await h.at(h.time + GRID.round_ms);
  const sent = tape().reduce((sum, row) => sum + row.given_mJ, 0);
  assert.ok(tape().every(({ given_mJ }) => given_mJ <= roundCap_mJ));
  assert.equal(endpoint('full').free_mJ, floor_mJ);
  assert.equal(sent, Math.floor(capacity_J * 1000) - floor_mJ);
  // Paused, not closed: the link waits for the bank to recharge.
  assert.equal(h.store.econ.market.offerLinks(offer.id).length, 1);
  await h.at(h.time + 3 * GRID.round_ms);
  assert.equal(tape().reduce((sum, row) => sum + row.given_mJ, 0), sent);
  assert.equal(h.store.econ.market.offerLinks(offer.id).length, 1);
  check(since);
});

test('commercial discharge keeps the 10% reserve and is capped at 15% of capacity a round', async (t) => {
  const round = GRID.round_ms;
  GRID.round_ms = 300000;
  t.after(() => { GRID.round_ms = round; });
  const { h, seller, buyer, capacity_J, addBank, post, take, tape, check, endpoint, mark } = await colony(t);
  const cap_mJ = Math.floor(capacity_J * 1000), roundCap_mJ = Math.floor(GRID_GUARDRAILS.max_round_soc_frac * cap_mJ);
  addBank('source', seller, capacity_J * 0.9, [0, 0]);
  addBank('target', buyer, capacity_J * 0.1, [200, 0]);
  addBank('funds', buyer, capacity_J, [220, 0]);
  const since = mark();
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 6000 * MJ, price_mJ_per_J: 1500, expires: h.time + 12 * GRID.round_ms });
  take(buyer, offer, { into: 'target', J: 5000 * MJ });
  for (let i = 0; i < 9; i++) await h.at(h.time + GRID.round_ms);
  // A five-minute port could move a third of the bank; a round moves at most 15%.
  const receipts = tape();
  assert.ok(receipts.length >= 6);
  assert.ok(receipts.every(({ given_mJ }) => given_mJ <= roundCap_mJ));
  assert.ok(receipts.some(({ given_mJ }) => given_mJ === roundCap_mJ));
  assert.equal(endpoint('source').free_mJ, Math.ceil(GRID_GUARDRAILS.min_reserve_soc * cap_mJ));
  assert.equal(commercialDischarge(endpoint('source'), 1500), 0);
  assert.equal(h.store.econ.market.offerLinks(offer.id).length, 1);
  check(since);
});

test('redemption at par is exempt and drains a bank below the commercial reserve', async (t) => {
  const { h, seller, buyer, capacity_J, addBank, post, take, tape, market, check, endpoint, mark } = await colony(t);
  addBank('source', seller, capacity_J * 0.05, [0, 0]);
  addBank('target', buyer, capacity_J * 0.5, [200, 0]);
  const since = mark();
  // A commercial ask on this bank is allowed on the curve but moves nothing below the reserve.
  const ask = bankMinAsk_mJ(endpoint('source').soc);
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 100 * MJ, price_mJ_per_J: ask });
  take(buyer, offer, { into: 'target' });
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(seller, { to: buyer.id, site, J: 100 * MJ });
  market().write.redeem(buyer, { site, source: 'source', into: 'target', J: 100 * MJ });
  const before = endpoint('source').free_mJ;
  await h.at(h.time + GRID.round_ms);
  const rows = tape();
  assert.ok(rows.length > 0 && rows.every((row) => row.par), JSON.stringify(rows));
  assert.ok(rows[0].given_mJ > 0);
  assert.ok(endpoint('source').free_mJ < before);
  assert.ok(endpoint('source').soc < GRID_GUARDRAILS.min_reserve_soc);
  assert.equal(h.store.econ.market.offerLinks(offer.id).length, 1);
  check(since);
});

test('a bank bid below the fillable ask cannot be filled from storage, only from surplus', async (t) => {
  const { seller, buyer, capacity_J, addBank, addGenerator, post, take } = await colony(t);
  addBank('source', seller, capacity_J, [0, 0]);
  addBank('target', buyer, capacity_J * 0.5, [200, 0]);
  addGenerator(seller, 'reactor', [0, 25]);
  const bid = post(buyer, { kind: 'energy', into: 'target', J: 10 * MJ, price_mJ_per_J: 975 });
  refused(() => take(seller, bid, { source: 'source' }), 'price_below_soc_floor');
  assert.ok(take(seller, bid, { source: 'surplus' }).link_id);
  // 1000 mJ/J also discharges 0 mJ from a bank (minDischargeSocForPrice(1000) === 1), so taking from storage is refused.
  const parBid = post(buyer, { kind: 'energy', into: 'target', J: 10 * MJ, price_mJ_per_J: 1000 });
  refused(() => take(seller, parBid, { source: 'source' }), 'price_below_soc_floor');
  const fillable = post(buyer, { kind: 'energy', into: 'target', J: 10 * MJ, price_mJ_per_J: 1025 });
  assert.ok(take(seller, fillable, { source: 'source' }).link_id);
});

test('an own bid at or above an own ask is a crossed spread, both ways', async (t) => {
  const { seller, capacity_J, addBank, post } = await colony(t);
  addBank('bank', seller, capacity_J, [0, 0]);
  addBank('other', seller, capacity_J * 0.5, [0, 20]);
  const ask = post(seller, { kind: 'energy_sell', source: 'bank', J: 100 * MJ, price_mJ_per_J: 1100 });
  const crossed = refused(() => post(seller, { kind: 'energy', into: 'other', J: 10 * MJ, price_mJ_per_J: 1100 }), 'crossed_own_spread');
  assert.equal(crossed.detail.order_id, ask.id);
  refused(() => post(seller, { kind: 'energy', into: 'bank', J: 10 * MJ, price_mJ_per_J: 1200 }), 'crossed_own_spread');
  assert.ok(post(seller, { kind: 'energy', into: 'other', J: 10 * MJ, price_mJ_per_J: 1075 }));
  refused(() => post(seller, { kind: 'energy_sell', source: 'bank', J: 100 * MJ, price_mJ_per_J: 1075 }), 'crossed_own_spread');
});

test('a paid socket is priced on the tick, at least 900 mJ/J and on the bank charge curve, including at runtime', async (t) => {
  const { h, seller, buyer, capacity_J, addBank, post, take, socket, check, endpoint, mark } = await colony(t);
  addBank('full', seller, capacity_J, [0, 0]);
  addBank('low', seller, capacity_J * 0.2, [0, 20]);
  addBank('mid', seller, capacity_J * 0.6, [0, 40]);
  addBank('buyer-bank', buyer, capacity_J * 0.5, [200, 0]);
  const since = mark();
  refused(() => socket(seller, 'full', 800), 'price_below_soc_floor');
  refused(() => socket(seller, 'full', 810), 'price_tick');
  const floor = refused(() => socket(seller, 'full', 900), 'price_below_soc_floor');
  assert.equal(floor.detail.min_price_mJ_per_J, Math.max(GRID_GUARDRAILS.min_socket_price_mJ_per_J, bankMinAsk_mJ(1)));
  refused(() => socket(seller, 'full', 910), 'price_tick');
  assert.equal(socket(seller, 'full', 1000).price, 1000);
  const low = refused(() => socket(seller, 'low', 1000), 'price_below_soc_floor');
  assert.ok(Math.abs(low.detail.soc - 0.2) < 1e-9);
  assert.equal(low.detail.min_price_mJ_per_J, bankMinAsk_mJ(low.detail.soc));
  assert.ok(low.detail.min_price_mJ_per_J >= 1325);
  refused(() => socket(seller, 'low', low.detail.min_price_mJ_per_J - 25), 'price_below_soc_floor');
  assert.equal(socket(seller, 'low', low.detail.min_price_mJ_per_J).price, low.detail.min_price_mJ_per_J);
  assert.equal(socket(seller, 'low', null).price, null);

  // Runtime enforcement: open a socket at 60% SoC at 1125 mJ/J (valid at 60%, floor is 1100),
  // then drain 'mid' down to ~20% SoC via grid sales so 1125 < bankMinAsk_mJ(0.2)=1325.
  // A buyer rover trying to charge at that stale 1125 socket is refused rather than served cheap energy.
  assert.equal(socket(seller, 'mid', 1125).price, 1125);
  const offer = post(seller, { kind: 'energy_sell', source: 'mid', J: 3000 * MJ, price_mJ_per_J: 1500, expires: h.time + 20 * GRID.round_ms });
  take(buyer, offer, { into: 'buyer-bank', J: 2400 * MJ });
  for (let i = 0; i < 6; i++) await h.at(h.time + GRID.round_ms);
  assert.ok(endpoint('mid').soc < 0.35, `expected mid drained below 35% SoC, got ${endpoint('mid').soc}`);
  const buggy = h.shipped('starter-buggy.json');
  h.add(make('buyer-rover', buyer, buggy, {
    pos: [10, 40],
    time: h.time,
    battery_Wh: buggy.stats.perf.battery_Wh * 0.2,
    program: [{ kind: 'charge', source: 'mid' }],
  }));
  await h.at(h.time + 60000);
  // Stale socket rejected at runtime -> rover cannot charge from it.
  assert.notEqual(h.world.get('buyer-rover').thing.current?.kind, 'charge');
  assert.ok(h.status('buyer-rover').startsWith('stopped/'), h.status('buyer-rover'));
  check(since);
});

test('no allowed price set gives a risk-free round trip through banks or sockets', () => {
  const tick = MARKET_RULES.price_tick_mJ_per_J, k = GRID_GUARDRAILS.transfer_efficiency;
  // Stored energy counts in a balance at par (1000 mJ/J of title per joule).
  const PAR = 1000;
  const prices = [];
  for (let p = MARKET_RULES.min_price_mJ_per_J; p <= 3000; p += tick) prices.push(p);
  for (let soc = 0; soc <= 1.0001; soc += 0.01) {
    const ask = bankMinAsk_mJ(soc), socketFloor = Math.max(GRID_GUARDRAILS.min_socket_price_mJ_per_J, ask);
    for (const p of prices) {
      // Buying stored energy from a bank: pay p per joule sent, keep k joules worth par.
      const bankSale = minDischargeSocForPrice(p) !== null && p >= ask && minDischargeSocForPrice(p) < soc;
      if (bankSale) assert.ok(k * PAR - p < 0, `bank ask ${p} at soc ${soc}`);
      // Charging at a socket and depositing into one's own bank: two transfer losses.
      if (p >= socketFloor) assert.ok(k * k * PAR - p < 0 && k * PAR - p < 0, `socket ${p} at soc ${soc}`);
    }
  }
  // A night-time bid at the lowest allowed price cannot be filled from anyone's storage.
  assert.equal(minDischargeSocForPrice(MARKET_RULES.min_price_mJ_per_J), null);
  assert.ok(GRID_GUARDRAILS.min_socket_price_mJ_per_J > GRID_GUARDRAILS.round_trip_efficiency * PAR);
});

test('two colluding accounts trading stored energy back and forth across a sol boundary only lose value', { timeout: 30000 }, async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  const { h, seller, buyer, capacity_J, addBank, post, take, balance, check, mark } = await colony(t, { start: boundary - 3 * GRID.round_ms });
  addBank('a', seller, capacity_J * 0.9, [0, 0]);
  addBank('b', buyer, capacity_J * 0.9, [200, 0]);
  const since = mark();
  const value = (owner) => balance(owner).balance_J;
  const start = value(seller) + value(buyer);
  let total = start;
  for (const [from, to, source, into] of [[seller, buyer, 'a', 'b'], [buyer, seller, 'b', 'a'], [seller, buyer, 'a', 'b']]) {
    const before = { from: value(from), to: value(to) };
    const price = bankMinAsk_mJ(h.world.gridEndpoint(site, source, h.time).soc) + 400;
    const offer = post(from, { kind: 'energy_sell', source, J: 50 * MJ, price_mJ_per_J: price });
    take(to, offer, { into, J: 50 * MJ });
    await h.at(h.time + 2 * GRID.round_ms);
    // The buyer never gains: it paid at least par for what arrived at 90%.
    assert.ok(value(to) < before.to, JSON.stringify({ price, before, after: value(to) }));
    const now = value(seller) + value(buyer);
    assert.ok(now < total);
    total = now;
  }
  assert.ok(h.time > boundary);
  assert.ok(total < start);
  check(since);
});
