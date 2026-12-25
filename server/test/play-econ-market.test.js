import assert from 'node:assert/strict';
import test from 'node:test';
import { SOL_MS } from '../../shared/marstime.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { addShipped, harness, make } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const site = 'jezero', MJ = 1_000_000, sol = Math.ceil(SOL_MS);

async function setup(t) {
  let runtime;
  const h = await harness(t, {
    timers: {
      next: (skip) => runtime ? runtime.timers.next(skip) : null,
      fire: (...args) => runtime.timers.fire(...args),
    },
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    socket: (...args) => runtime?.socket(...args) ?? null,
    lessor: (id) => runtime?.lessor(id) ?? null,
    delivery: (...args) => runtime?.delivery(...args) ?? null,
    energyDelivery: (...args) => runtime?.energyDelivery(...args) ?? null,
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
    meter: (...args) => runtime ? runtime.meter(...args) : h.store.econ.meter(...args),
  });
  const a = h.player('Ada'), b = h.player('Bo');
  const plotA = h.plot(a, [0, 300]), plotB = h.plot(b, [200, 300]);
  const rover = h.design('starter-buggy.json');
  const bank = h.design('battery-bank.json');
  const binDesign = h.design('feed-bin.json');
  h.add(make('bank-a', a, bank, { pos: [0, 300], kind: 'placement', battery_Wh: 500 * MJ / 3600 }));
  h.add(make('bank-b', b, bank, { pos: [200, 300], kind: 'placement', battery_Wh: 500 * MJ / 3600 }));
  h.add(make('rover-a', a, rover, { pos: [10, 300], battery_Wh: rover.stats.perf.battery_Wh / 2 }));
  h.add(make('rover-b', b, rover, { pos: [210, 300], battery_Wh: rover.stats.perf.battery_Wh / 2 }));
  h.add(make('bin-a', a, binDesign, { pos: [-20, 300], kind: 'placement' }));
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const market = makeMarket({ econ: h.store.econ, stage: h.world });
  const reads = makeEconReads({ econ: h.store.econ, stage: h.world, market });
  return { h, a, b, plotA, plotB, rover, bank, binDesign, market, write: market.write, reads, runtime };
}

function expectBadInput(fn, field, reasonPattern) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected bad_input for field ${field}, but did not throw`);
  assert.equal(caught.status, 400, `expected status 400, got ${caught.status} (${caught.message})`);
  assert.equal(caught.message, 'bad_input', `expected bad_input, got ${caught.message}`);
  assert.equal(caught.field, field, `expected field "${field}", got "${caught.field}" (reason: ${caught.reason})`);
  assert.equal(typeof caught.reason, 'string', `expected string reason for field "${field}"`);
  assert.ok(caught.reason.length > 0, `expected non-empty reason for field "${field}"`);
  if (reasonPattern) assert.match(caught.reason, reasonPattern);
  return caught;
}

test('C1: market_post bad_input names field and reason for every kind', async (t) => {
  const { h, a, plotA, rover, write } = await setup(t);
  const exp = h.time + 60_000;

  // Non-object and kind errors.
  expectBadInput(() => write.post(a, null), 'input', /object/i);
  expectBadInput(() => write.post(a, []), 'input', /object/i);
  expectBadInput(() => write.post(a, {}), 'kind', /sell.*buy.*rent.*loan.*delivery.*energy.*energy_sell/);
  expectBadInput(() => write.post(a, { kind: 'swap' }), 'kind', /swap.*sell.*buy.*rent.*loan.*delivery.*energy.*energy_sell/);
  expectBadInput(() => write.post(a, { kind: 42 }), 'kind', /string/i);

  // Unknown field for a kind.
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 10, expires: exp, bogus: 1 }), 'bogus', /allowed/i);

  // sell
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', expires: exp }), 'price_J', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: '100', expires: exp }), 'price_J', /whole.*string|string/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 1.5, expires: exp }), 'price_J', /whole/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: -5, expires: exp }), 'price_J', /at least 0|>= 0/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 100 }), 'expires', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 100, expires: 'soon' }), 'expires', /string/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 100, expires: h.time }), 'expires', /future/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 100, expires: h.time + 8 * sol }), 'expires', /7 sols/i);
  expectBadInput(() => write.post(a, { kind: 'sell', price_J: 100, expires: exp }), 'thing', /thing.*plot/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'rover-a', plot: plotA.id, price_J: 100, expires: exp }), 'plot', /not both/i);
  expectBadInput(() => write.post(a, { kind: 'sell', thing: 'BAD ID', price_J: 100, expires: exp }), 'thing', /thing id/i);
  expectBadInput(() => write.post(a, { kind: 'sell', plot: 'BAD PLOT', price_J: 100, expires: exp }), 'plot', /plot id/i);

  // buy
  expectBadInput(() => write.post(a, { kind: 'buy', site, price_J: 100, expires: exp }), 'design_id', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'buy', site, design_id: 'short', price_J: 100, expires: exp }), 'design_id', /12/i);

  // rent
  expectBadInput(() => write.post(a, { kind: 'rent', price_J_per_sol: 100, max_sols: 2, deposit_J: 0 }), 'thing', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'rent', thing: 'rover-a', max_sols: 2, deposit_J: 0 }), 'price_J_per_sol', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'rent', thing: 'rover-a', price_J_per_sol: '10', max_sols: 2, deposit_J: 0 }), 'price_J_per_sol', /string/i);
  expectBadInput(() => write.post(a, { kind: 'rent', thing: 'rover-a', price_J_per_sol: 10, max_sols: 0, deposit_J: 0 }), 'max_sols', /at least 1/i);
  expectBadInput(() => write.post(a, { kind: 'rent', thing: 'rover-a', price_J_per_sol: 10, max_sols: 2 }), 'deposit_J', /missing/i);

  // loan
  expectBadInput(() => write.post(a, { kind: 'loan', J: 100, repay_J: 110, due: exp }), 'pledge', /object|missing|required/i);
  expectBadInput(() => write.post(a, { kind: 'loan', pledge: { thing: 'rover-a', extra: 1 }, J: 100, repay_J: 110, due: exp }), 'pledge.extra', /allowed/i);
  expectBadInput(() => write.post(a, { kind: 'loan', pledge: {}, J: 100, repay_J: 110, due: exp }), 'pledge.thing', /pledge\.thing.*pledge\.plot/i);
  expectBadInput(() => write.post(a, { kind: 'loan', pledge: { thing: 'rover-a' }, J: 0, repay_J: 110, due: exp }), 'J', /at least 1/i);
  expectBadInput(() => write.post(a, { kind: 'loan', pledge: { thing: 'rover-a' }, J: 100, repay_J: '110', due: exp }), 'repay_J', /string/i);
  expectBadInput(() => write.post(a, { kind: 'loan', pledge: { thing: 'rover-a' }, J: 100, repay_J: 110, due: h.time }), 'due', /future/i);

  // delivery
  expectBadInput(() => write.post(a, { kind: 'delivery', soil: 'dust', m3: 1, price_J_per_m3: 10, expires: exp }), 'bin', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'delivery', bin: 'bin-a', soil: 'gravel', m3: 1, price_J_per_m3: 10, expires: exp }), 'soil', /dust.*regolith.*any/);
  expectBadInput(() => write.post(a, { kind: 'delivery', bin: 'bin-a', soil: 'dust', m3: 0, price_J_per_m3: 10, expires: exp }), 'm3', /greater than 0/i);
  expectBadInput(() => write.post(a, { kind: 'delivery', bin: 'bin-a', soil: 'dust', m3: '1', price_J_per_m3: 10, expires: exp }), 'm3', /string/i);
  expectBadInput(() => write.post(a, { kind: 'delivery', bin: 'bin-a', soil: 'dust', m3: 1, price_J_per_m3: 1.2, expires: exp }), 'price_J_per_m3', /whole/i);
  expectBadInput(() => write.post(a, { kind: 'delivery', bin: 'bin-a', soil: 'dust', m3: 1, price_J_per_m3: 10, expires: h.time }), 'expires', /future/i);

  // energy
  expectBadInput(() => write.post(a, { kind: 'energy', J: 1000, price_mJ_per_J: 900, expires: exp }), 'into', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'energy', into: 'bank-a', J: '1000', price_mJ_per_J: 900, expires: exp }), 'J', /string/i);
  expectBadInput(() => write.post(a, { kind: 'energy', into: 'bank-a', J: 1000, expires: exp }), 'price_mJ_per_J', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'energy', into: 'bank-a', J: 1000, price_mJ_per_J: 900, expires: h.time + 8 * sol }), 'expires', /7 sols/i);

  // energy_sell
  expectBadInput(() => write.post(a, { kind: 'energy_sell', J: 1000, price_mJ_per_J: 900, expires: exp }), 'source', /missing/i);
  expectBadInput(() => write.post(a, { kind: 'energy_sell', source: 'bank-a', J: 0, price_mJ_per_J: 900, expires: exp }), 'J', /at least 1/i);
  expectBadInput(() => write.post(a, { kind: 'energy_sell', source: 'bank-a', J: 1000, price_mJ_per_J: -1, expires: exp }), 'price_mJ_per_J', /at least 0/i);
  expectBadInput(() => write.post(a, { kind: 'energy_sell', source: 'bank-a', J: 1000, price_mJ_per_J: 900 }), 'expires', /missing/i);

  // Valid buy still works.
  const buyOffer = write.post(a, { kind: 'buy', site, design_id: rover.id, price_J: 100, expires: exp });
  assert.equal(buyOffer.kind, 'buy');
});

test('C1: market_take, market_close, socket_set and redeem bad_input name field and reason', async (t) => {
  legacyMarketRules(t);
  const { h, a, b, rover, write } = await setup(t);
  const exp = h.time + 60_000;
  const sell = write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 100, expires: exp });
  const buy = write.post(a, { kind: 'buy', site, design_id: rover.id, price_J: 100, expires: exp });
  const delivery = write.post(a, { kind: 'delivery', bin: 'bin-a', soil: 'any', m3: 1, price_J_per_m3: 10, expires: exp });
  const energyBuy = write.post(a, { kind: 'energy', into: 'bank-a', J: 2 * MJ, price_mJ_per_J: 875, expires: exp });
  const energySell = write.post(a, { kind: 'energy_sell', source: 'bank-a', J: 2 * MJ, price_mJ_per_J: 900, expires: exp });

  // market_take
  expectBadInput(() => write.take(b, null), 'input', /object/i);
  expectBadInput(() => write.take(b, { id: sell.id, extra: 1 }), 'extra', /allowed/i);
  expectBadInput(() => write.take(b, {}), 'id', /missing/i);
  expectBadInput(() => write.take(b, { id: 'abc' }), 'id', /id/i);
  expectBadInput(() => write.take(b, { id: sell.id, to_fraction: 0.2 }), 'to_fraction', /energy/i);
  expectBadInput(() => write.take(b, { id: sell.id, source: 'bank-b' }), 'source', /energy/i);
  expectBadInput(() => write.take(b, { id: sell.id, into: 'bank-b' }), 'into', /energy_sell/i);
  expectBadInput(() => write.take(b, { id: sell.id, J: 100 }), 'J', /energy/i);
  expectBadInput(() => write.take(b, { id: sell.id, thing: 'rover-b' }), 'thing', /sell/i);
  expectBadInput(() => write.take(b, { id: sell.id, sols: 1 }), 'sols', /rent/i);
  expectBadInput(() => write.take(b, { id: buy.id }), 'thing', /missing/i);
  expectBadInput(() => write.take(b, { id: delivery.id }), 'thing', /missing/i);
  expectBadInput(() => write.take(b, { id: delivery.id, thing: 'rover-b', sols: 1 }), 'sols', /rent/i);
  expectBadInput(() => write.take(b, { id: energyBuy.id, to_fraction: 0.2 }), 'to_fraction', /thing/i);
  expectBadInput(() => write.take(b, { id: energyBuy.id, thing: 'rover-b', source: 'bank-b', to_fraction: 0.2 }), 'to_fraction', /source/i);
  expectBadInput(() => write.take(b, { id: energyBuy.id, thing: 'rover-b', to_fraction: '0.2' }), 'to_fraction', /string/i);
  expectBadInput(() => write.take(b, { id: energyBuy.id, thing: 'rover-b', to_fraction: 2 }), 'to_fraction', /between/i);
  expectBadInput(() => write.take(b, { id: energyBuy.id, source: 'bank-b', into: 'bank-b' }), 'into', /source/i);
  expectBadInput(() => write.take(b, { id: energySell.id, into: 'bank-b', source: 'bank-b' }), 'source', /into/i);
  expectBadInput(() => write.take(b, { id: energySell.id, into: 'bank-b', J: '100' }), 'J', /string/i);

  // Cancel sell so we can post a rent listing for rover-a.
  write.close(a, { id: sell.id, action: 'cancel' });
  const rent = write.post(a, { kind: 'rent', thing: 'rover-a', price_J_per_sol: 100, max_sols: 3, deposit_J: 50 });
  expectBadInput(() => write.take(b, { id: rent.id }), 'sols', /missing/i);
  expectBadInput(() => write.take(b, { id: rent.id, sols: '2' }), 'sols', /string/i);
  expectBadInput(() => write.take(b, { id: rent.id, sols: 1.5 }), 'sols', /whole/i);
  const over = expectBadInput(() => write.take(b, { id: rent.id, sols: 5 }), 'sols', /at most 3/i);
  assert.equal(over.detail?.max, 3);

  // market_close
  expectBadInput(() => write.close(a, null), 'input', /object/i);
  expectBadInput(() => write.close(a, { id: rent.id, action: 'cancel', extra: true }), 'extra', /allowed/i);
  expectBadInput(() => write.close(a, { action: 'cancel' }), 'id', /missing/i);
  expectBadInput(() => write.close(a, { id: 0, action: 'cancel' }), 'id', /positive|>= 1/i);

  // socket_set
  expectBadInput(() => write.socket(a, null), 'input', /object/i);
  expectBadInput(() => write.socket(a, { bank: 'bank-a', price: 100, extra: 1 }), 'extra', /allowed/i);
  expectBadInput(() => write.socket(a, { price: 100 }), 'bank', /missing/i);
  expectBadInput(() => write.socket(a, { bank: 'bank-a' }), 'price', /missing/i);
  expectBadInput(() => write.socket(a, { bank: 'bank-a', price: '100' }), 'price', /string/i);
  expectBadInput(() => write.socket(a, { bank: 'bank-a', price: 0.5 }), 'price', /whole/i);
  expectBadInput(() => write.socket(a, { bank: 'bank-a', price: -1 }), 'price', /at least 0/i);
  assert.equal(write.socket(a, { bank: 'bank-a', price: null }).price, null);

  // redeem unknown field
  expectBadInput(() => write.redeem(a, { site, source: 'bank-b', into: 'bank-a', J: MJ, extra: 1 }), 'extra', /allowed/i);
});

test('C5: not_a_bin says what the thing is and what a bin must be in reason and detail', async (t) => {
  const { h, a, binDesign, write } = await setup(t);
  const exp = h.time + 600_000;
  // A machine with a hopper (like stock feed-bin landed as kind: "machine").
  h.add(make('machine-bin', a, binDesign, { pos: [-30, 300], kind: 'machine', deployed: true }));
  // An undeployed placement with a hopper.
  h.add(make('folded-bin', a, binDesign, { pos: [-40, 300], kind: 'placement', deployed: false }));

  const expectNotABin = (bin) => {
    let caught;
    try {
      write.post(a, { kind: 'delivery', bin, soil: 'any', m3: 0.5, price_J_per_m3: 10, expires: exp });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `expected not_a_bin for ${bin}`);
    assert.equal(caught.status, 409);
    assert.equal(caught.message, 'not_a_bin');
    assert.equal(caught.field, 'bin');
    assert.equal(typeof caught.reason, 'string');
    assert.match(caught.reason, /deployed placement with a hopper/i);
    assert.equal(caught.detail?.thing, bin);
    assert.equal(caught.detail?.required_kind, 'placement');
    assert.equal(caught.detail?.required_deployed, true);
    return caught;
  };

  const machineErr = expectNotABin('machine-bin');
  assert.match(machineErr.reason, /machine/i);
  assert.equal(machineErr.detail.kind, 'machine');
  assert.equal(machineErr.detail.deployed, true);
  assert.ok(machineErr.detail.hopper_m3 > 0);

  const foldedErr = expectNotABin('folded-bin');
  assert.match(foldedErr.reason, /undeployed/i);
  assert.equal(foldedErr.detail.kind, 'placement');
  assert.equal(foldedErr.detail.deployed, false);
  assert.ok(foldedErr.detail.hopper_m3 > 0);

  const bankErr = expectNotABin('bank-a');
  assert.match(bankErr.reason, /no hopper/i);
  assert.equal(bankErr.detail.kind, 'placement');
  assert.equal(bankErr.detail.deployed, true);
  assert.equal(bankErr.detail.hopper_m3, 0);

  // A deployed placement with a hopper still qualifies.
  const order = write.post(a, { kind: 'delivery', bin: 'bin-a', soil: 'any', m3: 0.5, price_J_per_m3: 10, expires: exp });
  assert.equal(order.bin, 'bin-a');
});

test('N2: holdings keep generator and add generates plus generates_reason when inactive', async (t) => {
  const { h, a, reads } = await setup(t);
  const solar = h.design('solar-array.json');
  const solarRover = addShipped(h.store, h.founder, 'pathfinder-rover.json');   // the adf/1 rover players have
  assert.ok(solarRover.stats.perf.solar_W > 0, 'pathfinder-rover should have solar_W > 0');
  h.add(make('solar-vehicle', a, solarRover, { pos: [30, 300], kind: 'machine', deployed: true }));
  h.add(make('solar-folded', a, solar, { pos: [40, 300], kind: 'placement', deployed: false }));
  h.add(make('solar-active', a, solar, { pos: [50, 300], kind: 'placement', deployed: true }));

  const byId = new Map(reads.market(site, 'holdings', undefined, a).holdings.map((row) => [row.id, row]));

  // Plain machine without solar/reactor.
  assert.equal(byId.get('rover-a').generator, false);
  assert.equal(byId.get('rover-a').generates, false);
  assert.equal(byId.get('rover-a').generates_reason, undefined);

  // Vehicle with a solar array: generator stays true, generates is false with reason.
  const vehicle = byId.get('solar-vehicle');
  assert.equal(vehicle.generator, true);
  assert.equal(vehicle.generates, false);
  assert.match(vehicle.generates_reason, /placement/i);

  // Undeployed solar placement: generator stays true, generates is false with reason.
  const folded = byId.get('solar-folded');
  assert.equal(folded.generator, true);
  assert.equal(folded.generates, false);
  assert.match(folded.generates_reason, /deployed/i);

  // Deployed solar placement: generator true, generates true, no reason.
  const active = byId.get('solar-active');
  assert.equal(active.generator, true);
  assert.equal(active.generates, true);
  assert.equal(active.generates_reason, undefined);
});

test('D3: rented things say so in renter holdings, lessor promises, rentals, sockets and orders', async (t) => {
  legacyMarketRules(t);
  const { h, a, b, write, reads } = await setup(t);

  // Open listing is not rented yet.
  const listed = write.post(a, { kind: 'rent', thing: 'rover-a', price_J_per_sol: 100, max_sols: 2, deposit_J: 50 });
  assert.equal(listed.rented, false);
  assert.equal(listed.lessor_id, a.id);
  assert.equal(listed.lessor_name, 'Ada');
  assert.equal(listed.renter_id, null);
  assert.equal(listed.renter_name, null);
  assert.equal(listed.returns_at, null);
  const beforeHold = reads.market(site, 'holdings', undefined, a).holdings.find(({ id }) => id === 'rover-a');
  assert.equal(beforeHold.rented, undefined);

  // Take rental: renter's holdings & promises, lessor's promises, and rentals book all show rental details.
  const active = write.take(b, { id: listed.id, sols: 1 });
  assert.equal(active.rented, true);
  assert.equal(active.lessor_id, a.id);
  assert.equal(active.lessor_name, 'Ada');
  assert.equal(active.renter_id, b.id);
  assert.equal(active.renter_name, 'Bo');
  assert.equal(typeof active.returns_at, 'number');

  const renterBook = reads.market(site, 'holdings', undefined, b);
  const renterRow = renterBook.holdings.find(({ id }) => id === 'rover-a');
  assert.ok(renterRow, 'rented thing should appear in renter holdings');
  assert.equal(renterRow.rented, true);
  assert.equal(renterRow.lessor_id, a.id);
  assert.equal(renterRow.lessor_name, 'Ada');
  assert.equal(renterRow.renter_id, b.id);
  assert.equal(renterRow.renter_name, 'Bo');
  assert.equal(renterRow.returns_at, active.returns_at);
  assert.equal(renterRow.kind, 'machine');
  assert.equal(renterRow.bank, false);

  const lessorBook = reads.market(site, 'holdings', undefined, a);
  const lessorPromise = lessorBook.promises.find(({ id }) => id === listed.id);
  assert.ok(lessorPromise, 'active rental should appear in lessor promises');
  assert.equal(lessorPromise.rented, true);
  assert.equal(lessorPromise.lessor_id, a.id);
  assert.equal(lessorPromise.lessor_name, 'Ada');
  assert.equal(lessorPromise.renter_id, b.id);
  assert.equal(lessorPromise.renter_name, 'Bo');
  assert.equal(lessorPromise.returns_at, active.returns_at);

  const rentalBookRow = reads.market(site, 'rentals').rentals.find(({ id }) => id === listed.id);
  assert.equal(rentalBookRow.rented, true);
  assert.equal(rentalBookRow.lessor_name, 'Ada');
  assert.equal(rentalBookRow.renter_name, 'Bo');

  // Renting a bank and opening a socket + energy order on it also marks socket and order rows.
  const bankListed = write.post(a, { kind: 'rent', thing: 'bank-a', price_J_per_sol: 100, max_sols: 2, deposit_J: 0 });
  const bankActive = write.take(b, { id: bankListed.id, sols: 1 });
  write.socket(b, { bank: 'bank-a', price: 900 });
  const socketRow = reads.market(site, 'sockets').sockets.find(({ bank }) => bank === 'bank-a');
  assert.equal(socketRow.rented, true);
  assert.equal(socketRow.lessor_id, a.id);
  assert.equal(socketRow.lessor_name, 'Ada');
  assert.equal(socketRow.renter_id, b.id);
  assert.equal(socketRow.renter_name, 'Bo');
  assert.equal(socketRow.returns_at, bankActive.returns_at);

  const order = write.post(b, { kind: 'energy', into: 'bank-a', J: 2 * MJ, price_mJ_per_J: 900, expires: h.time + 60_000 });
  assert.equal(order.rented, true);
  assert.equal(order.lessor_id, a.id);
  assert.equal(order.lessor_name, 'Ada');
  assert.equal(order.returns_at, bankActive.returns_at);

  // Return rental: holding no longer marked rented.
  write.close(b, { id: listed.id, action: 'return' });
  const returnedHold = reads.market(site, 'holdings', undefined, a).holdings.find(({ id }) => id === 'rover-a');
  assert.ok(returnedHold);
  assert.equal(returnedHold.rented, undefined);
  assert.equal(returnedHold.lessor_id, undefined);
  assert.equal(returnedHold.returns_at, undefined);
});



