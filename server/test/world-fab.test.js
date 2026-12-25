import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { computeDesign, computePart, DESIGN_STATS_VERSION } from '../../shared/design.js';
import { FABRICATOR } from '../../shared/materials.js';
import { marsTime, solStart, sunAtSite } from '../../shared/marstime.js';
import { cargoHullOffsets, packCargo } from '../../shared/packer.js';
import { machineModel } from '../../shared/sim/model.js';
import { millijoules } from '../../shared/sim/state.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { seedSeason0 } from '../season0.js';
import * as power from '../world-power.js';
import { digest, EPOCH, flat, harness, make, readMeter, sameDigest, stockThing } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const withRounds = { skip: !power.buildRounds && 'world-power build round hook pending' };
const catalog = new URL('../../content/season0/', import.meta.url);
const raw = (name) => JSON.parse(readFileSync(new URL(name + '.json', catalog)));
const build = (blueprint) => ({ kind: 'build', design_id: blueprint.id });
const products = (h) => h.world.near('jezero', [0, 0], 64).things.filter(({ thing }) => thing.id.startsWith('built-'));
const rows = (h, kind) => readMeter(h.dir).filter((row) => row.kind === kind);
const sum = (values) => values.reduce((total, value) => total + value.mJ, 0);
const totalStock_mJ = (thing) => Object.values(thing.stock_mJ ?? {}).reduce((a, b) => a + b, 0);

function product(h, owner, { size = 0.1, published = true, wide = false } = {}) {
  const part = { type: 'box', material: 'concrete', size: [size, size, size] };
  const design = makeDesign({ name: wide ? 'Wide product' : 'Product', kind: 'structure',
    parts: wide ? [{ ...part, pos: [-70, 0, 0] }, { ...part, pos: [70, 0, 0] }] : [part] });
  h.store.transaction(() => h.store.putDesign(owner.id, design, published));
  return design;
}

function workshop(h, { stock_Wh = 2000, load = 1, bank, change, size = 0.1, published = true } = {}) {
  const owner = h.player('Ann');
  const plot = h.plot(owner, [0, 0]);
  const fab = h.design('fabricator.json', change), source = bank ?? h.design('battery-bank.json');
  const blueprint = product(h, owner, { size, published });
  const maker = make('fab', owner, fab, { kind: 'placement', time: h.time, battery_Wh: 0 });
  if (load > 0) stockThing(maker, blueprint, { multiplier: load * 2, mJ: 500000 });
  h.add(maker, make('bank', owner, source, { kind: 'placement', pos: [30, 0], time: h.time, battery_Wh: stock_Wh }));
  return { owner, plot, maker, fab, source, blueprint };
}

function reactor(h, owner, id, power_w, pos) {
  const design = makeDesign({ name: id, kind: 'structure', parts: [{ type: 'reactor', power_w }] });
  h.store.transaction(() => h.store.putDesign(owner.id, design, true));
  h.add(make(id, owner, design, { kind: 'placement', pos, time: h.time }));
}

test('the stock fabricator validates, seeds and packs, with volume-based mass, cost and power', async (t) => {
  const h = await harness(t);
  const design = raw('fabricator'), stats = computeDesign(design);
  assert.ok(stats.ok);
  const part = design.parts.find(({ type }) => type === 'fabricator');
  const measured = computePart(part);
  assert.deepEqual(measured, { volume_m3: 6, mass_kg: 6 * FABRICATOR.density,
    energy_J: 6 * FABRICATOR.density * FABRICATOR.energy * 1e6, power_W: 6 * FABRICATOR.w_per_m3 });
  const spec = machineModel(stats, design);
  assert.equal(spec.fabricator_W, 150000);
  assert.ok(spec.hopper_kg >= computeDesign(raw('battery-bank')).mass_kg);
  assert.ok(spec.computer && spec.linked);
  assert.equal(computeDesign({ ...design, parts: [{ ...part, size: [2, 0, 2] }] }).ok, false);
  assert.equal(computeDesign({ ...design, parts: [{ ...part, power_w: 1 }] }).ok, false);
  assert.equal(computeDesign(raw('battery-bank')).perf.fabricator_W, undefined);
  seedSeason0(h.store, fileURLToPath(catalog));
  const { id } = h.store.seededDesign('fabricator.json');
  assert.equal(h.store.stage.designStats(id, DESIGN_STATS_VERSION).perf.fabricator_W, spec.fabricator_W);
  assert.ok(h.store.loadable(id, h.player('Jo').id));
  const { placements, unplaced } = packCargo([{ design_id: id, qty: 1, size: stats.bbox.size,
    mass_kg: stats.mass_kg, ...cargoHullOffsets(design, stats) }]);
  assert.equal(placements.length, 1);
  assert.deepEqual(unplaced, []);
});

test('build checks station equipment, blueprint visibility, feedstocks and nested program syntax', async (t) => {
  const h = await harness(t);
  const { owner, blueprint } = workshop(h, { load: 0 });
  const bob = h.player('Bob'), privateDesign = product(h, bob, { size: 0.09, published: false });
  const buggy = h.shipped('starter-buggy.json');
  h.add(make('buggy', owner, buggy, { pos: [20, 20] }));
  assert.throws(() => h.world.command(owner, 'buggy', build(blueprint)), /not_fabricator/);
  assert.throws(() => h.world.command(owner, 'fab', build(privateDesign)), /design_not_found/);
  assert.throws(() => h.world.command(owner, 'fab', build({ id: '000000000000' })), /design_not_found/);
  assert.throws(() => h.world.command(owner, 'fab', build(buggy)), /earth_only_component/);
  assert.throws(() => h.world.command(owner, 'fab', build(blueprint)), /missing_feedstock/);
  assert.throws(() => h.world.command(owner, 'fab', { ...build(blueprint), power_W: 1 }), /bad_input/);
  const step = { ...build(blueprint), on: { missing_feedstock: [{ kind: 'wait', seconds: 60 }] } };
  h.world.program(owner, 'fab', [{ kind: 'repeat', times: 1, steps: [step] }]);
  await h.at();
  assert.equal(h.world.get('fab').state.activity, 'wait');
  assert.ok(h.world.list(owner).machines.some(({ thing }) => thing.id === 'fab'));
});

test('a rented fabricator takes feedstocks and builds an ISRU vehicle on the lessor’s plot', async (t) => {
  legacyMarketRules(t);
  let runtime;
  const h = await harness(t, {
    lessor: (id) => runtime?.lessor(id),
    socket: (...args) => runtime?.socket(...args),
    delivery: (...args) => runtime?.delivery(...args),
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime.meter(...args),
    timers: { next: (skip) => runtime?.timers.next(skip), fire: (...args) => runtime.timers.fire(...args) },
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  function attach() {
    runtime = makeMarketRuntime(h.store.econ);
    runtime.attach(h.world);
    return makeMarket({ econ: h.store.econ, stage: h.world }).write;
  }
  let market = attach();
  const lessor = h.player('Lessor'), renter = h.player('Renter'), seller = h.player('Seller');
  const site = 'jezero', yard = h.plot(lessor, [0, 0]);
  h.plot(renter, [-200, 0]);
  h.plot(seller, [200, 0]);
  const factory = h.design('fabricator.json'), storage = h.design('battery-bank.json'), digger = h.design('starter-digger.json');
  const blueprint = makeDesign({
    name: 'ISRU Trailer Chassis', kind: 'vehicle',
    parts: [
      { type: 'box', material: 'steel', size: [0.6, 0.12, 0.4], pos: [0, 0.25, 0], shell: 0.004 },
      { type: 'wheel', material: 'aluminum', radius: 0.15, width: 0.08, motor_w: 120, pos: [-0.25, 0.15, -0.25] },
      { type: 'wheel', material: 'aluminum', radius: 0.15, width: 0.08, motor_w: 120, pos: [0.25, 0.15, -0.25] },
      { type: 'wheel', material: 'aluminum', radius: 0.15, width: 0.08, motor_w: 120, pos: [-0.25, 0.15, 0.25] },
      { type: 'wheel', material: 'aluminum', radius: 0.15, width: 0.08, motor_w: 120, pos: [0.25, 0.15, 0.25] },
    ],
  });
  h.store.transaction(() => h.store.putDesign(renter.id, blueprint, true));
  const paidTruck = make('paid-load', seller, digger, { pos: [80, 0] });
  paidTruck.state.soil = [0, 0.125];
  const ownTruck = stockThing(make('own-load', renter, digger, { pos: [-80, 0] }), blueprint, { multiplier: 1 });
  h.add(make('fab', lessor, factory, { kind: 'placement' }),
    make('bank', renter, storage, { kind: 'placement', pos: [-200, 0], battery_Wh: 1000000 }),
    ownTruck, paidTruck);
  const listing = market.post(lessor, { kind: 'rent', thing: 'fab', max_sols: 1, price_J_per_sol: 0, deposit_J: 0 });
  const rental = market.take(renter, { id: listing.id, sols: 1 });
  assert.equal(runtime.lessor('fab'), lessor.id);
  assert.equal(h.world.get('fab').thing.owner.id, renter.id);
  const shed = product(h, renter, { name: 'Rented shed' });
  assert.throws(() => h.world.command(renter, 'fab', build(shed)), /placement_on_rented_plot/);
  assert.throws(() => h.world.command(lessor, 'fab', build(blueprint)), /not_owner/);
  h.world.program(renter, 'fab', [build(shed)]);
  await h.at();
  assert.equal(h.status('fab'), 'stopped/placement_on_rented_plot');
  assert.equal(h.world.get('fab').thing.build, undefined);

  const delivery = market.post(renter, { kind: 'delivery', bin: 'fab', soil: 'any', m3: 0.125,
    price_J_per_m3: 80000, expires: h.time + 600000 });
  market.take(seller, { id: delivery.id, thing: 'paid-load' });
  await h.until(() => h.world.get('fab').state.load_m3 === 0.125, 300000, 1000);
  assert.equal(h.world.get('fab').state.load_m3, 0.125);
  assert.ok([...h.store.econ.ledger()].some((entry) => entry.kind === 'delivery' && entry.J === 10000));
  h.world.command(seller, 'paid-load', { kind: 'go_to', pos: [80, 0] });
  h.world.command(renter, 'own-load', { kind: 'transfer', to: 'fab', seconds: 300 });
  await h.until(() => h.world.get('own-load').state.load_m3 === 0, 300000, 1000);
  assert.equal(h.world.get('own-load').state.load_m3, 0);
  assert.ok(h.world.get('fab').state.stock?.iron_steel > 0);
  h.world.command(renter, 'own-load', { kind: 'go_to', pos: [-80, 0] });

  h.world.command(renter, 'fab', build(blueprint));
  await h.until(() => h.world.get('fab').state.activity === 'build', 120000, 1000);
  assert.equal(h.world.get('fab').thing.current?.power.source, 'bank');
  h.close();
  runtime = null;
  await h.open();
  market = attach();
  await h.until(() => products(h).length === 1, 18000000, 30000);
  const [made] = products(h);
  assert.ok(made);
  assert.equal(made.thing.owner.id, renter.id);
  assert.equal(made.thing.kind, 'machine');
  assert.equal(made.thing.design_id, blueprint.id);
  assert.equal(made.state.battery_Wh, 0);
  const [x, z] = made.state.pos, [x0, z0, x1, z1] = yard.rect;
  assert.ok(x > x0 && x < x1 && z > z0 && z < z1);
  const energy = [...h.store.econ.meterRows()].filter((row) => row.kind === 'build' && row.owner_id === renter.id);
  assert.equal(sum(energy), Math.round(blueprint.stats.cost_J * 1000));

  await h.at(rental.returns_at);
  assert.equal(h.world.get('fab').thing.owner.id, lessor.id);
  assert.equal(h.world.get(made.thing.id).thing.owner.id, renter.id);
  assert.deepEqual([...auditEconomy({ econ: h.store.econ, world: h.world })], []);
});

test('a build crosses a sol boundary, charges its full draw, and leaves an empty product on the plot', withRounds, async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1), h = await harness(t, { start: boundary - 20000, withMeter: true });
  const { owner, plot, fab, blueprint } = workshop(h);
  const beforeStock_mJ = totalStock_mJ(h.world.get('fab').thing);
  h.world.command(owner, 'fab', build(blueprint));
  await h.until(() => products(h).length > 0, 180000, 1000);
  const [output] = products(h), cost = Math.round(blueprint.stats.cost_J * 1000);
  const remainingStock_mJ = totalStock_mJ(h.world.get('fab').thing);
  const feedstockCost = beforeStock_mJ - remainingStock_mJ;
  assert.ok(feedstockCost > 0 && feedstockCost <= beforeStock_mJ);
  assert.equal(output.thing.design_id, blueprint.id);
  assert.equal(output.thing.owner.id, owner.id);
  assert.equal(output.thing.embodied_mJ, cost + feedstockCost);
  assert.equal(output.thing.deployed, true);
  assert.equal(output.state.battery_Wh, 0);
  const [x, z] = output.state.pos;
  assert.ok(x > plot.rect[0] && x < plot.rect[2] && z > plot.rect[1] && z < plot.rect[3]);
  const radius = (design) => machineModel(design.stats, JSON.parse(design.json)).structure_radius_m;
  assert.ok(Math.hypot(x, z) >= radius(fab) + radius(blueprint));
  assert.equal(sum(rows(h, 'build')), cost);
  assert.equal(new Set(rows(h, 'build').map(({ sol }) => sol)).size, 2);
  assert.equal(sum(rows(h, 'discharged')), cost);
  assert.equal(millijoules(h.world.get('bank').state.battery_Wh), millijoules(2000) - cost);
  assert.deepEqual(rows(h, 'charge_loss'), []);
});

test('corrected placement seeds keep a build, hopper stock and a bank checkpoint across boot', async (t) => {
  const seeds = new Map(), feeds = new Map([['jezero', new Map([['feed', 540000]])]]);
  const h = await harness(t, { withMeter: true, seeds, feeds });
  const owner = h.founder, player = h.player('Player');
  h.plot(owner, [0, 0]);
  const bin = h.design('feed-bin.json'), fab = h.design('fabricator.json'), bank = h.design('battery-bank.json');
  const buggy = h.design('starter-buggy.json'), blueprint = product(h, owner);
  const place = (id, design, pos, battery_Wh = 0) => make(id, owner, design, { kind: 'placement', pos, battery_Wh });
  const feed = place('feed', bin, [40, 30]), hopper = place('hopper', bin, [0, 30]), maker = place('maker', fab, [0, 0]);
  for (const thing of [feed, hopper, maker]) Object.assign(thing, { soil_mJ: 500000, state: { ...thing.state, soil: [0, 1] } });
  stockThing(maker, blueprint, { multiplier: 2, mJ: 500000 });
  Object.assign(feed, { fed: 0.125, fed_mJ: 123, fedTime: EPOCH });
  const asset = make('players-bin', player, bin, { kind: 'placement', pos: [60, 40] });
  h.add(feed, hopper, maker, place('bank', bank, [30, 0], 2000), asset,
    make('visitor', owner, buggy, { pos: [36, 0], battery_Wh: 0 }));
  h.world.admin.command('maker', build(blueprint));
  h.world.admin.command('visitor', { kind: 'charge', source: 'bank', to_fraction: 0.9 });
  await h.until(() => h.world.get('maker').state.activity === 'build' && !!h.world.get('visitor').thing.current?.power, 40000, 100);
  assert.equal(h.world.get('maker').state.activity, 'build');
  assert.ok(h.world.get('visitor').thing.current?.power);
  const cut = h.time + 100;
  h.time = cut;
  const before = Object.fromEntries([feed, hopper, maker, asset, { id: 'bank' }, { id: 'visitor' }]
    .map(({ id }) => [id, h.world.get(id)]));
  const fresh = new Map([['feed', h.design('feed-bin.json', (design) => { design.name = 'Corrected bin'; })],
    ['hopper', h.design('feed-bin.json', (design) => { design.name = 'Corrected hopper'; })],
    ['maker', h.design('fabricator.json', (design) => { design.name = 'Corrected fabricator'; })],
    ['bank', h.design('battery-bank.json', (design) => { design.name = 'Corrected bank'; })]]);
  seeds.set('jezero', [...fresh].map(([id, design]) => ({ id, site: 'jezero', owner, kind: 'placement',
    name: 'Corrected ' + id, pos: before[id].state.pos, design_id: design.id })));
  h.close();
  await h.open(cut);
  await h.at();
  for (const [id, design] of fresh) assert.equal(h.world.get(id).thing.design_id, design.id);
  for (const id of ['feed', 'hopper', 'maker']) {
    const after = h.world.get(id);
    assert.equal(after.state.load_m3, before[id].state.load_m3);
    assert.equal(after.thing.soil_mJ, before[id].thing.soil_mJ);
  }
  assert.equal(h.world.get('feed').state.fed_m3, before.feed.state.fed_m3);
  const stored = (id) => JSON.parse(h.connection.prepare('SELECT json FROM things WHERE id = ?').get(id).json);
  assert.equal(stored('feed').fedTime, cut);
  assert.ok(stored('feed').fed_mJ > 123);
  assert.equal(stored('bank').powerTime, cut);
  assert.equal(h.world.get('bank').state.battery_Wh, before.bank.state.battery_Wh);
  assert.equal(h.world.get('visitor').state.battery_Wh, before.visitor.state.battery_Wh);
  assert.ok(rows(h, 'charge_in').some((row) => row.thing_id === 'visitor'));
  assert.equal(h.world.get(asset.id).thing.design_id, bin.id);
  await h.until(() => products(h).length > 0, 180000, 1000);
  assert.equal(products(h).length, 1);
  assert.equal(sum(rows(h, 'build')), Math.round(blueprint.stats.cost_J * 1000));
});

test('an owned generator supplies a build directly when there are no owned banks', withRounds, async (t) => {
  const h = await harness(t, { withMeter: true });
  const { owner, blueprint } = workshop(h, { stock_Wh: 0 });
  h.world.setOwner('bank', h.player('Bob'), h.time);
  reactor(h, owner, 'reactor', 1000, [300, 0]);
  h.world.command(owner, 'fab', build(blueprint));
  await h.at(EPOCH + 7200000);
  assert.equal(products(h).length, 1);
  assert.equal(sum(rows(h, 'build')), Math.round(blueprint.stats.cost_J * 1000));
  assert.equal(sum(rows(h, 'direct')), sum(rows(h, 'build')));
  assert.deepEqual(rows(h, 'discharged'), []);
});

test('direct fabrication uses the full bank’s offer first and leaves the accepting bank its share', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, onMeter: (...args) => h.store.econ.meter(...args) });
  const bank = h.design('battery-bank.json');
  const cap = bank.stats.perf.battery_Wh;
  const { owner, blueprint } = workshop(h, { bank, stock_Wh: cap, change: (design) => {
    design.parts.find(({ type }) => type === 'fabricator').size = [1, 1, 1.2];
  } });
  h.add(make('filling', owner, bank, { kind: 'placement', pos: [45, 0], battery_Wh: 0 }));
  reactor(h, owner, 'a-reactor', 20000, [300, 0]);
  reactor(h, owner, 'b-reactor', 40000, [400, 0]);
  const opts = { econ: h.store.econ, world: h.world }, mark = markEconomy(opts);
  h.world.command(owner, 'fab', build(blueprint));
  await h.until(() => h.world.get('fab').state.activity === 'build', 120000, 100);
  const leg = h.world.get('fab').thing.current;
  assert.equal(leg.power.storage_Wh, 0);
  assert.deepEqual(leg.power.direct.generators.map(([id]) => id), ['a-reactor', 'b-reactor']);
  assert.deepEqual(leg.power.direct.banks.map(([id]) => id), ['bank']);
  await h.at(leg.t0 + Math.floor((leg.t1 - leg.t0) / 2));
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
  await h.at(leg.t1 + 1);
  assert.equal(millijoules(h.world.get('filling').state.battery_Wh), 27000 * (h.time - EPOCH));
  assert.equal(h.world.get('bank').state.battery_Wh, cap);
  assert.equal(sum(rows(h, 'direct')), sum(rows(h, 'build')));
  assert.ok(sum(rows(h, 'build')) > 0);
  assert.deepEqual(rows(h, 'discharged'), []);
  assert.deepEqual([...h.store.econ.allTitles()], []);
  assert.deepEqual([...h.store.econ.ledger()], []);
});

test('a mixed build leg settles its direct and bank draw when a contributing generator changes owner', async (t) => {
  let h;
  h = await harness(t, { withMeter: true, onMeter: (...args) => h.store.econ.meter(...args) });
  const { owner, blueprint } = workshop(h);
  const bob = h.player('Bob');
  reactor(h, owner, 'a-reactor', 1000, [300, 0]);
  reactor(h, owner, 'b-reactor', 2000, [400, 0]);
  const opts = { econ: h.store.econ, world: h.world }, mark = markEconomy(opts);
  h.world.command(owner, 'fab', build(blueprint));
  await h.until(() => h.world.get('fab').state.activity === 'build', 120000, 100);
  const leg = h.world.get('fab').thing.current;
  assert.ok(leg.power.storage_Wh > 0);
  assert.equal(millijoules(leg.power.generation_Wh), 3000 * (leg.t1 - leg.t0));
  await h.at(leg.t0 + Math.floor((leg.t1 - leg.t0) / 2));
  const used = h.world.get('fab').thing.build.used_mJ;
  h.world.setOwner('b-reactor', bob, h.time);
  assert.equal(h.world.get('fab').thing.build.used_mJ, used);
  assert.equal(sum(rows(h, 'build')), used);
  assert.equal(sum(rows(h, 'direct')) + sum(rows(h, 'discharged')), used);
  assert.ok(rows(h, 'direct').every((row) => row.owner_id === owner.id));
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
  await h.until(() => products(h).length > 0, 180000, 1000);
  assert.equal(products(h).length, 1);
  assert.equal(sum(rows(h, 'build')), sum(rows(h, 'direct')) + sum(rows(h, 'discharged')));
  assert.deepEqual([...auditEconomy({ ...opts, since: mark, time: h.time })], []);
});

test('builders share live generation while a charger draws from the bank in the same round', async (t) => {
  const h = await harness(t, { withMeter: true });
  const { owner, fab, blueprint } = workshop(h, { stock_Wh: 2000, change: (design) => {
    design.parts.find(({ type }) => type === 'fabricator').size = [1, 1, 1];
  } });
  const maker = stockThing(make('other-fab', owner, fab, { kind: 'placement', pos: [-20, 0] }), blueprint, { multiplier: 2 });
  const rover = h.shipped('starter-buggy.json');
  h.add(maker, make('rover', owner, rover, { pos: [24, 0], battery_Wh: rover.stats.perf.battery_Wh / 2 }));
  reactor(h, owner, 'a-reactor', 25000, [300, 0]);
  reactor(h, owner, 'b-reactor', 25000, [400, 0]);
  h.world.command(owner, 'fab', build(blueprint));
  h.world.command(owner, 'other-fab', build(blueprint));
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank' });
  await h.until(() => h.world.get('fab').state.activity === 'build' &&
    h.world.get('other-fab').state.activity === 'build' && h.world.get('rover').state.activity === 'charge', 120000, 100);
  for (const id of ['fab', 'other-fab']) {
    const leg = h.world.get(id).thing.current;
    assert.equal(leg?.kind, 'build');
    assert.equal(leg.power.storage_Wh, 0);
    assert.equal(millijoules(leg.power.generation_Wh), 25000 * (leg.t1 - leg.t0));
  }
  const charging = h.world.get('rover').thing.current;
  assert.equal(charging?.kind, 'charge');
  const roverModel = machineModel(rover.stats, JSON.parse(rover.json));
  assert.equal(millijoules(charging.power.storage_Wh), Math.floor(roverModel.charge_W * (charging.t1 - charging.t0)));
});

test('a fabricator with its own bank keeps both clocks and spends that bank’s energy', withRounds, async (t) => {
  const boundary = solStart(marsTime(EPOCH).sol + 1), h = await harness(t, { start: boundary - 20000, withMeter: true });
  const owner = h.player('Ann'), blueprint = product(h, owner);
  h.plot(owner, [0, 0]);
  const spec = h.design('fabricator.json', (design) => {
    design.parts.push({ type: 'battery', size: [0.5, 0.5, 0.5], chem: 'lfp', pos: [0, 0.5, 0] });
  });
  const fab = stockThing(make('fab', owner, spec, { kind: 'placement', time: h.time, battery_Wh: 2000 }), blueprint, { multiplier: 2 });
  h.add(fab);
  h.world.command(owner, 'fab', build(blueprint));
  await h.at(boundary + 100000);
  const cost = Math.round(blueprint.stats.cost_J * 1000);
  assert.equal(products(h).length, 1);
  assert.equal(sum(rows(h, 'build')), cost);
  assert.equal(sum(rows(h, 'discharged')), cost);
  assert.equal(millijoules(h.world.get('fab').state.battery_Wh), millijoules(2000) - cost);
});

test('an empty bank waits for sunlight, and an owner change settles and cancels an unfinished build', withRounds, async (t) => {
  let dark = EPOCH;
  while (sunAtSite(flat.lat, flat.lon, dark).dir[1] > -0.5) dark += 1800000;
  const h = await harness(t, { start: dark, withMeter: true });
  const { owner, blueprint } = workshop(h, { stock_Wh: 0, size: 0.15, published: false });
  const solar = makeDesign({ name: 'Test solar', kind: 'structure', parts: [{ type: 'solar_panel', size: [4, 4] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, solar, true));
  h.add(make('solar', owner, solar, { kind: 'placement', pos: [20, -20], time: h.time }));
  h.world.command(owner, 'fab', build(blueprint));
  await h.at(dark + 180000);
  assert.equal(h.world.get('fab').thing.build.used_mJ, 0);
  await h.until(() => h.world.get('fab').thing.build?.used_mJ > 0, 90000000, 1500);
  const reading = h.world.get('fab');
  assert.ok(reading.thing.build.used_mJ > 0 && reading.thing.build.used_mJ < reading.thing.build.total_mJ);
  const bob = h.player('Bob');
  h.world.setOwner('fab', bob, h.time);
  assert.equal(h.world.get('fab').thing.build, undefined);
  assert.deepEqual(h.world.get('fab').thing.stock_mJ, reading.thing.stock_mJ);
  assert.equal(sum(rows(h, 'build')), reading.thing.build.used_mJ);
  assert.ok(rows(h, 'build').every((row) => row.owner_id === owner.id));
  await h.at(h.time + 300000);
  assert.deepEqual(products(h), []);
});

test('a build with no clear position for its product waits before spending anything and can be cancelled', withRounds, async (t) => {
  const h = await harness(t, { withMeter: true });
  const { owner, maker } = workshop(h, { stock_Wh: 5000 });
  const initialLoad = h.world.get('fab').state.load_m3;
  // A product that can never fit the plot is refused when the order arrives (C6). This one
  // fits the plot only near its middle, where the fabricator itself stands.
  const box = { type: 'box', material: 'concrete', size: [0.1, 0.1, 0.1] };
  const blueprint = makeDesign({ name: 'Nearly plot wide', kind: 'structure', parts: [{ ...box, pos: [-54, 0, 0] }, { ...box, pos: [54, 0, 0] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, blueprint, true));
  h.world.program(owner, 'fab', [build(blueprint)]);
  await h.until(() => h.world.get('fab').thing.reason === 'no_room', 180000, 500);
  const stopped = h.world.get('fab');
  assert.equal(stopped.thing.reason, 'no_room');
  assert.equal(stopped.thing.build, undefined);
  assert.deepEqual(stopped.thing.stock_mJ, maker.stock_mJ);
  assert.equal(stopped.state.load_m3, initialLoad);
  assert.deepEqual(rows(h, 'build'), []);
  assert.deepEqual(products(h), []);
  h.world.stop(owner, 'fab');
  assert.equal(h.world.get('fab').thing.build, undefined);
  assert.deepEqual(h.world.get('fab').thing.stock_mJ, stopped.thing.stock_mJ);
});

test('open build grants and charging share a bank without crossing its floor, and the real audit balances', withRounds, async (t) => {
  let h;
  const owed = 3600000;
  h = await harness(t, { owed: () => owed, meter: (...args) => h.store.econ.meter(...args) });
  const { owner, blueprint } = workshop(h, { stock_Wh: 1100 });
  const rover = h.shipped('starter-buggy.json');
  h.add(make('rover', owner, rover, { pos: [24, 0], battery_Wh: rover.stats.perf.battery_Wh / 2 }));
  const opts = { econ: h.store.econ, world: h.world };
  const mark = markEconomy(opts);
  h.world.command(owner, 'fab', build(blueprint));
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank' });
  await h.until(() => h.world.get('fab').state.activity === 'build' && h.world.get('rover').state.activity === 'charge', 120000, 100);
  assert.equal(h.world.get('fab').state.activity, 'build');
  assert.equal(h.world.get('rover').state.activity, 'charge');
  await h.at(h.time + 300);
  assert.ok(h.world.powerLegs('jezero', h.time, owner.id).some(({ kind }) => kind === 'build'));
  assert.deepEqual([...auditEconomy({ ...opts, since: mark })], []);
  await h.at(h.time + 120000);
  assert.ok(h.world.bankEnergy('jezero').get(owner.id) >= owed);
  assert.deepEqual([...auditEconomy({ ...opts, since: mark })], []);
});

test('a kill between mixed build metering and commit replays the same soil, draw and product',
  { ...withRounds, timeout: 60000 }, async (t) => {
    async function run(restart) {
      const boundary = solStart(marsTime(EPOCH).sol + 1);
      const start = Math.floor((boundary - 1) / 10000) * 10000 - 10000;
      const h = await harness(t, { start, withMeter: true });
      const { owner, blueprint } = workshop(h);
      reactor(h, owner, 'reactor', 1000, [300, 0]);
      h.world.command(owner, 'fab', build(blueprint));
      await h.until(() => h.world.get('fab').state.activity === 'build', 120000, 100);
      const leg = h.world.get('fab').thing.current, deadline = leg.t1;
      assert.ok(leg.t0 < boundary && boundary <= deadline);
      if (restart) h.close();
      if (restart === 'kill') {
        const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
          h.dir, String(h.time), String(deadline + 41), '--mid-build'], { stdio: ['ignore', 'pipe', 'inherit'] });
        const exit = once(child, 'exit');
        try { assert.match(String((await Promise.race([once(child.stdout, 'data'), exit]))[0]), /in build transaction/); }
        finally { child.kill('SIGKILL'); await exit; }
        await h.open(deadline);
        assert.equal(sum(rows(h, 'build')), 0);
        assert.deepEqual(products(h), []);
      } else if (restart === 'reopen') await h.open();
      await h.at(deadline + 180000);
      assert.equal(products(h).length, 1);
      h.close();
      return digest(h.dir);
    }
    const reference = await run();
    for (const restart of ['reopen', 'kill']) sameDigest(reference, await run(restart), restart + ' during build');
  });
