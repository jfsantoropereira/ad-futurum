// world_status and ships_list as the review of the status worker's change asked (review 3, 4, 5).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeGame } from '../game.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';

async function fixture(t, windowDays = 7) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-play-cargo-status-'));
  const store = openStore(dir, windowDays);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return store;
}
const game = (store, options) => makeGame(store, { emit() {} }, () => 'http://test', null, options);

test('landing.on is what the server was started with, and false when the world is off (review 3)', async (t) => {
  const store = await fixture(t);
  const saved = { landing: process.env.ADF_LANDING, world: process.env.ADF_WORLD };
  t.after(() => {
    for (const [key, value] of [['ADF_LANDING', saved.landing], ['ADF_WORLD', saved.world]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  assert.equal(game(store, { landing: true }).world().landing.on, true);
  assert.equal(game(store, { landing: false }).world().landing.on, false);
  // Without the option: the environment when the game is made, the world's mode included.
  process.env.ADF_LANDING = 'on';
  process.env.ADF_WORLD = 'off';
  const off = game(store);
  delete process.env.ADF_WORLD;
  const on = game(store);
  assert.equal(off.world().landing.on, false, 'ADF_LANDING=on with the world off lands nothing');
  assert.equal(on.world().landing.on, true);
  // Changed later, the environment changes nothing.
  process.env.ADF_LANDING = 'off';
  assert.equal(on.world().landing.on, true);
});

test('a row of the window report without a ship_id is nobody\'s: it never shows in another player\'s ships_list (review 4)', async (t) => {
  const store = await fixture(t, 0);
  const g = game(store, { landing: true });
  const owner = store.createPlayer('Owner'), stranger = store.createPlayer('Stranger');
  const box = makeDesign({ format: 'adf/0', name: 'Kept box', kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] });
  store.transaction(() => store.putDesign(owner.id, box));
  const mine = store.ship(owner.id, 1).id, theirs = store.ship(stranger.id, 1).id;
  const closesAt = store.world().window.closes_at;
  store.transaction(() => store.recordLanding(closesAt, { time: Date.now(), landings: [] }, { landed: [], waiting: [theirs, mine], empty: [],
    kept: [{ design_id: box.id, slot: -1, n: 1, reason: 'no_room' }, { ship_id: mine, design_id: box.id, slot: -1, n: 2, reason: 'no_room' }] }));
  assert.deepEqual(g.ships(stranger).ships[0].kept, []);
  assert.deepEqual(g.ships(owner).ships[0].kept.map(({ n }) => n), [2]);
  // The ship's own record is the ship's: a row there without ship_id is still shown.
  const time = Date.now();
  store.transaction(() => store.recordShips(time, [{ ship_id: store.ship(owner.id, 2).id, owner, site: 'jezero', spot: 0, rect: [0, 0, 120, 120],
    things: [{ id: 'land-x-ship', design_id: box.id, pos: [60, 60], heading: 0 }], kept: [{ design_id: box.id, slot: -1, n: 3, reason: 'no_room' }] }]));
  assert.deepEqual(g.ships(owner).ships[1].kept.map(({ n }) => n), [3]);
});

test('local_solar_hour stays below 24 and sun_elevation_deg is never -0 (review 5)', async () => {
  const { siteClock, nextSunCrossing } = await import('../game.js');
  const { localSolarTime } = await import('../../shared/marstime.js');
  const { SITES } = await import('../../shared/constants.js');
  // An instant a fraction of a second before local midnight at Jezero: it rounds to 24.000.
  let t = Date.parse('2026-12-02T00:00:00Z');
  const lon = SITES.jezero.lon, hour = (at) => localSolarTime(lon, at);
  for (let step = 3600000; step >= 1; step /= 2) while (hour(t + step) > hour(t)) t += step;
  assert.ok(hour(t) > 23.9995, String(hour(t)));
  const midnight = siteClock('jezero', Math.floor(t));
  assert.ok(midnight.local_solar_hour >= 0 && midnight.local_solar_hour < 24, String(midnight.local_solar_hour));
  // Just before a sunrise the sun is a hair below the horizon: 0, not -0.
  const rise = nextSunCrossing('jezero', Date.parse('2026-12-02T00:00:00Z'), true);
  const dawn = siteClock('jezero', rise - 1000);
  assert.equal(dawn.day, false);
  assert.ok(!Object.is(dawn.sun_elevation_deg, -0));
  assert.equal(dawn.sun_elevation_deg, 0);
});

test('phase is landed once the window\'s landing is recorded, whatever the clock says (review 5)', async (t) => {
  const store = await fixture(t);
  const g = game(store, { landing: true });
  assert.equal(g.world().phase, 'open');
  store.transaction(() => store.recordLanding(store.world().window.closes_at, { time: Date.now(), landings: [] }, { landed: [], waiting: [], empty: [], kept: [] }));
  assert.equal(g.world().phase, 'landed');
});

test('a ship the world has landed before its record is written says landed, not nothing_landable (review 5)', async (t) => {
  const store = await fixture(t);
  const g = game(store, { landing: true });
  const player = store.createPlayer('Interrupted');
  const id = store.ship(player.id, 1).id, rect = [690, -3510, 810, -3390], time = Date.now();
  store.transaction(() => store.stage.writeParcel({ id: `plot-${id}`, site: 'jezero', owner: player, kind: 'plot', rect, created: time }));
  const [one, two] = g.ships(player).ships;
  assert.equal(one.landed, true);
  assert.equal(one.landed_at_ms, time);
  assert.equal(one.plot_id, `plot-${id}`);
  assert.equal(one.landing_plot.status, 'landed');
  assert.deepEqual(one.landing_plot.rect, rect);
  assert.match(one.landing_plot.note, /still being written/);
  assert.equal(two.landed, false);
});

test('ships_list lays out every hold only after a change, and reads each record and the window once a call (review 1, item 7)', async (t) => {
  const { seedSeason0 } = await import('../season0.js');
  const { root } = await import('./fixture.js');
  const store = await fixture(t);
  seedSeason0(store, path.join(root, 'content/season0'));
  const g = game(store, { landing: true });
  const bank = store.seededDesign('battery-bank.json').id;
  const [a, b] = ['Alpha', 'Bravo'].map((name) => store.createPlayer(name));
  await g.setCargo(a, bank, { add: 1 });
  await g.setCargo(b, bank, { add: 1 });
  const calls = { landingInput: 0, world: 0, landingWindow: 0, shipLanding: 0 };
  for (const key of Object.keys(calls)) {
    const original = store[key].bind(store);
    store[key] = (...args) => { calls[key]++; return original(...args); };
  }
  const reset = () => { for (const key of Object.keys(calls)) calls[key] = 0; };
  const spot = (player) => g.ships(player).ships[0].landing_plot.spot;

  const first = spot(b);
  assert.equal(calls.landingInput, 1);
  reset();
  for (let i = 0; i < 5; i++) assert.equal(spot(b), first);
  assert.equal(calls.landingInput, 0, 'nothing changed: no hold read again');
  // One call: one read of the window, one of each ship's record, no world counts.
  reset();
  g.ships(a);
  assert.deepEqual(calls, { landingInput: 0, world: 0, landingWindow: 1, shipLanding: 3 });
  reset();
  await g.manifest(a, 1);
  assert.equal(calls.world, 0);

  // Another player's load, a site change, a suspension and a landing each count as a change.
  const c = store.createPlayer('Charlie');
  await g.setCargo(c, bank, { add: 1 });
  reset();
  spot(b);
  assert.equal(calls.landingInput, 1);
  g.chooseSite(a, 'korolev', 1);
  reset();
  // Alpha signed up first and left Jezero: Bravo moves up to the spot Alpha would have had.
  assert.notEqual(spot(b), first);
  assert.equal(calls.landingInput, 1, 'a site change is a change');
  store.suspendAccount(c.id, true);
  reset();
  spot(b);
  assert.equal(calls.landingInput, 1, 'a suspension is a change');
  const ship = store.ship(c.id, 1).id;
  store.transaction(() => store.recordShips(Date.now(), [{ ship_id: ship, owner: c, site: 'jezero', spot: 9, rect: [0, 0, 120, 120],
    things: [{ id: `land-${ship}-ship`, design_id: bank, pos: [60, 60], heading: 0 }] }]));
  reset();
  spot(b);
  assert.equal(calls.landingInput, 1, 'a landing is a change');
});

test('a ship the world has landed before its record is written cannot be sent elsewhere or loaded, and manifest_get agrees (round 2, 5)', async (t) => {
  const store = await fixture(t);
  const g = game(store, { landing: true });
  const player = store.createPlayer('Half Landed');
  const id = store.ship(player.id, 1).id;
  store.transaction(() => store.stage.writeParcel({ id: `plot-${id}`, site: 'jezero', owner: player, kind: 'plot', rect: [690, -3510, 810, -3390], created: Date.now() }));
  assert.equal(store.ship(player.id, 1).landed, true);
  assert.equal(store.shipLanded(id), true);
  assert.equal(g.ships(player).ships[0].landed, true);
  assert.throws(() => g.chooseSite(player, 'korolev', 1), { status: 409, message: 'ship_landed' });
  assert.throws(() => store.setShipSite(player.id, 1, 'korolev'), { status: 409, message: 'ship_landed' });
  const box = makeDesign({ format: 'adf/0', name: 'Late box', kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] });
  store.transaction(() => store.putDesign(player.id, box));
  await assert.rejects(() => g.setCargo(player, box.id, { add: 1 }, 'any', 1), { status: 409, message: 'ship_landed' });
  assert.equal((await g.manifest(player, 1)).landed, true);
  assert.equal(store.ship(player.id, 1).site, 'jezero');
  // Ship 2 has no plot: it is not landed.
  assert.equal(store.shipLanded(store.ship(player.id, 2).id), false);
});

test('ships_list says how many landed pieces no machine of the hold can reach, and what that means (round 4, 3)', async (t) => {
  const store = await fixture(t);
  const g = game(store, { landing: true });
  const player = store.createPlayer('Many Banks');
  const box = makeDesign({ format: 'adf/0', name: 'Small bank', kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] });
  store.transaction(() => store.putDesign(player.id, box));
  const id = store.ship(player.id, 1).id;
  store.transaction(() => store.recordShips(Date.now(), [{ ship_id: id, owner: player, site: 'jezero', spot: 0, rect: [690, -3510, 810, -3390],
    things: [{ id: `land-${id}-ship`, design_id: box.id, pos: [750, -3450], heading: 0 }], unreached: [3, 4, 5].map((n) => ({ ship_id: id, n })) }]));
  const [one, two] = g.ships(player).ships;
  assert.deepEqual(one.unreached.map(({ n }) => n), [3, 4, 5]);
  assert.equal(one.unreached_count, 3);
  assert.match(one.unreached_why, /^these landed, are yours and work where they stand, but no machine that came in this hold can drive within reach of them/);
  assert.equal((await g.manifest(player, 1)).unreached_count, 3);
  // Nothing unreached: nothing more said.
  assert.equal(two.unreached_count, undefined);
  assert.equal(two.unreached_why, undefined);
});
