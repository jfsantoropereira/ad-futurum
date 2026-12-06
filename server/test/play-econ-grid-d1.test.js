import assert from 'node:assert/strict';
import test from 'node:test';
import { auditEconomy } from '../econ/audit.js';
import { energyTerms, settleEnergy } from '../econ/delivery.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { makeEconWrites } from '../econ/writes.js';
import { GRID } from '../grid-config.js';
import { GRID_INVOICES } from '../econ/grid-payments.js';
import { makeDesign } from '../input.js';
import { harness, make, stockThing } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const site = 'jezero', MJ = 1e6;

async function setupColony(t) {
  legacyMarketRules(t);
  const previousInterval = GRID_INVOICES.interval_ms;
  GRID_INVOICES.interval_ms = 0;
  t.after(() => { GRID_INVOICES.interval_ms = previousInterval; });
  let runtime;
  const h = await harness(t, {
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
  const fabDesign = h.design('fabricator.json');
  const hull = makeDesign({ name: 'ISRU Steel Block', kind: 'structure',
    parts: [{ type: 'box', material: 'steel', size: [0.5, 0.5, 0.5] }] });
  h.store.transaction(() => h.store.putDesign(buyer.id, hull, true));
  const addBank = (id, owner, J, pos) => h.add(make(id, owner, bank,
    { kind: 'placement', pos, time: h.time, battery_Wh: J / 3600 }));
  const addFab = (id, owner, pos) => {
    const maker = stockThing(make(id, owner, fabDesign, { kind: 'placement', pos, time: h.time, battery_Wh: 0 }), hull, { multiplier: 1.5 });
    h.add(maker);
    h.world.command(owner, id, { kind: 'build', design_id: hull.id });
  };
  const market = () => makeMarket({ econ: h.store.econ, stage: h.world });
  const reads = () => makeEconReads({ econ: h.store.econ, stage: h.world, market: market() });
  const writes = () => makeEconWrites({ econ: h.store.econ, stage: h.world });
  const post = (owner, input) => market().write.post(owner, { site, expires: h.time + 3_600_000, ...input });
  const take = (owner, offer, input) => market().write.take(owner, { id: offer.id, ...input });
  const tape = () => reads().market(site, 'deliveries', undefined, undefined, 'power').deliveries;
  const check = () => assert.deepEqual([...auditEconomy({ econ: h.store.econ, world: h.world })], []);
  return { h, seller, buyer, addBank, addFab, market, reads, writes, post, take, tape, check };
}

test('D1: power market_take and redeem links state sent/received sides and transfer_efficiency', async (t) => {
  const { h, seller, buyer, addBank, addFab, market, reads, writes, post, take, tape, check } = await setupColony(t);
  addBank('seller-bank', seller, 200 * MJ, [0, 0]);
  addBank('buyer-bank', buyer, 50 * MJ, [200, 0]);
  addFab('buyer-fab', buyer, [220, 0]);

  // 1. Taking an energy_sell order into a bank: J counts sent, 0.9 arrives, credit_mJ_per_J paired with transfer_efficiency.
  const sellOffer = post(seller, { kind: 'energy_sell', source: 'seller-bank', J: 100 * MJ, price_mJ_per_J: 850 });
  const sellTakeBank = take(buyer, sellOffer, { into: 'buyer-bank', J: 20 * MJ });
  assert.equal(sellTakeBank.J, 100 * MJ);
  const bankSellLink = sellTakeBank.links.find((l) => l.id === sellTakeBank.link_id);
  assert.equal(bankSellLink.limit_mJ, 20 * MJ * 1000);
  assert.equal(bankSellLink.limit_side, 'sent');
  assert.equal(bankSellLink.limit_sent_J, 20 * MJ);
  assert.equal(bankSellLink.limit_received_J, 18 * MJ);
  assert.equal(bankSellLink.credit_mJ_per_J, 900);
  assert.equal(bankSellLink.transfer_efficiency, 0.9);

  // Also visible in holdings.promises (grid_link row).
  const holdings = reads().market(site, 'holdings', undefined, buyer);
  const linkPromise = holdings.promises.find((p) => p.id === sellTakeBank.link_id);
  assert.equal(linkPromise.limit_side, 'sent');
  assert.equal(linkPromise.limit_sent_J, 20 * MJ);
  assert.equal(linkPromise.limit_received_J, 18 * MJ);
  assert.equal(linkPromise.credit_mJ_per_J, 900);
  assert.equal(linkPromise.transfer_efficiency, 0.9);

  // 2. Taking an energy_sell order into a fabricator: 100% arrives.
  const sellTakeFab = take(buyer, sellOffer, { into: 'buyer-fab', J: 10 * MJ });
  const fabSellLink = sellTakeFab.links.find((l) => l.id === sellTakeFab.link_id);
  assert.equal(fabSellLink.limit_side, 'sent');
  assert.equal(fabSellLink.limit_sent_J, 10 * MJ);
  assert.equal(fabSellLink.limit_received_J, 10 * MJ);
  assert.equal(fabSellLink.transfer_efficiency, 1);
  assert.equal(fabSellLink.credit_mJ_per_J, undefined);

  // 3. Taking an energy buy order into a bank: J counts received, sent is ceil(limit_mJ / 0.9).
  const buyBank = post(buyer, { kind: 'energy', into: 'buyer-bank', J: 20 * MJ, price_mJ_per_J: 900 });
  const buyTakeBankExact = take(seller, buyBank, { source: 'seller-bank', J: 9 * MJ });
  assert.equal(buyTakeBankExact.J, 20 * MJ);
  const bankBuyLink1 = buyTakeBankExact.links.find((l) => l.id === buyTakeBankExact.link_id);
  assert.equal(bankBuyLink1.limit_mJ, 9 * MJ * 1000);
  assert.equal(bankBuyLink1.limit_side, 'received');
  assert.equal(bankBuyLink1.limit_sent_J, 10 * MJ);
  assert.equal(bankBuyLink1.limit_received_J, 9 * MJ);
  assert.equal(bankBuyLink1.transfer_efficiency, 0.9);

  // Non-multiple-of-9 received J uses ceiling on sent mJ.
  const buyTakeBankCeil = take(seller, buyBank, { source: 'seller-bank', J: 10 * MJ });
  const bankBuyLink2 = buyTakeBankCeil.links.find((l) => l.id === buyTakeBankCeil.link_id);
  assert.equal(bankBuyLink2.limit_side, 'received');
  assert.equal(bankBuyLink2.limit_sent_J, 11111111.112);
  assert.equal(bankBuyLink2.limit_received_J, 10 * MJ);
  assert.equal(bankBuyLink2.transfer_efficiency, 0.9);

  // 4. Taking an energy buy order into a fabricator: J counts received, 100% arrives.
  const buyFab = post(buyer, { kind: 'energy', into: 'buyer-fab', J: 5 * MJ, price_mJ_per_J: 900 });
  const buyTakeFab = take(seller, buyFab, { source: 'seller-bank', J: 5 * MJ });
  const fabBuyLink = buyTakeFab.links.find((l) => l.id === buyTakeFab.link_id);
  assert.equal(fabBuyLink.limit_side, 'received');
  assert.equal(fabBuyLink.limit_sent_J, 5 * MJ);
  assert.equal(fabBuyLink.limit_received_J, 5 * MJ);
  assert.equal(fabBuyLink.transfer_efficiency, 1);

  // 5. Redeem into a bank (and top-up) + redeem into a fabricator.
  writes().pay(seller, { to: buyer.id, site, J: 30 * MJ });
  const redeemBank = market().write.redeem(buyer, { site, source: 'seller-bank', into: 'buyer-bank', J: 10 * MJ });
  assert.equal(redeemBank.links[0].limit_side, 'sent');
  assert.equal(redeemBank.links[0].limit_sent_J, 10 * MJ);
  assert.equal(redeemBank.links[0].limit_received_J, 9 * MJ);
  assert.equal(redeemBank.links[0].transfer_efficiency, 0.9);
  assert.equal(redeemBank.links[0].received_mJ, 0);

  const topped = market().write.redeem(buyer, { site, source: 'seller-bank', into: 'buyer-bank', J: 5 * MJ });
  assert.equal(topped.links[0].limit_side, 'sent');
  assert.equal(topped.links[0].limit_sent_J, 15 * MJ);
  assert.equal(topped.links[0].limit_received_J, 13.5 * MJ);
  assert.equal(topped.links[0].transfer_efficiency, 0.9);

  // Cancel bank redeem so we can test fabricator redeem on the same source.
  market().write.close(buyer, { id: redeemBank.id, action: 'cancel' });
  const redeemFab = market().write.redeem(buyer, { site, source: 'seller-bank', into: 'buyer-fab', J: 5 * MJ });
  assert.equal(redeemFab.links[0].limit_side, 'sent');
  assert.equal(redeemFab.links[0].limit_sent_J, 5 * MJ);
  assert.equal(redeemFab.links[0].limit_received_J, 5 * MJ);
  assert.equal(redeemFab.links[0].transfer_efficiency, 1);

  // 6. Settle one grid round and verify grid receipts include transfer_efficiency beside credit_mJ_per_J.
  await h.at(h.time + GRID.round_ms);
  const receipts = tape();
  assert.ok(receipts.length > 0);
  const bankReceipts = receipts.filter((r) => r.credit_mJ_per_J !== undefined);
  assert.ok(bankReceipts.length > 0);
  for (const r of bankReceipts) assert.equal(r.transfer_efficiency, 0.9);
  const fabReceipts = receipts.filter((r) => r.into_kind === 'fabricator');
  assert.ok(fabReceipts.length > 0);
  for (const r of fabReceipts) assert.equal(r.transfer_efficiency, 1);

  check();
});

test('D1: energyTerms and settleEnergy include transfer_efficiency beside credit_mJ_per_J', async (t) => {
  const terms = energyTerms({ bank: 'buyer-bank', J: 10 * MJ, price_mJ_per_J: 900, expires: 10_000 }, 0, true);
  assert.equal(terms.credit_mJ_per_J, 900);
  assert.equal(terms.transfer_efficiency, 0.9);

  const fabTerms = energyTerms({ bank: 'buyer-fab', J: 10 * MJ, price_mJ_per_J: 900, expires: 10_000 }, 0, false);
  assert.equal(fabTerms.credit_mJ_per_J, undefined);

  const { h, seller, buyer, addBank, post, tape } = await setupColony(t);
  addBank('buyer-bank', buyer, 50 * MJ, [200, 0]);
  const order = post(buyer, { kind: 'energy', into: 'buyer-bank', J: 10 * MJ, price_mJ_per_J: 900 });
  const stored = h.store.econ.market.get(order.id);
  assert.equal(stored.terms.credit_mJ_per_J, 900);
  assert.equal(stored.terms.transfer_efficiency, 0.9);

  settleEnergy(h.store.econ, {
    tag: { kind: 'energy', id: order.id, seller: seller.id, buyer: buyer.id, price: 900 },
    site, time: h.time + 1000, giver_id: 'rover-1', giver_owner: seller.id,
    bank: 'buyer-bank', bank_owner: buyer.id, given_mJ: 1_000_000, delivered_mJ: 900_000,
  });
  const receipt = tape().find((r) => r.kind === 'energy' && r.order_id === order.id);
  assert.equal(receipt.credit_mJ_per_J, 900);
  assert.equal(receipt.transfer_efficiency, 0.9);
});
