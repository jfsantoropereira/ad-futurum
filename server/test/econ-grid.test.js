import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeBooks } from '../econ/books.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeEconReads } from '../econ/reads.js';
import { makeEconWrites } from '../econ/writes.js';
import { GRID } from '../grid-config.js';
import { BUDGET } from '../world-sched.js';
import { GRID_BATCH, GRID_LINKS_PER_SHIP } from '../econ/grid.js';
import { GRID_INVOICES } from '../econ/grid-payments.js';
import { makeDesign } from '../input.js';
import { depositReading } from '../../shared/sim/state.js';
import { marsTime, solStart } from '../../shared/marstime.js';
import { LANDING } from '../landing.js';
import { root } from './fixture.js';
import { EPOCH, harness, make, stockThing } from './world-fixture.js';
import { legacyMarketRules, marketRulesScript } from './market-rules-fixture.js';

const site = 'jezero', MJ = 1e6;

async function colony(t, { start, afterFire, invoiceMs = 0, ...options } = {}) {
  const previousInterval = GRID_INVOICES.interval_ms;
  GRID_INVOICES.interval_ms = invoiceMs;
  t.after(() => { GRID_INVOICES.interval_ms = previousInterval; });
  let runtime, checkpoint = 0;
  const h = await harness(t, {
    start, ...options,
    timers: {
      checkpoint: () => runtime?.timers.checkpoint() ?? checkpoint,
      afterGrid: (...args) => runtime.timers.afterGrid(...args),
      next: (skip) => runtime?.timers.next(skip),
      fire(...args) {
        const result = runtime.timers.fire(...args);
        afterFire?.(...args);
        return result;
      },
    },
    meter: (...args) => runtime?.meter(...args),
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    socket: (...args) => runtime?.socket(...args),
    energyDelivery: (...args) => runtime?.energyDelivery(...args),
    delivery: (...args) => runtime?.delivery(...args),
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  const attach = () => {
    runtime = makeMarketRuntime(h.store.econ);
    runtime.attach(h.world);
  };
  attach();
  const seller = h.player('Producer'), buyer = h.player('Builder');
  h.plot(seller, [0, 0]);
  h.plot(buyer, [200, 0]);
  const bank = h.design('battery-bank.json');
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
  const post = (owner, input) => market().write.post(owner, { site, ...(input.kind !== 'rent' && { expires: h.time + 60000 }), ...input });
  const take = (owner, offer, input) => market().write.take(owner, { id: offer.id, ...input });
  const close = (owner, offer) => market().write.close(owner, { id: offer.id, action: 'cancel' });
  const balance = (owner) => reads().balance(owner.id).balances[0];
  const tape = (commodity) => reads().market(site, 'deliveries', undefined, undefined, commodity).deliveries;
  const check = (since) => assert.deepEqual([...auditEconomy({ ...opts(), since })], []);
  return { h, buyer, seller, bank, addBank, addGenerator, post, take, close, market, balance, tape,
    check, mark: () => markEconomy(opts()), reopen: async (at) => {
      runtime = null;
      // The fixture constructs the runtime after makeWorld. Provide its
      // read-only boot input before that, as server/index.js does.
      const ro = new DatabaseSync(h.dir + '/adf.db', { readOnly: true });
      try { checkpoint = ro.prepare('SELECT coalesce(max(time), 0) AS time FROM econ_grid_round').get().time; }
      finally { ro.close(); }
      await h.open(at);
      attach();
    } };
}

test('a refused grid tick retries across the sol boundary without delaying an unrelated order expiry', async (t) => {
  legacyMarketRules(t);
  t.mock.method(console, 'error', () => {});
  const boundary = solStart(marsTime(EPOCH).sol + 1), due = boundary - 125, retried = due + 250;
  const { h, seller, buyer, addBank, post, take, tape, check, mark } = await colony(t, {
    start: due - GRID.round_ms,
    afterFire(id, time) {
      if (id === 'grid:jezero' && time === due) throw new Error('refused grid tick');
    },
  });
  addBank('source', seller, 100 * MJ, [0, 0]);
  addBank('target', buyer, 50 * MJ, [200, 0]);
  const rover = h.design('starter-buggy.json'), expiry = due + 100;
  const independent = post(buyer, { kind: 'buy', design_id: rover.id, price_J: 10, expires: expiry });
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 20 * MJ, price_mJ_per_J: 1000,
    expires: retried + 2 * GRID.round_ms });
  take(buyer, offer, { into: 'target' });
  const since = mark();
  await h.at(expiry);
  assert.equal(h.store.econ.market.get(independent.id), undefined);
  assert.equal(h.world.deadlineFailures()[0].retry_at, retried);
  assert.deepEqual(tape(), []);
  await h.at(retried);
  assert.deepEqual(h.world.deadlineFailures(), []);
  assert.deepEqual(tape(), []);
  await h.at(retried + GRID.round_ms);
  assert.equal(tape().length, 1);
  check(since);
});

test('a producer with full banks sells only surplus, bounded by the empty receiving bank’s port', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, bank, addBank, addGenerator, post, take, balance, tape, check, mark, close } = await colony(t);
  const capacity = bank.stats.perf.battery_Wh * 3600;
  addBank('full', seller, capacity, [0, 0]);
  const port = h.design('battery-bank.json', (design) => {
    design.name = 'Small grid bank';
    design.parts = [{ type: 'battery', size: [0.1, 0.1, 0.1], chem: 'lfp' }];
  });
  h.add(make('empty', buyer, port, { kind: 'placement', pos: [200, 0], time: h.time, battery_Wh: 0 }));
  addBank('funds', buyer, 30 * MJ, [220, 0]);
  addGenerator(seller, 'reactor', [0, 25]);
  const since = mark();
  const offer = post(seller, { kind: 'energy_sell', source: 'surplus', J: 20 * MJ, price_mJ_per_J: 1250, expires: h.time + 120000 });
  take(buyer, offer, { into: 'empty' });
  assert.equal(balance(buyer).held_J, 7 * MJ);
  await h.at(h.time + GRID.round_ms);
  const [receipt] = tape();
  assert.deepEqual(tape('power'), [receipt]);
  assert.deepEqual(tape('soil'), []);
  assert.ok(receipt.given_mJ > 0);
  assert.equal(receipt.given_mJ, Math.floor(port.stats.perf.battery_max_W * GRID.round_ms));
  assert.equal(receipt.delivered_mJ, Math.floor(receipt.given_mJ * 0.9));
  assert.equal(balance(seller).bank_J, Math.floor(capacity));
  assert.equal(balance(seller).title_mJ, receipt.price_mJ);
  assert.equal(balance(buyer).title_mJ, -receipt.price_mJ);
  assert.equal(balance(buyer).bank_J, 30 * MJ + Math.floor(receipt.delivered_mJ / 1000));
  check(since);
  close(buyer, offer);
  assert.equal(balance(buyer).held_J, 0);
});

test('a grid bank floors its received millijoules and meters the remainder as loss', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, tape, check, mark } = await colony(t);
  addBank('source', seller, 0.005, [0, 0]);
  addBank('target', buyer, 0, [200, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: MJ, price_mJ_per_J: 0 });
  take(buyer, offer, { into: 'target' });
  const since = mark();
  await h.at(h.time + GRID.round_ms);
  const [receipt] = tape('power');
  assert.deepEqual([receipt.given_mJ, receipt.delivered_mJ], [5, 4]);
  const rows = [...h.store.econ.meterRows(site)].filter(({ thing_id }) => thing_id === 'target');
  const amounts = Object.fromEntries(rows.map(({ kind, mJ }) => [kind, mJ]));
  assert.deepEqual(amounts, { grid_sent: 5, grid_in: 4, grid_loss: 1 });
  assert.equal(h.world.bankEnergy(site).get(seller.id), 0);
  assert.equal(h.world.bankEnergy(site).get(buyer.id), 0.004);
  check(since);
});

test('a grid buy runs a real fabricator on its neighbour’s surplus', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, addGenerator, post, take, check, mark, tape } = await colony(t);
  addGenerator(seller, 'reactor', [0, 0]);
  addBank('funds', buyer, 4 * MJ, [230, 0]);
  // Put every joule of local storage on hold so the live build needs imported power.
  const fab = h.design('fabricator.json');
  const design = makeDesign({ name: 'Grid brick', kind: 'structure',
    parts: [{ type: 'box', material: 'concrete', size: [0.1, 0.1, 0.1] }] });
  h.store.transaction(() => h.store.putDesign(buyer.id, design, true));
  const maker = stockThing(make('fab', buyer, fab, { kind: 'placement', pos: [200, 0], time: h.time, battery_Wh: 0 }), design, { multiplier: 2 });
  h.add(maker);
  const since = mark();
  const want = post(buyer, { kind: 'energy', into: 'fab', J: 4 * MJ, price_mJ_per_J: 1000, expires: h.time + 180000 });
  take(seller, want, { source: 'surplus' });
  h.world.command(buyer, 'fab', { kind: 'build', design_id: design.id });
  const product = () => h.world.near(site, [200, 0], 60).things.find(({ thing }) => thing.design_id === design.id);
  await h.until(product, 180000, 1000);
  assert.ok(product(), JSON.stringify(h.world.get('fab')));
  assert.equal(tape().reduce((sum, row) => sum + row.delivered_mJ, 0), Math.round(design.stats.cost_J * 1000));
  check(since);
});

test('redeeming title and sending energy around a closed bank loop conserve title and lose energy', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, market, close, balance, tape, check, mark } = await colony(t);
  addBank('a', seller, 30 * MJ, [0, 0]);
  addBank('b', buyer, 30 * MJ, [200, 0]);
  const since = mark();
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(seller, { to: buyer.id, site, J: MJ });
  market().write.redeem(buyer, { site, source: 'a', into: 'b', J: 2 * MJ });
  await h.at(h.time + 2 * GRID.round_ms);
  assert.equal(tape()[0].par, true);
  assert.deepEqual([balance(seller).title_J, balance(buyer).title_J], [0, 0]);
  assert.equal(balance(buyer).bank_J, 30 * MJ + 900000);
  const sum = () => balance(seller).balance_J + balance(buyer).balance_J;
  const before = sum();
  for (const [from, to, source, into] of [[seller, buyer, 'a', 'b'], [buyer, seller, 'b', 'a']]) {
    const offer = post(from, { kind: 'energy_sell', source, J: MJ, price_mJ_per_J: 1000 });
    take(to, offer, { into });
    await h.at(h.time + 2 * GRID.round_ms);
  }
  assert.equal(before - sum(), 200000);
  assert.deepEqual([balance(seller).title_J, balance(buyer).title_J], [0, 0]);
  check(since);
});

test('a bank buy pays a visiting machine for energy from a public reactor and refuses a full bank', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, bank, addBank, post, take, balance, tape, check, mark } = await colony(t);
  const rover = h.design('starter-buggy.json'), reactor = h.design('reactor-unit.json');
  h.add(make('public-reactor', h.store.ensurePublic(), reactor, { kind: 'placement', pos: [120, -70], time: h.time }),
    make('visitor', seller, rover, { pos: [120, -59], time: h.time, battery_Wh: rover.stats.perf.battery_Wh * 0.45 }));
  addBank('receiving', buyer, 20 * MJ, [155, 0]);
  addBank('full', buyer, bank.stats.perf.battery_Wh * 3600, [170, 20]);
  const since = mark();
  h.world.command(seller, 'visitor', { kind: 'charge', source: 'public-reactor', to_fraction: 0.5 });
  await h.until(() => h.status('visitor') === 'stopped/done', 7200000, 1000);
  assert.equal(h.status('visitor'), 'stopped/done');
  assert.equal(balance(seller).bank_J, 0);
  const full = post(buyer, { kind: 'energy', into: 'full', J: MJ, price_mJ_per_J: 1000 });
  const away = h.world.get('visitor').state.pos;
  take(seller, full, { thing: 'visitor' });
  await h.at(h.time + 500);
  assert.equal(h.status('visitor'), 'stopped/full');
  assert.deepEqual(h.world.get('visitor').state.pos, away);
  assert.deepEqual(tape(), []);
  const want = post(buyer, { kind: 'energy', into: 'receiving', J: MJ, price_mJ_per_J: 1250, expires: h.time + 1800000 });
  assert.equal(balance(buyer).held_mJ, 499999999);
  take(seller, want, { thing: 'visitor' });
  await h.until(() => tape().length > 0, 1800000, 1000);
  const [receipt] = tape();
  assert.ok(receipt, JSON.stringify(h.world.get('visitor')));
  assert.deepEqual([receipt.kind, receipt.order_id, receipt.delivered_mJ, receipt.price_mJ],
    ['energy', want.id, MJ * 1000, 1388888888]);
  assert.equal(balance(buyer).held_J, 0);
  assert.equal(balance(buyer).title_mJ, -receipt.price_mJ);
  assert.equal(balance(seller).title_mJ, receipt.price_mJ);
  check(since);
});

test('a wire link and a machine arriving later fill one bank order and spend only its hold', async (t) => {
  const { h, seller, buyer, addBank, addGenerator, post, take, balance, tape, check, mark } = await colony(t);
  const hauler = h.player('Hauler');
  h.plot(hauler, [-430, 130]);
  addBank('bank', buyer, 20 * MJ, [155, 0]);
  addGenerator(seller, 'surplus', [0, 40], 3000);
  h.add(make('visitor', hauler, h.design('starter-buggy.json'), { pos: [-420, 100], time: h.time }));
  const since = mark(), start = h.time;
  const order = post(buyer, { kind: 'energy', into: 'bank', J: 3 * MJ, price_mJ_per_J: 1250, expires: start + 1200000 });
  assert.ok(!Object.hasOwn(order, 'price_basis'));
  take(hauler, order, { thing: 'visitor' });
  await h.at(start + 100);
  assert.equal(h.world.get('visitor').thing.current?.kind, 'drive');
  take(seller, order, { source: 'surplus' });
  await h.at(start + GRID.round_ms + 100);
  assert.equal(tape()[0].kind, 'grid');
  assert.ok(tape()[0].given_mJ > tape()[0].delivered_mJ);
  assert.equal(balance(buyer).held_mJ, order.held_mJ - Math.floor(tape()[0].given_mJ * 350 / 1000));
  assert.ok(h.store.econ.market.offerLinks(order.id).length);
  await h.until(() => !h.store.econ.market.get(order.id), 1100000, 1000);
  const receipts = tape();
  assert.ok(receipts.some(({ kind }) => kind === 'energy'), JSON.stringify(h.world.get('visitor')));
  assert.ok(receipts.every(({ order_id }) => order_id === order.id));
  assert.equal(receipts.reduce((sum, row) => sum + row.delivered_mJ, 0), 3 * MJ * 1000);
  const sent = receipts.reduce((sum, row) => sum + row.given_mJ, 0);
  assert.equal(receipts.reduce((sum, row) => sum + row.price_mJ, 0), Math.floor(sent * 1250 / 1000));
  assert.equal(Math.floor(sent * 350 / 1000), order.held_mJ);
  assert.equal(balance(buyer).held_J, 0);
  assert.equal(balance(buyer).bank_J, 23 * MJ);
  check(since);
});

test('a machine can take an already-linked buy, and a seller can unlink without closing it', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, addGenerator, post, take, balance, tape, check, close } = await colony(t);
  addBank('bank', buyer, 20 * MJ, [155, 0]);
  addGenerator(seller, 'surplus', [0, 40], 3000);
  h.add(make('visitor', seller, h.design('starter-buggy.json'), { pos: [125, 0], time: h.time }));
  const order = post(buyer, { kind: 'energy', into: 'bank', J: 2 * MJ, price_mJ_per_J: 1000, expires: h.time + 180000 });
  take(seller, order, { source: 'surplus' });
  take(seller, order, { thing: 'visitor' });
  await h.until(() => h.world.powerLegs(site).some(({ power }) => power.tag?.id === order.id), 30000, 100);
  assert.ok(h.world.powerLegs(site).some(({ power }) => power.tag?.id === order.id));
  close(seller, order);
  assert.equal(h.store.econ.market.get(order.id).taker_id, null);
  assert.equal(balance(buyer).held_J, order.held_J);
  await h.until(() => tape().length > 0, 150000, 1000);
  assert.deepEqual(tape().map(({ kind, price_J }) => [kind, price_J]), [['energy', 2222222]]);
  check();
});

test('inbound orders coexist with rentals and with each other and close on the owner change', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, balance, tape, check } = await colony(t);
  addBank('bank', buyer, 20 * MJ, [155, 0]);
  addBank('seller-bank', seller, 20 * MJ, [0, 0]);
  h.add(make('visitor', seller, h.design('starter-buggy.json'), { pos: [125, 0], time: h.time }));
  const rental = post(buyer, { kind: 'rent', thing: 'bank', price_J_per_sol: 100, max_sols: 1, deposit_J: 0 });
  const order = post(buyer, { kind: 'energy', into: 'bank', J: 5 * MJ, price_mJ_per_J: 1000, expires: h.time + 300000 });
  // Above the buyer's own 1000 mJ/J bid on the same bank: a crossed own spread is refused.
  const outbound = post(buyer, { kind: 'energy_sell', source: 'bank', J: MJ, price_mJ_per_J: 1025 });
  take(seller, outbound, { into: 'seller-bank' });
  const foreign = post(seller, { kind: 'energy', into: 'seller-bank', J: MJ, price_mJ_per_J: 1100 });
  take(buyer, foreign, { source: 'bank' });
  makeMarket({ econ: h.store.econ, stage: h.world }).write.socket(buyer, { bank: 'bank', price: 1000 });
  take(seller, order, { thing: 'visitor' });
  const leg = () => h.world.powerLegs(site).find(({ power }) => power.tag?.id === order.id);
  await h.until(leg, 30000, 100);
  assert.ok(leg());
  await h.at(h.time + 10);
  check();
  take(seller, rental, { sols: 1 });
  assert.equal(h.store.econ.market.get(order.id), undefined);
  assert.equal(h.store.econ.market.get(outbound.id), undefined);
  assert.equal(h.store.econ.market.get(foreign.id)?.taker_id ?? null, null);
  assert.equal(balance(seller).held_mJ, 100000 + (h.store.econ.market.get(foreign.id) ? h.store.econ.market.holds().find(({ ref }) => ref === foreign.id).mJ : 0));
  assert.equal(h.store.econ.market.socket('bank', buyer.id), undefined);
  assert.equal(balance(buyer).held_J, 0);
  assert.ok(tape()[0].price_J > 0 && tape()[0].price_J < 5 * MJ);
  assert.equal(tape()[0].bank_owner, buyer.id);
  assert.equal(h.world.get('bank').thing.owner.id, seller.id);

  h.add(make('fab', buyer, h.design('fabricator.json'), { kind: 'placement', pos: [200, 25], time: h.time }));
  const soil = post(buyer, { kind: 'delivery', bin: 'fab', soil: 'any', m3: 3, price_J_per_m3: 20 });
  const power = post(buyer, { kind: 'energy', into: 'fab', J: 1, price_mJ_per_J: 1000 });
  const writes = makeEconWrites({ econ: h.store.econ, stage: h.world });
  const gift = writes.give(buyer, { to: seller.id, thing: 'fab' });
  const another = post(buyer, { kind: 'energy', into: 'fab', J: 1, price_mJ_per_J: 1000 });
  assert.throws(() => post(buyer, { kind: 'rent', thing: 'fab', price_J_per_sol: 1, max_sols: 1, deposit_J: 0 }), /asset_promised/);
  check();
  writes.accept(seller, { id: gift.id });
  assert.equal(h.store.econ.market.get(soil.id), undefined);
  assert.equal(h.store.econ.market.get(power.id), undefined);
  assert.equal(h.store.econ.market.get(another.id), undefined);
  assert.equal(balance(buyer).held_J, 0);
  check();
});

test('overlapping bank offers share the bank, the port and its owed floor', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, balance, tape, check, market } = await colony(t);
  const third = h.player('Second buyer');
  h.plot(third, [400, 0]);
  addBank('shared-bank', seller, 2 * MJ, [0, 0]);
  addBank('buyer-bank', buyer, 0, [200, 0]);
  addBank('third-bank', third, 0, [400, 0]);
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(seller, { site, to: buyer.id, J: MJ });
  market().write.socket(seller, { bank: 'shared-bank', price: 0 });
  const rover = h.design('starter-buggy.json');
  h.add(make('visitor', third, rover, { pos: [8, 0], battery_Wh: 1000, time: EPOCH }));
  h.world.command(third, 'visitor', { kind: 'charge', source: 'shared-bank',
    to_fraction: 1100 / rover.stats.perf.battery_Wh });
  const pledge = market().write.post(seller, { kind: 'loan', pledge: { thing: 'shared-bank' }, J: 1, repay_J: 2, due: EPOCH + 300000 });
  for (const [actor, into] of [[buyer, 'buyer-bank'], [third, 'third-bank']]) {
    const offer = post(seller, { kind: 'energy_sell', source: 'shared-bank', J: 10 * MJ, price_mJ_per_J: 0 });
    take(actor, offer, { into });
  }
  // An own bid into the bank at or above these free asks would be a crossed own spread.
  assert.throws(() => post(seller, { kind: 'energy', into: 'shared-bank', J: MJ, price_mJ_per_J: 900 }), /crossed_own_spread/);
  const another = post(third, { kind: 'energy', into: 'third-bank', J: 10 * MJ, price_mJ_per_J: 0 });
  take(seller, another, { source: 'shared-bank' });
  assert.equal(h.store.econ.market.gridLinks(site).length, 3);
  assert.ok(h.store.econ.market.get(pledge.id));
  assert.equal(h.store.econ.market.socket('shared-bank', seller.id).price, 0);
  check();
  await h.at(EPOCH + GRID.round_ms);
  const wire = tape().reduce((sum, row) => sum + row.given_mJ, 0);
  const socket = [...h.store.econ.allCharges()].reduce((sum, row) => sum + row.discharged_mJ, 0);
  assert.ok(wire > 0 && socket > 0);
  assert.ok(wire + socket <= MJ * 1000 && wire + socket > (MJ - 1) * 1000);
  assert.equal(balance(seller).bank_J, MJ);
  assert.equal(balance(seller).available_J, 0);
  assert.equal(h.store.econ.owed(seller.id, site), MJ);
  check();
});

test('at the posting limit a creditor can still redeem, with no posting charged to either end', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, market, balance, check } = await colony(t);
  addBank('source', seller, 2 * MJ, [0, 0]);
  addBank('into', buyer, 0, [200, 0]);
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(seller, { site, to: buyer.id, J: MJ });
  const buy = () => post(buyer, { kind: 'energy', into: 'into', J: MJ, price_mJ_per_J: 900 });
  for (let i = 0; i < 16; i++) buy();
  assert.throws(buy, /offer_limit/);
  const link = market().write.redeem(buyer, { site, source: 'source', into: 'into', J: MJ });
  assert.equal(link.kind, 'grid_redeem');
  assert.equal(h.store.econ.market.postingCount(buyer.id, site, h.time), 16);
  assert.equal(h.store.econ.market.postingCount(seller.id, site, h.time), 0);
  await h.at(EPOCH + GRID.round_ms);
  assert.equal(balance(buyer).bank_J, 900000);
  assert.equal(balance(buyer).title_J, 0);
  check();
});

test('300 randomized wire and machine purchases stay solvent from zero balances', { timeout: 30000 }, async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, addGenerator, post, take, balance, check, mark } = await colony(t);
  const other = h.player('Other buyer');
  h.plot(other, [400, 0]);
  addBank('empty-a', buyer, 0, [155, 0]);
  addBank('empty-b', other, 0, [355, 0]);
  addGenerator(seller, 'surplus', [0, 25], 40000);
  const rover = h.design('starter-buggy.json');
  h.add(make('visitor', seller, rover, { pos: [148, 0], time: h.time }));
  const baseline = mark();
  for (const actor of [buyer, other]) assert.equal(balance(actor).available_J, 0);
  assert.throws(() => post(other, { kind: 'energy', into: 'empty-b', J: 1, price_mJ_per_J: 901 }), /insufficient_balance/);
  let seed = 185327;
  const roll = (max) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * max);
  };
  for (let i = 0; i < 300; i++) {
    const machine = i < 60 && roll(2) === 0;
    const actor = machine || roll(2) === 0 ? buyer : other;
    const before = balance(actor).available_J;
    const expires = h.time + GRID.round_ms;
    const price_mJ_per_J = i < 2 ? 900 : roll(901), J = 1 + roll(200000);
    const order = post(actor, { kind: 'energy', into: actor === buyer ? 'empty-a' : 'empty-b', J, price_mJ_per_J, expires });
    assert.equal(order.held_J, 0);
    take(seller, order, machine ? { thing: 'visitor' } : { source: 'surplus' });
    await h.at(expires);
    assert.ok(balance(actor).available_J >= before, 'purchase ' + i);
    check(baseline);
  }
  const receipts = [...h.store.econ.market.allDeliveries()].map(({ delivery }) => JSON.parse(delivery));
  assert.ok(receipts.filter(({ kind }) => kind === 'energy').length >= 10);
  assert.ok(receipts.filter(({ kind }) => kind === 'grid').length >= 200);
});

test('a failing link rolls back its attempted payment, stops, and does not delay another link', async (t) => {
  legacyMarketRules(t);
  t.mock.method(console, 'error', () => {});
  const { h, seller, buyer, addBank, post, take, tape, mark, balance } = await colony(t);
  const third = h.player('Other buyer');
  h.plot(third, [400, 0]);
  addBank('a', seller, 20 * MJ, [0, 0]);
  addBank('b', buyer, 20 * MJ, [200, 0]);
  addBank('c', third, 20 * MJ, [400, 0]);
  const since = mark();
  const offer = post(seller, { kind: 'energy_sell', source: 'a', J: 20 * MJ, price_mJ_per_J: 1000 });
  const broken = take(buyer, offer, { into: 'b', J: MJ });
  const ready = take(third, offer, { into: 'c', J: MJ });
  const log = h.store.econ.market.logDelivery;
  t.mock.method(h.store.econ.market, 'logDelivery', (seq, row) => {
    log(seq, row);
    if (row.link_id === broken.link_id) throw new Error('after the receipt');
  });
  const due = h.time + GRID.round_ms;
  await h.at(due);
  assert.deepEqual(tape().map(({ link_id, time }) => [link_id, time]), [[ready.link_id, due]]);
  assert.equal(balance(buyer).bank_J, 20 * MJ);
  assert.equal(balance(buyer).title_J, 0);
  assert.equal(balance(buyer).held_J, 0);
  assert.equal(h.store.econ.market.get(broken.link_id), undefined);
  const [failure] = h.world.deadlineFailures();
  assert.equal(failure.error, 'grid link ' + broken.link_id + ' refused: after the receipt');
  await h.at(failure.retry_at);
  assert.equal(tape().length, 1);
  assert.deepEqual([...auditEconomy({ econ: h.store.econ, world: h.world, since })],
    [{ check: 'grid_link_stopped', site, id: broken.link_id, time: due, error: 'after the receipt' }]);
});

async function killAtWrite(t, h, due, { method = 'logDelivery', order, action, afterCommit = false, batch } = {}) {
  const time = h.time;
  h.close();
  const script = h.dir + '/grid-child.mjs';
  writeFileSync(script, `
    import { writeSync } from 'node:fs';
    import { openStore } from ${JSON.stringify(root + 'server/storage.js')};
    import { makeWorld } from ${JSON.stringify(root + 'server/world.js')};
    import { flat } from ${JSON.stringify(root + 'server/test/world-fixture.js')};
    import { makeMarket, makeMarketRuntime } from ${JSON.stringify(root + 'server/econ/market.js')};
    import { makeEconWrites } from ${JSON.stringify(root + 'server/econ/writes.js')};
    import { GRID_BATCH } from ${JSON.stringify(root + 'server/econ/grid.js')};
    import { GRID } from ${JSON.stringify(root + 'server/grid-config.js')};
    GRID.round_ms = ${GRID.round_ms};
    import { GRID_INVOICES } from ${JSON.stringify(root + 'server/econ/grid-payments.js')};
    GRID_INVOICES.interval_ms = ${GRID_INVOICES.interval_ms};
    ${marketRulesScript()}
    if (${JSON.stringify(batch === Infinity)}) GRID_BATCH.links = GRID_BATCH.ms = Infinity;
    else if (${JSON.stringify(batch)} !== undefined) GRID_BATCH.links = ${JSON.stringify(batch)};
    const store = openStore(process.argv[2], 7);
    const method = ${JSON.stringify(method)}, order = ${JSON.stringify(order)}, action = ${JSON.stringify(action)};
    const hold = () => {
      writeSync(1, 'write reached\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    let ready = false;
    const solCheckpoint = method === 'writeThing';
    const target = method === 'event' || solCheckpoint ? store.stage : (method === 'bookGrid' || method === 'saveBook') ? store.econ : store.econ.market;
    const log = target[method];
    target[method] = function (...args) {
      const result = log.apply(this, args);
      const ref = method === 'event' ? args[3] : solCheckpoint ? args[0].id : args[0];
      const longCharge = method !== 'event' || args[2].things.some(({ plan }) =>
        plan.some(({ kind, t0, t1 }) => kind === 'charge' && t0 === args[1] && t1 - t0 > 75000));
      if (longCharge && (order === undefined || ref === order)) {
        ready = true;
        if (solCheckpoint) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        if (!${afterCommit}) hold();
      }
      return result;
    };
    if (${afterCommit}) {
      const transaction = store.stageTransaction;
      store.stageTransaction = (run) => {
        const result = transaction(run);
        if (ready) hold();
        return result;
      };
    }
    const runtime = makeMarketRuntime(store.econ);
    let now = ${time};
    const sites = new Map([['jezero', flat], ['korolev', flat]]);
    if (solCheckpoint) sites.delete('jezero');
    const world = await makeWorld(store, sites,
      { mode: 'open', now: () => now, auto: false, areas: new Map(), owed: runtime.bankFloor, meter: runtime.meter,
        timers: runtime.timers, energyDelivery: runtime.energyDelivery, delivery: runtime.delivery, ownerChanged: runtime.ownerChanged });
    runtime.attach(world);
    now = ${due};
    const opts = { econ: store.econ, stage: world };
    if (action?.kind === 'cancel') {
      makeMarket(opts).write.close(store.econ.player(action.owner), { id: action.id, action: 'cancel' });
    } else if (action?.kind === 'accept') {
      makeEconWrites(opts).accept(store.econ.player(action.owner), { id: action.id });
    } else while (world.runTurn()) {}
  `);
  const child = spawn(process.execPath, [script, h.dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const exit = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  assert.equal(await Promise.race([once(child.stdout, 'data').then(([v]) => String(v)), exit.then(() => errors)]), 'write reached\n');
  child.kill('SIGKILL');
  assert.deepEqual(await exit, [null, 'SIGKILL']);
}

test('a grid round interrupted after its payment is committed once on replay', { timeout: 15000 }, async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, tape, check, reopen } = await colony(t);
  addBank('a', seller, 20 * MJ, [0, 0]);
  addBank('b', buyer, 20 * MJ, [200, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'a', J: MJ, price_mJ_per_J: 1000 });
  take(buyer, offer, { into: 'b' });
  const due = h.time + GRID.round_ms;
  await killAtWrite(t, h, due);
  await reopen();
  assert.equal(tape().length, 0);
  assert.equal(h.world.bankEnergy(site).get(buyer.id), 20 * MJ);
  await h.at(due);
  assert.equal(tape().length, 1);
  assert.equal(h.world.bankEnergy(site).get(buyer.id), 20 * MJ + 900000);
  check();
});

test('a committed surplus round keeps its source rows and clock after a kill', { timeout: 15000 }, async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, addGenerator, post, take, tape, check, reopen } = await colony(t);
  addGenerator(seller, 'surplus', [0, 25]);
  addBank('receiving', buyer, 20 * MJ, [200, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'surplus', J: 10 * MJ, price_mJ_per_J: 1000, expires: EPOCH + 240000 });
  take(buyer, offer, { into: 'receiving' });
  const due = EPOCH + GRID.round_ms;
  await killAtWrite(t, h, due, { method: 'setGridClock', order: site, batch: Infinity });
  await reopen();
  assert.equal(h.store.econ.market.gridSample(site).time, EPOCH);
  if (tape().length) assert.equal(h.store.econ.market.gridRound(site).time, due);
  check();
  await killAtWrite(t, h, due, { method: 'setGridClock', order: site, afterCommit: true, batch: Infinity });

  // The last world event predates the tick. Reboot without settling anything.
  await reopen(due + 61000);
  check();
  const [receipt] = tape();
  assert.equal(h.store.econ.market.gridSample(site).time, due);
  assert.equal(h.store.stage.pauses().at(-1).from, due);
  const curtailed = [...h.store.econ.meterRows()].find(({ thing_id, kind }) => thing_id === 'surplus' && kind === 'curtailed');
  assert.ok(curtailed.mJ >= receipt.given_mJ);
  await h.at(due + 130000);
  assert.equal(tape().filter(({ time }) => time === due).length, 1);
  check();
});

test('an exhibit charge published at the outage boundary is recovered after an audit-only reboot', { timeout: 15000 }, async (t) => {
  const nextSol = solStart(marsTime(EPOCH).sol + 1);
  const { h, check, reopen } = await colony(t);
  const bank = h.design('battery-bank.json'), rover = h.design('starter-buggy.json');
  const founder = h.founder, korolev = 'korolev';
  const queued = Math.floor((nextSol - 300000) / 10000) * 10000;
  await h.at(queued);
  h.add(make('exhibit-bank', founder, bank, { kind: 'placement', site: korolev, time: queued }));
  h.add(make('exhibit-rover', founder, rover, { site: korolev, pos: [7, 0], battery_Wh: 1000, time: queued,
    program: [{ kind: 'charge', source: 'exhibit-bank', to_fraction: 0.95 }] }));
  await h.at(queued + 150000);
  const [leg] = h.world.powerLegs(korolev);
  const published = leg.t1;
  await killAtWrite(t, h, published, { method: 'event', order: 'exhibit-rover', afterCommit: true });

  // An audit opens and closes the DB during the outage recovery without
  // running the machines. The next process still has to cut the old leg.
  const recovered = published + 75000;
  await reopen(recovered);
  assert.deepEqual(h.store.stage.pauses().map((row) => ({ ...row })), [{ from: published, to: recovered }]);
  h.close();
  await reopen(recovered);
  await h.at(recovered + 120000);
  check();
  const chargeLegs = [...h.store.econ.chargeLegs()];
  assert.ok(chargeLegs.some(({ site }) => site === korolev));
  assert.ok(h.world.get('exhibit-rover').thing.state.battery_Wh > 1000);
});

test('a partial sol checkpoint cannot put an outage before already metered generation', { timeout: 15000 }, async (t) => {
  const { h, check, reopen } = await colony(t);
  const due = solStart(marsTime(EPOCH).sol + 1), site = 'korolev';
  h.add(make('a-bank', h.founder, h.design('battery-bank.json'), { kind: 'placement', site }));
  h.add(make('z-generator', h.founder, h.design('reactor-unit.json'), { kind: 'placement', site, pos: [0, 25] }));
  // The bank's share has committed. The generator and sol marker are still due.
  await killAtWrite(t, h, due, { method: 'writeThing', order: 'a-bank', afterCommit: true });
  await reopen(due + 61000);
  assert.equal(h.store.stage.latestTime(), EPOCH);
  const rows = [...h.store.econ.meterRows()];
  assert.ok(rows.some(({ thing_id, kind }) => thing_id === 'a-bank' && kind === 'curtailed'));
  assert.ok(rows.every(({ thing_id }) => thing_id !== 'z-generator'));
  check();
  assert.equal(h.store.stage.pauses().at(-1).from, due);
  await h.at(due + 61000);
  check();
});

test('a paid machine discharge interrupted before commit replays only once', { timeout: 15000 }, async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, tape, check, reopen, balance } = await colony(t);
  const rover = h.design('starter-buggy.json');
  addBank('bank', buyer, 20 * MJ, [155, 0]);
  h.add(make('visitor', seller, rover, { pos: [130, 0], time: h.time }));
  const order = post(buyer, { kind: 'energy', into: 'bank', J: MJ, price_mJ_per_J: 1000 });
  take(seller, order, { thing: 'visitor' });
  const leg = () => h.world.powerLegs(site).find(({ power }) => power.tag?.id === order.id);
  await h.until(leg, GRID.round_ms, 50);
  assert.ok(leg(), JSON.stringify(h.world.get('visitor')));
  const due = leg().t1;
  await killAtWrite(t, h, due);
  await reopen();
  assert.equal(tape().length, 0);
  assert.equal(balance(buyer).title_J, 0);
  await h.at(due);
  assert.equal(tape().length, 1);
  assert.equal(balance(buyer).title_mJ, -1111111111);
  assert.equal(balance(buyer).held_J, 0);
  check();
});

async function liveDeposit(t, opts = {}, funding = 20 * MJ) {
  const c = await colony(t), { h, seller, buyer, addBank, post, take } = c;
  addBank('receiver', buyer, funding, [155, 0]);
  h.add(make('visitor', seller, h.design('starter-buggy.json'), { pos: [148, 0], time: h.time }));
  const since = c.mark();
  const order = post(buyer, { kind: 'energy', into: 'receiver', J: 5 * MJ,
    price_mJ_per_J: 1000, expires: h.time + 120000, ...opts });
  const leg = () => h.world.powerLegs(site).find(({ power }) => power.tag?.id === order.id);
  take(seller, order, { thing: 'visitor' });
  await h.at(h.time);
  assert.ok(leg(), JSON.stringify(h.world.get('visitor')));
  return { ...c, order, since, leg };
}

for (const cause of ['buyer cancellation', 'expiry', 'bank ownership change']) {
  test('a paid leg is settled once across a kill at ' + cause, { timeout: 20000 }, async (t) => {
    legacyMarketRules(t);
    const expiry = cause === 'expiry';
    const { h, buyer, addBank, order, leg, close, tape, balance, check, reopen } =
      await liveDeposit(t, expiry ? { expires: EPOCH + 1000 } : {});
    const original = leg(), cut = expiry ? order.expires : original.t0 + 500;
    const { deposit: expected, given } = depositReading(original, cut);
    assert.ok(expected > 0 && expected < order.J * 1000);
    let action, method, ref, newOwner;
    if (cause === 'bank ownership change') {
      newOwner = h.player('Recipient');
      h.plot(newOwner, [400, 0]);
      addBank('funds', buyer, 20 * MJ, [210, 25]);
      const gift = makeEconWrites({ econ: h.store.econ, stage: h.world }).give(buyer, { to: newOwner.id, thing: 'receiver' });
      action = { kind: 'accept', owner: newOwner.id, id: gift.id };
      method = 'closePowerAndDelivery';
      ref = 'receiver';
    } else if (cause === 'buyer cancellation') {
      action = { kind: 'cancel', owner: buyer.id, id: order.id };
      method = 'close';
      ref = order.id;
    }
    await killAtWrite(t, h, cut, { method, order: ref, action });
    await reopen();
    assert.equal(tape().length, 0);
    assert.equal(balance(buyer).held_J, order.held_J);
    assert.ok(leg());
    if (expiry) await h.at(cut);
    else {
      h.time = cut;
      if (newOwner) makeEconWrites({ econ: h.store.econ, stage: h.world }).accept(newOwner, { id: action.id });
      else close(buyer, order);
    }
    assert.equal(h.store.econ.market.get(order.id), undefined);
    assert.equal(leg(), undefined);
    assert.equal(balance(buyer).held_J, 0);
    const [receipt] = tape();
    assert.deepEqual([receipt.bank_owner, receipt.delivered_mJ, receipt.price_mJ], [buyer.id, expected, Math.min(expected, Math.floor(given * 1100 / 1000) - Math.floor(given * 100 / 1000)) + Math.floor(given * 100 / 1000)]);
    assert.equal(h.world.get('receiver').thing.owner.id, (newOwner ?? buyer).id);
    if (!expiry) assert.ok(h.world.get('visitor').state.battery_Wh > original.end.battery_Wh);
    await h.at(cut + 120000);
    assert.equal(tape().length, 1);
    check();
  });
}

test('a small hold stays open until the expiry cuts a shared machine leg', { timeout: 20000 }, async (t) => {
  legacyMarketRules(t);
  const round = GRID.round_ms;
  GRID.round_ms = 1;
  t.after(() => { GRID.round_ms = round; });
  const { h, seller, buyer, addGenerator, order, leg, take, tape, balance, check, reopen, since } =
    await liveDeposit(t, { J: 900, price_mJ_per_J: 901, expires: EPOCH + 3 });
  addGenerator(seller, 'surplus', [25, 20], 40000);
  take(seller, order, { source: 'surplus' });
  const cut = h.time + 1, original = leg(), arrived = depositReading(original, cut).deposit;
  assert.ok(arrived > 0 && original.t1 > cut);
  await killAtWrite(t, h, cut, { method: 'logDelivery', order: order.id });
  await reopen();
  assert.equal(tape().length, 0);
  assert.equal(balance(buyer).held_mJ, 1000);
  await h.at(cut);
  assert.ok(leg());
  assert.ok(h.store.econ.market.get(order.id));
  await h.at(EPOCH + 3);
  const machine = tape().find((row) => row.kind === 'energy'), wires = tape().filter((row) => row.kind === 'grid');
  assert.equal(machine.kind, 'energy');
  assert.ok(machine.delivered_mJ >= arrived);
  assert.ok(wires.length);
  assert.ok(tape().reduce((sum, row) => sum + row.price_mJ - row.delivered_mJ, 0) <= 1000);
  assert.equal(balance(buyer).held_J, 0);
  assert.equal(leg(), undefined);
  assert.equal(h.store.econ.market.get(order.id), undefined);
  assert.equal(h.world.bankEnergy(site).get(buyer.id), 20 * MJ + tape().reduce((sum, row) => sum + row.delivered_mJ, 0) / 1000);
  const settled = tape();
  await h.at(cut + 1000);
  assert.deepEqual(tape(), settled);
  check(since);
});

test('a persistently poisoned leg blocks a later owner job and the audit names its order', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, order, leg, tape } = await liveDeposit(t);
  const rover = h.design('starter-buggy.json'), poisoned = leg();
  h.add(make('other-rover', buyer, rover, { pos: [205, 20], time: h.time }));
  const later = Math.ceil((poisoned.t1 - h.time) / 1000) + 1;
  h.world.program(buyer, 'other-rover', [{ kind: 'wait', seconds: later }, { kind: 'go_to', pos: [214, 20] }]);
  await h.at(h.time);
  const other = () => [...h.store.stage.things(site)].find(({ id }) => id === 'other-rover');
  const before = other();
  assert.ok(before.due > poisoned.t1 && before.program);
  // Reproduce the corrupt snapshot from the capture by bypassing the order closer.
  h.store.transaction(() => h.store.econ.market.close(order.id));
  for (const time of [poisoned.t1, before.due, before.due + 60000]) {
    await assert.rejects(h.at(time), (error) => error.code === 'WORLD_METER_WRITE' &&
      error.cause.message === 'invalid energy delivery' && error.order_id === order.id && error.giver_id === 'visitor');
    assert.deepEqual(other(), before, 'the other owner never got to finish or publish its drive');
    assert.equal(tape().length, 0);
  }
  const failures = auditEconomy({ econ: h.store.econ, world: h.world });
  assert.ok(failures.some(({ check, order_id, thing_id }) =>
    check === 'energy_delivery_leg' && order_id === order.id && thing_id === 'visitor'), JSON.stringify(failures));
});

test('expiry defers the held delivery order and leaves the next owner’s expiry on time', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { h, seller, order, leg, post, tape, addBank, mark } = await liveDeposit(t, {
    expires: EPOCH + 600000,
  });
  addBank('seller-funds', seller, MJ, [0, 25]);
  const since = mark();
  const { econ } = h.store, due = leg().t1;
  assert.ok(due < order.expires);
  const next = post(seller, { kind: 'buy', design_id: h.design('starter-buggy.json').id,
    price_J: 10, expires: order.expires + 1 });
  const hold = () => econ.market.holds().find(({ ref }) => ref === order.id);
  const before = hold();
  assert.ok(before);
  t.mock.method(econ.market, 'logDelivery', () => { throw new Error('refused delivery'); });
  for (let retry = 0; retry < 3; retry++) await assert.rejects(h.at(due), { code: 'WORLD_METER_WRITE' });
  await h.at(next.expires);
  assert.equal(h.world.get('visitor', seller).thing.reason, 'books_error');
  assert.equal(h.world.get('receiver').thing.reason, 'books_error');
  assert.equal(econ.market.get(next.id), undefined);
  assert.deepEqual(hold(), before);
  assert.deepEqual(tape(), []);
  const [failure] = h.world.deadlineFailures();
  assert.equal(failure.id, order.id);
  assert.equal(failure.due, order.expires);
  assert.deepEqual([...auditEconomy({ econ, world: h.world, since })].map(({ check }) => check),
    ['books_error', 'books_error', 'deadline_deferred']);
});

test('a full wire fill respects an open machine reservation and cannot close it twice on replay', { timeout: 25000 }, async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addGenerator, order, leg, take, tape, balance, check, reopen, since } =
    await liveDeposit(t, { J: 70 * MJ, price_mJ_per_J: 0, expires: EPOCH + 3000000 }, 100 * MJ);
  addGenerator(seller, 'surplus', [25, 20], 30000);
  take(seller, order, { source: 'surplus' });
  const original = leg(), round = h.time + GRID.round_ms;
  assert.ok(original.t1 > round);
  await h.at(round);
  assert.ok(leg());
  assert.equal(tape()[0].kind, 'grid');
  const reserved = depositReading(original, original.t1).deposit;
  const end = EPOCH + 2999999;
  await killAtWrite(t, h, end, { method: 'close', order: order.id });
  await reopen();
  // The machine settled in an earlier turn. The last wire receipt and the
  // order close were in the same killed transaction.
  assert.equal(tape().filter(({ kind }) => kind === 'energy').length, 1);
  assert.ok(h.store.econ.market.get(order.id));
  await h.at(end);
  const receipts = [...h.store.econ.market.allDeliveries()].map(({ delivery }) => JSON.parse(delivery));
  assert.equal(receipts.filter(({ kind }) => kind === 'energy').length, 1);
  assert.equal(receipts.find(({ kind }) => kind === 'energy').delivered_mJ, reserved);
  assert.equal(receipts.reduce((sum, row) => sum + row.delivered_mJ, 0), order.J * 1000);
  assert.equal(receipts.reduce((sum, row) => sum + row.price_J, 0), order.held_J);
  assert.equal(balance(buyer).held_J, 0);
  assert.equal(leg(), undefined);
  assert.equal(h.store.econ.market.get(order.id), undefined);
  check(since);
});

test('the final 1 mJ booked by a machine survives a wire deadline and a kill', { timeout: 20000 }, async (t) => {
  legacyMarketRules(t);
  const round = GRID.round_ms;
  GRID.round_ms = 1;
  t.after(() => { GRID.round_ms = round; });
  const { h, buyer, seller, addBank, addGenerator, post, take, tape, check, reopen } = await colony(t);
  addBank('receiver', buyer, 20 * MJ, [155, 0]);
  addGenerator(seller, 'surplus', [25, 20], 1110);
  h.add(make('visitor', seller, h.design('starter-buggy.json'), { pos: [148, 0], time: h.time }));
  const order = post(buyer, { kind: 'energy', into: 'receiver', J: 1, price_mJ_per_J: MJ });
  take(seller, order, { source: 'surplus' });
  await h.at(EPOCH + 1);
  assert.equal(tape()[0].delivered_mJ, 999);
  take(seller, order, { thing: 'visitor' });
  await h.at(h.time);
  const leg = h.world.powerLegs(site).find(({ power }) => power.tag?.id === order.id);
  assert.ok(leg);
  assert.equal(depositReading(leg, leg.t1).deposit, 1);
  await killAtWrite(t, h, leg.t1, { method: 'close', order: order.id });
  await reopen();
  assert.deepEqual(tape().map(({ delivered_mJ }) => delivered_mJ), [999]);
  assert.ok(h.store.econ.market.get(order.id));
  await h.at(leg.t1 + 1000);
  assert.deepEqual(tape().map(({ kind, delivered_mJ, price_J }) => [kind, delivered_mJ, price_J]),
    [['energy', 1, 1], ['grid', 999, 1110]]);
  assert.equal(h.store.econ.market.get(order.id), undefined);
  check();
});

async function liveSoil(t, durationToExpiry) {
  const c = await colony(t), { h, buyer, seller, addBank, post, take } = c;
  addBank('funds', buyer, 20 * MJ, [207, 30]);
  h.add(make('bin', buyer, h.design('feed-bin.json'), { kind: 'placement', pos: [155, 0], time: h.time }));
  const hauler = h.design('hauler.json');
  function addHauler(id, owner, pos) {
    const thing = make(id, owner, hauler, { pos, time: h.time });
    thing.state.soil = [0, 1];
    h.add(thing);
  }
  addHauler('hauler', seller, [147, 0]);
  const expiry = h.time + durationToExpiry;
  const order = post(buyer, { kind: 'delivery', bin: 'bin', soil: 'regolith', m3: 1, price_J_per_m3: MJ, expires: expiry });
  take(seller, order, { thing: 'hauler' });
  await h.at(h.time);
  return { ...c, addHauler, order, expiry };
}

test('a hauler settles the selected soil order and cannot unload under it after an owner change', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, seller, addBank, post, take, tape, check } = await colony(t);
  addBank('funds', buyer, 20 * MJ, [207, 30]);
  h.add(make('bin', buyer, h.design('feed-bin.json'), { kind: 'placement', pos: [155, 0], time: EPOCH }));
  const hauler = make('hauler', seller, h.design('hauler.json'), { pos: [147, 0], time: EPOCH });
  hauler.state.soil = [0, 1];
  h.add(hauler);
  const order = (price_J_per_m3) => post(buyer, { kind: 'delivery', bin: 'bin', soil: 'regolith', m3: 0.5,
    price_J_per_m3, expires: EPOCH + 60000 });
  const first = order(MJ), selected = post(buyer, { kind: 'delivery', bin: 'bin', soil: 'regolith', m3: 1,
    price_J_per_m3: 2 * MJ, expires: EPOCH + 60000 });
  take(seller, selected, { thing: 'hauler' });
  await h.at(EPOCH + 10000);
  assert.equal(tape()[0].order_id, selected.id);
  assert.equal(tape()[0].price_J, 2 * MJ);
  assert.ok(h.store.econ.market.get(first.id));
  const gifts = makeEconWrites({ econ: h.store.econ, stage: h.world });
  gifts.accept(seller, { id: gifts.give(buyer, { to: seller.id, thing: 'bin' }).id });
  const late = make('late-hauler', seller, h.design('hauler.json'), { pos: [147, 0], time: h.time });
  late.state.soil = [0, 1];
  h.add(late);
  assert.throws(() => h.world.command(seller, 'late-hauler', { kind: 'transfer', to: 'bin', seconds: 20, order: first.id }), /no_entry/);
  await h.at(EPOCH + 20000);
  assert.equal(h.world.get('late-hauler').state.load_m3, 1);
  assert.equal(tape().length, 1);
  check();
});

test('soil landing at expiry is paid once after a kill and a second hauler keeps its load', { timeout: 20000 }, async (t) => {
  legacyMarketRules(t);
  const { h, buyer, order, expiry, addHauler, take, tape, reopen, check } = await liveSoil(t, 4000);
  assert.equal(h.world.get('hauler').thing.current?.kind, 'transfer');
  assert.equal(h.world.get('hauler').thing.current.t1, expiry);
  const second = h.player('Other hauler');
  h.plot(second, [400, 0]);
  addHauler('second', second, [150, 8]);
  take(second, order, { thing: 'second' });
  await killAtWrite(t, h, expiry);
  await reopen();
  assert.deepEqual(tape(), []);
  assert.equal(h.world.get('bin').state.load_m3, 0);
  assert.equal(h.world.get('hauler').state.load_m3, 1);
  await h.at(expiry + 10000);
  const [receipt] = tape();
  assert.deepEqual([receipt.giver_id, receipt.bin_owner, receipt.m3, receipt.price_J], ['hauler', buyer.id, 1, MJ]);
  assert.equal(tape().length, 1);
  assert.equal(h.world.get('hauler').state.load_m3, 0);
  assert.equal(h.world.get('second').state.load_m3, 1);
  assert.equal(h.world.get('bin').state.load_m3, 1);
  assert.equal(h.store.econ.market.get(order.id), undefined);
  check();
});

test('cancel cuts an unfinished soil unload and its matching bin plan on replay', { timeout: 20000 }, async (t) => {
  legacyMarketRules(t);
  const { h, buyer, order, close, tape, reopen, check, balance } = await liveSoil(t, 30000);
  const current = h.world.get('hauler').thing.current;
  assert.equal(current?.kind, 'transfer');
  const cut = current.t0 + 50;
  await killAtWrite(t, h, cut, { method: 'close', order: order.id, action: { kind: 'cancel', owner: buyer.id, id: order.id } });
  await reopen();
  assert.equal(balance(buyer).held_J, MJ);
  assert.equal(h.world.get('bin').thing.current?.kind, 'load');
  h.time = cut;
  close(buyer, order);
  assert.equal(h.world.get('bin').thing.current, null);
  assert.equal(balance(buyer).held_J, 0);
  await h.at(current.t1 + 1000);
  assert.equal(h.world.get('hauler').state.load_m3, 1);
  assert.equal(h.world.get('bin').state.load_m3, 0);
  assert.deepEqual(tape(), []);
  check();
});

test('a soil unload that cannot finish before expiry does not start', async (t) => {
  legacyMarketRules(t);
  const { h, expiry, tape, check } = await liveSoil(t, 100);
  assert.equal(h.status('hauler'), 'stopped/no_receiver');
  await h.at(expiry);
  assert.equal(h.world.get('bin').state.load_m3, 0);
  assert.equal(h.world.get('hauler').state.load_m3, 1);
  assert.deepEqual(tape(), []);
  check();
});

test('landing opens bank and machine batteries at the configured share, including the approved 30%', async (t) => {
  assert.equal(LANDING.charge_fraction, 0.3);
  for (const fraction of [1, 0.3]) {
    const h = await harness(t), owner = h.player('Landed');
    const bank = h.design('battery-bank.json'), rover = h.design('starter-buggy.json');
    LANDING.charge_fraction = fraction;
    try {
      assert.deepEqual(h.world.landShips({ time: EPOCH, landings: [{ ship_id: 'one', site, owner, rect: [0, 0, 120, 120],
        things: [{ id: 'bank', design_id: bank.id, pos: [25, 25], heading: 0 },
          { id: 'rover', design_id: rover.id, pos: [90, 90], heading: 0 }] }] }).landed, ['one']);
    } finally { LANDING.charge_fraction = 0.3; }
    assert.equal(h.world.get('rover').state.battery_Wh, rover.stats.perf.battery_Wh * fraction);
    const { econ } = h.store, opts = { econ, world: h.world };
    const read = makeEconReads({ econ, stage: h.world });
    assert.equal(read.balance(owner.id).balances[0].balance_J, Math.floor(bank.stats.perf.battery_Wh * fraction * 3600));
    const since = markEconomy(opts);
    await h.at(EPOCH + 1000);
    assert.deepEqual([...auditEconomy({ ...opts, since })], []);
  }
});

test('a zero balance buyer can take a sell into its bank, and the wire is paid on sent energy', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, balance, tape, check } = await colony(t);
  addBank('source', seller, 10 * MJ, [0, 0]);
  addBank('target', buyer, 0, [200, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: MJ, price_mJ_per_J: 850 });
  assert.equal(balance(buyer).available_J, 0);
  take(buyer, offer, { into: 'target' });
  assert.equal(balance(buyer).held_J, 0);
  await h.at(h.time + GRID.round_ms);
  const [row] = tape();
  assert.deepEqual([row.given_mJ, row.delivered_mJ, row.price_mJ], [1e9, 900e6, 850e6]);
  assert.equal(balance(buyer).balance_J, 50000);
  check();
});

for (const side of ['source', 'target']) {
  test('gifting the grid ' + side + ' pays the elapsed interval to the previous owner', async (t) => {
    legacyMarketRules(t);
    const { h, seller, buyer, addBank, post, take, balance, tape, check, mark } = await colony(t);
    const recipient = h.player('Recipient');
    h.plot(recipient, [400, 0]);
    addBank('source', seller, 15 * MJ, [0, 0]);
    addBank('target', buyer, 0, [200, 0]);
    addBank('buyer-funds', buyer, 30 * MJ, [225, 0]);
    const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 50 * MJ, price_mJ_per_J: 900 });
    take(buyer, offer, { into: 'target' });
    const since = mark();
    const writes = makeEconWrites({ econ: h.store.econ, stage: h.world });
    await h.at(h.time + GRID.round_ms / 2);
    const gift = writes.give(side === 'source' ? seller : buyer, { thing: side, to: recipient.id });
    writes.accept(recipient, { id: gift.id });
    const [receipt] = tape();
    assert.ok(receipt.given_mJ > 0);
    assert.deepEqual([receipt.giver_owner, receipt.bank_owner], [seller.id, buyer.id]);
    assert.equal(balance(seller).title_mJ, receipt.price_mJ);
    assert.equal(balance(buyer).title_mJ, -receipt.price_mJ);
    await h.at(h.time + GRID.round_ms);
    assert.deepEqual(tape(), [receipt]);
    check(since);
  });
}

test('redemptions enforce a minimum, coalesce by claimant and bank, and close if they cannot move', async (t) => {
  const { h, seller, buyer, bank, addBank, market, check } = await colony(t);
  addBank('source', seller, 3 * MJ, [0, 0]);
  addBank('full', buyer, bank.stats.perf.battery_Wh * 3600, [200, 0]);
  addBank('alternate', buyer, 0, [225, 0]);
  makeEconWrites({ econ: h.store.econ, stage: h.world }).pay(seller, { to: buyer.id, site, J: 2 * MJ });
  const write = market().write, redeem = (args) => (write.redeem ?? write.take)(buyer, { site, source: 'source', into: 'full', ...args });
  const start = performance.now();
  for (let i = 0; i < 8000; i++) assert.throws(() => redeem({ J: 1 }), /redemption_too_small/);
  t.diagnostic('8,000 refused 1 J requests took ' + (performance.now() - start).toFixed(1) + ' ms total');
  const first = redeem({ J: MJ }), next = redeem({ J: MJ });
  assert.equal(first.id, next.id);
  assert.equal(next.J, 2 * MJ);
  assert.throws(() => redeem({ into: 'alternate', J: MJ }), /redemption_active/);
  const before = h.store.econ.market.gridSample(site);
  h.time += 1000;
  assert.equal(redeem({ J: MJ }).id, first.id);
  assert.deepEqual(h.store.econ.market.gridSample(site), before);
  assert.equal(h.store.econ.market.gridLinks(site).length, 1);
  await h.at(EPOCH + GRID.round_ms);
  assert.equal(h.store.econ.market.gridLinks(site).length, 0);
  check();
});

test('a dead taker cannot lock a power offer and its hold is released after three able rounds', async (t) => {
  const { h, seller, buyer, bank, addBank, addGenerator, post, take, balance, tape, check } = await colony(t);
  const other = h.player('Ready buyer');
  h.plot(other, [400, 0]);
  addGenerator(seller, 'surplus', [0, 0]);
  addBank('full', buyer, bank.stats.perf.battery_Wh * 3600, [200, 0]);
  addBank('empty', other, 10 * MJ, [400, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'surplus', J: 30 * MJ, price_mJ_per_J: 1000,
    expires: h.time + 5 * GRID.round_ms });
  assert.throws(() => take(buyer, offer, { into: 'full', J: 1 }), /link_too_small/);
  const dead = take(buyer, offer, { into: 'full', J: MJ });
  take(other, offer, { into: 'empty', J: 10 * MJ });
  assert.equal(h.store.econ.market.offerLinks(offer.id).length, 2);
  assert.equal(balance(buyer).held_J, 100000);
  await h.at(h.time + 3 * GRID.round_ms);
  assert.ok(tape().length >= 3);
  assert.ok(tape().every(({ bank_owner }) => bank_owner === other.id));
  assert.equal(h.store.econ.market.get(dead.link_id), undefined);
  assert.equal(balance(buyer).held_J, 0);
  check();
});

test('the grid rejects oversized offers and settles then closes power offers when restarted off', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, tape, reopen, balance, check } = await colony(t);
  addBank('source', seller, 15 * MJ, [0, 0]);
  addBank('target', buyer, 10 * MJ, [200, 0]);
  assert.throws(() => post(buyer, { kind: 'energy', into: 'target', J: 1e12, price_mJ_per_J: 900 }), /bad_input/);
  assert.throws(() => post(seller, { kind: 'energy_sell', source: 'source', J: MJ, price_mJ_per_J: 900,
    expires: h.time + Math.ceil(8 * 88775245) }), /bad_input/);
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 30 * MJ, price_mJ_per_J: 1000 });
  take(buyer, offer, { into: 'target', J: 10 * MJ });
  const old = process.env.ADF_GRID;
  process.env.ADF_GRID = 'off';
  t.after(() => { if (old === undefined) delete process.env.ADF_GRID; else process.env.ADF_GRID = old; });
  const cut = h.time + GRID.round_ms / 2;
  await reopen(cut);
  await h.at(cut);
  assert.ok(tape()[0]?.price_mJ > 0);
  assert.ok(!h.store.econ.market.get(offer.id));
  assert.equal(balance(buyer).held_J, 0);
  assert.throws(() => post(buyer, { kind: 'energy', into: 'target', J: MJ, price_mJ_per_J: 900 }), /grid_off/);
  check();
});

test('the same sent energy pays the same millijoules when two parts arrive instead of one', async () => {
  const { powerInvoice } = await import('../econ/delivery.js');
  const terms = { price_mJ_per_J: 900, J: 0, credit_mJ_per_J: 900, given_mJ: 0, delivered_mJ: 0 };
  const whole = powerInvoice(terms, 20_000_010, 18_000_009);
  const first = powerInvoice(terms, 10_000_004, 9_000_004);
  const second = powerInvoice({ ...terms, ...first }, 10_000_006, 9_000_005);
  assert.equal(first.paid_J + second.paid_J, whole.paid_J);
  assert.equal(second.paid_mJ, 18_000_009);
  assert.equal(second.reserve_mJ, 0);
});

test('a public books read gets the last sol boundary verdict', async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  const { h, market } = await colony(t, { start: boundary - 1 });
  const read = makeEconReads({ econ: h.store.econ, stage: h.world, market: market() });
  assert.equal(read.books(site).verdict, 'pending');
  await h.at(boundary);
  const books = read.books(site);
  assert.equal(books.last_audit, boundary);
  assert.equal(books.verdict, 'clean');
  assert.deepEqual(books.violations, []);
});

test('a machine takes a buy order while keeping charge to leave the buyer’s plot', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, tape, balance, check } = await colony(t);
  const rover = h.design('starter-buggy.json');
  h.add(make('hauler-reserve', seller, rover, { pos: [125, -9], time: h.time, battery_Wh: rover.stats.perf.battery_Wh * 0.3 }));
  addBank('receiver-reserve', buyer, 0, [155, 0]);
  const order = post(buyer, { kind: 'energy', into: 'receiver-reserve', J: 40 * MJ, price_mJ_per_J: 900,
    expires: h.time + 1800000 });
  const command = take(seller, order, { thing: 'hauler-reserve', to_fraction: 0.2 });
  assert.equal(command.program[0].to_fraction, 0.2);
  await h.until(() => h.status('hauler-reserve') === 'stopped/done', 600000, 1000);
  assert.equal(h.status('hauler-reserve'), 'stopped/done');
  assert.ok(tape().length && balance(seller).title_J > 0);
  const atBank = h.world.get('hauler-reserve').state;
  assert.ok(atBank.battery_Wh > 0.19 * rover.stats.perf.battery_Wh);
  h.world.command(seller, 'hauler-reserve', { kind: 'go_to', pos: [130, -9] });
  await h.until(() => h.status('hauler-reserve') === 'stopped/done', 120000, 1000);
  assert.equal(h.status('hauler-reserve'), 'stopped/done');
  assert.ok(h.world.get('hauler-reserve').state.pos[0] < 140);
  check();
});

test('each landed plot can start eight wires and redemptions combined', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, market } = await colony(t);
  addBank('source', seller, 30 * MJ, [0, 0]);
  addBank('target', buyer, 0, [200, 0]);
  const debtor = h.player('Other debtor');
  h.plot(debtor, [400, 0]);
  addBank('other-source', debtor, 3 * MJ, [400, 0]);
  const writes = makeEconWrites({ econ: h.store.econ, stage: h.world });
  for (const owner of [seller, debtor]) writes.pay(owner, { site, to: buyer.id, J: MJ });
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 20 * MJ, price_mJ_per_J: 900 });
  const redeem = (source = 'source') => market().write.redeem(buyer, { site, source, into: 'target', J: MJ });
  const existing = redeem();
  for (let i = 1; i < GRID_LINKS_PER_SHIP; i++) take(buyer, offer, { into: 'target', J: MJ });
  assert.throws(() => take(buyer, offer, { into: 'target', J: MJ }), /offer_limit/);
  assert.throws(() => redeem('other-source'), { message: 'offer_limit', failures: [{ hint: 'Free a link slot first.' }] });
  assert.equal(redeem().id, existing.id);
  const reads = makeEconReads({ econ: h.store.econ, stage: h.world, market: market() });
  assert.deepEqual(reads.market(site, 'holdings', undefined, buyer).slots,
    { links: { used: 8, limit: 8 }, postings: { used: 0, limit: 16 } });
});

test('grid batches of one, seven and all give the same books, including after a kill between batches', { timeout: 25000 }, async (t) => {
  legacyMarketRules(t);
  const original = { ...GRID_BATCH };
  t.after(() => Object.assign(GRID_BATCH, original));
  const run = async (size, kill = false) => {
    GRID_BATCH.links = size;
    GRID_BATCH.ms = Infinity;
    let batches = 0;
    const { h, seller, buyer, bank: spec, addBank, addGenerator, post, take, tape, check, reopen } = await colony(t, {
      budget: { ...BUDGET, turn_ms: 0 },
      afterFire: (id) => { if (id === 'grid:' + site) batches++; },
    });
    addGenerator(seller, 'reactor', [0, 30], 40000);
    addBank('seller-bank', seller, spec.stats.perf.battery_Wh * 3600, [0, 0]);
    addBank('buyer-bank', buyer, 20 * MJ, [200, 0]);
    const third = h.player('Third');
    h.plot(third, [400, 0]);
    addBank('third-bank', third, 15 * MJ, [400, 0]);
    const expires = EPOCH + 2 * GRID.round_ms;
    const makeOffer = (source, price_mJ_per_J) => post(seller, { kind: 'energy_sell', source, J: 6 * MJ, price_mJ_per_J, expires });
    const bank = makeOffer('seller-bank', 900), surplus = makeOffer('surplus', 750);
    for (const [actor, into] of [[buyer, 'buyer-bank'], [third, 'third-bank']]) {
      take(actor, bank, { into, J: MJ });
      take(actor, surplus, { into, J: MJ });
    }
    const due = EPOCH + GRID.round_ms;
    if (kill === 'outage') {
      await killAtWrite(t, h, due, { method: 'setGridRound', order: site, afterCommit: true, batch: 1 });
      await reopen(due + 61000);
      assert.equal(tape().length, 0);
      assert.ok(h.store.stage.latestPowerTime() < due);
      assert.equal(h.store.stage.pauses().at(-1).from, due);
    } else if (kill) {
      await killAtWrite(t, h, due, { afterCommit: true, batch: size });
      await reopen();
      assert.equal(tape().length, 1);
      assert.equal(h.store.econ.market.gridRound(site).time, due);
      check();
    }
    await h.at(Math.max(h.time, due));
    assert.equal(h.store.econ.market.gridRound(site), undefined);
    assert.equal(tape().length, 4);
    if (size === Infinity) assert.equal(batches, 1);
    else assert.ok(batches > 1);
    check();
    const owners = { [seller.id]: 'seller', [buyer.id]: 'buyer', [third.id]: 'third' };
    const stable = (rows) => JSON.parse(JSON.stringify([...rows]), (_, value) => owners[value] ?? value);
    return {
      ledger: stable(h.store.econ.ledger()), tape: stable(tape()),
      titles: stable(h.store.econ.allTitles()).sort((a, b) => a.owner_id.localeCompare(b.owner_id)),
      meter: stable(h.store.econ.meterRows()),
    };
  };
  const complete = await run(Infinity);
  assert.deepEqual(await run(1), complete);
  assert.deepEqual(await run(7), complete);
  assert.deepEqual(await run(1, true), complete);
  assert.deepEqual(await run(1, 'outage'), complete);
});

test('changing a bank owner settles its links without settling another bank’s links', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, tape, check } = await colony(t);
  assert.equal(h.world.marketAction, undefined);
  const third = h.player('Receiver');
  h.plot(third, [400, 0]);
  addBank('changed-bank', buyer, 0, [200, 0]);
  addBank('other-bank', buyer, 0, [220, 0]);
  addBank('origin', seller, 100 * MJ, [0, 20]);
  const offer = post(seller, { kind: 'energy_sell', source: 'origin', J: 90 * MJ, price_mJ_per_J: 0 });
  for (let i = 0; i < 5; i++) take(buyer, offer, { into: 'changed-bank', J: MJ });
  const other = take(buyer, offer, { into: 'other-bank', J: MJ });
  const cut = EPOCH + GRID.round_ms / 2, due = EPOCH + GRID.round_ms;
  await h.at(cut);
  const gifts = makeEconWrites({ econ: h.store.econ, stage: h.world });
  const gift = gifts.give(buyer, { to: third.id, thing: 'changed-bank' });
  const accepted = gifts.accept(third, { id: gift.id });
  assert.equal(accepted.entry.time, cut);
  assert.equal(h.world.get('changed-bank').thing.owner.id, third.id);
  assert.equal(h.store.econ.market.gridDue(site), due);
  assert.equal(h.store.econ.market.gridRound(site), undefined);
  assert.equal(tape().length, 5);
  assert.ok(tape().every((row) => row.time === cut && row.bank_owner === buyer.id && row.bank === 'changed-bank'));
  assert.ok(h.store.econ.market.get(other.link_id));
  await h.at(due);
  assert.equal(tape()[0].link_id, other.link_id);
  assert.equal(tape()[0].time, due);
  check();
});

test('an unrelated live drive can start between committed grid batches on the same site', async (t) => {
  legacyMarketRules(t);
  const original = { ...GRID_BATCH };
  t.after(() => Object.assign(GRID_BATCH, original));
  GRID_BATCH.links = 1;
  let time = EPOCH;
  const steps = [];
  // (The turn has no time limit: a live turn that opened late on a busy host would end before it planned.)
  const { h, seller, buyer, addBank, post, take } = await colony(t, { auto: true,
    budget: { ...BUDGET, turn_ms: Infinity }, now: () => time, onStep: (kind) => steps.push(kind) });
  addBank('source-drive', seller, 20 * MJ, [0, 30]);
  addBank('target-drive', buyer, 0, [200, 30]);
  const offer = post(seller, { kind: 'energy_sell', source: 'source-drive', J: 10 * MJ, price_mJ_per_J: 900,
    expires: EPOCH + 2 * GRID.round_ms });
  take(buyer, offer, { into: 'target-drive', J: MJ });
  const honest = h.player('Independent driver');
  h.plot(honest, [400, 0]);
  h.add(make('independent-driver', honest, h.design('starter-buggy.json'), { pos: [410, 0], time }));
  const due = EPOCH + GRID.round_ms;
  while (time < due + 1) {
    time = Math.min(due + 1, time + 100);
    h.world.time();
  }
  for (let n = 0; n < 20 && !h.store.econ.market.gridRound(site); n++) h.world.runTurn();
  assert.ok(h.store.econ.market.gridRound(site));
  h.world.command(honest, 'independent-driver', { kind: 'go_to', pos: [420, 0] });
  steps.length = 0;
  h.world.runTurn();
  assert.ok(steps.some((kind) => kind.startsWith('plan_')), steps.join(', '));
  assert.ok(h.store.econ.market.gridRound(site));
});

test('only ADF_GRID controls the grid and reserved owners stay off it', () => {
  const script = `
    import { GRID, gridOwner } from './server/grid-config.js';
    console.log(JSON.stringify([Object.keys(GRID), GRID.enabled, gridOwner({ name: 'FOUNDER' }),
      gridOwner({ name: 'PUBLIC' }), gridOwner({ name: 'Player' })]));
  `;
  const run = (flag) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root, encoding: 'utf8', env: { ...process.env, ADF_GRID: flag, ADF_GRID_EXHIBIT: 'on', ADF_GRID_PUBLIC_REACTORS: 'on' },
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  assert.deepEqual(run(''), [['enabled', 'round_ms'], true, false, false, true]);
  assert.deepEqual(run('off'), [['enabled', 'round_ms'], false, false, false, true]);
});

test('a returned bank keeps an exact tally of lessor stock after redemption and another delivery', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, seller, addBank, post, take, market, check } = await colony(t);
  const supplier = h.player('Supplier');
  h.plot(supplier, [400, 0]);
  addBank('rented-bank', seller, 10 * MJ, [0, 0]);
  addBank('lessor-sink', seller, 0, [25, 0]);
  addBank('renter-funds', buyer, 2 * MJ, [200, 0]);
  addBank('supplier', supplier, 10 * MJ, [400, 0]);
  const rent = take(buyer, post(seller, { kind: 'rent', thing: 'rented-bank', price_J_per_sol: 0, max_sols: 1, deposit_J: MJ }), { sols: 1 });
  market().write.redeem(seller, { site, source: 'rented-bank', into: 'lessor-sink', J: 8 * MJ });
  await h.at(h.time + GRID.round_ms);
  const offer = post(supplier, { kind: 'energy_sell', source: 'supplier', price_mJ_per_J: 0, J: 4 * MJ });
  take(buyer, offer, { into: 'rented-bank' });
  await h.at(h.time + GRID.round_ms);
  assert.equal(Math.round(h.world.get('rented-bank').state.battery_Wh * 3600), 5.6 * MJ);
  const returned = market().write.close(buyer, { id: rent.id, action: 'return' });
  assert.equal(returned.deposit_J, MJ);
  check();
});

test('the final bank buy millijoule can arrive after the rounded sent allowance is used', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, seller, addBank, post, take, tape, check } = await colony(t);
  const third = h.player('Third'), fourth = h.player('Fourth');
  h.plot(third, [400, 0]);
  h.plot(fourth, [600, 0]);
  addBank('buying', buyer, 0, [200, 0]);
  addBank('funds', buyer, MJ, [225, 0]);
  addBank('s1', seller, 0.006, [0, 0]);
  addBank('s2', third, 0.006, [400, 0]);
  addBank('s3', fourth, 1.1, [600, 0]);
  const offer = post(buyer, { kind: 'energy', into: 'buying', J: 1, price_mJ_per_J: 1000 });
  for (const [p, id] of [[seller, 's1'], [third, 's2'], [fourth, 's3']]) take(p, offer, { source: id });
  await h.at(h.time + GRID.round_ms);
  assert.equal(h.store.econ.market.get(offer.id), undefined);
  assert.equal(tape('power').reduce((sum, receipt) => sum + receipt.delivered_mJ, 0), 1000);
  assert.equal(tape('power').reduce((sum, receipt) => sum + receipt.price_mJ, 0), 1111);
  assert.equal(h.store.econ.market.held_mJ(site, buyer.id), 0);
  check();
});

test('the public books keep the last verdict and resume the ledger cursor after reopen', async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  const { h, seller, buyer, addBank, market, reopen } = await colony(t, { start: boundary - 1 });
  addBank('audit-a', seller, 10 * MJ, [0, 0]);
  addBank('audit-b', buyer, 10 * MJ, [200, 0]);
  const books = () => makeEconReads({ econ: h.store.econ, stage: h.world, market: market() }).books(site);
  await h.at(boundary);
  assert.equal(books().last_audit, boundary);
  h.store.transaction(() => {
    for (let i = 0; i < 4096; i++) {
      h.store.econ.pay(h.time, site, i % 2 ? seller.id : buyer.id, i % 2 ? buyer.id : seller.id, MJ);
    }
  });
  const next = solStart(marsTime(boundary).sol + 1);
  await h.at(next);
  const partial = books();
  assert.equal(partial.last_audit, boundary);
  assert.equal(partial.verdict, 'pending');
  assert.equal(partial.last_verdict, 'clean');
  assert.ok(partial.ledger_progress.checked_through_seq > 0 && partial.ledger_progress.checked_through_seq < 4096);
  h.close();
  await reopen(next);
  assert.deepEqual(books().ledger_progress, partial.ledger_progress);
  h.store.transaction(() => h.store.econ.pay(next, site, seller.id, buyer.id, MJ));
  await h.until(() => books().last_audit === next, 20000, 100);
  assert.equal(books().last_audit, next);
  assert.equal(books().checked_through_seq, 4097);
  assert.equal(books().verdict, 'clean');
  assert.equal(books().ledger_progress, null);
});

test('ordinary withdrawals can remove the renter’s energy and recover a bank deposit', async (t) => {
  legacyMarketRules(t);
  const { h, buyer, seller, addBank, post, take, market, check } = await colony(t);
  const supplier = h.player('Supplier');
  h.plot(supplier, [400, 0]);
  addBank('rented', seller, 10 * MJ, [0, 0]);
  addBank('renter-funds', buyer, 2 * MJ, [200, 0]);
  addBank('supplier', supplier, 10 * MJ, [400, 0]);
  const rent = take(buyer, post(seller, { kind: 'rent', thing: 'rented', price_J_per_sol: 0, max_sols: 1, deposit_J: MJ }), { sols: 1 });
  take(buyer, post(supplier, { kind: 'energy_sell', source: 'supplier', price_mJ_per_J: 0, J: 4 * MJ }), { into: 'rented' });
  await h.at(h.time + GRID.round_ms);
  take(supplier, post(buyer, { kind: 'energy_sell', source: 'rented', price_mJ_per_J: 0, J: 3.6 * MJ }), { into: 'supplier' });
  await h.at(h.time + GRID.round_ms);
  assert.equal(market().write.close(buyer, { id: rent.id, action: 'return' }).deposit_J, 0);
  check();
});

test('hourly grid payment survives a kill with available funds already debited', { timeout: 15000 }, async (t) => {
  const hour = 3_600_000, port = 30000;
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  const from = boundary - 2 * hour;
  const { h, seller, buyer, addBank, addGenerator, post, take, tape, check, reopen, balance, market } = await colony(t, {
    start: from, invoiceMs: hour,
  });
  addGenerator(seller, 'wire-reactor', [0, 0], port);
  addBank('wire-sink', buyer, 500 * MJ, [200, 0]);
  const J = 4_000 * MJ;
  const offer = post(seller, { kind: 'energy_sell', source: 'surplus', J, price_mJ_per_J: 1000, expires: boundary + hour });
  const linked = take(buyer, offer, { into: 'wire-sink' });
  const before = balance(buyer);
  const first = from + GRID.round_ms;
  await killAtWrite(t, h, first, { method: 'bookGrid', afterCommit: true });
  await reopen(first);
  const pending = h.store.econ.pendingGrid(site);
  assert.equal(pending.length, 1);
  assert.equal(h.store.econ.ledgerHead(site), 0);
  assert.equal(tape('power').length, 0);
  const during = balance(buyer);
  assert.equal(during.balance_mJ, before.balance_mJ - pending[0].given_mJ + pending[0].delivered_mJ);
  assert.equal(during.title_mJ, -pending[0].given_mJ);
  assert.ok(during.available_mJ >= 0);
  check();
  await h.at(from + hour);
  assert.equal(tape('power').length, 1);
  const [receipt] = tape('power');
  assert.equal(receipt.legs, hour / GRID.round_ms);
  assert.equal(receipt.given_mJ, port * hour);
  assert.equal(h.store.econ.pendingGrid(site).length, 0);
  check();
  await h.at(from + hour + GRID.round_ms);
  assert.equal(tape('power').length, 1);
  market().write.close(buyer, { id: linked.link_id, action: 'cancel' });
  assert.equal(tape('power').length, 2);
  assert.equal(h.store.econ.pendingGrid(site).length, 0);
  check();
});

test('hourly buy receipts reconcile across sellers and a kill between grid batches', { timeout: 20000 }, async (t) => {
  const interval = 61, original = { ...GRID_BATCH }, round = GRID.round_ms;
  GRID.round_ms = interval;
  t.after(() => { Object.assign(GRID_BATCH, original); GRID.round_ms = round; });
  for (const [count, batch] of [[2, Infinity], [3, 2]]) {
    await t.test(count + ' sellers, ' + (batch === Infinity ? 'one batch' : 'SIGKILL between batches'), async (st) => {
      legacyMarketRules(st);
      Object.assign(GRID_BATCH, { links: batch, ms: Infinity });
      const { h, seller, buyer, addBank, addGenerator, post, take, close, tape, check, reopen, market } =
        await colony(st, { invoiceMs: 6 * interval - 1, budget: { ...BUDGET, turn_ms: 0 } });
      addBank('sink', buyer, 0, [200, 0]);
      const order = post(buyer, { kind: 'energy', into: 'sink', J: 20 * MJ, price_mJ_per_J: 500 });
      addGenerator(seller, 'g-1', [0, 0], 10001);
      const first = take(seller, order, { source: 'surplus', J: MJ });
      // Stagger the second reactor by one millisecond so the first wire
      // gets several round-ups that depend on the other wire's installments.
      await h.at(EPOCH + 1);
      for (let i = 2; i <= count; i++) {
        const producer = h.player('Producer ' + i);
        const pos = [i * 200, 0];
        h.plot(producer, pos);
        addGenerator(producer, 'g-' + i, pos, i === 2 ? 10003 : 10002);
        take(producer, order, { source: 'surplus', J: MJ });
      }
      const due = EPOCH + 6 * interval;
      await h.at(due - interval);
      assert.equal(tape('power').length, 0);
      if (batch !== Infinity) {
        await killAtWrite(st, h, due, { method: 'bookGrid', order: first.link_id, afterCommit: true, batch });
        await reopen(due);
        assert.ok(h.store.econ.market.gridRound(site));
        check();
      }
      await h.at(due);
      const receipts = tape('power'), terms = h.store.econ.market.get(order.id).terms;
      assert.equal(receipts.length, count);
      assert.ok(receipts.every(({ time, legs }) => time === due && legs === 6));
      for (const field of ['given_mJ', 'delivered_mJ']) {
        assert.equal(terms[field], receipts.reduce((sum, receipt) => sum + receipt[field], 0));
      }
      const payment = receipts.reduce((sum, receipt) => sum + receipt.price_mJ, 0);
      assert.equal(terms.paid_mJ, payment);
      assert.equal(payment, Math.floor(terms.given_mJ / 2));
      check();
      close(buyer, order);
      const boundary = solStart(marsTime(due).sol + 1);
      // The audit may put its last page off by 100 ms when a turn has used up its real 3 ms.
      await h.at(boundary + 100);
      const books = makeEconReads({ econ: h.store.econ, stage: h.world, market: market() }).books(site);
      assert.deepEqual([books.last_audit, books.verdict, books.violations], [boundary, 'clean', []]);
    });
  }
});

test('grouped sell receipts and a redemption reconcile on one source bank', async (t) => {
  legacyMarketRules(t);
  const round = GRID.round_ms;
  const { h, seller, buyer, addBank, post, take, market, tape, check } = await colony(t, { invoiceMs: 2 * round });
  const other = h.player('Second buyer'), claimant = h.player('Creditor');
  h.plot(other, [400, 0]);
  h.plot(claimant, [600, 0]);
  addBank('source', seller, 1000 * MJ, [0, 0]);
  addBank('claimant-sink', claimant, 0, [600, 0]);
  const slow = h.design('battery-bank.json', (design) => {
    design.name = 'Single-cell bank';
    design.parts = [{ type: 'battery', size: [1, 1, 1], chem: 'lfp' }];
  });
  for (const [id, owner, pos] of [['sink-a', buyer, [200, 0]], ['sink-b', other, [400, 0]]]) {
    h.add(make(id, owner, slow, { kind: 'placement', pos, time: h.time, battery_Wh: 0 }));
  }
  const { econ } = h.store;
  makeEconWrites({ econ, stage: h.world }).pay(seller, { site, to: claimant.id, J: 300 * MJ });
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 900 * MJ,
    price_mJ_per_J: 777, expires: EPOCH + 3 * round });
  const a = take(buyer, offer, { into: 'sink-a', J: 400 * MJ });
  const b = take(other, offer, { into: 'sink-b', J: 400 * MJ });
  const claim = market().write.redeem(claimant, { site, source: 'source', into: 'claimant-sink', J: 2 * MJ });
  await h.at(EPOCH + round);
  const pending = econ.pendingGrid(site);
  assert.deepEqual(pending.map(({ link_id, time }) => [link_id, time]), [[a.link_id, EPOCH + round], [b.link_id, EPOCH + round]]);
  assert.deepEqual(tape('power').map(({ order_id, par, given_mJ }) => [order_id, par, given_mJ]), [[claim.id, true, 2 * MJ * 1000]]);
  check();
  await h.at(EPOCH + 2 * round);
  const receipts = tape('power').filter(({ order_id }) => order_id === offer.id);
  assert.deepEqual(receipts.map(({ link_id, legs }) => [link_id, legs]), [[b.link_id, 2], [a.link_id, 2]]);
  assert.equal(econ.market.get(offer.id).terms.delivered_mJ, receipts.reduce((sum, { given_mJ }) => sum + given_mJ, 0));
  check();
});

test('old deliveries roll up while their original ledger entries and the audit stay intact', async (t) => {
  legacyMarketRules(t);
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  const { h, seller, buyer, addBank, post, take, tape, check } = await colony(t, { start: boundary - 2 * GRID.round_ms });
  addBank('archive-source', seller, 20 * MJ, [0, 0]);
  addBank('archive-sink', buyer, 20 * MJ, [200, 0]);
  take(buyer, post(seller, { kind: 'energy_sell', source: 'archive-source', J: MJ, price_mJ_per_J: 1000 }), { into: 'archive-sink' });
  await h.at(boundary);
  const [receipt] = tape('power'), econ = h.store.econ;
  assert.equal(receipt.price_J, MJ);
  assert.equal(econ.ledgerHead(site), receipt.seq);
  await h.at(solStart(marsTime(boundary).sol + 11) + 1);
  assert.deepEqual(tape('power'), []);
  assert.equal(econ.ledgerHead(site), receipt.seq);
  assert.deepEqual([...econ.archivedDeliveries.summaries(site)].map(({ given, kept, paid, count }) => [given, kept, paid, count]),
    [[MJ * 1000, 900_000_000, MJ * 1000, 1]]);
  check();
});

test('one continuously flowing link writes at most one receipt per hour plus its final sol tail', async (t) => {
  const start = solStart(marsTime(EPOCH).sol + 1), hour = 3_600_000, watts = 30000;
  const boundary = solStart(marsTime(start).sol + 1);
  const { h, seller, buyer, addBank, addGenerator, post, take, tape, check } = await colony(t, { start, invoiceMs: hour });
  addGenerator(seller, 'steady-reactor', [0, 0], watts);
  addBank('steady-sink', buyer, 500 * MJ, [200, 0]);
  take(buyer, post(seller, { kind: 'energy_sell', source: 'surplus', J: 4000 * MJ,
    price_mJ_per_J: 1000, expires: boundary }), { into: 'steady-sink' });
  await h.at(boundary);
  const receipts = tape('power');
  const rounds = Math.ceil((boundary - start) / GRID.round_ms);
  assert.equal(receipts.length, Math.ceil((boundary - start) / hour));
  assert.equal(receipts.reduce((sum, row) => sum + row.legs, 0), rounds);
  assert.equal(receipts.reduce((sum, row) => sum + row.given_mJ, 0), watts * (boundary - start));
  assert.equal(h.store.econ.ledgerHead(site), receipts.length);
  assert.equal(h.store.econ.pendingGrid(site).length, 0);
  t.diagnostic(rounds + ' flowing rounds, ' + receipts.length + ' receipts and ledger rows');
  check();
});

for (const action of ['plot purchase', 'plotless rental return']) {
  test(action + ' respects an in-progress grid round at its site', async (t) => {
    legacyMarketRules(t);
    const original = { ...GRID_BATCH };
    t.after(() => Object.assign(GRID_BATCH, original));
    const run = async (size) => {
      Object.assign(GRID_BATCH, { links: size, ms: Infinity });
      const { h, seller, buyer, addBank, post, take, market, tape, check } = await colony(t, {
        budget: { ...BUDGET, turn_ms: 0 },
      });
      const actor = h.player('New owner');
      const { econ } = h.store;
      const plotOf = (owner) => econ.market.plots(owner.id, site)[0].id;
      addBank('source', seller, 20 * MJ, [0, 0]);
      addBank('target', buyer, 0, [200, 0]);
      let write;
      if (action === 'plot purchase') {
        const listing = post(seller, { kind: 'sell', plot: plotOf(seller), price_J: 0, expires: EPOCH + 120000 });
        write = () => take(actor, listing);
      } else {
        h.plot(actor, [400, 0]);
        h.add(make('rented-rover', seller, h.design('starter-buggy.json')));
        const rental = take(actor, post(seller, { kind: 'rent', thing: 'rented-rover',
          price_J_per_sol: 0, max_sols: 1, deposit_J: 0 }), { sols: 1 });
        take(buyer, post(actor, { kind: 'sell', plot: plotOf(actor), price_J: 0 }), {});
        assert.deepEqual(econ.plotSites(actor.id), []);
        write = () => market().write.close(actor, { id: rental.id, action: 'return' });
      }
      take(buyer, post(seller, { kind: 'energy_sell', source: 'source', J: 20 * MJ,
        price_mJ_per_J: 900, expires: EPOCH + 120000 }), { into: 'target', J: MJ });
      const owners = { [seller.id]: 'seller', [buyer.id]: 'buyer', [actor.id]: 'actor' };
      const stable = (rows) => JSON.parse(JSON.stringify([...rows]), (_, value) => owners[value] ?? value);
      const books = () => ({
        ledger: stable(econ.ledger()), tape: stable(tape()), meter: stable(econ.meterRows()),
        titles: stable(econ.allTitles()).sort((a, b) => a.owner_id.localeCompare(b.owner_id)),
        holds: stable(econ.market.holds()), pending: stable(econ.pendingGrid(site)),
      });
      h.time = EPOCH + GRID.round_ms;
      if (size === 1) {
        assert.ok(h.world.runTurn());
        const round = econ.market.gridRound(site);
        assert.ok(round);
        const before = books();
        assert.throws(write, { status: 503, message: 'overloaded' });
        assert.deepEqual(econ.market.gridRound(site), round);
        assert.deepEqual(books(), before);
      }
      await h.at();
      assert.equal(econ.market.gridRound(site), undefined);
      write();
      check();
      return books();
    };
    assert.deepEqual(await run(1), await run(Infinity));
  });
}


test('an exhausted turn budget starts at most one ledger page and rechecks the head before publishing', async (t) => {
  const { h, seller, buyer, addBank } = await colony(t);
  addBank('budget-bank', seller, 10 * MJ, [0, 0]);
  const { econ } = h.store;
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  const books = makeBooks(econ, h.world);
  const tick = (time) => h.store.stageTransaction(() => books.fire('books:' + site, time, -Infinity));
  h.store.transaction(() => {
    for (let i = 0; i < 32; i++) econ.pay(h.time, site, i % 2 ? seller.id : buyer.id, i % 2 ? buyer.id : seller.id, MJ);
  });
  tick(boundary);
  assert.equal(econ.journal(site).get().after, 32);
  assert.equal(econ.book(site), undefined, 'defer the closed-sol checks to a fresh turn');
  h.store.transaction(() => {
    for (let i = 0; i < 64; i++) econ.pay(h.time, site, i % 2 ? seller.id : buyer.id, i % 2 ? buyer.id : seller.id, MJ);
  });
  tick(boundary + 100);
  assert.equal(econ.journal(site).get().after, 32, 'a new head must be replayed, even after the previous target was reached');
  tick(boundary + 200);
  assert.equal(econ.journal(site).get().after, 64);
  tick(boundary + 300);
  tick(boundary + 400);
  const result = JSON.parse(econ.book(site).result);
  assert.deepEqual([result.checked_through_seq, result.scanned, result.verdict], [96, 96, 'clean']);
});

test('socket changes, link takes and redemption wait for a scheduled grid round', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, market, tape, check } = await colony(t);
  const other = h.player('Other');
  h.plot(other, [400, 0]);
  addBank('source', seller, 100 * MJ, [0, 0]);
  addBank('full', buyer, h.design('battery-bank.json').stats.perf.battery_Wh * 3600, [200, 0]);
  addBank('room', other, 0, [400, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 50 * MJ, price_mJ_per_J: 900,
    expires: EPOCH + 5 * GRID.round_ms });
  const blocked = take(buyer, offer, { into: 'full', J: MJ });
  const due = EPOCH + GRID.round_ms, { econ } = h.store;
  makeEconWrites({ econ, stage: h.world }).pay(seller, { to: other.id, site, J: MJ });
  for (let second = 1; second <= 3; second++) {
    await h.at(EPOCH + second * 1000);
    const result = market().write.socket(seller, { bank: 'source', price: second });
    assert.equal(result.price, second);
    assert.ok(econ.market.get(blocked.link_id));
    assert.equal(econ.market.gridDue(site), due);
    assert.equal(econ.market.gridRound(site), undefined);
  }
  take(other, offer, { into: 'room', J: MJ });
  market().write.redeem(other, { site, source: 'source', into: 'room', J: MJ });
  assert.equal(econ.market.gridDue(site), due);
  assert.equal(tape('power').length, 0);
  await h.at(due);
  assert.ok(tape('power').length > 0);
  assert.equal(econ.market.get(blocked.link_id).terms.link.idle_rounds, 1);
  await h.at(due + 2 * GRID.round_ms);
  assert.equal(econ.market.get(blocked.link_id), undefined);
  check();
});

test('cancelling a link before it moves power writes no ledger row or receipt', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, close, balance, tape, check } = await colony(t);
  addBank('source', seller, 200 * MJ, [0, 0]);
  addBank('target', buyer, 50 * MJ, [200, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 100 * MJ,
    price_mJ_per_J: 1000, expires: EPOCH + 2 * GRID.round_ms });
  const { econ } = h.store;
  for (const [actor, byOffer] of [[buyer, false], [buyer, true], [seller, true]]) {
    const link = take(buyer, offer, { into: 'target', J: 10 * MJ });
    assert.ok(balance(buyer).held_mJ > 0);
    await h.at(h.time + 1000);
    assert.equal(econ.market.get(link.link_id).terms.link.sent_mJ, 0);
    close(actor, byOffer ? offer : { id: link.link_id });
    assert.equal(econ.market.get(link.link_id), undefined);
    assert.equal(balance(buyer).held_mJ, 0);
    assert.equal(econ.ledgerHead(site), 0);
    assert.deepEqual(tape('power'), []);
    assert.equal(balance(seller).bank_J, 200 * MJ);
    assert.equal(balance(buyer).bank_J, 50 * MJ);
  }
  check();
});

test('cancelling one link preserves the other’s schedule and their shared source port budget', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, bank, addBank, post, take, market, tape, check, reopen } = await colony(t);
  const third = h.player('Third');
  h.plot(third, [400, 0]);
  addBank('source', seller, 1000 * MJ, [0, 0]);
  addBank('first', buyer, 0, [200, 0]);
  addBank('second', third, 0, [400, 0]);
  const offer = post(seller, { kind: 'energy_sell', source: 'source', J: 2000 * MJ,
    price_mJ_per_J: 900, expires: EPOCH + 3 * GRID.round_ms });
  const a = take(buyer, offer, { into: 'first', J: 1000 * MJ });
  const b = take(third, offer, { into: 'second', J: 1000 * MJ });
  await h.at(EPOCH + GRID.round_ms);
  const due = EPOCH + 2 * GRID.round_ms;
  await h.at(due - GRID.round_ms / 2);
  market().write.close(buyer, { id: a.link_id, action: 'cancel' });
  assert.deepEqual(tape('power').map(({ link_id }) => link_id), [a.link_id, a.link_id]);
  assert.equal(h.store.econ.market.gridDue(site), due);
  h.close();
  await reopen(due - GRID.round_ms / 2);
  await h.at(due);
  const receipts = tape('power');
  assert.deepEqual(receipts.map(({ link_id }) => link_id), [b.link_id, a.link_id, a.link_id]);
  assert.equal(receipts.slice(0, 2).reduce((sum, row) => sum + row.given_mJ, 0), bank.stats.perf.battery_max_W * GRID.round_ms);
  check();
});

test('a rental deposit is refunded below 1 MJ of renter energy and kept at 1 MJ', async (t) => {
  legacyMarketRules(t);
  const { h, seller, buyer, addBank, post, take, market, check } = await colony(t);
  addBank('leased', seller, 10 * MJ, [0, 0]);
  addBank('funds', buyer, 2 * MJ, [200, 0]);
  for (const [given_mJ, expected] of [[1111111110, 0], [1111111112, MJ]]) {
    const source = 'supply-' + given_mJ;
    addBank(source, seller, given_mJ / 1000, [30, 0]);
    const rental = take(buyer, post(seller, { kind: 'rent', thing: 'leased',
      price_J_per_sol: 0, max_sols: 1, deposit_J: MJ }), { sols: 1 });
    take(buyer, post(seller, { kind: 'energy_sell', source, J: 2 * MJ, price_mJ_per_J: 0 }), { into: 'leased' });
    await h.at(h.time + GRID.round_ms);
    assert.equal(market().write.close(buyer, { id: rental.id, action: 'return' }).deposit_J, expected);
  }
  check();
});

test('a recipient cannot spend a frozen bank draw before healthy recovery', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { h, seller, buyer, addBank, reopen, balance, mark, check } = await colony(t);
  const third = h.player('Spend recipient');
  h.plot(third, [400, 0]);
  addBank('held-source', seller, 10 * MJ, [0, 0]);
  addBank('buyer-funds', buyer, 2 * MJ, [200, 0]);
  h.add(make('held-rover', seller, h.design('starter-buggy.json'), {
    pos: [7, 0], battery_Wh: 20, program: [{ kind: 'charge', source: 'held-source', to_fraction: 0.1 }],
  }));
  const since = mark();
  await h.until(() => h.world.get('held-rover').state.activity === 'charge', 30000, 100);
  const due = h.world.get('held-rover').thing.current.t1, meter = h.store.econ.meter;
  t.mock.method(h.store.econ, 'meter', (rows, charges) => {
    if (charges?.some(({ thing_id }) => thing_id === 'held-rover')) throw new Error('refused charge');
    return meter(rows, charges);
  });
  for (let i = 0; i < 3; i++) await assert.rejects(h.at(due), { code: 'WORLD_METER_WRITE' });
  await h.at(due + 1);
  assert.equal(h.status('held-source'), 'stopped/books_error');
  const gifts = makeEconWrites({ econ: h.store.econ, stage: h.world });
  gifts.accept(buyer, { id: gifts.give(seller, { thing: 'held-source', to: buyer.id }).id });
  const frozen = balance(buyer);
  assert.throws(() => gifts.pay(buyer, { site, to: third.id, J: frozen.balance_J }), { message: 'insufficient_balance' });
  assert.ok(frozen.held_mJ > 0);
  gifts.pay(buyer, { site, to: third.id, J: frozen.available_J });
  h.close();
  await reopen(due + 2);
  await h.at();
  assert.equal(h.world.get('held-source').thing.owner.id, buyer.id);
  assert.deepEqual(h.world.booksErrors(site), []);
  assert.equal(balance(buyer).held_mJ, 0);
  assert.equal(balance(buyer).balance_mJ, frozen.available_mJ - frozen.available_J * 1000);
  assert.equal([...h.store.econ.allCharges()].length, 1);
  check(since);
});

test('a kill before a sol audit commits leaves that sol pending and its meter checked on restart', async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1);
  const { h, seller, addBank, market, reopen } = await colony(t, { start: boundary - 1 });
  addBank('audit-source', seller, 10 * MJ, [0, 0]);
  const books = () => makeEconReads({ econ: h.store.econ, stage: h.world, market: market() }).books(site);
  await h.at(boundary);
  assert.equal(books().verdict, 'clean');
  const sol = marsTime(boundary).sol;
  const next = solStart(sol + 1);
  h.store.transaction(() => h.store.econ.meter([
    { site, owner_id: seller.id, thing_id: 'audit-source', sol, kind: 'generated', mJ: 1000, ms: 1 },
  ]));
  await h.at(next - 1);
  await killAtWrite(t, h, next, { method: 'saveBook', order: site });
  await reopen(next + 1);
  assert.equal(books().last_audit, boundary);
  assert.equal(books().verdict, 'pending');
  await h.at();
  const verdict = books();
  assert.equal(verdict.last_audit, next);
  assert.equal(verdict.verdict, 'violations');
  assert.ok(verdict.violations.some((row) => row.check === 'generation' && row.sol === sol));
});
