import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { machineModel } from '../../shared/sim/model.js';
import { chargeReading } from '../../shared/sim/state.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { addMoney, quotePrice } from '../econ/money.js';
import { makeWallet } from '../econ/wallet.js';
import { makeEconWrites } from '../econ/writes.js';
import { makeDesign } from '../input.js';
import { root } from './fixture.js';
import { EPOCH, harness, make, stockThing } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const site = 'jezero', bank = 'socket-bank';
const charge = { kind: 'charge', source: bank, to_fraction: 0.8 };
const MJ = 1_000_000;
const output = (leg, time = leg.t1) => chargeReading(leg, time).discharged;

async function colony(t, { seller_J = 20 * MJ, buyer_J = 20 * MJ, price = 375, bankAt = [0, 0] } = {}) {
  let runtime;
  const h = await harness(t, {
    socket: (...args) => runtime?.socket(...args) ?? null,
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime?.meter(...args),
  });
  function attach() {
    runtime = makeMarketRuntime(h.store.econ);
    runtime.attach(h.world);
  }
  attach();
  const seller = h.player('Seller'), buyer = h.player('Buyer');
  const plot = h.plot(seller, [0, 0]);
  h.world.land.open(seller, plot.id, false);
  h.plot(buyer, [200, 0]);
  const buggy = h.design('starter-buggy.json'), storage = h.design('battery-bank.json');
  h.add(make(bank, seller, storage, { kind: 'placement', pos: bankAt, battery_Wh: seller_J / 3600 }));
  const addBank = (id, owner, J) => h.add(make(id, owner, storage, {
    kind: 'placement', battery_Wh: J / 3600, pos: [200, 0], time: h.time,
  }));
  if (buyer_J) addBank('buyer-bank', buyer, buyer_J);
  const addRover = (id, owner, pos) => h.add(make(id, owner, buggy, {
    pos, battery_Wh: buggy.stats.perf.battery_Wh / 4, time: h.time,
  }));
  const opts = () => ({ econ: h.store.econ, world: h.world });
  const socket = (price) => makeMarket({ ...opts(), stage: h.world }).write.socket(seller, { bank, price });
  if (price !== null) socket(price);
  const quote = (owner = buyer) => runtime.socket(owner.id, h.world.marketThing(bank).thing, h.time);
  const legs = () => h.world.powerLegs(site);
  const balance = (owner) => makeWallet(h.store.econ, () => h.world).funds(site, owner.id, h.time).balance_J;
  const payments = () => [...h.store.econ.ledger()].filter(({ kind }) => kind === 'socket');
  const meter = (id, kind) => [...h.store.econ.meterRows()]
    .filter((row) => row.thing_id === id && row.kind === kind).reduce((sum, { mJ }) => sum + mJ, 0);
  const audit = (since) => assert.deepEqual([...auditEconomy({ ...opts(), since })], []);
  return { h, seller, buyer, addRover, addBank, socket, quote, legs, balance, payments, meter, audit,
    mark: () => markEconomy(opts()), reopen: async () => { await h.open(); attach(); } };
}

test('a visitor charges inside a closed plot and pays for exactly the bank output', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addRover, legs, balance, payments, meter, mark, audit } = await colony(t);
  addRover('visitor', buyer, [80, 0]);
  const since = mark();
  h.world.command(buyer, 'visitor', charge);
  await h.until(() => legs().length, 120000, 1000);
  assert.ok(legs().length, JSON.stringify(h.world.get('visitor')));
  const [leg] = legs(), reading = chargeReading(leg, leg.t1);
  assert.ok(h.world.get('visitor').state.pos[0] < 60);
  assert.ok(leg.t1 > h.time);
  assert.equal(leg.power.tag.price, 375);
  assert.equal(reading.incoming, Math.round(reading.discharged * 0.9));
  const paid = quotePrice(reading.discharged, 375);
  await h.at(leg.t1);
  const [entry] = payments();
  assert.deepEqual([entry.from_id, entry.to_id, entry.J, entry.ref, entry.time],
    [buyer.id, seller.id, paid, bank, leg.t1]);
  assert.equal(payments().length, 1);
  assert.equal(balance(buyer), addMoney(20 * MJ, -paid));
  assert.equal(balance(seller), addMoney(20 * MJ - reading.discharged / 1000, paid));
  assert.equal(meter(bank, 'discharged'), reading.discharged);
  assert.equal(meter('visitor', 'charge_in'), reading.incoming);
  assert.equal(meter('visitor', 'charge_loss'), reading.loss);
  assert.equal([...h.store.econ.allCharges()][0].discharged_mJ, reading.discharged);
  audit(since);
  h.world.command(buyer, 'visitor', { kind: 'go_to', pos: [80, 0] });
  await h.at(h.time + 120000);
  assert.deepEqual(h.world.get('visitor').state.pos, [80, 0]);
});

test('a finished socket visitor stays put without holding up cuts, piles or fabrication', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addRover, payments } = await colony(t);
  addRover('visitor', buyer, [80, 0]);
  h.world.command(buyer, 'visitor', { ...charge, to_fraction: 0.28 });
  await h.until(() => h.status('visitor') === 'stopped/done', 300000, 1000);
  assert.equal(h.status('visitor'), 'stopped/done');
  assert.ok(payments().length);
  const parked = h.world.get('visitor');
  const [x, z] = parked.state.pos;
  const height = () => h.world.scan(site, [x, z], 1, 0.25).cells[0][0];
  const digger = h.design('starter-digger.json'), mule = h.design('hauler.json');
  const { radius_m: reach } = machineModel(mule.stats, JSON.parse(mule.json));
  const tipper = make('tipper', seller, mule, { pos: [x + reach + 1.3, z], time: h.time });
  tipper.state.soil = [0, 0.03125];
  h.add(make('digger', seller, digger, { pos: [x + 5, z], time: h.time }), tipper);
  h.world.command(seller, 'digger', { kind: 'dig', from: [x, z], to: [x, z], depth_m: 0.04, entry: 'east' });
  await h.until(() => h.status('digger').startsWith('stopped'), 120000, 1000);
  const cut = height();
  assert.ok(cut < 0);
  h.world.command(seller, 'digger', { kind: 'go_to', pos: [23, -9] });
  h.world.command(seller, 'tipper', { kind: 'dump', pos: [x, z] });
  await h.until(() => h.status('tipper').startsWith('stopped'), 120000, 1000);
  assert.ok(height() > cut);
  h.world.command(seller, 'tipper', { kind: 'go_to', pos: [22, 20] });
  await h.until(() => h.status('tipper') === 'stopped/done' && h.status('digger') === 'stopped/done', 120000, 1000);
  assert.equal(h.status('tipper'), 'stopped/done');
  assert.equal(h.status('digger'), 'stopped/done');

  const design = makeDesign({ name: 'Small test output', kind: 'vehicle',
    parts: [{ type: 'box', material: 'concrete', size: [0.1, 0.1, 0.1] }] });
  h.store.transaction(() => h.store.putDesign(seller.id, design, true));
  const fab = stockThing(make('fab', seller, h.design('fabricator.json'), { kind: 'placement', pos: [x + 4, z + 4], time: h.time }), design, { multiplier: 2 });
  h.add(fab);
  h.world.command(seller, 'fab', { kind: 'build', design_id: design.id });
  const built = () => h.world.near(site, [x, z], 32).things.find(({ thing }) => thing.design_id === design.id);
  await h.until(built, 120000, 1000);
  const output = built();
  assert.ok(output);
  assert.ok(Math.hypot(output.state.pos[0] - x, output.state.pos[1] - z) < 1,
    'the output fits even inside the former visitor’s hull');
  assert.deepEqual(h.world.get('visitor').state, parked.state);
  const outside = [80, -8];
  h.world.command(buyer, 'visitor', { kind: 'go_to', pos: outside });
  await h.until(() => h.status('visitor').startsWith('stopped'), 120000, 1000);
  assert.deepEqual(h.world.get('visitor').state.pos, outside);
});

test('a visitor whose charge ended cannot occupy the host’s next landing plot with its hull', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addRover, payments } = await colony(t, { bankAt: [-52, 0] });
  addRover('visitor', buyer, [-80, 0]);
  h.world.command(buyer, 'visitor', { ...charge, to_fraction: 0.28 });
  await h.until(() => h.status('visitor') === 'stopped/done', 300000, 1000);
  assert.equal(h.status('visitor'), 'stopped/done');
  assert.ok(payments().length);
  const parked = h.world.get('visitor').state.pos;
  assert.ok(parked[0] > -60 && parked[0] < -59, JSON.stringify(parked));
  const cargo = h.shipped('starter-buggy.json');
  const result = h.world.landShips({ time: h.time, landings: [{
    ship_id: 'next', site, owner: seller, rect: [-180, -60, -60, 60],
    things: [{ id: 'landed-cargo', design_id: cargo.id, pos: [-120, 0] }],
  }] });
  assert.deepEqual(result.landed, ['next']);
  assert.equal(h.world.get('landed-cargo').thing.owner.id, seller.id);
  assert.deepEqual(h.world.get('visitor').state.pos, parked);
});

test('a creditor cannot enter a debtor’s closed plot or draw from its unlisted bank', async (t) => {
  const { h, seller, buyer, addRover, legs, quote, payments, meter, mark, audit } =
    await colony(t, { seller_J: MJ, buyer_J: 0, price: null });
  const outside = [80, 0];
  addRover('creditor', buyer, outside);
  const since = mark(), { econ } = h.store;
  await h.at(EPOCH + 2000);
  makeEconWrites({ econ, stage: h.world }).pay(seller, { site, to: buyer.id, J: MJ });
  assert.equal(econ.owed(seller.id, site), MJ);
  assert.equal(quote(), null);
  h.world.command(buyer, 'creditor', charge);
  await h.until(() => h.status('creditor') === 'stopped/no_charge', 120000, 1000);
  assert.equal(h.status('creditor'), 'stopped/no_charge');
  assert.deepEqual(h.world.get('creditor').state.pos, outside);
  assert.deepEqual(legs(), []);
  assert.deepEqual(payments(), []);
  assert.equal(meter(bank, 'discharged'), 0);
  assert.equal(econ.owed(seller.id, site), MJ);
  assert.equal(econ.title(site, buyer.id), MJ);
  audit(since);
});

test('a quote that reserves all payable output stays valid and leaves the fractional balance', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, addRover, legs, balance, payments, socket, quote, audit } = await colony(t, { buyer_J: 1501, price: 375 });
  addRover('visitor', buyer, [8, 0]);
  h.world.command(buyer, 'visitor', charge);
  await h.at(EPOCH + 10000);
  const [leg] = legs();
  assert.equal(output(leg), 4002 * 1000);
  assert.equal(quote(), null);
  h.time = leg.t0 + 5;
  socket(375);
  assert.equal(legs()[0].t0, leg.t0, 'the leg does not invalidate its own reservation');
  await h.at(leg.t1);
  assert.equal(balance(buyer), 0.25);
  assert.equal(payments().length, 1);
  assert.equal(payments()[0].J, 1500.75);
  audit();
});

test('the owner gets its rate first and visitors share the remainder by owner', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addRover, addBank, legs, audit } = await colony(t, { seller_J: 1_500_000 });
  const other = h.player('Other');
  h.plot(other, [400, 0]);
  addBank('other-bank', other, 20 * MJ);
  addRover('home', seller, [-8, 0]);
  addRover('a1', buyer, [8, 0]);
  addRover('a2', buyer, [0, 8]);
  addRover('b1', other, [0, -8]);
  for (const [owner, id] of [[buyer, 'a1'], [buyer, 'a2'], [other, 'b1'], [seller, 'home']]) h.world.command(owner, id, charge);
  await h.at(EPOCH + 10000);
  const sent = legs().map((leg) => [leg.power.tag?.from ?? seller.id, output(leg)]);
  const total = (owner) => sent.reduce((sum, [id, mJ]) => sum + (id === owner.id ? mJ : 0), 0);
  assert.equal(sent.length, 4);
  assert.equal(total(seller), 61152 * 10000);
  assert.equal(total(buyer), total(other));
  assert.equal(total(buyer) + total(other) + total(seller), 1_500_000 * 1000);
  await h.at(EPOCH + 20000);
  audit();
});

test('repricing or closing settles only elapsed draw at the price on the leg', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, addRover, legs, socket, payments, meter, audit } = await colony(t);
  addRover('visitor', buyer, [8, 0]);
  h.world.command(buyer, 'visitor', charge);
  await h.at(EPOCH + 10000);
  const [first] = legs();
  const repriced = first.t0 + 1023;
  h.time = repriced;
  socket(910);
  assert.equal(legs().length, 0);
  await h.until(() => legs().length, 30000, 500);
  const [second] = legs(), closed = second.t0 + 723;
  assert.equal(second.power.tag.price, 910);
  h.time = closed;
  socket(null);
  assert.equal(legs().length, 0);
  await h.at(closed + 10000);
  assert.deepEqual(payments().map(({ J, time }) => [J, time]),
    [[quotePrice(output(first, repriced), 375), repriced], [quotePrice(output(second, closed), 910), closed]]);
  assert.equal(meter(bank, 'discharged'), output(first, repriced) + output(second, closed));
  audit();
});

test('a restart and a kill during real socket settlement commit one payment and one meter reading', { timeout: 120000 }, async (t) => {
  legacyMarketRules(t);
  const { h, buyer, addRover, legs, payments, meter, reopen, audit } = await colony(t);
  addRover('visitor', buyer, [8, 0]);
  h.world.command(buyer, 'visitor', charge);
  await h.at(EPOCH + 10000);
  const [leg] = legs();
  await h.at(leg.t0 + 101);
  h.close();
  await reopen();
  assert.deepEqual(legs(), [leg]);
  audit();
  h.close();
  const script = `
    import { writeSync } from 'node:fs';
    import { flat } from './server/test/world-fixture.js';
    import { openStore } from './server/storage.js';
    import { makeMarketRuntime } from './server/econ/market.js';
    import { makeWorld } from './server/world.js';
    const [dir, start, end] = process.argv.slice(1);
    let time = Number(start);
    const store = openStore(dir, 7), runtime = makeMarketRuntime(store.econ);
    const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
      now: () => time, mode: 'open', auto: false, areas: new Map(), owed: runtime.bankFloor, socket: runtime.socket,
      meter(rows, charges, deliveries) {
        runtime.meter(rows, charges, deliveries);
        if (charges?.some((charge) => charge.tag?.kind === 'socket')) {
          if (![...store.econ.ledger()].some(({ kind }) => kind === 'socket')) throw new Error('payment missing');
          writeSync(1, 'payment staged\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
      },
    });
    runtime.attach(world);
    time = Number(end);
    while (world.runTurn()) {}
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, h.dir, String(h.time), String(leg.t1)],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  const exited = once(child, 'exit');
  const marker = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), exited.then(() => errors)]);
  assert.equal(marker, 'payment staged\n');
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await reopen();
  assert.equal(payments().length, 0);
  assert.equal(meter(bank, 'discharged'), 0);
  assert.deepEqual(legs(), [leg]);
  await h.at(leg.t1);
  assert.deepEqual(payments().map(({ J }) => J), [quotePrice(output(leg), 375)]);
  assert.equal(meter(bank, 'discharged'), output(leg));
  assert.equal(meter('visitor', 'charge_in'), chargeReading(leg, leg.t1).incoming);
  audit();
});
