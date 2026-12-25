import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { describeCargo, describeDesign, LANDING, loadSpots, makeLanding, planLanding, reserveLanding } from '../landing.js';
import { testTerrain } from '../../shared/sim/terrain.js';
import { ApiError } from '../input.js';
import { makeDesign } from '../input.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { root } from './fixture.js';
import { makeSpots } from '../../tools/landing/spots.mjs';

const owner = (id) => ({ id, name: id.toUpperCase() });
const ship = (id, signup, number = 1, site = 'jezero') => ({ id, site, number, signup, owner: owner(`p${signup}`) });
const seed = (file) => describeDesign(JSON.parse(readFileSync(path.join(root, 'content/season0', file), 'utf8')));
// The stock designs a hold is made of, under short IDs.
const stock = { starship: 'starship.json', bank: 'battery-bank.json', fold: 'fold-array.json', solar: 'solar-array.json',
  tank: 'tank-oxygen.json', fab: 'fabricator.json', digger: 'excavator.json', mule: 'hauler.json', pup: 'starter-buggy.json', truck: 'starter-truck.json' };
const designs = new Map([...Object.entries(stock).map(([id, file]) => [id, seed(file)]), ['broken', { ok: false }]]);
const starship = { design_id: 'starship', ...designs.get('starship') };
const flat = { jezero: testTerrain(), korolev: testTerrain() };
const spots = { jezero: [[0, 0], [400, 0], [800, 0]], korolev: [[0, 0]] };
const shuffle = (list, seed) => list.map((v, i) => [Math.sin(seed * 997 + i * 7919), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
const hold = (shipId, rows) => rows.map(([design_id, qty, slot = -1]) => ({ ship_id: shipId, design_id, slot, qty }));
const plan1 = (rows, extra = {}) => planLanding({ time: 0, ships: [ship('s', 1)], cargo: hold('s', rows), designs, spots, starship, terrain: flat, ...extra });
const tally = (list) => list.reduce((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {});

// Every footprint inside the plot and apart from the others; every keep-out inside the plot;
// every machine clear of every placement's keep-out as the engine keeps it, and of the other machines.
function assertLaidOut(landing, known = designs) {
  const { rect, things } = landing, inset = LANDING.inset_m, eps = 1e-6;
  const laid = things.map(({ id, design_id, pos, heading }) => {
    const d = known.get(design_id), a = heading * Math.PI / 180, [x0, z0, x1, z1] = d.footprint;
    assert.ok(heading % 90 === 0, `${id} heading ${heading}`);
    const corners = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map(([dx, dz]) =>
      [pos[0] + dx * Math.cos(a) + dz * Math.sin(a), pos[1] - dx * Math.sin(a) + dz * Math.cos(a)]);
    const box = [Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1])), Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1]))];
    return { id, pos, d, box: d.role === 'drive' ? [pos[0] - d.radius_m, pos[1] - d.radius_m, pos[0] + d.radius_m, pos[1] + d.radius_m] : box };
  });
  for (const { id, pos, d, box } of laid) {
    assert.ok(box[0] >= rect[0] + inset - eps && box[1] >= rect[1] + inset - eps && box[2] <= rect[2] - inset + eps && box[3] <= rect[3] - inset + eps, `${id} footprint outside its plot`);
    const R = d.radius_m;
    assert.ok(pos[0] - R >= rect[0] + inset - eps && pos[1] - R >= rect[1] + inset - eps && pos[0] + R <= rect[2] - inset + eps && pos[1] + R <= rect[3] - inset + eps, `${id} keep-out outside its plot`);
  }
  for (let i = 0; i < laid.length; i++) for (let j = i + 1; j < laid.length; j++) {
    const a = laid[i], b = laid[j], gap = LANDING.gap_m - eps;
    const machines = [a, b].filter((x) => x.d.role === 'drive');
    const distance = Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1]);
    if (machines.length === 2) assert.ok(distance >= a.d.radius_m + b.d.radius_m + gap, `${a.id} and ${b.id} overlap`);
    else {
      const apart = a.box[2] + gap <= b.box[0] || b.box[2] + gap <= a.box[0] || a.box[3] + gap <= b.box[1] || b.box[3] + gap <= a.box[1];
      assert.ok(apart, `${a.id} and ${b.id} overlap`);
    }
    if (machines.length === 1) assert.ok(distance >= a.d.radius_m + b.d.radius_m + 0.25 - eps, `${machines[0].id} inside ${a === machines[0] ? b.id : a.id}'s keep-out`);
  }
}

test('first ships land in sign-up order on the next free spot, whatever order the rows come in', () => {
  const ships = [ship('c', 3), ship('a2', 1, 2), ship('a1', 1), ship('b', 2), ship('k', 4, 1, 'korolev'), ship('d', 5)];
  const cargo = ships.flatMap(({ id }, i) => hold(id, [[i % 2 ? 'bank' : 'pup', 2], ['fold', 3]]));
  const plan = planLanding({ time: 1000, ships, cargo, designs, spots, starship, terrain: flat });
  assert.equal(plan.time, 1000);
  assert.deepEqual(plan.landings.map(({ ship_id, site, spot }) => [ship_id, site, spot]),
    [['a1', 'jezero', 0], ['b', 'jezero', 1], ['c', 'jezero', 2], ['k', 'korolev', 0]]);
  // The spots ran out at Jezero: a later first ship, then a1's second, wait in transit.
  assert.deepEqual(plan.waiting, ['d', 'a2']);
  assert.deepEqual(plan.landings[0].rect, [-60, -60, 60, 60]);
  assert.deepEqual(plan.landings[0].owner, { id: 'p1', name: 'P1' });
  for (const landing of plan.landings) assertLaidOut(landing);
  for (let seed = 1; seed < 6; seed++) {
    assert.deepEqual(planLanding({ time: 1000, ships: shuffle(ships, seed), cargo: shuffle(cargo, seed + 9),
      designs: new Map(shuffle([...designs], seed)), spots, starship, terrain: flat }), plan);
  }
});

test('an empty ship does not land; invalid pieces stay in the hold and are reported', () => {
  const ships = [ship('empty', 1), ship('broken', 2), ship('mixed', 3)];
  const cargo = [...hold('broken', [['broken', 2]]), ...hold('mixed', [['pup', 1, 1], ['broken', 1, 0], ['bank', 2, 0], ['missing', 1, 2]])];
  const plan = planLanding({ time: 0, ships, cargo, designs, spots, starship, terrain: flat });
  assert.deepEqual(plan.empty, ['empty', 'broken']);
  assert.deepEqual(plan.landings.map(({ ship_id, spot }) => [ship_id, spot]), [['mixed', 0]]);
  // n counts every piece of the hold in the order slot, design ID, piece; kept pieces leave a gap.
  assert.deepEqual(plan.landings[0].things.map(({ id, design_id }) => [id, design_id]), [
    ['land-mixed-ship', 'starship'], ['land-mixed-1', 'bank'], ['land-mixed-2', 'bank'], ['land-mixed-4', 'pup'],
  ]);
  assert.deepEqual(plan.kept, [
    { ship_id: 'broken', design_id: 'broken', slot: -1, n: 1, reason: 'invalid_design' },
    { ship_id: 'broken', design_id: 'broken', slot: -1, n: 2, reason: 'invalid_design' },
    { ship_id: 'mixed', design_id: 'broken', slot: 0, n: 3, reason: 'invalid_design' },
    { ship_id: 'mixed', design_id: 'missing', slot: 2, n: 5, reason: 'invalid_design' },
  ]);
  assertLaidOut(plan.landings[0]);
});

test('arrays pack densely: 80 Fold arrays beside two banks; the rest stay in the hold', () => {
  const plan = plan1([['fold', 300], ['bank', 2]]);
  const placed = tally(plan.landings[0].things.slice(1).map(({ design_id }) => design_id));
  assert.deepEqual(placed, { fold: 80, bank: 2 });
  assert.equal(plan.kept.length, 220);
  assert.ok(plan.kept.every(({ design_id, reason }) => design_id === 'fold' && reason === 'no_room'));
  assertLaidOut(plan.landings[0]);
  // Arrays lie with their long side away from the lane, like with like, the smallest gap apart.
  const folds = plan.landings[0].things.filter(({ design_id }) => design_id === 'fold');
  assert.equal(new Set(folds.map(({ heading }) => heading)).size, 1);
  // A mixed hold that used to leave eight pieces behind lands whole.
  const mixed = plan1([['tank', 10], ['solar', 10], ['bank', 4]]);
  assert.deepEqual(mixed.kept, []);
  assertLaidOut(mixed.landings[0]);
});

test('the lane: the Starship, banks, a fabricator and every machine along one edge, each machine with a way out', () => {
  const rows = [['digger', 1], ['mule', 1], ['fab', 1], ['bank', 6], ['pup', 30], ['truck', 4], ['fold', 120]];
  const plan = plan1(rows);
  const [landing] = plan.landings;
  assertLaidOut(landing);
  assert.ok(plan.kept.length > 0 && plan.kept.every(({ design_id, reason }) => design_id === 'fold' && reason === 'no_room'));
  assert.deepEqual(plan.unreached, []);
  // The ship and everything machines come to stand at one edge, nearer it than the block.
  const along = (thing) => Math.min(thing.pos[0] - landing.rect[0], landing.rect[2] - thing.pos[0], thing.pos[1] - landing.rect[1], landing.rect[3] - thing.pos[1]);
  for (const thing of landing.things.filter(({ design_id }) => designs.get(design_id).role !== 'dense')) {
    assert.ok(along(thing) <= 28, `${thing.id} (${thing.design_id}) stands ${along(thing)} m from the nearest edge`);
  }
  // The same hold on ground the same everywhere gives the same plan from any order.
  assert.deepEqual(plan1(shuffle(rows, 3)), plan);
});

test('a machine with no drivable way off its plot stays in the hold', () => {
  // Ice all round the plot: nothing can leave on any side.
  const moat = testTerrain({ patches: [[-80, -80, 80, -62], [-80, 62, 80, 80], [-80, -80, -62, 80], [62, -80, 80, 80]].map((rect) => ({ rect, material: 'ice' })) });
  const plan = plan1([['digger', 1], ['bank', 2], ['fold', 10]], { terrain: { jezero: moat } });
  assert.deepEqual(plan.kept.map(({ design_id, reason }) => [design_id, reason]), [['digger', 'no_way_out']]);
  assert.deepEqual(tally(plan.landings[0].things.slice(1).map(({ design_id }) => design_id)), { bank: 2, fold: 10 });
  // Open on the east only: the lane's band leads there, and the machine lands.
  const gate = testTerrain({ patches: [[-80, -80, 80, -62], [-80, 62, 80, 80], [-80, -80, -62, 80]].map((rect) => ({ rect, material: 'ice' })) });
  const open = plan1([['digger', 1], ['bank', 2], ['fold', 10]], { terrain: { jezero: gate } });
  assert.deepEqual(open.kept, []);
  assertLaidOut(open.landings[0]);
  // A lane facing a target is tried first.
  const facing = plan1([['bank', 1], ['pup', 1]], { towards: { jezero: [0, -5000] } });
  assert.ok(facing.landings[0].things[0].pos[1] < -40, 'the Starship stands on the north edge');
});

test('plots landed in an earlier window keep their spots', () => {
  const plan = planLanding({ time: 0, ships: [ship('later', 9)], cargo: hold('later', [['pup', 1]]), designs, spots, starship, terrain: flat,
    landed: [{ ship_id: 'old', site: 'jezero', rect: [-60, -60, 60, 60] }, { ship_id: 'old2', site: 'jezero', rect: [380, -40, 500, 80] }] });
  assert.deepEqual(plan.landings.map(({ spot }) => spot), [2]);
});

test('the spot lists are well formed: inside the coordinate range, 120 m plots never touching', () => {
  const lists = loadSpots();
  // Korolev is a curated cluster of 15 under the glacier wall.
  const least = { jezero: 40, korolev: 15 };
  for (const [site, list] of Object.entries(lists)) {
    assert.ok(list.length >= (least[site] ?? 40), `${site} has ${list.length} spots`);
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const [a, b] = [list[i], list[j]];
      assert.ok(Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) >= LANDING.plot_side_m + LANDING.plot_gap_m, `${site} ${i} ${j}`);
    }
  }
});

for (const site of ['jezero', 'korolev']) test(`${site}: the spot list is what tools/landing/spots.mjs makes from the layout as it is now`, async () => {
  const file = JSON.parse(await readFile(path.join(root, `content/landing/${site}.json`), 'utf8'));
  assert.deepEqual(file, JSON.parse(JSON.stringify(await makeSpots(site))), `run node tools/landing/spots.mjs ${site}`);
  assert.equal(file.public_reactors.positions.length, 3);
  assert.ok(file.spots.every(({ reactor_m }) => reactor_m <= file.rules.travel_m));
});

// The job on flat ground and three spots of its own, whatever the shipped spot lists hold today.
const job = { spots, towards: {}, terrain: flat };

async function storeFixture(t, windowDays = 0) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-landing-test-'));
  const store = openStore(dir, windowDays);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  seedSeason0(store, path.join(root, 'content/season0'));
  return { store, dir };
}

function fakeWorld() {
  const plots = new Set(), calls = [];
  return {
    calls, plots,
    landShips({ record, ...plan }) {
      // The job offers a record callback; this world, like one without the offer, ignores it.
      calls.push(plan);
      const landed = [], skipped = [];
      for (const { ship_id } of plan.landings) {
        if (plots.has(`plot-${ship_id}`)) skipped.push(ship_id);
        else { plots.add(`plot-${ship_id}`); landed.push(ship_id); }
      }
      return { landed, skipped };
    },
  };
}

function loadShips(store) {
  const founder = (file) => store.seededDesign(file).id;
  const broken = makeDesign({ format: 'adf/0', name: 'Broken landing test', kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] });
  const pilots = ['First', 'Second', 'Third'].map((name) => store.createPlayer(name));
  store.transaction(() => {
    // Stored stats that do not compute: a design that was valid when loaded and is not now.
    store.putDesign(pilots[2].id, { ...broken, stats: { ok: false, name: 'Broken landing test' } });
    const ship = (player, number) => store.ship(player.id, number).id;
    store.setCargo(ship(pilots[0], 1), founder('battery-bank.json'), -1, 1);
    store.setCargo(ship(pilots[0], 1), founder('solar-array.json'), -1, 2);
    store.setCargo(ship(pilots[0], 3), founder('starter-buggy.json'), -1, 1);
    store.setCargo(ship(pilots[2], 1), broken.id, -1, 1);
    store.setCargo(ship(pilots[2], 2), broken.id, -1, 1);
    store.setCargo(ship(pilots[2], 2), founder('starter-buggy.json'), -1, 2);
  });
  return { pilots, broken };
}

test('the landing job: off without the switch, waits for the close, lands once, records and pins', async (t) => {
  const { store, dir } = await storeFixture(t);
  const { pilots, broken } = loadShips(store);
  const world = fakeWorld(), closes = Date.parse(store.world().window.closes_at);
  assert.deepEqual(makeLanding({ ...job, store, world, env: {}, clock: () => closes + 1 }).run(), { status: 'off' });
  assert.equal(makeLanding({ ...job, store, world, env: {} }).start(), false);
  const early = makeLanding({ ...job, store, world, env: { ADF_LANDING: 'on' }, clock: () => closes - 1 });
  assert.equal(early.run().status, 'waiting');
  assert.equal(world.calls.length, 0);

  const landing = makeLanding({ ...job, store, world, env: { ADF_LANDING: 'on' }, clock: () => closes + 86400000 });
  const plan = landing.plan();
  const outcome = landing.run();
  assert.equal(outcome.status, 'landed');
  assert.equal(world.calls.length, 1);
  assert.deepEqual(world.calls[0], { time: closes, landings: plan.landings });
  const shipId = (player, number) => store.ship(player.id, number).id;
  assert.deepEqual(outcome.landed, [shipId(pilots[0], 1), shipId(pilots[2], 2), shipId(pilots[0], 3)]);
  assert.deepEqual(outcome.empty.length, 9 - 3);
  assert.deepEqual(outcome.kept.map(({ ship_id, design_id }) => [ship_id, design_id]).sort(),
    [[shipId(pilots[2], 1), broken.id], [shipId(pilots[2], 2), broken.id]].sort());
  assert.equal(plan.landings[0].things.length, 1 + 3);
  assertLaidOut(plan.landings[0], describeCargo(store, plan.landings[0].things.map(({ design_id }) => design_id)));

  const rows = store.landings();
  assert.deepEqual(rows.map(({ ship_id, plot_id, time }) => [ship_id, plot_id, time]),
    outcome.landed.map((id) => [id, `plot-${id}`, closes]).sort((a, b) => a[1] < b[1] ? -1 : 1));
  assert.deepEqual(store.landingWindow(store.world().window.closes_at).landed, outcome.landed);
  // Every landed design stays stored and pinned.
  const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
  t.after(() => db.close());
  for (const { things } of plan.landings) for (const { design_id } of things) {
    assert.ok(db.prepare('SELECT 1 FROM world_designs WHERE design_id = ?').get(design_id), design_id);
  }
  // Running again changes nothing and asks nothing of the world.
  assert.equal(landing.run().status, 'done');
  assert.equal(world.calls.length, 1);
  assert.deepEqual(store.landings(), rows);
});

test('the window\'s record names only this window\'s ships, not those of an earlier one', async (t) => {
  const { store, dir } = await storeFixture(t);
  loadShips(store);
  const closesAt = store.world().window.closes_at, closes = Date.parse(closesAt), env = { ADF_LANDING: 'on' };
  // A ship landed at an earlier window's close, a week before this one.
  const second = store.accountByName('Second'), old = store.ship(second.id, 3).id;
  const db = new DatabaseSync(path.join(dir, 'adf.db'));
  db.prepare('INSERT INTO landings (ship_id, account_id, site, spot, plot_id, time, json) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(old, second.id, 'jezero', 2, 'plot-' + old, closes - 7 * 86400000, JSON.stringify({ rect: [9940, 9940, 10060, 10060], things: [] }));
  db.close();
  reserveLanding(store, env, closes - 1);
  const outcome = makeLanding({ ...job, store, world: fakeWorld(), env, clock: () => closes }).run();
  assert.equal(outcome.status, 'landed');
  assert.ok(outcome.landed.length > 0);
  assert.ok(!outcome.landed.includes(old));
  assert.ok(!store.landingWindow(closesAt).landed.includes(old));
  assert.equal(store.landings().length, outcome.landed.length + 1);
});

test('a crash between the world and the records leaves nothing half-landed', async (t) => {
  const { store } = await storeFixture(t);
  loadShips(store);
  const world = fakeWorld(), closes = Date.parse(store.world().window.closes_at);
  const env = { ADF_LANDING: 'on' }, clock = () => closes;
  assert.equal(reserveLanding(store, env, closes - 1), closes);
  const record = store.recordLanding;
  store.recordLanding = () => { throw new Error('power cut'); };
  assert.throws(() => makeLanding({ ...job, store, world, env, clock }).run(), /power cut/);
  assert.deepEqual(store.landings(), []);
  assert.equal(store.landingWindow(store.world().window.closes_at), undefined);
  store.recordLanding = record;
  // The next start makes the same plan; the world has every plot and skips them all.
  const again = makeLanding({ ...job, store, world, env, clock }).run();
  assert.deepEqual(world.calls[1], world.calls[0]);
  assert.deepEqual(again.skipped, again.landed);
  assert.equal(store.landings().length, again.landed.length);
  // A world that lands only part of a plan stops the record.
  const { store: other } = await storeFixture(t);
  loadShips(other);
  const partial = { landShips: ({ landings }) => ({ landed: [landings[0].ship_id], skipped: [] }) };
  reserveLanding(other, env, Date.parse(other.world().window.closes_at) - 1);
  assert.throws(() => makeLanding({ ...job, store: other, world: partial, env, clock: () => Date.parse(other.world().window.closes_at) }).run(),
    /did not land/);
  assert.deepEqual(other.landings(), []);
});

test('the landing time: the close if the switch was on before it, else a minute after the first start, kept for good', async (t) => {
  const { store } = await storeFixture(t);
  const closesAt = store.world().window.closes_at, closes = Date.parse(closesAt), on = { ADF_LANDING: 'on' };
  assert.equal(reserveLanding(store, {}, closes + 5), null);
  // Switched on only after the close: a minute after that first start, and the same on every restart.
  assert.equal(reserveLanding(store, on, closes + 5000), closes + 65000);
  assert.equal(reserveLanding(store, on, closes + 999999), closes + 65000);
  const world = fakeWorld();
  assert.deepEqual(makeLanding({ ...job, store, world, env: on, clock: () => closes + 64999 }).run().status, 'waiting');
  // No ship lands, and the world is still called, to release the time it holds.
  const outcome = makeLanding({ ...job, store, world, env: on, clock: () => closes + 65000 }).run();
  assert.equal(outcome.status, 'landed');
  assert.deepEqual(world.calls, [{ time: closes + 65000, landings: [] }]);
  assert.deepEqual(store.landingWindow(closesAt), { time: closes + 65000, landed: [], waiting: [], empty: [], kept: [] });
  assert.equal(reserveLanding(store, on, closes + 70000), null);
});

test('a busy world is asked again; nothing is recorded until it has applied the landing', async (t) => {
  const { store } = await storeFixture(t);
  loadShips(store);
  const closes = Date.parse(store.world().window.closes_at), env = { ADF_LANDING: 'on' };
  reserveLanding(store, env, closes - 1);
  const inner = fakeWorld();
  let refusals = 2;
  const world = { landShips(plan) {
    if (refusals-- > 0) throw new ApiError(503, 'overloaded');
    return inner.landShips(plan);
  } };
  const errors = [];
  const landing = makeLanding({ ...job, store, world, env, clock: () => closes, log: { error: (...a) => errors.push(a), log() {} } });
  t.after(() => landing.stop());
  // Refused at once and a second later, landed a second after that.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const landed = () => store.landingWindow(store.world().window.closes_at)?.landed.length;
  landing.start();
  await landing.ready;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(landed(), undefined);
  t.mock.timers.tick(1000);
  assert.equal(landed(), undefined);
  t.mock.timers.tick(1000);
  assert.equal(landed(), 3);
  assert.equal(inner.calls.length, 1);
  assert.deepEqual(errors, []);
});

test('suspended accounts stay in transit; a landed ship\'s destination is fixed', async (t) => {
  const { store } = await storeFixture(t);
  const { pilots } = loadShips(store);
  store.transaction(() => store.suspendAccount(pilots[0].id, true));
  const closes = Date.parse(store.world().window.closes_at), env = { ADF_LANDING: 'on' };
  reserveLanding(store, env, closes - 1);
  const outcome = makeLanding({ ...job, store, world: fakeWorld(), env, clock: () => closes }).run();
  const shipId = (player, number) => store.ship(player.id, number).id;
  assert.deepEqual(outcome.landed, [shipId(pilots[2], 2)]);
  assert.ok(!outcome.empty.includes(shipId(pilots[0], 1)) && !outcome.waiting.includes(shipId(pilots[0], 1)));
  assert.equal(store.ship(pilots[2].id, 2).landed, true);
  assert.equal(store.shipLanded(shipId(pilots[2], 2)), true);
  assert.equal(store.ship(pilots[2].id, 1).landed, false);
  assert.throws(() => store.setShipSite(pilots[2].id, 2, 'korolev'), { status: 409, message: 'ship_landed' });
  assert.equal(store.setShipSite(pilots[2].id, 1, 'korolev'), true);
});

test('every login lands its first ship with cargo before anyone lands a second, then seconds before thirds', () => {
  // p1 and p2 load all three ships; p3 loads only its third. Four spots.
  const ships = [1, 2, 3].flatMap((signup) => [1, 2, 3].map((number) => ship(`s${signup}${number}`, signup, number)));
  const cargo = [...['s11', 's12', 's13', 's21', 's22', 's23'].flatMap((id) => hold(id, [['pup', 1]])), ...hold('s33', [['pup', 1]])];
  const plan = planLanding({ time: 0, ships, cargo, designs, spots: { jezero: [[0, 0], [400, 0], [800, 0], [1200, 0]] }, starship, terrain: flat });
  assert.deepEqual(plan.landings.map(({ ship_id }) => ship_id), ['s11', 's21', 's33', 's12']);
  assert.deepEqual(plan.waiting, ['s22', 's13', 's23']);
  assert.deepEqual(plan.empty.toSorted(), ['s31', 's32']);
});

test('a spot the world would refuse is never planned: another plot, an area, a fixed keep-out', () => {
  const spotsHere = { jezero: [[0, 0], [400, 0], [800, 0], [1200, 0]] };
  const plan = planLanding({ time: 0, ships: [ship('a', 1)], cargo: hold('a', [['pup', 1]]), designs, spots: spotsHere, starship, terrain: flat,
    landed: [{ site: 'jezero', rect: [-50, -50, 70, 70] }],                       // a plot the world holds, landed or not by this job
    areas: { jezero: [[[350, -10], [460, -10], [460, 10], [350, 10]]] },        // an area across the second spot
    keepOuts: { jezero: [{ pos: [800, 250], r: 200 }] } });                       // a reactor's keep-out reaching the third
  assert.deepEqual(plan.landings.map(({ spot }) => spot), [3]);
});

test('a ship the world refuses stays in transit with its reason, and the rest land', async (t) => {
  const { store } = await storeFixture(t);
  const { pilots } = loadShips(store);
  const closes = Date.parse(store.world().window.closes_at), env = { ADF_LANDING: 'on' };
  reserveLanding(store, env, closes - 1);
  const shipId = (player, number) => store.ship(player.id, number).id;
  const bad = shipId(pilots[0], 3), calls = [];
  const inner = fakeWorld();
  const world = { landShips(plan) {
    calls.push(plan.landings.map(({ ship_id }) => ship_id));
    if (plan.landings.some(({ ship_id }) => ship_id === bad)) throw new ApiError(409, 'landing_occupied');
    return inner.landShips(plan);
  } };
  const errors = [];
  const outcome = makeLanding({ ...job, store, world, env, clock: () => closes, log: { error: (...a) => errors.push(a.join(' ')), log() {} } }).run();
  assert.deepEqual(outcome.refused, [{ ship_id: bad, reason: 'landing_occupied' }]);
  assert.deepEqual(outcome.landed.toSorted(), [shipId(pilots[0], 1), shipId(pilots[2], 2)].toSorted());
  assert.equal(calls.length, 1 + 3);
  assert.deepEqual(store.landings().map(({ ship_id }) => ship_id).toSorted(), outcome.landed.toSorted());
  assert.deepEqual(store.landingWindow(store.world().window.closes_at).refused, outcome.refused);
  // Still in transit: planned again by a later window.
  assert.ok(store.landingInput().ships.some(({ id }) => id === bad));
  assert.ok(errors.some((e) => e.includes('refused by the world')));

  // Every ship refused: the world's hold is released with an empty landing, and nothing is recorded as landed.
  const { store: other } = await storeFixture(t);
  loadShips(other);
  const closes2 = Date.parse(other.world().window.closes_at);
  reserveLanding(other, env, closes2 - 1);
  const seen = [];
  const refuseAll = { landShips(plan) {
    seen.push(plan.landings.length);
    if (plan.landings.length) throw new ApiError(409, 'landing_keep_out');
    return { landed: [], skipped: [] };
  } };
  const all = makeLanding({ ...job, store: other, world: refuseAll, env, clock: () => closes2, log: { error() {}, log() {} } }).run();
  assert.equal(all.refused.length, 3);
  assert.deepEqual(all.landed, []);
  assert.equal(seen.at(-1), 0);
  assert.deepEqual(other.landings(), []);
});

test('a reserved landing time behind the world\'s last write is reserved again, a minute after this start', async (t) => {
  const { store } = await storeFixture(t);
  const closesAt = store.world().window.closes_at, closes = Date.parse(closesAt), on = { ADF_LANDING: 'on' };
  assert.equal(reserveLanding(store, on, closes - 5000), closes);
  // The world ran past the close with the switch off: its last write is after the reserved time.
  const latest = closes + 3600000;
  store.stage.latestTime = () => latest;
  const now = latest + 120000;
  assert.equal(reserveLanding(store, on, now), now + 60000);
  assert.deepEqual(store.landingWindow(closesAt), undefined);
  assert.equal(store.landingTime(closesAt, now + 1), now + 60000);
  // A time still ahead of the world's last write is kept.
  store.stage.latestTime = () => now;
  assert.equal(reserveLanding(store, on, now + 5), now + 60000);
});

test('after landing_late the retry is armed even when recording the new time or moving the world\'s hold fails', async (t) => {
  for (const failing of ['store', 'world']) {
    const { store } = await storeFixture(t);
    loadShips(store);
    const closes = Date.parse(store.world().window.closes_at), env = { ADF_LANDING: 'on' };
    reserveLanding(store, env, closes - 1);
    const inner = fakeWorld();
    let calls = 0;
    const world = {
      landShips(plan) {
        calls++;
        if (calls === 1) throw new ApiError(409, 'landing_late');
        return inner.landShips({ ...plan, time: plan.time });
      },
      moveLanding() { if (failing === 'world') throw new Error('hold not moved'); },
    };
    if (failing === 'store') store.moveLandingTime = () => { throw new Error('disk full'); };
    const errors = [];
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let now = closes + 120000;
    const landing = makeLanding({ ...job, store, world, env, clock: () => now, log: { error: (...a) => errors.push(a.map(String).join(' ')), log() {} } });
    landing.start();
    await landing.ready;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, failing);
    assert.ok(errors.some((e) => e.includes(failing === 'store' ? 'disk full' : 'hold not moved')), `${failing}: ${errors.join(' | ')}`);
    // The retry was armed: a minute on, the job asks the world again and lands
    // (at the moved time, or at the old one if it could not be recorded).
    now += 60000;
    t.mock.timers.tick(60000);
    assert.equal(calls, 2, failing);
    assert.ok(store.landingWindow(store.world().window.closes_at), failing);
    landing.stop();
    t.mock.timers.reset();
  }
});
