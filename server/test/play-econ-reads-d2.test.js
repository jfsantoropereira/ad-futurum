import assert from 'node:assert/strict';
import test from 'node:test';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { MIN_PAY_J } from '../econ/store.js';
import { makeEconWrites } from '../econ/writes.js';
import { harness, make } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const site = 'jezero';
const MJ = MIN_PAY_J;

test('D2: ledger rows carry player names and ref_kind; books and gifts rows carry sibling player names while keeping every existing field', async (t) => {
  legacyMarketRules(t);
  let h, runtime;
  h = await harness(t, {
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    timers: {
      next: (skip) => runtime?.timers.next(skip) ?? null,
      fire: (...args) => runtime.timers.fire(...args),
    },
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);

  const econ = h.store.econ;
  const ada = h.player('Ada');
  const bo = h.player('Bo');
  const adaPlot = h.plot(ada, [0, 300]);
  h.plot(bo, [180, 300]);

  const bankDesign = h.design('battery-bank.json');
  const roverDesign = h.shipped('starter-buggy.json');
  const binDesign = h.design('feed-bin.json');

  h.add(make('ada-bank', ada, bankDesign, { kind: 'placement', pos: [0, 300], battery_Wh: 20_000_000 / 3600 }));
  h.add(make('bo-bank', bo, bankDesign, { kind: 'placement', pos: [180, 300], battery_Wh: 20_000_000 / 3600 }));
  h.add(make('ada-rover', ada, roverDesign, { pos: [30, 0] }));
  h.add(make('ada-gift-rover', ada, roverDesign, { pos: [50, 0] }));
  h.add(make('bo-bin', bo, binDesign, { kind: 'placement', pos: [190, 300] }));

  const market = makeMarket({ econ, stage: h.world });
  const writes = makeEconWrites({ econ, stage: h.world });
  const reads = makeEconReads({ econ, stage: h.world, market });

  // 1. Payment (ref: null -> ref_kind: null)
  writes.pay(ada, { site, to: bo.id, J: MJ });

  // 2. Open gift -> check reads.gifts and holdings.gifts, then accept thing gift (ref_kind: 'thing')
  const thingGift = writes.give(ada, { thing: 'ada-gift-rover', to: bo.id });
  const openGifts = reads.gifts(site).gifts;
  assert.equal(openGifts.length, 1);
  assert.equal(openGifts[0].from_id, ada.id);
  assert.equal(openGifts[0].from_name, 'Ada');
  assert.equal(openGifts[0].to_id, bo.id);
  assert.equal(openGifts[0].to_name, 'Bo');
  const adaHoldingsGift = reads.market(site, 'holdings', undefined, ada).gifts[0];
  assert.equal(adaHoldingsGift.from_name, 'Ada');
  assert.equal(adaHoldingsGift.to_name, 'Bo');
  writes.accept(bo, { id: thingGift.id });

  // 3. Plot gift (ref_kind: 'plot')
  const extraPlot = h.world.land.grant(ada, site, { pos: [360, 300], side_m: 120 }).parcel;
  const plotGift = writes.give(ada, { plot: extraPlot.id, to: bo.id });
  writes.accept(bo, { id: plotGift.id });

  // 4. Sell offer -> offers book, then take -> trades book & 'trade' ledger (ref_kind: 'offer')
  const offer = market.write.post(ada, { kind: 'sell', site, thing: 'ada-rover', price_J: 2 * MJ, expires: h.time + 60_000 });
  const offersBook = reads.market(site, 'offers').offers;
  assert.equal(offersBook[0].owner_id, ada.id);
  assert.equal(offersBook[0].owner_name, 'Ada');
  market.write.take(bo, { id: offer.id });
  const tradesBook = reads.market(site, 'trades').trades;
  assert.equal(tradesBook[0].buyer_id, bo.id);
  assert.equal(tradesBook[0].buyer_name, 'Bo');
  assert.equal(tradesBook[0].seller_id, ada.id);
  assert.equal(tradesBook[0].seller_name, 'Ada');

  // 5. Rental -> open rentals book (renter_name: null), then take -> active rental (renter_name: 'Ada'), then return -> 'rent' ledger (ref_kind: 'rental')
  const rental = market.write.post(bo, { kind: 'rent', site, thing: 'ada-rover', price_J_per_sol: 100, max_sols: 2, deposit_J: 1 });
  const openRentals = reads.market(site, 'rentals').rentals;
  assert.equal(openRentals[0].owner_name, 'Bo');
  assert.equal(openRentals[0].lessor_id, bo.id);
  assert.equal(openRentals[0].lessor_name, 'Bo');
  assert.equal(openRentals[0].renter_id, null);
  assert.equal(openRentals[0].renter_name, null);
  market.write.take(ada, { id: rental.id, sols: 1 });
  const activeRentals = reads.market(site, 'rentals').rentals;
  assert.equal(activeRentals[0].renter_id, ada.id);
  assert.equal(activeRentals[0].renter_name, 'Ada');
  market.write.close(ada, { id: rental.id, action: 'return' });

  // 6. Loan -> open loans book (lender_name: null), then take -> active loan (lender_name: 'Ada'), then repay -> 'loan' & 'repay' ledger (ref_kind: 'loan')
  const loan = market.write.post(bo, { kind: 'loan', site, pledge: { thing: 'ada-rover' }, J: 500, repay_J: 501, due: h.time + 60_000 });
  const openLoans = reads.market(site, 'loans').loans;
  assert.equal(openLoans[0].owner_name, 'Bo');
  assert.equal(openLoans[0].borrower_id, bo.id);
  assert.equal(openLoans[0].borrower_name, 'Bo');
  assert.equal(openLoans[0].lender_id, null);
  assert.equal(openLoans[0].lender_name, null);
  market.write.take(ada, { id: loan.id });
  const activeLoans = reads.market(site, 'loans').loans;
  assert.equal(activeLoans[0].lender_id, ada.id);
  assert.equal(activeLoans[0].lender_name, 'Ada');
  market.write.close(bo, { id: loan.id, action: 'repay' });

  // 7. Socket -> sockets book (owner_name)
  market.write.socket(bo, { bank: 'bo-bank', price: 800 });
  const socketsBook = reads.market(site, 'sockets').sockets;
  assert.equal(socketsBook[0].owner_id, bo.id);
  assert.equal(socketsBook[0].owner_name, 'Bo');

  // 8. Soil order + power order with active grid link -> orders book & holdings.promises (owner_name + link taker_name/seller_name/buyer_name)
  market.write.post(bo, { kind: 'delivery', site, bin: 'bo-bin', soil: 'any', m3: 0.5, price_J_per_m3: 100, expires: h.time + 60_000 });
  const energySell = market.write.post(bo, { kind: 'energy_sell', site, source: 'bo-bank', J: MJ, price_mJ_per_J: 1000, expires: h.time + 120_000 });
  market.write.take(ada, { id: energySell.id, into: 'ada-bank' });

  const soilOrders = reads.market(site, 'orders', undefined, undefined, 'soil').orders;
  assert.equal(soilOrders[0].owner_id, bo.id);
  assert.equal(soilOrders[0].owner_name, 'Bo');

  const powerOrders = reads.market(site, 'orders', undefined, undefined, 'power').orders;
  assert.equal(powerOrders[0].owner_id, bo.id);
  assert.equal(powerOrders[0].owner_name, 'Bo');
  assert.equal(powerOrders[0].links[0].taker_id, ada.id);
  assert.equal(powerOrders[0].links[0].taker_name, 'Ada');
  assert.equal(powerOrders[0].links[0].seller, bo.id);
  assert.equal(powerOrders[0].links[0].seller_name, 'Bo');
  assert.equal(powerOrders[0].links[0].buyer, ada.id);
  assert.equal(powerOrders[0].links[0].buyer_name, 'Ada');

  const adaPromises = reads.market(site, 'holdings', undefined, ada).promises;
  const gridLinkPromise = adaPromises.find((p) => p.kind === 'grid_link');
  assert.ok(gridLinkPromise);
  assert.equal(gridLinkPromise.owner_name, 'Bo');
  assert.equal(gridLinkPromise.taker_name, 'Ada');
  assert.equal(gridLinkPromise.seller_name, 'Bo');
  assert.equal(gridLinkPromise.buyer_name, 'Ada');

  // 9. Synthetic ledger rows for remaining kinds (socket, delivery, default, bank_recovery, rent_bank rental vs thing)
  // plus a delivery receipt to verify deliveries book player names.
  h.store.transaction(() => {
    econ.transfer(h.time, site, 'socket', ada.id, bo.id, 100, 'bo-bank');
    econ.transfer(h.time, site, 'bank_recovery', bo.id, ada.id, 0, 'ada-bank');
    econ.transfer(h.time, site, 'rent_bank', bo.id, ada.id, 100, String(rental.id));
    econ.transfer(h.time, site, 'rent_bank', bo.id, ada.id, 100, 'ada-bank');
    econ.transfer(h.time, site, 'default', ada.id, bo.id, 0, String(loan.id));
    const delEntry = econ.transfer(h.time, site, 'delivery', bo.id, ada.id, 50, String(energySell.id));
    econ.market.logDelivery(delEntry.seq, {
      kind: 'energy', site, time: h.time, order_id: energySell.id,
      bank: 'bo-bank', bank_owner: bo.id, giver_id: 'ada-rover', giver_owner: ada.id,
      ordered_J: MJ, price_mJ_per_J: 1000, given_mJ: 50000, delivered_mJ: 45000, price_J: 50,
    });
    const soilEntry = econ.transfer(h.time, site, 'delivery', bo.id, ada.id, 25, '999');
    econ.market.logDelivery(soilEntry.seq, {
      site, time: h.time, order_id: 999,
      giver_id: 'ada-rover', giver_owner: ada.id, bin_id: 'bo-bin', bin_owner: bo.id,
      soil: [0.25, 0], m3: 0.25, cost_mJ: 1000, price_J: 25, price_J_per_m3: 100, cost_J_per_m3: 4, ordered_m3: 0.5, wanted: 'any',
    });
  });

  const deliveries = reads.market(site, 'deliveries', undefined, undefined, 'all').deliveries;
  const energyDel = deliveries.find((d) => d.kind === 'energy');
  assert.equal(energyDel.bank_owner, bo.id);
  assert.equal(energyDel.bank_owner_name, 'Bo');
  assert.equal(energyDel.giver_owner, ada.id);
  assert.equal(energyDel.giver_owner_name, 'Ada');
  const soilDel = deliveries.find((d) => d.bin_id === 'bo-bin');
  assert.equal(soilDel.bin_owner, bo.id);
  assert.equal(soilDel.bin_owner_name, 'Bo');
  assert.equal(soilDel.giver_owner, ada.id);
  assert.equal(soilDel.giver_owner_name, 'Ada');

  // 10. Check every ledger entry has from_name, to_name, ref_kind and preserves existing fields.
  const { entries } = reads.ledger(site);
  for (const e of entries) {
    assert.ok(Object.hasOwn(e, 'from_id') && Object.hasOwn(e, 'from_name'));
    assert.ok(Object.hasOwn(e, 'to_id') && Object.hasOwn(e, 'to_name'));
    assert.ok(Object.hasOwn(e, 'ref') && Object.hasOwn(e, 'ref_kind'));
    assert.equal(e.from_name, e.from_id === ada.id ? 'Ada' : 'Bo');
    assert.equal(e.to_name, e.to_id === ada.id ? 'Ada' : 'Bo');
  }

  const byKindRef = (kind, refTest = () => true) => entries.find((e) => e.kind === kind && refTest(e.ref));
  assert.equal(byKindRef('pay').ref, null);
  assert.equal(byKindRef('pay').ref_kind, null);
  assert.equal(byKindRef('give', (r) => r === 'ada-gift-rover').ref_kind, 'thing');
  assert.equal(byKindRef('give', (r) => r === extraPlot.id).ref_kind, 'plot');
  assert.equal(byKindRef('trade').ref_kind, 'offer');
  assert.equal(byKindRef('rent').ref_kind, 'rental');
  assert.equal(byKindRef('rent_bank', (r) => r === String(rental.id)).ref_kind, 'rental');
  assert.equal(byKindRef('rent_bank', (r) => r === 'ada-bank').ref_kind, 'thing');
  assert.equal(byKindRef('loan').ref_kind, 'loan');
  assert.equal(byKindRef('repay').ref_kind, 'loan');
  assert.equal(byKindRef('default').ref_kind, 'loan');
  assert.equal(byKindRef('delivery').ref_kind, 'order');
  assert.equal(byKindRef('socket').ref_kind, 'thing');
  assert.equal(byKindRef('bank_recovery').ref_kind, 'thing');
  assert.ok(adaPlot.id);
});
